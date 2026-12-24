import type { Database } from './assistant-storage.ts';
import type { EfficiencyDetail, EfficiencySummary, RpcInput } from './rpc.ts';

const dayMs = 86_400_000;
const zero = <T extends string>(keys: readonly T[]) => Object.fromEntries(keys.map(key => [key, 0])) as Record<T, number>;

function grouped(db: Database, sql: string, since: number, until: number) {
  return db.prepare(sql).all(since, until) as { key: string; count: number }[];
}

export function readEfficiency(db: Database, { days, detail }: RpcInput<'efficiencyGet'>, now = Date.now()): EfficiencySummary | EfficiencyDetail {
  const windowDays = days ?? 7;
  const until = now;
  const since = until - windowDays * dayMs;
  const launches = zero(['allowed', 'deferred', 'rejected'] as const);
  for (const row of grouped(db, `SELECT outcome AS key,count(*) AS count FROM assistant_decisions
    WHERE action='launch' AND created_at>=? AND created_at<=? GROUP BY outcome`, since, until))
    if (row.key in launches) launches[row.key as keyof typeof launches] = row.count;
  const workOutcomes = zero(['done', 'blocked', 'failed', 'settled'] as const);
  const extraWork = zero(['needs_input', 'needs_decision'] as const);
  for (const row of grouped(db, `SELECT work_outcome AS key,count(*) AS count FROM assistant_inbox_items
    WHERE kind='work_result' AND last_seen_at>=? AND last_seen_at<=? GROUP BY work_outcome`, since, until)) {
    if (row.key in workOutcomes) workOutcomes[row.key as keyof typeof workOutcomes] = row.count;
    if (row.key in extraWork) extraWork[row.key as keyof typeof extraWork] = row.count;
  }
  const approvals = zero(['approved', 'denied', 'expired'] as const);
  const approvedStatuses = new Set(['approved', 'executing', 'executed', 'failed', 'uncertain']);
  for (const row of grouped(db, `SELECT status AS key,count(*) AS count FROM assistant_approvals
    WHERE created_at>=? AND created_at<=? GROUP BY status`, since, until)) {
    if (approvedStatuses.has(row.key)) approvals.approved += row.count;
    else if (row.key in approvals) approvals[row.key as keyof typeof approvals] = row.count;
  }
  const egress = zero(['allowed', 'rejected', 'loops'] as const);
  for (const row of db.prepare(`SELECT outcome,policy,count(*) AS count FROM assistant_decisions
    WHERE action='egress' AND created_at>=? AND created_at<=? GROUP BY outcome,policy`).all(since, until) as
    { outcome: string; policy: string; count: number }[]) {
    if (row.outcome === 'allowed') egress.allowed += row.count;
    if (row.outcome === 'rejected') egress.rejected += row.count;
    if (row.policy === 'egress_loop') egress.loops += row.count;
  }
  const watchEvents = (db.prepare(`SELECT count(*) AS count FROM assistant_inbox_items
    WHERE source='watch' AND created_at>=? AND created_at<=?`).get(since, until) as { count: number }).count;

  const activity = new Map<string, { launches: number; workDone: number; approvals: number }>();
  const bump = (assistantId: string | null, key: 'launches' | 'workDone' | 'approvals', count: number) => {
    if (!assistantId) return;
    const row = activity.get(assistantId) ?? { launches: 0, workDone: 0, approvals: 0 };
    row[key] += count;
    activity.set(assistantId, row);
  };
  for (const row of db.prepare(`SELECT assistant_id,count(*) AS count FROM assistant_decisions
    WHERE action='launch' AND outcome='allowed' AND created_at>=? AND created_at<=? GROUP BY assistant_id`).all(since, until) as
    { assistant_id: string | null; count: number }[]) bump(row.assistant_id, 'launches', row.count);
  for (const row of db.prepare(`SELECT assistant_id,count(*) AS count FROM assistant_inbox_items
    WHERE kind='work_result' AND work_outcome='done' AND last_seen_at>=? AND last_seen_at<=? GROUP BY assistant_id`).all(since, until) as
    { assistant_id: string; count: number }[]) bump(row.assistant_id, 'workDone', row.count);
  for (const row of db.prepare(`SELECT assistant_id,count(*) AS count FROM assistant_approvals
    WHERE status IN ('approved','executing','executed','failed','uncertain') AND created_at>=? AND created_at<=? GROUP BY assistant_id`).all(since, until) as
    { assistant_id: string; count: number }[]) bump(row.assistant_id, 'approvals', row.count);
  const names = new Map((db.prepare('SELECT id,name FROM assistant_profiles').all() as { id: string; name: string }[])
    .map(row => [row.id, row.name]));
  const topPals = [...activity.entries()].flatMap(([assistantId, row]) => {
    const assistantName = names.get(assistantId);
    const total = row.launches + row.workDone + row.approvals;
    return assistantName && total ? [{ assistantId, assistantName, ...row, total }] : [];
  }).sort((a, b) => b.total - a.total || b.launches - a.launches || b.workDone - a.workDone ||
    b.approvals - a.approvals || a.assistantName.localeCompare(b.assistantName) || a.assistantId.localeCompare(b.assistantId))
    .slice(0, 5).map(({ total: _total, ...row }) => row);

  const summary = { windowDays, since, until, launches, workOutcomes, approvals, egress, watchEvents, topPals };
  if (detail !== true) return summary;
  const retentionDays = (db.prepare('SELECT decision_retention_days AS days FROM assistant_global_state WHERE id=1').get() as { days: number }).days;
  const approvalOutcomes = zero(['executed', 'failed', 'uncertain', 'awaiting'] as const);
  for (const row of grouped(db, `SELECT status AS key,count(*) AS count FROM assistant_approvals
    WHERE created_at>=? AND created_at<=? GROUP BY status`, since, until)) {
    if (row.key === 'executed' || row.key === 'failed' || row.key === 'uncertain')
      approvalOutcomes[row.key] = row.count;
    else if (row.key === 'approved' || row.key === 'executing') approvalOutcomes.awaiting += row.count;
  }
  const completedDecisions = (db.prepare(`SELECT count(*) AS count FROM assistant_decisions
    WHERE outcome NOT IN ('pending','deferred')`).get() as { count: number }).count;
  return { ...summary, workOutcomes: { ...workOutcomes, ...extraWork }, retentionDays,
    windowTruncated: retentionDays < windowDays || completedDecisions >= 20_000, approvalOutcomes };
}
