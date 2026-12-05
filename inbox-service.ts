import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { redactSecrets, WatchFault } from './automations-adapter.ts';
import type { Database, Invalidate, Transaction } from './assistant-storage.ts';
import { sourceRef, workOutcome, type InboxItem, type RpcInput } from './rpc.ts';

export const eventFields = {
  key: z.string().trim().min(1).max(160), title: z.string().trim().min(1).max(120),
  evidence: z.string().trim().min(1).max(2000), recommendation: z.string().trim().max(800).optional(),
  importance: z.enum(['normal', 'urgent']).optional(), sourceRef: sourceRef.optional(),
};
const fields = { ...eventFields, assistantId: z.string().min(1) };
const writeInput = z.discriminatedUnion('source', [
  z.strictObject({ ...fields, source: z.enum(['assistant', 'watch']), kind: z.enum(['event', 'launch_proposal']) }),
  z.strictObject({ ...fields, source: z.literal('work'), kind: z.literal('work_result'),
    workThreadId: z.string().min(1).max(128), workOutcome, importance: z.literal('normal').optional(),
    sourceRef: z.strictObject({ kind: z.literal('chat') }).optional() }),
]);
export type InboxWrite = z.input<typeof writeInput>;
export type OnInboxWrite = (item: InboxItem) => void;
export const inboxTags = ['inbox', 'inbox-counts', 'attention'];

const keyPrefixes = { event: 'event/', launch_proposal: 'launch/', work_result: 'work/' };

function dedupeKey(kind: InboxItem['kind'], key: string) {
  const prefix = keyPrefixes[kind];
  const trimmed = key.normalize('NFC').trim();
  const value = trimmed.startsWith(prefix) ? trimmed : prefix + trimmed;
  if (value.length <= prefix.length || value.length > 160 || /[\p{Cc}]/u.test(value))
    throw new WatchFault('INVALID_CONFIG', 'Некорректный ключ карточки.');
  return value;
}

// Pure merge. The caller supplies identity and clock so a batch can be replayed deterministically.
export function upsertInboxItem(previous: InboxItem | null, input: InboxWrite, now: number, newId: string) {
  const parsed = writeInput.parse(input);
  const { assistantId, source, kind, title, evidence } = parsed;
  const key = dedupeKey(kind, parsed.key);
  if (previous && parsed.source === 'work' && previous.workThreadId !== parsed.workThreadId)
    throw new WatchFault('CONFLICT');
  if (previous && (previous.assistantId !== assistantId || previous.source !== source || previous.dedupeKey !== key))
    throw new WatchFault('CONFLICT');
  const ref = parsed.sourceRef ?? { kind: 'chat' as const };
  const normalizedRef = ref.kind === 'github'
    ? { ...ref, repo: ref.repo.toLowerCase(), url: new URL(ref.url).href } : ref;
  const facts = { title, evidence, sourceRef: normalizedRef, recommendation: parsed.recommendation ?? null,
    importance: parsed.importance ?? 'normal' as const, workOutcome: parsed.source === 'work' ? parsed.workOutcome : null };
  const changed = !previous || previous.title !== title || previous.evidence !== evidence
    || previous.importance !== facts.importance || previous.recommendation !== facts.recommendation
    || previous.workOutcome !== facts.workOutcome || JSON.stringify(previous.sourceRef) !== JSON.stringify(normalizedRef);
  const identity = previous ?? {
    id: newId, assistantId, source, kind, dedupeKey: key, status: 'open' as const, snoozedUntil: null,
    workThreadId: parsed.source === 'work' ? parsed.workThreadId : null, createdAt: now, updatedAt: now, revision: 0,
  };
  const item: InboxItem = { ...identity, ...facts, lastSeenAt: now,
    ...(changed && source === 'work' ? { status: 'open' as const, snoozedUntil: null } : {}),
    revision: previous && changed ? previous.revision + 1 : identity.revision,
    updatedAt: changed ? now : identity.updatedAt,
  };
  return { item, changed };
}

const columns = `id, assistant_id AS assistantId, source, kind, dedupe_key AS dedupeKey, title, evidence,
  source_ref_json AS sourceJson, recommendation, importance, status, snoozed_until AS snoozedUntil,
  work_thread_id AS workThreadId, work_outcome AS workOutcome, created_at AS createdAt, updated_at AS updatedAt,
  last_seen_at AS lastSeenAt, revision`;
