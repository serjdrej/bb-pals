import type { Locale } from './i18n.ts';
import { defaultServerLocale, serverTranslator, serverText } from './server-i18n.ts';
import type { BbPluginApi, JsonValue } from '@get-bb/plugin-sdk';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import {
  watchTarget,
  watchTrigger,
  routineTrigger,
  type Candidate,
  type RpcFailure,
  type RunView,
  type WatchErrorCode,
  type WatchTarget,
} from './rpc.ts';

const messages: Record<WatchErrorCode, string> = {
  NOT_FOUND: 'Запись не найдена.',
  NO_THREAD: 'Сначала откройте чат помощника.',
  UNBOUND: 'Наблюдение не привязано.',
  ALREADY_BOUND: 'Автоматизация уже привязана к другому профилю.',
  CONFLICT: 'Данные изменились. Обновите панель.',
  BUSY: 'Операция уже выполняется.',
  UNAVAILABLE: 'Automations недоступен.',
  INCOMPATIBLE: 'Несовместимый ответ Automations.',
  FORBIDDEN: 'Доступ запрещён.',
  TARGET_CHANGED: 'Получатель или режим автоматизации изменился. Проверьте привязку.',
  UNSUPPORTED: 'Эта установка не поддерживает операцию.',
  INVALID_CONFIG: 'Некорректный конфиг наблюдения.',
  INVALID_SNAPSHOT: 'Некорректный снимок наблюдения.',
  GITHUB: 'Не удалось получить данные GitHub.',
  TIMEOUT: 'Истекло время ожидания.',
  EXPIRED: 'Результат теста больше недоступен.',
  INTERNAL: 'Не удалось выполнить операцию.',
  LIMIT_REACHED: 'Достигнут лимит.',
  LAUNCH_UNCERTAIN: 'Пока не удалось подтвердить создание треда.',
  INVALID_AUTOMATION: 'Automations отклонил параметры расписания или исполнения.',
  ROUTINE_UNCERTAIN: 'Пока не удалось подтвердить изменение автоматизации.',
  SELECTION_MISMATCH: 'Выделение не совпало с исходным текстом. Можно отдельно предпросмотреть целое сообщение.',
  INVALID_COMMENT: 'Введите комментарий от 1 до 2000 символов.',
};

export class WatchFault extends Error {
  readonly code: WatchErrorCode;
  readonly currentRevision?: number;
  readonly params?: Record<string, string | number>;
  readonly messageTemplate: string;
  readonly reason?: string;
  constructor(code: WatchErrorCode, message = messages[code], currentRevision?: number,
    params?: Record<string, string | number>, reason?: string) {
    super(serverText('ru', message, params));
    this.code = code;
    this.currentRevision = currentRevision;
    this.params = params;
    this.messageTemplate = message;
    this.reason = reason;
  }
}
export function failure(error: unknown, locale: Locale = 'en'): RpcFailure {
  const { code, messageTemplate, currentRevision, params, reason } = error instanceof WatchFault ? error : new WatchFault('INTERNAL');
  return { ok: false, code, message: serverText(locale, messageTemplate, params), retryable: ['BUSY', 'UNAVAILABLE', 'TIMEOUT', 'GITHUB', 'ROUTINE_UNCERTAIN'].includes(code),
    ...(currentRevision === undefined ? {} : { currentRevision }), ...(reason === undefined ? {} : { reason }) };
}

function externalFault(error: unknown, write: boolean) {
  const { name, status, code, cause } = (error ?? {}) as {
    name?: string;
    status?: number;
    code?: string;
    cause?: unknown;
  };
  if (status === 403 || status === 401) return new WatchFault('FORBIDDEN');
  if (status === 409) return new WatchFault('CONFLICT');
  if (write && (code === 'invalid_input' || ((status === 400 || status === 422) && !code)))
    return new WatchFault('INVALID_AUTOMATION');
  if (
    name === 'ZodError' ||
    name === 'SyntaxError' ||
    ['invalid_output', 'non_json_result', 'invalid_response', 'unknown_method', 'invalid_input'].includes(
      code ?? '',
    ) ||
    status === 400 ||
    status === 422
  )
    return new WatchFault('INCOMPATIBLE');
  if (
    ['AbortError', 'TimeoutError', 'BbRequestTimeoutError'].includes(name ?? '') ||
    code === 'ETIMEDOUT' ||
    status === 504 ||
    status === 408
  )
    return new WatchFault('TIMEOUT');
  if (status === 404 || status === 503 || status === 502 || error instanceof TypeError || cause)
    return new WatchFault('UNAVAILABLE');
  return new WatchFault('INTERNAL');
}

