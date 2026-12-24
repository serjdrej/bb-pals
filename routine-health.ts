import { hashDto, type Database } from './assistant-storage.ts';
import type { AutomationDetail, AutomationExecution, automationsAdapter } from './automations-adapter.ts';
import { WatchFault } from './automations-adapter.ts';
import { routineSpec, type RoutineSpec, type RunView } from './rpc.ts';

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
export function fingerprint({ name, enabled, trigger, execution }: ExternalConfig) {
  return hashDto({ name, enabled, trigger, execution: executionConfig(execution) });
}

export type ConfigAligned = 'healthy' | 'conflict' | 'unchecked' | 'unavailable';
export type CheckDepth = 'none' | 'summary' | 'full';
export type LastTick = 'quiet' | 'changed' | 'stale' | null;
export type LastOutcome = NonNullable<RunView['status']> | 'cancelled' | null;

export type RoutineCheck = {
  routineId: string;
  hasSchedule: boolean | null;
  localEnabled: boolean | null;
  externalEnabled: boolean | null;
  configAligned: ConfigAligned;
  checkedAt: number | null;
  checkDepth: CheckDepth;
  lastOutcome: LastOutcome;
  lastTick: LastTick;
  externalVersion: string | null;
  changedFields: string[];
  executionDrift: boolean | null;
  externalPrompt?: string;
};

export type HealthRow = {
  routineId: string;
  assistantId: string;
  assistantName: string;
  name: string;
  projectId: string | null;
  automationId: string | null;
  kind: string;
  state: string;
  revision: number;
  enabled: number | null;
  uncertain: number;
  fingerprint: string | null;
  desiredJson: string | null;
  lastTick: LastTick;
  lastTickAt: number | null;
};

export type CacheEntry = {
  bindingKey: string;
  check: RoutineCheck;
  name: string;
  nextRunAt: number | null;
  hasSchedule: boolean;
  problem: 'paused' | 'failed' | null;
  enabled: boolean;
  lastRunStatus: RunView['status'] | null;
};

export type PauseSnap = { routineId: string; pauseResult: string; resumedAt: number | null; pausedFingerprint: string | null };

type Adapter = Pick<ReturnType<typeof automationsAdapter>, 'list' | 'get'>;

export function bindingKey(row: Pick<HealthRow, 'assistantId' | 'projectId' | 'automationId' | 'revision'>) {
  return `${row.assistantId}:${row.projectId}:${row.automationId}:${row.revision}`;
}

export function cacheKey(assistantId: string, routineId: string) {
  return `${assistantId}:${routineId}`;
}

export function externalVersion(a: { createdAt: number; updatedAt: number } & Parameters<typeof fingerprint>[0]) {
  return hashDto([fingerprint(a), a.createdAt, a.updatedAt]);
}

function specOf(row: HealthRow): RoutineSpec | null {
  if (!row.desiredJson) return null;
  try { return routineSpec.parse(JSON.parse(row.desiredJson)); } catch { return null; }
}

function hasFullExecution(a: AutomationDetail) {
  if (a.execution.mode === 'agent') return typeof a.execution.prompt === 'string';
  return typeof a.execution.script === 'string' && a.execution.script.length > 0;
}

function fieldDiff(spec: RoutineSpec | null, a: AutomationDetail): string[] {
  if (!spec) return [];
  const changed: string[] = [];
  if (spec.name !== a.name) changed.push('name');
  if (JSON.stringify(spec.trigger) !== JSON.stringify(a.trigger)) changed.push('trigger');
  if (spec.enabled !== a.enabled) changed.push('enabled');
  if (spec.kind === 'ritual' && a.execution.mode === 'agent' && spec.prompt !== a.execution.prompt) changed.push('prompt');
  return changed;
}

