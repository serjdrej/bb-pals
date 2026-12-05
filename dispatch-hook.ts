import { defaultServerLocale, serverText } from './server-i18n.ts';
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from '@get-bb/plugin-sdk';
import type { Database, Transaction } from './assistant-storage.ts';
import { autonomyRanks, effectiveLevel, localDayStartMs, type AutonomyLevel } from './autonomy-policy.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { recordDecision } from './decision-log.ts';
import { parseAllowedTellThreadsJson } from './rpc.ts';

export const ticketTtlMs = 120_000;
export const deferredTtlMs = 24 * 60 * 60 * 1000;
export const maxConsecutiveBotTells = 2;
const botLoopWindowMs = 10 * 60 * 1000;
const pausedMessage = 'Автономность помощников приостановлена.';
const trippedMessage = 'Автономность ограничена после проверки worktree.';
const proceed = { action: 'proceed' } as const;
export const parallelMessage = 'Автономный запуск отложен: все слоты заняты';
export const worktreeProvider = 'git-worktree';

export function isManagedWorktree(environment: NonNullable<MessageDispatchHookContext['environment']>) {
  return environment.managed && environment.isWorktree && environment.isGitRepo &&
    (environment.workspaceProvisionType === 'managed-worktree' || isWorktreeProvider(environment.environmentProviderId));
}

function isWorktreeProvider(id: string | null) {
  return id === worktreeProvider || id === 'managed-worktree';
}

export function activeAutonomySlots(db: Database, excludeDecision: string | null = null) {
  return (db.prepare(`SELECT count(*) AS n FROM assistant_work_launches WHERE autonomy_level IS NOT NULL
    AND (? IS NULL OR decision_id IS NOT ?) AND (state IN ('reserved','submitting') OR
      (state='linked' AND settled_at IS NULL AND observe_state NOT IN ('settled_idle','failed','gone')))`)
    .get(excludeDecision, excludeDecision) as { n: number }).n;
}

type Binding = {
  id: string; level: AutonomyLevel; trippedAt: number | null; allowedTellThreads: string[];
  egressScope: 'allowlist_and_children' | 'project' | 'any'; dailyEgressLimit: number;
  rootThreadId: string; projectId: string | null; timezone: string | null;
};
type ThreadInfo = { id: string; parentThreadId: string | null; projectId: string };

const cacheLimit = 500;
const cacheTtlMs = 60_000;
const negativeTtlMs = 5_000;
const ancestorHops = 4;