const str = z.string();
const nonempty = str.min(1);
const ms = z.int().nonnegative();
const status = z.enum(['running', 'succeeded', 'failed', 'skipped']);
const workspace = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('personal') }),
  z.strictObject({
    type: z.literal('unmanaged'),
    path: nonempty.nullable(),
    branch: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('existing'), name: nonempty }),
      z.strictObject({ kind: z.literal('new'), baseBranch: nonempty }),
    ]).optional(),
  }),
  z.strictObject({
    type: z.literal('managed-worktree'),
    baseBranch: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('named'), name: nonempty }),
      z.strictObject({ kind: z.literal('default') }),
    ]),
  }),
]);
const agent = z.strictObject({
  mode: z.literal('agent'),
  prompt: nonempty,
  providerId: nonempty,
  model: nonempty,
  reasoningLevel: nonempty,
  permissionMode: z.enum(['accept-edits', 'auto', 'full']),
  serviceTier: nonempty.optional(),
  targetThreadId: nonempty.optional(),
  environment: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('reuse'), environmentId: nonempty }),
    z.strictObject({ type: z.literal('project-default') }),
    z
      .strictObject({ type: z.literal('host'), hostId: nonempty.optional(), workspace })
      .refine(env => env.workspace.type === 'personal' || env.hostId !== undefined),
  ]),
});
const script = z.strictObject({
  mode: z.literal('script'),
  interpreter: z.enum(['bash', 'sh', 'node', 'python3']).optional(),
  script: nonempty.max(262144).optional(),
  scriptFile: nonempty.optional(),
  storedScriptPath: nonempty.optional(),
  timeoutMs: z.int().positive().max(900000),
  env: z.record(str, str).optional(),
  workingDirectory: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('automation-storage') }),
    z.strictObject({ type: z.literal('project') }),
    z.strictObject({ type: z.literal('path'), path: nonempty }),
  ]),
});
const identity = { id: watchTarget.shape.automationId, projectId: watchTarget.shape.projectId, name: str };
const automation = z.strictObject({
  ...identity,
  enabled: z.boolean(),
  trigger: watchTrigger,
  execution: z.discriminatedUnion('mode', [agent, script]),
  origin: z.enum(['human', 'app', 'agent']),
  createdByThreadId: nonempty.nullable(),
  nextRunAt: ms.nullable(),
  lastRunAt: ms.nullable(),
  runCount: ms,
  lastRunStatus: status.nullable(),
  lastRunThreadId: nonempty.nullable(),
  lastError: str.nullable(),
  createdAt: ms,
  updatedAt: ms,
});
const detail = automation.extend({
  execution: z.discriminatedUnion('mode', [
    agent,
    script.extend({ resolvedWorkingDirectory: nonempty.nullable() }),
  ]),
});
export type AutomationDetail = z.infer<typeof detail>;
const scriptFields = {
  ...script.pick({ interpreter: true, script: true, env: true }).shape,
  scriptFile: nonempty.max(200).optional(),
  timeoutMs: script.shape.timeoutMs.optional(),
  workingDirectory: script.shape.workingDirectory.refine(directory => directory.type !== 'path' ||
    (directory.path.length <= 4096 && !/\p{Cc}/u.test(directory.path) &&
      (posix.isAbsolute(directory.path) || win32.isAbsolute(directory.path)))).optional(),
};
const agentWrite = agent.extend({ reasoningLevel: nonempty.optional() });
const scriptWrite = z.strictObject({ mode: z.literal('script'), ...scriptFields })
  .refine(value => Boolean(value.script) !== Boolean(value.scriptFile));