export function loadHealthRows(db: Database, fallbacks: { watch: string; routine: string }): HealthRow[] {
  return db.prepare(`SELECT r.id AS routineId,r.assistant_id AS assistantId,p.name AS assistantName,
    coalesce(json_extract(r.desired_config_json,'$.name'),
      CASE WHEN r.kind='legacy' THEN ? ELSE ? END) AS name,
    r.project_id AS projectId,r.automation_id AS automationId,r.kind,r.state,r.revision,
    json_extract(r.desired_config_json,'$.enabled') AS enabled,
    r.external_fingerprint AS fingerprint,r.desired_config_json AS desiredJson,
    r.last_tick_kind AS lastTick,r.last_tick_at AS lastTickAt,
    EXISTS(SELECT 1 FROM assistant_routine_ops o WHERE o.routine_id=r.id AND o.state='uncertain') AS uncertain
    FROM assistant_routines r JOIN assistant_profiles p ON p.id=r.assistant_id
    WHERE r.state NOT IN ('detached','deleted')
    ORDER BY assistantName,name,routineId`).all(fallbacks.watch, fallbacks.routine) as HealthRow[];
}

export function uncheckedCheck(row: HealthRow): RoutineCheck {
  return {
    routineId: row.routineId, hasSchedule: null, localEnabled: row.enabled === 1, externalEnabled: null,
    configAligned: 'unchecked', checkedAt: null, checkDepth: 'none', lastOutcome: null,
    lastTick: row.lastTick, externalVersion: null, changedFields: [], executionDrift: null,
  };
}

export async function refreshHealthCache(rows: HealthRow[], adapter: Adapter, pauseSnaps: PauseSnap[], now: number,
  executionDrift: (row: HealthRow, a: AutomationDetail) => Promise<boolean | null>) {
  const entries = new Map<string, CacheEntry>();
  const snaps = new Map(pauseSnaps.filter(row => row.resumedAt === null).map(row => [row.routineId, row]));
  const projects = [...new Set(rows.flatMap(row => row.projectId && row.automationId ? [row.projectId] : []))];
  const listed = new Map<string, AutomationDetail[] | 'unavailable'>();
  for (let start = 0; start < projects.length; start += 3) {
    await Promise.all(projects.slice(start, start + 3).map(async projectId => {
      try {
        listed.set(projectId, await adapter.list({ projectId }) as AutomationDetail[]);
      } catch {
        listed.set(projectId, 'unavailable');
      }
    }));
  }
  const pendingGet: HealthRow[] = [];
  for (const row of rows) {
    if (!row.projectId || !row.automationId) {
      entries.set(cacheKey(row.assistantId, row.routineId), {
        bindingKey: bindingKey(row), check: uncheckedCheck(row), name: row.name, nextRunAt: null,
        hasSchedule: false, problem: null, enabled: row.enabled === 1, lastRunStatus: null,
      });
      continue;
    }
    const list = listed.get(row.projectId);
    if (list === 'unavailable' || list === undefined) {
      entries.set(cacheKey(row.assistantId, row.routineId), unavailableEntry(row, now));
      continue;
    }
    const actual = list.find(item => item.id === row.automationId && item.projectId === row.projectId);
    if (!actual || 'problem' in actual) {
      entries.set(cacheKey(row.assistantId, row.routineId), unavailableEntry(row, now, actual ? 'unavailable' : 'unavailable'));
      continue;
    }
    if (!hasFullExecution(actual)) pendingGet.push(row);
    else entries.set(cacheKey(row.assistantId, row.routineId), await measuredEntry(row, actual, snaps.get(row.routineId), now, executionDrift, 'full'));
  }
  for (let start = 0; start < pendingGet.length; start += 3) {
    await Promise.all(pendingGet.slice(start, start + 3).map(async row => {
      try {
        const actual = await adapter.get({ projectId: row.projectId!, automationId: row.automationId! });
        if ('problem' in actual) {
          entries.set(cacheKey(row.assistantId, row.routineId), unavailableEntry(row, now));
          return;
        }
        entries.set(cacheKey(row.assistantId, row.routineId),
          await measuredEntry(row, actual, snaps.get(row.routineId), now, executionDrift, hasFullExecution(actual) ? 'full' : 'summary'));
      } catch (error) {
        const code = error instanceof WatchFault ? error.code : 'UNAVAILABLE';
        entries.set(cacheKey(row.assistantId, row.routineId),
          unavailableEntry(row, now, code === 'TIMEOUT' || code === 'UNAVAILABLE' ? 'unavailable' : 'unavailable'));
      }
    }));
  }
  return entries;
}

