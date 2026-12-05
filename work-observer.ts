import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database, Transaction } from './assistant-storage.ts';
import { inboxTags } from './inbox-service.ts';
import type { pushService } from './push-service.ts';
import { redactSecrets } from './automations-adapter.ts';
import { writeWorkResult, type WorkLaunch, type Outcome, type ObserveState } from './work-results.ts';

export const observerTiming = {
  IDLE_DEBOUNCE_MS: 20000, WAIT_DEBOUNCE_MS: 45000, FAIL_GRACE_MS: 15000,
  BUSY_RECHECK_MS: 60000, RECONCILE_EVERY_MS: 600000, START_IDLE_MS: 5000,
};
export type ObserverOptions = Partial<typeof observerTiming> & { now?: () => number };
type Signal = 'thread.active'|'thread.idle'|'thread.failed'|'thread.deleted'|'interaction.pending'|'turn.failed'|'reconcile';
type Phase = 'idle'|'wait'|'failure'|'busy';
type Deadline = { rev: number; due: number; phase: Phase };
type Snapshot = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];
const decisionOrNull = z.object({ requestId: z.string(), decision: z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('retry'), sendAt: z.number() }), z.object({ kind: z.literal('decline') }),
]) }).nullable();
function clean(value: string, max: number) {
  return redactSecrets(value).replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim().slice(0, max);
}

