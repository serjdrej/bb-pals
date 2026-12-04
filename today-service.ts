import { defaultServerLocale, guardText, serverTranslator } from './server-i18n.ts';
import { pendingApprovalSignals, type approvalService } from './approval-service.ts';
import type { Database, Invalidate } from './assistant-storage.ts';
import type { automationsAdapter } from './automations-adapter.ts';
import { effectiveLevel, localDayStartMs } from './autonomy-policy.ts';
import { readGlobalAutonomy, usedAutonomyToday } from './autonomy-service.ts';
import { activeAutonomySlots } from './dispatch-hook.ts';
import type { pauseService } from './pause-service.ts';
import type { quotaService } from './quota-service.ts';
import type { RunView, TodaySnapshot } from './rpc.ts';
import { cachedWorkPr } from './work-results.ts';

type Owned = { assistantId: string; assistantName: string };
type RoutineHealth = TodaySnapshot['routinesHealth'];
type Routine = Owned & {
  routineId: string; name: string; projectId: string | null; automationId: string | null; revision: number;
  state: string; enabled: number | null; uncertain: number;
};
export type RoutineExternal = {
  name: string; nextRunAt: number | null; hasSchedule: boolean; problem: 'paused' | 'failed' | null;
  enabled: boolean; lastRunStatus: RunView['status'] | null;
} | 'unavailable';
type ActiveWork = TodaySnapshot['activeWork'][number];
type Result = TodaySnapshot['recentResults'][number];
const oneDayMs = 86_400_000;

function bindingKey(row: Routine) {
  return JSON.stringify([row.projectId, row.automationId, row.revision]);
}