export function dispatchHook(bb: Pick<BbPluginApi, 'pluginId' | 'sdk' | 'events'>, db: Database, transaction: Transaction,
  now = Date.now, getLocale = defaultServerLocale) {
  const reject = (message: string) => ({ action: 'reject', message: serverText(getLocale(), message) } as const);
  const binding = db.prepare(`SELECT p.id, p.autonomy_level AS level, p.autonomy_tripped_at AS trippedAt,
      p.allowed_tell_threads_json AS allowedTellThreadsJson,
      p.autonomy_egress_scope AS egressScope, p.autonomy_daily_egress_limit AS dailyEgressLimit,
      NULL AS projectId, p.push_timezone AS timezone
    FROM assistant_profiles p WHERE p.root_thread_id=?
    UNION ALL
    SELECT p.id, min(p.autonomy_level,l.autonomy_level),
      CASE WHEN l.guard_state='tripped' THEN l.guard_checked_at ELSE p.autonomy_tripped_at END,
      p.allowed_tell_threads_json, p.autonomy_egress_scope, p.autonomy_daily_egress_limit,
      l.project_id, p.push_timezone
    FROM assistant_work_launches l JOIN assistant_profiles p ON p.id=l.assistant_id
      LEFT JOIN assistant_decisions d ON d.id=l.decision_id AND d.outcome='allowed'
    WHERE l.autonomy_level IS NOT NULL AND ((l.state='linked' AND l.thread_id=?) OR
      (l.state='submitting' AND d.thread_id=?)) LIMIT 1`);
  const findBinding = (id: string): Binding | undefined => {
    const row = binding.get(id, id, id) as
      (Omit<Binding, 'allowedTellThreads' | 'rootThreadId'> & { allowedTellThreadsJson: string }) | undefined;
    return row && { ...row, rootThreadId: id, allowedTellThreads: parseAllowedTellThreadsJson(row.allowedTellThreadsJson) };
  };

  // message.dispatch runs under a server-wide lock, so parent resolution relies on
  // a small TTL cache passively warmed by thread events; only a cold cache calls the SDK.
  const threads = new Map<string, { at: number; thread: ThreadInfo | null }>();
  function remember(id: string, thread: ThreadInfo | null) {
    threads.delete(id);
    threads.set(id, { at: now(), thread });
    while (threads.size > cacheLimit) threads.delete(threads.keys().next().value!);
  }
  function warm(thread: { id: string; parentThreadId?: string | null; projectId?: string } | null | undefined) {
    if (!thread?.id || typeof thread.projectId !== 'string') return;
    remember(thread.id, { id: thread.id, parentThreadId: thread.parentThreadId ?? null, projectId: thread.projectId });
  }
  for (const event of ['thread.active', 'thread.idle', 'thread.archived', 'thread.unarchived', 'thread.deleted'] as const)
    bb.events.on(event, ({ thread }) => warm(thread));

  async function lookupThread(id: string): Promise<ThreadInfo | null> {
    const hit = threads.get(id);
    if (hit && now() - hit.at < (hit.thread ? cacheTtlMs : negativeTtlMs)) return hit.thread;
    try {
      const thread = await bb.sdk.threads.get({ threadId: id, signal: AbortSignal.timeout(1500) });
      warm(thread);
      return threads.get(id)?.thread ?? null;
    } catch {
      remember(id, null);
      return null;
    }
  }

  // An unbound sender (e.g. bash-spawned child thread) inherits the binding of its
  // closest bound ancestor, closing the L0/L1 `bb thread spawn` egress bypass.
  async function resolveBinding(threadId: string): Promise<Binding | undefined> {
    const direct = findBinding(threadId);
    if (direct) return direct;
    const seen = new Set([threadId]);
    let current = threadId;
    for (let hop = 0; hop < ancestorHops; hop++) {
      const info = await lookupThread(current);
      if (!info?.parentThreadId || seen.has(info.parentThreadId)) return undefined;
      seen.add(info.parentThreadId);
      const ancestor = findBinding(info.parentThreadId);
      if (ancestor) return ancestor;
      current = info.parentThreadId;
    }
    return undefined;
  }

  async function projectOf(sender: Binding): Promise<string | null> {
    if (sender.projectId) return sender.projectId;
    return (await lookupThread(sender.rootThreadId))?.projectId ?? null;
  }

  // A human writing into any thread of either Pal resets their bot-to-bot streak.
  const humanResetAt = new Map<string, number>();
  function noteHumanActivity(threadId: string) {
    const owner = findBinding(threadId);
    if (owner) humanResetAt.set(owner.id, now());
  }

  function pairLoopReached(sender: Binding, targetOwner: Binding, at: number): boolean {
    const since = Math.max(at - botLoopWindowMs, humanResetAt.get(sender.id) ?? 0, humanResetAt.get(targetOwner.id) ?? 0);
    const rows = db.prepare(`SELECT assistant_id,thread_id FROM assistant_decisions
      WHERE action='egress' AND outcome='allowed' AND created_at>=? AND assistant_id IN (?,?)
      ORDER BY created_at DESC,id DESC LIMIT 20`).all(since, sender.id, targetOwner.id) as
      { assistant_id: string; thread_id: string | null }[];
    let consecutive = 0;
    for (const row of rows) {
      const otherId = row.assistant_id === sender.id ? targetOwner.id : sender.id;
      if (!row.thread_id || findBinding(row.thread_id)?.id !== otherId) continue;
      consecutive += 1;
      if (consecutive >= maxConsecutiveBotTells) return true;
    }
    return false;
  }

  async function egress(threadId: string, thread: ThreadInfo & { projectId: string }, senderThreadId: string,
    sender: Binding, paused: boolean, epoch: number): Promise<MessageDispatchHookDecision> {
    const at = now();
    const tripped = sender.trippedAt !== null;
    const level = effectiveLevel(sender.level, sender.trippedAt);
    const elevated = autonomyRanks[level] >= 2;
    const directChild = thread.parentThreadId !== null && thread.parentThreadId === sender.rootThreadId;
    const allowlisted = sender.allowedTellThreads.includes(threadId);
    let allowed = false;
    let policy = 'thread_tell';
    let reason = 'Для отправки в другой тред нужен уровень L2/L3 или явное разрешение целевого треда в настройках автономности.';
    if (paused) {
      policy = 'global_pause';
      reason = pausedMessage;
    } else if (tripped) {
      policy = 'tripwire';
      reason = trippedMessage;
    } else if (autonomyRanks[level] >= 1) {
      let scoped = true;
      if (directChild) {
        policy = 'thread_tell_child';
        reason = 'Отправка в собственный дочерний тред разрешена.';
      } else if (allowlisted) {
        policy = 'thread_tell_allowlist';
        reason = 'Отправка в тред из списка разрешённых целей разрешена.';
      } else if (!elevated) {
        scoped = false;
      } else if (sender.egressScope === 'any') {
        policy = 'egress_scope';
        reason = 'Отправка из автономного треда разрешена.';
      } else if (sender.egressScope === 'project') {
        const projectId = await projectOf(sender);
        scoped = projectId !== null && thread.projectId === projectId;
        policy = 'egress_scope';
        reason = 'Отправка из автономного треда разрешена.';
      } else {
        scoped = false;
      }
      if (!scoped) {
        policy = elevated ? 'egress_scope' : 'thread_tell';
        reason = elevated ? 'Целевой тред не входит в область отправки помощника.'
          : 'Для отправки в другой тред нужен уровень L2/L3 или явное разрешение целевого треда в настройках автономности.';
      } else if (!elevated) {
        allowed = true;
      } else {
        const timezone = sender.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        const dayStart = localDayStartMs(at, timezone);
        const usedToday = (db.prepare(`SELECT count(*) AS count FROM assistant_decisions
          WHERE assistant_id=? AND action='egress' AND outcome='allowed' AND created_at BETWEEN ? AND ?`)
          .get(sender.id, dayStart, at) as { count: number }).count;
        if (usedToday >= sender.dailyEgressLimit) {
          policy = 'egress_budget';
          reason = 'Дневной лимит отправок в другие треды исчерпан.';
        } else {
          const targetOwner = await resolveBinding(threadId);
          if (targetOwner && targetOwner.id !== sender.id && pairLoopReached(sender, targetOwner, at)) {
            policy = 'egress_loop';
            reason = 'Обмен сообщениями между помощниками приостановлен во избежание цикла.';
          } else {
            allowed = true;
          }
        }
      }
    }
    recordDecision(db, { epoch, assistantId: sender.id, level, action: 'egress', policy,
      outcome: allowed ? 'allowed' : 'rejected', reason,
      threadId, metadata: { senderThreadId } }, at);
    return allowed ? proceed : reject(reason);
  }

  async function checkMessage(thread: MessageDispatchHookContext['thread'],
    { initiator, senderThreadId, originPluginId }: Pick<MessageDispatchHookContext, 'initiator' | 'senderThreadId' | 'originPluginId'>) {
    const threadId = thread.id;
    if (initiator === 'system' || (initiator === 'user' && originPluginId !== 'automations')) {
      if (initiator === 'user') noteHumanActivity(threadId);
      return proceed;
    }
    const { paused, epoch } = readGlobalAutonomy(db);
    if (initiator === 'agent' && senderThreadId && senderThreadId !== threadId) {
      const sender = await resolveBinding(senderThreadId);
      if (sender) return egress(threadId, thread, senderThreadId, sender, paused, epoch);
    }
    if (paused && ((originPluginId === 'automations' &&
      db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?').get(threadId)) ||
      db.prepare(`SELECT 1 FROM assistant_work_launches
        WHERE thread_id=? AND autonomy_level IS NOT NULL
        UNION ALL SELECT 1 FROM assistant_decisions d JOIN assistant_work_launches l ON l.decision_id=d.id
        WHERE d.thread_id=? AND l.state='submitting' AND l.autonomy_level IS NOT NULL LIMIT 1`).get(threadId, threadId))) {
      const owner = findBinding(threadId);
      recordDecision(db, { epoch, assistantId: owner?.id ?? null, level: owner?.level ?? null,
        action: 'egress', policy: 'global_pause', outcome: 'rejected', reason: pausedMessage,
        threadId, metadata: { senderThreadId, originPluginId } }, now());
      return reject(pausedMessage);
    }
    return proceed;
  }
  return async (ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> => {
    let ours = false;
    try {
      warm(ctx.thread);
      const submission = ctx.experimental_submission;
      const data = submission?.data;
      const ticket = data && typeof data === 'object' && !Array.isArray(data) ? data.ticket : null;
      ours = submission?.pluginId === bb.pluginId && ticket != null;
      if (ours && ctx.attempt !== 'join-turn') return transaction(() => {
        const invalid = () => reject('Билет автономного запуска недействителен или истёк.');
        if (typeof ticket !== 'string') return invalid();
        const at = now();
        const row = db.prepare(`SELECT d.id,d.epoch,d.outcome,d.updated_at,l.project_id,
          p.autonomy_level,p.autonomy_tripped_at FROM assistant_decisions d
          JOIN assistant_work_launches l ON l.decision_id=d.id JOIN assistant_profiles p ON p.id=l.assistant_id
          WHERE d.ticket=? AND d.action='launch' AND l.autonomy_level IS NOT NULL AND l.state='submitting'`)
          .get(ticket) as { id: string; epoch: number; outcome: string; updated_at: number; project_id: string;
            autonomy_level: AutonomyLevel; autonomy_tripped_at: number | null } | undefined;
        if (!row || row.outcome !== 'pending' || at - row.updated_at > ticketTtlMs) return invalid();
        const worktree = ctx.environment ? isManagedWorktree(ctx.environment)
          : ctx.environmentIntent?.kind === 'provider' && isWorktreeProvider(ctx.environmentIntent.environmentProviderId);
        if (ctx.requestedExecution.permissionMode !== 'accept-edits' || !worktree || ctx.thread.projectId !== row.project_id ||
          ctx.thread.originPluginId !== bb.pluginId || ctx.thread.parentThreadId || ctx.thread.sourceThreadId ||
          ctx.thread.lifecycleOwnerThreadId || ctx.thread.deletedAt != null)
          return reject('Для автономного запуска нужны accept-edits и отдельный worktree проекта.');
        const global = readGlobalAutonomy(db);
        if (global.paused || global.epoch !== row.epoch || row.autonomy_tripped_at !== null || autonomyRanks[row.autonomy_level] < 2)
          return reject('Допуск к автономному запуску отозван.');
        if (activeAutonomySlots(db, row.id) >= global.maxParallel) {
          db.prepare(`UPDATE assistant_decisions SET outcome='deferred',policy='parallel_limit',reason=?,ticket=NULL,
            claim_ticket=NULL,expires_at=coalesce(expires_at,?),deferred_until=NULL,updated_at=? WHERE id=?`)
            .run(parallelMessage, at + deferredTtlMs, at, row.id);
          db.prepare("UPDATE assistant_work_launches SET state='failed',claim_ticket=NULL,updated_at=? WHERE decision_id=?")
            .run(at, row.id);
          return reject(parallelMessage);
        }
        db.prepare(`UPDATE assistant_decisions SET outcome='allowed',thread_id=?,updated_at=? WHERE id=?`)
          .run(ctx.thread.id, at, row.id);
        return proceed;
      });
      let rejected: ReturnType<typeof reject> | undefined;
      for (const message of ctx.queuedMessages?.length ? ctx.queuedMessages : [ctx]) {
        const decision = await checkMessage(ctx.thread, message);
        if (decision.action === 'reject') rejected ??= decision;
      }
      return rejected ?? proceed;
    } catch {
      return ours ? reject('Не удалось проверить билет автономного запуска.') : proceed;
    }
  };
}