export function workObserver(bb: BbPluginApi, db: Database, transaction: Transaction, refresh: (id: string) => Promise<void>,
  push: Pick<ReturnType<typeof pushService>, 'evaluate' | 'recoverInterruptedSending'>, options: ObserverOptions = {},
  autonomy?: { check: (requestId: string, environmentId: string | null) => Promise<void>; slotReleased: () => void }, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const timing = { ...observerTiming, ...options }, now = options.now ?? Date.now;
  const unsettled = db.prepare("SELECT thread_id FROM assistant_work_launches WHERE state='linked' AND observe_state<>'gone' AND settled_at IS NULL");
  const archivedWork = new Set<string>();
  const queues = new Map<string, Promise<void>>();
  const timers = new Map<string, { deadline: Deadline; timer: ReturnType<typeof setTimeout> }>();
  const backoff = new Map<string, number>();
  const failures = new Map<string, { requestId?: string; message?: string }>();
  let disposed = false;
  const lookup = db.prepare("SELECT * FROM assistant_work_launches WHERE thread_id=? AND state='linked' AND observe_state<>'gone'");
  async function snapshot(threadId: string) {
    for (const archived of [false, true]) {
      const rows = await bb.sdk.threads.list({ threadIds: [threadId], includeHidden: true, archived, limit: 1 });
      const row = rows.find(row => row.id === threadId);
      if (row) return row;
    }
    try {
      const t = await bb.sdk.threads.get({ threadId });
      return t.deletedAt != null ? 'gone' : 'unavailable';
    } catch (error) { return (error as {status?: number})?.status === 404 ? 'gone' : 'unavailable'; }
  }
  function clear(id: string) {
    const pending = timers.get(id);
    if (pending) clearTimeout(pending.timer);
    timers.delete(id);
  }
  function enqueue(id: string, action: () => Promise<void>) {
    if (disposed || !lookup.get(id)) return;
    const task = (queues.get(id) ?? Promise.resolve()).then(() => {
      if (!disposed) return action();
    }).catch(() => bb.log.debug('Сверка рабочего треда отложена: ' + id));
    queues.set(id, task);
    void task.then(() => { if (queues.get(id) === task) queues.delete(id); });
    return task;
  }
  function arm(id: string, deadline: Deadline) {
    clear(id);
    const timer = setTimeout(() => {
      void enqueue(id, async () => {
        try { await processSignal(id, 'reconcile', deadline); }
        finally { if (timers.get(id)?.timer === timer) timers.delete(id); }
      });
    }, Math.max(0, deadline.due - now()));
    timer.unref?.();
    timers.set(id, { deadline, timer });
  }
  function noteArchive(id: string, archived: boolean) {
    if (archivedWork.has(id) === archived || !lookup.get(id)) return;
    if (archived) archivedWork.add(id);
    else archivedWork.delete(id);
    bb.rpc.experimental_invalidate(['today']);
  }
  // A report may commit during any SDK await. The deadline and revision belong to the pre-read snapshot.
  async function processSignal(id: string, signal: Signal, deadline?: Deadline) {
    const row = lookup.get(id) as WorkLaunch | undefined;
    if (!row || (deadline && (timers.get(id)?.deadline !== deadline || row.observe_revision !== deadline.rev || row.idle_due_at !== deadline.due))) return;
    const wasArchived = archivedWork.has(id);
    const s = signal === 'thread.deleted' ? 'gone' : await snapshot(id);
    if (!disposed && typeof s === 'object' && wasArchived === archivedWork.has(id)) noteArchive(id, s.archivedAt != null);
    if (row.autonomy_level && !disposed && !deadline && signal !== 'thread.active' && signal !== 'interaction.pending')
      await autonomy?.check(row.request_id, typeof s === 'object' ? s.environmentId : row.environment_id);
    if (disposed || s === 'unavailable') return;
    const at = now();
    function transition(state: ObserveState, due: number | null, phase?: Phase,
      card?: { outcome: Outcome; evidence: string }, lastSignal: string | null = signal) {
      if (disposed || !row || (deadline && timers.get(id)?.deadline !== deadline)) return;
      const saved = transaction(() => {
        const result = db.prepare(`UPDATE assistant_work_launches SET observe_state=?,observe_revision=observe_revision+1,
          idle_due_at=?,signal_at=?,last_signal=?,environment_id=coalesce(environment_id,?),
          settled_at=?,failure_text=? WHERE request_id=? AND observe_revision=? AND idle_due_at IS ?`)
          .run(state, due, at, lastSignal === 'thread.deleted' ? row.last_signal : lastSignal, typeof s === 'object' ? s.environmentId ?? null : null,
            state === 'reported' || state === 'settled_idle' || state === 'failed' ? at : null,
            card ? (card.outcome === 'failed' ? card.evidence : null) : row.failure_text, row.request_id, row.observe_revision, row.idle_due_at);
        if (!result.changes) return;
        if (!card) return { item: null };
        const item = writeWorkResult(db, row, card.outcome, card.evidence, typeof s === 'object' ? s.title : null, at, false, getLocale());
        db.prepare('UPDATE assistant_work_launches SET result_item_id=? WHERE request_id=?').run(item.id, row.request_id);
        return { item };
      });
      if (!saved) return;
      clear(id);
      if (due !== null && phase) arm(id, { rev: row.observe_revision + 1, due, phase });
      if (phase !== 'busy') backoff.delete(id);
      if (phase !== 'failure') failures.delete(id);
      if (state === 'gone') archivedWork.delete(id);
      if (row.autonomy_level && (state === 'gone' || state === 'failed' || state === 'settled_idle' || (state === 'reported' && due === null)))
        autonomy?.slotReleased();
      const itemId = saved.item?.id ?? row.result_item_id;
      bb.rpc.experimental_invalidate(saved.item ? [...inboxTags, 'work:' + saved.item.id]
        : itemId ? ['today', 'work:' + itemId] : ['today']);
      if (saved.item) {
        if (card?.outcome !== 'needs_input') void refresh(row.request_id);
        void push.evaluate([{ itemId: saved.item.id, revision: saved.item.revision }]);
      }
    }
    if (s === 'gone') { transition('gone', null); return; }
    if (!row.environment_id && s.environmentId) db.prepare(`UPDATE assistant_work_launches SET environment_id=? WHERE request_id=?
      AND environment_id IS NULL AND observe_revision=?`).run(s.environmentId, row.request_id, row.observe_revision);

    function schedule(phase: Phase, state: ObserveState, delay: number) {
      // Recover a committed deadline after reload or an unavailable read. Duplicate signals cannot postpone it.
      const previous = timers.get(id)?.deadline;
      if (previous?.phase === phase && previous.rev === row!.observe_revision) return;
      const storedPhase = row!.last_signal === 'thread.failed' || row!.last_signal === 'turn.failed' ? 'failure'
        : row!.observe_state === 'waiting' ? 'wait' : 'idle';
      if (signal !== 'thread.active' && !deadline && !previous && row!.idle_due_at !== null && storedPhase === phase) {
        arm(id, { rev: row!.observe_revision, due: row!.idle_due_at, phase });
        return;
      }
      transition(state, now() + delay, phase, undefined, phase === 'failure' ? (failures.get(id)?.requestId ? 'turn.failed' : 'thread.failed') : signal);
    }
    if (s.status === 'error') {
      if (row.observe_state === 'failed' && !deadline) { failures.delete(id); return; }
      if (deadline?.phase !== 'failure') { schedule('failure', 'working', timing.FAIL_GRACE_MS); return; }
      const failure = failures.get(id);
      const retry = await bb.sdk.plugins.callRpc({ pluginId: 'provider-retry', method: 'decision.get', input: { threadId: id },
        outputSchema: decisionOrNull, signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (retry?.decision.kind === 'retry' && retry.requestId === failure?.requestId
        && retry.decision.sendAt + 60000 > now()) {
        transition('waiting', retry.decision.sendAt + 60000, 'failure', undefined, 'turn.failed');
        return;
      }
      if (disposed) return;
      // Status can advance while provider-retry is answering.
      const current = await snapshot(id);
      if (current === 'gone') transition('gone', null);
      else if (current !== 'unavailable' && current.status === 'error')
        transition('failed', null, undefined, { outcome: 'failed', evidence: clean(failure?.message ?? '', 500) || text('Сбой рабочего треда') },
          failure?.requestId ? 'turn.failed' : 'thread.failed');
      else if (typeof current === 'object') void enqueue(id, () => processSignal(id, 'reconcile'));
      return;
    }
    if (s.hasPendingInteraction) {
      if (deadline?.phase !== 'wait') { schedule('wait', 'waiting', timing.WAIT_DEBOUNCE_MS); return; }
      const interactions = await bb.sdk.threads.interactions.list({ threadId: id });
      const pending = interactions.find(i => i.status === 'pending');
      if (!pending) { transition('working', null); return; }
      const payload = pending.payload as Record<string, unknown>;
      const prompt = [payload.title, payload.prompt].find(value => typeof value === 'string');
      transition('waiting', null, undefined, { outcome: 'needs_input',
        evidence: text('Рабочий тред ждёт ответа') + (typeof prompt === 'string' ? ': ' + clean(prompt, 200) : '.') });
      return;
    }
    if (s.status !== 'idle') { transition('working', null); return; }
    if (row.observe_state === 'settled_idle' && !deadline) return;
    if (row.observe_state === 'reported' && !deadline) {
      if (row.settled_at === null) transition('reported', null);
      return;
    }
    if (!deadline || (deadline.phase !== 'idle' && deadline.phase !== 'busy')) {
      const pending = timers.get(id)?.deadline;
      if (pending?.phase === 'busy' && pending.rev === row.observe_revision) return;
      schedule('idle', row.observe_state === 'linked' ? 'linked' : 'working',
        row.autonomy_level && calm(s) ? 0 : signal === 'reconcile' ? timing.START_IDLE_MS : timing.IDLE_DEBOUNCE_MS);
      return;
    }
    if (!calm(s)) {
      const previous = backoff.get(id);
      if (previous === 1800000) { transition('working', null); return; }
      const delay = Math.min(1800000, previous === undefined ? timing.BUSY_RECHECK_MS : previous * 2);
      backoff.set(id, delay);
      transition('working', now() + delay, 'busy');
      return;
    }
    if (row.report_count) { transition('reported', null); return; }
    const { output } = await bb.sdk.threads.output({ threadId: id });
    transition('settled_idle', null, undefined, { outcome: 'settled', evidence: output?.trim().slice(0, 1200) || text('Ход завершён без отчёта') });
  }
  function calm(s: Snapshot) {
    return s.queuedWork === 'none' && s.activity.activeBackgroundAgentCount === 0 &&
      s.activity.activeBackgroundCommandCount === 0 && s.activity.activeWorkflowCount === 0;
  }
  // Cancel even a deadline already waiting for SDK output ahead of this event in the queue.
  bb.events.on('thread.active', e => {
    const id = e.thread.id;
    clear(id);
    return enqueue(id, () => {
      const reopened = db.prepare(`UPDATE assistant_work_launches SET settled_at=NULL,observe_state='working',
        observe_revision=observe_revision+1,idle_due_at=NULL WHERE thread_id=? AND state='linked'
        AND observe_state<>'gone' AND settled_at IS NOT NULL`).run(id);
      if (reopened.changes) bb.rpc.experimental_invalidate(['today']);
      return processSignal(id, 'thread.active');
    });
  });
  for (const signal of ['thread.idle','thread.deleted','interaction.pending'] as const)
    bb.events.on(signal, e => enqueue(e.thread.id, () => processSignal(e.thread.id, signal)));
  for (const event of ['thread.archived', 'thread.unarchived'] as const)
    bb.events.on(event, ({ thread }) => noteArchive(thread.id, event === 'thread.archived'));
  bb.events.on('thread.failed', e => enqueue(e.thread.id, async () => {
    const previous = failures.get(e.thread.id);
    failures.set(e.thread.id, { ...previous, message: e.error ?? previous?.message });
    await processSignal(e.thread.id, 'thread.failed');
  }));
  bb.events.on('turn.failed', e => enqueue(e.threadId, async () => {
    const previous = failures.get(e.threadId);
    failures.set(e.threadId, { requestId: e.requestId, message: previous?.message ?? e.errorInfo?.category });
    await processSignal(e.threadId, 'turn.failed');
  }));
  let reconciling: Promise<void> | undefined;
  async function reconcileUnsettled() {
    if (disposed) return;
    push.recoverInterruptedSending(now());
    const ids = (unsettled.all() as {thread_id: string}[]).map(row => row.thread_id);
    for (let i = 0; !disposed && i < ids.length; i += 200)
      await Promise.all(ids.slice(i, i + 200).map(id => enqueue(id, async () => {
        const row = lookup.get(id) as WorkLaunch | undefined;
        if (row?.settled_at === null) await processSignal(id, 'reconcile');
      })));
  }
  const reconcile = () => reconciling ??= reconcileUnsettled().finally(() => { reconciling = undefined; });
  const interval = setInterval(() => void reconcile().catch(() => bb.log.warn('Периодическая сверка рабочих тредов отложена')),
    timing.RECONCILE_EVERY_MS);
  interval.unref?.();
  bb.onDispose(() => {
    disposed = true;
    clearInterval(interval);
    for (const id of timers.keys()) clear(id);
    archivedWork.clear(); backoff.clear(); failures.clear(); queues.clear();
  });
  return { reconcile,
    isArchived: (id: string) => archivedWork.has(id),
    reconcileThread: (id: string) => enqueue(id, () => processSignal(id, 'reconcile')) };
}
