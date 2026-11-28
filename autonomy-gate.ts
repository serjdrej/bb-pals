import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import type { Database, Transaction } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import { effectiveLevel, evaluateAdmission, localDayStartMs, type AutonomyLevel } from './autonomy-policy.ts';
import { autonomyAvailability, readAutonomy, readGlobalAutonomy, samePlacement, usedAutonomyToday } from './autonomy-service.ts';
import { recordDecision } from './decision-log.ts';
import { activeAutonomySlots, deferredTtlMs, isManagedWorktree, parallelMessage, ticketTtlMs, worktreeProvider } from './dispatch-hook.ts';
import { inboxTags, readInboxItem, writeInboxItem } from './inbox-service.ts';
import { modelAdvisor, modelTierOf, recommend } from './model-advisor.ts';
import { readAdmissionQuota } from './quota-service.ts';
import { autonomyTag, preferences, type ModelSelection } from './rpc.ts';
import { payloadHash, spawnInputRejected, type workLaunchService } from './work-launch-service.ts';
import { autonomyToolNames, type workRoles } from './work-roles.ts';
import { readWorktreeGit } from './worktree-guard.ts';

export type DiagnosticTask = {
  key: string; title: string; objective: string; expectedResult: string; mode: 'diagnose' | 'review' | 'summarize';
  sourceItemId?: string;
};
type Request = DiagnosticTask & { assistantId: string };
function readTask(json: string): DiagnosticTask {
  const { key, title, objective, expectedResult, mode, sourceItemId } = JSON.parse(json) as DiagnosticTask;
  return { key, title, objective, expectedResult, mode, ...(sourceItemId === undefined ? {} : { sourceItemId }) };
}
type Decision = { id: string; epoch: number; assistant_id: string; outcome: string; policy: string; deferred_until: number | null;
  expires_at: number | null; metadata_json: string; thread_id: string | null; ticket: string | null; updated_at: number };
type Placement = ReturnType<typeof readAutonomy>;
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type LaunchStatus = { status: 'launched'; decisionId: string; threadId: string }
  | { status: 'deferred'; decisionId: string; deferredUntil: number | null; reason: string }
  | { status: 'rejected' | 'uncertain'; decisionId: string; reason: string };
const reasons = {
  global_pause: 'Автономность помощников приостановлена.',
  tripped: 'Автономность ограничена после проверки worktree.',
  level: 'Для запуска нужен уровень L2 или L3.',
  environment: 'Нужны Git-проект, доступная машина и рабочая модель.',
  loop: 'Такой запуск уже запрошен, либо исходная карточка получена от автономного запуска.',
  daily_budget: 'Дневной бюджет автономных запусков исчерпан.',
  quiet_hours: 'Запуск отложен до конца тихих часов.',
  parallel_limit: parallelMessage,
  quota: 'Доступная квота ниже порога автономного запуска.',
};

