import { defaultServerLocale, guardText, serverTranslator } from './server-i18n.ts';
import { pendingApprovalSignals, type approvalService } from './approval-service.ts';
import type { Database, Invalidate } from './assistant-storage.ts';
import type { AutomationDetail, automationsAdapter } from './automations-adapter.ts';
import { effectiveLevel, localDayStartMs } from './autonomy-policy.ts';
import { readGlobalAutonomy, usedAutonomyToday } from './autonomy-service.ts';
import { activeAutonomySlots } from './dispatch-hook.ts';
import type { pauseService } from './pause-service.ts';
import type { quotaService } from './quota-service.ts';
import type { RpcInput, RunView, TodaySnapshot } from './rpc.ts';
import { cachedWorkPr } from './work-results.ts';
import {
  bindingKey, cacheKey, isHealthy, loadHealthRows, lookupCheck, refreshHealthCache,
  type CacheEntry, type HealthRow, type PauseSnap, type RoutineCheck,
} from './routine-health.ts';

export type RoutineExternal = {
  name: string; nextRunAt: number | null; hasSchedule: boolean;
  problem: 'paused' | 'failed' | null; enabled: boolean; lastRunStatus: RunView['status'] | null;
} | 'unavailable' | 'missing';

type Owned = { assistantId: string; assistantName: string };
type RoutineHealth = TodaySnapshot['routinesHealth'];
type ActiveWork = TodaySnapshot['activeWork'][number];
type Result = TodaySnapshot['recentResults'][number];
const oneDayMs = 86_400_000;