function decode(row: unknown): InboxItem {
  if (!row) throw new WatchFault('NOT_FOUND');
  const { sourceJson, ...fields } = row as Omit<InboxItem, 'sourceRef'> & { sourceJson: string };
  const item = { ...fields, sourceRef: sourceRef.parse(JSON.parse(sourceJson)) };
  // Failure evidence is machine-generated diagnostics; redact legacy rows on read without touching user-authored outcomes.
  return item.kind === 'work_result' && item.workOutcome === 'failed' ? { ...item, evidence: redactSecrets(item.evidence) } : item;
}
export function readInboxItem(db: Database, id: string) {
  return decode(db.prepare(`SELECT ${columns} FROM assistant_inbox_items WHERE id=?`).get(id));
}

// Call inside the writer's BEGIN IMMEDIATE, including the watch receipt or agent rate check.
export function writeInboxItem(db: Database, input: InboxWrite, now: number, onWrite?: OnInboxWrite, systemGenerated = false) {
  const key = dedupeKey(input.kind, input.key);
  const row = db.prepare(`SELECT ${columns} FROM assistant_inbox_items WHERE assistant_id=? AND source=? AND dedupe_key=?`)
    .get(input.assistantId, input.source, key);
  const merged = upsertInboxItem(row ? decode(row) : null, input, now, row ? '' : randomUUID());
  const { item } = merged;
  if (!row && item.source === 'assistant' && !systemGenerated) {
    const counts = db.prepare(`SELECT count(*) FILTER (WHERE created_at>?) AS recent,
      count(*) FILTER (WHERE status IN ('open','snoozed')) AS active FROM assistant_inbox_items
      WHERE assistant_id=? AND source='assistant'`).get(now - 3600000, item.assistantId) as { recent: number; active: number };
    if (counts.recent >= 20 || counts.active >= 100) throw new WatchFault('LIMIT_REACHED');
  }
  if (!row) {
    db.prepare(`INSERT INTO assistant_inbox_items (id,assistant_id,source,kind,dedupe_key,title,evidence,
      source_ref_json,recommendation,importance,status,work_thread_id,work_outcome,created_at,updated_at,last_seen_at,revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,0)`).run(item.id, item.assistantId, item.source, item.kind,
      key, item.title, item.evidence, JSON.stringify(item.sourceRef), item.recommendation, item.importance,
      item.workThreadId, item.workOutcome, now, now, now);
  } else if (merged.changed) {
    db.prepare(`UPDATE assistant_inbox_items SET title=?, evidence=?, source_ref_json=?, recommendation=?,
      importance=?, work_outcome=?, status=?, snoozed_until=?, updated_at=?, last_seen_at=?, revision=? WHERE id=?`).run(item.title, item.evidence,
      JSON.stringify(item.sourceRef), item.recommendation, item.importance, item.workOutcome, item.status, item.snoozedUntil,
      now, now, item.revision, item.id);
  } else {
    db.prepare('UPDATE assistant_inbox_items SET last_seen_at=? WHERE id=?').run(now, item.id);
  }
  if (merged.changed) onWrite?.(item);
  return merged;
}

const position = z.strictObject({ assistantId: z.string().nullable(), status: z.enum(['open','snoozed','resolved']),
  kind: z.enum(['event','launch_proposal','work_result']).nullish(),
  importance: z.enum(['normal','urgent']), updatedAt: z.int().nonnegative(), id: z.string().min(1).max(128) });
type InboxFilter = { assistantId: string | null; status: string; kind: string | null };
function parseCursor(cursor: string, filter: InboxFilter) {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) throw Error();
    const pos = position.parse(JSON.parse(bytes.toString('utf8')));
    if (pos.assistantId === filter.assistantId && pos.status === filter.status && (pos.kind ?? null) === filter.kind) return pos;
  } catch { /* Return the same error for malformed or mismatched cursors. */ }
  throw new WatchFault('INVALID_CONFIG', 'Курсор не соответствует выборке.');
}

