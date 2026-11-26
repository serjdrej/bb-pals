import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Database } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import type { RpcData, RpcInput } from './rpc.ts';
import { classifyThreadRole } from './thread-roles.ts';

export function handoffService(bb: BbPluginApi, db: Database, knownWork: (threadId: string) => boolean) {
  const root = db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?');
  const interview = db.prepare('SELECT 1 FROM assistant_interviews WHERE thread_id=?');

  async function eligibility({ threadIds }: RpcInput<'handoffEligibility'>): Promise<RpcData<'handoffEligibility'>> {
    const ids = [...new Set(threadIds)];
    const query = { threadIds: ids, includeHidden: true, limit: 200 };
    try {
      const active = await bb.sdk.threads.list({ ...query, archived: false });
      const found = new Set(active.map(thread => thread.id));
      const missing = ids.filter(id => !found.has(id));
      const archived = missing.length ? await bb.sdk.threads.list({ ...query, threadIds: missing, archived: true }) : [];
      const visible = new Map([...active, ...archived]
        .filter(thread => thread.visibility === 'visible' && thread.deletedAt == null)
        .map(thread => [thread.id, thread]));
      const pluginIds = ids.filter(id => visible.get(id)?.originPluginId === bb.pluginId);
      const { threads } = pluginIds.length
        ? await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: pluginIds }) : { threads: [] };
      const metadata = new Map(threads.map(item => [item.threadId, item.metadata]));

      return { eligible: ids.map(threadId => {
        const thread = visible.get(threadId);
        if (!thread || root.get(threadId) || interview.get(threadId)) return { threadId, allowed: false };
        if (thread.originPluginId !== bb.pluginId) return { threadId, allowed: true };

        const pluginMetadata = metadata.get(threadId) ?? {};
        const { kind } = pluginMetadata;
        if (kind === 'assistant-root' || kind === 'assistant-architect') return { threadId, allowed: false };
        // Older plugin-owned roots can exist before profile reconciliation.
        const role = classifyThreadRole({ thread, pluginMetadata, pluginOrigin: true, knownWork: knownWork(threadId), historical: true });
        return { threadId, allowed: role.role !== 'legacy' };
      }) };
    } catch {
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить доступность исходных тредов.');
    }
  }

  return { eligibility };
}
