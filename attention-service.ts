import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Database, Invalidate } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import type { inboxService } from './inbox-service.ts';
import type { AttentionCounts, AttentionSummary } from './rpc.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];

function counts(open: number, urgent: number, unreadRoots: number, pendingRoots: number): AttentionCounts {
  return {
    open, urgent, unreadRoots, pendingRoots, total: open + unreadRoots + pendingRoots,
    tone: urgent > 0 ? 'critical' : pendingRoots > 0 ? 'warning' : 'neutral',
  };
}

export function attentionService(bb: BbPluginApi, db: Database, inbox: Pick<ReturnType<typeof inboxService>, 'groupedCounts'>,
  invalidate: Invalidate, rootOwners: (threads: Thread[]) => Promise<Map<string, Thread>>) {
  const profiles = db.prepare('SELECT id, root_thread_id AS rootId FROM assistant_profiles');
  const bound = db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?');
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
    const owners = profiles.all() as { id: string; rootId: string | null }[];
    const ids = [...new Set(owners.flatMap(({ rootId }) => rootId ? [rootId] : []))];
    const roots = new Map<string, Thread>();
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
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить внимание в чатах.');
    }

    const { rows, serverNow } = inbox.groupedCounts();
    const incoming = new Map(rows.map(row => [row.id, row]));
    const entries: [string, AttentionCounts][] = [];
    let open = 0, urgent = 0, unreadRoots = 0, pendingRoots = 0, nextWakeAt: number | null = null;
    for (const { id, rootId } of profiles.all() as typeof owners) {
      const root = roots.get(id);
      const thread = root?.id === rootId ? root : undefined;
      if (thread?.archivedAt != null) continue;
      const row = incoming.get(id);
      const pending = Boolean(thread?.hasPendingInteraction);
      const unread = !pending && (thread?.latestAttentionAt ?? 0) > (thread?.lastReadAt ?? 0);
      const entry = counts(row?.open ?? 0, row?.urgent ?? 0, Number(unread), Number(pending));
      entries.push([id, entry]);
      open += entry.open;
      urgent += entry.urgent;
      unreadRoots += entry.unreadRoots;
      pendingRoots += entry.pendingRoots;
      if (row?.wake != null) nextWakeAt = Math.min(nextWakeAt ?? row.wake, row.wake);
    }
    return { ...counts(open, urgent, unreadRoots, pendingRoots), byAssistant: Object.fromEntries(entries), serverNow, nextWakeAt };
  };
}
