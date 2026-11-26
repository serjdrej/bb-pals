import { randomUUID } from 'node:crypto';
import { WatchFault } from './automations-adapter.ts';
import type { Database, Invalidate, StoredProfile, Transaction } from './assistant-storage.ts';
import { maxMemoryBlocks, type Blueprint, type MemoryBlock, type RpcInput } from './rpc.ts';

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

// The caller supplies the same SQLite order for both the editor and configure.
export function buildInstructions(profile: Pick<StoredProfile, 'name' | 'instructions'>, blocks: (Seed & { id: string })[]) {
  const base = ['Твоё имя — ' + JSON.stringify(profile.name.slice(0, 80)) + '.', profile.instructions.slice(0, 3500)].filter(Boolean).join('\n\n');
  const includedIds: string[] = [];
  let memory = '', omittedActiveCount = 0;
  for (const block of blocks) {
    if (!block.active) continue;
    const { key, title, body } = block;
    const entry = (memory ? '\n' : '\n\nДанные памяти для справки:\n') + JSON.stringify({ key, title, body });
    if (memory.length + entry.length > 3000 || base.length + memory.length + entry.length > 8192) {
      omittedActiveCount++;
      continue;
    }
    memory += entry;
    includedIds.push(block.id);
  }
  return { instructions: base + memory, includedIds, usedPromptChars: memory.length, omittedActiveCount };
}

export function previewMemory(blueprint: Extract<Blueprint, { outcome: 'new_assistant' }>) {
  const blocks = blueprint.memory.map(block => ({ ...block, id: block.key })).sort((a, b) => +b.pinned - +a.pinned);
  const { includedIds, usedPromptChars, omittedActiveCount } = buildInstructions(blueprint.profile, blocks);
  return { includedKeys: includedIds, usedPromptChars, omittedActiveCount };
}

export function memoryService(db: Database, transaction: Transaction, profile: (id: string) => StoredProfile, invalidate: Invalidate) {
  function snapshot(id: string) {
    const row = profile(id);
    const blocks = db.prepare(`SELECT ${fields} FROM assistant_memory_blocks WHERE assistant_id=?
      ORDER BY pinned DESC, updated_at DESC, id ASC`).all(id).map(decode);
    return { blocks, ...buildInstructions(row, blocks) };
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
      invalidate(['memory', assistantId, 'work:' + itemId]);
      return result;
    },
    instructions: (id: string) => snapshot(id).instructions,
    list({ assistantId }: RpcInput<'memoryList'>) {
      const { instructions, ...view } = snapshot(assistantId);
      return { ...view, maxBlocks: maxMemoryBlocks };
    },
    suggest(assistantId: string, note: { key: string; title: string; body: string }) {
      return put({ assistantId, ...note, pinned: false, active: false }, 'assistant');
    },
    put(input: RpcInput<'memoryPut'>) {
      const { block, changed } = transaction(() => put(input, 'user'));
      if (changed) invalidate(['memory', input.assistantId]);
      return block;
    },
    remove({ assistantId, blockId, expectedRevision }: RpcInput<'memoryDelete'>) {
      transaction(() => {
        const block = decode(byId.get(assistantId, blockId));
        if (block.revision !== expectedRevision) throw new WatchFault('CONFLICT');
        db.prepare('DELETE FROM assistant_memory_blocks WHERE id=?').run(blockId);
      });
      invalidate(['memory', assistantId]);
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
