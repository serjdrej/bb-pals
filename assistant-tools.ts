import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { panelPath, type Database, type Invalidate, type Transaction } from './assistant-storage.ts';
import { effectiveLevel } from './autonomy-policy.ts';
import { readAutonomy, readGlobalAutonomy } from './autonomy-service.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { eventFields, inboxTags, readInboxItem, writeInboxItem, type InboxWrite } from './inbox-service.ts';
import type { memoryService } from './memory-service.ts';
import { maxStateMemoryBlocks, maxStateMemoryChars, stateMemoryKeyPattern, type GuardState, type InboxItem } from './rpc.ts';
import type { ThreadRoleInput, ThreadRole } from './thread-roles.ts';
import { cachedWorkPr, lastReport, resultLaunch, type Candidate, type WorkLaunch } from './work-results.ts';
import type { RoutineExternal } from './today-service.ts';
import { healthFromCheck, loadHealthRows, type CacheEntry, type RoutineCheck } from './routine-health.ts';
import { effectiveInboxStatus, effectiveOpenSql, effectiveSnoozedSql } from './inbox-status.ts';

import { rootToolNames } from './work-roles.ts';
export { toolNames } from './work-roles.ts';
import type { PushItem } from './push-service.ts';
type RoleOf = (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole;

export function registerAssistantTools(bb: BbPluginApi, db: Database, transaction: Transaction, roleOf: RoleOf,
  memory: ReturnType<typeof memoryService>, evaluate: (items: PushItem[]) => Promise<void>, getLocale = defaultServerLocale,
  cachedRoutine: (assistantId: string, routineId: string, row?: import('./routine-health.ts').HealthRow) => RoutineExternal | undefined = () => undefined,
  invalidate: Invalidate = tags => bb.rpc.experimental_invalidate(tags),
  cachedCheck: (assistantId: string, routineId: string, row?: import('./routine-health.ts').HealthRow) => RoutineCheck | undefined = () => undefined,
  cachedEntry: (assistantId: string, routineId: string, row?: import('./routine-health.ts').HealthRow) => CacheEntry | undefined = () => undefined) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS assistant_tool_writes (root TEXT NOT NULL, at INTEGER NOT NULL)');
  const text = serverTranslator(getLocale);
  const presentation = (pending: string, completed: string) => ({
    label: { pending: text(pending), completed: text(completed) }, icon: { glyph: 'Bot' as const },
  });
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
      if (output.changed) invalidate(output.tags);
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

  function selfStatus(assistantId: string) {
    const profile = db.prepare('SELECT name FROM assistant_profiles WHERE id=?').get(assistantId) as { name: string };
    const autonomy = readAutonomy(db, assistantId).state;
    const globalState = readGlobalAutonomy(db);
    const view = memory.list({ assistantId }, getLocale());
    const activeBlocks = view.blocks.filter(block => block.active);
    const stateBlocks = view.blocks.filter(block => block.source === 'assistant_state');
    const rows = loadHealthRows(db, { watch: text('Наблюдение'), routine: text('Рутина') })
      .filter(row => row.assistantId === assistantId);
    const routines = rows
      .map(row => {
        const check = cachedCheck(assistantId, row.routineId, row);
        const cached = cachedRoutine(assistantId, row.routineId, row);
        const entry = cachedEntry(assistantId, row.routineId, row);
        const actual = cached && cached !== 'unavailable' && cached !== 'missing' ? cached : null;
        const enabled = check?.externalEnabled ?? actual?.enabled ?? row.enabled === 1;
        const health = healthFromCheck(check ?? { routineId: row.routineId, hasSchedule: null, localEnabled: null,
          externalEnabled: null, configAligned: 'unchecked', checkedAt: null, checkDepth: 'none', lastOutcome: null,
          lastTick: row.lastTick, externalVersion: null, changedFields: [], executionDrift: null }, row.state, !!entry?.missing || cached === 'missing')
          ?? (check?.configAligned === 'unavailable' || cached === 'unavailable' ? 'UNAVAILABLE'
          : check?.configAligned === 'conflict' ? 'CONFLICT'
          : row.state === 'uncertain' ? 'ROUTINE_UNCERTAIN'
          : row.state === 'failed' ? 'UNBOUND' : null);
        return { id: row.routineId, kind: row.kind, name: actual?.name ?? row.name, enabled, state: row.state,
          health, lastRunStatus: check?.lastOutcome ?? actual?.lastRunStatus ?? null };
      });
    return {
      assistantId, name: profile.name, autonomyLevel: autonomy.level,
      effectiveLevel: effectiveLevel(autonomy.level, autonomy.trippedAt), tripped: autonomy.trippedAt !== null,
      paused: globalState.paused, allowedTellThreads: autonomy.allowedTellThreads,
      memory: {
        activeCount: activeBlocks.length, includedCount: view.includedIds.length,
        omittedActiveCount: view.omittedActiveCount, usedPromptChars: view.usedPromptChars, budgetChars: 3000,
        suggestedCount: view.blocks.filter(block => block.source === 'assistant' && !block.active).length,
        stateCount: stateBlocks.length, stateUsedChars: stateBlocks.reduce((total, block) => total + block.body.length, 0),
        stateMaxBlocks: maxStateMemoryBlocks, stateBudgetChars: maxStateMemoryChars,
      },
      routines,
    };
  }

  function listInbox(assistantId: string, input: { status?: InboxItem['status']; kind?: InboxItem['kind']; limit?: number }) {
    const status = input.status ?? 'open', limit = input.limit ?? 10, now = Date.now();
    const clauses = ['assistant_id=?'];
    const args: (string | number)[] = [assistantId];
    if (status === 'open') { clauses.push(effectiveOpenSql('assistant_inbox_items')); args.push(now); }
    else if (status === 'snoozed') { clauses.push(effectiveSnoozedSql('assistant_inbox_items')); args.push(now); }
    else { clauses.push('status=?'); args.push(status); }
    if (input.kind) { clauses.push('kind=?'); args.push(input.kind); }
    const ids = db.prepare(`SELECT id FROM assistant_inbox_items WHERE ${clauses.join(' AND ')}
      ORDER BY importance DESC,updated_at DESC,id ASC LIMIT ?`).all(...args, limit) as { id: string }[];
    const totalOpenCount = (db.prepare(`SELECT count(*) AS count FROM assistant_inbox_items
      WHERE assistant_id=? AND ${effectiveOpenSql('assistant_inbox_items')}`)
      .get(assistantId, now) as { count: number }).count;
    return { items: ids.map(({ id }) => {
      const item = readInboxItem(db, id);
      return { id: item.id, kind: item.kind, status: effectiveInboxStatus(item, now), importance: item.importance, title: item.title,
        evidence: item.evidence, recommendation: item.recommendation, workThreadId: item.workThreadId,
        workOutcome: item.workOutcome, updatedAt: item.updatedAt, revision: item.revision };
    }), totalOpenCount };
  }

  function workResult(assistantId: string, input: { itemId?: string; workThreadId?: string }) {
    if (!input.itemId && !input.workThreadId) throw new WatchFault('INVALID_CONFIG');
    let item: InboxItem | null = null;
    let launch: WorkLaunch | undefined;
    if (input.itemId) {
      item = readInboxItem(db, input.itemId);
      if (item.assistantId !== assistantId || item.kind !== 'work_result') throw new WatchFault('NOT_FOUND');
      launch = resultLaunch(db, item.id);
    }
    if (!launch && input.workThreadId) {
      launch = db.prepare('SELECT * FROM assistant_work_launches WHERE thread_id=? AND assistant_id=?')
        .get(input.workThreadId, assistantId) as WorkLaunch | undefined;
    }
    if (!launch || launch.assistant_id !== assistantId || (input.itemId && launch.result_item_id !== input.itemId)
      || (input.workThreadId && launch.thread_id !== input.workThreadId)) throw new WatchFault('NOT_FOUND');
    if (!item && launch.result_item_id) {
      const stored = readInboxItem(db, launch.result_item_id);
      if (stored.assistantId !== assistantId) throw new WatchFault('NOT_FOUND');
      item = stored;
    }
    const latest = lastReport(db, launch.request_id);
    return {
      itemId: item?.id ?? null, workThreadId: launch.thread_id, status: launch.observe_state,
      workOutcome: item?.workOutcome ?? null, title: item?.title ?? null,
      guardState: (launch.guard_state ?? (launch.autonomy_level ? 'unknown' : null)) as GuardState | null,
      pr: cachedWorkPr(launch.pr_json),
      latestReport: latest ? {
        id: latest.id, seq: latest.seq, status: latest.status, summary: latest.summary,
        artifacts: JSON.parse(latest.artifacts_json), followups: JSON.parse(latest.followups_json),
        memoryCandidates: JSON.parse(latest.memory_json) as Candidate[], createdAt: latest.created_at,
      } : null,
    };
  }

  bb.agents.registerTool({
    name: rootToolNames[0], description: text('Сохранить факты и рекомендацию во входящих помощника.'),
    presentation: presentation('Сохранение карточки во входящие…', 'Карточка сохранена во входящие'),
    parameters: z.strictObject(eventFields),
    execute: (params, ctx) => execute(ctx, (assistantId, now) => inbox({ ...params, assistantId, source: 'assistant', kind: 'event' }, now)),
  });
  bb.agents.registerTool({
    name: rootToolNames[1], description: text('Предложить пользователю запуск самостоятельного треда по обсуждённой задаче.'),
    presentation: presentation('Подготовка предложения запуска…', 'Предложение запуска сохранено'),
    parameters: z.strictObject({ key: eventFields.key, title: eventFields.title, objective: eventFields.evidence,
      expectedResult: z.string().trim().min(1).max(800), sourceRef: eventFields.sourceRef }),
    execute: ({ objective, expectedResult, ...rest }, ctx) => execute(ctx, (assistantId, now) => {
      const { state } = readAutonomy(db, assistantId);
      const kind = effectiveLevel(state.level, state.trippedAt) === 'L0' ? 'event' : 'launch_proposal';
      return inbox({ ...rest, assistantId, source: 'assistant', kind, evidence: objective, recommendation: expectedResult }, now);
    }),
  });
  bb.agents.registerTool({
    name: rootToolNames[2], description: text('Предложить заметку личной памяти на проверку пользователю.'),
    presentation: presentation('Сохранение предложения памяти…', 'Предложение памяти сохранено'),
    parameters: z.strictObject({ key: z.string().trim().min(1).max(64), title: z.string().trim().min(1).max(80),
      body: z.string().min(1).max(1000) }),
    execute: (params, ctx) => execute(ctx, assistantId => {
      const { block, changed } = memory.suggest(assistantId, params);
      return { data: { blockId: block.id, revision: block.revision }, changed, tags: ['memory', assistantId, 'attention'] };
    }),
  });
  bb.agents.registerTool({
    name: rootToolNames[3], description: text('Прочитать компактный статус помощника, его памяти и рутин.'),
    presentation: presentation('Чтение статуса помощника…', 'Статус помощника прочитан'),
    parameters: z.strictObject({}),
    execute: (_params, ctx) => execute(ctx, assistantId => ({ data: selfStatus(assistantId), changed: false, tags: [] })),
  });
  bb.agents.registerTool({
    name: rootToolNames[4], description: text('Прочитать компактный список карточек входящих помощника.'),
    presentation: presentation('Чтение входящих помощника…', 'Входящие помощника прочитаны'),
    parameters: z.strictObject({
      status: z.enum(['open', 'snoozed', 'resolved']).optional(),
      kind: z.enum(['event', 'launch_proposal', 'work_result']).optional(),
      limit: z.int().min(1).max(25).optional(),
    }),
    execute: (params, ctx) => execute(ctx, assistantId => ({ data: listInbox(assistantId, params), changed: false, tags: [] })),
  });
  bb.agents.registerTool({
    name: rootToolNames[5], description: text('Прочитать полный результат рабочего треда помощника.'),
    presentation: presentation('Чтение результата работы…', 'Результат работы прочитан'),
    parameters: z.strictObject({ itemId: z.string().trim().min(1).max(128).optional(), workThreadId: z.string().trim().min(1).max(128).optional() }),
    execute: (params, ctx) => execute(ctx, assistantId => ({ data: workResult(assistantId, params), changed: false, tags: [] })),
  });
  bb.agents.registerTool({
    name: rootToolNames[6], description: text('Сохранить краткое состояние помощника в выделенной памяти состояния.'),
    presentation: presentation('Сохранение памяти состояния…', 'Память состояния сохранена'),
    parameters: z.strictObject({
      key: z.string().trim().min(1).max(64).regex(stateMemoryKeyPattern),
      title: z.string().trim().min(1).max(80), body: z.string().trim().min(1).max(maxStateMemoryChars),
    }),
    execute: (params, ctx) => execute(ctx, assistantId => {
      const { block, changed, stateUsedChars } = memory.upsertState(assistantId, params);
      return { data: { blockId: block.id, revision: block.revision, key: block.key, stateUsedChars,
        stateBudgetChars: maxStateMemoryChars, changed },
        changed, tags: ['memory', assistantId] };
    }),
  });
}
