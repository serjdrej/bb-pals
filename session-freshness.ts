import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import type { Locale } from './i18n.ts';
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
  content_digest: string | null;
  status: Status['status']; prepared_at: number | null; pending_apply_at: number | null;
  confirmed_by: Confirmation | null; last_applied_mode: Mode | null; last_active_at: number | null;
};

export function rootConfiguration(db: Database, assistantId: string,
  readMemory: (id: string, locale?: Locale) => { instructions: string; omittedActiveCount: number }) {
  const { state } = readAutonomy(db, assistantId);
  const autonomyLevel = effectiveLevel(state.level, state.trippedAt);
  const tools: string[] = rootToolNames.filter(name => autonomyLevel !== 'L0' || name !== rootToolNames[1]);
  tools.push(autonomyToolNames.status);
  // Emergency Pause is enforced at runtime by the autonomy gate. Keeping it out of
  // the digest prevents a pause from stranding every L2/L3 session in 'stale'.
  if (autonomyLevel >= 'L2') tools.push(autonomyToolNames.launch);
  const memory = readMemory(assistantId);
  const skills: string[] = [];
  const configuration = { instructions: memory.instructions, tools, skills };
  return { configuration, autonomyLevel, omittedActiveCount: memory.omittedActiveCount,
    digest: hashDto({ v: 1, ...configuration, autonomyLevel }),
    contentDigest: hashDto({ instructions: memory.instructions, autonomyLevel }) };
}

