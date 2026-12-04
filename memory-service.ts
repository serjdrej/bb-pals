import type { Locale } from './i18n.ts';
import { randomUUID } from 'node:crypto';
import { buildInstructions } from './memory-context.ts';
import { WatchFault } from './automations-adapter.ts';
import type { Database, Invalidate, StoredProfile, Transaction } from './assistant-storage.ts';
import {
  maxMemoryBlocks, maxStateMemoryBlocks, maxStateMemoryChars, stateMemoryKeyPattern,
  type Blueprint, type MemoryBlock, type RpcInput,
} from './rpc.ts';

import { lastReport, resultLaunch, type Candidate } from './work-results.ts';
import { readInboxItem } from './inbox-service.ts';

type Seed = Extract<Blueprint, { outcome: 'new_assistant' }>['memory'][number];
const fields = `id, assistant_id AS assistantId, key, title, body, source, active, pinned,
  created_at AS createdAt, updated_at AS updatedAt, revision`;
function decode(row: unknown): MemoryBlock {
  if (!row) throw new WatchFault('NOT_FOUND');
  const block = row as MemoryBlock;
  return { ...block, active: Boolean(block.active), pinned: Boolean(block.pinned) };
}

export function memoryService(db: Database, transaction: Transaction, profile: (id: string) => StoredProfile, invalidate: Invalidate) {
  function snapshot(id: string, locale?: Locale) {
    const row = profile(id);
    const blocks: MemoryBlock[] = db.prepare(`SELECT ${fields} FROM assistant_memory_blocks WHERE assistant_id=?
      ORDER BY CASE WHEN source='assistant_state' THEN 1 ELSE 0 END, pinned DESC, updated_at DESC, id ASC`).all(id).map(decode);
    return { blocks, ...buildInstructions(row, blocks, locale) };
  }
  const byKey = db.prepare(`SELECT ${fields} FROM assistant_memory_blocks WHERE assistant_id=? AND key=?`);
  const byId = db.prepare(`SELECT ${fields} FROM assistant_memory_blocks WHERE assistant_id=? AND id=?`);
  function put(input: RpcInput<'memoryPut'>, source: MemoryBlock['source'], newId?: string, now = Date.now()) {
    const { assistantId, key, title, body, pinned, active } = input;
    profile(assistantId);
    const sameKey = byKey.get(assistantId, key);
    let previous: MemoryBlock | undefined;
    if ('blockId' in input) {
      previous = decode(byId.get(assistantId, input.blockId));
      if (previous.revision !== input.expectedRevision || (sameKey && decode(sameKey).id !== previous.id))
        throw new WatchFault('CONFLICT');
    } else if (sameKey) {
      previous = decode(sameKey);
      if (source === 'user' || previous.source !== 'assistant' || previous.pinned || previous.active)
        throw new WatchFault('CONFLICT');
    }
    const id = previous?.id ?? newId ?? randomUUID();
    if (previous) {
      if (previous.key === key && previous.title === title && previous.body === body && previous.pinned === pinned
        && previous.active === active && previous.source === source) return { block: previous, changed: false };
      db.prepare(`UPDATE assistant_memory_blocks SET key=?, title=?, body=?, pinned=?, active=?, source=?,
        updated_at=?, revision=revision+1 WHERE id=?`).run(key, title, body, +pinned, +active, source, now, id);
    } else {
      const count = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE source='assistant') AS suggestions
        FROM assistant_memory_blocks WHERE assistant_id=?`).get(assistantId) as { total: number; suggestions: number };
      if (count.total >= maxMemoryBlocks || (source === 'assistant' && count.suggestions >= 16))
        throw new WatchFault('LIMIT_REACHED');
      db.prepare(`INSERT INTO assistant_memory_blocks (id, assistant_id, key, title, body, source, pinned, active,
        created_at, updated_at, revision) VALUES (?,?,?,?,?,?,?,?,?,?,0)`).run(id, assistantId, key, title, body,
        source, +pinned, +active, now, now);
    }
    return { block: decode(byId.get(assistantId, id)), changed: true };
  }
  return {
    putForAdaptation(assistantId: string, block: Seed, previous: MemoryBlock | undefined, now: number) {
      return put(previous
        ? { assistantId, ...block, blockId: previous.id, expectedRevision: previous.revision }
        : { assistantId, ...block }, 'user', undefined, now).changed;
    },
    seedInTransaction(assistantId: string, blocks: Seed[]) {
      // SQLite breaks ties by ID. Assign sorted IDs so each pinned group keeps draft order.
      const ids = blocks.map(() => randomUUID()).sort(), now = Date.now();
      blocks.forEach((block, index) => put({ assistantId, ...block }, 'user', ids[index], now));
    },
    accept({ itemId, expectedItemRevision, reportId, candidateIndex }: RpcInput<'workMemoryAccept'>) {
      const accepted = transaction(() => {
        const item = readInboxItem(db, itemId);
        const launch = resultLaunch(db, itemId);
        if (item.kind !== 'work_result' || item.revision !== expectedItemRevision || !launch) throw new WatchFault('CONFLICT');
        const latest = lastReport(db, launch.request_id);
        if (!latest || latest.id !== reportId) throw new WatchFault('CONFLICT');
        const assistantId = launch.assistant_id;
        const previous = db.prepare('SELECT block_id FROM assistant_memory_accepts WHERE report_id=? AND candidate_index=?')
          .get(reportId, candidateIndex) as { block_id: string } | undefined;
        if (previous) return { assistantId, blockId: previous.block_id, alreadyAccepted: true };
        const candidate = (JSON.parse(latest.memory_json) as Candidate[])[candidateIndex];
        if (!candidate) throw new WatchFault('CONFLICT');
        if (byKey.get(assistantId, candidate.key)) throw new WatchFault('CONFLICT', 'Заметка с таким ключом уже есть в памяти.');
        const { block } = put({ assistantId, ...candidate, active: true, pinned: false }, 'user');
        db.prepare(`INSERT INTO assistant_memory_accepts(report_id,candidate_index,assistant_id,block_id,accepted_at)
          VALUES (?,?,?,?,?)`).run(reportId, candidateIndex, assistantId, block.id, Date.now());
        return { assistantId, blockId: block.id, alreadyAccepted: false };
      });
      const { assistantId, ...result } = accepted;
      invalidate(['memory', assistantId, 'work:' + itemId, 'attention']);
      return result;
    },
    context(id: string, locale?: Locale) {
      const { instructions, omittedActiveCount } = snapshot(id, locale);
      return { instructions, omittedActiveCount };
    },
    list({ assistantId }: RpcInput<'memoryList'>) {
      const { instructions, ...view } = snapshot(assistantId);
      return { ...view, maxBlocks: maxMemoryBlocks };
    },
    upsertState(assistantId: string, input: { key: string; title: string; body: string }) {
      const key = input.key.trim(), title = input.title.trim(), body = input.body.trim();
      if (!stateMemoryKeyPattern.test(key) || key.length > 64 || !title || title.length > 80 || !body || body.length > maxStateMemoryChars)
        throw new WatchFault('INVALID_CONFIG');
      profile(assistantId);
      const sameKey = byKey.get(assistantId, key);
      const previous = sameKey ? decode(sameKey) : undefined;
      if (previous && previous.source !== 'assistant_state') throw new WatchFault('CONFLICT');
      const stateRows = db.prepare(`SELECT id,body FROM assistant_memory_blocks WHERE assistant_id=? AND source='assistant_state'`)
        .all(assistantId) as { id: string; body: string }[];
      const stateCount = stateRows.length + (previous ? 0 : 1);
      const stateUsedChars = stateRows.reduce((total, row) =>
        total + (previous && row.id === previous.id ? body.length : row.body.length), 0) + (previous ? 0 : body.length);
      const total = (db.prepare('SELECT count(*) AS total FROM assistant_memory_blocks WHERE assistant_id=?')
        .get(assistantId) as { total: number }).total;
      if (stateCount > maxStateMemoryBlocks || stateUsedChars > maxStateMemoryChars || (!previous && total >= maxMemoryBlocks))
        throw new WatchFault('LIMIT_REACHED');
      if (previous) {
        if (previous.title === title && previous.body === body && previous.active && !previous.pinned)
          return { block: previous, changed: false, stateUsedChars };
        db.prepare(`UPDATE assistant_memory_blocks SET title=?, body=?, source='assistant_state', pinned=0, active=1,
          updated_at=?, revision=revision+1 WHERE id=?`).run(title, body, Date.now(), previous.id);
        return { block: decode(byId.get(assistantId, previous.id)), changed: true, stateUsedChars };
      }
      const id = randomUUID(), now = Date.now();
      db.prepare(`INSERT INTO assistant_memory_blocks (id, assistant_id, key, title, body, source, pinned, active,
        created_at, updated_at, revision) VALUES (?,?,?,?,?,'assistant_state',0,1,?,?,0)`)
        .run(id, assistantId, key, title, body, now, now);
      return { block: decode(byId.get(assistantId, id)), changed: true, stateUsedChars };
    },
    suggest(assistantId: string, note: { key: string; title: string; body: string }) {
      const result = put({ assistantId, ...note, pinned: false, active: false }, 'assistant');
      if (result.changed) invalidate(['memory', assistantId, 'attention']);
      return result;
    },
    put(input: RpcInput<'memoryPut'>) {
      const { block, changed } = transaction(() => put(input, 'user'));
      if (changed) invalidate(['memory', input.assistantId, 'attention']);
      return block;
    },
    remove({ assistantId, blockId, expectedRevision }: RpcInput<'memoryDelete'>) {
      transaction(() => {
        const block = decode(byId.get(assistantId, blockId));
        if (block.revision !== expectedRevision) throw new WatchFault('CONFLICT');
        db.prepare('DELETE FROM assistant_memory_blocks WHERE id=?').run(blockId);
      });
      invalidate(['memory', assistantId, 'attention']);
      return { deleted: true as const };
    },
    saveSop({ assistantId, expectedRevision, text }: RpcInput<'sopSave'>) {
      const saved = transaction(() => {
        const row = profile(assistantId);
        if (row.instructions_revision !== expectedRevision) throw new WatchFault('CONFLICT');
        if (row.instructions === text)
          return { instructions: text, revision: expectedRevision, updatedAt: row.instructions_updated_at };
        const now = Date.now();
        db.prepare(`UPDATE assistant_profiles SET instructions=?, instructions_revision=instructions_revision+1,
          instructions_updated_at=?, updated_at=? WHERE id=?`).run(text, now, now, assistantId);
        return { instructions: text, revision: expectedRevision + 1, updatedAt: now };
      });
      invalidate(['assistants', 'memory', assistantId]);
      return saved;
    },
  };
}