export function todayService(db: Database, {
  approvals, pause, quotas, adapter, invalidate, isSubmitting, isArchived, now = Date.now,
  executionDrift = async () => false,
  recipientOk = async () => false,
  withHealthPass = async action => action(undefined),
}: {
  approvals: Pick<ReturnType<typeof approvalService>, 'approvalGet'>;
  pause: Pick<ReturnType<typeof pauseService>, 'localSnapshot'>;
  quotas: Pick<ReturnType<typeof quotaService>, 'cached'>;
  adapter: Pick<ReturnType<typeof automationsAdapter>, 'list' | 'get'>;
  invalidate: Invalidate;
  isSubmitting: (requestId: string) => boolean;
  isArchived: (threadId: string) => boolean;
  now?: () => number;
  executionDrift?: (row: HealthRow, a: AutomationDetail, pass?: unknown) => Promise<boolean | null>;
  recipientOk?: (row: HealthRow, a: AutomationDetail, pass?: unknown) => Promise<boolean>;
  withHealthPass?: <T>(action: (pass?: unknown) => Promise<T>) => Promise<T>;
}, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const profiles = db.prepare(`SELECT id AS assistantId,name AS assistantName,autonomy_level AS level,
    autonomy_daily_budget AS dailyBudget,push_timezone AS timezone,autonomy_tripped_at AS trippedAt,
    autonomy_tripped_reason AS reason,root_thread_id AS rootThreadId,archived_at AS archivedAt FROM assistant_profiles ORDER BY name,id`);
  type Profile = Owned & { level: 'L0' | 'L1' | 'L2' | 'L3'; dailyBudget: number; timezone: string | null;
    trippedAt: number | null; reason: string | null; rootThreadId: string | null; archivedAt: number | null };

  const urgentItems = db.prepare(`SELECT i.id AS itemId,i.assistant_id AS assistantId,p.name AS assistantName,i.title,i.evidence
    FROM assistant_inbox_items i JOIN assistant_profiles p ON p.id=i.assistant_id WHERE i.importance='urgent'
    AND (i.status='open' OR (i.status='snoozed' AND i.snoozed_until<=?)) ORDER BY i.updated_at DESC,i.id`);
  const active = db.prepare(`SELECT l.request_id AS requestId,l.assistant_id AS assistantId,p.name AS assistantName,
    coalesce(l.thread_id,CASE WHEN d.outcome='allowed' THEN d.thread_id END) AS threadId,l.inbox_item_id AS itemId,
    coalesce(source.title,json_extract(d.metadata_json,'$.title'),?) AS title,
    l.autonomy_level AS level,l.state,l.observe_state AS observeState
    FROM assistant_work_launches l JOIN assistant_profiles p ON p.id=l.assistant_id
    LEFT JOIN assistant_decisions d ON d.id=l.decision_id
    LEFT JOIN assistant_inbox_items source ON source.id=l.inbox_item_id
    WHERE l.state='submitting' OR (l.state='linked' AND l.settled_at IS NULL
      AND l.observe_state IN ('linked','working','waiting','reported'))
    ORDER BY coalesce(l.signal_at,l.updated_at) DESC,l.request_id`);
  const recent = db.prepare(`SELECT i.id AS itemId,i.assistant_id AS assistantId,p.name AS assistantName,i.work_thread_id AS threadId,
    i.title,i.last_seen_at AS at,i.work_outcome AS workOutcome,
    coalesce(l.guard_state,CASE WHEN l.autonomy_level IS NOT NULL THEN 'unknown' END) AS guardState,l.pr_json AS prJson
    FROM assistant_inbox_items i JOIN assistant_profiles p ON p.id=i.assistant_id
    LEFT JOIN assistant_work_launches l ON l.thread_id=i.work_thread_id AND l.assistant_id=i.assistant_id
    WHERE i.kind='work_result' AND i.work_outcome<>'needs_input' AND i.last_seen_at BETWEEN ? AND ?
    ORDER BY at DESC,itemId`);
  const fallbacks = () => ({ watch: text('Наблюдение'), routine: text('Рутина') });
  const readRoutines = () => loadHealthRows(db, fallbacks());
  const visibleOwners = () => new Set((profiles.all() as Profile[])
    .filter(row => row.archivedAt === null || row.archivedAt === 0)
    .map(row => row.assistantId));
  const readVisibleRoutines = () => {
    const visible = visibleOwners();
    return readRoutines().filter(row => visible.has(row.assistantId));
  };
  let cached: { at: number; entries: Map<string, CacheEntry> } | undefined;
  let refreshing: Promise<void> | undefined;

  function problemOf(row: HealthRow, check: RoutineCheck, snapshot: { pauseResult: string } | undefined) {
    if (row.state === 'uncertain' || row.uncertain) return 'uncertain' as const;
    if (row.state === 'waiting_root') return 'waiting_root' as const;
    if (row.state === 'failed' || snapshot?.pauseResult === 'failed') return 'failed' as const;
    const cachedEntry = cached?.entries.get(cacheKey(row.assistantId, row.routineId));
    const matched = cachedEntry && cachedEntry.bindingKey === bindingKey(row) ? cachedEntry : undefined;
    if (matched?.missing) return 'unavailable' as const;
    if (check.configAligned === 'unavailable' || snapshot?.pauseResult === 'missing') return 'unavailable' as const;
    if (check.configAligned === 'conflict') return 'uncertain' as const;
    if (check.lastOutcome === 'failed') return 'failed' as const;
    if (snapshot?.pauseResult === 'paused' || snapshot?.pauseResult === 'already_paused' || check.localEnabled === false
      || check.externalEnabled === false) return 'paused' as const;
    return null;
  }

  function routineSnapshot(rows: HealthRow[], pauseState: ReturnType<typeof pause.localSnapshot>, detail = false) {
    const upcomingRoutines: TodaySnapshot['upcomingRoutines'] = [];
    const snapshots = new Map(pauseState.routines.filter(row => row.resumedAt === null).map(row => [row.routineId, row]));
    const health: RoutineHealth = { healthyCount: 0, uncheckedCount: 0, checkedAt: cached?.at ?? null, issues: [] };
    const checks: RoutineCheck[] = [];
    for (const row of rows) {
      const snapshot = snapshots.get(row.routineId);
      const check = lookupCheck(row, cached?.entries, cached?.at ?? null);
      const entry = cached?.entries.get(cacheKey(row.assistantId, row.routineId));
      const matched = entry && entry.bindingKey === `${row.assistantId}:${row.projectId}:${row.automationId}:${row.revision}` ? entry : undefined;
      checks.push(check);
      const problem = problemOf(row, check, snapshot);
      const routine = { routineId: row.routineId, assistantId: row.assistantId, assistantName: row.assistantName,
        name: matched?.name ?? row.name };
      const nextRunAt = matched?.nextRunAt ?? null;
      upcomingRoutines.push({ ...routine, nextRunAt, problem: problem ?? null,
        scheduleState: nextRunAt !== null ? 'scheduled' : matched && !matched.hasSchedule ? 'unscheduled' : 'unknown' });
      if (problem && problem !== 'paused') health.issues.push({ ...routine, problem });
      else if (isHealthy(row, check)) health.healthyCount++;
      else if (check.configAligned === 'unchecked' || check.checkDepth !== 'full') health.uncheckedCount++;
    }
    upcomingRoutines.sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
    if (detail) health.checks = checks;
    return { routinesHealth: health, upcomingRoutines };
  }

  async function refreshRoutines() {
    await withHealthPass(async pass => {
      const rows = readVisibleRoutines();
      const epoch = readGlobalAutonomy(db).epoch;
      const snaps = (db.prepare(`SELECT routine_id AS routineId,pause_result AS pauseResult,resumed_at AS resumedAt,
        paused_fingerprint AS pausedFingerprint FROM assistant_pause_routines WHERE resumed_at IS NULL AND epoch=?`)
        .all(epoch) as PauseSnap[]);
      const entries = await refreshHealthCache(rows, adapter, snaps, now(),
        (row, automation) => executionDrift(row, automation, pass),
        (row, automation) => recipientOk(row, automation, pass),
        () => new Map((db.prepare('SELECT id AS routineId, revision FROM assistant_routines')
          .all() as { routineId: string; revision: number }[]).map(row => [row.routineId, row.revision])));
      const at = now();
      const hadCache = cached !== undefined;
      cached = { at, entries };
      if (entries.size || hadCache) invalidate(['today']);
    });
  }

  return {
    refreshRoutines: async (input: RpcInput<'todayRefreshRoutines'> = {}) => {
      refreshing ??= refreshRoutines().finally(() => { refreshing = undefined; });
      await refreshing;
      return routineSnapshot(readVisibleRoutines(), pause.localSnapshot(0), input.detail === true).routinesHealth;
    },
    cachedRoutine(assistantId: string, routineId: string, row?: HealthRow) {
      const current = row ?? readRoutines().find(entry => entry.assistantId === assistantId && entry.routineId === routineId);
      if (!current) return undefined;
      const measured = cached?.entries.get(cacheKey(assistantId, routineId));
      if (!measured || measured.bindingKey !== `${current.assistantId}:${current.projectId}:${current.automationId}:${current.revision}`) return undefined;
      if (measured.missing) return 'missing' as const;
      if (measured.check.configAligned === 'unavailable') return 'unavailable' as const;
      return {
        name: measured.name, nextRunAt: measured.nextRunAt, hasSchedule: measured.hasSchedule,
        problem: measured.problem, enabled: measured.enabled, lastRunStatus: measured.lastRunStatus,
      };
    },
    cachedCheck(assistantId: string, routineId: string, row?: HealthRow) {
      const current = row ?? readRoutines().find(entry => entry.assistantId === assistantId && entry.routineId === routineId);
      if (!current) return undefined;
      return lookupCheck(current, cached?.entries, cached?.at ?? null);
    },
    cachedEntry(assistantId: string, routineId: string, row?: HealthRow) {
      const current = row ?? readRoutines().find(entry => entry.assistantId === assistantId && entry.routineId === routineId);
      if (!current) return undefined;
      const measured = cached?.entries.get(cacheKey(assistantId, routineId));
      if (!measured || measured.bindingKey !== `${current.assistantId}:${current.projectId}:${current.automationId}:${current.revision}`) return undefined;
      return measured;
    },
    healthRows: readRoutines,
    get(input: RpcInput<'todayGet'> = {}): TodaySnapshot {
      const asOf = now();
      const detail = input.detail === true;
      const owners = (profiles.all() as Profile[]).filter(row => row.archivedAt === null || row.archivedAt === 0);
      const visible = new Set(owners.map(row => row.assistantId));
      const names = new Map(owners.map(row => [row.assistantId, row.assistantName]));
      const pending = pendingApprovalSignals(db, asOf);
      const approving = new Set(pending.map(row => row.threadId));
      const activeRows = (active.all(text('Рабочий тред')) as (Omit<ActiveWork, 'status'> & { state: string; observeState: string | null })[])
        .filter(row => row.threadId === null || !isArchived(row.threadId));
      const activeWork = activeRows.map(({ state, observeState, ...row }): ActiveWork => ({
        ...row, status: row.threadId && approving.has(row.threadId) ? 'waiting_approval'
          : state === 'submitting' ? isSubmitting(row.requestId) ? 'starting' : 'uncertain'
          : observeState === 'waiting' ? 'waiting_input' : observeState === 'linked' ? 'starting' : 'working',
      }));
      const activeAutonomousCount = activeRows.filter(row => row.level && row.threadId &&
        row.observeState !== 'waiting' && !approving.has(row.threadId)).length;
      const pauseState = pause.localSnapshot(activeAutonomousCount, detail);
      const routineRows = readRoutines().filter(row => visible.has(row.assistantId));
      const routineNames = new Map(routineRows.map(row => [row.routineId, row.name]));
      const { maxParallel, decisionRetentionDays, revision } = readGlobalAutonomy(db);
      const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const dayStarts = new Map<string, number>();
      const pauseView = { ...pauseState, unresumedCount: pauseState.routines.filter(row => row.wasEnabled && row.resumedAt === null).length,
        routines: pauseState.routines.map(row => ({ ...row, assistantName: names.get(row.assistantId) ?? row.assistantId,
          name: routineNames.get(row.routineId) ?? row.routineId })),
      };
      if (!detail) {
        delete (pauseView as { activeCountUnavailable?: boolean }).activeCountUnavailable;
        delete (pauseView as { pendingStopFailures?: unknown }).pendingStopFailures;
        delete (pauseView as { stopFailuresRevision?: number }).stopFailuresRevision;
      }
      return {
        asOf,
        pause: pauseView,
        approvals: pending.map(({ approvalId, assistantId, threadId, pushState }) => {
          const { kind, title, payload, canApprove, expiresAt, revision } = approvals.approvalGet({ approvalId });
          return { approvalId, assistantId, assistantName: names.get(assistantId) ?? assistantId, threadId,
            kind, title, risk: payload.risk, payload, canApprove, expiresAt, revision, pushState };
        }),
        urgent: {
          items: (urgentItems.all(asOf) as TodaySnapshot['urgent']['items']).filter(row => visible.has(row.assistantId)),
          trips: owners.flatMap(({ assistantId, assistantName, trippedAt, reason }) =>
            trippedAt === null ? [] : [{ assistantId, assistantName, trippedAt, reason: reason === null ? null : guardText(getLocale(), reason) }]),
        },
        activeWork,
        recentResults: (recent.all(Math.max(0, asOf - oneDayMs), asOf) as (Omit<Result, 'pr'> & { prJson: string | null })[])
          .map(({ prJson, ...row }) => ({ ...row, pr: cachedWorkPr(prJson) })),
        team: owners.map(({ assistantId, level, trippedAt }) => ({
          assistantId, effectiveLevel: effectiveLevel(level, trippedAt), tripped: trippedAt !== null,
        })),
        ...routineSnapshot(routineRows, pauseState, detail),
        budgetAndQuotas: {
          activeSlots: activeAutonomySlots(db), maxParallel, decisionRetentionDays, revision,
          budgets: owners.flatMap(({ assistantId, assistantName, level, dailyBudget, timezone: configured }) => {
            if (level !== 'L2' && level !== 'L3') return [];
            const timezone = configured ?? defaultTimezone;
            const start = dayStarts.get(timezone) ?? localDayStartMs(asOf, timezone);
            dayStarts.set(timezone, start);
            return [{ assistantId, assistantName, level, dailyBudget, timezone, localDayStartMs: start,
              usedToday: usedAutonomyToday(db, assistantId, start, asOf) }];
          }),
          quotas: quotas.cached(asOf).items.map(row => ({ ...row,
            ageMs: row.observedAt === null || row.observedAt > asOf ? null : asOf - row.observedAt })),
        },
      };
    },
  };
}
