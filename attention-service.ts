import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { pendingApprovalSignals } from './approval-service.ts';
import type { Database, Invalidate } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import type { inboxService } from './inbox-service.ts';
import type { AttentionCounts, AttentionSummary } from './rpc.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];

function counts(open: number, urgent: number, unreadRoots: number, pendingRoots: number,
  pendingApprovals: number, tripped: number, overlap: number, suggestedMemory = 0, routineSeeds = 0): AttentionCounts {
  return {
    open, urgent, unreadRoots, pendingRoots, pendingApprovals, tripped, suggestedMemory, routineSeeds,
    total: open + unreadRoots + pendingRoots + pendingApprovals + tripped - overlap,
    tone: urgent || pendingApprovals ? 'critical' : pendingRoots || tripped ? 'warning' : 'neutral',
  };
}

export function attentionService(bb: BbPluginApi, db: Database, inbox: Pick<ReturnType<typeof inboxService>, 'groupedCounts'>,
  invalidate: Invalidate, rootOwners: (threads: Thread[]) => Promise<Map<string, Thread>>, now = Date.now) {
  const profiles = db.prepare('SELECT id,root_thread_id AS rootId,autonomy_tripped_at AS trippedAt FROM assistant_profiles');
  const bound = db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?');
  const openPrompts = db.prepare(`SELECT DISTINCT assistant_id AS assistantId,work_thread_id AS threadId
    FROM assistant_inbox_items WHERE kind='work_result' AND work_outcome='needs_input' AND status='open'`);
  const suggestedMemoryRows = db.prepare(`SELECT assistant_id AS assistantId,count(*) AS count FROM assistant_memory_blocks
    WHERE source='assistant' AND active=0 GROUP BY assistant_id`);
  const routineSeedRows = db.prepare('SELECT assistant_id AS assistantId,count(*) AS count FROM assistant_routine_seeds GROUP BY assistant_id');
  let timer: ReturnType<typeof setTimeout> | undefined;
  for (const event of ['thread.idle', 'thread.active', 'thread.failed', 'thread.archived', 'thread.unarchived',
    'thread.deleted', 'interaction.pending', 'experimental_thread.read'] as const) {
    bb.events.on(event, ({ thread }) => {
      if (!bound.get(thread.id) || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        invalidate(['attention']);
      }, 50);
    });
  }
  bb.onDispose(() => clearTimeout(timer));

  return async function summary(): Promise<AttentionSummary> {
    const owners = profiles.all() as { id: string; rootId: string | null; trippedAt: number | null }[];
    const ids = [...new Set(owners.flatMap(({ rootId }) => rootId ? [rootId] : []))];
    const roots = new Map<string, Thread>();
    let rootsUnavailable = false;
    try {
      for (let i = 0; i < ids.length; i += 200) {
        const query = { threadIds: ids.slice(i, i + 200), includeHidden: true, limit: 200 };
        const threads = await bb.sdk.threads.list({ ...query, archived: false });
        const returned = new Set(threads.map(thread => thread.id));
        const missing = query.threadIds.filter(id => !returned.has(id));
        // Archiving a profile archives its root in BB. Missing roots can also be deleted.
        if (missing.length) threads.push(...await bb.sdk.threads.list({ ...query, threadIds: missing, archived: true }));
        for (const [owner, thread] of await rootOwners(threads)) roots.set(owner, thread);
      }
    } catch {
      rootsUnavailable = true;
      roots.clear();
    }

    const { rows, serverNow } = inbox.groupedCounts();
    const pending = pendingApprovalSignals(db, now());
    const ownersNow = profiles.all() as typeof owners;
    const { paused } = readGlobalAutonomy(db);
    if (rootsUnavailable && !paused && !pending.length && !ownersNow.some(row => row.trippedAt !== null))
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить внимание в чатах.');
    const approvalCounts = new Map<string, number>();
    const overlaps = new Map<string, number>();
    const approvalThreads = new Map(pending.map(row => [row.threadId, row.assistantId]));
    for (const { assistantId } of pending) approvalCounts.set(assistantId, (approvalCounts.get(assistantId) ?? 0) + 1);
    // The work observer can also report the approval form as a generic pending input.
    for (const { assistantId, threadId } of openPrompts.all() as { assistantId: string; threadId: string }[]) {
      if (approvalThreads.get(threadId) === assistantId) overlaps.set(assistantId, (overlaps.get(assistantId) ?? 0) + 1);
    }
    const incoming = new Map(rows.map(row => [row.id, row]));
    const suggested = new Map((suggestedMemoryRows.all() as { assistantId: string; count: number }[]).map(row => [row.assistantId, row.count]));
    const seeds = new Map((routineSeedRows.all() as { assistantId: string; count: number }[]).map(row => [row.assistantId, row.count]));
    const entries: [string, AttentionCounts][] = [];
    let open = 0, urgent = 0, unreadRoots = 0, pendingRoots = 0, pendingApprovals = 0, tripped = 0, overlap = 0, suggestedMemory = 0, routineSeeds = 0;
    let nextWakeAt: number | null = null;
    for (const { id, rootId, trippedAt } of ownersNow) {
      const root = roots.get(id);
      const thread = root?.id === rootId ? root : undefined;
      const approvals = approvalCounts.get(id) ?? 0;
      const archived = thread?.archivedAt != null;
      if (archived && !approvals && trippedAt === null) continue;
      const row = archived ? undefined : incoming.get(id);
      const waits = !archived && Boolean(thread?.hasPendingInteraction);
      const unread = !archived && !waits && (thread?.latestAttentionAt ?? 0) > (thread?.lastReadAt ?? 0);
      const duplicate = archived ? 0 : overlaps.get(id) ?? 0;
      const entry = counts(row?.open ?? 0, row?.urgent ?? 0, Number(unread), Number(waits), approvals,
        Number(trippedAt !== null), duplicate, archived ? 0 : suggested.get(id) ?? 0, archived ? 0 : seeds.get(id) ?? 0);
      entries.push([id, entry]);
      open += entry.open;
      urgent += entry.urgent;
      unreadRoots += entry.unreadRoots;
      pendingRoots += entry.pendingRoots;
      pendingApprovals += entry.pendingApprovals;
      tripped += entry.tripped;
      overlap += duplicate;
      suggestedMemory += entry.suggestedMemory;
      routineSeeds += entry.routineSeeds;
      if (row?.wake != null) nextWakeAt = Math.min(nextWakeAt ?? row.wake, row.wake);
    }
    return { ...counts(open, urgent, unreadRoots, pendingRoots, pendingApprovals, tripped, overlap, suggestedMemory, routineSeeds),
      byAssistant: Object.fromEntries(entries), paused, serverNow, nextWakeAt };
  };
}
