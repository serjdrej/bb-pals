import type { Database } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';

export type SaveMode = 'create' | 'update';

export function profileLifecycle(db: Database) {
  const unverifiedRoots = new Set<string>();
  const linked = db.prepare(`SELECT id FROM assistant_profiles
    WHERE root_thread_id IS NOT NULL AND (archived_at IS NULL OR archived_at=0)`);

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
    assertSave(row: { id: string; profile_revision?: number; instructions_revision?: number } | undefined, input: {
      mode?: SaveMode; expectedProfileRevision?: number; expectedInstructionsRevision?: number;
    }) {
      if (input.mode === 'create') {
        if (row) throw new WatchFault('CONFLICT', undefined, row.profile_revision ?? 0);
        return;
      }
      const updating = input.mode === 'update'
        || (input.mode === undefined && (input.expectedProfileRevision !== undefined || input.expectedInstructionsRevision !== undefined));
      if (updating && !row) throw new WatchFault('NOT_FOUND');
      if (input.expectedProfileRevision !== undefined && input.expectedProfileRevision !== (row?.profile_revision ?? 0))
        throw new WatchFault('CONFLICT', undefined, row?.profile_revision ?? 0);
      if (input.expectedInstructionsRevision !== undefined && input.expectedInstructionsRevision !== (row?.instructions_revision ?? 0))
        throw new WatchFault('CONFLICT', undefined, row?.instructions_revision ?? 0);
    },
  };
}
