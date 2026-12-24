import type { Locale } from './i18n.ts';
import { decisionReason, guardText } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hashDto, type Database } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import type { DecisionView, RpcInput } from './rpc.ts';

export type NewDecision = Pick<DecisionView, 'epoch' | 'action' | 'policy' | 'outcome' | 'reason'> &
  Partial<Pick<DecisionView, 'id' | 'assistantId' | 'level' | 'sourceItemId' | 'threadId' | 'dedupeKey' |
    'deferredUntil' | 'expiresAt' | 'metadata'>> & { ticket?: string | null; claimTicket?: string | null };

export function recordDecision(db: Database, decision: NewDecision, now: number): string {
  const id = decision.id ?? randomUUID();
  db.prepare(`INSERT INTO assistant_decisions(id,epoch,assistant_id,level,action,policy,outcome,reason,source_item_id,
    thread_id,dedupe_key,ticket,claim_ticket,deferred_until,expires_at,metadata_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, decision.epoch, decision.assistantId ?? null,
    decision.level ?? null, decision.action, decision.policy, decision.outcome, decision.reason,
    decision.sourceItemId ?? null, decision.threadId ?? null, decision.dedupeKey ?? null, decision.ticket ?? null,
    decision.claimTicket ?? null, decision.deferredUntil ?? null, decision.expiresAt ?? null,
    JSON.stringify(decision.metadata === undefined ? {} : decision.metadata), now, now);
  return id;
}

// Dispatch and claim tickets are bearer credentials for the launch handshake.
const publicFields = `id,epoch,assistant_id AS assistantId,level,action,policy,outcome,reason,source_item_id AS sourceItemId,
  thread_id AS threadId,dedupe_key AS dedupeKey,deferred_until AS deferredUntil,expires_at AS expiresAt,
  metadata_json,created_at AS createdAt,updated_at AS updatedAt`;
type DecisionRow = Omit<DecisionView, 'metadata'> & { metadata_json: string };
function view({ metadata_json, ...row }: DecisionRow, locale: Locale): DecisionView {
  const metadata = JSON.parse(metadata_json, (key, value) =>
    ['ticket', 'claim_ticket', 'claimTicket', 'nonce'].includes(key) ? undefined : value);
  const reason = row.policy === 'worktree_guard' ? guardText(locale, row.reason) : decisionReason(locale, row.reason);
  if (typeof metadata?.execution?.message === 'string')
    metadata.execution.message = decisionReason(locale, metadata.execution.message);
  if (Array.isArray(metadata?.violations) && locale === 'en')
    metadata.violations = metadata.violations.map((value: unknown) => value === 'коммиты в worktree' ? 'commits in the worktree' : value);
  return { ...row, reason, metadata };
}

const position = z.strictObject({ id: z.string().min(1).max(128), createdAt: z.int().nonnegative(), filter: z.string().length(64) });
function parseCursor(cursor: string, filter: string) {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') === cursor) {
      const decoded = position.parse(JSON.parse(bytes.toString('utf8')));
      if (decoded.filter === filter) return decoded;
    }
  } catch { /* Malformed and mismatched cursors use the same error. */ }
  throw new WatchFault('INVALID_CONFIG', 'Недействительная страница журнала решений.');
}

export function listDecisions(db: Database, input: RpcInput<'decisionList'> & { offset?: number }, locale: Locale = 'en') {
  const { assistantId, action, policy, outcome, since, until, cursor, limit = 50, offset = 0 } = input;
  const filter = hashDto({ assistantId, action, policy, outcome, since, until });
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  function where(clause: string, value: string | number | undefined) {
    if (value !== undefined) { clauses.push(clause); args.push(value); }
  }
  where('assistant_id=?', assistantId);
  where('action=?', action);
  where('policy=?', policy);
  where('outcome=?', outcome);
  where('created_at>=?', since);
  where('created_at<=?', until);
  if (cursor !== undefined) {
    const { id, createdAt } = parseCursor(cursor, filter);
    clauses.push('created_at<=? AND (created_at<>? OR id>?)');
    args.push(createdAt, createdAt, id);
  }
  const rows = db.prepare(`SELECT ${publicFields} FROM assistant_decisions
    ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
    ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(...args, limit + 1, cursor === undefined ? offset : 0) as DecisionRow[];
  const last = rows.length > limit ? rows[limit - 1] : null;
  return { items: rows.slice(0, limit).map(row => view(row, locale)), nextCursor: last
    ? Buffer.from(JSON.stringify({ id: last.id, createdAt: last.createdAt, filter })).toString('base64url') : null };
}

export function getDecision(db: Database, id: string, locale: Locale = 'en'): DecisionView {
  const row = db.prepare(`SELECT ${publicFields} FROM assistant_decisions WHERE id=?`).get(id) as DecisionRow | undefined;
  if (!row) throw new WatchFault('NOT_FOUND');
  return view(row, locale);
}

const complete = `outcome NOT IN ('pending','deferred')`;
const activeLinked = `l.state='linked' AND l.settled_at IS NULL AND l.observe_state NOT IN ('failed','gone','settled_idle')
  AND d.epoch=(SELECT epoch FROM assistant_global_state)`;
const prunable = `${complete} AND NOT EXISTS (SELECT 1 FROM assistant_approvals a
  WHERE a.decision_id=d.id AND a.status IN ('pending','executing')) AND NOT EXISTS (
    SELECT 1 FROM assistant_work_launches l WHERE l.assistant_id=d.assistant_id AND l.autonomy_level IS NOT NULL
    AND l.decision_id=d.id AND (l.state IN ('reserved','submitting') OR (${activeLinked}))) AND NOT EXISTS (
    SELECT 1 FROM assistant_work_launches l WHERE d.action='approval' AND l.thread_id=d.thread_id
      AND l.autonomy_level='L3' AND ${activeLinked})`;
const batchSize = 500;
const completedLimit = 20_000;
const dayMs = 24 * 60 * 60 * 1000;

export function pruneDecisions(db: Database, now: number): number {
  const { days } = db.prepare(`SELECT decision_retention_days AS days FROM assistant_global_state WHERE id=1`).get() as { days: number };
  const deleteOld = db.prepare(`DELETE FROM assistant_decisions WHERE id IN (SELECT d.id FROM assistant_decisions d
    WHERE created_at<? AND ${prunable} ORDER BY created_at,id DESC LIMIT ?)`);
  let total = 0;
  while (true) {
    const removed = Number(deleteOld.run(now - days * dayMs, batchSize).changes);
    total += removed;
    if (removed < batchSize) break;
  }
  const { count } = db.prepare(`SELECT count(*) AS count FROM assistant_decisions WHERE ${complete}`).get() as { count: number };
  const deleteExcess = db.prepare(`DELETE FROM assistant_decisions WHERE id IN (SELECT d.id FROM assistant_decisions d
    WHERE ${prunable} ORDER BY created_at,id DESC LIMIT ?)`);
  let excess = count - completedLimit;
  while (excess > 0) {
    const batch = Math.min(excess, batchSize);
    const removed = Number(deleteExcess.run(batch).changes);
    total += removed;
    if (removed < batch) break;
    excess -= removed;
  }
  return total;
}

function pruneBatched(statement: { run(...args: (string | number)[]): { changes: number | bigint } }, ...args: (string | number)[]) {
  let total = 0;
  while (true) {
    const removed = Number(statement.run(...args).changes);
    total += removed;
    if (removed < batchSize) break;
  }
  return total;
}

// Operational tables accumulate receipts and finished routine operations that are
// only useful for idempotent replay and recent diagnostics. Pending or uncertain
// operations are never pruned: they still owe the operator an answer.
export function pruneOperationalTables(db: Database, now: number): number {
  const { days } = db.prepare(`SELECT decision_retention_days AS days FROM assistant_global_state WHERE id=1`).get() as { days: number };
  let total = 0;
  total += pruneBatched(db.prepare(`DELETE FROM assistant_routine_ops WHERE request_id IN (
    SELECT request_id FROM assistant_routine_ops
    WHERE state='done' AND updated_at<? ORDER BY updated_at,request_id LIMIT ?)`), now - 30 * dayMs, batchSize);
  total += pruneBatched(db.prepare(`DELETE FROM assistant_routine_seed_reservations WHERE rowid IN (
    SELECT r.rowid FROM assistant_routine_seed_reservations r
    WHERE r.created_at<? AND NOT EXISTS (SELECT 1 FROM assistant_routine_ops o WHERE o.request_id=r.request_id AND o.state IN ('pending','uncertain'))
      AND NOT EXISTS (SELECT 1 FROM assistant_routine_seeds s WHERE s.assistant_id=r.assistant_id AND s.id=r.seed_id AND s.revision=r.revision)
    ORDER BY r.created_at LIMIT ?)`), now - 30 * dayMs, batchSize);
  total += pruneBatched(db.prepare(`DELETE FROM assistant_template_receipts WHERE rowid IN (
    SELECT t.rowid FROM assistant_template_receipts t
    WHERE t.created_at<? AND NOT EXISTS (
      SELECT 1 FROM assistant_routine_ops o WHERE o.request_id=t.request_id AND o.state IN ('pending','uncertain'))
    ORDER BY t.created_at LIMIT ?)`), now - 30 * dayMs, batchSize);
  for (const table of ['assistant_autonomy_receipts', 'assistant_watch_receipts'] as const)
    total += pruneBatched(db.prepare(`DELETE FROM ${table} WHERE rowid IN (
      SELECT rowid FROM ${table} WHERE created_at<? ORDER BY created_at LIMIT ?)`), now - 30 * dayMs, batchSize);
  total += pruneBatched(db.prepare(`DELETE FROM assistant_push_deliveries WHERE rowid IN (
    SELECT rowid FROM assistant_push_deliveries WHERE created_at<? ORDER BY created_at LIMIT ?)`), now - days * dayMs, batchSize);
  return total;
}
