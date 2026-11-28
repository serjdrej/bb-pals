import { defaultServerLocale } from './server-i18n.ts';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { panelPath, type Database, type Transaction } from './assistant-storage.ts';
import { effectiveLevel } from './autonomy-policy.ts';
import { readAutonomy } from './autonomy-service.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { eventFields, inboxTags, writeInboxItem, type InboxWrite } from './inbox-service.ts';
import type { memoryService } from './memory-service.ts';
import type { ThreadRoleInput, ThreadRole } from './thread-roles.ts';

import { rootToolNames } from './work-roles.ts';
export { toolNames } from './work-roles.ts';
import type { PushItem } from './push-service.ts';
type RoleOf = (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole;

export function registerAssistantTools(bb: BbPluginApi, db: Database, transaction: Transaction, roleOf: RoleOf,
  memory: ReturnType<typeof memoryService>, evaluate: (items: PushItem[]) => Promise<void>, getLocale = defaultServerLocale) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS assistant_tool_writes (root TEXT NOT NULL, at INTEGER NOT NULL)');
  const localOwner = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  type WriteResult = { data: object; changed: boolean; tags: string[]; push?: PushItem };
  async function execute(ctx: PluginAgentToolContext, write: (owner: string, now: number) => WriteResult) {
    try {
      const { threadId, projectId, signal } = ctx;
      signal.throwIfAborted();
      const owner = localOwner.get(threadId) as { id: string } | undefined;
      if (!owner) throw new WatchFault('FORBIDDEN');
      const [thread, namespace] = await Promise.all([
        bb.sdk.threads.get({ threadId, signal }),
        bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId], signal }),
      ]);
      if (thread.id !== threadId || thread.projectId !== projectId || thread.archivedAt != null) throw new WatchFault('FORBIDDEN');
      const metadata = namespace.threads.find(entry => entry.threadId === threadId)?.metadata ?? {};
      const output = transaction(() => {
        signal.throwIfAborted();
        const role = roleOf(thread, metadata, thread.originPluginId === bb.pluginId);
        if (role.role !== 'root' || role.assistantId !== owner.id) throw new WatchFault('FORBIDDEN');
        const now = Date.now();
        const result = write(owner.id, now);
        if (result.changed) {
          db.prepare('DELETE FROM assistant_tool_writes WHERE at<=?').run(now - 60000);
          const { n } = db.prepare('SELECT count(*) AS n FROM assistant_tool_writes WHERE root=?').get(threadId) as { n: number };
          if (n >= 30) throw new WatchFault('LIMIT_REACHED');
          db.prepare('INSERT INTO assistant_tool_writes VALUES (?,?)').run(threadId, now);
        }
        return result;
      });
      if (output.changed) bb.rpc.experimental_invalidate(output.tags);
      if (output.changed && output.push) void evaluate([output.push]);
      return JSON.stringify(output.data);
    } catch (error) {
      const f = ctx.signal.aborted ? new WatchFault('FORBIDDEN', 'Вызов отменён.') : error;
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure(f, getLocale())) }] };
    }
  }
  function inbox(input: InboxWrite, now: number) {
    const { item, changed } = writeInboxItem(db, input, now);
    const path = 'inbox/item/' + encodeURIComponent(item.id) + (item.kind === 'launch_proposal' ? '/work' : '');
    return { data: { itemId: item.id, status: item.status, link: panelPath(bb.pluginId, path) },
      push: item.kind === 'event' && item.importance === 'urgent' ? { itemId: item.id, revision: item.revision } : undefined,
      changed, tags: inboxTags };
  }
  bb.agents.registerTool({
    name: rootToolNames[0], description: 'Сохранить факты и рекомендацию во входящих помощника.',
    parameters: z.strictObject(eventFields),
    execute: (params, ctx) => execute(ctx, (assistantId, now) => inbox({ ...params, assistantId, source: 'assistant', kind: 'event' }, now)),
  });
  bb.agents.registerTool({
    name: rootToolNames[1], description: 'Предложить пользователю запуск самостоятельного треда по обсуждённой задаче.',
    parameters: z.strictObject({ key: eventFields.key, title: eventFields.title, objective: eventFields.evidence,
      expectedResult: z.string().trim().min(1).max(800), sourceRef: eventFields.sourceRef }),
    execute: ({ objective, expectedResult, ...rest }, ctx) => execute(ctx, (assistantId, now) => {
      const { state } = readAutonomy(db, assistantId);
      const kind = effectiveLevel(state.level, state.trippedAt) === 'L0' ? 'event' : 'launch_proposal';
      return inbox({ ...rest, assistantId, source: 'assistant', kind, evidence: objective, recommendation: expectedResult }, now);
    }),
  });
  bb.agents.registerTool({
    name: rootToolNames[2], description: 'Предложить заметку личной памяти на проверку пользователю.',
    parameters: z.strictObject({ key: z.string().trim().min(1).max(64), title: z.string().trim().min(1).max(80),
      body: z.string().min(1).max(1000) }),
    execute: (params, ctx) => execute(ctx, assistantId => {
      const { block, changed } = memory.suggest(assistantId, params);
      return { data: { blockId: block.id, revision: block.revision }, changed, tags: ['memory', assistantId] };
    }),
  });
}
