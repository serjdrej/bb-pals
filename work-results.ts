import type { Locale } from './i18n.ts';
import { guardText, serverText } from './server-i18n.ts';
import type { Database } from './assistant-storage.ts';
import type { AutonomyLevel } from './autonomy-policy.ts';
import { redactSecrets, WatchFault } from './automations-adapter.ts';
import { readInboxItem, writeInboxItem } from './inbox-service.ts';
import { prView, type GuardState, type InboxItem, type RpcInput } from './rpc.ts';

export type Outcome = NonNullable<InboxItem['workOutcome']>;
export type ObserveState = 'linked' | 'working' | 'waiting' | 'reported' | 'settled_idle' | 'failed' | 'gone';
export interface WorkLaunch {
  request_id: string; assistant_id: string; thread_id: string; result_item_id: string | null; inbox_item_id: string | null;
  project_id: string; observe_revision: number; observe_state: ObserveState; idle_due_at: number | null;
  last_signal: string | null; signal_at: number | null; settled_at: number | null; report_count: number;
  failure_text: string | null; environment_id: string | null; pr_json: string | null; pr_checked_at: number | null;
  created_at: number; autonomy_level: AutonomyLevel | null; claim_claimed_at: number | null; baseline_head_sha: string | null;
  guard_state: GuardState | null; guard_json: string | null;
}
export interface Candidate { key: string; title: string; body: string }
interface Report {
  id: string; seq: number; status: 'done' | 'blocked' | 'needs_decision'; summary: string; artifacts_json: string;
  followups_json: string; memory_json: string; payload_hash: string; created_at: number;
}
export function lastReport(db: Database, requestId: string) {
  return db.prepare('SELECT * FROM assistant_work_reports WHERE request_id=? ORDER BY seq DESC LIMIT 1')
    .get(requestId) as Report | undefined;
}
export function resultLaunch(db: Database, itemId: string) {
  return db.prepare('SELECT * FROM assistant_work_launches WHERE result_item_id=?').get(itemId) as WorkLaunch | undefined;
}

export function cachedWorkPr(json: string | null) {
  const stored = json && JSON.parse(json);
  if (!stored) return null;
  if (stored.outcome === 'absent') return { outcome: 'absent' as const };
  if (stored.outcome === 'unavailable') {
    const parsed = stored.lastKnown ? prView.strip().safeParse(stored.lastKnown) : null;
    return { outcome: 'unavailable' as const, ...(parsed?.success ? { lastKnown: parsed.data } : {}),
      lastCheckedAt: typeof stored.lastCheckedAt === 'number' ? stored.lastCheckedAt as number : null };
  }
  return { outcome: 'available' as const, pullRequest: prView.strip().parse(stored) };
}

const labels: Record<Outcome, string> = { done: 'Готово', blocked: 'Блокер', needs_decision: 'Нужно решение',
  needs_input: 'Ждёт ответа', failed: 'Сбой', settled: 'Ход завершён без отчёта' };

export function writeWorkResult(db: Database, launch: WorkLaunch, outcome: Outcome, evidence: string,
  threadTitle: string | null, now: number, newReport = false, locale: Locale = 'en') {
  const source = launch.inbox_item_id && readInboxItem(db, launch.inbox_item_id).title;
  const suffix = '» · ' + serverText(locale, labels[outcome]);
  const title = '«' + (source || threadTitle || serverText(locale, 'Рабочий тред')).slice(0, 119 - suffix.length) + suffix;
  const merged = writeInboxItem(db, { key: launch.request_id, assistantId: launch.assistant_id, kind: 'work_result',
    source: 'work', title, evidence, workOutcome: outcome, workThreadId: launch.thread_id }, now);
  // Artifacts, follow-ups or candidates alone can change the detail shown for the same card.
  if (newReport && !merged.changed) {
    db.prepare(`UPDATE assistant_inbox_items SET status='open', snoozed_until=NULL, revision=revision+1, updated_at=? WHERE id=?`)
      .run(now, merged.item.id);
    return readInboxItem(db, merged.item.id);
  }
  return merged.item;
}

export function workResultGet(db: Database, { itemId }: RpcInput<'workResultGet'>, refresh: (id: string) => Promise<void>, locale: Locale = 'en') {
  const item = readInboxItem(db, itemId);
  const row = resultLaunch(db, itemId);
  if (!row || item.kind !== 'work_result') throw new WatchFault('NOT_FOUND');
  const latest = lastReport(db, row.request_id);
  const accepts = latest ? db.prepare('SELECT candidate_index, block_id, accepted_at FROM assistant_memory_accepts WHERE report_id=?')
    .all(latest.id) as { candidate_index: number; block_id: string; accepted_at: number }[] : [];
  const report = latest ? { id: latest.id, seq: latest.seq, status: latest.status, summary: latest.summary,
    artifacts: JSON.parse(latest.artifacts_json), followups: JSON.parse(latest.followups_json), createdAt: latest.created_at,
    memoryCandidates: (JSON.parse(latest.memory_json) as Candidate[]).map((c, index) => {
      const a = accepts.find(a => a.candidate_index === index);
      return { ...c, index, accepted: a ? { blockId: a.block_id, at: a.accepted_at } : null };
    }) } : null;
  const pr = cachedWorkPr(row.pr_json);
  const refreshAfterMs = pr?.outcome === 'unavailable' ? 15_000 : pr?.outcome === 'absent' ? 5_000 : 300_000;
  if (row.pr_checked_at === null || Date.now() - row.pr_checked_at > refreshAfterMs) void refresh(row.request_id);
  const successfulCheckAt = pr?.outcome === 'unavailable' ? pr.lastCheckedAt ?? null
    : row.pr_json ? (JSON.parse(row.pr_json) as { checkedAt?: number }).checkedAt ?? row.pr_checked_at : row.pr_checked_at;
  return { item, launch: { requestId: row.request_id, threadId: row.thread_id, observeState: row.observe_state,
    lastSignal: row.last_signal, signalAt: row.signal_at, settledAt: row.settled_at, reportCount: row.report_count,
    failureText: row.failure_text ? redactSecrets(row.failure_text) : null }, report, lastOutput: item.workOutcome === 'settled' ? item.evidence : null,
    guardState: row.guard_state ?? (row.autonomy_level ? 'unknown' as const : null),
    guardSummary: row.guard_json ? guardText(locale, (JSON.parse(row.guard_json) as { summary: string }).summary) : null,
    pr, prCheckedAt: successfulCheckAt };
}
