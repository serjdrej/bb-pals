import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hashDto, readAutonomyReceipt, writeAutonomyReceipt, type Database, type Invalidate, type Transaction } from './assistant-storage.ts';
import { WatchFault, type AutomationDetail, type automationsAdapter } from './automations-adapter.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { recordDecision } from './decision-log.ts';
import { fingerprint } from './routine-service.ts';
import type { RpcData, RpcInput, WatchTarget } from './rpc.ts';

type PauseState = RpcData<'pauseGet'>;
type PauseResult = RpcData<'pauseSet'>;
type ResumeResult = RpcData<'pauseResumeRoutines'>;
type StopFailure = PauseResult['stopFailures'][number];
type Routine = Omit<PauseState['routines'][number], 'wasEnabled'> & { wasEnabled: number;
  bindingDigest: string | null; pausedFingerprint: string | null; resumeIntentJson: string | null; kind: string | null;
  liveState: string | null };
type Binding = { routineId: string; assistantId: string; projectId: string | null; automationId: string | null;
  revision: number; fingerprint: string | null; state: string; kind: string };
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];
type ResumeIntent = {
  epoch: number; routineId: string; projectId: string; automationId: string; localRevision: number;
  bindingDigest: string; beforeExternalVersion: string; expectedAfterFingerprint: string; createdAt: number;
};
const pauseReason = 'Автономность остановлена пользователем.';
const tags = ['pause', 'autonomy-global', 'approvals', 'attention', 'decisions', 'routines', 'session'];
const externalVersion = (a: Parameters<typeof fingerprint>[0] & { createdAt: number; updatedAt: number }) =>
  hashDto([fingerprint(a), a.createdAt, a.updatedAt]);
const targetOf = (row: Binding): WatchTarget | null => row.projectId && row.automationId
  ? { projectId: row.projectId, automationId: row.automationId } : null;
const liveSnapshot = (row: Routine) => row.liveState !== null && row.liveState !== 'deleted' && row.liveState !== 'detached';

