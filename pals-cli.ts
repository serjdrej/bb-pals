import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import type { NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { z } from 'zod';
import { clippedExcerpt, failure, WatchFault } from './automations-adapter.ts';
import type { StoredProfile, Transaction } from './assistant-storage.ts';
import type { inboxService } from './inbox-service.ts';
import type { memoryService } from './memory-service.ts';
import { recommend, type modelAdvisor } from './model-advisor.ts';
import type { routineService } from './routine-service.ts';
import type { sessionFreshness } from './session-freshness.ts';
import type { templateService } from './template-service.ts';
import {
  catalogId, catalogModelId, maxStateMemoryChars, modelEffort, parseAllowedTellThreadsJson, preferences, profileId, routineId, routineSpec, watchConfig,
  type AssistantPreferences, type MemoryBlock, type ModelCatalogEntry, type Result, type RoutineSpec,
  type RoutineView, type RpcData, type RpcInput, type WatchConfig,
} from './rpc.ts';
import { serverTranslator } from './server-i18n.ts';
import type { Locale } from './i18n.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];
type ScanResult = { threads: Map<string, Thread>; conflicts: Set<string>; unconfirmed: Set<string> };
type AutonomyLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type PalsCliProfile = StoredProfile & {
  avatar_json: string | null;
  created_at: number;
  updated_at: number | null;
  autonomy_level: AutonomyLevel;
  autonomy_tripped_at: number | null;
  allowed_tell_threads_json: string;
};

type Options = {
  message?: string;
  project?: string;
  host?: string;
  provider?: string;
  model?: string;
  reasoning?: string;
};

type Deps = {
  routines: ReturnType<typeof routineService>;
  memory: ReturnType<typeof memoryService>;
  inbox: Pick<ReturnType<typeof inboxService>, 'list' | 'get' | 'setState'>;
  sessions: Pick<ReturnType<typeof sessionFreshness>, 'status' | 'apply'>;
  models: ReturnType<typeof modelAdvisor>;
  templates: Pick<ReturnType<typeof templateService>, 'export' | 'import'>;
  transaction: Transaction;
  readProfile(id: string): PalsCliProfile | undefined;
  readProfiles(): PalsCliProfile[];
  routineCount(id: string): number;
  writeProfile(id: string, name: string, instructions: string, selected: AssistantPreferences, avatarJson: string | null): void;
  updateProfile(input: { id: string; name: string; instructions: string; preferences: AssistantPreferences; avatarJson: string | null }): Promise<{ id: string }>;
  scan(): Promise<ScanResult>;
  startProfile(id: string, request: NewThreadRequest): Promise<{ threadId: string }>;
  setArchived(input: RpcInput<'setArchived'>): Promise<Result<RpcData<'setArchived'>>>;
  deleteProfile(input: RpcInput<'deleteProfile'>): Promise<Result<RpcData<'deleteProfile'>>>;
  invalidate(tags: string[]): void;
  getLocale(): Locale;
};

const jsonOption = { type: 'boolean', description: 'Вывести результат в JSON.' } as const;
const placementOptions = {
  project: { type: 'string', description: 'ID проекта BB.' },
  host: { type: 'string', description: 'ID машины BB.' },
} as const;
const modelOptions = {
  provider: { type: 'string', description: 'ID провайдера модели.' },
  model: { type: 'string', description: 'Имя модели.' },
  reasoning: { type: 'string', description: 'Уровень reasoning модели.' },
} as const;
const launchOptions = { ...placementOptions, ...modelOptions,
  message: { type: 'string', description: 'Первое пользовательское сообщение корневого чата.' },
} as const;
const routinePlacementOptions = {
  ...placementOptions,
  disabled: { type: 'boolean', description: 'Создать рутину выключенной.' },
  json: jsonOption,
} as const;

const memoryInput = z.strictObject({
  key: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(80),
  body: z.string().min(1).max(1000),
});

function validatePalId(id: string, text: ReturnType<typeof serverTranslator>) {
  if (!profileId.safeParse(id).success) throw new WatchFault('INVALID_CONFIG', text('Некорректный идентификатор помощника.'));
}

function validateRoutineId(id: string, text: ReturnType<typeof serverTranslator>) {
  if (!routineId.safeParse(id).success) throw new WatchFault('INVALID_CONFIG', text('Некорректный идентификатор рутины.'));
}

function parseSchema<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WatchFault('INVALID_CONFIG', message);
  return parsed.data;
}

function compactMemory(block: MemoryBlock) {
  const { assistantId: _, ...safe } = block;
  return safe;
}

function routineSummary(view: RoutineView) {
  const spec = view.spec;
  return {
    routineId: view.routineId,
    name: spec?.name ?? view.automation?.name ?? view.routineId,
    kind: view.kind,
    state: view.state,
    enabled: spec?.enabled ?? view.automation?.enabled ?? false,
    trigger: spec?.trigger ?? view.automation?.trigger ?? null,
    watchConfig: spec?.kind === 'watcher' ? spec.watchConfig : null,
    projectId: view.projectId,
    automationId: view.automationId,
    health: view.health,
    lastRunStatus: view.automation?.lastRunStatus ?? null,
    lastError: view.automation?.lastError ? clippedExcerpt(view.automation.lastError) : null,
  };
}

function autonomyNote(text: ReturnType<typeof serverTranslator>) {
  return text('Этот помощник создан через CLI на уровне L1 (только предложения). Если задаче нужны уровни L2 или L3, явно сообщите пользователю в чате, что нужно вручную переключить уровень автономности этого помощника в настройках Pals UI.');
}

function settingsPath(id: string) {
  return `pals/${id}/edit`;
}

function output(value: unknown, json: boolean, human: string) {
  return { exitCode: 0, stdout: json ? JSON.stringify(value) + '\n' : human };
}

