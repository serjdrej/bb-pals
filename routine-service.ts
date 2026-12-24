import { defaultServerLocale } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import {
  hashDto as hash, insertRoutine, insertRoutineOperation, readRoutine,
  listRoutineSeeds, readRoutineSeed, readTemplateReceipt, writeTemplateReceipt,
  type Database, type Invalidate, type StoredRoutine, type Transaction,
} from './assistant-storage.ts';
import {
  type AutomationDetail, type AutomationExecution, type AutomationUpdate, type automationsAdapter,
  clippedExcerpt, failure, recipient, validateFutureTrigger, WatchFault,
} from './automations-adapter.ts';
import { inboxTags, writeInboxItem } from './inbox-service.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { routineId, routineSpec, routineTrigger, watchTarget, watchTargetCount,
  type RoutineSpec, type RoutineView, type RpcData, type RpcFailure, type RpcInput, type WatchTarget } from './rpc.ts';
import { collect, compare, parseConfig, parseSnapshot, snapshotReleases } from './watcher-engine.ts';
import { runWatchGh } from './github-cli.ts';
import { watchInboxEvent } from './watch-evaluator.ts';
import {
  fingerprint, healthRowFromStored, managedRitualBound, measuredEntry, uncheckedCheck, type HealthRow, type PauseSnap,
} from './routine-health.ts';
export { fingerprint };

type Adapter = ReturnType<typeof automationsAdapter>;
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type Key = RpcInput<'routineGet'>;
type Cas = RpcInput<'routineDetach'>;
type Draft = Pick<Cas, 'assistantId' | 'requestId'>;
type Mutation = { type: 'update'; patch: AutomationUpdate } | { type: 'enable'; enabled: boolean } | { type: 'delete' };
type Step = { before: string; after: string | null; mutation: Mutation; issued?: boolean };
class RejectedMutation extends WatchFault {}
type Intent =
  | { action: 'create'; spec: RoutineSpec; issued?: AutomationExecution; steps?: Step[];
      seedId?: string; seedRevision?: number }
  | { action: 'attach'; target: WatchTarget }
  | { action: 'update'; patch: RpcInput<'routineUpdate'>['patch']; steps?: Step[]; spec?: RoutineSpec }
  | { action: 'enable'; enabled: boolean; steps?: Step[]; spec?: RoutineSpec }
  | { action: 'detach' | 'delete'; steps?: Step[] }
  | { action: 'run' }
  | { action: 'sync'; steps?: Step[]; desiredFingerprint?: string; localApplied?: boolean }
  | { action: 'reconcile'; reconcile: RpcInput<'routineReconcile'>; steps?: Step[]; spec?: RoutineSpec; desiredFingerprint?: string;
      phase?: 'prepared' | 'issued'; expectedExternalVersion?: string; localApplied?: boolean };
type Operation = {
  request_id: string; routine_id: string; action: string; input_hash: string;
  intent_json: string; state: 'pending' | 'uncertain' | 'done'; result_json: string | null;
};
type WatchState = { snapshot_json: string | null; snapshot_revision: number };
type Tick = { count: number; state: 'quiet' | 'changed' | 'stale' };
type DryJob = {
  key: Key; revision: number; snapshotRevision: number; requestId: string; jobId: string; hash: string; expires: number;
  controller: AbortController; state: RpcData<'routineDryGet'>;
};

const newRoutineId = () => 'routine_' + randomUUID().replaceAll('-', '');
let tickClock = 0;
const finished = (row: StoredRoutine) => row.state === 'detached' || row.state === 'deleted';
const pair = (row: StoredRoutine) => row.automation_id
  ? { projectId: row.project_id, automationId: row.automation_id } : null;
const samePair = (a: WatchTarget | null, b: WatchTarget) => a?.projectId === b.projectId && a.automationId === b.automationId;
const specOf = (row: StoredRoutine) => row.desired_config_json ? routineSpec.parse(JSON.parse(row.desired_config_json)) : null;

export function watcherCommand(id: string) {
  if (!routineId.safeParse(id).success) throw new WatchFault('INVALID_CONFIG');
  return 'exec "${BB_CLI:-bb}" pals watch run ' + id +
    ' --project "$BB_PROJECT_ID" --automation "$BB_AUTOMATION_ID" --run "$BB_AUTOMATION_RUN_ID"';
}

export function watcherNodeScript(id: string) {
  if (!routineId.safeParse(id).success) throw new WatchFault('INVALID_CONFIG');
  return `const { spawnSync } = require('node:child_process');
const { statSync } = require('node:fs');
const { basename, delimiter, dirname, extname, join } = require('node:path');
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
for (const key of ['BB_PROJECT_ID', 'BB_AUTOMATION_ID', 'BB_AUTOMATION_RUN_ID']) {
  if (!process.env[key]) {
    console.error('Missing ' + key);
    process.exit(2);
  }
}
function resolveCommand(command) {
  if (/[\\\\/]/.test(command)) return command;
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const directory of (process.env.PATH || '').split(delimiter)) {
    const trimmed = process.platform === 'win32' ? directory.trim().replace(/^"(.*)"$/, '$1') : directory;
    if (!trimmed) continue;
    for (const extension of extensions) {
      const candidate = join(trimmed, command + extension);
      if (isFile(candidate)) return candidate;
    }
  }
  return command;
}
const cli = resolveCommand(process.env.BB_CLI || 'bb');
const args = ['pals', 'watch', 'run', ${JSON.stringify(id)}, '--project', process.env.BB_PROJECT_ID,
  '--automation', process.env.BB_AUTOMATION_ID, '--run', process.env.BB_AUTOMATION_RUN_ID];
function quoteCmdArg(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}
const spawnOptions = { stdio: 'inherit', shell: false, windowsHide: true };
let command = cli;
let commandArgs = args;
if (process.platform === 'win32') {
  const extension = extname(cli).toLowerCase();
  const sibling = extension === '.cmd' ? join(dirname(cli), basename(cli, extension)) : null;
  const nodeScript = extension === '.js' || extension === '.mjs' || extension === '.cjs' || (extension === '' && isFile(cli))
    ? cli
    : sibling && isFile(sibling) ? sibling : null;
  if (nodeScript) {
    command = process.execPath;
    commandArgs = [nodeScript, ...args];
  } else if (extension === '.cmd' || extension === '.bat') {
    command = 'cmd.exe';
    commandArgs = ['/d', '/s', '/c', '"' + [quoteCmdArg(cli), ...args.map(quoteCmdArg)].join(' ') + '"'];
    spawnOptions.windowsVerbatimArguments = true;
  } else if (extension !== '.exe') {
    console.error('BB_CLI must resolve to an executable or node script on Windows.');
    process.exit(2);
  }
}
const result = spawnSync(command, commandArgs, spawnOptions);
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
`;
}

export function watcherExecution(id: string, platform: NodeJS.Platform = process.platform): AutomationExecution {
  return platform === 'win32'
    ? { mode: 'script', script: watcherNodeScript(id), interpreter: 'node', timeoutMs: 120000,
        workingDirectory: { type: 'automation-storage' } }
    : { mode: 'script', script: watcherCommand(id), interpreter: 'sh', timeoutMs: 120000,
        workingDirectory: { type: 'automation-storage' } };
}

function normalizedReasoningLevel(value: string | undefined) {
  return value?.trim() || 'medium';
}

function executionConfig(execution: AutomationDetail['execution'] | AutomationExecution) {
  if (execution.mode === 'agent') return { ...execution, reasoningLevel: normalizedReasoningLevel(execution.reasoningLevel) };
  return { mode: execution.mode, script: execution.script, scriptFile: execution.scriptFile,
    interpreter: execution.interpreter, timeoutMs: execution.timeoutMs ?? 120000, env: execution.env ?? {},
    workingDirectory: execution.workingDirectory ?? { type: 'automation-storage' } };
}

type ExternalConfig = Pick<AutomationDetail, 'name' | 'enabled' | 'trigger' | 'execution'>;

export function ownedScript(a: AutomationDetail, id: string) {
  return a.execution.mode === 'script' && (
    (a.execution.interpreter === 'sh' && a.execution.script === watcherCommand(id)) ||
    (a.execution.interpreter === 'node' && a.execution.script === watcherNodeScript(id))
  );
}

function creationMatches(a: AutomationDetail, name: string, spec: RoutineSpec, execution: AutomationExecution) {
  if (a.name !== name || a.enabled || a.origin !== 'app' || a.createdByThreadId !== null ||
    hash(a.trigger) !== hash(spec.trigger)) return false;
  // The host supplies the filename when it persists an inline script.
  const actual = a.execution.mode === 'script' ? { ...a.execution, scriptFile: undefined } : a.execution;
  return hash(executionConfig(actual)) === hash(executionConfig(execution));
}

function expose<T>(value: T) {
  return { ok: true as const, data: value };
}

