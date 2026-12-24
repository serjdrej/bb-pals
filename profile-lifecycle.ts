import type { Database } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';

export type SaveMode = 'create' | 'update';

export function profileLifecycle(db: Database) {
  const unverifiedRoots = new Set<string>();
  const linked = db.prepare(`SELECT id FROM assistant_profiles
    WHERE root_thread_id IS NOT NULL AND archived_at IS NULL`);

  function seedUnverified() {
    unverifiedRoots.clear();
    for (const row of linked.all() as { id: string }[]) unverifiedRoots.add(row.id);
  }

  seedUnverified();

  return {
    unverifiedRoots,
    seedUnverified,
    markVerified(assistantId: string) { unverifiedRoots.delete(assistantId); },
    markVerifiedAll(ids: Iterable<string>) {
      for (const id of ids) unverifiedRoots.delete(id);
    },
    isUnverified(assistantId: string) { return unverifiedRoots.has(assistantId); },
    assertSave(row: { id: string } | undefined, input: {
      mode?: SaveMode; expectedProfileRevision?: number; expectedInstructionsRevision?: number;
    }) {
      if (input.mode === 'create') {
        if (row) throw new WatchFault('CONFLICT');
        return;
      }
      const updating = input.mode === 'update'
        || (input.mode === undefined && (input.expectedProfileRevision !== undefined || input.expectedInstructionsRevision !== undefined));
      if (updating && !row) throw new WatchFault('NOT_FOUND');
    },
  };
}