export function inboxService(db: Database, transaction: Transaction, invalidate: Invalidate) {
  const refresh = () => invalidate(inboxTags);
  function wake() {
    const now = Date.now();
    const woken = transaction(() => db.prepare(`UPDATE assistant_inbox_items SET status='open', snoozed_until=NULL,
      updated_at=?, revision=revision+1 WHERE status='snoozed' AND snoozed_until<=?`).run(now, now).changes);
    if (woken) refresh();
    return now;
  }
  function groupedCounts() {
    const serverNow = wake();
    const rows = db.prepare(`SELECT assistant_id AS id, count(*) FILTER (WHERE status='open') AS open,
      count(*) FILTER (WHERE status='open' AND importance='urgent') AS urgent, min(snoozed_until) AS wake
      FROM assistant_inbox_items WHERE status IN ('open','snoozed') GROUP BY assistant_id`).all() as
      { id: string; open: number; urgent: number; wake: number | null }[];
    return { serverNow, rows };
  }
  return {
    groupedCounts,
    list({ assistantId, status, kind, cursor, limit }: RpcInput<'inboxList'>) {
      const serverNow = wake();
      const filter = { assistantId: assistantId ?? null, status, kind: kind ?? null };
      const pos = cursor && parseCursor(cursor, filter);
      const where = ['status=?'];
      const args: (string | number)[] = [status];
      if (assistantId) { where.push('assistant_id=?'); args.push(assistantId); }
      if (kind) { where.push('kind=?'); args.push(kind); }
      if (pos) {
        where.push('(importance<? OR (importance=? AND (updated_at<? OR (updated_at=? AND id>?))))');
        args.push(pos.importance, pos.importance, pos.updatedAt, pos.updatedAt, pos.id);
      }
      const items = db.prepare(`SELECT ${columns} FROM assistant_inbox_items WHERE ${where.join(' AND ')}
        ORDER BY importance DESC, updated_at DESC, id ASC LIMIT ?`).all(...args, limit + 1).map(decode);
      let nextCursor = null;
      if (items.length > limit) {
        items.pop();
        const { importance, updatedAt, id } = items[limit - 1];
        nextCursor = Buffer.from(JSON.stringify({ ...filter, importance, updatedAt, id })).toString('base64url');
      }
      const { nextWakeAt } = db.prepare(`SELECT min(snoozed_until) AS nextWakeAt FROM assistant_inbox_items
        WHERE status='snoozed'`).get() as { nextWakeAt: number | null };
      return { items, nextCursor, serverNow, nextWakeAt };
    },
    get({ itemId }: RpcInput<'inboxGet'>) { wake(); return readInboxItem(db, itemId); },
    counts({ assistantIds }: RpcInput<'inboxCounts'>) {
      const { serverNow, rows } = groupedCounts();
      const requested = assistantIds && new Set(assistantIds);
      const byAssistant: Record<string, { open: number; urgent: number }> =
        Object.fromEntries((assistantIds ?? []).map(id => [id, { open: 0, urgent: 0 }]));
      let open = 0, urgent = 0, nextWakeAt: number | null = null;
      for (const row of rows) {
        open += row.open;
        urgent += row.urgent;
        if (!requested || requested.has(row.id)) byAssistant[row.id] = { open: row.open, urgent: row.urgent };
        if (row.wake !== null) nextWakeAt = Math.min(nextWakeAt ?? row.wake, row.wake);
      }
      return { open, urgent, byAssistant, serverNow, nextWakeAt };
    },
    bulkResolve({ assistantId, limit = 200 }: RpcInput<'inboxBulkResolve'>) {
      const now = wake();
      const resolvedCount = transaction(() => {
        const where = ["status='open'", "importance<>'urgent'"];
        const args: (string | number)[] = [];
        if (assistantId) { where.push('assistant_id=?'); args.push(assistantId); }
        const rows = db.prepare(`SELECT id FROM assistant_inbox_items WHERE ${where.join(' AND ')}
          ORDER BY updated_at DESC,id LIMIT ?`).all(...args, limit) as { id: string }[];
        if (!rows.length) return 0;
        const update = db.prepare(`UPDATE assistant_inbox_items SET status='resolved',snoozed_until=NULL,
          updated_at=?,revision=revision+1 WHERE id=? AND status='open' AND importance<>'urgent'`);
        let count = 0;
        for (const row of rows) count += update.run(now, row.id).changes;
        return count;
      });
      if (resolvedCount) refresh();
      return { resolvedCount };
    },
    setState(input: RpcInput<'inboxSetState'>) {
      const now = wake();
      const item = transaction(() => {
        const current = readInboxItem(db, input.itemId);
        const status = input.action === 'snooze' ? 'snoozed' : input.action === 'resolve' ? 'resolved' : 'open';
        const until = input.action === 'snooze' ? input.until : null;
        if (until !== null && (until <= now || until > now + 90 * 86400000)) throw new WatchFault('INVALID_CONFIG');
        if (current.status === status && current.snoozedUntil === until) return current;
        if (current.revision !== input.expectedRevision || (input.action === 'unsnooze' && current.status !== 'snoozed'))
          throw new WatchFault('CONFLICT');
        db.prepare(`UPDATE assistant_inbox_items SET status=?, snoozed_until=?, updated_at=?, revision=revision+1
          WHERE id=?`).run(status, until, now, current.id);
        return readInboxItem(db, current.id);
      });
      refresh();
      return item;
    },
  };
}