export function routineService(bb: BbPluginApi, db: Database, tx: Transaction, adapter: Adapter, invalidate: Invalidate, {
  github = runWatchGh, now = Date.now, profileBusy = (_id: string) => false, onWatcherCommit, onOperationFinished, confirmedRoots,
}: { github?: typeof runWatchGh; now?: () => number; profileBusy?: (id: string) => boolean; onWatcherCommit?: () => void;
  onOperationFinished?: (assistantId: string) => void;
  confirmedRoots: (threads: Thread[]) => Promise<Map<string, Thread>> }, getLocale = defaultServerLocale) {
  const active = new Set<string>();
  const reconcilingRootLoss = new Map<string, Promise<'cleared' | 'uncertain' | 'failed' | 'skipped'>>();
  const dry = new Map<string, DryJob>();
  const readOp = db.prepare('SELECT * FROM assistant_routine_ops WHERE request_id=?');
  const pending = db.prepare("SELECT * FROM assistant_routine_ops WHERE routine_id=? AND state IN ('pending','uncertain')");
  const snapshots = db.prepare('SELECT * FROM assistant_watcher_state WHERE routine_id=?');
  const readProfile = db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?');
  type HealthPass = {
    profiles: Map<string, { root_thread_id: string | null }>;
    roots: Map<string, Promise<Thread | null>>;
    boundRoots: Map<string, Promise<Thread | null>>;
    options: Map<string, Promise<Awaited<ReturnType<typeof bb.sdk.threads.defaultExecutionOptions>>>>;
    providers: Map<string, Promise<Awaited<ReturnType<typeof bb.sdk.providers.list>>>>;
    pause: Map<string, PauseSnap>;
    routines: Map<string, StoredRoutine>;
    pendingOps: Map<string, Operation>;
    failedResults: Map<string, string>;
  };

  function createHealthPass(): HealthPass {
    const profiles = new Map((db.prepare('SELECT id, root_thread_id FROM assistant_profiles').all() as
      { id: string; root_thread_id: string | null }[]).map(row => [row.id, { root_thread_id: row.root_thread_id }]));
    const epoch = readGlobalAutonomy(db).epoch;
    const pause = new Map((db.prepare(`SELECT routine_id AS routineId, pause_result AS pauseResult, resumed_at AS resumedAt,
      paused_fingerprint AS pausedFingerprint FROM assistant_pause_routines
      WHERE epoch=? AND resumed_at IS NULL`).all(epoch) as PauseSnap[]).map(row => [row.routineId, row]));
    const routines = new Map((db.prepare('SELECT * FROM assistant_routines').all() as StoredRoutine[]).map(row => [row.id, row]));
    const pendingOps = new Map((db.prepare("SELECT * FROM assistant_routine_ops WHERE state IN ('pending','uncertain')")
      .all() as Operation[]).map(op => [op.routine_id, op]));
    const failedResults = new Map<string, string>();
    for (const row of db.prepare(`SELECT routine_id AS routineId, result_json AS resultJson FROM assistant_routine_ops
      WHERE state='done' AND action IN ('create','attach') ORDER BY updated_at DESC, rowid DESC`).all() as
      { routineId: string; resultJson: string }[]) {
      if (!failedResults.has(row.routineId)) failedResults.set(row.routineId, row.resultJson);
    }
    return {
      profiles, roots: new Map(), boundRoots: new Map(), options: new Map(), providers: new Map(),
      pause, routines, pendingOps, failedResults,
    };
  }

  async function withHealthPass<T>(action: (pass: HealthPass) => Promise<T>): Promise<T> {
    return action(createHealthPass());
  }
  const ownerOfPair = db.prepare('SELECT id, assistant_id FROM assistant_routines WHERE project_id=? AND automation_id=?');
  const notify = (id: string) => invalidate(['routines', id]);
  const operation = (id: string) => readOp.get(id) as Operation | undefined;
  const unfinished = (id: string) => pending.get(id) as Operation | undefined;
  const watcherState = (id: string) => snapshots.get(id) as WatchState;

  function profile(id: string, pass?: HealthPass | null) {
    const row = pass?.profiles.get(id) ?? readProfile.get(id) as { root_thread_id: string | null } | undefined;
    if (!row) throw new WatchFault('NOT_FOUND');
    return row;
  }

  function owned(key: Key) {
    const row = readRoutine(db, key.routineId);
    if (!row || row.assistant_id !== key.assistantId) throw new WatchFault('NOT_FOUND');
    return row;
  }

  function cachedOwned(key: Key, pass?: HealthPass | null) {
    const row = pass?.routines.get(key.routineId);
    if (row && row.assistant_id === key.assistantId) return row;
    return owned(key);
  }

  function current(input: Key & { expectedRevision: number }) {
    const row = owned(input);
    if (row.revision !== input.expectedRevision) throw new WatchFault('CONFLICT');
    if (finished(row)) throw new WatchFault('UNBOUND');
    return row;
  }

  function assertFree(target: WatchTarget, row: StoredRoutine) {
    const existing = ownerOfPair.get(target.projectId, target.automationId) as { id: string } | undefined;
    if (existing && existing.id !== row.id)
      throw new WatchFault('ALREADY_BOUND');
  }

  async function root(assistantId: string, pass?: HealthPass | null) {
    if (pass) {
      let pending = pass.roots.get(assistantId);
      if (!pending) {
        pending = readRoot(assistantId, pass);
        pass.roots.set(assistantId, pending);
      }
      return pending;
    }
    return readRoot(assistantId);
  }

  async function readRoot(assistantId: string, pass?: HealthPass | null) {
    const id = profile(assistantId, pass).root_thread_id;
    if (!id) return null;
    let thread;
    try { thread = await bb.sdk.threads.get({ threadId: id }); }
    catch { throw new WatchFault('UNAVAILABLE', 'Исходный чат недоступен.'); }
    if (profile(assistantId, pass).root_thread_id !== id || thread.id !== id || thread.deletedAt != null ||
      thread.parentThreadId != null || thread.sourceThreadId != null)
      throw new WatchFault('TARGET_CHANGED');
    if (thread.archivedAt != null) throw new WatchFault('FORBIDDEN', 'Помощник в архиве.');
    const owners = await confirmedRoots([thread]).catch(() => { throw new WatchFault('UNAVAILABLE'); });
    if (owners.get(assistantId)?.id !== id || profile(assistantId, pass).root_thread_id !== id)
      throw new WatchFault('TARGET_CHANGED');
    return thread;
  }

  async function defaultExecutionOptions(threadId: string, pass?: HealthPass | null) {
    if (!pass) return bb.sdk.threads.defaultExecutionOptions({ threadId });
    let pending = pass.options.get(threadId);
    if (!pending) {
      pending = bb.sdk.threads.defaultExecutionOptions({ threadId });
      pass.options.set(threadId, pending);
    }
    return pending;
  }

  async function listProviders(environmentId: string, pass?: HealthPass | null) {
    if (!pass) return bb.sdk.providers.list({ environmentId });
    let pending = pass.providers.get(environmentId);
    if (!pending) {
      pending = bb.sdk.providers.list({ environmentId });
      pass.providers.set(environmentId, pending);
    }
    return pending;
  }

  async function accessibleProject(projectId: string) {
    const projects = await bb.sdk.projects.list({ includePersonal: true }).catch(() => {
      throw new WatchFault('UNAVAILABLE');
    });
    if (!projects.some(project => project.id === projectId)) throw new WatchFault('NOT_FOUND');
  }

  async function getAutomation(target: WatchTarget) {
    const automation = await adapter.get(target);
    if ('problem' in automation) throw new WatchFault('INCOMPATIBLE', 'Повреждена запись автоматизации.');
    return automation;
  }

  async function findAutomation(target: WatchTarget) {
    try {
      return await getAutomation(target);
    } catch (error) {
      if (!(error instanceof WatchFault) || !['NOT_FOUND', 'UNAVAILABLE', 'INTERNAL'].includes(error.code)) throw error;
      await accessibleProject(target.projectId);
      const list = await adapter.list({ projectId: target.projectId });
      if (list.some(a => a.projectId === target.projectId && a.id === target.automationId)) throw error;
      return null;
    }
  }

  function view(row: StoredRoutine, a: AutomationDetail | null = null,
    health: RoutineView['health'] = null, showPending = true, syncAvailable = false, check?: RoutineView['check'],
    pendingOp?: Operation | null, failedResult?: string | null, pass?: HealthPass | null): RoutineView {
    const op = showPending ? (pendingOp === undefined
      ? (pass ? pass.pendingOps.get(row.id) : unfinished(row.id))
      : pendingOp ?? undefined) : undefined;
    const spec = specOf(row);
    const actions: RoutineView['actions'] = [];
    if (op) actions.push('retry');
    else if (!finished(row)) {
      if (syncAvailable) actions.push('sync');
      if (row.state === 'waiting_root') actions.push('open_root', 'retry');
      if (spec && (row.state === 'draft' || (row.state === 'failed' && !row.automation_id))) actions.push('retry');
      if (spec && (!health || !row.automation_id)) actions.push('update', 'set_enabled');
      if (a && !health && row.state === 'ready') {
        if (!spec) actions.push('update', 'set_enabled');
        actions.push('run');
      }
      if (row.kind === 'watcher') actions.push('dry_run');
      if (!(row.kind === 'watcher' && health === 'CONFLICT')) actions.push('detach');
      actions.push('delete');
    }
    const lastFailure = row.state === 'failed'
      ? (failedResult !== undefined ? (failedResult ? { result_json: failedResult } : undefined)
        : pass?.failedResults.has(row.id) ? { result_json: pass.failedResults.get(row.id)! }
        : pass ? undefined
        : db.prepare(`SELECT result_json FROM assistant_routine_ops WHERE routine_id=?
      AND state='done' AND action IN ('create','attach') ORDER BY updated_at DESC,rowid DESC LIMIT 1`)
          .get(row.id) as { result_json: string } | undefined)
      : undefined;
    return {
      assistantId: row.assistant_id, routineId: row.id, kind: row.kind, state: row.state, revision: row.revision,
      projectId: row.project_id || null, automationId: row.automation_id, spec,
      automation: a ? { name: a.name, enabled: a.enabled, trigger: a.trigger, nextRunAt: a.nextRunAt,
        lastRunStatus: a.lastRunStatus, lastError: a.lastError ? clippedExcerpt(a.lastError) : null } : null,
      health: health ?? (op?.state === 'uncertain' || row.state === 'uncertain' ? 'ROUTINE_UNCERTAIN'
        : spec?.trigger.triggerType === 'once' && spec.trigger.runAt <= now() && !a ? 'INVALID_AUTOMATION'
        : row.state === 'failed' ? (lastFailure && (JSON.parse(lastFailure.result_json) as RpcFailure).code) || 'UNBOUND' : null),
      actions, pendingRequestId: op?.request_id ?? null,
      ...(check ? { check } : {}),
    };
  }

  function pauseSnap(routineId: string, pass?: HealthPass | null): PauseSnap | undefined {
    if (pass) return pass.pause.get(routineId);
    const epoch = readGlobalAutonomy(db).epoch;
    return db.prepare(`SELECT routine_id AS routineId, pause_result AS pauseResult, resumed_at AS resumedAt,
      paused_fingerprint AS pausedFingerprint FROM assistant_pause_routines
      WHERE routine_id=? AND epoch=? AND resumed_at IS NULL`).get(routineId, epoch) as PauseSnap | undefined;
  }

  function desiredFingerprint(spec: RoutineSpec, execution: AutomationDetail['execution']) {
    return fingerprint({ name: spec.name, enabled: spec.enabled, trigger: spec.trigger, execution });
  }

  function localExecution(row: StoredRoutine, a: AutomationDetail): AutomationDetail['execution'] {
    const spec = specOf(row);
    if (spec?.kind === 'ritual' && a.execution.mode === 'agent') return { ...a.execution, prompt: spec.prompt };
    if (row.kind === 'watcher') return a.execution;
    return a.execution;
  }

  function localSpecProjection(spec: RoutineSpec, a: AutomationDetail) {
    const execution = spec.kind === 'ritual' && a.execution.mode === 'agent'
      ? { ...a.execution, prompt: spec.prompt } : a.execution;
    return { name: spec.name, enabled: spec.enabled, trigger: spec.trigger, execution };
  }

  function assertTrustedSpecBaseline(row: StoredRoutine, spec: RoutineSpec, a: AutomationDetail) {
    if (row.external_fingerprint && fingerprint(localSpecProjection(spec, a)) !== row.external_fingerprint)
      throw new WatchFault('CONFLICT');
  }

  function assertSyncNonSyncedBaseline(row: StoredRoutine, spec: RoutineSpec, a: AutomationDetail, desired: AgentExecution) {
    if (!row.external_fingerprint || spec.kind !== 'ritual' || a.execution.mode !== 'agent') return;
    const baseline = row.external_fingerprint;
    if (fingerprint(a) === baseline) return;
    const accounted = {
      name: spec.name, enabled: spec.enabled, trigger: spec.trigger,
      execution: { ...a.execution, prompt: spec.prompt },
    };
    if (fingerprint(accounted) === baseline) return;
    const restoredExecution = {
      ...accounted.execution, providerId: desired.providerId, model: desired.model,
      reasoningLevel: normalizedReasoningLevel(desired.reasoningLevel),
      ...(desired.serviceTier ? { serviceTier: desired.serviceTier } : {}),
    };
    if (!desired.serviceTier) delete (restoredExecution as { serviceTier?: string }).serviceTier;
    if (fingerprint({ ...accounted, execution: restoredExecution }) === baseline) return;
    throw new WatchFault('CONFLICT');
  }

  function externalVersionOf(a: AutomationDetail) {
    return hash([fingerprint(a), a.createdAt, a.updatedAt]);
  }

  async function recipientVerified(row: StoredRoutine, a: AutomationDetail, pass?: HealthPass | null) {
    try {
      await checkRecipient(row, a, row.kind === 'ritual', pass);
      return true;
    } catch {
      return false;
    }
  }

  function healthOf(row: StoredRoutine): HealthRow {
    return healthRowFromStored(row);
  }

  async function refreshView(row: StoredRoutine, detail = false, pendingOp?: Operation | null, failedResult?: string | null,
    live = true, pass?: HealthPass | null, showPending = true) {
    const target = pair(row);
    const latest = () => (live ? owned : (key: Key) => cachedOwned(key, pass))({ assistantId: row.assistant_id, routineId: row.id });
    const withCheck = (current: StoredRoutine, a: AutomationDetail | null, health: RoutineView['health'],
      check?: RoutineView['check'], sync = false) => view(current, a, health, showPending, sync, detail ? check : undefined,
        pendingOp, failedResult, pass);
    if (!target || !row.project_id || row.state !== 'ready') {
      return withCheck(row, null, null, uncheckedCheck(healthOf(row)));
    }
    try {
      const a = await findAutomation(target);
      const current = latest();
      if (current.revision !== row.revision || current.state !== row.state)
        return withCheck(current, null, null, uncheckedCheck(healthOf(current)));
      if (!a) return withCheck(current, null, 'NOT_FOUND', uncheckedCheck(healthOf(current), 'unavailable', now()));
      const measured = await measuredEntry(healthOf(current), a, pauseSnap(current.id, pass), now(),
        (_healthRow, automation) => ritualExecutionDrift(current, automation, pass),
        async (_healthRow, automation) => recipientVerified(current, automation, pass), 'full');
      const after = latest();
      if (after.revision !== current.revision || after.state !== current.state)
        return withCheck(after, null, null, uncheckedCheck(healthOf(after)));
      const health = measured.check.configAligned === 'conflict' ? 'CONFLICT' as const : null;
      const sync = after.kind === 'ritual' && a.execution.mode === 'agent'
        && (health === 'CONFLICT' || measured.check.executionDrift === true);
      return withCheck(after, a, health, measured.check, sync);
    } catch (error) {
      const current = latest();
      if (current.revision !== row.revision || current.state !== row.state)
        return withCheck(current, null, null, uncheckedCheck(healthOf(current)));
      const code = failure(error).code;
      return withCheck(current, null, code, uncheckedCheck(healthOf(current), 'unavailable', now()));
    }
  }

  function completed<T>(op: Operation): T {
    const result = JSON.parse(op.result_json!) as { ok: true; data: T } | RpcFailure;
    if (!result.ok) throw new WatchFault(result.code, result.message);
    return result.data;
  }

  function reserve(input: Draft | Cas, intent: Intent, payload: unknown, insideArchive: boolean): Operation {
    const previous = operation(input.requestId);
    const inputHash = hash([intent.action, payload]);
    if (previous) {
      const row = readRoutine(db, previous.routine_id);
      if (previous.input_hash !== inputHash || row?.assistant_id !== input.assistantId ||
        ('routineId' in input && row.id !== input.routineId)) throw new WatchFault('CONFLICT');
      return previous;
    }
    if (((intent.action === 'enable' && intent.enabled) || (intent.action === 'create' && intent.spec.enabled)) &&
      readGlobalAutonomy(db).paused) throw new WatchFault('BUSY', 'Сначала снимите общую паузу.');
    if ([...dry.values()].some(job => job.expires > now() && job.requestId === input.requestId))
      throw new WatchFault('CONFLICT');
    if (!insideArchive && profileBusy(input.assistantId)) throw new WatchFault('BUSY');
    profile(input.assistantId);
    let id: string;
    if ('routineId' in input) {
      id = current(input).id;
      if (unfinished(id)) throw new WatchFault('BUSY');
    } else {
      id = newRoutineId();
      if (intent.action === 'create') {
        validateFutureTrigger(intent.spec.trigger, now());
        insertRoutine(db, { id, assistantId: input.assistantId, projectId: intent.spec.projectId,
          kind: intent.spec.kind, spec: intent.spec }, now());
      } else if (intent.action === 'attach') {
        insertRoutine(db, { id, assistantId: input.assistantId, projectId: intent.target.projectId, kind: 'legacy' }, now());
        assertFree(intent.target, readRoutine(db, id)!);
      } else throw new WatchFault('INTERNAL');
    }
    insertRoutineOperation(db, { requestId: input.requestId, routineId: id, action: intent.action, inputHash, intent }, now());
    return operation(input.requestId)!;
  }

  function saveIntent(op: Operation, intent: Intent) {
    const json = JSON.stringify(intent);
    const saved = db.prepare(`UPDATE assistant_routine_ops SET intent_json=?,updated_at=?
      WHERE request_id=? AND state<>'done' AND intent_json=?`).run(json, now(), op.request_id, op.intent_json);
    if (!saved.changes) throw new WatchFault('BUSY');
    op.intent_json = json;
  }

  function markDone(op: Operation, result: unknown) {
    const saved = db.prepare(`UPDATE assistant_routine_ops SET state='done',result_json=?,updated_at=?
      WHERE request_id=? AND state<>'done'`).run(JSON.stringify(result), now(), op.request_id);
    if (!saved.changes) throw new WatchFault('BUSY');
  }

  function dropRemovedTargets(row: StoredRoutine, spec: RoutineSpec) {
    const old = specOf(row);
    if (spec.kind !== 'watcher' || old?.kind !== 'watcher') return;
    const next = spec.watchConfig, previous = old.watchConfig;
    const releaseTargets = new Set(next.releases.map(repo => repo.toLowerCase()));
    const pullTargets = new Set(next.pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`));
    const tagTargets = new Set((next.version === 2 ? next.tags : []).map(repo => repo.toLowerCase()));
    const repoPullTargets = new Set((next.version === 2 ? next.repoPulls : []).map(repo => repo.toLowerCase()));
    const branchTargets = new Set((next.version === 2 ? next.branches : []).map(({ repo, branch }) => repo.toLowerCase() + '@' + branch));
    const branchKey = (key: string) => {
      const at = key.lastIndexOf('@');
      return key.slice(0, at).toLowerCase() + key.slice(at);
    };
    const oldBranches = previous.version === 2 ? previous.branches : [];
    if (previous.releases.every(repo => releaseTargets.has(repo.toLowerCase())) &&
      previous.pulls.every(({ repo, number }) => pullTargets.has(`${repo.toLowerCase()}#${number}`)) &&
      (previous.version !== 2 || previous.tags.every(repo => tagTargets.has(repo.toLowerCase()))) &&
      (previous.version !== 2 || previous.repoPulls.every(repo => repoPullTargets.has(repo.toLowerCase()))) &&
      oldBranches.every(({ repo, branch }) => branchTargets.has(repo.toLowerCase() + '@' + branch))) return;
    let sample;
    try { sample = parseSnapshot(watcherState(row.id).snapshot_json); }
    catch { return; } // Keep a corrupt snapshot available for diagnosis.
    if (!sample) return;
    const releases = snapshotReleases(sample);
    delete sample.release;
    sample.releases = Object.fromEntries(Object.entries(releases).filter(([key]) => releaseTargets.has(key.toLowerCase())));
    sample.pulls = Object.fromEntries(Object.entries(sample.pulls).filter(([key]) => pullTargets.has(key.toLowerCase())));
    if (sample.tags) sample.tags = Object.fromEntries(Object.entries(sample.tags).filter(([key]) => tagTargets.has(key.toLowerCase())));
    if (sample.repoPulls) sample.repoPulls = Object.fromEntries(Object.entries(sample.repoPulls).filter(([key]) => repoPullTargets.has(key.toLowerCase())));
    if (sample.branches) sample.branches = Object.fromEntries(Object.entries(sample.branches).filter(([key]) => branchTargets.has(branchKey(key))));
    db.prepare(`UPDATE assistant_watcher_state SET snapshot_json=?,snapshot_revision=snapshot_revision+1,updated_at=?
      WHERE routine_id=?`).run(JSON.stringify(sample), now(), row.id);
  }

  function finishInTransaction(op: Operation, state: StoredRoutine['state'], a: AutomationDetail | null, spec?: RoutineSpec,
    beforeWrite?: () => void, storedFingerprint?: string | null, deferDone = false) {
    const latest = operation(op.request_id)!;
    if (latest.state === 'done') return completed<RoutineView>(latest);
    const intent = JSON.parse(latest.intent_json) as Intent;
    if (deferDone && (intent.action === 'sync' || intent.action === 'reconcile') && intent.localApplied)
      return view(readRoutine(db, op.routine_id)!, a, null, false);
    beforeWrite?.();
    const row = readRoutine(db, op.routine_id)!;
    if (spec) dropRemovedTargets(row, spec);
    const serial = spec ? JSON.stringify(spec) : row.desired_config_json;
    const effectiveState = state === 'ready' && row.kind === 'ritual' &&
      (row.state === 'waiting_root' || profile(row.assistant_id).root_thread_id === null) ? 'waiting_root' : state;
    db.prepare(`UPDATE assistant_routines SET state=?,automation_id=?,external_fingerprint=?,
      desired_config_json=?,revision=revision+1,updated_at=? WHERE id=?`)
      .run(effectiveState, a?.id ?? null, storedFingerprint !== undefined ? storedFingerprint : a ? fingerprint(a) : null, serial, now(), row.id);
    if (intent.action === 'create' && intent.seedId && intent.seedRevision && (effectiveState === 'ready' || effectiveState === 'waiting_root'))
      db.prepare('DELETE FROM assistant_routine_seeds WHERE assistant_id=? AND id=? AND revision=?')
        .run(row.assistant_id, intent.seedId, intent.seedRevision);
    const result = view(readRoutine(db, row.id)!, a, null, false);
    if (deferDone && (intent.action === 'sync' || intent.action === 'reconcile')) {
      intent.localApplied = true;
      saveIntent(op, intent);
      return result;
    }
    markDone(op, expose(result));
    return result;
  }

  function finish(op: Operation, state: StoredRoutine['state'], a: AutomationDetail | null, spec?: RoutineSpec, beforeWrite?: () => void,
    storedFingerprint?: string | null, deferDone = false) {
    return tx(() => finishInTransaction(op, state, a, spec, beforeWrite, storedFingerprint, deferDone));
  }

  function link(row: StoredRoutine, target: WatchTarget) {
    assertFree(target, row);
    db.prepare('UPDATE assistant_routines SET automation_id=?,updated_at=? WHERE id=?').run(target.automationId, now(), row.id);
  }

  type AgentExecution = Extract<AutomationExecution, { mode: 'agent' }>;

  async function ritualExecution(row: StoredRoutine, spec: Extract<RoutineSpec, { kind: 'ritual' }>,
    pass?: HealthPass | null): Promise<AgentExecution | null> {
    const thread = await root(row.assistant_id, pass);
    if (!thread) return null;
    if (thread.projectId !== row.project_id) throw new WatchFault('TARGET_CHANGED');
    if (!thread.environmentId) return null;
    const [options, providers] = await Promise.all([
      defaultExecutionOptions(thread.id, pass),
      listProviders(thread.environmentId, pass),
    ]).catch(() => {
      throw new WatchFault('UNAVAILABLE', 'Параметры исполнения исходного чата недоступны.');
    });
    if (profile(row.assistant_id, pass).root_thread_id !== thread.id) throw new WatchFault('TARGET_CHANGED');
    if (!options?.model || !thread.providerId) return null;
    const provider = providers.find(provider => provider.id === thread.providerId);
    if (!provider?.available) throw new WatchFault('UNAVAILABLE', 'Провайдер исходного чата недоступен в его окружении.');
    if (!provider.capabilities.permissionModes.includes(options.permissionMode))
      throw new WatchFault('INVALID_AUTOMATION', 'Провайдер не поддерживает режим разрешений исходного чата.');
    return { mode: 'agent', prompt: spec.prompt, providerId: thread.providerId, model: options.model,
      permissionMode: options.permissionMode,
      reasoningLevel: normalizedReasoningLevel(options.reasoningLevel),
      ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
      environment: { type: 'reuse', environmentId: thread.environmentId }, targetThreadId: thread.id };
  }

  async function ritualExecutionDrift(row: StoredRoutine, a: AutomationDetail, pass?: HealthPass | null): Promise<boolean | null> {
    const spec = specOf(row);
    if (spec?.kind !== 'ritual' || a.execution.mode !== 'agent') return false;
    try {
      const desired = await ritualExecution(row, spec, pass);
      if (!desired) return false;
      const environment = a.execution.environment;
      const environmentDrift = environment?.type !== 'reuse' || desired.environment.type !== 'reuse'
        || environment.environmentId !== desired.environment.environmentId;
      return desired.providerId !== a.execution.providerId || desired.model !== a.execution.model
        || normalizedReasoningLevel(desired.reasoningLevel) !== normalizedReasoningLevel(a.execution.reasoningLevel)
        || (desired.serviceTier ?? '') !== (a.execution.serviceTier ?? '')
        || desired.targetThreadId !== a.execution.targetThreadId || environmentDrift
        || a.projectId !== row.project_id;
    } catch (error) {
      if (error instanceof WatchFault && ['UNAVAILABLE', 'TIMEOUT', 'NO_THREAD'].includes(error.code)) return null;
      return null;
    }
  }

  async function readBoundRoot(assistantId: string, pass?: HealthPass | null) {
    if (pass) {
      let pending = pass.boundRoots.get(assistantId);
      if (!pending) {
        pending = readBoundRootUncached(assistantId, pass);
        pass.boundRoots.set(assistantId, pending);
      }
      return pending;
    }
    return readBoundRootUncached(assistantId);
  }

  async function readBoundRootUncached(assistantId: string, pass?: HealthPass | null) {
    const id = profile(assistantId, pass).root_thread_id;
    if (!id) return null;
    let thread;
    try { thread = await bb.sdk.threads.get({ threadId: id }); }
    catch { throw new WatchFault('UNAVAILABLE', 'Исходный чат недоступен.'); }
    if (profile(assistantId, pass).root_thread_id !== id || thread.id !== id || thread.deletedAt != null ||
      thread.parentThreadId != null || thread.sourceThreadId != null)
      throw new WatchFault('TARGET_CHANGED');
    return thread;
  }

  async function checkRecipient(row: StoredRoutine, a: AutomationDetail, requireActiveRoot: boolean, pass?: HealthPass | null) {
    if (row.kind === 'watcher') {
      if (!ownedScript(a, row.id)) throw new WatchFault('TARGET_CHANGED');
      if (requireActiveRoot) await root(row.assistant_id, pass);
      return;
    }
    const thread = requireActiveRoot ? await root(row.assistant_id, pass) : null;
    const threadId = thread?.id ?? profile(row.assistant_id, pass).root_thread_id;
    if (!threadId || (recipient(a) !== undefined && recipient(a) !== threadId) ||
      (row.kind === 'ritual' && (a.execution.mode !== 'agent' || a.execution.targetThreadId !== threadId)))
      throw new WatchFault('TARGET_CHANGED');
    if (row.kind === 'ritual') {
      const expected = thread ?? await readBoundRoot(row.assistant_id, pass);
      if (!expected || !managedRitualBound(a, expected, row.project_id)) throw new WatchFault('TARGET_CHANGED');
    }
  }

  function updateStep(a: AutomationDetail, patch: AutomationUpdate, next: ExternalConfig): Step {
    return { before: fingerprint(a), after: fingerprint(next), mutation: { type: 'update', patch } };
  }

  function enableStep(a: ExternalConfig, enabled: boolean): Step {
    return { before: fingerprint(a), after: fingerprint({ ...a, enabled }), mutation: { type: 'enable', enabled } };
  }

  async function executeSteps(target: WatchTarget, steps: Step[], check?: (a: AutomationDetail) => Promise<void>,
    gate?: { expectedExternalVersion?: string; persist?: () => void }) {
    let a = await findAutomation(target);
    const pending = gate?.expectedExternalVersion
      ? steps.filter(step => !(step.issued && a && fingerprint(a) === step.after))
      : (() => {
        const initial = a ? fingerprint(a) : null;
        // A retry may observe the outcome of any previously submitted step.
        let completedThrough = steps.length - 1;
        while (completedThrough >= 0 && steps[completedThrough].after !== initial) completedThrough--;
        return steps.slice(completedThrough + 1);
      })();
    for (const step of pending) {
      if (step.issued && a && fingerprint(a) === step.after) continue;
      if (!a || step.before !== fingerprint(a)) throw new WatchFault('CONFLICT');
      const m = step.mutation;
      if (check) await check(a);
      const refusePausedEnable = () => {
        if (m.type === 'enable' && m.enabled && readGlobalAutonomy(db).paused)
          throw new WatchFault('BUSY', 'Сначала снимите общую паузу.');
      };
      if (gate?.expectedExternalVersion) {
        const current = await findAutomation(target);
        if (!current) throw new WatchFault('NOT_FOUND');
        if (step.issued) {
          if (fingerprint(current) === step.after) {
            a = current;
            continue;
          }
          if (externalVersionOf(current) !== gate.expectedExternalVersion) throw new WatchFault('CONFLICT');
        } else {
          if (externalVersionOf(current) !== gate.expectedExternalVersion) throw new WatchFault('CONFLICT');
          if (fingerprint(current) !== step.before) throw new WatchFault('CONFLICT');
          refusePausedEnable();
          step.issued = true;
          gate.persist?.();
        }
        a = current;
      }
      refusePausedEnable();
      try {
        if (m.type === 'delete') await adapter.delete(target);
        else if (m.type === 'enable') await adapter.setEnabled(target, m.enabled);
        else await adapter.update(target, m.patch);
      } catch (error) {
        if (error instanceof WatchFault && ['INVALID_AUTOMATION', 'FORBIDDEN'].includes(error.code))
          throw new RejectedMutation(error.code, error.message);
        throw error;
      } finally {
        adapter.invalidate(target.projectId);
      }
      a = await findAutomation(target);
      if ((a ? fingerprint(a) : null) !== step.after) throw new WatchFault('CONFLICT');
    }
    return a;
  }

  async function create(op: Operation, row: StoredRoutine, intent: Extract<Intent, { action: 'create' }>) {
    if (row.state === 'waiting_root' && row.automation_id)
      throw new WatchFault('ROUTINE_UNCERTAIN', 'Сначала завершите очистку прежней автоматизации ритуала.');
    let spec = intent.spec;
    const marker = '[bb-pals ' + op.request_id + ']';
    const name = spec.name === marker ? marker + ' (paused)' : marker;
    let target = pair(row);
    if (!intent.issued) {
      if (spec.kind === 'ritual' && ['waiting_root', 'draft', 'failed'].includes(row.state)) {
        const thread = await root(row.assistant_id);
        if (thread && thread.projectId !== row.project_id) {
          spec = intent.spec = { ...spec, projectId: thread.projectId };
          tx(() => {
            saveIntent(op, intent);
            db.prepare('UPDATE assistant_routines SET project_id=?,desired_config_json=? WHERE id=?')
              .run(spec.projectId, JSON.stringify(spec), row.id);
          });
          row = { ...row, project_id: spec.projectId };
        }
      }
      await accessibleProject(row.project_id);
      validateFutureTrigger(spec.trigger, now());
      const execution: AutomationExecution | null = spec.kind === 'watcher'
        ? watcherExecution(row.id)
        : await ritualExecution(row, spec);
      if (!execution) return finish(op, 'waiting_root', null, spec);
      if (spec.kind === 'watcher') await root(row.assistant_id);
      if (row.state === 'waiting_root') {
        const expectedRootId = spec.kind === 'ritual' && execution.mode === 'agent' ? execution.targetThreadId : null;
        tx(() => {
          if (expectedRootId && profile(row.assistant_id).root_thread_id !== expectedRootId) throw new WatchFault('TARGET_CHANGED');
          const moved = db.prepare(`UPDATE assistant_routines SET state='pending',revision=revision+1,updated_at=?
            WHERE id=? AND state='waiting_root' AND automation_id IS NULL`).run(now(), row.id);
          if (!moved.changes) throw new WatchFault('ROUTINE_UNCERTAIN');
        });
        row = { ...row, state: 'pending' as const, revision: row.revision + 1 };
      }
      // Persist this boundary before the first call. On restart an issued
      // create with no known ID can only be resolved by its unique marker.
      intent.issued = execution;
      saveIntent(op, intent);
      try {
        const created = await adapter.create({ projectId: row.project_id, name, enabled: false, trigger: spec.trigger, execution });
        target = { projectId: row.project_id, automationId: created.id };
        tx(() => link(row, target!));
      } catch (error) {
        if (['INVALID_AUTOMATION', 'FORBIDDEN'].includes(failure(error).code)) {
          delete intent.issued;
          saveIntent(op, intent);
          throw error;
        }
        target = null;
      }
    }
    if (!target) {
      const list = await adapter.list({ projectId: row.project_id });
      const matches = list.filter(a => a.projectId === row.project_id && a.name === name);
      if (matches.length !== 1) throw new WatchFault('ROUTINE_UNCERTAIN');
      target = { projectId: row.project_id, automationId: matches[0].id };
      const a = await getAutomation(target);
      if (!creationMatches(a, name, spec, intent.issued)) throw new WatchFault('ROUTINE_UNCERTAIN');
      tx(() => link(row, target!));
    }
    if (!intent.steps) {
      const a = await getAutomation(target);
      if (!creationMatches(a, name, spec, intent.issued)) throw new WatchFault('TARGET_CHANGED');
      intent.steps = [updateStep(a, { name: spec.name }, { ...a, name: spec.name }),
        enableStep({ ...a, name: spec.name }, spec.enabled)].filter(step => step.before !== step.after);
      saveIntent(op, intent);
    }
    const a = await executeSteps(target, intent.steps, candidate => checkRecipient(row, candidate, true));
    if (!a) throw new WatchFault('ROUTINE_UNCERTAIN');
    return finish(op, 'ready', a, spec);
  }

  async function attach(op: Operation, row: StoredRoutine, { target }: Extract<Intent, { action: 'attach' }>) {
    await accessibleProject(target.projectId);
    const a = await getAutomation(target);
    await checkRecipient(row, a, true);
    if (a.execution.mode === 'script' && a.execution.script?.includes('pals watch run routine_'))
      throw new WatchFault('TARGET_CHANGED');
    return finishAttach(op, row, target, a);
  }

  function finishAttach(op: Operation, row: StoredRoutine, target: WatchTarget, a: AutomationDetail) {
    // Recheck both storage generations in the same transaction as the binding.
    return finish(op, 'ready', a, undefined, () => assertFree(target, row));
  }

  async function change(op: Operation, row: StoredRoutine, intent: Exclude<Intent, { action: 'create' | 'attach' | 'run' }>) {
    const target = pair(row);
    const terminal = intent.action === 'detach' || (intent.action === 'reconcile' && intent.reconcile.action === 'detach_local')
      ? 'detached' : intent.action === 'delete' ? 'deleted' : null;
    let spec = 'spec' in intent ? intent.spec : undefined;
    if (!intent.steps) {
      const existing = specOf(row);
      if (intent.action === 'update') {
        if ((intent.patch.watchConfig && row.kind !== 'watcher') || (intent.patch.prompt && row.kind !== 'ritual'))
          throw new WatchFault('UNSUPPORTED');
        if (existing) spec = routineSpec.parse({ ...existing, ...intent.patch });
        if (intent.patch.trigger) validateFutureTrigger(intent.patch.trigger, now());
        intent.spec = spec;
      }
      if (intent.action === 'enable' && existing) {
        spec = { ...existing, enabled: intent.enabled };
        if (intent.enabled) validateFutureTrigger(spec.trigger, now());
        intent.spec = spec;
      }
      if (!target || !target.projectId) {
        if (intent.action === 'reconcile' && intent.reconcile.action === 'detach_local') throw new WatchFault('UNBOUND');
        if (!terminal && !spec) throw new WatchFault('UNBOUND');
        return finish(op, terminal ?? row.state, null, spec, undefined, undefined, intent.action === 'sync' || intent.action === 'reconcile');
      }
      if (intent.action === 'detach' && row.kind !== 'watcher') return finish(op, 'detached', null);
      const a = await findAutomation(target);
      if (!a && terminal) return finish(op, terminal, null, undefined, undefined, undefined, intent.action === 'reconcile');
      if (!a) throw new WatchFault('NOT_FOUND');
      if (intent.action === 'reconcile') {
        if (externalVersionOf(a) !== intent.reconcile.expectedExternalVersion) throw new WatchFault('CONFLICT');
      } else if (intent.action !== 'sync' && row.external_fingerprint && row.external_fingerprint !== fingerprint(a)) {
        throw new WatchFault('CONFLICT');
      }
      await checkRecipient(row, a, intent.action === 'update' || intent.action === 'sync' || intent.action === 'reconcile'
        || (intent.action === 'enable' && intent.enabled));
      if (intent.action === 'reconcile') {
        const latestExternal = await findAutomation(target);
        if (!latestExternal || externalVersionOf(latestExternal) !== intent.reconcile.expectedExternalVersion)
          throw new WatchFault('CONFLICT');
      }
      if (intent.action === 'reconcile' && intent.reconcile.action === 'detach_local') {
        const latestExternal = await findAutomation(target);
        if (!latestExternal || externalVersionOf(latestExternal) !== intent.reconcile.expectedExternalVersion)
          throw new WatchFault('CONFLICT');
        return finish(op, 'detached', null, undefined, undefined, undefined, true);
      }
      if (intent.action === 'sync') {
        const currentExecution = a.execution;
        if (row.kind !== 'ritual' || existing?.kind !== 'ritual' || currentExecution.mode !== 'agent') throw new WatchFault('UNSUPPORTED');
        const desired = await ritualExecution(row, existing);
        if (!desired) throw new WatchFault('NO_THREAD');
        const thread = await root(row.assistant_id);
        if (!thread || !managedRitualBound(a, thread, row.project_id)) throw new WatchFault('TARGET_CHANGED');
        const providers = await listProviders(thread.environmentId!).catch(() => {
          throw new WatchFault('UNAVAILABLE', 'Параметры исполнения исходного чата недоступны.');
        });
        const provider = providers.find(item => item.id === desired.providerId);
        if (!provider?.available) throw new WatchFault('UNAVAILABLE', 'Провайдер исходного чата недоступен в его окружении.');
        if (!provider.capabilities.permissionModes.includes(currentExecution.permissionMode))
          throw new WatchFault('INVALID_AUTOMATION', 'Провайдер не поддерживает режим разрешений исходного чата.');
        assertSyncNonSyncedBaseline(row, existing, a, desired);
        const agent = { providerId: desired.providerId, model: desired.model, reasoningLevel: desired.reasoningLevel,
          serviceTier: desired.serviceTier ?? null };
        const execution = { ...currentExecution, providerId: desired.providerId, model: desired.model,
          reasoningLevel: desired.reasoningLevel, ...(desired.serviceTier ? { serviceTier: desired.serviceTier } : {}) };
        if (!desired.serviceTier) delete (execution as { serviceTier?: string }).serviceTier;
        intent.desiredFingerprint = desiredFingerprint(existing, executionConfig({ ...execution, prompt: existing.prompt }) as AutomationDetail['execution']);
        intent.steps = [updateStep(a, { agent }, { ...a, execution: executionConfig(execution) as AutomationDetail['execution'] })];
      } else if (intent.action === 'reconcile') {
        const field = intent.reconcile.field!;
        const spec = existing;
        if (!spec) throw new WatchFault('UNSUPPORTED');
        if ((intent.reconcile.action === 'accept_external' || intent.reconcile.action === 'restore_local'))
          assertTrustedSpecBaseline(row, spec, a);
        if (intent.reconcile.action === 'accept_external') {
          if (field === 'prompt' && (spec.kind !== 'ritual' || a.execution.mode !== 'agent')) throw new WatchFault('INVALID_AUTOMATION');
          let next;
          try {
            next = field === 'name' ? { ...spec, name: a.name }
              : field === 'trigger' ? { ...spec, trigger: a.trigger }
              : field === 'enabled' ? { ...spec, enabled: a.enabled }
              : spec.kind === 'ritual' && a.execution.mode === 'agent' ? { ...spec, prompt: a.execution.prompt } : spec;
            intent.spec = routineSpec.parse(next);
          } catch {
            throw new WatchFault('INVALID_AUTOMATION');
          }
          const execution = intent.spec.kind === 'ritual' && a.execution.mode === 'agent'
            ? { ...a.execution, prompt: intent.spec.prompt } : a.execution;
          intent.desiredFingerprint = desiredFingerprint(intent.spec, execution);
          intent.steps = [];
        } else {
          const patch = field === 'name' ? { name: spec.name }
            : field === 'trigger' ? { trigger: spec.trigger }
            : field === 'enabled' ? undefined
            : spec.kind === 'ritual' ? { agent: { prompt: spec.prompt } } : undefined;
          if (field === 'enabled') {
            intent.steps = [enableStep(a, spec.enabled)];
            intent.desiredFingerprint = desiredFingerprint(spec, localExecution(row, { ...a, enabled: spec.enabled }));
          } else {
            if (!patch) throw new WatchFault('INVALID_AUTOMATION');
            const next = { ...a, name: field === 'name' ? spec.name : a.name, trigger: field === 'trigger' ? spec.trigger : a.trigger,
              execution: field === 'prompt' && a.execution.mode === 'agent' && spec.kind === 'ritual'
                ? { ...a.execution, prompt: spec.prompt } : a.execution };
            intent.steps = [updateStep(a, patch, next)];
            intent.desiredFingerprint = desiredFingerprint(spec, localExecution(row, next));
          }
          intent.spec = spec;
        }
      } else if (intent.action === 'delete') {
        intent.steps = [{ before: fingerprint(a), after: null, mutation: { type: 'delete' } }];
      } else if (intent.action === 'detach' || intent.action === 'enable') {
        intent.steps = [enableStep(a, intent.action === 'enable' && intent.enabled)];
      } else if (intent.action === 'update') {
        const { name, trigger, prompt } = intent.patch;
        const patch = { ...(name !== undefined ? { name } : {}), ...(trigger ? { trigger } : {}),
          ...(prompt ? { agent: { prompt } } : {}) };
        const execution = prompt && a.execution.mode === 'agent' ? { ...a.execution, prompt } : a.execution;
        intent.steps = [updateStep(a, patch, { ...a, name: name ?? a.name, trigger: trigger ?? a.trigger, execution })];
      }
      intent.steps = (intent.steps ?? []).filter(step => step.before !== step.after);
      if (intent.action === 'reconcile') {
        intent.phase = 'prepared';
        intent.expectedExternalVersion = intent.reconcile.expectedExternalVersion;
      }
      saveIntent(op, intent);
      if (!intent.steps.length) {
        if (intent.action === 'reconcile') {
          const current = await findAutomation(target);
          if (!current || externalVersionOf(current) !== intent.reconcile.expectedExternalVersion)
            throw new WatchFault('CONFLICT');
        }
        const stored = intent.action === 'sync' || intent.action === 'reconcile' ? intent.desiredFingerprint : undefined;
        return finish(op, terminal ?? 'ready', terminal ? null : a, spec ?? ('spec' in intent ? intent.spec : undefined), undefined, stored,
          intent.action === 'sync' || intent.action === 'reconcile');
      }
    }
    if (!target) throw new WatchFault('UNBOUND');
    if (intent.action === 'reconcile') {
      const current = await findAutomation(target);
      if (!current) throw new WatchFault('NOT_FOUND');
      const expected = intent.expectedExternalVersion ?? intent.reconcile.expectedExternalVersion;
      const applied = (intent.steps ?? []).length > 0 && fingerprint(current) === intent.steps![intent.steps!.length - 1].after;
      const issued = (intent.steps ?? []).some(step => step.issued) || intent.phase === 'issued';
      if (issued) {
        if (!applied && externalVersionOf(current) !== expected) throw new WatchFault('CONFLICT');
      } else if (externalVersionOf(current) !== expected || (applied && (intent.steps ?? []).some(step => !step.issued))) {
        throw new WatchFault('CONFLICT');
      }
      if (!intent.steps?.length) {
        if (externalVersionOf(current) !== expected) throw new WatchFault('CONFLICT');
        const stored = intent.desiredFingerprint;
        return finish(op, terminal ?? 'ready', terminal ? null : current, spec ?? ('spec' in intent ? intent.spec : undefined), undefined, stored, true);
      }
    }
    const a = await executeSteps(target, intent.steps ?? [], candidate => checkRecipient(row, candidate,
      intent.action === 'update' || intent.action === 'sync' || intent.action === 'reconcile'
      || (intent.action === 'enable' && intent.enabled)), intent.action === 'reconcile' ? {
        expectedExternalVersion: intent.expectedExternalVersion ?? intent.reconcile.expectedExternalVersion,
        persist: () => {
          intent.phase = 'issued';
          intent.expectedExternalVersion = intent.expectedExternalVersion ?? intent.reconcile.expectedExternalVersion;
          saveIntent(op, intent);
        },
      } : undefined);
    if (!terminal && !a) throw new WatchFault('ROUTINE_UNCERTAIN');
    const stored = (intent.action === 'sync' || intent.action === 'reconcile') ? intent.desiredFingerprint : undefined;
    return finish(op, terminal ?? 'ready', terminal ? null : a, spec ?? ('spec' in intent ? intent.spec : undefined), undefined, stored,
      intent.action === 'sync' || intent.action === 'reconcile');
  }

  async function run(op: Operation, row: StoredRoutine) {
    const target = pair(row);
    if (!target || row.state !== 'ready') throw new WatchFault('UNBOUND');
    const a = await getAutomation(target);
    if (row.external_fingerprint && row.external_fingerprint !== fingerprint(a)) throw new WatchFault('CONFLICT');
    await checkRecipient(row, a, true);
    const result = { run: await adapter.run(target, op.request_id, row.kind === 'watcher') };
    markDone(op, expose(result));
    return result;
  }

  async function process<T>(op: Operation, insideArchive = false): Promise<T> {
    if (op.state === 'done') return completed<T>(op);
    const row = readRoutine(db, op.routine_id)!;
    if (active.has(row.id) || (!insideArchive && profileBusy(row.assistant_id))) throw new WatchFault('BUSY');
    active.add(row.id);
    const intent = JSON.parse(op.intent_json) as Intent;
    try {
      if ((intent.action === 'sync' || intent.action === 'reconcile') && intent.localApplied) {
        const latest = readRoutine(db, op.routine_id);
        if (!latest) throw new WatchFault('NOT_FOUND');
        const refreshed = await refreshView(latest, false, null, undefined, true, undefined, false);
        tx(() => markDone(operation(op.request_id)!, expose(refreshed)));
        return refreshed as T;
      }
      const result = intent.action === 'create' ? await create(op, row, intent)
        : intent.action === 'attach' ? await attach(op, row, intent)
        : intent.action === 'run' ? await run(op, row) : await change(op, row, intent);
      if (intent.action === 'sync' || intent.action === 'reconcile') {
        const latest = readRoutine(db, op.routine_id);
        if (latest) {
          const refreshed = await refreshView(latest, false, null, undefined, true, undefined, false);
          tx(() => markDone(operation(op.request_id)!, expose(refreshed)));
          return refreshed as T;
        }
      }
      return result as T;
    } catch (error) {
      const f = failure(error, 'ru');
      const latest = operation(op.request_id);
      if (latest?.state === 'done') return completed<T>(latest);
      if (f.code === 'BUSY') throw error;
      const issued = (intent.action === 'create' && !!intent.issued)
        || (intent.action === 'reconcile' && (intent.steps ?? []).some(step => step.issued === true))
        || (intent.action !== 'reconcile' && 'steps' in intent && !!intent.steps?.length);
      const rejected = error instanceof RejectedMutation && intent.action !== 'create';
      if ((issued && !rejected) || (intent.action === 'run' && ['TIMEOUT', 'UNAVAILABLE', 'INTERNAL', 'INCOMPATIBLE'].includes(f.code))) {
        tx(() => {
          db.prepare("UPDATE assistant_routine_ops SET state='uncertain',updated_at=? WHERE request_id=?").run(now(), op.request_id);
          if (intent.action === 'create') db.prepare("UPDATE assistant_routines SET state='uncertain',updated_at=? WHERE id=?")
            .run(now(), row.id);
        });
        throw new WatchFault(['CONFLICT', 'TARGET_CHANGED'].includes(f.code) ? f.code : 'ROUTINE_UNCERTAIN');
      }
      tx(() => {
        if (intent.action === 'create' || intent.action === 'attach')
          db.prepare(`UPDATE assistant_routines SET state='failed',revision=revision+1,updated_at=?
            WHERE id=? AND NOT (state='waiting_root' AND automation_id IS NOT NULL)`).run(now(), row.id);
        markDone(op, f);
      });
      throw error;
    } finally {
      active.delete(row.id);
      notify(row.assistant_id);
      onOperationFinished?.(row.assistant_id);
    }
  }

  function mutate<T = RoutineView>(input: Draft | Cas, intent: Intent, payload: unknown = input, insideArchive = false) {
    return process<T>(tx(() => reserve(input, intent, payload, insideArchive)), insideArchive);
  }

  async function retry(input: RpcInput<'routineRetry'>) {
    let row = owned(input);
    const existing = operation(input.requestId);
    if (existing && existing.action !== 'create' && existing.action !== 'tick') {
      if (existing.routine_id !== row.id) throw new WatchFault('CONFLICT');
      if (existing.action === 'run') {
        await process(existing);
        return refreshView(owned(input));
      }
      const finishedOp = await process<RoutineView>(existing);
      const current = owned(input);
      if (current.state === 'waiting_root' && current.automation_id) {
        await reconcileRootLoss(input.assistantId);
        return view(owned(input));
      }
      return finishedOp;
    }
    if (row.state === 'waiting_root' && row.automation_id) {
      await reconcileRootLoss(input.assistantId);
      row = owned(input);
      if (row.automation_id)
        throw new WatchFault('ROUTINE_UNCERTAIN', 'Сначала завершите очистку прежней автоматизации ритуала.');
    }
    const op = operation(input.requestId);
    if (op) {
      if (op.routine_id !== row.id || op.action === 'tick') throw new WatchFault('CONFLICT');
      if (op.action === 'run') {
        await process(op);
        return refreshView(owned(input));
      }
      return process<RoutineView>(op);
    }
    const spec = specOf(row);
    if (!spec || row.automation_id || !['draft', 'waiting_root', 'failed', 'pending'].includes(row.state))
      throw new WatchFault('CONFLICT');
    return mutate({ ...input, expectedRevision: row.revision }, { action: 'create', spec }, input);
  }

  async function dryStart(input: RpcInput<'routineDryStart'>) {
    for (const [id, job] of dry) if (job.expires <= now()) { job.controller.abort(); dry.delete(id); }
    if (operation(input.requestId)) throw new WatchFault('CONFLICT');
    const replay = [...dry.values()].find(job => job.requestId === input.requestId);
    if (replay) {
      if (replay.hash !== hash(input)) throw new WatchFault('CONFLICT');
      return { jobId: replay.jobId };
    }
    const row = current(input);
    const spec = specOf(row);
    if (spec?.kind !== 'watcher') throw new WatchFault('UNSUPPORTED');
    const running = [...dry.values()].filter(job => job.state.state === 'running');
    if (dry.size >= 32 || running.length >= 2 || running.some(job => job.key.routineId === row.id))
      throw new WatchFault('BUSY');
    const snap = watcherState(row.id);
    const job: DryJob = {
      key: { assistantId: row.assistant_id, routineId: row.id }, revision: row.revision, snapshotRevision: snap.snapshot_revision,
      requestId: input.requestId, jobId: randomUUID(), hash: hash(input), expires: now() + 5 * 60_000,
      controller: new AbortController(), state: { state: 'running' },
    };
    dry.set(job.jobId, job);
    void (async () => {
      try {
        const config = parseConfig(spec.watchConfig);
        const previous = parseSnapshot(snap.snapshot_json);
        const sample = await collect(config, github, { signal: job.controller.signal, now: () => new Date(now()) });
        parseSnapshot(JSON.stringify(sample));
        current({ ...job.key, expectedRevision: job.revision });
        if (watcherState(row.id).snapshot_revision !== job.snapshotRevision) throw new WatchFault('CONFLICT');
        const alerts = compare(previous, sample, getLocale()).map(entry => entry.alert);
        job.state = { state: 'done', report: { version: 1, mode: 'dry-run', ok: true,
          checkedAt: sample.checkedAt, baseline: previous ? 'existing' : 'missing', previousCheckedAt: previous?.checkedAt ?? null,
          targets: { releases: config.releases.length, pulls: config.pulls.length,
            ...(config.version === 2 ? { tags: config.tags.length, branches: config.branches.length, repoPulls: config.repoPulls.length } : {}) },
          alerts, wouldNotify: alerts.length > 0 } };
      } catch (error) {
        const { code, message } = failure(error, getLocale());
        job.state = { state: 'failed', code, message };
      }
    })();
    return { jobId: job.jobId };
  }

  function dryCancel(input: RpcInput<'routineDryGet'>) {
    const job = dry.get(input.jobId);
    if (job && job.key.assistantId === input.assistantId && job.key.routineId === input.routineId) {
      job.controller.abort();
      dry.delete(input.jobId);
    }
  }

  function dryGet(input: RpcInput<'routineDryGet'>) {
    const job = dry.get(input.jobId);
    if (!job || job.expires <= now() || job.key.assistantId !== input.assistantId || job.key.routineId !== input.routineId)
      throw new WatchFault('EXPIRED');
    current({ ...job.key, expectedRevision: job.revision });
    return job.state;
  }

  async function executeWatcherTick(id: string, target: WatchTarget, runId: string, signal?: AbortSignal): Promise<Tick> {
    if (!routineId.safeParse(id).success || !watchTarget.safeParse(target).success || !/^[A-Za-z0-9_-]{1,128}$/.test(runId))
      throw new WatchFault('INVALID_CONFIG');
    const requestId = 'tick/' + runId;
    const inputHash = hash([id, target]);
    function replay() {
      const op = operation(requestId);
      if (!op) return null;
      if (op.routine_id !== id || op.input_hash !== inputHash || op.action !== 'tick')
        throw new WatchFault('CONFLICT');
      return completed<Tick>(op);
    }
    const row = readRoutine(db, id);
    if (!row || row.kind !== 'watcher' || !samePair(pair(row), target)) throw new WatchFault('TARGET_CHANGED');
    const existing = replay();
    if (existing) {
      onWatcherCommit?.();
      return existing;
    }
    const tickStarted = Math.max(now(), tickClock + 1);
    tickClock = tickStarted;
    const writeTick = (kind: Tick['state']) => {
      db.prepare(`UPDATE assistant_routines SET last_tick_kind=?, last_tick_at=?
        WHERE id=? AND revision=? AND (last_tick_at IS NULL OR last_tick_at<=?)`)
        .run(kind, tickStarted, id, row.revision, tickStarted);
    };
    const spec = specOf(row);
    const snapshot = watcherState(id);
    const pending = unfinished(id);
    if (row.state !== 'ready' || spec?.kind !== 'watcher' || (pending && pending.action !== 'run'))
      throw new WatchFault('UNBOUND');
    const previous = parseSnapshot(snapshot.snapshot_json);
    const config = parseConfig(spec.watchConfig);
    const rootId = (await root(row.assistant_id))?.id ?? null;
    const a = await getAutomation(target);
    if (!ownedScript(a, id) || fingerprint(a) !== row.external_fingerprint)
      throw new WatchFault('TARGET_CHANGED');
    const trigger = await adapter.requireActiveScriptRun(target, runId);
    const admission = readGlobalAutonomy(db);
    if (trigger !== 'manual' && admission.paused) {
      writeTick('stale');
      invalidate(['routines', 'today']);
      return { state: 'stale', count: 0 } as const;
    }
    if (!a.enabled && trigger !== 'manual') throw new WatchFault('UNBOUND');
    let sample;
    try {
      sample = await collect(config, github, { signal, now: () => new Date(now()) });
    } catch (error) {
      writeTick('stale');
      invalidate(['routines', 'today']);
      throw error;
    }
    const changes = compare(previous, sample);
    sample.lastAlertAt = changes.length ? sample.checkedAt : previous?.lastAlertAt ?? null;
    const serialized = JSON.stringify(sample);
    parseSnapshot(serialized);
    if (((await root(row.assistant_id))?.id ?? null) !== rootId) throw new WatchFault('TARGET_CHANGED');
    signal?.throwIfAborted();
    const committed = tx(() => {
      const existing = replay();
      if (existing) return { result: existing, inboxChanged: false };
      const global = readGlobalAutonomy(db);
      if (trigger !== 'manual' && (global.paused || global.epoch !== admission.epoch)) {
        writeTick('stale');
        return { result: { state: 'stale', count: 0 } as const, inboxChanged: false };
      }
      const current = readRoutine(db, id);
      const op = unfinished(id);
      if (!current || current.state !== 'ready' || current.revision !== row.revision || !samePair(pair(current), target) ||
        profile(row.assistant_id).root_thread_id !== rootId || (op && op.action !== 'run') ||
        watcherState(id).snapshot_revision !== snapshot.snapshot_revision) {
        writeTick('stale');
        return { result: { state: 'stale', count: 0 } as const, inboxChanged: false };
      }
      let count = 0;
      for (const { event, transitionId, alert } of changes) {
        event.object.repo = event.object.repo.toLowerCase();
        const { item, changed } = writeInboxItem(db, { assistantId: row.assistant_id,
          ...watchInboxEvent(event, transitionId, getLocale()), importance: alert.importance }, now());
        if (!changed) continue;
        count++;
        if (item.importance === 'urgent') {
          db.prepare('INSERT INTO assistant_watch_push_queue(item_id,item_revision,created_at,updated_at) VALUES (?,?,?,?)')
            .run(item.id, item.revision, now(), now());
        }
      }
      if (previous?.repoPulls && sample.repoPulls && previous.checkedAt) {
        const floor = Math.floor(Date.parse(previous.checkedAt) / 1000) * 1000;
        for (const [repo, pulls] of Object.entries(previous.repoPulls)) {
          const current = sample.repoPulls[repo] ?? (sample.repoPulls[repo] = {});
          for (const [number, pull] of Object.entries(pulls)) {
            if (!current[number] && pull.createdAt && Date.parse(pull.createdAt) >= floor) current[number] = pull;
          }
        }
      }
      const retained = JSON.stringify(sample);
      parseSnapshot(retained);
      db.prepare('UPDATE assistant_watcher_state SET snapshot_json=?,snapshot_revision=snapshot_revision+1,updated_at=? WHERE routine_id=?')
        .run(retained, now(), id);
      const result: Tick = { count, state: changes.length ? 'changed' : 'quiet' };
      writeTick(result.state);
      db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,result_json,created_at,updated_at)
        VALUES (?,?,'tick',?,?,'done',?,?,?)`)
        .run(requestId, id, inputHash, JSON.stringify(target), JSON.stringify(expose(result)), now(), now());
      return { result, inboxChanged: count > 0 };
    });
    onWatcherCommit?.();
    if (committed.inboxChanged) invalidate(inboxTags);
    invalidate(['routines', 'today']);
    notify(row.assistant_id);
    return committed.result;
  }

  async function resumeWaiting(assistantId: string) {
    await reconcileRootLoss(assistantId);
    const waiting = db.prepare("SELECT id FROM assistant_routines WHERE assistant_id=? AND state='waiting_root'")
      .all(assistantId) as { id: string }[];
    for (const { id } of waiting) {
      if (readGlobalAutonomy(db).paused) return;
      try { await retry({ assistantId, routineId: id, requestId: randomUUID() }); }
      catch { /* The routine row and operation expose the result to the panel. */ }
    }
  }

  function managed(assistantId: string) {
    return db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=? AND kind<>'legacy'
      AND state NOT IN ('draft','detached','deleted')`).all(assistantId) as StoredRoutine[];
  }

  async function archivePreview(assistantId: string) {
    return Promise.all(managed(assistantId).map(async row => {
      const current = await refreshView(row);
      const state = current.health || current.pendingRequestId ? 'error'
        : !current.automation ? 'unbound' : current.automation.enabled ? 'enabled' : 'paused';
      return { routineId: row.id, name: current.automation?.name ?? current.spec?.name ?? row.id, state } as const;
    }));
  }

  async function pauseForArchive(assistantId: string) {
    const failures: { routineId: string; code: RpcFailure['code'] }[] = [];
    for (const row of managed(assistantId)) {
      const op = unfinished(row.id);
      if (op || row.state === 'uncertain') {
        failures.push({ routineId: row.id, code: row.state === 'uncertain' || op?.state === 'uncertain' ? 'ROUTINE_UNCERTAIN' : 'BUSY' });
        continue;
      }
      try {
        const current = await refreshView(row);
        if (current.health && row.automation_id) throw new WatchFault(current.health);
        if (!current.spec?.enabled && !current.automation?.enabled) continue;
        const input = { assistantId, routineId: row.id, requestId: randomUUID(), expectedRevision: row.revision, enabled: false };
        await mutate(input, { action: 'enable', enabled: false }, input, true);
      } catch (error) {
        failures.push({ routineId: row.id, code: failure(error).code });
      }
    }
    return failures;
  }

  function clearRootLossBinding(row: StoredRoutine, target: WatchTarget) {
    let changed = 0;
    tx(() => {
      changed = db.prepare(`UPDATE assistant_routines SET automation_id=NULL,external_fingerprint=NULL,
        revision=revision+1,updated_at=? WHERE id=? AND state='waiting_root' AND automation_id=?`)
        .run(now(), row.id, target.automationId).changes;
    });
    if (changed) notify(row.assistant_id);
    return changed;
  }

  async function targetsDeletedThread(a: AutomationDetail) {
    if (a.execution.mode !== 'agent' || !a.execution.targetThreadId) return false;
    try {
      const thread = await bb.sdk.threads.get({ threadId: a.execution.targetThreadId, signal: AbortSignal.timeout(5000) });
      return thread.deletedAt != null;
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 404) return true;
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить получателя старой автоматизации.');
    }
  }

  function markRootLossUncertain(row: StoredRoutine, target: WatchTarget) {
    let changed = 0;
    tx(() => {
      changed = db.prepare(`UPDATE assistant_routines SET state='uncertain',revision=revision+1,updated_at=?
        WHERE id=? AND state='waiting_root' AND automation_id=?`).run(now(), row.id, target.automationId).changes;
    });
    if (changed) notify(row.assistant_id);
    return changed;
  }

  async function reconcileRootLoss(assistantId?: string) {
    const rows = (assistantId
      ? db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=? AND kind='ritual'
        AND state='waiting_root' AND automation_id IS NOT NULL ORDER BY created_at,id`).all(assistantId)
      : db.prepare(`SELECT * FROM assistant_routines WHERE kind='ritual'
        AND state='waiting_root' AND automation_id IS NOT NULL ORDER BY created_at,id`).all()) as StoredRoutine[];
    const result = { scanned: rows.length, cleared: 0, uncertain: 0, failed: 0 };
    for (const row of rows) {
      const inFlight = reconcilingRootLoss.get(row.id);
      if (inFlight) {
        const outcome = await inFlight.catch(() => 'failed' as const);
        if (outcome !== 'skipped') result[outcome] += 1;
        continue;
      }
      if (active.has(row.id) || unfinished(row.id)) continue;
      const target = pair(row);
      if (!target) continue;
      active.add(row.id);
      const task = (async (): Promise<'cleared' | 'uncertain' | 'failed' | 'skipped'> => {
        try {
          const a = await findAutomation(target);
          if (!a) return clearRootLossBinding(row, target) ? 'cleared' : 'skipped';
          const fingerprintMatches = !!row.external_fingerprint && row.external_fingerprint === fingerprint(a);
          const owned = fingerprintMatches || await targetsDeletedThread(a);
          if (!owned) return markRootLossUncertain(row, target) ? 'uncertain' : 'skipped';
          await executeSteps(target, cleanupSteps(a));
          return clearRootLossBinding(row, target) ? 'cleared' : 'skipped';
        } catch (error) {
          bb.log.warn(`Не удалось очистить прежнюю автоматизацию ритуала ${row.id}: ${String(error)}`);
          return 'failed';
        } finally {
          active.delete(row.id);
          reconcilingRootLoss.delete(row.id);
        }
      })();
      reconcilingRootLoss.set(row.id, task);
      const outcome = await task;
      if (outcome !== 'skipped') result[outcome] += 1;
    }
    return result;
  }

  async function deleteOwnedForProfile(assistantId: string) {
    await reconcileRootLoss(assistantId);
    const rows = db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=?
      AND automation_id IS NOT NULL AND state NOT IN ('detached','deleted') ORDER BY created_at,id`)
      .all(assistantId) as StoredRoutine[];
    const validated: { target: WatchTarget; automation: AutomationDetail }[] = [];
    for (const row of rows) {
      if (row.kind === 'legacy')
        throw new WatchFault('CONFLICT', 'Сначала отвяжите внешнюю рутину помощника.');
      const target = pair(row);
      if (!target) continue;
      const a = await findAutomation(target);
      if (!a) continue;
      const externallyModified = () => new WatchFault('CONFLICT',
        'Внешняя автоматизация была изменена вручную. Сначала отвяжите или проверьте рутину.');
      if (row.external_fingerprint && row.external_fingerprint !== fingerprint(a)) throw externallyModified();
      try {
        await checkRecipient(row, a, false);
      } catch (error) {
        if (error instanceof WatchFault && ['TARGET_CHANGED', 'NO_THREAD'].includes(error.code)) throw externallyModified();
        throw error;
      }
      validated.push({ target, automation: a });
    }
    for (const { target, automation } of validated)
      await executeSteps(target, [{ before: fingerprint(automation), after: null, mutation: { type: 'delete' } }]);
  }

  // Disable first so a failed delete still leaves the stale Automation
  // inert while its automation_id stays tracked for the next reconcile.
  function cleanupSteps(a: AutomationDetail): Step[] {
    const steps: Step[] = [];
    if (a.enabled) {
      const disabled = { ...a, enabled: false };
      steps.push({ before: fingerprint(a), after: fingerprint(disabled), mutation: { type: 'enable', enabled: false } });
      a = disabled;
    }
    steps.push({ before: fingerprint(a), after: null, mutation: { type: 'delete' } });
    return steps;
  }

  function removeForProfileDeletion(assistantId: string) {
    if (db.prepare(`SELECT 1 FROM assistant_routines r
      WHERE r.assistant_id=? AND (r.automation_id IS NOT NULL OR r.state IN ('pending','uncertain') OR EXISTS (
        SELECT 1 FROM assistant_routine_ops o WHERE o.routine_id=r.id AND o.state IN ('pending','uncertain')
      )) LIMIT 1`).get(assistantId)
    ) throw new WatchFault('CONFLICT', 'Сначала разберите привязки рутин помощника.');
    db.prepare('DELETE FROM assistant_routines WHERE assistant_id=?').run(assistantId);
  }

  function cloneDrafts(from: string, to: string) {
    const rows = db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=? AND desired_config_json IS NOT NULL
      AND state NOT IN ('detached','deleted')`).all(from) as StoredRoutine[];
    for (const row of rows) insertRoutine(db, {
      id: newRoutineId(), assistantId: to, projectId: row.project_id, kind: row.kind,
      spec: specOf(row)!, state: 'draft',
    }, now());
  }

  function reserveCreateInTransaction(input: RpcInput<'routineCreate'>, payload: unknown = input,
    seed?: { seedId: string; seedRevision: number }) {
    const { spec, assistantId } = input;
    const op = reserve(input, { action: 'create', spec, ...(seed ?? {}) }, payload, false);
    if (spec.kind === 'ritual' && !profile(assistantId).root_thread_id && op.state === 'pending')
      finishInTransaction(op, 'waiting_root', null, spec);
    return readRoutine(db, op.routine_id)!;
  }

  async function materializeReserved(key: Key) {
    const row = readRoutine(db, key.routineId);
    if (!row || row.assistant_id !== key.assistantId) return null;
    const op = row.state === 'pending' ? unfinished(row.id) : undefined;
    if (op?.action === 'create') return process<RoutineView>(op);
    return view(row);
  }

  function currentSeed({ assistantId, seedId, expectedRevision }: RpcInput<'routineSeedDelete'>) {
    profile(assistantId);
    const seed = readRoutineSeed(db, assistantId, seedId);
    if (!seed) throw new WatchFault('NOT_FOUND');
    if (seed.revision !== expectedRevision)
      throw new WatchFault('CONFLICT', 'Заготовка изменилась. Откройте её актуальную версию.', seed.revision);
    return seed;
  }

  function removeSeed(assistantId: string, seedId: string) {
    db.prepare('DELETE FROM assistant_routine_seeds WHERE assistant_id=? AND id=?').run(assistantId, seedId);
  }

  async function activateSeed(input: RpcInput<'routineSeedActivate'>) {
    const { assistantId, requestId, seedId, spec } = input;
    const payload = ['routineSeedActivate', input];
    const receiptHash = hash(payload);
    const replay = () => readTemplateReceipt<Key>(db, requestId, receiptHash);
    const reservedOp = () => db.prepare(`SELECT request_id AS requestId, routine_id AS routineId FROM assistant_routine_seed_reservations
      WHERE assistant_id=? AND seed_id=? AND revision=?`).get(assistantId, seedId, input.expectedRevision) as
      { requestId: string; routineId: string } | undefined;
    const recoverReserved = () => {
      const reserved = reservedOp();
      if (!reserved) return null;
      if (reserved.requestId !== requestId) throw new WatchFault('CONFLICT');
      const op = operation(requestId);
      const row = op ? readRoutine(db, op.routine_id) : undefined;
      if (!op || op.action !== 'create' || op.routine_id !== reserved.routineId || !row || row.assistant_id !== assistantId
        || op.input_hash !== hash(['create', payload])) throw new WatchFault('CONFLICT');
      const intent = JSON.parse(op.intent_json) as Intent;
      if (intent.action !== 'create' || intent.seedId !== seedId || intent.seedRevision !== input.expectedRevision)
        throw new WatchFault('CONFLICT');
      if (!replay()) tx(() => writeTemplateReceipt(db, requestId, receiptHash, { assistantId, routineId: reserved.routineId }, now()));
      return op;
    };
    if (!replay()) {
      const recovered = recoverReserved();
      if (recovered) {
        const result = await process<RoutineView>(recovered);
        return result;
      }
      const seed = readRoutineSeed(db, assistantId, seedId);
      if (!seed) throw new WatchFault('NOT_FOUND');
      if (seed.revision !== input.expectedRevision)
        throw new WatchFault('CONFLICT', 'Заготовка изменилась. Откройте её актуальную версию.', seed.revision);
      if (seed.seed.kind !== spec.kind) throw new WatchFault('INVALID_CONFIG');
      await accessibleProject(spec.projectId);
    }
    const { key, repeated } = tx(() => {
      const previous = replay();
      if (previous) return { key: previous, repeated: true };
      if (operation(requestId)) throw new WatchFault('CONFLICT');
      const reserved = db.prepare(`SELECT request_id AS requestId FROM assistant_routine_seed_reservations
        WHERE assistant_id=? AND seed_id=? AND revision=?`).get(assistantId, seedId, input.expectedRevision) as { requestId: string } | undefined;
      if (reserved && reserved.requestId !== requestId) throw new WatchFault('CONFLICT');
      if (currentSeed(input).seed.kind !== spec.kind) throw new WatchFault('INVALID_CONFIG');
      const routine = reserveCreateInTransaction({ assistantId, requestId, spec }, payload,
        { seedId, seedRevision: input.expectedRevision });
      const key = { assistantId, routineId: routine.id };
      try {
        db.prepare(`INSERT INTO assistant_routine_seed_reservations(assistant_id,seed_id,revision,request_id,routine_id,created_at)
          VALUES (?,?,?,?,?,?)`).run(assistantId, seedId, input.expectedRevision, requestId, routine.id, now());
      } catch {
        throw new WatchFault('CONFLICT');
      }
      writeTemplateReceipt(db, requestId, receiptHash, key, now());
      return { key, repeated: false };
    });
    notify(assistantId);
    const consumeSeed = () => {
      const removed = db.prepare('DELETE FROM assistant_routine_seeds WHERE assistant_id=? AND id=? AND revision=?')
        .run(assistantId, seedId, input.expectedRevision);
      if (removed.changes > 0) {
        notify(assistantId);
        invalidate(['attention']);
      }
    };
    if (repeated) {
      const op = operation(requestId);
      if (!op || op.routine_id !== key.routineId || op.action !== 'create' ||
        op.input_hash !== hash(['create', payload])) throw new WatchFault('CONFLICT');
      owned(key);
      const result = await process<RoutineView>(op);
      consumeSeed();
      return result;
    }
    const materialized = await materializeReserved(key);
    if (!materialized) throw new WatchFault('NOT_FOUND');
    consumeSeed();
    invalidate(['attention']);
    return materialized;
  }

  return {
    listSeeds({ assistantId }: RpcInput<'routineSeedList'>) {
      profile(assistantId);
      return listRoutineSeeds(db, assistantId);
    },
    editSeed(input: RpcInput<'routineSeedEdit'>) {
      const { assistantId, seedId, seed } = input;
      const updated = tx(() => {
        const previous = currentSeed(input);
        db.prepare(`UPDATE assistant_routine_seeds SET definition_json=?,revision=revision+1,updated_at=?
          WHERE assistant_id=? AND id=?`).run(JSON.stringify(seed), now(), assistantId, seedId);
        return { ...previous, revision: previous.revision + 1, seed };
      });
      notify(assistantId);
      return updated;
    },
    deleteSeed(input: RpcInput<'routineSeedDelete'>) {
      tx(() => {
        const { assistantId, seedId } = currentSeed(input);
        removeSeed(assistantId, seedId);
      });
      notify(input.assistantId);
      invalidate(['attention']);
      return { deleted: true as const };
    },
    activateSeed,
    async list({ assistantId, detail }: RpcInput<'routineList'>) {
      return withHealthPass(async pass => {
        profile(assistantId, pass);
        const rows = db.prepare("SELECT * FROM assistant_routines WHERE assistant_id=? AND state NOT IN ('detached','deleted') ORDER BY created_at,id")
          .all(assistantId) as StoredRoutine[];
        const pendingOps = pass.pendingOps;
        const failedResults = pass.failedResults;
        const views = [];
        const gone = (routineId: string) => {
          const live = readRoutine(db, routineId);
          return !live || finished(live) || live.assistant_id !== assistantId;
        };
        for (const row of rows) {
          try {
            views.push(await refreshView(row, detail === true, pendingOps.get(row.id) ?? null,
              row.state === 'failed' ? failedResults.get(row.id) ?? null : undefined, false, pass));
          } catch (error) {
            if (!(error instanceof WatchFault) || error.code !== 'NOT_FOUND' || !gone(row.id)) throw error;
          }
        }
        const measured = new Map((db.prepare('SELECT id AS routineId, assistant_id AS assistantId, revision, state FROM assistant_routines WHERE assistant_id=?')
          .all(assistantId) as { routineId: string; assistantId: string; revision: number; state: StoredRoutine['state'] }[])
          .map(item => [item.routineId, item]));
        for (const item of views) {
          const current = measured.get(item.routineId);
          if (!current || finished({ state: current.state } as StoredRoutine) || current.assistantId !== assistantId) continue;
          if (current.revision !== item.revision || current.state !== item.state) {
            const latest = readRoutine(db, item.routineId);
            if (!latest || finished(latest) || latest.assistant_id !== assistantId) continue;
            try {
              await refreshView(latest, detail === true, pendingOps.get(latest.id) ?? null,
                latest.state === 'failed' ? failedResults.get(latest.id) ?? null : undefined, true, pass);
            } catch (error) {
              if (!(error instanceof WatchFault) || error.code !== 'NOT_FOUND' || !gone(latest.id)) throw error;
            }
          }
        }
        const live = new Map((db.prepare('SELECT id AS routineId, assistant_id AS assistantId, revision, state FROM assistant_routines WHERE assistant_id=?')
          .all(assistantId) as { routineId: string; assistantId: string; revision: number; state: StoredRoutine['state'] }[])
          .map(item => [item.routineId, item]));
        const kept = [];
        for (const item of views) {
          const current = live.get(item.routineId);
          if (!current || finished({ state: current.state } as StoredRoutine) || current.assistantId !== assistantId) continue;
          if (current.revision !== item.revision || current.state !== item.state) {
            const latest = readRoutine(db, item.routineId);
            if (!latest || finished(latest) || latest.assistant_id !== assistantId) continue;
            kept.push(view(latest, null, null, true, false, detail === true ? uncheckedCheck(healthOf(latest)) : undefined,
              pendingOps.get(latest.id) ?? null, latest.state === 'failed' ? failedResults.get(latest.id) ?? null : undefined, pass));
          } else kept.push(item);
        }
        return kept;
      });
    },
    get: (input: Key) => refreshView(owned(input), input.detail === true),
    create: (input: RpcInput<'routineCreate'>) => mutate(input, { action: 'create', spec: input.spec }),
    reserveCreateInTransaction,
    async catalog(assistantId: string, target: { projectId: string; repo: string; number?: number } | undefined) {
      const rows = db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=? AND state NOT IN ('detached','deleted')
        ORDER BY created_at,id`).all(assistantId) as StoredRoutine[];
      const repo = target?.repo.toLowerCase();
      return Promise.all(rows.map(async row => {
        const spec = specOf(row), binding = row.kind === 'legacy' ? pair(row) : null;
        const [legacy, config] = await Promise.all([
          binding ? refreshView(row) : null,
          spec?.kind === 'watcher' ? spec.watchConfig : undefined,
        ]);
        const v2 = config?.version === 2 ? config : null;
        const repoTarget = (values: string[]) => values.some(value => value.toLowerCase() === repo);
        const matches = !!(config && target && target.projectId === row.project_id && (target.number === undefined
          ? repoTarget(config.releases) || (v2 && (repoTarget(v2.tags) || repoTarget(v2.repoPulls)
            || v2.branches.some(branch => branch.repo.toLowerCase() === repo)))
          : config.pulls.some(pull => pull.repo.toLowerCase() === repo && pull.number === target.number)
            || (v2 && repoTarget(v2.repoPulls))));
        const trigger = spec?.trigger ?? routineTrigger.safeParse(legacy?.automation?.trigger).data;
        return { routineId: row.id, matches, summary: { kind: row.kind, projectId: row.project_id || null,
          trigger: trigger ?? null, targetCount: config ? watchTargetCount(config) : row.kind === 'ritual' ? 0 : null } };
      }));
    },
    materializeReserved,
    attach: (input: RpcInput<'routineAttach'>) => mutate(input, { action: 'attach', target: input.target }),
    update: (input: RpcInput<'routineUpdate'>) => mutate(input, { action: 'update', patch: input.patch }),
    syncExecution: (input: RpcInput<'routineSyncExecution'>) => mutate(input, { action: 'sync' }),
    reconcile: (input: RpcInput<'routineReconcile'>) => mutate(input, { action: 'reconcile', reconcile: input }),
    setEnabled: (input: RpcInput<'routineSetEnabled'>) => mutate(input, { action: 'enable', enabled: input.enabled }),
    runNow: (input: RpcInput<'routineRunNow'>) => mutate<{ run: Awaited<ReturnType<Adapter['run']>> }>(input, { action: 'run' }),
    async history(input: RpcInput<'routineHistory'>) {
      const row = owned(input);
      const target = pair(row);
      if (!target || finished(row)) throw new WatchFault('UNBOUND');
      const a = await getAutomation(target);
      if (row.external_fingerprint && row.external_fingerprint !== fingerprint(a)) throw new WatchFault('CONFLICT');
      return adapter.runs(target, row.kind === 'watcher', input.cursor);
    },
    dryStart, dryGet, dryCancel,
    detach: (input: RpcInput<'routineDetach'>) => mutate(input, { action: 'detach' }),
    delete: (input: RpcInput<'routineDelete'>) => mutate(input, { action: 'delete' }),
    retry, resumeWaiting, executeWatcherTick, archivePreview, pauseForArchive, cloneDrafts, removeForProfileDeletion,
    reconcileRootLoss, deleteOwnedForProfile,
    executionDrift: async (row: HealthRow, a: AutomationDetail, pass?: unknown) => {
      const stored = { id: row.routineId, assistant_id: row.assistantId, kind: row.kind as StoredRoutine['kind'],
        project_id: row.projectId ?? '', automation_id: row.automationId, state: row.state as StoredRoutine['state'],
        revision: row.revision, desired_config_json: row.desiredJson, external_fingerprint: row.fingerprint };
      return ritualExecutionDrift(stored, a, pass as HealthPass | undefined);
    },
    recipientOk: async (row: HealthRow, a: AutomationDetail, pass?: unknown) => {
      const stored = { id: row.routineId, assistant_id: row.assistantId, kind: row.kind as StoredRoutine['kind'],
        project_id: row.projectId ?? '', automation_id: row.automationId, state: row.state as StoredRoutine['state'],
        revision: row.revision, desired_config_json: row.desiredJson, external_fingerprint: row.fingerprint };
      return recipientVerified(stored, a, pass as HealthPass | undefined);
    },
    withHealthPass,
    hasPending: (id: string) => !!unfinished(id),
    hasPendingForAssistant: (assistantId: string) => !!db.prepare(`SELECT 1 FROM assistant_routine_ops o
      JOIN assistant_routines r ON r.id=o.routine_id WHERE r.assistant_id=? AND o.state IN ('pending','uncertain') LIMIT 1`).get(assistantId),
    dispose() {
      for (const job of dry.values()) job.controller.abort();
      dry.clear();
    },
  };
}
