import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { panelPath, type Database, type Transaction } from './assistant-storage.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { eventFields, writeInboxItem, type InboxWrite } from './inbox-service.ts';
import type { memoryService } from './memory-service.ts';
import type { ThreadRoleInput, ThreadRole } from './thread-roles.ts';

export const toolNames = ['bb_assistants_inbox_upsert', 'bb_assistants_propose_thread', 'bb_assistants_memory_suggest'] as const;
type RoleOf = (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole;

export function registerAssistantTools(bb: BbPluginApi, db: Database, transaction: Transaction, roleOf: RoleOf,
  memory: ReturnType<typeof memoryService>) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS assistant_tool_writes (root TEXT NOT NULL, at INTEGER NOT NULL)');
  const localOwner = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  type WriteResult = { data: object; changed: boolean; tags: string[] };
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
      return JSON.stringify(output.data);
    } catch (error) {
      const f = ctx.signal.aborted ? new WatchFault('FORBIDDEN', 'Вызов отменён.') : error;
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure(f)) }] };
    }
  }
  function inbox(input: InboxWrite, now: number) {
    const { item, changed } = writeInboxItem(db, input, now);
    const path = 'inbox/item/' + encodeURIComponent(item.id) + (item.kind === 'launch_proposal' ? '/work' : '');
    return { data: { itemId: item.id, status: item.status, link: panelPath(bb.pluginId, path) },
      changed, tags: ['inbox', 'inbox-counts'] };
  }
  bb.agents.registerTool({
    name: toolNames[0], description: 'Сохранить факты и рекомендацию во входящих помощника.',
    parameters: z.strictObject(eventFields),
    execute: (params, ctx) => execute(ctx, (assistantId, now) => inbox({ ...params, assistantId, source: 'assistant', kind: 'event' }, now)),
  });
  bb.agents.registerTool({
    name: toolNames[1], description: 'Предложить пользователю запуск самостоятельного треда по обсуждённой задаче.',
    parameters: z.strictObject({ key: eventFields.key, title: eventFields.title, objective: eventFields.evidence,
      expectedResult: z.string().trim().min(1).max(800), sourceRef: eventFields.sourceRef }),
    execute: ({ objective, expectedResult, ...rest }, ctx) => execute(ctx, (assistantId, now) => inbox({
      ...rest, assistantId, source: 'assistant', kind: 'launch_proposal', evidence: objective, recommendation: expectedResult,
    }, now)),
  });
  bb.agents.registerTool({
    name: toolNames[2], description: 'Предложить заметку личной памяти на проверку пользователю.',
    parameters: z.strictObject({ key: z.string().trim().min(1).max(64), title: z.string().trim().min(1).max(80),
      body: z.string().min(1).max(1000) }),
    execute: (params, ctx) => execute(ctx, assistantId => {
      const { block, changed } = memory.suggest(assistantId, params);
      return { data: { blockId: block.id, revision: block.revision }, changed, tags: ['memory', assistantId] };
    }),
  });
}