function parsePullTargets(values: string[] | undefined, text: ReturnType<typeof serverTranslator>) {
  return (values ?? []).map(value => {
    const match = /^([^#\s]+\/[^#\s]+)#([1-9][0-9]*)$/.exec(value.trim());
    const number = match ? Number(match[2]) : NaN;
    if (!match || !Number.isSafeInteger(number)) throw new WatchFault('INVALID_CONFIG', text('Некорректная цель PR. Используйте owner/repo#number.'));
    return { repo: match[1], number };
  });
}

function parseBranchTargets(values: string[] | undefined, text: ReturnType<typeof serverTranslator>) {
  return (values ?? []).map(raw => {
    const value = raw.trim();
    const at = value.lastIndexOf('@');
    const repo = at > 0 ? value.slice(0, at) : '';
    const branch = at > 0 ? value.slice(at + 1) : '';
    if (!repo || !branch) throw new WatchFault('INVALID_CONFIG', text('Некорректная цель ветки. Используйте owner/repo@branch.'));
    return { repo, branch };
  });
}

function parseWatchTargets(releases: string[] | undefined, pulls: string[] | undefined, text: ReturnType<typeof serverTranslator>,
  v2: { tags?: string[]; repoPulls?: string[]; branches?: string[] } = {}): WatchConfig {
  const releaseTargets = (releases ?? []).map(value => value.trim());
  const hasV2 = !!(v2.tags?.length || v2.repoPulls?.length || v2.branches?.length);
  const parsed = watchConfig.safeParse(hasV2 ? {
    version: 2,
    releases: releaseTargets,
    pulls: parsePullTargets(pulls, text),
    tags: (v2.tags ?? []).map(value => value.trim()),
    repoPulls: (v2.repoPulls ?? []).map(value => value.trim()),
    branches: parseBranchTargets(v2.branches, text),
  } : {
    version: 1,
    releases: releaseTargets,
    pulls: parsePullTargets(pulls, text),
  });
  if (!parsed.success) throw new WatchFault('INVALID_CONFIG', text('Некорректный конфиг наблюдения.'));
  return parsed.data;
}

export const maxCliFileBytes = 32 * 1024;
export function readBody(textValue: string | undefined, file: string | undefined, message: string, cwd?: string,
  cwdMessage = message, maxBytes = maxCliFileBytes) {
  if ((textValue === undefined) === (file === undefined)) throw new WatchFault('INVALID_CONFIG', message);
  if (textValue !== undefined) {
    if (Buffer.byteLength(textValue, 'utf8') > maxBytes) throw new WatchFault('INVALID_CONFIG', message);
    return textValue;
  }
  let fd: number | undefined;
  try {
    let name = file!;
    if (!path.isAbsolute(name)) {
      // A remote CLI caller may share no filesystem with the plugin host. Never fall back to process.cwd().
      // statSync itself can throw (EACCES, invalid characters); every failure here is caller-fixable input.
      let cwdDirectory = false;
      if (cwd && path.isAbsolute(cwd)) {
        try { cwdDirectory = statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ?? false; }
        catch { cwdDirectory = false; }
      }
      if (!cwdDirectory) throw new WatchFault('INVALID_CONFIG', cwdMessage);
      name = path.resolve(cwd!, name);
    }
    fd = openSync(name, 'r');
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) throw new Error();
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxBytes) throw new Error();
    return buffer.subarray(0, length).toString('utf8');
  } catch (error) {
    if (error instanceof WatchFault) throw error;
    throw new WatchFault('INVALID_CONFIG', message);
  }
  finally { if (fd !== undefined) closeSync(fd); }
}

function localizeDescriptions<T>(value: T, text: ReturnType<typeof serverTranslator>): T {
  if (Array.isArray(value)) return value.map(item => localizeDescriptions(item, text)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === 'description' && typeof item === 'string' ? text(item) : localizeDescriptions(item, text),
  ])) as T;
}