const execution = z.discriminatedUnion('mode', [agentWrite, scriptWrite]);
export type AutomationExecution = z.infer<typeof execution>;
const automationName = nonempty.max(200);
const createInput = z.strictObject({
  projectId: watchTarget.shape.projectId, name: automationName, enabled: z.boolean().optional(),
  trigger: routineTrigger, execution,
});
const nonemptyPatch = (value: Record<string, unknown>) => Object.values(value).some(field => field !== undefined);
const agentPatch = agentWrite.pick({
  prompt: true, providerId: true, model: true, reasoningLevel: true, serviceTier: true, permissionMode: true,
}).partial().extend({
  serviceTier: nonempty.nullable().optional(),
  target: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('target-thread'), threadId: nonempty }),
    z.strictObject({ type: z.literal('environment'), environment: agent.shape.environment }),
  ]).optional(),
}).refine(nonemptyPatch);
const scriptPatch = z.strictObject(scriptFields).refine(value => nonemptyPatch(value) && (!value.scriptFile || !!value.script));
const updateInput = watchTarget.extend({
  name: automationName.optional(), trigger: routineTrigger.optional(), execution: execution.optional(),
  agent: agentPatch.optional(), script: scriptPatch.optional(),
}).refine(({ projectId, automationId, ...patch }) => nonemptyPatch(patch) &&
  [patch.execution, patch.agent, patch.script].filter(Boolean).length <= 1);
export type AutomationUpdate = Omit<z.infer<typeof updateInput>, keyof WatchTarget>;
export function validateFutureTrigger(trigger: z.infer<typeof routineTrigger>, now = Date.now()) {
  if (trigger.triggerType === 'once' && trigger.runAt <= now)
    throw new WatchFault('INVALID_AUTOMATION', 'Дата однократного запуска должна быть в будущем.');
}
const problem = z.discriminatedUnion('problem', [
  z.strictObject({ ...identity, problem: z.literal('invalid-stored-data') }),
  automation.extend({
    problem: z.literal('missing-agent-prompt'),
    execution: agent.extend({ prompt: z.literal('') }),
  }),
]);
const read = z.union([automation, problem]);
const run = z.strictObject({
  id: nonempty,
  automationId: nonempty,
  runMode: z.enum(['script', 'agent']),
  threadId: nonempty.nullable(),
  status,
  trigger: z.enum(['manual', 'schedule']),
  skipReason: str.nullable(),
  error: str.nullable(),
  output: str.nullable(),
  exitCode: z.int().nullable(),
  scheduledFor: ms,
  startedAt: ms,
  finishedAt: ms.nullable(),
});
const page = z.strictObject({ runs: z.array(run), nextCursor: nonempty.nullable() });
export type Automation = z.infer<typeof automation>;
type Run = z.infer<typeof run>;

const secretRedactions = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/gi,
  /\bsk-[A-Za-z0-9_-]{6,}/gi,
  /\bAIza[A-Za-z0-9_-]{20,}/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\bBearer[ \t]+[A-Za-z0-9_~+/.-]{8,}={0,2}/gi,
  /\bBasic[ \t]+[A-Za-z0-9+/]{4,}={0,2}/gi,
];

export function redactSecrets(value: string) {
  let result = value;
  for (const pattern of secretRedactions) result = result.replace(pattern, '[redacted]');
  return result;
}

