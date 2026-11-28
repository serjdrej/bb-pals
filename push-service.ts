import { defaultServerLocale, guardText, serverTranslator } from './server-i18n.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database, StoredProfile } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import { readInboxItem } from './inbox-service.ts';
import type { InboxItem, RpcInput } from './rpc.ts';

export interface PushItem { itemId: string; revision: number }
type Profile = StoredProfile & {
  push_mode: RpcInput<'pushSettingsSave'>['mode']; push_timezone: string | null; push_quiet_start: number | null;
  push_quiet_end: number | null; push_daily_limit: number; push_revision: number;
};
const labels = { urgent: 'Срочно', blocked: 'Блокер', needs_decision: 'Нужно решение', failed: 'Сбой' };
type Reason = keyof typeof labels;
const channels = z.array(z.enum(['web','desktop','mobile']));
const pluginId = 'push-notifications';
const level = z.enum(['all','input-only','muted']);
const settings = z.object({ mobileEnabled: z.boolean(), desktopEnabled: z.boolean(), webEnabled: z.boolean(), defaultLevel: level });
type Delivery = { itemId: string; itemRevision: number; reason: Reason;
  state: 'sending' | 'sent' | 'not_delivered' | 'suppressed' | 'failed'; detail: string | null; at: number; channels_json: string };

function reasonFor(item: InboxItem, mode: Profile['push_mode']): Reason | null {
  if (mode === 'off') return null;
  if (item.kind !== 'work_result') return item.importance === 'urgent' ? 'urgent' : null;
  if (mode !== 'blocked_and_urgent') return null;
  const outcome = item.workOutcome;
  return outcome === 'blocked' || outcome === 'needs_decision' || outcome === 'failed' ? outcome : null;
}
function localTime(at: number, timezone: string | null) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone ?? undefined, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { day: [p.year, p.month, p.day].join('-'), minute: Number(p.hour) * 60 + Number(p.minute) };
}
const statusCode = (error: unknown) => (error as { status?: number } | null)?.status;
const inQuietHours = (p: Profile, minute: number) => {
  const start = p.push_quiet_start, end = p.push_quiet_end;
  return start !== null && end !== null && (start < end ? minute >= start && minute < end : minute >= start || minute < end);
};