function unavailableEntry(row: HealthRow, now: number, aligned: ConfigAligned = 'unavailable'): CacheEntry {
  return {
    bindingKey: bindingKey(row),
    check: {
      routineId: row.routineId, hasSchedule: null, localEnabled: row.enabled === 1, externalEnabled: null,
      configAligned: aligned, checkedAt: now, checkDepth: aligned === 'unavailable' ? 'summary' : 'none',
      lastOutcome: null, lastTick: row.lastTick, externalVersion: null, changedFields: [], executionDrift: null,
    },
    name: row.name, nextRunAt: null, hasSchedule: false, problem: null, enabled: row.enabled === 1, lastRunStatus: null,
  };
}

async function measuredEntry(row: HealthRow, a: AutomationDetail, snap: PauseSnap | undefined, now: number,
  executionDrift: (row: HealthRow, a: AutomationDetail) => Promise<boolean | null>, depth: CheckDepth): Promise<CacheEntry> {
  const spec = specOf(row);
  const plannedPause = !!snap && snap.resumedAt === null && (snap.pauseResult === 'paused' || snap.pauseResult === 'already_paused')
    && !a.enabled && (snap.pausedFingerprint === null || snap.pausedFingerprint === externalVersion(a));
  const changedFields = fieldDiff(spec, a);
  if (plannedPause) {
    const enabledIndex = changedFields.indexOf('enabled');
    if (enabledIndex >= 0) changedFields.splice(enabledIndex, 1);
  }
  const fingerprintMismatch = !!row.fingerprint && row.fingerprint !== fingerprint(a);
  const conflict = !plannedPause && (fingerprintMismatch || changedFields.length > 0
    || (row.enabled === 1 && !a.enabled));
  if (row.enabled === 1 && !a.enabled && !plannedPause && !changedFields.includes('enabled')) changedFields.push('enabled');
  const drift = spec?.kind === 'ritual' ? await executionDrift(row, a) : false;
  const check: RoutineCheck = {
    routineId: row.routineId,
    hasSchedule: a.enabled && (a.trigger.triggerType === 'schedule' || a.trigger.runAt > now),
    localEnabled: row.enabled === 1,
    externalEnabled: a.enabled,
    configAligned: conflict ? 'conflict' : 'healthy',
    checkedAt: now,
    checkDepth: depth,
    lastOutcome: a.lastRunStatus,
    lastTick: row.lastTick,
    externalVersion: externalVersion(a),
    changedFields,
    executionDrift: drift,
    ...(spec?.kind === 'ritual' && a.execution.mode === 'agent' ? { externalPrompt: a.execution.prompt } : {}),
  };
  return {
    bindingKey: bindingKey(row), check, name: a.name,
    nextRunAt: a.enabled ? a.nextRunAt : null,
    hasSchedule: !!check.hasSchedule,
    problem: a.lastRunStatus === 'failed' ? 'failed' : a.enabled || plannedPause ? (plannedPause ? 'paused' : null) : 'paused',
    enabled: a.enabled, lastRunStatus: a.lastRunStatus,
  };
}

export function lookupCheck(row: HealthRow, cache: Map<string, CacheEntry> | undefined, at: number | null): RoutineCheck {
  const entry = cache?.get(cacheKey(row.assistantId, row.routineId));
  if (!entry || entry.bindingKey !== bindingKey(row)) return uncheckedCheck(row);
  return { ...entry.check, lastTick: row.lastTick, checkedAt: entry.check.checkedAt ?? at };
}

export function isHealthy(row: HealthRow, check: RoutineCheck) {
  return row.state === 'ready' && check.checkDepth === 'full' && check.configAligned === 'healthy'
    && check.localEnabled === true && check.externalEnabled === true && check.lastOutcome !== 'failed';
}