export function registerPalsCli(bb: BbPluginApi, deps: Deps) {
  const text = serverTranslator(deps.getLocale);
  const cliError = (error: unknown): never => {
    const { code, message } = failure(error, deps.getLocale());
    throw new PluginCliError(message, { code });
  };
  async function guard<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); } catch (error) { return cliError(error); }
  }
  const palId = (id: string) => validatePalId(id, text);
  const routineKey = (assistantId: string, id: string) => {
    palId(assistantId);
    validateRoutineId(id, text);
    return { assistantId, routineId: id };
  };

  function preferencesOf(row: PalsCliProfile) {
    return preferences.parse(JSON.parse(row.preferences_json));
  }

  async function projects() {
    return bb.sdk.projects.list({ includePersonal: true }).catch(() => {
      throw new WatchFault('UNAVAILABLE', text('Не удалось проверить машины и проекты.'));
    });
  }

  async function routineProject(row: PalsCliProfile, explicit: string | undefined, hostOption: string | undefined) {
    const available = await projects();
    let selected = explicit ?? preferencesOf(row).projectId ?? undefined;
    const hosts = () => bb.sdk.hosts.list().catch(() => {
      throw new WatchFault('UNAVAILABLE', text('Не удалось проверить машины и проекты.'));
    });
    if (!selected && available.length === 1) selected = available[0].id;
    if (!selected && available.length > 1) {
      const activeHosts = new Set((await hosts()).filter(host => host.status === 'connected' && host.lifecycle.phase === 'active')
        .map(host => host.id));
      const hosted = available.filter(project => {
        if (project.kind === 'personal' || !Array.isArray(project.sources)) return activeHosts.size > 0;
        return project.sources.some(source => activeHosts.has(source.hostId));
      });
      if (hosted.length === 1) selected = hosted[0].id;
    }
    if (!selected) throw new WatchFault('INVALID_CONFIG', text('Не удалось определить проект. Укажите --project.'));
    const project = available.find(item => item.id === selected);
    if (!project) throw new WatchFault('NOT_FOUND', text('Выбранный проект недоступен.'));
    if (hostOption) {
      if (!catalogId.safeParse(hostOption).success) throw new WatchFault('INVALID_CONFIG', text('Неверный идентификатор машины.'));
      const host = (await hosts()).find(item => item.id === hostOption);
      if (!host || host.status !== 'connected' || host.lifecycle.phase !== 'active')
        throw new WatchFault('UNAVAILABLE', text('Выбранная машина недоступна.'));
      if (project.kind === 'standard' && Array.isArray(project.sources) && !project.sources.some(source => source.hostId === hostOption))
        throw new WatchFault('UNAVAILABLE', text('На выбранной машине нет рабочей копии проекта.'));
    }
    return selected;
  }

  function checkCatalogId(value: string | undefined, schema: z.ZodType<string>) {
    return value !== undefined && schema.safeParse(value).success ? value : undefined;
  }

  function entryList(catalog: Awaited<ReturnType<Deps['models']['readCatalog']>>) {
    const entries = new Map<string, ModelCatalogEntry>();
    for (const provider of catalog.providers)
      for (const entry of [...provider.candidates.map(candidate => candidate.entry), ...(provider.selected ? [provider.selected.entry] : [])])
        entries.set(entry.providerId + '\0' + entry.model, entry);
    return [...entries.values()];
  }

  function validateReasoning(entry: ModelCatalogEntry, level: string, explicit: boolean) {
    if (!modelEffort.safeParse(level).success) return false;
    if (entry.reasoningDiscovery === 'unknown') return explicit;
    return entry.reasoningLevels.length ? entry.reasoningLevels.includes(level) : ['', 'default', 'none'].includes(level);
  }

  function chooseProviderEntry(entries: ModelCatalogEntry[], providerId: string) {
    return entries
      .filter(entry => entry.providerId === providerId && entry.tier === 'balanced' && entry.reasoningLevels.includes('medium'))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.model.localeCompare(b.model))[0];
  }

  async function resolveModel(route: { kind: 'host'; hostId: string; projectId: string }, row: PalsCliProfile, options: Options) {
    const saved = preferencesOf(row).model;
    const providerOption = checkCatalogId(options.provider, catalogId);
    const modelOption = checkCatalogId(options.model, catalogModelId);
    const reasoningOption = checkCatalogId(options.reasoning, modelEffort);
    if ((options.provider && !providerOption) || (options.model && !modelOption) || (options.reasoning && !reasoningOption))
      throw new WatchFault('INVALID_CONFIG', text('Неверный идентификатор модели или режима.'));
    const selected = providerOption && modelOption ? { providerId: providerOption, model: modelOption } : undefined;
    const catalog = await deps.models.readCatalog(route, selected, { tier: 'balanced' });
    const entries = entryList(catalog);
    const providerId = providerOption ?? checkCatalogId(saved?.providerId, catalogId);
    const modelName = modelOption ?? (saved?.model ? checkCatalogId(saved.model, catalogModelId) : undefined);
    let entry: ModelCatalogEntry | undefined;
    if (providerId && modelName) entry = entries.find(item => item.providerId === providerId && item.model === modelName);
    else if (providerId) entry = chooseProviderEntry(entries, providerId);
    else if (modelName) {
      const matches = entries.filter(item => item.model === modelName);
      const automatic = recommend(catalog, 'balanced', catalog.preferences, deps.getLocale()).recommendation;
      entry = matches.find(item => item.providerId === automatic?.providerId) ?? matches[0];
    } else {
      const automatic = recommend(catalog, 'balanced', catalog.preferences, deps.getLocale()).recommendation;
      if (automatic) entry = entries.find(item => item.providerId === automatic.providerId && item.model === automatic.model);
    }
    if (!entry) throw new WatchFault('INVALID_CONFIG', text('Не удалось подобрать доступную модель. Укажите --provider, --model и --reasoning.'));
    const explicitReasoning = reasoningOption ?? (providerOption || modelOption ? undefined : saved?.reasoningLevel);
    const level = explicitReasoning ?? (entry.reasoningLevels.includes('medium') ? 'medium' : entry.reasoningLevels[0] ?? 'default');
    if (!level || !validateReasoning(entry, level, explicitReasoning !== undefined))
      throw new WatchFault('INVALID_CONFIG', text('Выбранная модель или уровень reasoning недоступны для этого размещения.'));
    return { providerId: entry.providerId, model: entry.model, reasoningLevel: level };
  }

  async function resolveLaunch(row: PalsCliProfile, options: Options): Promise<NewThreadRequest> {
    const saved = preferencesOf(row);
    const [projectRows, hostRows, config] = await Promise.all([
      bb.sdk.projects.list({ includePersonal: true }),
      bb.sdk.hosts.list(),
      bb.sdk.system.config().catch(() => null),
    ]).catch(() => {
      throw new WatchFault('UNAVAILABLE', text('Не удалось проверить машины и проекты.'));
    });
    const activeHosts = hostRows.filter(host => host.status === 'connected' && host.lifecycle.phase === 'active');
    const compatibleHosts = (project: (typeof projectRows)[number]) => {
      if (project.kind === 'personal') return activeHosts;
      if (!Array.isArray(project.sources)) return activeHosts;
      return activeHosts.filter(host => project.sources.some(source => source.hostId === host.id));
    };
    const requestedProject = options.project ?? saved.projectId ?? undefined;
    const project = requestedProject
      ? projectRows.find(item => item.id === requestedProject)
      : projectRows.find(item => compatibleHosts(item).length > 0);
    if (!project) {
      if (requestedProject) throw new WatchFault('NOT_FOUND', text('Выбранный проект недоступен.'));
      throw new WatchFault('INVALID_CONFIG', text('Не удалось определить проект. Укажите --project.'));
    }
    const compatible = compatibleHosts(project);
    const requestedHost = options.host ?? saved.hostId ?? undefined;
    if (requestedHost && !compatible.some(host => host.id === requestedHost))
      throw new WatchFault('UNAVAILABLE', text('На выбранной машине нет рабочей копии проекта.'));
    const hostId = requestedHost
      ?? (config?.primaryHostId && compatible.some(host => host.id === config.primaryHostId) ? config.primaryHostId : undefined)
      ?? compatible[0]?.id;
    if (!hostId) throw new WatchFault('UNAVAILABLE', text('Для выбранного проекта нет доступной машины. Укажите --host.'));
    const model = await resolveModel({ kind: 'host', hostId, projectId: project.id }, row, options);
    const remembered = await bb.sdk.projects.defaultExecutionOptions({ projectId: project.id }).catch(() => null);
    const permissionMode = remembered?.permissionMode ?? 'auto';
    return {
      projectId: project.id,
      providerId: model.providerId,
      model: model.model,
      reasoningLevel: model.reasoningLevel,
      permissionMode,
      executionInputSources: {
        providerId: options.provider ? 'explicit' : 'client-preference',
        model: options.model ? 'explicit' : 'client-preference',
        reasoningLevel: options.reasoning ? 'explicit' : 'client-preference',
        permissionMode: 'client-preference',
      },
      environment: {
        type: 'host', hostId,
        workspace: project.kind === 'personal' ? { type: 'personal' } : { type: 'unmanaged', path: null },
      },
      input: [{ type: 'text', text: options.message?.trim() || 'Hello. Please follow your SOP and memory.', mentions: [] }],
    };
  }

  async function createRoutine(assistant: string, spec: RoutineSpec, json: boolean) {
    const view = await deps.routines.create({ assistantId: assistant, requestId: randomUUID(), spec });
    return output(view, json, `${view.routineId}\t${view.state}\t${spec.name}\n`);
  }

  async function routineSpecFor(assistant: string, options: Options & {
    name: string; schedule?: string; timezone?: string; disabled: boolean; prompt?: string;
    releases?: string[]; prs?: string[]; tags?: string[]; repoPrs?: string[]; branches?: string[];
  }, kind: RoutineSpec['kind']) {
    palId(assistant);
    const row = deps.readProfile(assistant);
    if (!row) throw new WatchFault('NOT_FOUND');
    const projectId = await routineProject(row, options.project, options.host);
    const base = {
      projectId,
      name: options.name,
      trigger: {
        triggerType: 'schedule' as const,
        cron: options.schedule ?? '0 9 * * *',
        timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      enabled: !options.disabled,
    };
    const value = kind === 'watcher'
      ? { ...base, kind, watchConfig: parseWatchTargets(options.releases, options.prs, text,
        { tags: options.tags, repoPulls: options.repoPrs, branches: options.branches }) }
      : { ...base, kind, prompt: options.prompt };
    return parseSchema(routineSpec, value, text('Некорректные параметры рутины.'));
  }

  function existingProfile(id: string) {
    palId(id);
    const row = deps.readProfile(id);
    if (!row) throw new WatchFault('NOT_FOUND');
    return row;
  }

  function compactMemoryList(id: string) {
    const view = deps.memory.list({ assistantId: id }, deps.getLocale());
    const included = new Set(view.includedIds);
    const stateBlocks = view.blocks.filter(block => block.source === 'assistant_state');
    return {
      blocks: view.blocks.map(block => ({ ...compactMemory(block), includedInContext: included.has(block.id) })),
      usedPromptChars: view.usedPromptChars,
      budgetChars: 3000,
      omittedActiveCount: view.omittedActiveCount,
      stateUsedChars: stateBlocks.reduce((total, block) => total + block.body.length, 0),
      stateBudgetChars: maxStateMemoryChars,
    };
  }

  async function routineView(assistantId: string, id: string) {
    const key = routineKey(assistantId, id);
    return deps.routines.get(key);
  }

  function routineCas(view: RoutineView) {
    return { assistantId: view.assistantId, routineId: view.routineId, expectedRevision: view.revision, requestId: randomUUID() };
  }

  async function archiveCommand(id: string, archived: boolean, json: boolean) {
    existingProfile(id);
    const { threads } = await deps.scan();
    const row = existingProfile(id);
    const thread = threads.get(row.id);
    if (!thread || thread.id !== row.root_thread_id) throw new WatchFault('NO_THREAD');
    const result = await deps.setArchived({ id: row.id, expectedThreadId: thread.id, archived, confirmCascade: true });
    if (!result.ok) throw new WatchFault(result.code, result.message, result.currentRevision);
    const value = result.data;
    return output(value, json, `${value.id}\t${value.archived ? 'archived' : 'active'}\n`);
  }

  async function updateEnabled(assistantId: string, id: string, enabled: boolean) {
    const view = await routineView(assistantId, id);
    return deps.routines.setEnabled({ ...routineCas(view), enabled });
  }

  async function showPal(id: string) {
    palId(id);
    const row = deps.readProfile(id);
    if (!row) throw new WatchFault('NOT_FOUND');
    const [{ threads }, routineViews] = await Promise.all([deps.scan(), deps.routines.list({ assistantId: id })]);
    const thread = threads.get(id);
    const memoryView = deps.memory.list({ assistantId: id }, deps.getLocale());
    const includedMemory = new Set(memoryView.includedIds);
    return {
      id: row.id,
      name: row.name,
      instructions: row.instructions,
      autonomyLevel: row.autonomy_level,
      tripped: row.autonomy_tripped_at !== null,
      allowedTellThreads: parseAllowedTellThreadsJson(row.allowed_tell_threads_json),
      rootThreadId: row.root_thread_id,
      archived: thread?.archivedAt != null,
      preferences: preferencesOf(row),
      routines: routineViews.map(routineSummary),
      memory: memoryView.blocks.filter(block => block.active).map(block => ({ ...compactMemory(block), includedInContext: includedMemory.has(block.id) })),
      omittedActiveMemory: memoryView.omittedActiveCount,
      suggestedMemoryCount: memoryView.blocks.filter(block => block.source === 'assistant' && !block.active).length,
      routineSeedsCount: deps.routines.listSeeds({ assistantId: id }).length,
    };
  }

  async function startDraft(id: string, options: Options) {
    palId(id);
    const row = deps.readProfile(id);
    if (!row) throw new WatchFault('NOT_FOUND');
    if (row.root_thread_id || row.root_start_nonce) throw new WatchFault('CONFLICT', text('У помощника есть чат.'));
    const request = await resolveLaunch(row, options);
    const started = await deps.startProfile(id, request);
    return {
      id,
      rootThreadId: started.threadId,
      settingsPath: settingsPath(id),
      autonomyNote: autonomyNote(text),
    };
  }

  bb.cli.register(defineCli(localizeDescriptions({
    name: 'pals',
    summary: text('Pals — помощники BB'),
    commands: {
      'list': cliCommand({
        summary: text('Показать список помощников.'),
        options: {
          'include-archived': { type: 'boolean', description: 'Включить архивных помощников.' },
          json: jsonOption,
        },
        async run({ options }) {
          return guard(async () => {
            const { threads } = await deps.scan();
            const rows = deps.readProfiles().map(row => {
              const thread = threads.get(row.id);
              const archived = thread?.archivedAt != null;
              return {
                id: row.id,
                name: row.name,
                autonomyLevel: row.autonomy_level,
                tripped: row.autonomy_tripped_at !== null,
                rootThreadId: row.root_thread_id,
                archived,
                routineCount: deps.routineCount(row.id),
              };
            }).filter(row => options['include-archived'] || !row.archived);
            const human = rows.map(row =>
              `${row.id}\t${row.autonomyLevel}${row.tripped ? ' tripped' : ''}\t${row.archived ? 'archived' : 'active'}\t${row.routineCount}\t${row.name}`
            ).join('\n') + (rows.length ? '\n' : '');
            return output(rows, options.json, human);
          });
        },
      }),
      'show': cliCommand({
        summary: text('Показать карточку помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const value = await showPal(positionals.palId);
            return output(value, options.json, `${value.id}\t${value.name}\t${value.autonomyLevel}\nroutines: ${value.routines.length}\tmemory: ${value.memory.length}\tallowedTellThreads: ${value.allowedTellThreads.join(',')}\n`);
          });
        },
      }),
      'create': cliCommand({
        summary: text('Создать помощника на безопасном уровне L1.'),
        options: {
          name: { type: 'string', required: true, description: 'Имя помощника.' },
          instructions: { type: 'string', description: 'Инструкции (SOP) помощника.', stdin: true },
          ...launchOptions,
          start: { type: 'boolean', description: 'Сразу запустить скрытый корневой чат.' },
          json: jsonOption,
        },
        async run({ options }) {
          return guard(async () => {
            const name = options.name.trim();
            const instructions = (options.instructions ?? '').trim();
            if (!name || name.length > 80 || instructions.length > 3500)
              throw new WatchFault('INVALID_CONFIG', text('Некорректные параметры помощника.'));
            const modelParts = [options.provider, options.model, options.reasoning].filter(value => value !== undefined).length;
            if (modelParts > 0 && modelParts < 3 && !options.start)
              throw new WatchFault('INVALID_CONFIG', text('Укажите --provider, --model и --reasoning вместе или добавьте --start для автоматического подбора.'));
            const selected = parseSchema(preferences, {
              projectId: options.project ?? null,
              hostId: options.host ?? null,
              model: options.provider && options.model && options.reasoning
                ? { providerId: options.provider, model: options.model, reasoningLevel: options.reasoning }
                : null,
            }, text('Некорректные параметры помощника.'));
            const id = 'asst_' + randomUUID();
            deps.transaction(() => {
              if (deps.readProfile(id)) throw new WatchFault('CONFLICT');
              deps.writeProfile(id, name, instructions, selected, null);
            });
            deps.invalidate(['assistants', 'attention']);
            let rootThreadId: string | null = null;
            if (options.start) {
              const row = deps.readProfile(id);
              if (!row) throw new WatchFault('NOT_FOUND');
              try {
                rootThreadId = (await deps.startProfile(id, await resolveLaunch(row, options))).threadId;
              } catch (cause) {
                const reason = cause instanceof WatchFault ? text(cause.message) : text('Не удалось выполнить операцию.');
                const fault = cause instanceof WatchFault ? cause : new WatchFault('UNAVAILABLE');
                throw new WatchFault(fault.code, text('Не удалось запустить черновик {id}: {reason} Повторите запуск командой bb pals start {id}.',
                  { id, reason }), fault.currentRevision);
              }
            }
            const row = deps.readProfile(id);
            if (!row || row.autonomy_level !== 'L1') throw new WatchFault('INTERNAL');
            const note = autonomyNote(text);
            const value = { id, name, autonomyLevel: 'L1' as const, rootThreadId, settingsPath: settingsPath(id), autonomyNote: note };
            return output(value, options.json, `${text('Создан помощник {name} ({id}).', { name, id })}\n${text('Уровень автономности: L1')}\n${note}\n`);
          });
        },
      }),
      'start': cliCommand({
        summary: text('Запустить скрытый корневой чат черновика помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { ...launchOptions, json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const value = await startDraft(positionals.palId, options);
            return output(value, options.json, `${text('Корневой чат: {threadId}', { threadId: value.rootThreadId })}\n${value.autonomyNote}\n`);
          });
        },
      }),
      'update': cliCommand({
        summary: text('Обновить профиль помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          name: { type: 'string', description: 'Имя помощника.' },
          instructions: { type: 'string', description: 'Инструкции (SOP) помощника.', stdin: true },
          'instructions-file': { type: 'string', description: 'Путь к файлу с инструкциями (SOP).' },
          ...placementOptions,
          ...modelOptions,
          json: jsonOption,
        },
        constraints: [{ kind: 'at-most-one', options: ['instructions', 'instructions-file'] }],
        async run({ positionals, options }, { cwd }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            const hasInstructions = options.instructions !== undefined || options['instructions-file'] !== undefined;
            const modelParts = [options.provider, options.model, options.reasoning].filter(value => value !== undefined).length;
            if (!options.name && !hasInstructions && !options.project && !options.host && !modelParts)
              throw new WatchFault('INVALID_CONFIG', text('Укажите хотя бы одно изменение профиля.'));
            if (modelParts > 0 && modelParts < 3)
              throw new WatchFault('INVALID_CONFIG', text('Укажите --provider, --model и --reasoning вместе.'));
            const previousPrefs = preferencesOf(row);
            const instructions = hasInstructions
              ? readBody(options.instructions, options['instructions-file'], text('Некорректные параметры помощника.'), cwd, text('Рабочая папка вызова недоступна на хосте плагина. Передайте текст через stdin или используйте локальный абсолютный путь к файлу.')).trim()
              : row.instructions;
            const name = (options.name ?? row.name).trim();
            if (!name || name.length > 80 || instructions.length > 3500)
              throw new WatchFault('INVALID_CONFIG', text('Некорректные параметры помощника.'));
            const selected = parseSchema(preferences, {
              projectId: options.project ?? previousPrefs.projectId,
              hostId: options.host ?? previousPrefs.hostId,
              model: modelParts === 3
                ? { providerId: options.provider!, model: options.model!, reasoningLevel: options.reasoning! }
                : previousPrefs.model,
            }, text('Некорректные параметры помощника.'));
            await deps.updateProfile({ id: row.id, name, instructions, preferences: selected, avatarJson: row.avatar_json });
            const value = await showPal(row.id);
            return output(value, options.json, `${text('Профиль обновлён: {id}', { id: row.id })}\n`);
          });
        },
      }),
      'archive': cliCommand({
        summary: text('Архивировать помощника и приостановить его рутины.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => archiveCommand(positionals.palId, true, options.json));
        },
      }),
      'delete': cliCommand({
        summary: text('Удалить помощника безвозвратно.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          yes: { type: 'boolean', description: text('Подтвердить удаление без интерактивного запроса.') },
          json: jsonOption,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            if (!options.yes) throw new WatchFault('INVALID_CONFIG', text('Удаление необратимо. Повторите с флагом --yes.'));
            const result = await deps.deleteProfile({ id: row.id, expectedProfileRevision: row.profile_revision, confirm: true });
            if (!result.ok) throw new WatchFault(result.code, result.message, result.currentRevision);
            return output(result.data, options.json, `${result.data.id}\tdeleted\n`);
          });
        },
      }),
      'unarchive': cliCommand({
        summary: text('Восстановить помощника из архива.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => archiveCommand(positionals.palId, false, options.json));
        },
      }),
      'session': cliCommand({
        summary: text('Показать или сбросить свежесть корневой сессии.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          clear: { type: 'boolean', description: 'Сбросить контекст корневого чата.' },
          json: jsonOption,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            const status = await deps.sessions.status({ assistantId: row.id });
            if (!options.clear)
              return output(status, options.json, `${row.id}\t${status.status}\tomittedActiveCount: ${status.omittedActiveCount}\n`);
            const applied = await deps.sessions.apply({ assistantId: row.id, expectedDigest: status.desiredDigest,
              mode: 'clear', confirm: true, requestId: randomUUID() });
            const value = { ...applied, session: await deps.sessions.status({ assistantId: row.id }) };
            return output(value, options.json, `${row.id}\t${applied.status}\t${applied.mode}\n`);
          });
        },
      }),
      'routine list': cliCommand({
        summary: text('Показать рутины помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            palId(positionals.palId);
            if (!deps.readProfile(positionals.palId)) throw new WatchFault('NOT_FOUND');
            const rows = (await deps.routines.list({ assistantId: positionals.palId })).map(routineSummary);
            const human = rows.map(row => `${row.routineId}\t${row.kind}\t${row.state}\t${row.enabled ? 'enabled' : 'disabled'}\t${row.name}`).join('\n') + (rows.length ? '\n' : '');
            return output(rows, options.json, human);
          });
        },
      }),
      'routine add-watcher': cliCommand({
        summary: text('Добавить наблюдателя релизов и PR GitHub.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          name: { type: 'string', required: true, description: 'Имя рутины.' },
          releases: { type: 'string', repeatable: true, split: ',', description: 'Репозитории owner/repo через запятую.' },
          prs: { type: 'string', repeatable: true, split: ',', description: 'PR owner/repo#number через запятую.' },
          'repo-prs': { type: 'string', repeatable: true, split: ',', description: 'Репозитории owner/repo для 15 последних обновлённых PR через запятую.' },
          branches: { type: 'string', repeatable: true, split: ',', description: 'Ветки owner/repo@branch через запятую.' },
          tags: { type: 'string', repeatable: true, split: ',', description: 'Репозитории owner/repo для тегов через запятую.' },
          schedule: { type: 'string', description: 'Пятиполевое cron-расписание.' },
          timezone: { type: 'string', description: 'Часовой пояс IANA.' },
          ...routinePlacementOptions,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            const spec = await routineSpecFor(positionals.palId, { ...options, repoPrs: options['repo-prs'] }, 'watcher');
            return createRoutine(positionals.palId, spec, options.json);
          });
        },
      }),
      'routine add-ritual': cliCommand({
        summary: text('Добавить плановый ритуал помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          name: { type: 'string', required: true, description: 'Имя рутины.' },
          prompt: { type: 'string', required: true, description: 'Задание ритуала.', stdin: true },
          schedule: { type: 'string', required: true, description: 'Пятиполевое cron-расписание.' },
          timezone: { type: 'string', description: 'Часовой пояс IANA.' },
          ...routinePlacementOptions,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            const spec = await routineSpecFor(positionals.palId, options, 'ritual');
            return createRoutine(positionals.palId, spec, options.json);
          });
        },
      }),
      'routine show': cliCommand({
        summary: text('Показать полную карточку рутины.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const view = await routineView(positionals.palId, positionals.routineId);
            return output(view, options.json, `${view.routineId}\t${view.kind}\t${view.state}\t${view.spec?.name ?? view.automation?.name ?? ''}\n`);
          });
        },
      }),
      'routine runs': cliCommand({
        summary: text('Показать последние запуски рутины.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: {
          limit: { type: 'integer', min: 1, max: 50, description: 'Максимальное число запусков.' },
          json: jsonOption,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            const key = routineKey(positionals.palId, positionals.routineId);
            const limit = options.limit ?? 20;
            if (limit < 1 || limit > 50) throw new WatchFault('INVALID_CONFIG', text('Некорректный лимит.'));
            const page = await deps.routines.history({ ...key, cursor: undefined });
            const value = { ...page, runs: page.runs.slice(0, limit) };
            const human = value.runs.map(run => `${run.id}\t${run.status}\t${run.outcome}\t${run.summary ?? ''}`).join('\n') + (value.runs.length ? '\n' : '');
            return output(value, options.json, human);
          });
        },
      }),
      'routine run': cliCommand({
        summary: text('Запустить рутину немедленно.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const view = await routineView(positionals.palId, positionals.routineId);
            const value = await deps.routines.runNow(routineCas(view));
            return output(value, options.json, `${value.run.id}\t${value.run.status}\t${value.run.outcome}\n`);
          });
        },
      }),
      'routine enable': cliCommand({
        summary: text('Включить рутину.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const view = await updateEnabled(positionals.palId, positionals.routineId, true);
            return output(view, options.json, `${view.routineId}\tenabled\n`);
          });
        },
      }),
      'routine disable': cliCommand({
        summary: text('Выключить рутину.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const view = await updateEnabled(positionals.palId, positionals.routineId, false);
            return output(view, options.json, `${view.routineId}\tdisabled\n`);
          });
        },
      }),
      'routine retry': cliCommand({
        summary: text('Повторить незавершённую операцию рутины.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const current = await routineView(positionals.palId, positionals.routineId);
            const view = await deps.routines.retry({
              assistantId: current.assistantId, routineId: current.routineId,
              requestId: current.pendingRequestId ?? randomUUID(),
            });
            return output(view, options.json, `${view.routineId}\t${view.state}\n`);
          });
        },
      }),
      'routine sync-model': cliCommand({
        summary: text('Синхронизировать модель ритуала с корневым чатом.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const current = await routineView(positionals.palId, positionals.routineId);
            const view = await deps.routines.syncExecution(routineCas(current));
            return output(view, options.json, `${view.routineId}\t${view.state}\n`);
          });
        },
      }),
      'routine delete': cliCommand({
        summary: text('Удалить рутину.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const current = await routineView(positionals.palId, positionals.routineId);
            const view = await deps.routines.delete({ ...routineCas(current), confirm: true });
            return output(view, options.json, `${view.routineId}\t${view.state}\n`);
          });
        },
      }),
      'routine dry-run': cliCommand({
        summary: text('Выполнить безопасный тестовый прогон наблюдателя.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'routineId', required: true, description: text('ID рутины.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }, { signal }) {
          return guard(async () => {
            const key = routineKey(positionals.palId, positionals.routineId);
            const current = await deps.routines.get(key);
            const started = await deps.routines.dryStart({ ...key, expectedRevision: current.revision, requestId: randomUUID() });
            const deadline = Date.now() + 105_000;
            let state;
            let finished = false;
            try {
              do {
                if (Date.now() > deadline) throw new WatchFault('TIMEOUT');
                await delay(250, undefined, { signal });
                state = deps.routines.dryGet({ ...key, jobId: started.jobId });
              } while (state.state === 'running');
              finished = true;
              return output(state, options.json, dryHuman(state));
            } finally {
              if (!finished) deps.routines.dryCancel({ ...key, jobId: started.jobId });
            }
          });
        },
      }),
      'memory list': cliCommand({
        summary: text('Показать блоки памяти помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            const value = compactMemoryList(row.id);
            const human = value.blocks.map(block => `${block.id}\t${block.key}\t${block.active ? 'active' : 'inactive'}\t${block.pinned ? 'pinned' : 'unpinned'}\t${block.title}`).join('\n')
              + (value.blocks.length ? '\n' : '') + `usedPromptChars: ${value.usedPromptChars}/${value.budgetChars}\nomittedActiveCount: ${value.omittedActiveCount}\n`;
            return output(value, options.json, human);
          });
        },
      }),
      'memory set': cliCommand({
        summary: text('Идемпотентно создать или обновить блок памяти по ключу.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          key: { type: 'string', required: true, description: 'Ключ блока памяти.' },
          title: { type: 'string', required: true, description: 'Заголовок блока памяти.' },
          body: { type: 'string', description: 'Текст блока памяти.', stdin: true },
          'body-file': { type: 'string', description: 'Путь к файлу с текстом блока памяти.' },
          active: { type: 'boolean', description: 'Сделать блок активным.' },
          inactive: { type: 'boolean', description: 'Сделать блок неактивным.' },
          pinned: { type: 'boolean', description: 'Закрепить блок памяти.' },
          unpinned: { type: 'boolean', description: 'Открепить блок памяти.' },
          json: jsonOption,
        },
        constraints: [
          { kind: 'exactly-one', options: ['body', 'body-file'] },
          { kind: 'at-most-one', options: ['active', 'inactive'] },
          { kind: 'at-most-one', options: ['pinned', 'unpinned'] },
        ],
        async run({ positionals, options }, { cwd }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            const body = readBody(options.body, options['body-file'], text('Некорректные параметры памяти.'), cwd, text('Рабочая папка вызова недоступна на хосте плагина. Передайте текст через stdin или используйте локальный абсолютный путь к файлу.'));
            const input = parseSchema(memoryInput, { key: options.key, title: options.title, body }, text('Некорректные параметры памяти.'));
            const existing = deps.memory.list({ assistantId: row.id }).blocks.find(block => block.key === input.key);
            if (existing?.source === 'assistant_state') throw new WatchFault('CONFLICT', text('Ключ занят служебным состоянием помощника.'));
            const active = options.inactive ? false : options.active ? true : existing?.active ?? true;
            const pinned = options.unpinned ? false : options.pinned ? true : existing?.pinned ?? false;
            const block = deps.memory.put(existing
              ? { assistantId: row.id, ...input, active, pinned, blockId: existing.id, expectedRevision: existing.revision }
              : { assistantId: row.id, ...input, active, pinned });
            const value = compactMemory(block);
            return output(value, options.json, `${block.id}\t${block.key}\t${block.title}\n`);
          });
        },
      }),
      'memory remove': cliCommand({
        summary: text('Удалить блок памяти по ID или ключу.'),
        positionals: [
          { name: 'palId', required: true, description: text('ID помощника.') },
          { name: 'keyOrBlockId', required: true, description: text('ID или ключ блока памяти.') },
        ],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const row = existingProfile(positionals.palId);
            const blocks = deps.memory.list({ assistantId: row.id }).blocks;
            const block = blocks.find((item: any) => item.id === positionals.keyOrBlockId) ?? blocks.find((item: any) => item.key === positionals.keyOrBlockId);
            if (!block) throw new WatchFault('NOT_FOUND');
            const value = deps.memory.remove({ assistantId: row.id, blockId: block.id, expectedRevision: block.revision });
            return output(value, options.json, `${text('Блок памяти удалён: {key}', { key: block.key })}\n`);
          });
        },
      }),
      'memory add': cliCommand({
        summary: text('Добавить активный блок памяти помощника.'),
        positionals: [{ name: 'palId', required: true, description: text('ID помощника.') }],
        options: {
          key: { type: 'string', required: true, description: 'Ключ блока памяти.' },
          title: { type: 'string', required: true, description: 'Заголовок блока памяти.' },
          content: { type: 'string', required: true, description: 'Текст блока памяти.', stdin: true },
          pinned: { type: 'boolean', description: 'Закрепить блок памяти.' },
          json: jsonOption,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            palId(positionals.palId);
            if (!deps.readProfile(positionals.palId)) throw new WatchFault('NOT_FOUND');
            const input = parseSchema(memoryInput, { key: options.key, title: options.title, body: options.content }, text('Некорректные параметры памяти.'));
            const block = deps.memory.put({ assistantId: positionals.palId, ...input, active: true, pinned: options.pinned });
            const value = compactMemory(block);
            return output(value, options.json, `${block.id}\t${block.key}\t${block.title}\n`);
          });
        },
      }),
      'inbox list': cliCommand({
        summary: text('Показать входящие карточки.'),
        positionals: [{ name: 'palId', required: false, description: text('ID помощника.') }],
        options: {
          status: { type: 'enum', values: ['open', 'snoozed', 'resolved'], description: 'Статус карточек.' },
          kind: { type: 'enum', values: ['event', 'launch_proposal', 'work_result'], description: 'Тип карточек.' },
          limit: { type: 'integer', min: 1, max: 100, description: 'Максимальное число карточек.' },
          cursor: { type: 'string', description: 'Курсор следующей страницы.' },
          search: { type: 'string', description: 'Поиск по карточкам.' },
          json: jsonOption,
        },
        async run({ positionals, options }) {
          return guard(async () => {
            if (positionals.palId) existingProfile(positionals.palId);
            const limit = options.limit ?? 30;
            const search = options.search?.trim();
            if (search && search.length > 200) throw new WatchFault('INVALID_CONFIG');
            const page = deps.inbox.list({ assistantId: positionals.palId, status: options.status ?? 'open', kind: options.kind, limit,
              ...(options.cursor ? { cursor: options.cursor } : {}), ...(search ? { search } : {}) });
            const human = page.items.map((item: any) => `${item.id}\t${item.assistantId}\t${item.kind}\t${item.status}\t${item.title}`).join('\n') + (page.items.length ? '\n' : '');
            return output(page, options.json, human);
          });
        },
      }),
      'inbox show': cliCommand({
        summary: text('Показать входящую карточку.'),
        positionals: [{ name: 'itemId', required: true, description: text('ID карточки.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const item = deps.inbox.get({ itemId: positionals.itemId });
            return output(item, options.json, `${item.id}\t${item.kind}\t${item.status}\t${item.title}\n`);
          });
        },
      }),
      'inbox resolve': cliCommand({
        summary: text('Закрыть входящую карточку.'),
        positionals: [{ name: 'itemId', required: true, description: text('ID карточки.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const current = deps.inbox.get({ itemId: positionals.itemId });
            const item = deps.inbox.setState({ itemId: current.id, expectedRevision: current.revision, action: 'resolve' });
            return output(item, options.json, `${item.id}\tresolved\n`);
          });
        },
      }),
      'template export': cliCommand({
        summary: text('Экспортировать шаблон в переносимый файл .pals.json.'),
        positionals: [{ name: 'templateId', required: true, description: text('ID шаблона.') }],
        options: { json: jsonOption },
        async run({ positionals, options }) {
          return guard(async () => {
            const value = deps.templates.export({ templateId: positionals.templateId });
            const human = JSON.stringify(value.payload, null, 2) + '\n';
            return output(value, options.json, human);
          });
        },
      }),
      'template import': cliCommand({
        summary: text('Импортировать шаблон из переносимого файла .pals.json.'),
        options: {
          file: { type: 'string', description: text('Путь к файлу .pals.json.') },
          input: { type: 'string', description: text('JSON шаблона; если параметр не задан, читается из stdin.'), stdin: true },
          json: jsonOption,
        },
        async run({ options }, { cwd }) {
          return guard(async () => {
            const body = readBody(options.input, options.file, text('Некорректный файл шаблона.'), cwd,
              text('Рабочая папка вызова недоступна на хосте плагина. Передайте JSON через stdin или используйте локальный абсолютный путь к файлу.'),
              256 * 1024);
            let payload: unknown;
            try { payload = JSON.parse(body); }
            catch { throw new WatchFault('INVALID_CONFIG', text('Некорректный файл шаблона.')); }
            const value = deps.templates.import({ payload, requestId: randomUUID() });
            return output(value, options.json, `${value.templateId}\t${value.revision}\t${value.name}\n`);
          });
        },
      }),
      'watch run': cliCommand({
        summary: text('Выполнить зарегистрированный запуск наблюдателя.'),
        positionals: [{ name: 'routineId', required: true, description: text('ID рутины.') }],
        options: {
          project: { type: 'string', required: true, description: text('ID проекта.') },
          automation: { type: 'string', required: true, description: text('ID автоматизации.') },
          run: { type: 'string', required: true, description: text('ID запуска.') },
        },
        async run({ positionals, options }, { signal }) {
          return guard(async () => {
            const tick = await deps.routines.executeWatcherTick(positionals.routineId, {
              projectId: options.project, automationId: options.automation,
            }, options.run, signal);
            return { exitCode: 0, stdout: tick.count ? `bb watch: ${tick.count} actionable changes\n` : '' };
          });
        },
      }),
    },
  }, text)));
}

function dryHuman(state: { state: string; code?: string; message?: string; report?: {
  targets: { releases: number; pulls: number; tags?: number; branches?: number; repoPulls?: number };
  alerts: unknown[]; wouldNotify: boolean;
} }) {
  if (state.state === 'running') return 'dry-run: running\n';
  if (state.state === 'failed') return `dry-run: ${state.code}: ${state.message}\n`;
  const report = state.report!;
  const targets = report.targets;
  const count = targets.releases + targets.pulls + (targets.tags ?? 0) + (targets.branches ?? 0) + (targets.repoPulls ?? 0);
  return `dry-run: ok, targets: ${count}, alerts: ${report.alerts.length}, wouldNotify: ${report.wouldNotify}\n`;
}
