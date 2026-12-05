import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { WatchFault } from './automations-adapter.ts';
import { panelPath, type Database, type StoredProfile, type Transaction } from './assistant-storage.ts';
import { inboxTags, readInboxItem } from './inbox-service.ts';
import { preferences, type InboxItem, type RpcInput } from './rpc.ts';
import { classifyThreadRole } from './thread-roles.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type Launch = {
  result_item_id: string | null;
  request_id: string; assistant_id: string; inbox_item_id: string | null; kind: 'work-thread' | 'launched-thread';
  project_id: string; request_hash: string; state: 'reserved' | 'submitting' | 'linked' | 'failed'; thread_id: string | null;
  decision_id: string | null; updated_at: number;
};
export function spawnInputRejected(error: unknown) {
  const rejection = error as { status?: number; code?: string } | null;
  return rejection?.code === 'invalid_input' && (rejection.status === 400 || rejection.status === 422);
}

export function payloadHash(input: object) {
  const json = JSON.stringify(input, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(json).digest('hex');
}

export const manualLaunchGraceMs = 120_000;
export function workLaunchService(bb: BbPluginApi, db: Database, transaction: Transaction,
  profile: (id: string) => StoredProfile, checkAvailable: (id: string) => Promise<void>, onAutonomousLinked: (id: string) => void,
  now = Date.now, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const running = new Set<string>();
  const byRequest = (id: string) => db.prepare('SELECT * FROM assistant_work_launches WHERE request_id=?').get(id) as Launch | undefined;
  const byItem = (id: string) => db.prepare(`SELECT * FROM assistant_work_launches WHERE inbox_item_id=?
    ORDER BY (state='failed'), created_at DESC LIMIT 1`).get(id) as Launch | undefined;
  function ownedItem(owner: string, id?: string) {
    const item = id ? readInboxItem(db, id) : undefined;
    if (item && item.assistantId !== owner) throw new WatchFault('FORBIDDEN');
    return item;
  }
  function description(row: StoredProfile, item?: InboxItem) {
    const title = item?.title ?? row.name;
    const source = item?.sourceRef.kind === 'github' ? item.sourceRef.url : panelPath(bb.pluginId, row.id);
    const lines = [text('Цель: ') + (item?.kind === 'launch_proposal' ? item.evidence : title)];
    if (item?.kind === 'event') lines.push(text('Факты: ') + item.evidence);
    lines.push(text('Источник: ') + source, text('Ожидаемый результат: ') + (item?.recommendation || text('Уточните при отправке.')));
    if (item) lines.push(text('Карточка: ') + panelPath(bb.pluginId, 'inbox/item/' + encodeURIComponent(item.id)));
    return { initialPrompt: lines.join('\n\n'), title, preferences: preferences.parse(JSON.parse(row.preferences_json)) };
  }
  function linkInTransaction(requestId: string, threadId: string) {
    const launch = byRequest(requestId);
    if (!launch) throw new WatchFault('NOT_FOUND');
    if (launch.thread_id === threadId) return;
    if (launch.state !== 'submitting') throw new WatchFault('CONFLICT');
    if (launch.decision_id && !db.prepare("SELECT 1 FROM assistant_decisions WHERE id=? AND outcome='allowed' AND thread_id=?")
      .get(launch.decision_id, threadId)) throw new WatchFault('FORBIDDEN');
    const at = now();
    db.prepare(`UPDATE assistant_work_launches SET state='linked', observe_state='linked', thread_id=?, updated_at=? WHERE request_id=?`)
      .run(threadId, at, launch.request_id);
    if (launch.inbox_item_id) {
      const updated = db.prepare(`UPDATE assistant_inbox_items SET work_thread_id=?, updated_at=?, revision=revision+1,
        status=CASE WHEN kind='launch_proposal' THEN 'resolved' ELSE status END,
        snoozed_until=CASE WHEN kind='launch_proposal' THEN NULL ELSE snoozed_until END
        WHERE id=? AND assistant_id=? AND work_thread_id IS NULL`).run(threadId, at, launch.inbox_item_id, launch.assistant_id);
      if (!updated.changes) throw new WatchFault('CONFLICT');
    }
  }
  function link(launch: Launch, threadId: string) {
    transaction(() => linkInTransaction(launch.request_id, threadId));
    if (launch.decision_id) onAutonomousLinked(threadId);
    bb.rpc.experimental_invalidate(inboxTags);
  }
  async function reconcile(launch: Launch, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (launch.decision_id) {
      const admission = db.prepare("SELECT thread_id FROM assistant_decisions WHERE id=? AND outcome='allowed'")
        .get(launch.decision_id) as { thread_id: string | null } | undefined;
      if (!admission?.thread_id) return;
      const thread = await bb.sdk.threads.get({ threadId: admission.thread_id, ...(signal ? { signal } : {}) })
        .catch((error: unknown) => {
          if ((error as { status?: number })?.status === 404) return null;
          throw error;
        });
      if (!thread || thread.id !== admission.thread_id || thread.originPluginId !== bb.pluginId || thread.projectId !== launch.project_id ||
        thread.parentThreadId || thread.sourceThreadId || thread.lifecycleOwnerThreadId || thread.deletedAt != null) return;
      const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [thread.id], ...(signal ? { signal } : {}) });
      const meta = threads.find(row => row.threadId === thread.id)?.metadata;
      if (meta?.kind !== launch.kind || meta.requestId !== launch.request_id || meta.sourceAssistantId !== launch.assistant_id ||
        meta.decisionId !== launch.decision_id || meta.inboxItemId !== (launch.inbox_item_id ?? undefined)) return;
      signal?.throwIfAborted();
      link(launch, thread.id);
      return { outcome: 'linked' as const, threadId: thread.id };
    }
    const matches = new Set<string>();
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 200) {
        const page = await bb.sdk.threads.list({ archived, includeHidden: true, originPluginId: bb.pluginId, limit: 200, offset,
          ...(signal ? { signal } : {}) });
        if (!page.length) break;
        const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map(t => t.id),
          ...(signal ? { signal } : {}) });
        signal?.throwIfAborted();
        const metadata = new Map(threads.map(entry => [entry.threadId, entry.metadata]));
        for (const thread of page) {
          const meta = metadata.get(thread.id);
          if (!meta || thread.originPluginId !== bb.pluginId || thread.projectId !== launch.project_id ||
            thread.parentThreadId || thread.sourceThreadId || thread.lifecycleOwnerThreadId || thread.deletedAt != null ||
            meta.kind !== launch.kind || meta.requestId !== launch.request_id || meta.sourceAssistantId !== launch.assistant_id ||
            meta.inboxItemId !== (launch.inbox_item_id ?? undefined)) continue;
          const role = classifyThreadRole({ thread, pluginMetadata: meta, pluginOrigin: true, knownWork: false });
          if (role.role === 'work') matches.add(thread.id);
        }
        if (page.length < 200) break;
      }
    }
    signal?.throwIfAborted();
    if (matches.size === 0) return { outcome: 'absent' as const };
    if (matches.size !== 1) return { outcome: 'ambiguous' as const };
    const [id] = matches;
    link(launch, id);
    return { outcome: 'linked' as const, threadId: id };
  }
  const started = (thread: Thread, reused: boolean) => ({
    threadId: thread.id, reused, canSpawnChild: thread.canSpawnChild, visibility: thread.visibility,
  });
  async function reuse(threadId: string) {
    try { return started(await bb.sdk.threads.get({ threadId }), true); }
    catch { throw new WatchFault('UNAVAILABLE', 'Не удалось прочитать связанный тред.'); }
  }
  function lookup(input: RpcInput<'workStart'>, hash: string) {
    const item = ownedItem(input.assistantId, input.itemId);
    const exact = byRequest(input.requestId);
    if (exact && (exact.assistant_id !== input.assistantId || exact.inbox_item_id !== (input.itemId ?? null)
      || exact.request_hash !== hash)) throw new WatchFault('CONFLICT');
    const previous = (item && byItem(item.id)) ?? exact;
    return { item, previous, threadId: item?.workThreadId ?? previous?.thread_id };
  }
  async function linkedState(threadId: string, resultItemId: string | null, signal?: AbortSignal) {
    const base = { state: 'linked' as const, threadId, resultItemId };
    try {
      const thread = await bb.sdk.threads.get({ threadId, ...(signal ? { signal } : {}) });
      const availability = thread.deletedAt != null ? 'deleted' : thread.archivedAt != null ? 'archived' : 'active';
      return { ...base, availability, canSpawnChild: thread.canSpawnChild } as const;
    } catch (error) {
      const missing = (error as { status?: number })?.status === 404;
      return { ...base, availability: missing ? 'deleted' as const : 'unavailable' as const };
    }
  }
  async function stateAfterRace(launch: Launch, signal?: AbortSignal) {
    const current = byRequest(launch.request_id);
    if (current?.thread_id) return linkedState(current.thread_id, current.result_item_id ?? null, signal);
    if (current?.state === 'failed') return { state: 'failed' as const };
    if (current?.state === 'reserved') return { state: 'ready' as const };
    return { state: 'uncertain' as const };
  }
  return {
    linkInTransaction,
    isSubmitting: (requestId: string) => running.has(requestId),
    async prepare({ assistantId, itemId }: RpcInput<'workPrepare'>) {
      let item = ownedItem(assistantId, itemId);
      if (!item?.workThreadId && !(item && byItem(item.id)?.state === 'submitting')) {
        await checkAvailable(assistantId);
        item = ownedItem(assistantId, itemId);
      }
      return { requestId: randomUUID(), ...description(profile(assistantId), item),
        ...(item ? { itemRevision: item.revision } : {}), ...(item?.workThreadId ? { existingThreadId: item.workThreadId } : {}) };
    },
    async start(input: RpcInput<'workStart'>) {
      const hash = payloadHash(input.request);
      const first = lookup(input, hash);
      if (first.threadId) return reuse(first.threadId);
      await checkAvailable(input.assistantId);
      const reservation = transaction(() => {
        const { item, previous, threadId } = lookup(input, hash);
        if (threadId) return { threadId } as const;
        if (previous?.state === 'submitting')
          throw new WatchFault(running.has(previous.request_id) ? 'BUSY' : 'LAUNCH_UNCERTAIN');
        if (item && item.revision !== input.expectedItemRevision) throw new WatchFault('CONFLICT');
        if (previous?.state === 'reserved' && previous.decision_id) throw new WatchFault('BUSY');
        if (previous?.state === 'reserved' && previous.request_id !== input.requestId) {
          // Nothing has left SQLite. A fresh composer can replace a stranded reservation.
          db.prepare("UPDATE assistant_work_launches SET state='failed', updated_at=? WHERE request_id=?")
            .run(now(), previous.request_id);
        }
        const at = now(), title = item?.title ?? profile(input.assistantId).name;
        db.prepare(`INSERT INTO assistant_work_launches (request_id,assistant_id,inbox_item_id,kind,project_id,
          request_hash,state,created_at,updated_at) VALUES (?,?,?,?,?,?,'reserved',?,?)
          ON CONFLICT(request_id) DO UPDATE SET state='reserved',updated_at=excluded.updated_at
          WHERE state IN ('reserved','failed')`).run(input.requestId, input.assistantId, item?.id ?? null,
          item?.kind === 'event' ? 'work-thread' : 'launched-thread', input.request.projectId, hash, at, at);
        return { launch: byRequest(input.requestId)!, title } as const;
      });
      if (reservation.threadId !== undefined) return reuse(reservation.threadId);
      const { launch, title } = reservation;
      const submitted = db.prepare(`UPDATE assistant_work_launches SET state='submitting',updated_at=?
        WHERE request_id=? AND state='reserved'`).run(now(), launch.request_id);
      if (!submitted.changes) throw new WatchFault('CONFLICT');
      running.add(launch.request_id);
      bb.rpc.experimental_invalidate(['today']);
      let spawned: Thread | undefined;
      try {
        spawned = await bb.sdk.threads.spawn({ ...input.request, title, visibility: 'visible',
          pluginMetadata: { kind: launch.kind, sourceAssistantId: launch.assistant_id, requestId: launch.request_id,
            ...(launch.inbox_item_id ? { inboxItemId: launch.inbox_item_id } : {}) } });
        link(launch, spawned.id);
        return started(spawned, false);
      } catch (error) {
        if (!spawned && spawnInputRejected(error)) {
          db.prepare(`UPDATE assistant_work_launches SET state='failed', updated_at=?
            WHERE request_id=? AND state='submitting'`).run(now(), launch.request_id);
          throw new WatchFault('INVALID_CONFIG', 'BB отклонил параметры запуска.');
        }
        // A committed submitting record survives a lost ACK or process exit. Only reconciliation may link it.
        throw new WatchFault('LAUNCH_UNCERTAIN');
      } finally {
        running.delete(launch.request_id);
        if (!spawned || byRequest(launch.request_id)?.state !== 'linked') bb.rpc.experimental_invalidate(['today']);
      }
    },
    async recover(input: RpcInput<'workRecover'>, signal?: AbortSignal) {
      const item = 'itemId' in input ? readInboxItem(db, input.itemId) : undefined;
      const launch = 'requestId' in input ? byRequest(input.requestId)
        : item?.kind === 'work_result'
          ? db.prepare('SELECT * FROM assistant_work_launches WHERE result_item_id=?').get(input.itemId) as Launch | undefined
          : byItem(input.itemId);
      if (!launch) throw new WatchFault('NOT_FOUND');
      if (launch.decision_id) throw new WatchFault('FORBIDDEN', 'Восстановление автономного запуска выполняет autonomy-gate.');
      const linked = launch.thread_id ?? item?.workThreadId;
      if (linked) return linkedState(linked, launch.result_item_id ?? null, signal);
      if (launch.state === 'failed') return { state: 'failed' as const };
      if (launch.state === 'reserved') return { state: 'ready' as const };
      if (running.has(launch.request_id)) throw new WatchFault('BUSY');
      const fail = async () => {
        signal?.throwIfAborted();
        const at = now();
        const changed = db.prepare("UPDATE assistant_work_launches SET state='failed',updated_at=? WHERE request_id=? AND state='submitting'")
          .run(at, launch.request_id).changes;
        if (!changed) return stateAfterRace(launch, signal);
        bb.rpc.experimental_invalidate(['today', 'inbox']);
        return { state: 'failed' as const };
      };
      let outcome;
      try { outcome = await reconcile(launch, signal); }
      catch (error) {
        if (signal?.aborted) throw error;
        if (input.confirm) return fail();
        throw new WatchFault('LAUNCH_UNCERTAIN', 'Не удалось подтвердить отсутствие рабочего треда. Подтвердите завершение запуска.');
      }
      if (outcome?.outcome === 'linked') return linkedState(outcome.threadId, launch.result_item_id ?? null, signal);
      if (outcome?.outcome === 'absent') return fail();
      if (input.confirm) return fail();
      throw new WatchFault('LAUNCH_UNCERTAIN', 'Сверка нашла неоднозначное состояние рабочего треда. Подтвердите завершение запуска.');
    },
    async get(input: RpcInput<'workGet'>, signal?: AbortSignal) {
      const item = 'itemId' in input ? readInboxItem(db, input.itemId) : undefined;
      const launch = 'requestId' in input ? byRequest(input.requestId)
        : item?.kind === 'work_result'
          ? db.prepare('SELECT * FROM assistant_work_launches WHERE result_item_id=?').get(input.itemId) as Launch | undefined
          : byItem(input.itemId);
      const id = launch?.thread_id ?? item?.workThreadId;
      if (id) return linkedState(id, launch?.result_item_id ?? null, signal);
      if (!launch || launch.state === 'reserved') return { state: 'ready' as const };
      if (launch.state === 'failed') return { state: 'failed' as const };
      if (running.has(launch.request_id)) return { state: 'submitting' as const };
      let found;
      try { found = await reconcile(launch, signal); }
      catch (error) {
        if (signal?.aborted) throw error;
        if (launch.decision_id && error instanceof WatchFault && ['CONFLICT', 'FORBIDDEN'].includes(error.code))
          return { state: 'uncertain' as const };
        throw new WatchFault('UNAVAILABLE', 'Не удалось сверить журнал с тредами BB.');
      }
      if (found?.outcome === 'linked') return linkedState(found.threadId, launch.result_item_id ?? null, signal);
      if (!launch.decision_id && found?.outcome === 'absent') {
        if (now() - launch.updated_at >= manualLaunchGraceMs) {
          signal?.throwIfAborted();
          const at = now();
          const changed = db.prepare("UPDATE assistant_work_launches SET state='failed',updated_at=? WHERE request_id=? AND state='submitting'")
            .run(at, launch.request_id).changes;
          if (!changed) return stateAfterRace(launch, signal);
          bb.rpc.experimental_invalidate(['today', 'inbox']);
          return { state: 'failed' as const };
        }
      }
      return { state: 'uncertain' as const };
    },
  };
}