export function pushService(bb: BbPluginApi, db: Database, now = Date.now, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const queues = new Map<string, Promise<void>>();
  const pendingWatch = db.prepare(`SELECT item_id AS itemId, item_revision AS revision
    FROM assistant_watch_push_queue ORDER BY created_at, rowid`);
  const removeWatch = db.prepare('DELETE FROM assistant_watch_push_queue WHERE item_id=? AND item_revision=?');
  let draining = Promise.resolve();
  let disposed = false;
  function profile(id: string) {
    const p = db.prepare('SELECT * FROM assistant_profiles WHERE id=?').get(id) as Profile | undefined;
    if (!p) throw new WatchFault('NOT_FOUND');
    return p;
  }
  const invalidate = (id: string) => bb.rpc.experimental_invalidate(['push', id]);
  const sent = (id: string, day: string, includeUnconfirmed = false) => (db.prepare(`SELECT
    (SELECT count(*) FROM assistant_push_deliveries WHERE assistant_id=? AND local_day=? AND
      (state='sent' OR (? AND state='sending'))) +
    (SELECT count(*) FROM assistant_decisions WHERE assistant_id=? AND action='approval'
      AND json_extract(metadata_json,'$.push.day')=? AND (json_extract(metadata_json,'$.push.state')='sent' OR
      (? AND json_extract(metadata_json,'$.push.state') IN ('sending','uncertain')))) AS n`)
    .get(id, day, Number(includeUnconfirmed), id, day, Number(includeUnconfirmed)) as { n: number }).n;
  async function enqueue(owner: string, deliver: () => Promise<void>) {
    const task = (queues.get(owner) ?? Promise.resolve()).then(async () => {
      if (!disposed) await deliver();
    }).catch(() => bb.log.debug('Не удалось обработать push.'));
    queues.set(owner, task);
    await task;
    if (queues.get(owner) === task) queues.delete(owner);
  }
  async function getSettings() {
    const r = await bb.sdk.plugins.getSettings({ pluginId, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw Error('settings unavailable');
    return settings.parse(r.values);
  }
  async function platformNotified(threadId: string) {
    try {
      const [s, levels] = await Promise.all([getSettings(), bb.sdk.plugins.callRpc({ pluginId, method: 'threadNotifications.list',
        input: { threadIds: [threadId] }, signal: AbortSignal.timeout(5000),
        outputSchema: z.object({ threads: z.record(z.string(), z.object({ own: z.enum(['inherit', ...level.options]),
          ancestorCap: level.nullable() })) }) })]);
      const { own, ancestorCap } = levels.threads[threadId];
      return (s.mobileEnabled || s.webEnabled || s.desktopEnabled) && ancestorCap !== 'muted'
        && (own === 'inherit' ? s.defaultLevel : own) !== 'muted';
    } catch { return false; }
  }
  function send(title: string, body: string, threadId?: string) {
    return bb.sdk.plugins.callRpc({ pluginId, method: 'notifications.send',
      input: { title: title.slice(0, 80), body: body.slice(0, 180), ...(threadId && { threadId }) },
      outputSchema: z.object({ ok: z.literal(true), channels }), signal: AbortSignal.timeout(10000) });
  }
  async function deliver({ itemId, revision }: PushItem) {
    const item = readInboxItem(db, itemId);
    const p = profile(item.assistantId);
    const reason = reasonFor(item, p.push_mode);
    if (!reason || item.status !== 'open' || item.revision !== revision) return;
    const at = now(), { day, minute } = localTime(at, p.push_timezone);
    const claim = db.prepare(`INSERT INTO assistant_push_deliveries(item_id,item_revision,assistant_id,reason,state,local_day,created_at,updated_at)
      VALUES (?,?,?,?,'sending',?,?,?) ON CONFLICT DO NOTHING`).run(itemId, revision, p.id, reason, day, at, at);
    if (!claim.changes) return;
    let state: Delivery['state'] = 'suppressed', detail: string | null = null, reached: z.infer<typeof channels> = [];
    let dispatching = false;
    try {
      if (p.root_thread_id && (await bb.sdk.threads.get({ threadId: p.root_thread_id, signal: AbortSignal.timeout(5000) })).archivedAt != null)
        detail = 'archived';
      else if (inQuietHours(p, minute)) detail = 'quiet_hours';
      // Inbox delivery has already reserved its own sending row.
      else if (sent(p.id, day, true) > p.push_daily_limit) detail = 'daily_limit';
      else if (reason === 'failed' && await platformNotified(item.workThreadId!)) detail = 'platform_notified';
      else {
        if (disposed) return;
        const current = readInboxItem(db, itemId);
        if (current.revision !== revision || current.status !== 'open' || profile(p.id).push_revision !== p.push_revision) detail = 'changed';
        else {
          dispatching = true;
          reached = (await send(p.name + ': ' + text(labels[reason]), item.title, item.kind === 'work_result' ? item.workThreadId! : undefined)).channels;
          state = reached.length ? 'sent' : 'not_delivered';
        }
      }
    } catch (error) {
      state = 'failed';
      const status = dispatching ? statusCode(error) : undefined;
      detail = status === 503 ? 'plugin_disabled' : status === 404 ? 'plugin_missing'
        : dispatching && (status === undefined || status >= 500) ? 'interrupted' : 'error';
    }
    if (disposed) return;
    db.prepare(`UPDATE assistant_push_deliveries SET state=?,detail=?,channels_json=?,updated_at=?
      WHERE item_id=? AND item_revision=? AND state='sending'`).run(state, detail, JSON.stringify(reached), now(), itemId, revision);
    invalidate(p.id);
  }
  async function evaluate(items: PushItem[], onEvaluated?: (item: PushItem) => void) {
    // Serialize each assistant's quota check through the delivery receipt, including concurrent trigger sources.
    await Promise.all(items.map(async item => {
      try {
        const owner = readInboxItem(db, item.itemId).assistantId;
        await enqueue(owner, async () => {
          await deliver(item);
          onEvaluated?.(item);
        });
      } catch { bb.log.debug('Карточка push недоступна'); }
    }));
  }
  async function approval(approvalId: string) {
    const byId = db.prepare('SELECT assistant_id,decision_id,thread_id,title,status,expires_at FROM assistant_approvals WHERE id=?');
    type Approval = { assistant_id: string; decision_id: string; thread_id: string; title: string; status: string; expires_at: number };
    const owner = (byId.get(approvalId) as Approval | undefined)?.assistant_id;
    if (!owner) return;
    await enqueue(owner, async () => {
      const item = byId.get(approvalId) as Approval | undefined;
      if (!item || item.status !== 'pending' || item.expires_at <= now()) return;
      const p = profile(owner), { day, minute } = localTime(now(), p.push_timezone);
      if (p.push_mode === 'off' || inQuietHours(p, minute) || sent(owner, day, true) >= p.push_daily_limit) return;
      // Keep the quota reservation in the approval's decision, including across a lost push response.
      const claimed = db.prepare(`UPDATE assistant_decisions SET metadata_json=json_set(metadata_json,'$.push',json(?))
        WHERE id=? AND json_type(metadata_json,'$.push') IS NULL`).run(JSON.stringify({ day, state: 'sending' }), item.decision_id);
      if (!claimed.changes) return;
      bb.rpc.experimental_invalidate(['approvals']);
      let state: 'sent' | 'not_delivered' | 'uncertain';
      try {
        state = (await send(p.name + ': ' + text('Нужно одобрение'), item.title, item.thread_id)).channels.length ? 'sent' : 'not_delivered';
      } catch (error) {
        const status = statusCode(error);
        state = status !== undefined && status < 500 ? 'not_delivered' : 'uncertain';
      }
      if (disposed) return;
      db.prepare("UPDATE assistant_decisions SET metadata_json=json_set(metadata_json,'$.push.state',?) WHERE id=?")
        .run(state, item.decision_id);
      bb.rpc.experimental_invalidate(['approvals', 'decisions']);
      invalidate(owner);
    });
  }
  function recoverInterruptedSending(at: number, startup = false) {
    const owners = db.prepare(`UPDATE assistant_push_deliveries SET state='failed', detail='interrupted', updated_at=?
      WHERE state='sending' AND (updated_at<? OR (? AND EXISTS (
        SELECT 1 FROM assistant_watch_push_queue q
        WHERE q.item_id=assistant_push_deliveries.item_id AND q.item_revision=assistant_push_deliveries.item_revision
      ))) RETURNING assistant_id`).all(at, at - 120000, Number(startup)) as { assistant_id: string }[];
    for (const id of new Set(owners.map(row => row.assistant_id))) invalidate(id);
  }
  function drainWatchQueue() {
    draining = draining.then(async () => {
      if (disposed) return;
      await evaluate(pendingWatch.all() as unknown as PushItem[], item => {
        if (!disposed) removeWatch.run(item.itemId, item.revision);
      });
    }).catch(() => bb.log.warn('Не удалось обработать очередь уведомлений наблюдателя.'));
    return draining;
  }
  function saveInTransaction({ assistantId, expectedRevision, mode, quietHours, timezone, dailyLimit }: RpcInput<'pushSettingsSave'>) {
    profile(assistantId);
    const saved = db.prepare(`UPDATE assistant_profiles SET push_mode=?,push_quiet_start=?,push_quiet_end=?,push_timezone=?,
      push_daily_limit=?,push_revision=push_revision+1 WHERE id=? AND push_revision=?`)
      .run(mode, quietHours?.start ?? null, quietHours?.end ?? null, timezone, dailyLimit, assistantId, expectedRevision);
    if (!saved.changes) throw new WatchFault('CONFLICT');
    return { revision: expectedRevision + 1 };
  }
  function policy(assistantId: string) {
    const p = profile(assistantId);
    return { mode: p.push_mode, timezone: p.push_timezone, quietHours: p.push_quiet_start === null ? null
      : { start: p.push_quiet_start, end: p.push_quiet_end! }, dailyLimit: p.push_daily_limit, revision: p.push_revision };
  }
  const testing = new Set<string>();
  return { evaluate, approval, recoverInterruptedSending, drainWatchQueue,
    tripwire: (threadId: string, reason: string) => send(text('Сработала «растяжка» помощника'), guardText(getLocale(), reason), threadId),
    dispose: () => { disposed = true; },
    pushSettingsGet({ assistantId }: RpcInput<'pushSettingsGet'>) {
      const current = policy(assistantId);
      const rows = db.prepare(`SELECT item_id AS itemId,item_revision AS itemRevision,reason,state,detail,channels_json,updated_at AS at
        FROM assistant_push_deliveries WHERE assistant_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 10`).all(assistantId) as Delivery[];
      return { ...current, sentToday: sent(assistantId, localTime(now(), current.timezone).day),
        recent: rows.map(({ channels_json, ...row }) => ({ ...row, channels: channels.parse(JSON.parse(channels_json)) })) };
    },
    pushSettingsSave(input: RpcInput<'pushSettingsSave'>) {
      const saved = saveInTransaction(input);
      invalidate(input.assistantId);
      return saved;
    },
    saveInTransaction, policy,
    async pushStatus() {
      const [s, subs] = await Promise.allSettled([getSettings(), bb.sdk.plugins.callRpc({ pluginId,
        method: 'pushSubscriptions.list', input: {}, signal: AbortSignal.timeout(5000),
        outputSchema: z.object({ subscriptions: z.array(z.object({})) }) })]);
      const values = s.status === 'fulfilled' ? s.value : null;
      const codes = [s, subs].flatMap(r => r.status === 'rejected' && r.reason?.code !== 'unknown_method' ? [statusCode(r.reason)] : []);
      const plugin = codes.includes(503) ? 'disabled' as const : codes.includes(404) ? 'missing' as const :
        !values ? 'disabled' as const : subs.status === 'rejected' ? 'unavailable' as const : 'ready' as const;
      const enabled = !!values && plugin !== 'disabled' && plugin !== 'missing';
      const devices = subs.status === 'fulfilled' ? subs.value.subscriptions.length : null;
      const mobile = { enabled: enabled && values.mobileEnabled, devices };
      const web = { enabled: enabled && values.webEnabled }, desktop = { enabled: enabled && values.desktopEnabled };
      const reach = mobile.enabled && devices ? 'mobile' as const : web.enabled || desktop.enabled ? 'open_clients_only' as const : 'none' as const;
      const hints: ('enable_plugin'|'mobile_disabled'|'register_mobile'|'clients_only')[] = [];
      if (plugin === 'disabled' || plugin === 'missing') hints.push('enable_plugin');
      if (enabled && !mobile.enabled) hints.push('mobile_disabled');
      if (devices === 0) hints.push('register_mobile');
      if (reach === 'open_clients_only') hints.push('clients_only');
      return { plugin, channels: { mobile, web, desktop }, reach, hints };
    },
    async pushTest({ assistantId }: RpcInput<'pushTest'>) {
      const p = profile(assistantId), key = 'push-test:' + assistantId;
      if (testing.has(assistantId)) throw new WatchFault('LIMIT_REACHED');
      testing.add(assistantId);
      try {
        const previous = await bb.storage.kv.get<number>(key), at = now();
        if (previous != null && at - previous < 60000) throw new WatchFault('LIMIT_REACHED');
        await bb.storage.kv.set(key, at);
        try {
          const result = await send(text('Проверка уведомлений: {name}', { name: p.name }), '');
          bb.log.info('Проверка push ' + assistantId + ': ' + JSON.stringify(result.channels));
          return { channels: result.channels };
        } catch {
          bb.log.warn('Не удалось отправить проверку push ' + assistantId);
          throw new WatchFault('UNAVAILABLE', 'Не удалось отправить проверочное уведомление.');
        }
      } finally { testing.delete(assistantId); }
    },
  };
}