export function clippedExcerpt(value: string, limit = 240) {
  const clean = redactSecrets(value.replace(/\p{Cc}+/gu, ' ')).trim();
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function runErrorDetail(r: Run) {
  if (r.status !== 'failed') return null;
  if (r.error?.trim()) return clippedExcerpt(r.error);
  const line = r.output?.split(/\r?\n/).filter(part => part.trim()).at(-1);
  return line ? clippedExcerpt(line) : null;
}

export function recipient(a: Automation) {
  return a.execution.mode === 'script' ? a.execution.env?.BB_WATCH_THREAD_ID : a.execution.targetThreadId;
}

export function runView(r: Run, recognized: boolean, locale: Locale = 'en'): RunView {
  let outcome: RunView['outcome'] = 'success';
  let count = null;
  let summary = null;
  if (r.status === 'running') outcome = 'running';
  if (r.status === 'failed') {
    outcome = 'error';
    summary = r.exitCode === null ? serverText(locale, 'Ошибка выполнения.') : serverText(locale, 'Код выхода: {code}.', { code: r.exitCode });
  }
  if (r.status === 'skipped') {
    const suppressed = r.skipReason === 'wakeAgent false';
    outcome =
      r.runMode === 'script' && r.exitCode === 0 && (suppressed || (recognized && r.skipReason === 'empty output'))
        ? 'quiet'
        : 'skipped';
    if (suppressed) summary = serverText(locale, 'Сценарий подавил уведомление.');
    else if (outcome === 'skipped')
      summary =
        r.skipReason === 'empty output'
          ? serverText(locale, 'Пустой вывод.')
          : /interrupt/i.test(r.skipReason ?? '')
            ? serverText(locale, 'Прогон прерван.')
            : serverText(locale, 'Раннер пропустил выполнение. Подробности в Automations.');
  }
  if (recognized && r.runMode === 'script' && r.status === 'succeeded' && r.exitCode === 0) {
    const match = /^bb watch: ([1-9]\d*) actionable changes(?: sent)?(?:\r?\n)?(?![\s\S])/.exec(r.output ?? '');
    if (match && Number.isSafeInteger(Number(match[1]))) {
      outcome = 'events';
      count = Number(match[1]);
    }
  }
  return {
    id: r.id,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    trigger: r.trigger,
    status: r.status,
    outcome,
    count,
    exitCode: r.exitCode,
    summary,
    errorDetail: runErrorDetail(r),
    runThreadId: r.threadId ?? null,
  };
}

export function automationsAdapter(sdk: BbPluginApi['sdk'], getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  async function rpc<T>(method: string, input: JsonValue, outputSchema: z.ZodType<T>, write = false) {
    try {
      return await sdk.plugins.callRpc({
        pluginId: 'automations',
        method,
        input,
        outputSchema,
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      throw externalFault(error, write);
    }
  }
  function list(input: { projectId: string } | { targetThreadId: string }) {
    return rpc('automations_list', input, z.array(read));
  }
  function checkPair(a: { projectId: string; id: string }, k: WatchTarget) {
    if (a.projectId !== k.projectId || a.id !== k.automationId) throw new WatchFault('TARGET_CHANGED');
  }
  async function get(k: WatchTarget) {
    let item;
    try {
      item = await rpc('automations_get', k, z.union([detail, problem]));
    } catch (error) {
      if (error instanceof WatchFault && error.code === 'INTERNAL') {
        const records = await list({ projectId: k.projectId });
        if (!records.some(a => a.projectId === k.projectId && a.id === k.automationId))
          throw new WatchFault('NOT_FOUND');
      }
      throw error;
    }
    checkPair(item, k);
    return item;
  }
  async function candidates(thread: { id: string; projectId: string }, projectId?: string) {
    const queries = projectId
      ? [list({ projectId })]
      : [list({ targetThreadId: thread.id }), list({ projectId: thread.projectId })];
    const results = await Promise.allSettled(queries);
    if (results.every(r => r.status === 'rejected')) throw results[0].reason;
    const found = new Map<string, Candidate>();
    for (const [i, result] of results.entries()) {
      if (result.status !== 'fulfilled') continue;
      for (const a of result.value) {
        if ('problem' in a || ((projectId || i === 1) && a.projectId !== (projectId ?? thread.projectId)))
          continue;
        const explicit = recipient(a);
        if (explicit !== undefined && explicit !== thread.id) continue;
        const match =
          explicit === thread.id ? (a.execution.mode === 'script' ? 'watch-env' : 'target-thread') : 'manual';
        if (!projectId && (match === 'manual' || (i === 1 && match !== 'watch-env'))) continue;
        found.set(a.projectId + '/' + a.id, {
          target: { projectId: a.projectId, automationId: a.id },
          mode: a.execution.mode,
          name: a.name,
          enabled: a.enabled,
          match,
          updatedAt: a.updatedAt,
        });
      }
    }
    return { items: [...found.values()], partial: results.some(r => r.status === 'rejected') };
  }
  async function history(k: WatchTarget, recognized: boolean) {
    const runs: RunView[] = [];
    let lastCompleted: RunView | null = null;
    function normalize(records: Run[]) {
      return records.map(r => {
        if (r.automationId !== k.automationId) throw new WatchFault('TARGET_CHANGED');
        return runView(r, recognized, getLocale());
      });
    }
    try {
      const first = await rpc('automations_runs', { ...k, limit: 10 }, page);
      runs.push(...normalize(first.runs));
      lastCompleted = runs.find(r => r.status !== 'running') ?? null;
      if (!lastCompleted && first.nextCursor) {
        const next = await rpc('automations_runs', { ...k, limit: 10, cursor: first.nextCursor }, page);
        lastCompleted = normalize(next.runs).find(r => r.status !== 'running') ?? null;
      }
      return { runs, lastCompleted, historyState: 'ready' as const };
    } catch {
      return { runs, lastCompleted, historyState: 'unavailable' as const };
    }
  }
  async function host(a: Automation) {
    const execution = a.execution;
    const id =
      execution.mode === 'script'
        ? ((await sdk.system.config().catch(() => null))?.primaryHostId ?? null)
        : execution.environment.type === 'host'
          ? (execution.environment.hostId ?? null)
          : null;
    const name = id && (await sdk.hosts.list().catch(() => [])).find(h => h.id === id)?.name;
    const label =
      execution.mode === 'script' ? (name ? name + text(' · сервер BB') : text('Сервер BB')) : name || text('Окружение треда');
    return { id, label };
  }

  // Cache only badge fields. In-flight reads share a promise and cannot repopulate an invalidated entry.
  type Badge = { paused: boolean; failed: boolean };
  const cache = new Map<string, { expires: number; data: Promise<Map<string, Badge>> }>();
  async function badges(projectId: string) {
    const now = Date.now();
    for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key);
    let entry = cache.get(projectId);
    if (!entry) {
      const data = list({ projectId }).then(rows => {
        const values = new Map<string, Badge>();
        for (const a of rows)
          if (a.projectId === projectId && !('problem' in a))
            values.set(a.id, { paused: !a.enabled, failed: a.lastRunStatus === 'failed' });
        return values;
      });
      entry = { expires: now + 30000, data };
      cache.set(projectId, entry);
    }
    try {
      const values = await entry.data;
      if (cache.get(projectId) !== entry || entry.expires <= Date.now()) throw new WatchFault('CONFLICT');
      return values;
    } catch (error) {
      if (cache.get(projectId) === entry) cache.delete(projectId);
      throw error;
    }
  }
  return {
    get,
    list,
    candidates,
    history,
    host,
    badges,
    invalidate: (projectId: string) => cache.delete(projectId),
    async create(input: z.infer<typeof createInput>) {
      const parsed = createInput.safeParse(input);
      if (!parsed.success) throw new WatchFault('INVALID_AUTOMATION');
      validateFutureTrigger(parsed.data.trigger);
      const response = await rpc('automations_create', { ...parsed.data, origin: 'app' }, z.union([detail, automation]), true);
      if (response.projectId !== input.projectId) throw new WatchFault('TARGET_CHANGED');
      return response;
    },
    async update(k: WatchTarget, patch: AutomationUpdate) {
      const parsed = updateInput.safeParse({ ...k, ...patch });
      if (!parsed.success) throw new WatchFault('INVALID_AUTOMATION');
      if (parsed.data.trigger) validateFutureTrigger(parsed.data.trigger);
      checkPair(await rpc('automations_update', parsed.data, z.union([detail, automation]), true), k);
    },
    async delete(k: WatchTarget) {
      await rpc('automations_delete', k, z.strictObject({ ok: z.literal(true) }), true);
    },
    async runs(k: WatchTarget, recognized: boolean, cursor?: string) {
      const records = await rpc('automations_runs', { ...k, limit: 50, ...(cursor ? { cursor } : {}) }, page);
      return { runs: records.runs.map(r => {
        if (r.automationId !== k.automationId) throw new WatchFault('TARGET_CHANGED');
        return runView(r, recognized, getLocale());
      }), nextCursor: records.nextCursor };
    },
    async requireActiveScriptRun(k: WatchTarget, runId: string) {
      const records = await rpc('automations_runs', { ...k, limit: 50 }, page);
      const active = records.runs.find(run => run.id === runId && run.automationId === k.automationId &&
        run.runMode === 'script' && run.status === 'running');
      if (!active) throw new WatchFault('TARGET_CHANGED');
      return active.trigger;
    },
    async setEnabled(k: WatchTarget, enabled: boolean) {
      checkPair(await rpc(enabled ? 'automations_resume' : 'automations_pause', k, z.union([detail, automation]), true), k);
    },
    async run(k: WatchTarget, requestId: string, recognized: boolean) {
      const result = await rpc(
        'automations_run',
        { ...k, idempotencyKey: 'bb-pals:' + requestId },
        z.strictObject({ run }),
      );
      if (result.run.automationId !== k.automationId) throw new WatchFault('TARGET_CHANGED');
      return runView(result.run, recognized, getLocale());
    },
  };
}