export function autonomyGate(bb: BbPluginApi, db: Database, transaction: Transaction, models: ReturnType<typeof modelAdvisor>,
  work: ReturnType<typeof workLaunchService>, roles: ReturnType<typeof workRoles>, onLinked: (threadId: string) => void, now = Date.now, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const decision = db.prepare('SELECT * FROM assistant_decisions WHERE id=?');
  const currentDecision = (id: string) => decision.get(id) as Decision | undefined;
  const notify = (id: string, tags: string[] = []) => bb.rpc.experimental_invalidate(['decisions', autonomyTag(id), ...tags]);
  const inFlight = new Map<string, string>();
  let disposed = false;

  function source(input: Request) {
    if (!input.sourceItemId) return null;
    const card = readInboxItem(db, input.sourceItemId);
    if (card.assistantId !== input.assistantId) throw new WatchFault('FORBIDDEN');
    return card;
  }

  async function preflight(placement: Placement) {
    const availability = await autonomyAvailability(bb, placement);
    const { projectId, hostId } = availability;
    let model: ModelSelection | null = null;
    if (availability.status === 'available' && projectId && hostId) {
      const manual = preferences.parse(JSON.parse(placement.preferences_json)).model;
      const tier = modelTierOf(manual);
      const catalog = await models.readCatalog({ kind: 'host', projectId, hostId }, manual ?? undefined, { tier }).catch(() => null);
      if (catalog) {
        model = recommend(catalog, tier, { ...catalog.preferences, ...(manual ? { manual } : {}) }).recommendation;
        if (!manual) model ??= recommend(catalog, 'light').recommendation ?? recommend(catalog, 'deep').recommendation;
      }
    }
    return { projectId, hostId, model, hasCheckout: availability.status === 'available' };
  }

  async function requestAutonomousLaunch({ assistantId, ...task }: Request, ctx?: PluginAgentToolContext, retryId?: string, recheck = false) {
    const input = { ...task, assistantId };
    const json = JSON.stringify(task);
    if (Buffer.byteLength(json) > 8192) throw new WatchFault('INVALID_CONFIG', 'Задание превышает 8 КиБ.');
    const placement = readAutonomy(db, assistantId);
    const target = await preflight(placement);
    const reserved = transaction(() => {
      ctx?.signal.throwIfAborted();
      if (disposed) return;
      const at = now(), global = readGlobalAutonomy(db);
      const previous = retryId ? currentDecision(retryId) : undefined;
      if (retryId && (!previous || previous.outcome !== 'deferred' || previous.epoch !== global.epoch ||
        (previous.expires_at !== null && previous.expires_at <= at) || (!recheck && (previous.deferred_until ?? 0) > at))) return;
      const current = readAutonomy(db, assistantId);
      if (ctx && (current.root_thread_id !== ctx.threadId || (target.projectId && target.projectId !== ctx.projectId)))
        throw new WatchFault('FORBIDDEN');
      const id = previous?.id ?? randomUUID();
      const { state, timezone, quietHours } = current;
      const level = effectiveLevel(state.level, state.trippedAt);
      const card = source(input);
      const derived = card?.kind === 'work_result' && !!db.prepare(`SELECT 1 FROM assistant_work_launches
        WHERE (result_item_id=? OR thread_id=?) AND autonomy_level IS NOT NULL`).get(card.id, card.workThreadId);
      const item = card?.kind === 'work_result' ? null : card;
      const itemTaken = !!item && (item.workThreadId !== null || !!db.prepare(`SELECT 1 FROM assistant_work_launches
        WHERE inbox_item_id=? AND state IN ('reserved','submitting','linked')`).get(item.id));
      const duplicate = !!db.prepare(`SELECT 1 FROM assistant_decisions WHERE assistant_id=? AND dedupe_key=? AND id<>?
        AND action='launch' AND outcome IN ('pending','allowed','deferred')
        AND (outcome='deferred' OR updated_at>?) LIMIT 1`).get(assistantId, task.key, id, at - state.loopWindowHours * 3600000);
      const quota = target.model && target.hostId ? readAdmissionQuota(db, target.model.providerId, target.hostId, at) : null;
      const localDayStart = localDayStartMs(at, timezone);
      const usedToday = usedAutonomyToday(db, assistantId, localDayStart, at);
      const activeSlots = activeAutonomySlots(db);
      const admission = evaluateAdmission({ ...state, now: at, timezone, quietHours, globalPaused: global.paused,
        tripped: state.trippedAt !== null, effectiveLevel: level, hasGitWorkspace: target.hasCheckout && !!target.model &&
          !!current.root_thread_id && samePlacement(placement, current), hasHost: !!target.hostId,
        loopBlocked: duplicate || itemTaken, derivedFromAutonomous: derived, maxParallel: global.maxParallel,
        usedToday, activeSlots, quota });
      const allowed = admission.outcome === 'allow';
      const outcome = allowed ? 'pending' : admission.outcome;
      const policy = admission.policy ?? (quota ? 'admission' : 'quota_unknown');
      const reason = admission.policy ? reasons[admission.policy] : quota ? 'Зарезервирован автономный запуск.'
        : 'Запуск зарезервирован. Свежий снимок квоты недоступен.';
      const ticket = allowed ? randomUUID() : null, claimTicket = allowed ? randomUUID() : null;
      const expiresAt = previous?.expires_at ?? (outcome === 'deferred' ? at + deferredTtlMs : null);
      const audit = { admission: {
        usedToday, dailyBudget: state.dailyBudget, localDayStart, timezone,
        activeSlots, maxParallel: global.maxParallel, quota, providerId: target.model?.providerId ?? null, hostId: target.hostId, quotaFloorPct: state.quotaFloorPct,
      } };
      const taskAndAudit = { ...task, ...audit };
      const metadata = outcome === 'rejected' ? audit
        : Buffer.byteLength(JSON.stringify(taskAndAudit)) <= 8192 ? taskAndAudit : task;
      if (previous) db.prepare(`UPDATE assistant_decisions SET level=?,policy=?,outcome=?,reason=?,ticket=?,claim_ticket=?,
        deferred_until=?,expires_at=?,metadata_json=?,updated_at=? WHERE id=?`)
        .run(level, policy, outcome, reason, ticket, claimTicket, admission.deferredUntil, expiresAt, JSON.stringify(metadata), at, id);
      else recordDecision(db, { id, epoch: global.epoch, assistantId, level, action: 'launch', policy, outcome, reason,
        sourceItemId: card?.id, dedupeKey: task.key, ticket, claimTicket, expiresAt, deferredUntil: admission.deferredUntil,
        metadata }, at);
      if (!ticket || !claimTicket || !target.model || !target.projectId || !target.hostId) {
        const status: LaunchStatus = outcome === 'deferred' ? { status: 'deferred', decisionId: id, reason, deferredUntil: admission.deferredUntil }
          : { status: 'rejected', decisionId: id, reason };
        return { status };
      }
      const requestId = randomUUID();
      db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,inbox_item_id,kind,project_id,request_hash,
        state,created_at,updated_at,autonomy_level,decision_id,claim_ticket)
        VALUES (?,?,?,'launched-thread',?,?,'reserved',?,?,?,?,?)`)
        .run(requestId, assistantId, item?.id ?? null, target.projectId, payloadHash(task), at, at, level, id, claimTicket);
      return { requestId, id, ticket, claimTicket, level, projectId: target.projectId, hostId: target.hostId, model: target.model,
        sourceItemId: item?.id };
    });
    if (!reserved) {
      if (ctx) throw new WatchFault('UNAVAILABLE');
      return;
    }
    if (reserved.status) {
      notify(assistantId);
      return { ...reserved.status, reason: text(reserved.status.reason) };
    }
    const { id, ticket, claimTicket, requestId, level, projectId, hostId, model, sourceItemId } = reserved;
    const releaseFailedReservation = (reason: string) => transaction(() => {
      const changed = db.prepare(`UPDATE assistant_work_launches SET state='failed',claim_ticket=NULL,updated_at=?
        WHERE request_id=? AND state IN ('reserved','submitting')`).run(now(), requestId);
      if (changed.changes) db.prepare(`UPDATE assistant_decisions SET outcome='rejected',reason=?,ticket=NULL,claim_ticket=NULL,updated_at=?
        WHERE id=? AND ticket=? AND outcome IN ('pending','allowed')`).run(reason, now(), id, ticket);
    });
    inFlight.set(id, requestId);
    let spawned: Thread | undefined;
    try {
      db.prepare("UPDATE assistant_work_launches SET state='submitting' WHERE request_id=? AND state='reserved'").run(requestId);
      spawned = await bb.sdk.threads.spawn({ ...model, projectId, title: task.title, visibility: 'visible',
        permissionMode: 'accept-edits', environment: { type: 'provider', environmentProviderId: worktreeProvider,
          machine: { type: 'existing', hostId }, inputs: { branch: { kind: 'default' } } },
        prompt: text('Вызови {claim}({ "ticket": "{ticket}" }).', { claim: autonomyToolNames.claim, ticket: claimTicket }),
        pluginMetadata: { kind: 'launched-thread', sourceAssistantId: assistantId, requestId, autonomy: level, decisionId: id,
          ...(sourceItemId ? { inboxItemId: sourceItemId } : {}) }, pluginSubmission: { pluginId: bb.pluginId, data: { ticket } } });
      const admitted = currentDecision(id);
      if (admitted?.outcome === 'allowed' && admitted.thread_id === spawned.id && spawned.projectId === projectId &&
        spawned.originPluginId === bb.pluginId && !spawned.parentThreadId && !spawned.sourceThreadId && !spawned.lifecycleOwnerThreadId &&
        spawned.deletedAt == null) {
        transaction(() => work.linkInTransaction(requestId, spawned!.id));
        onLinked(spawned.id);
        return { status: 'launched', decisionId: id, threadId: spawned.id } satisfies LaunchStatus;
      }
    } catch (error) {
      const linked = db.prepare("SELECT thread_id FROM assistant_work_launches WHERE request_id=? AND state='linked'")
        .get(requestId) as { thread_id: string } | undefined;
      if (linked) return { status: 'launched', decisionId: id, threadId: linked.thread_id } satisfies LaunchStatus;
      if (currentDecision(id)?.outcome !== 'deferred' && !spawned) {
        const { status, code } = (error ?? {}) as { status?: number; code?: string };
        if (spawnInputRejected(error) || status === 409 || status === 403 || code === 'dispatch_rejected') {
          const reason = 'BB отклонил автономный запуск.';
          releaseFailedReservation(reason);
          wake();
          return { status: 'rejected', decisionId: id, reason: text(reason) } satisfies LaunchStatus;
        }
      }
    } finally {
      inFlight.delete(id);
      notify(assistantId, inboxTags);
    }
    if (currentDecision(id)?.outcome === 'deferred')
      return { status: 'deferred', decisionId: id, deferredUntil: null, reason: text(parallelMessage) } satisfies LaunchStatus;
    return { status: 'uncertain', decisionId: id, reason: text('BB не подтвердил запуск. Слот сохранён до сверки.') } satisfies LaunchStatus;
  }

  function claimable(ticket: string, ctx: PluginAgentToolContext, thread: Thread, metadata: Record<string, unknown> | null) {
    ctx.signal.throwIfAborted();
    const grant = roles.confirmedWork(thread, metadata, thread.originPluginId);
    if (!grant || thread.id !== ctx.threadId || thread.projectId !== ctx.projectId || thread.originPluginId !== bb.pluginId ||
      thread.lifecycleOwnerThreadId || thread.archivedAt != null || !thread.environmentId ||
      db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?').get(ctx.threadId)) throw new WatchFault('FORBIDDEN');
    const launch = db.prepare(`SELECT l.decision_id,l.claim_claimed_at,l.created_at,l.autonomy_level,l.environment_id
      FROM assistant_work_launches l JOIN assistant_decisions d ON d.id=l.decision_id
      WHERE l.request_id=? AND l.project_id=? AND l.claim_ticket=? AND d.claim_ticket=? AND l.guard_state IS NOT 'tripped'`)
      .get(grant.requestId, ctx.projectId, ticket, ticket) as { decision_id: string; claim_claimed_at: number | null;
        created_at: number; autonomy_level: AutonomyLevel | null; environment_id: string | null } | undefined;
    const d = launch && currentDecision(launch.decision_id);
    const global = readGlobalAutonomy(db);
    const { state } = readAutonomy(db, grant.assistantId);
    if (!launch?.autonomy_level || launch.claim_claimed_at !== null || now() - launch.created_at > ticketTtlMs ||
      (launch.environment_id && launch.environment_id !== thread.environmentId) || d?.outcome !== 'allowed' ||
      d.thread_id !== ctx.threadId || d.epoch !== global.epoch || global.paused || state.trippedAt !== null || state.level < 'L2')
      throw new WatchFault('FORBIDDEN', 'Допуск к заданию недействителен, отозван или уже использован.');
    return { grant, task: readTask(d.metadata_json), environmentId: thread.environmentId };
  }

  async function diagnosticClaim(ticket: string, ctx: PluginAgentToolContext, thread: Thread, metadata: Record<string, unknown> | null) {
    const { environmentId } = claimable(ticket, ctx, thread, metadata);
    const env = await bb.sdk.environments.get({ environmentId, signal: ctx.signal });
    if (env.id !== environmentId || env.projectId !== ctx.projectId || env.lifecycle.phase !== 'active' || !isManagedWorktree(env))
      throw new WatchFault('FORBIDDEN', 'Задание доступно только в выделенном worktree проекта.');
    const baseBranch = env.mergeBaseBranch || env.baseBranch || env.defaultBranch || null;
    const baseline = await readWorktreeGit(bb, environmentId, AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]), baseBranch);
    if (!baseline || baseline.ahead === null) throw new WatchFault('UNAVAILABLE', 'Не удалось подтвердить исходное состояние Git.');
    if (baseline.dirty || baseline.ahead > 0) throw new WatchFault('FORBIDDEN', 'Исходный worktree содержит изменения или коммиты.');
    const actual = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
    if (actual.environmentId !== environmentId) throw new WatchFault('TARGET_CHANGED');
    const saved = transaction(() => {
      const { grant, task } = claimable(ticket, ctx, actual, metadata);
      const { title, mode, objective, expectedResult, sourceItemId } = task;
      const card = source({ ...task, assistantId: grant.assistantId });
      work.linkInTransaction(grant.requestId, ctx.threadId);
      db.prepare(`UPDATE assistant_work_launches SET claim_claimed_at=?,baseline_head_sha=?,environment_id=? WHERE request_id=?`)
        .run(now(), baseline.headSha, environmentId, grant.requestId);
      return { title, mode, objective, expectedResult, source: card ?
        { itemId: sourceItemId, title: card.title, evidence: card.evidence, recommendation: card.recommendation, sourceRef: card.sourceRef } : null };
    });
    onLinked(ctx.threadId);
    return saved;
  }

  async function reconcileUncertain() {
    const rows = db.prepare(`SELECT l.request_id,d.id,d.thread_id,d.outcome,l.created_at,l.assistant_id FROM assistant_work_launches l
      JOIN assistant_decisions d ON d.id=l.decision_id WHERE l.autonomy_level IS NOT NULL AND l.state IN ('reserved','submitting')`)
      .all() as { request_id: string; id: string; thread_id: string | null; outcome: string; created_at: number; assistant_id: string }[];
    for (const row of rows) {
      if (disposed || inFlight.get(row.id) === row.request_id) continue;
      const expiresAt = row.created_at + ticketTtlMs;
      let reason: string | undefined;
      const remaining = expiresAt - now();
      if (remaining > 0 && row.thread_id && row.outcome === 'allowed') {
        const signal = AbortSignal.timeout(Math.min(5000, remaining));
        const result = await work.get({ requestId: row.request_id }, signal).catch(() => null);
        if (result?.state === 'linked') continue;
        if (result?.state === 'uncertain') reason = 'BB не подтвердил привязку треда к автономному запуску.';
      }
      if (!reason && now() < expiresAt) continue;
      if (disposed) return;
      const released = transaction(() => {
        if (!db.prepare(`UPDATE assistant_work_launches SET state='failed',claim_ticket=NULL,updated_at=?
          WHERE request_id=? AND state IN ('reserved','submitting')`).run(now(), row.request_id).changes) return;
        db.prepare(`UPDATE assistant_decisions SET outcome='expired',reason=?,ticket=NULL,claim_ticket=NULL,updated_at=?
          WHERE id=? AND outcome IN ('allowed','pending')`).run(reason ?? 'Истёк срок сверки резерва автономного запуска с BB.', now(), row.id);
        return true;
      });
      if (released) notify(row.assistant_id, inboxTags);
    }
  }

  async function sweep(recheck: boolean) {
    await reconcileUncertain();
    const rows = db.prepare(`SELECT * FROM assistant_decisions WHERE action='launch' AND outcome='deferred'
      AND (expires_at<=? OR deferred_until IS NULL OR deferred_until<=? OR policy='quota' OR ?) ORDER BY created_at,id`)
      .all(now(), now(), Number(recheck)) as Decision[];
    for (const row of rows) {
      if (disposed) return;
      if (inFlight.has(row.id)) continue;
      try {
        const task = readTask(row.metadata_json);
        const at = now();
        if (row.epoch !== readGlobalAutonomy(db).epoch || (row.expires_at !== null && row.expires_at <= at)) {
          const stopped = row.epoch !== readGlobalAutonomy(db).epoch;
          const reason = stopped ? 'Допуск отозван при смене эпохи.' : 'Автономный запуск не состоялся за 24 часа.';
          transaction(() => {
            const updated = db.prepare(`UPDATE assistant_decisions SET outcome=?,reason=?,updated_at=? WHERE id=? AND outcome='deferred'`)
              .run(stopped ? 'stopped' : 'expired', reason, at, row.id);
            if (updated.changes && !stopped && db.prepare('SELECT 1 FROM assistant_profiles WHERE id=?').get(row.assistant_id))
              writeInboxItem(db, { assistantId: row.assistant_id, source: 'assistant', kind: 'event', key: 'autonomy-expired/' + row.id,
                title: task.title, evidence: task.objective, recommendation: text(reason) + ' ' + task.expectedResult.slice(0, 700) }, at, undefined, true);
          });
          notify(row.assistant_id, inboxTags);
        } else if (!readGlobalAutonomy(db).paused) {
          const quotaDeferred = row.policy === 'quota';
          if (quotaDeferred && !recheck && (row.deferred_until ?? Infinity) > at) {
            const { admission } = JSON.parse(row.metadata_json) as { admission?: {
              providerId?: string; hostId?: string; quota?: { observedAt: number };
            } };
            if (admission?.providerId && admission.hostId && admission.quota?.observedAt ===
              readAdmissionQuota(db, admission.providerId, admission.hostId, at)?.observedAt) continue;
          }
          await requestAutonomousLaunch({ ...task, assistantId: row.assistant_id }, undefined, row.id, recheck || quotaDeferred);
        }
      } catch (error) {
        if (error instanceof WatchFault && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
          db.prepare(`UPDATE assistant_decisions SET outcome='rejected',policy='source',reason=?,updated_at=?
            WHERE id=? AND outcome='deferred'`).run('Профиль или исходная карточка больше недоступны.', now(), row.id);
          notify(row.assistant_id);
        } else bb.log.warn('Не удалось пересмотреть отложенный автономный запуск.');
      }
    }
  }

  let processing: Promise<void> | undefined;
  let rerun = false, recheck = false;
  function processDeferred() {
    if (disposed) return;
    rerun = true;
    if (processing) return processing;
    processing = Promise.resolve().then(async () => {
      while (rerun && !disposed) {
        rerun = false;
        const reconsider = recheck;
        recheck = false;
        await sweep(reconsider);
      }
    }).catch(() => bb.log.warn('Сверка автономных запусков отложена.')).finally(() => { processing = undefined; });
    return processing;
  }
  function wake() { void processDeferred(); }
  function policyChanged() { recheck = true; wake(); }
  bb.background.schedule('autonomy-tick', '* * * * *', processDeferred);
  bb.onDispose(() => { disposed = true; });
  return { requestAutonomousLaunch, diagnosticClaim, processDeferred, policyChanged, wake,
    isSubmitting: (requestId: string) => [...inFlight.values()].includes(requestId) };
}
