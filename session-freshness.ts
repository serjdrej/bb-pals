import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hashDto, readAutonomyReceipt, writeAutonomyReceipt, type Database, type Invalidate, type Transaction } from './assistant-storage.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { readAutonomy, readGlobalAutonomy } from './autonomy-service.ts';
import { effectiveLevel } from './autonomy-policy.ts';
import { recordDecision } from './decision-log.ts';
import { sessionTag, type Result, type RpcData, type RpcInput } from './rpc.ts';
import { autonomyToolNames, rootToolNames } from './work-roles.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type Status = RpcData<'sessionStatus'>;
type Apply = RpcData<'sessionApply'>;
type Mode = RpcInput<'sessionApply'>['mode'];
type Confirmation = 'thread_start' | 'release' | 'clear' | 'idle_reaper';
type Session = {
  root_thread_id: string; desired_digest: string | null; prepared_digest: string | null; confirmed_digest: string | null;
  status: Status['status']; prepared_at: number | null; pending_apply_at: number | null; idle_since: number | null;
  confirmed_by: Confirmation | null; last_applied_mode: Mode | null; last_active_at: number | null;
};

export function rootConfiguration(db: Database, assistantId: string,
  readMemory: (id: string) => { instructions: string; omittedActiveCount: number }) {
  const { state } = readAutonomy(db, assistantId);
  const autonomyLevel = effectiveLevel(state.level, state.trippedAt);
  const tools: string[] = rootToolNames.filter(name => autonomyLevel !== 'L0' || name !== rootToolNames[1]);
  tools.push(autonomyToolNames.status);
  if (autonomyLevel >= 'L2' && !readGlobalAutonomy(db).paused) tools.push(autonomyToolNames.launch);
  const memory = readMemory(assistantId);
  const skills: string[] = [];
  const configuration = { instructions: memory.instructions, tools, skills };
  return { configuration, autonomyLevel, omittedActiveCount: memory.omittedActiveCount,
    digest: hashDto({ v: 1, ...configuration, autonomyLevel }) };
}