export function todayService(db: Database, {
  approvals, pause, quotas, adapter, invalidate, isSubmitting, isArchived, now = Date.now,
}: {
  approvals: Pick<ReturnType<typeof approvalService>, 'approvalGet'>;
  pause: Pick<ReturnType<typeof pauseService>, 'localSnapshot'>;
  quotas: Pick<ReturnType<typeof quotaService>, 'cached'>;
  adapter: Pick<ReturnType<typeof automationsAdapter>, 'list'>;
  invalidate: Invalidate;
  isSubmitting: (requestId: string) => boolean;
  isArchived: (threadId: string) => boolean;
  now?: () => number;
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
  const routines = db.prepare(`SELECT r.id AS routineId,r.assistant_id AS assistantId,p.name AS assistantName,
    coalesce(json_extract(r.desired_config_json,'$.name'),
      CASE WHEN r.kind='legacy' THEN ? ELSE ? END) AS name,
    r.project_id AS projectId,r.automation_id AS automationId,r.state,r.revision,
    json_extract(r.desired_config_json,'$.enabled') AS enabled,
    EXISTS(SELECT 1 FROM assistant_routine_ops o WHERE o.routine_id=r.id AND o.state='uncertain') AS uncertain
    FROM assistant_routines r JOIN assistant_profiles p ON p.id=r.assistant_id
    WHERE r.state NOT IN ('detached','deleted')
    UNION ALL
    SELECT 'pilot:' || p.id,p.id,p.name,'bb Watch',p.watch_project_id,p.watch_automation_id,'ready',p.watch_revision,NULL,0
    FROM assistant_profiles p WHERE p.watch_project_id IS NOT NULL AND p.watch_automation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM assistant_routines r WHERE r.project_id=p.watch_project_id AND r.automation_id=p.watch_automation_id)
    ORDER BY assistantName,name,routineId`);
  const readRoutines = () => routines.all(text('Наблюдение'), text('Рутина')) as Routine[];
  const visibleOwners = () => new Set((profiles.all() as Profile[])
    .filter(row => row.archivedAt === null)
    .map(row => row.assistantId));
  const readVisibleRoutines = () => {
    const visible = visibleOwners();
    return readRoutines().filter(row => visible.has(row.assistantId));
  };
  let cached: { at: number; entries: Map<string, { key: string; value: RoutineExternal }> } | undefined;
  let refreshing: Promise<RoutineHealth> | undefined;

  function routineSnapshot(rows: Routine[], pauseState: ReturnType<typeof pause.localSnapshot>) {
    const upcomingRoutines: TodaySnapshot['upcomingRoutines'] = [];
    const snapshots = new Map(pauseState.routines.filter(row => row.resumedAt === null).map(row => [row.routineId, row]));
    const health: RoutineHealth = { healthyCount: 0, uncheckedCount: 0, checkedAt: cached?.at ?? null, issues: [] };
    for (const row of rows) {
      const snapshot = snapshots.get(row.routineId);
      const measured = cached?.entries.get(row.routineId);
      const value = measured?.key === bindingKey(row) ? measured.value : undefined;
      let problem: RoutineHealth['issues'][number]['problem'] | undefined;
      if (row.state === 'uncertain' || row.uncertain) problem = 'uncertain';
      else if (row.state === 'waiting_root') problem = 'waiting_root';
      else if (row.state === 'failed' || snapshot?.pauseResult === 'failed') problem = 'failed';
      else if (value === 'unavailable' || snapshot?.pauseResult === 'missing') problem = 'unavailable';
      else if (value) problem = value.problem ?? undefined;
      else if (snapshot?.pauseResult === 'paused' || snapshot?.pauseResult === 'already_paused' || row.enabled === 0) problem = 'paused';
      const actual = value && value !== 'unavailable' ? value : null;
      const routine = { routineId: row.routineId, assistantId: row.assistantId, assistantName: row.assistantName,
        name: actual?.name ?? row.name };
      const nextRunAt = actual?.nextRunAt ?? null;
      upcomingRoutines.push({ ...routine, nextRunAt, problem: problem ?? null,
        scheduleState: nextRunAt !== null ? 'scheduled' : actual && !actual.hasSchedule ? 'unscheduled' : 'unknown' });
      if (problem && problem !== 'paused') health.issues.push({ ...routine, problem });
      else if (value || (row.state === 'ready' && row.enabled === 1)) health.healthyCount++;
      else health.uncheckedCount++;
    }
    upcomingRoutines.sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
    return { routinesHealth: health, upcomingRoutines };
  }

  async function refreshRoutines() {
    const rows = readVisibleRoutines();
    const projects = [...new Set(rows.flatMap(({ projectId, automationId }) => projectId && automationId ? [projectId] : []))];
    const entries = new Map<string, { key: string; value: RoutineExternal }>();
    for (let start = 0; start < projects.length; start += 3) {
      await Promise.all(projects.slice(start, start + 3).map(async projectId => {
        const automations = await adapter.list({ projectId }).catch(() => []);
        const byId = new Map(automations.filter(row => row.projectId === projectId).map(row => [row.id, row]));
        for (const row of rows) {
          if (row.projectId !== projectId || !row.automationId) continue;
          const actual = byId.get(row.automationId);
          const value: RoutineExternal = actual && !('problem' in actual)
            ? { name: actual.name, nextRunAt: actual.enabled ? actual.nextRunAt : null,
                hasSchedule: actual.enabled && (actual.trigger.triggerType === 'schedule' || actual.trigger.runAt > now()),
                problem: actual.lastRunStatus === 'failed' ? 'failed' : actual.enabled ? null : 'paused',
                enabled: actual.enabled, lastRunStatus: actual.lastRunStatus }
            : 'unavailable';
          entries.set(row.routineId, { key: bindingKey(row), value });
        }
      }));
    }
    const at = now();
    const hadCache = cached !== undefined;
    cached = { at, entries };
    if (entries.size || hadCache) invalidate(['today']);
    return routineSnapshot(readVisibleRoutines(), pause.localSnapshot(0)).routinesHealth;
  }

  return {
    refreshRoutines: () => refreshing ??= refreshRoutines().finally(() => { refreshing = undefined; }),
    cachedRoutine(assistantId: string, routineId: string) {
      const row = readRoutines().find(entry => entry.assistantId === assistantId && entry.routineId === routineId);
      if (!row) return undefined;
      const measured = cached?.entries.get(routineId);
      return measured?.key === bindingKey(row) ? measured.value : undefined;
    },
    get(): TodaySnapshot {
      const asOf = now();
      const owners = (profiles.all() as Profile[]).filter(row => row.archivedAt === null);
      const visibleOwners = new Set(owners.map(row => row.assistantId));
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
      const pauseState = pause.localSnapshot(activeAutonomousCount);
      const routineRows = readRoutines().filter(row => visibleOwners.has(row.assistantId));
      const routineNames = new Map(routineRows.map(row => [row.routineId, row.name]));
      const { maxParallel, decisionRetentionDays, revision } = readGlobalAutonomy(db);
      const defaultTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const dayStarts = new Map<string, number>();
      return {
        asOf,
        pause: { ...pauseState, unresumedCount: pauseState.routines.filter(row => row.wasEnabled && row.resumedAt === null).length,
          routines: pauseState.routines.map(row => ({ ...row, assistantName: names.get(row.assistantId) ?? row.assistantId,
            name: routineNames.get(row.routineId) ?? row.routineId })),
        },
        approvals: pending.map(({ approvalId, assistantId, threadId, pushState }) => {
          const { kind, title, payload, canApprove, expiresAt, revision } = approvals.approvalGet({ approvalId });
          return { approvalId, assistantId, assistantName: names.get(assistantId) ?? assistantId, threadId,
            kind, title, risk: payload.risk, payload, canApprove, expiresAt, revision, pushState };
        }),
        urgent: {
          items: (urgentItems.all(asOf) as TodaySnapshot['urgent']['items']).filter(row => visibleOwners.has(row.assistantId)),
          trips: owners.flatMap(({ assistantId, assistantName, trippedAt, reason }) =>
            trippedAt === null ? [] : [{ assistantId, assistantName, trippedAt, reason: reason === null ? null : guardText(getLocale(), reason) }]),
        },
        activeWork,
        recentResults: (recent.all(Math.max(0, asOf - oneDayMs), asOf) as (Omit<Result, 'pr'> & { prJson: string | null })[])
          .map(({ prJson, ...row }) => ({ ...row, pr: cachedWorkPr(prJson) })),
        team: owners.map(({ assistantId, level, trippedAt }) => ({
          assistantId, effectiveLevel: effectiveLevel(level, trippedAt), tripped: trippedAt !== null,
        })),
        ...routineSnapshot(routineRows, pauseState),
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