export function pauseService(bb: BbPluginApi, db: Database, transaction: Transaction,
  adapter: ReturnType<typeof automationsAdapter>, invalidate: Invalidate, {
    abortSettledForms, recheck, checkRoot, withProfileOperation, now = Date.now,
  }: {
    abortSettledForms: () => void; recheck: () => void; checkRoot: (assistantId: string) => Promise<unknown>;
    withProfileOperation: <T>(assistantId: string, action: () => Promise<T>) => Promise<T>; now?: () => number;
  }) {
  const bindings = db.prepare(`SELECT id AS routineId,assistant_id AS assistantId,project_id AS projectId,
    automation_id AS automationId,revision,external_fingerprint AS fingerprint,state,kind FROM assistant_routines
    WHERE automation_id IS NOT NULL AND state NOT IN ('deleted','detached')
    ORDER BY assistantId,routineId`);
  const snapshots = db.prepare(`SELECT s.routine_id AS routineId,s.assistant_id AS assistantId,s.was_enabled AS wasEnabled,
    s.pause_result AS pauseResult,s.resumed_at AS resumedAt,s.binding_digest AS bindingDigest,
    s.paused_fingerprint AS pausedFingerprint,s.resume_intent_json AS resumeIntentJson,
    r.state AS liveState,r.kind AS kind
    FROM assistant_pause_routines s LEFT JOIN assistant_routines r ON r.id=s.routine_id
    WHERE s.epoch=? ORDER BY s.assistant_id,s.routine_id`);
  const list = (epoch: number) => snapshots.all(epoch) as Routine[];
  const visible = (epoch: number) => list(epoch).filter(liveSnapshot);
  const attempted = db.prepare(`SELECT was_enabled AS wasEnabled,binding_digest AS bindingDigest,paused_fingerprint AS pausedFingerprint
    FROM assistant_pause_routines WHERE epoch=? AND routine_id=?`);
  const projectRoutines = () => bindings.all() as Binding[];
  const binding = (id: string) => projectRoutines().find(row => row.routineId === id);
  const busyRoutine = db.prepare("SELECT 1 FROM assistant_routine_ops WHERE routine_id=? AND state IN ('pending','uncertain')");
  const upsertFingerprint = db.prepare(`UPDATE assistant_routines SET external_fingerprint=?,
    revision=revision+1,updated_at=? WHERE id=? AND revision=?`);
  const updateReceipt = db.prepare('UPDATE assistant_autonomy_receipts SET result_json=? WHERE request_id=?');
  const finishPause = db.prepare(`UPDATE assistant_pause_routines SET pause_result=?,paused_fingerprint=?,binding_digest=?
    WHERE epoch=? AND routine_id=?`);
  const lifetime = new AbortController();
  const autonomousThreads = db.prepare(`SELECT DISTINCT coalesce(l.thread_id,d.thread_id) AS id,l.project_id AS projectId
    FROM assistant_work_launches l LEFT JOIN assistant_decisions d ON d.id=l.decision_id AND d.outcome='allowed'
    WHERE l.autonomy_level IS NOT NULL AND l.state IN ('linked','submitting') AND coalesce(l.thread_id,d.thread_id) IS NOT NULL
    AND (? IS NULL OR coalesce(l.thread_id,d.thread_id)=?)
    AND NOT EXISTS (SELECT 1 FROM assistant_profiles p WHERE p.root_thread_id=coalesce(l.thread_id,d.thread_id))`);
  db.prepare("UPDATE assistant_pause_routines SET pause_result='failed' WHERE pause_result='pending'").run();
  bb.onDispose(() => lifetime.abort());
  for (const event of ['thread.active', 'thread.idle', 'thread.failed', 'thread.archived', 'thread.deleted'] as const)
    bb.events.on(event, ({ thread }) => {
      if (autonomousThreads.get(thread.id, thread.id)) invalidate(['pause']);
    });
  const checkLive = () => lifetime.signal.throwIfAborted();
  let inFlight: { requestId: string; hash: string; result: Promise<PauseResult | ResumeResult> } | undefined;

  function once<T extends PauseResult | ResumeResult>(requestId: string, hash: string, action: () => Promise<T>) {
    if (inFlight?.requestId === requestId) {
      if (inFlight.hash !== hash) throw new WatchFault('CONFLICT');
      return inFlight.result as Promise<T>;
    }
    const replay = readAutonomyReceipt<T>(db, requestId, hash);
    if (replay) return Promise.resolve(replay);
    if (inFlight) throw new WatchFault('BUSY');
    const result = Promise.resolve().then(action).finally(() => { inFlight = undefined; });
    inFlight = { requestId, hash, result };
    return result;
  }

  function readPendingStopFailures(epoch: number): StopFailure[] {
    const row = db.prepare(`SELECT pending_stop_failures_epoch AS epoch, pending_stop_failures_json AS json
      FROM assistant_global_state WHERE id=1`).get() as { epoch: number; json: string };
    if (row.epoch !== epoch) return [];
    try {
      const parsed = JSON.parse(row.json) as StopFailure[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writePendingStopFailures(epoch: number, failures: StopFailure[]) {
    db.prepare(`UPDATE assistant_global_state SET pending_stop_failures_epoch=?, pending_stop_failures_json=? WHERE id=1`)
      .run(epoch, JSON.stringify(failures));
  }

  function view(activeAutonomousCount: number, interrupted = false, detail = false, unavailable = false): PauseState {
    const { paused, epoch, revision, pausedAt } = readGlobalAutonomy(db);
    const state: PauseState = { paused, epoch, revision, pausedAt, activeAutonomousCount,
      routines: visible(epoch).map(({ bindingDigest, pausedFingerprint, resumeIntentJson, kind, liveState, ...row }) => ({
        ...row, wasEnabled: !!row.wasEnabled, pauseResult: interrupted && row.pauseResult === 'pending' ? 'failed' : row.pauseResult,
      })) };
    if (!detail) return state;
    return { ...state, activeCountUnavailable: unavailable, pendingStopFailures: readPendingStopFailures(epoch) };
  }

  async function activeThreads() {
    const candidates = autonomousThreads.all(null, null) as { id: string; projectId: string }[];
    const found: Thread[] = [];
    let unavailable = false;
    for (let offset = 0; offset < candidates.length; offset += 200) {
      const projects = new Map(candidates.slice(offset, offset + 200).map(row => [row.id, row.projectId]));
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
        const rows = await bb.sdk.threads.list({ threadIds: [...projects.keys()], originPluginId: bb.pluginId,
          archived: false, includeHidden: true, limit: 200, signal });
        found.push(...rows.filter(row => projects.get(row.id) === row.projectId && row.originPluginId === bb.pluginId &&
          row.archivedAt == null && row.deletedAt == null && !row.parentThreadId && !row.sourceThreadId &&
          row.originKind !== 'fork' && row.lifecycleOwnerThreadId == null && (row.status === 'active' || row.status === 'starting')));
      } catch { unavailable = true; }
    }
    return { found, unavailable };
  }

  async function readAutomation(target: WatchTarget) {
    const actual = await adapter.get(target).catch(async (error: unknown) => {
      if (!(error instanceof WatchFault) || error.code !== 'UNAVAILABLE') throw error;
      checkLive();
      const rows = await adapter.list({ projectId: target.projectId });
      if (!rows.some(row => row.id === target.automationId && row.projectId === target.projectId)) throw new WatchFault('NOT_FOUND');
      throw error;
    });
    checkLive();
    if ('problem' in actual) throw new WatchFault('INCOMPATIBLE');
    return actual;
  }

  function persistToggle(row: Binding, before: AutomationDetail, after: AutomationDetail) {
    if (row.fingerprint === fingerprint(before))
      upsertFingerprint.run(fingerprint(after), now(), row.routineId, row.revision);
    adapter.invalidate(before.projectId);
  }

  async function pauseRoutine(epoch: number, row: Binding) {
    try {
      await withProfileOperation(row.assistantId, async () => {
        checkLive();
        const target = targetOf(row);
        if (!target) throw new WatchFault('NOT_FOUND');
        const digest = hashDto(row);
        if (busyRoutine.get(row.routineId) || hashDto(binding(row.routineId) ?? null) !== digest) throw new WatchFault('BUSY');
        const before = await readAutomation(target);
        checkLive();
        const expectedPaused = fingerprint({ ...before, enabled: false });
        const previous = attempted.get(epoch, row.routineId) as Pick<Routine, 'wasEnabled' | 'bindingDigest' | 'pausedFingerprint'>;
        const recovering = previous?.wasEnabled === 1 && previous.bindingDigest === digest;
        if (!before.enabled && recovering && previous.pausedFingerprint !== expectedPaused) throw new WatchFault('TARGET_CHANGED');
        if (before.enabled) {
          db.prepare(`UPDATE assistant_pause_routines SET was_enabled=1,binding_digest=?,paused_fingerprint=?
            WHERE epoch=? AND routine_id=?`).run(digest, expectedPaused, epoch, row.routineId);
          await adapter.setEnabled(target, false);
        }
        checkLive();
        const after = before.enabled ? await readAutomation(target) : before;
        if (after.enabled || fingerprint(after) !== expectedPaused) throw new WatchFault('TARGET_CHANGED');
        transaction(() => {
          if (before.enabled || recovering) persistToggle(row, { ...before, enabled: true }, after);
          finishPause.run(before.enabled || recovering ? 'paused' : 'already_paused', externalVersion(after),
            hashDto(binding(row.routineId) ?? null), epoch, row.routineId);
        });
      });
    } catch (error) {
      if (!lifetime.signal.aborted)
        db.prepare('UPDATE assistant_pause_routines SET pause_result=? WHERE epoch=? AND routine_id=?')
          .run(error instanceof WatchFault && error.code === 'NOT_FOUND' ? 'missing' : 'failed', epoch, row.routineId);
    }
  }

  function readIntent(json: string | null): ResumeIntent | null {
    if (!json) return null;
    try { return JSON.parse(json) as ResumeIntent; } catch { return null; }
  }

  function intentMatches(intent: ResumeIntent | null, epoch: number, snapshot: Routine, row: Binding, target: WatchTarget) {
    return !!intent && intent.epoch === epoch && intent.routineId === snapshot.routineId
      && intent.projectId === target.projectId && intent.automationId === target.automationId
      && intent.localRevision === row.revision && intent.bindingDigest === snapshot.bindingDigest;
  }

  function commitResume(epoch: number, row: Binding, before: AutomationDetail, after: AutomationDetail) {
    transaction(() => {
      persistToggle(row, before, after);
      db.prepare('UPDATE assistant_pause_routines SET resumed_at=?, resume_intent_json=NULL WHERE epoch=? AND routine_id=?')
        .run(now(), epoch, row.routineId);
    });
  }

  async function verifyResumeRoot(row: Binding) {
    const profile = db.prepare('SELECT archived_at AS archivedAt, root_thread_id AS rootThreadId FROM assistant_profiles WHERE id=?')
      .get(row.assistantId) as { archivedAt: number | null; rootThreadId: string | null } | undefined;
    if (!profile) return 'missing' as const;
    if (profile.archivedAt !== null) return 'archived' as const;
    if (row.kind === 'watcher' && !profile.rootThreadId) return null;
    try { if (!await checkRoot(row.assistantId)) return 'changed' as const; }
    catch (error) { if (error instanceof WatchFault && error.code === 'FORBIDDEN') return 'archived' as const; throw error; }
    return null;
  }

  async function resumeRoutine(epoch: number, snapshot: Routine): Promise<ResumeResult['items'][number]['status']> {
    if (!liveSnapshot(snapshot)) return 'missing';
    if (snapshot.resumedAt !== null) return 'already_resumed';
    if (!snapshot.wasEnabled || snapshot.pauseResult !== 'paused') return 'ineligible';
    return withProfileOperation(snapshot.assistantId, async () => {
      checkLive();
      const row = binding(snapshot.routineId);
      if (!row) return 'missing';
      const target = targetOf(row);
      if (!target || hashDto(row) !== snapshot.bindingDigest || busyRoutine.get(row.routineId)) return 'changed';
      const rootStatus = await verifyResumeRoot(row);
      if (rootStatus) return rootStatus;
      checkLive();
      let before: AutomationDetail;
      try { before = await readAutomation(target); }
      catch { return 'failed'; }
      const intent = readIntent(snapshot.resumeIntentJson);
      if (before.enabled) {
        if (intentMatches(intent, epoch, snapshot, row, target) && fingerprint(before) === intent!.expectedAfterFingerprint) {
          commitResume(epoch, row, { ...before, enabled: false }, before);
          return 'resumed';
        }
        return 'changed';
      }
      if (externalVersion(before) !== snapshot.pausedFingerprint) return 'changed';
      const expectedAfter = fingerprint({ ...before, enabled: true });
      const nextIntent: ResumeIntent = {
        epoch, routineId: row.routineId, projectId: target.projectId, automationId: target.automationId,
        localRevision: row.revision, bindingDigest: snapshot.bindingDigest ?? hashDto(row),
        beforeExternalVersion: externalVersion(before), expectedAfterFingerprint: expectedAfter, createdAt: now(),
      };
      db.prepare('UPDATE assistant_pause_routines SET resume_intent_json=? WHERE epoch=? AND routine_id=?')
        .run(JSON.stringify(nextIntent), epoch, row.routineId);
      try {
        await adapter.setEnabled(target, true);
      } catch {
        return 'failed';
      }
      checkLive();
      let after: AutomationDetail;
      try { after = await readAutomation(target); }
      catch { return 'failed'; }
      if (!after.enabled) return 'failed';
      if (fingerprint(after) !== expectedAfter) return 'changed';
      commitResume(epoch, row, before, after);
      return 'resumed';
    }).catch(error => {
      if (error instanceof WatchFault && error.code === 'NOT_FOUND') return 'missing';
      if (error instanceof WatchFault && ['CONFLICT', 'TARGET_CHANGED'].includes(error.code)) return 'changed';
      return 'failed';
    });
  }

  let retrying = Promise.resolve();
  const service = {
    localSnapshot: (count: number, detail = false) => view(count, false, detail, false),
    retryAfterOperation(assistantId: string) {
      if (lifetime.signal.aborted) return;
      const { paused, epoch } = readGlobalAutonomy(db);
      if (!paused) return;
      retrying = retrying.then(async () => {
        await inFlight?.result.catch(() => undefined);
        if (lifetime.signal.aborted) return;
        const current = readGlobalAutonomy(db);
        if (current.paused && current.epoch === epoch && list(epoch).some(row =>
          row.assistantId === assistantId && row.pauseResult === 'failed' && !busyRoutine.get(row.routineId)))
          await service.set({ requestId: randomUUID(), expectedRevision: current.revision, paused: true }, assistantId);
      }).catch(() => bb.log.warn('Повторная остановка рутин отложена.'));
    },
    async get(input: RpcInput<'pauseGet'> = {}) {
      try { readGlobalAutonomy(db); }
      catch { throw new WatchFault('UNAVAILABLE', 'Не удалось прочитать локальное состояние паузы.'); }
      const { found, unavailable } = await activeThreads();
      checkLive();
      return view(found.length, false, input.detail === true, unavailable);
    },
    ackStopFailures({ epoch, expectedRevision }: RpcInput<'pauseAckStopFailures'>) {
      const global = readGlobalAutonomy(db);
      if (global.revision !== expectedRevision) throw new WatchFault('CONFLICT', undefined, global.revision);
      if (global.epoch !== epoch) throw new WatchFault('CONFLICT', undefined, global.revision);
      writePendingStopFailures(epoch, []);
      invalidate(['pause']);
      return { acknowledged: true as const };
    },
    set(input: RpcInput<'pauseSet'>, retryAssistant?: string) {
      const { requestId, expectedRevision, paused, stopRunning = false } = input;
      const hash = hashDto({ method: 'pauseSet', expectedRevision, paused, stopRunning });
      return once<PauseResult>(requestId, hash, async () => {
        checkLive();
        const change = transaction(() => {
          const global = readGlobalAutonomy(db), at = now();
          if (global.revision !== expectedRevision) throw new WatchFault('CONFLICT', undefined, global.revision);
          const changed = global.paused !== paused;
          const epoch = global.epoch + Number(changed && paused);
          const rows = changed && paused ? projectRoutines() : [];
          if (paused && !changed) {
            const failed = new Set(list(epoch).filter(row => row.pauseResult === 'failed' &&
              (!retryAssistant || (row.assistantId === retryAssistant && !busyRoutine.get(row.routineId)))).map(row => row.routineId));
            for (const row of projectRoutines()) {
              if (failed.delete(row.routineId)) rows.push(row);
            }
            for (const routineId of failed) finishPause.run('missing', null, null, epoch, routineId);
          }
          if (changed) {
            db.prepare(`UPDATE assistant_global_state SET paused=?,paused_at=?,epoch=?,revision=revision+1,updated_at=? WHERE id=1`)
              .run(Number(paused), paused ? at : global.pausedAt, epoch, at);
            if (paused) {
              db.prepare(`UPDATE assistant_work_launches SET state='failed',claim_ticket=NULL,updated_at=?
                WHERE autonomy_level IS NOT NULL AND state IN ('reserved','submitting')
                AND NOT EXISTS (SELECT 1 FROM assistant_decisions d WHERE d.id=decision_id AND d.outcome='allowed' AND d.thread_id IS NOT NULL)`).run(at);
              db.prepare(`UPDATE assistant_work_launches SET claim_ticket=NULL,updated_at=?
                WHERE autonomy_level IS NOT NULL AND claim_ticket IS NOT NULL AND claim_claimed_at IS NULL`).run(at);
              db.prepare(`UPDATE assistant_decisions SET outcome='stopped',reason=?,updated_at=?,ticket=NULL,claim_ticket=NULL
                WHERE outcome IN ('pending','deferred')`).run(pauseReason, at);
              db.prepare('UPDATE assistant_decisions SET ticket=NULL,claim_ticket=NULL WHERE ticket IS NOT NULL OR claim_ticket IS NOT NULL').run();
              db.prepare(`UPDATE assistant_approvals SET status='cancelled',note=?,revision=revision+1,decided_at=?
                WHERE status='pending'`).run(pauseReason, at);
              const insert = db.prepare(`INSERT INTO assistant_pause_routines(epoch,routine_id,assistant_id,was_enabled,pause_result,created_at)
                VALUES (?,?,?,0,'pending',?)`);
              for (const row of rows) insert.run(epoch, row.routineId, row.assistantId, at);
            } else {
              writePendingStopFailures(epoch, []);
            }
            recordDecision(db, { epoch, action: paused ? 'pause' : 'resume', policy: 'global_pause',
              outcome: paused ? 'stopped' : 'allowed', reason: paused ? pauseReason : 'Общая пауза снята пользователем.' }, at);
          }
          const interrupted = paused && stopRunning ? [{ threadId: null, code: 'interrupted' as const }] : [];
          writeAutonomyReceipt(db, requestId, hash, { ...view(0, true), stoppedCount: 0, stopFailures: interrupted }, at);
          return { changed, epoch, rows };
        });
        if (change.changed && paused) abortSettledForms();
        if (change.changed) invalidate(tags);
        if (change.changed && !paused) recheck();
        const stopFailures: PauseResult['stopFailures'] = [];
        let stoppedCount = 0, count = 0, stopComplete = false;
        const getResult = (interrupted = false) => ({ ...view(count - stoppedCount, interrupted), stoppedCount,
          stopFailures: [...stopFailures].sort((a, b) => (a.threadId ?? '').localeCompare(b.threadId ?? '')) });
        function saveProgress() {
          if (lifetime.signal.aborted) return;
          const partial = getResult(true);
          if (!stopComplete && paused && stopRunning) partial.stopFailures.push({ threadId: null, code: 'interrupted' });
          updateReceipt.run(JSON.stringify(partial), requestId);
          invalidate(['pause']);
        }
        const stop = async () => {
          const { found, unavailable } = await activeThreads();
          count = found.length;
          if (unavailable) stopFailures.push({ threadId: null, code: 'unavailable' });
          if (paused && stopRunning) await Promise.all(found.map(async ({ id }) => {
            try {
              checkLive();
              const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
              const reply = await bb.sdk.threads.stop({ threadId: id, signal });
              if (!reply.ok) throw new WatchFault('UNAVAILABLE');
              stoppedCount++;
            } catch { stopFailures.push({ threadId: id, code: 'failed' }); }
            saveProgress();
          }));
          stopComplete = true;
          saveProgress();
        };
        const groups = new Map<string, Binding[]>();
        for (const row of change.rows) {
          const group = groups.get(row.assistantId);
          if (group) group.push(row);
          else groups.set(row.assistantId, [row]);
        }
        await Promise.all([stop(), ...[...groups.values()].map(async rows => {
          for (const row of rows) {
            await pauseRoutine(change.epoch, row);
            saveProgress();
          }
        })]);
        checkLive();
        if (paused && stopRunning) {
          const remaining = stopFailures.filter(item => item.code !== 'interrupted');
          if (!remaining.length) writePendingStopFailures(change.epoch, []);
          else writePendingStopFailures(change.epoch, remaining);
        }
        const result = getResult();
        updateReceipt.run(JSON.stringify(result), requestId);
        invalidate(tags);
        return result;
      });
    },
    resume({ epoch, requestId, routineIds }: RpcInput<'pauseResumeRoutines'>) {
      const hash = hashDto({ method: 'pauseResumeRoutines', epoch, routineIds });
      return once<ResumeResult>(requestId, hash, async () => {
        checkLive();
        const { rows, result } = transaction(() => {
          const global = readGlobalAutonomy(db);
          if (global.epoch !== epoch || epoch === 0 || global.paused)
            throw new WatchFault('CONFLICT', 'Обновите снимок или сначала снимите общую паузу.', global.revision);
          const rows = new Map(list(epoch).map(row => [row.routineId, row]));
          const result: ResumeResult = { epoch,
            items: routineIds.map(routineId => {
              const snapshot = rows.get(routineId);
              return { routineId, status: !snapshot || !liveSnapshot(snapshot) ? 'missing' : 'failed' };
            }) };
          writeAutonomyReceipt(db, requestId, hash, result, now());
          return { rows, result };
        });
        for (const item of result.items) {
          checkLive();
          const snapshot = rows.get(item.routineId);
          if (!snapshot || !liveSnapshot(snapshot)) continue;
          item.status = await resumeRoutine(epoch, snapshot);
          checkLive();
          updateReceipt.run(JSON.stringify(result), requestId);
        }
        invalidate(['pause', 'attention', 'routines']);
        return result;
      });
    },
  };
  return service;
}