export function sessionFreshness(bb: BbPluginApi, db: Database, transaction: Transaction, invalidate: Invalidate, {
  readMemory, confirmedRoot, withProfileOperation, now = Date.now,
}: {
  readMemory: Parameters<typeof rootConfiguration>[2]; confirmedRoot: (id: string) => Promise<Thread | null>;
  withProfileOperation: <T>(id: string, action: () => Promise<T>) => Promise<T>; now?: () => number;
}) {
  const desired = (id: string) => rootConfiguration(db, id, readMemory);
  const rootOf = db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?');
  const ownerOf = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  const rootId = (id: string) => (rootOf.get(id) as { root_thread_id: string | null } | undefined)?.root_thread_id ?? null;
  const read = db.prepare('SELECT * FROM assistant_root_sessions WHERE assistant_id=? AND root_thread_id=?');
  const session = (id: string, threadId: string | null) => threadId ? read.get(id, threadId) as Session | undefined : undefined;
  const state = db.prepare(`INSERT INTO assistant_root_sessions(assistant_id,root_thread_id,desired_digest,status,updated_at)
    VALUES (?,?,?,?,?) ON CONFLICT(assistant_id) DO UPDATE SET root_thread_id=excluded.root_thread_id,
    desired_digest=excluded.desired_digest,status=excluded.status,updated_at=excluded.updated_at,
    prepared_digest=NULL,prepared_at=NULL,confirmed_digest=NULL,confirmed_by=NULL,
    pending_apply_at=NULL,last_applied_mode=NULL,last_active_at=NULL,idle_since=NULL`);
  const pendingApproval = db.prepare("SELECT 1 FROM assistant_approvals WHERE assistant_id=? AND status='pending' LIMIT 1");
  const lifetime = new AbortController();
  const applyRequests = new Map<string, { hash: string; result: Promise<Apply> }>();
  // thread.active may precede configure on the same turn. The matching idle can confirm it in that case.
  const activeTurns = new Map<string, { reaped: boolean }>();
  let idleTimeoutMs = 0;
  let configRead: Promise<void> | undefined;
  let configCheckedAt: number | undefined;
  const notify = (id: string) => invalidate([sessionTag(id)]);

  function updateIdleTimeout() {
    if (configRead) return configRead;
    if (configCheckedAt !== undefined && now() - configCheckedAt < 60_000) return;
    configCheckedAt = now();
    configRead = Promise.resolve().then(async () => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
      const config = await bb.sdk.system.config({ signal });
      idleTimeoutMs = (config.generalSettings.idleProviderSessionTimeoutMinutes ?? 0) * 60_000;
    }).catch(() => { idleTimeoutMs = 0; }).finally(() => { configRead = undefined; });
    return configRead;
  }
  void updateIdleTimeout();
  bb.onDispose(() => { lifetime.abort(); activeTurns.clear(); });

  function statusOf(row: Session | undefined, digest: string): Status['status'] {
    if (row?.pending_apply_at != null) return 'applying';
    if (row?.confirmed_digest === digest) return 'fresh';
    if (row?.confirmed_digest || row?.status === 'stale' || (row?.desired_digest && row.desired_digest !== digest)) return 'stale';
    return 'unknown';
  }

  function rememberDesired(id: string, threadId: string, digest: string, changed = false) {
    const previous = session(id, threadId);
    if (!previous) state.run(id, threadId, digest, changed ? 'stale' : 'unknown', now());
    else {
      const status = statusOf(previous, digest);
      if (previous.desired_digest !== digest || previous.status !== status)
        db.prepare('UPDATE assistant_root_sessions SET desired_digest=?,status=?,updated_at=? WHERE assistant_id=?')
          .run(digest, status, now(), id);
    }
  }

  function changed(id: string) {
    const threadId = rootId(id);
    if (threadId) rememberDesired(id, threadId, desired(id).digest, true);
  }

  function prepare(id: string, threadId: string, digest: string) {
    if (rootId(id) !== threadId) return;
    try {
      const changed = transaction(() => {
        const previous = session(id, threadId);
        rememberDesired(id, threadId, digest);
        db.prepare('UPDATE assistant_root_sessions SET prepared_digest=?,prepared_at=?,updated_at=? WHERE assistant_id=?')
          .run(digest, now(), now(), id);
        return previous?.prepared_digest !== digest;
      });
      if (changed) notify(id);
    } catch { bb.log.warn('Не удалось записать конфигурацию корневой сессии.'); }
  }

  function onThread(thread: Thread, event: 'active' | 'idle' | 'other') {
    const owner = ownerOf.get(thread.id) as { id: string } | undefined;
    if (!owner) return;
    const id = owner.id;
    try {
      if (event !== 'other' && thread.archivedAt == null && thread.deletedAt == null) transaction(() => {
        const at = now(), digest = desired(id).digest;
        rememberDesired(id, thread.id, digest);
        const row = session(id, thread.id)!;
        if (event === 'active') {
          const reaped = idleTimeoutMs > 0 && row.idle_since !== null && at - row.idle_since >= idleTimeoutMs;
          activeTurns.set(thread.id, { reaped });
          db.prepare('UPDATE assistant_root_sessions SET last_active_at=?,idle_since=NULL WHERE assistant_id=?').run(at, id);
        }
        const turn = activeTurns.get(thread.id);
        if (turn && row.prepared_digest && row.prepared_at !== null &&
          (row.pending_apply_at === null || row.prepared_at >= row.pending_apply_at)) {
          const reason = row.pending_apply_at !== null && row.last_applied_mode ? row.last_applied_mode
            : turn.reaped ? 'idle_reaper' : 'thread_start';
          db.prepare(`UPDATE assistant_root_sessions SET confirmed_digest=prepared_digest,confirmed_by=?,prepared_at=NULL,
            pending_apply_at=NULL,status=?,updated_at=? WHERE assistant_id=?`)
            .run(reason, row.prepared_digest === digest ? 'fresh' : 'stale', at, id);
        }
        if (event === 'idle') {
          if (turn && row.pending_apply_at !== null && row.last_active_at !== null &&
            row.last_active_at >= row.pending_apply_at && row.prepared_at === null) {
            // The released runtime may have been reused by the provider. Offer clear again after the turn.
            const status = statusOf({ ...row, pending_apply_at: null, status: 'stale' }, digest);
            db.prepare(`UPDATE assistant_root_sessions SET pending_apply_at=NULL,status=?,updated_at=? WHERE assistant_id=?`)
              .run(status, at, id);
          }
          activeTurns.delete(thread.id);
          db.prepare('UPDATE assistant_root_sessions SET idle_since=coalesce(idle_since,?) WHERE assistant_id=?').run(at, id);
        }
      });
      if (event === 'other') activeTurns.delete(thread.id);
      if (event === 'idle') void updateIdleTimeout();
      notify(id);
    } catch { bb.log.warn('Не удалось сверить свежесть корневой сессии.'); }
  }
  bb.events.on('thread.active', ({ thread }) => onThread(thread, 'active'));
  bb.events.on('thread.idle', ({ thread }) => onThread(thread, 'idle'));
  bb.events.on('thread.failed', ({ thread }) => onThread(thread, 'other'));
  bb.events.on('thread.archived', ({ thread }) => onThread(thread, 'other'));
  bb.events.on('thread.unarchived', ({ thread }) => onThread(thread, 'other'));
  bb.events.on('thread.deleted', ({ thread }) => onThread(thread, 'other'));

  async function liveRoot(id: string) {
    const root = await confirmedRoot(id);
    if (!root) throw new WatchFault('NO_THREAD');
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
    const rows = await bb.sdk.threads.list({ threadIds: [root.id], archived: false, includeHidden: true, signal });
    const live = rows.find(row => row.id === root.id && row.archivedAt == null && row.deletedAt == null);
    if (!live || rootId(id) !== root.id) throw new WatchFault('TARGET_CHANGED', 'Корневой чат изменился.');
    return { ...live, queuedMessageCount: root.queuedMessageCount };
  }

  function blockedReason(id: string, root: Awaited<ReturnType<typeof liveRoot>>, status: Status['status']) {
    if (status === 'applying') return 'Изменения ожидают следующего сообщения.';
    if (root.status !== 'idle' || root.activity.activeBackgroundAgentCount || root.activity.activeBackgroundCommandCount ||
      root.activity.activeWorkflowCount) return 'Дождитесь, пока чат освободится.';
    if (root.queuedWork !== 'none' || root.queuedMessageCount > 0) return 'Сначала освободите очередь сообщений.';
    if (root.hasPendingInteraction || pendingApproval.get(id)) return 'Сначала завершите открытые формы и одобрения.';
  }

  function replay(requestId: string, hash: string) {
    const receipt = readAutonomyReceipt<Result<Apply>>(db, requestId, hash);
    if (!receipt) return;
    if (receipt.ok) return receipt.data;
    throw new WatchFault(receipt.code, receipt.message);
  }

  function apply(input: RpcInput<'sessionApply'>): Promise<Apply> {
    const { assistantId, expectedDigest, mode, confirm, requestId } = input;
    const hash = hashDto({ method: 'sessionApply', input });
    const current = applyRequests.get(requestId);
    if (current) {
      if (current.hash !== hash) throw new WatchFault('CONFLICT');
      return current.result;
    }
    const receipt = replay(requestId, hash);
    if (receipt) return Promise.resolve(receipt);
    if (mode === 'clear' && confirm !== true) throw new WatchFault('INVALID_CONFIG', 'Подтвердите сброс контекста.');
    const result = withProfileOperation(assistantId, async () => {
      const root = await liveRoot(assistantId);
      const at = now(), data = { status: 'applying', mode } as const;
      const before = transaction(() => {
        lifetime.signal.throwIfAborted();
        if (rootId(assistantId) !== root.id) throw new WatchFault('TARGET_CHANGED');
        const { digest } = desired(assistantId);
        if (digest !== expectedDigest) throw new WatchFault('CONFLICT', 'Настройки изменились. Обновите панель.');
        const prior = session(assistantId, root.id);
        const reason = blockedReason(assistantId, root, statusOf(prior, digest));
        if (reason) throw new WatchFault('BUSY', reason);
        rememberDesired(assistantId, root.id, digest);
        db.prepare(`UPDATE assistant_root_sessions SET status='applying',pending_apply_at=?,last_applied_mode=?,
          prepared_at=NULL,updated_at=? WHERE assistant_id=?`).run(at, mode, at, assistantId);
        writeAutonomyReceipt(db, requestId, hash, failure(new WatchFault('UNAVAILABLE',
          'Состояние применения неизвестно. Проверьте чат.')), at);
        return prior;
      });
      notify(assistantId);
      const updateReceipt = db.prepare('UPDATE assistant_autonomy_receipts SET result_json=? WHERE request_id=?');
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
        const args = { threadId: root.id, signal };
        const reply = mode === 'release' ? await bb.sdk.threads.stop(args) : await bb.sdk.threads.clearContext(args);
        if (!reply.ok) throw new WatchFault('UNAVAILABLE');
      } catch {
        lifetime.signal.throwIfAborted();
        const fault = new WatchFault('UNAVAILABLE', 'Не удалось подтвердить применение настроек.');
        transaction(() => {
          const row = session(assistantId, root.id);
          if (row?.pending_apply_at === at) {
            db.prepare(`UPDATE assistant_root_sessions SET status=?,last_applied_mode=?,pending_apply_at=NULL,
              updated_at=? WHERE assistant_id=?`)
              .run(statusOf({ ...row, status: before?.status ?? 'unknown', pending_apply_at: null }, desired(assistantId).digest),
                before?.last_applied_mode ?? null, now(), assistantId);
          }
          updateReceipt.run(JSON.stringify(failure(fault)), requestId);
        });
        notify(assistantId);
        throw fault;
      }
      lifetime.signal.throwIfAborted();
      transaction(() => {
        updateReceipt.run(JSON.stringify({ ok: true, data }), requestId);
        recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId, threadId: root.id, action: 'config_apply',
          policy: 'session_' + mode, outcome: 'allowed', reason: 'Настройки применятся при следующем сообщении.' }, now());
      });
      invalidate([sessionTag(assistantId), 'decisions']);
      return data;
    }).finally(() => { applyRequests.delete(requestId); });
    applyRequests.set(requestId, { hash, result });
    return result;
  }

  return {
    desired, changed, prepare, apply,
    async status({ assistantId }: RpcInput<'sessionStatus'>): Promise<Status> {
      desired(assistantId); // Validate the profile before making an SDK call.
      void updateIdleTimeout();
      let root: Awaited<ReturnType<typeof liveRoot>> | undefined;
      let reason: string | undefined;
      try { root = await liveRoot(assistantId); }
      catch (error) { reason = error instanceof WatchFault ? error.message : 'Не удалось проверить состояние чата.'; }
      lifetime.signal.throwIfAborted();
      const { digest, omittedActiveCount } = desired(assistantId);
      const threadId = rootId(assistantId);
      if (threadId) rememberDesired(assistantId, threadId, digest);
      const row = session(assistantId, threadId), status = statusOf(row, digest);
      if (root) reason = blockedReason(assistantId, root, status);
      return { status, desiredDigest: digest, confirmedDigest: row?.confirmed_digest ?? null, preparedDigest: row?.prepared_digest ?? null,
        omittedActiveCount, canRelease: !reason, canClear: !reason, ...(reason ? { blockedReason: reason } : {}),
        presumedByIdleReaper: status === 'fresh' && row?.confirmed_by === 'idle_reaper' };
    },
  };
}
