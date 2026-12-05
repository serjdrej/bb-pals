import { hashDto, insertRoutineSeed, listRoutineSeeds, type Database, type StoredProfile, type StoredRoutine } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import type { Locale } from './i18n.ts';
import { buildInstructions } from './memory-context.ts';
import type { memoryService } from './memory-service.ts';
import type { pushService } from './push-service.ts';
import { assistantAvatar, maxMemoryBlocks, preferences, routineSpec,
  type AssistantUpdate, type MemoryBlock, type RpcData } from './rpc.ts';

type Profile = StoredProfile & { avatar_json: string | null };
type Result = Extract<RpcData<'blueprintApply'>, { outcome: 'update_assistant' }>;

function memoryContent({ key, title, body, pinned, active }: MemoryBlock) {
  return { key, title, body, pinned, active };
}

const same = (a: unknown, b: unknown) => hashDto(a) === hashDto(b);
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function architectTarget(db: Database, deps: {
  profile: (id: string) => StoredProfile;
  saveProfile: (id: string, profile: AssistantUpdate['profile']) => void;
  memory: ReturnType<typeof memoryService>;
  push: ReturnType<typeof pushService>;
}, getLocale: () => Locale) {
  const readRoutines = db.prepare(`SELECT id,kind,project_id,state,revision,desired_config_json
    FROM assistant_routines WHERE assistant_id=? ORDER BY id`);
  const updateSeed = db.prepare(`UPDATE assistant_routine_seeds SET definition_json=?,revision=revision+1,updated_at=?
    WHERE assistant_id=? AND id=? AND revision=?`);

  function snapshot(assistantId: string) {
    const row = deps.profile(assistantId) as Profile;
    const { revision: pushRevision, ...push } = deps.push.policy(assistantId);
    const { blocks: memory } = deps.memory.list({ assistantId });
    const seeds = listRoutineSeeds(db, assistantId).map(({ assistantId: _owner, ...seed }) => seed);
    const rows = readRoutines.all(assistantId) as Omit<StoredRoutine, 'assistant_id' | 'automation_id' | 'external_fingerprint'>[];
    const routines = rows.filter(row => !['deleted', 'detached'].includes(row.state)).map(row => {
      const spec = row.desired_config_json ? routineSpec.safeParse(JSON.parse(row.desired_config_json)).data : undefined;
      return { routineId: row.id, kind: row.kind, projectId: row.project_id || null, revision: row.revision, spec: spec ?? null };
    });
    const revisions = { profileRevision: row.profile_revision, instructionsRevision: row.instructions_revision, pushRevision };
    const digest = hashDto([assistantId, revisions, [...memory].sort(byId).map(block => [block.id, block.revision]),
      rows.map(row => [row.id, row.revision]), seeds.map(seed => [seed.seedId, seed.revision]).sort()]);
    const profile = { name: row.name, instructions: row.instructions, preferences: preferences.parse(JSON.parse(row.preferences_json)),
      avatar: row.avatar_json ? assistantAvatar.safeParse(JSON.parse(row.avatar_json)).data ?? null : null };
    return { row, profile, revisions, push, memory, seeds, routines, digest };
  }

  function changes(base: ReturnType<typeof snapshot>, proposal: AssistantUpdate) {
    const memory = proposal.memoryOps.map(op => {
      const previous = base.memory.find(block => block.key === op.block.key);
      return { ...op, previous, changed: !previous || previous.source !== 'user' || !same(memoryContent(previous), op.block) };
    });
    const seeds = proposal.seedOps.map(op => {
      const previous = base.seeds.find(seed => seed.seedId === op.seedId);
      return { ...op, previous, changed: !previous || !same(previous.seed, op.seed) };
    });
    const operationConflict = memory.some(op => (op.previous?.revision ?? null) !== op.expectedRevision) ||
      seeds.some(op => op.seedId !== null && op.previous?.revision !== op.expectedRevision) ||
      base.memory.length + memory.filter(op => !op.previous).length > maxMemoryBlocks ||
      base.seeds.length + seeds.filter(op => op.seedId === null).length > 8;
    return { memory, seeds, operationConflict };
  }

  function preview(base: ReturnType<typeof snapshot>, proposal: AssistantUpdate) {
    const { memory, seeds, operationConflict } = changes(base, proposal);
    const kept = base.memory.filter(block => !memory.some(op => op.changed && op.block.key === block.key));
    const edits = memory.filter(op => op.changed).map((op, index) => ({
      ...op.block, id: op.previous?.id ?? String(index).padStart(2, '0'), updatedAt: Number.MAX_SAFE_INTEGER - index,
    }));
    const context = [...kept, ...edits].sort((a, b) => +b.pinned - +a.pinned ||
      (a.updatedAt === b.updatedAt ? byId(a, b) : b.updatedAt - a.updatedAt));
    const { includedIds, usedPromptChars, omittedActiveCount } = buildInstructions(proposal.profile, context, getLocale());
    return {
      diff: {
        profile: { before: base.profile, after: proposal.profile }, push: { before: base.push, after: proposal.push },
        memory: memory.map(op => ({ before: op.previous ? memoryContent(op.previous) : null, after: op.block,
          currentRevision: op.previous?.revision ?? null })),
        seeds: seeds.map(op => ({ before: op.previous?.seed ?? null, after: op.seed, currentRevision: op.previous?.revision ?? null })),
        preservedMemory: base.memory.filter(block => !memory.some(op => op.block.key === block.key)).map(block => block.key),
        preservedSeeds: base.seeds.filter(seed => !seeds.some(op => op.seedId === seed.seedId)).map(({ seedId, seed }) => ({ seedId, seed })),
        preservedRoutines: base.routines.map(({ routineId, kind, spec }) => ({ routineId, kind, name: spec?.name ?? null })),
        operationConflict,
      },
      memoryBudget: { includedKeys: context.filter(block => includedIds.includes(block.id)).map(block => block.key),
        usedPromptChars, omittedActiveCount },
    };
  }

  function apply(base: ReturnType<typeof snapshot>, proposal: AssistantUpdate): Result {
    const { memory, seeds, operationConflict } = changes(base, proposal);
    if (operationConflict) throw new WatchFault('CONFLICT', 'Проверьте ревизии и лимиты памяти и заготовок.');
    const assistantId = base.row.id;
    deps.saveProfile(assistantId, proposal.profile);
    const now = Math.max(Date.now(), ...base.memory.map(block => block.updatedAt + 1));
    const changedMemoryKeys = memory.filter((op, index) =>
      deps.memory.putForAdaptation(assistantId, op.block, op.previous, now + memory.length - index))
      .map(op => op.block.key);
    const seedIds = seeds.filter(op => op.changed).map(({ seed, seedId, expectedRevision }) => {
      if (seedId === null) return insertRoutineSeed(db, assistantId, seed, now);
      if (!updateSeed.run(JSON.stringify(seed), now, assistantId, seedId, expectedRevision).changes)
        throw new WatchFault('CONFLICT');
      return seedId;
    });
    if (!same(base.push, proposal.push))
      deps.push.saveInTransaction({ assistantId, expectedRevision: base.revisions.pushRevision, ...proposal.push });
    db.prepare("UPDATE assistant_profiles SET onboarding_state='closed' WHERE id=? AND onboarding_state='offered'").run(assistantId);
    return { outcome: 'update_assistant', assistantId, profileRevision: deps.profile(assistantId).profile_revision, changedMemoryKeys, seedIds };
  }

  function catalog(base: ReturnType<typeof snapshot>, route: unknown, interviewId: string, revision: number, cursor?: string) {
    const size = 8;
    const signature = hashDto(['target', route, interviewId, revision, base.digest]);
    const entries = [
      ...base.memory.map(block => ({ kind: 'memory', blockId: block.id, revision: block.revision, block: memoryContent(block) })),
      ...base.routines.map(routine => ({ kind: 'routine', routine })),
      ...base.seeds.map(seed => ({ kind: 'seed', ...seed })),
    ];
    const offset = cursor ? Number(cursor.split('.')[1]) : 0;
    if (cursor && (cursor !== signature + '.' + offset || offset % size || offset >= entries.length))
      throw new WatchFault('INVALID_CONFIG', 'Контекст изменился. Откройте первую страницу.');
    return { assistantId: base.row.id, profile: base.profile, push: base.push, ...base.revisions,
      entries: entries.slice(offset, offset + size), nextAfter: offset + size < entries.length ? signature + '.' + (offset + size) : null };
  }

  return { snapshot, preview, apply, catalog };
}