export function sessionFreshness(bb: BbPluginApi, db: Database, transaction: Transaction, invalidate: Invalidate, {
  readMemory, confirmedRoot, withProfileOperation, now = Date.now,
}: {
  readMemory: Parameters<typeof rootConfiguration>[2]; confirmedRoot: (id: string) => Promise<Thread | null>;
  withProfileOperation: <T>(id: string, action: () => Promise<T>) => Promise<T>; now?: () => number;
}, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const desired = (id: string) => rootConfiguration(db, id, assistantId => readMemory(assistantId, getLocale()));
  const rootOf = db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?');
  const ownerOf = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  const rootId = (id: string) => (rootOf.get(id) as { root_thread_id: string | null } | undefined)?.root_thread_id ?? null;
  const read = db.prepare('SELECT * FROM assistant_root_sessions WHERE assistant_id=? AND root_thread_id=?');
  const session = (id: string, threadId: string | null) => threadId ? read.get(id, threadId) as Session | undefined : undefined;
  const state = db.prepare(`INSERT INTO assistant_root_sessions(assistant_id,root_thread_id,desired_digest,status,updated_at)
    VALUES (?,?,?,?,?) ON CONFLICT(assistant_id) DO UPDATE SET root_thread_id=excluded.root_thread_id,
    desired_digest=excluded.desired_digest,status=excluded.status,updated_at=excluded.updated_at,
    prepared_digest=NULL,prepared_at=NULL,confirmed_digest=NULL,confirmed_by=NULL,content_digest=NULL,
    pending_apply_at=NULL,last_applied_mode=NULL,last_active_at=NULL,idle_since=NULL`);
  const pendingApproval = db.prepare("SELECT 1 FROM assistant_approvals WHERE assistant_id=? AND status='pending' LIMIT 1");
  const lifetime = new AbortController();
  const applyRequests = new Map<string, { hash: string; result: Promise<Apply> }>();
  // Active can precede configure. Only launchRoot proves that a root is new.
  const activeTurns = new Set<string>();
  const newRoots = new Set<string>();
  const notify = (id: string) => invalidate([sessionTag(id)]);

  bb.onDispose(() => { lifetime.abort(); activeTurns.clear(); newRoots.clear(); });

  function confirmedDigest(row: Session | undefined) {
    return row?.confirmed_by === 'thread_start' || row?.confirmed_by === 'clear' ? row.confirmed_digest : null;
  }

  function statusOf(row: Session | undefined, digest: string): Status['status'] {
    if (row?.pending_apply_at != null) return row.last_applied_mode === 'clear' ? 'applying' : 'stale';
    if (confirmedDigest(row) === digest) return 'fresh';
    if (row?.confirmed_digest || row?.status === 'stale' || (row?.desired_digest && row.desired_digest !== digest)) return 'stale';
    return 'unknown';
  }

  function rememberDesired(id: string, threadId: string, target: { digest: string; contentDigest: string }, changed = false) {
    const previous = session(id, threadId);
    if (!previous) state.run(id, threadId, target.digest, changed ? 'stale' : 'unknown', now());
    else {
      // Soft protocol upgrade: a confirmed session whose digest drifted only because the
      // plugin's internal tool list or wrapper changed stays fresh while its user-visible
      // content (instructions and autonomy level) matches the confirmed content digest.
      const confirmed = confirmedDigest(previous);
      if (confirmed !== null && confirmed === target.digest && previous.pending_apply_at === null &&
        previous.content_digest === null) {
        db.prepare("UPDATE assistant_root_sessions SET content_digest=?,desired_digest=?,status='fresh',updated_at=? WHERE assistant_id=?")
          .run(target.contentDigest, target.digest, now(), id);
        return;
      }
      if (confirmed !== null && confirmed !== target.digest && previous.pending_apply_at === null &&
        previous.content_digest !== null && previous.content_digest === target.contentDigest) {
        db.prepare(`UPDATE assistant_root_sessions SET desired_digest=?,confirmed_digest=?,content_digest=?,
          status='fresh',updated_at=? WHERE assistant_id=?`)
          .run(target.digest, target.digest, target.contentDigest, now(), id);
        return;
      }
      const status = statusOf(previous, target.digest);
      if (previous.desired_digest !== target.digest || previous.status !== status)
        db.prepare('UPDATE assistant_root_sessions SET desired_digest=?,status=?,updated_at=? WHERE assistant_id=?')
          .run(target.digest, status, now(), id);
    }
  }

  function changed(id: string) {
    const threadId = rootId(id);
    if (threadId) rememberDesired(id, threadId, desired(id), true);
  }

  function prepare(id: string, threadId: string, target: { digest: string; contentDigest: string }) {
    if (rootId(id) !== threadId) return;
    try {
      const changed = transaction(() => {
        const previous = session(id, threadId);
        rememberDesired(id, threadId, target);
        db.prepare('UPDATE assistant_root_sessions SET prepared_digest=?,prepared_at=?,updated_at=? WHERE assistant_id=?')
          .run(target.digest, now(), now(), id);
        return previous?.prepared_digest !== target.digest;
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
        const at = now(), target = desired(id), digest = target.digest;
        rememberDesired(id, thread.id, target);
        const row = session(id, thread.id)!;
        if (event === 'active') {
          activeTurns.add(thread.id);
          db.prepare('UPDATE assistant_root_sessions SET last_active_at=? WHERE assistant_id=?').run(at, id);
        }
        const pendingClearAt = row.last_applied_mode === 'clear' ? row.pending_apply_at : null;
        if (activeTurns.has(thread.id) || (event === 'idle' && newRoots.has(thread.id))) {
          const firstTurn = newRoots.has(thread.id) && row.confirmed_digest === null && row.pending_apply_at === null;
          const preparedAfterClear = pendingClearAt !== null && row.prepared_at !== null && row.prepared_at >= pendingClearAt;
          if (row.prepared_digest && row.prepared_at !== null && (firstTurn || preparedAfterClear)) {
            // The confirmed configuration is the prepared one; its content digest is only
            // known when preparation still matches the desired configuration.
            db.prepare(`UPDATE assistant_root_sessions SET confirmed_digest=prepared_digest,confirmed_by=?,content_digest=?,
              prepared_at=NULL,pending_apply_at=NULL,status=?,updated_at=? WHERE assistant_id=?`)
              .run(firstTurn ? 'thread_start' : 'clear', row.prepared_digest === digest ? target.contentDigest : null,
                row.prepared_digest === digest ? 'fresh' : 'stale', at, id);
          } else if (event === 'idle' && pendingClearAt !== null && row.last_active_at !== null &&
            row.last_active_at >= pendingClearAt) {
            db.prepare(`UPDATE assistant_root_sessions SET pending_apply_at=NULL,confirmed_digest=NULL,confirmed_by=NULL,content_digest=NULL,
              status='stale',updated_at=? WHERE assistant_id=?`).run(at, id);
          }
        }
      });
      if (event !== 'active') {
        activeTurns.delete(thread.id);
        newRoots.delete(thread.id);
      }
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
    const rows = await bb.sdk.threads.list({ threadIds: [root.id], archived: false, includeHidden: true, limit: 1, signal });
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
    if (mode === 'release') throw new WatchFault('INVALID_CONFIG', 'На текущей версии BB обновление настроек требует сброса контекста.');
    const hash = hashDto({ method: 'sessionApply', input });
    const current = applyRequests.get(requestId);
    if (current) {
      if (current.hash !== hash) throw new WatchFault('CONFLICT');
      return current.result;
    }
    const receipt = replay(requestId, hash);
    if (receipt) return Promise.resolve(receipt);
    if (confirm !== true) throw new WatchFault('INVALID_CONFIG', 'Подтвердите сброс контекста.');
    const result = withProfileOperation(assistantId, async () => {
      const root = await liveRoot(assistantId);
      const at = now(), data = { status: 'applying', mode } as const;
      transaction(() => {
        lifetime.signal.throwIfAborted();
        if (rootId(assistantId) !== root.id) throw new WatchFault('TARGET_CHANGED');
        const { digest } = desired(assistantId);
        if (digest !== expectedDigest) throw new WatchFault('CONFLICT', 'Настройки изменились. Обновите панель.');
        const prior = session(assistantId, root.id);
        const reason = blockedReason(assistantId, root, statusOf(prior, digest));
        if (reason) throw new WatchFault('BUSY', reason);
        writeAutonomyReceipt(db, requestId, hash, failure(new WatchFault('UNAVAILABLE',
          'Состояние применения неизвестно. Проверьте чат.'), 'ru'), at);
      });
      const updateReceipt = db.prepare('UPDATE assistant_autonomy_receipts SET result_json=? WHERE request_id=?');
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
        const reply = await bb.sdk.threads.clearContext({ threadId: root.id, signal });
        if (!reply.ok) throw new WatchFault('UNAVAILABLE');
      } catch {
        lifetime.signal.throwIfAborted();
        const fault = new WatchFault('UNAVAILABLE', 'Не удалось подтвердить применение настроек.');
        updateReceipt.run(JSON.stringify(failure(fault, 'ru')), requestId);
        throw fault;
      }
      lifetime.signal.throwIfAborted();
      transaction(() => {
        if (rootId(assistantId) === root.id) {
          // Only configuration prepared after BB acknowledges the clear can confirm it.
          const appliedAt = now();
          rememberDesired(assistantId, root.id, desired(assistantId));
          db.prepare(`UPDATE assistant_root_sessions SET status='applying',pending_apply_at=?,last_applied_mode='clear',
            prepared_at=NULL,updated_at=? WHERE assistant_id=?`).run(appliedAt, appliedAt, assistantId);
        }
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
    newRoot: (threadId: string) => { newRoots.add(threadId); },
    async status({ assistantId }: RpcInput<'sessionStatus'>): Promise<Status> {
      desired(assistantId); // Validate the profile before making an SDK call.
      let root: Awaited<ReturnType<typeof liveRoot>> | undefined;
      let reason: string | undefined;
      try { root = await liveRoot(assistantId); }
      catch (error) { reason = error instanceof WatchFault ? error.message : 'Не удалось проверить состояние чата.'; }
      lifetime.signal.throwIfAborted();
      const { digest, contentDigest, omittedActiveCount } = desired(assistantId);
      const threadId = rootId(assistantId);
      if (threadId) rememberDesired(assistantId, threadId, { digest, contentDigest });
      const row = session(assistantId, threadId), status = statusOf(row, digest);
      if (root) reason = blockedReason(assistantId, root, status);
      return {
        status, desiredDigest: digest, confirmedDigest: confirmedDigest(row), preparedDigest: row?.prepared_digest ?? null,
        omittedActiveCount, canRelease: false, canClear: !reason, ...(reason ? { blockedReason: text(reason) } : {}),
        presumedByIdleReaper: false };
    },
  };
}
