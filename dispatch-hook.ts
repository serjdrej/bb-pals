import { defaultServerLocale, serverText } from './server-i18n.ts';
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from '@get-bb/plugin-sdk';
import type { Database, Transaction } from './assistant-storage.ts';
import { autonomyRanks, effectiveLevel, localDayStartMs, type AutonomyLevel } from './autonomy-policy.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { recordDecision, type NewDecision } from './decision-log.ts';
import { parseAllowedTellThreadsJson } from './rpc.ts';

export const ticketTtlMs = 120_000;
export const deferredTtlMs = 24 * 60 * 60 * 1000;
export const maxConsecutiveBotTells = 2;
const botLoopWindowMs = 10 * 60 * 1000;
const pausedMessage = 'Автономность помощников приостановлена.';
const trippedMessage = 'Автономность ограничена после проверки worktree.';
const proceed = { action: 'proceed' } as const;
export const parallelMessage = 'Автономный запуск отложен: все слоты заняты';
export const worktreeProvider = 'git-worktree';
const ancestorHops = 4;
const coldPathBudgetMs = 2_500;
const perLookupBudgetMs = 1_500;

export function isManagedWorktree(environment: NonNullable<MessageDispatchHookContext['environment']>) {
  return environment.managed && environment.isWorktree && environment.isGitRepo &&
    (environment.workspaceProvisionType === 'managed-worktree' || isWorktreeProvider(environment.environmentProviderId));
}

function isWorktreeProvider(id: string | null) {
  return id === worktreeProvider || id === 'managed-worktree';
}

export function activeAutonomySlots(db: Database, excludeDecision: string | null = null) {
  return (db.prepare(`SELECT count(*) AS n FROM assistant_work_launches WHERE autonomy_level IS NOT NULL
    AND (? IS NULL OR decision_id IS NOT ?) AND (state IN ('reserved','submitting') OR
      (state='linked' AND settled_at IS NULL AND observe_state NOT IN ('settled_idle','failed','gone')))`)
    .get(excludeDecision, excludeDecision) as { n: number }).n;
}

type Binding = {
  id: string; level: AutonomyLevel; trippedAt: number | null; allowedTellThreads: string[];
  egressScope: 'allowlist_and_children' | 'project' | 'any'; dailyEgressLimit: number;
  rootThreadId: string | null; projectId: string | null; timezone: string | null;
};
type ThreadInfo = { id: string; parentThreadId: string | null; projectId: string };
type LookupResult =
  | { status: 'found'; thread: ThreadInfo }
  | { status: 'missing' }
  | { status: 'unknown' };
type BindingResult =
  | { status: 'found'; binding: Binding }
  | { status: 'external' }
  | { status: 'unknown' };

const cacheLimit = 500;
const cacheTtlMs = 60_000;
const negativeTtlMs = 5_000;

export function dispatchHook(bb: Pick<BbPluginApi, 'pluginId' | 'sdk' | 'events'>, db: Database, transaction: Transaction,
  now = Date.now, getLocale = defaultServerLocale) {
  const reject = (message: string) => ({ action: 'reject', message: serverText(getLocale(), message) } as const);
  const binding = db.prepare(`SELECT p.id, p.autonomy_level AS level, p.autonomy_tripped_at AS trippedAt,
      p.allowed_tell_threads_json AS allowedTellThreadsJson,
      p.autonomy_egress_scope AS egressScope, p.autonomy_daily_egress_limit AS dailyEgressLimit,
      p.root_thread_id AS rootThreadId, NULL AS projectId, p.push_timezone AS timezone
    FROM assistant_profiles p WHERE p.root_thread_id=?
    UNION ALL
    SELECT p.id, min(p.autonomy_level,l.autonomy_level),
      CASE WHEN l.guard_state='tripped' THEN l.guard_checked_at ELSE p.autonomy_tripped_at END,
      p.allowed_tell_threads_json, p.autonomy_egress_scope, p.autonomy_daily_egress_limit,
      p.root_thread_id AS rootThreadId, l.project_id, p.push_timezone
    FROM assistant_work_launches l JOIN assistant_profiles p ON p.id=l.assistant_id
      LEFT JOIN assistant_decisions d ON d.id=l.decision_id AND d.outcome='allowed'
    WHERE l.autonomy_level IS NOT NULL AND ((l.state='linked' AND l.thread_id=?) OR
      (l.state='submitting' AND d.thread_id=?)) LIMIT 1`);
  const findBinding = (id: string): Binding | undefined => {
    const row = binding.get(id, id, id) as
      (Omit<Binding, 'allowedTellThreads'> & { allowedTellThreadsJson: string }) | undefined;
    return row && { ...row, allowedTellThreads: parseAllowedTellThreadsJson(row.allowedTellThreadsJson) };
  };

  // message.dispatch runs under a server-wide lock, so parent resolution relies on
  // a small TTL cache passively warmed by thread events; only a cold cache calls the SDK.
  const threads = new Map<string, { at: number; thread: ThreadInfo | null }>();
  function remember(id: string, thread: ThreadInfo | null) {
    threads.delete(id);
    threads.set(id, { at: now(), thread });
    while (threads.size > cacheLimit) threads.delete(threads.keys().next().value!);
  }
  function warm(thread: { id: string; parentThreadId?: string | null; projectId?: string } | null | undefined) {
    if (!thread?.id || typeof thread.projectId !== 'string') return;
    remember(thread.id, { id: thread.id, parentThreadId: thread.parentThreadId ?? null, projectId: thread.projectId });
  }
  for (const event of ['thread.active', 'thread.idle', 'thread.archived', 'thread.unarchived', 'thread.deleted'] as const)
    bb.events.on(event, ({ thread }) => warm(thread));

  async function lookupThread(id: string, deadlineMs: number): Promise<LookupResult> {
    const hit = threads.get(id);
    if (hit && now() - hit.at < (hit.thread ? cacheTtlMs : negativeTtlMs))
      return hit.thread ? { status: 'found', thread: hit.thread } : { status: 'missing' };
    const remaining = deadlineMs - now();
    if (remaining <= 0) return { status: 'unknown' };
    try {
      const thread = await bb.sdk.threads.get({ threadId: id, signal: AbortSignal.timeout(Math.min(perLookupBudgetMs, remaining)) });
      warm(thread);
      if (now() >= deadlineMs) return { status: 'unknown' };
      const cached = threads.get(id)?.thread;
      return cached ? { status: 'found', thread: cached } : { status: 'unknown' };
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 404) {
        remember(id, null);
        return { status: 'missing' };
      }
      return { status: 'unknown' };
    }
  }

  // An unbound sender (e.g. bash-spawned child thread) inherits the binding of its
  // closest bound ancestor, closing the L0/L1 `bb thread spawn` egress bypass.
  async function resolveBinding(threadId: string, deadlineMs: number): Promise<BindingResult> {
    const direct = findBinding(threadId);
    if (direct) return { status: 'found', binding: direct };
    const seen = new Set([threadId]);
    let current = threadId;
    for (let hop = 0; hop < ancestorHops; hop++) {
      const lookup = await lookupThread(current, deadlineMs);
      if (lookup.status === 'unknown') return { status: 'unknown' };
      if (lookup.status === 'missing' || !lookup.thread.parentThreadId || seen.has(lookup.thread.parentThreadId))
        return { status: 'external' };
      const parent = lookup.thread.parentThreadId;
      seen.add(parent);
      const ancestor = findBinding(parent);
      if (ancestor) return { status: 'found', binding: ancestor };
      current = parent;
    }
    // The 4th hop can yield an unbound ancestor: a parentless tail confirms an
    // external root, while any continuation means the chain exceeds the hop budget.
    const tail = await lookupThread(current, deadlineMs);
    if (tail.status === 'missing' || (tail.status === 'found' && !tail.thread.parentThreadId))
      return { status: 'external' };
    return { status: 'unknown' };
  }

  async function projectOf(sender: Binding, deadlineMs: number): Promise<string | null> {
    if (sender.projectId) return sender.projectId;
    if (!sender.rootThreadId) return null;
    const root = await lookupThread(sender.rootThreadId, deadlineMs);
    return root.status === 'found' ? root.thread.projectId : null;
  }

  // A human writing into any thread of either Pal resets their bot-to-bot streak.
  // Manual sends must never wait for a cold SDK genealogy lookup under the dispatch lock.
  const humanResetAt = new Map<string, number>();
  function noteHumanActivity(threadId: string) {
    let owner = findBinding(threadId);
    const seen = new Set([threadId]);
    let current = threadId;
    for (let hop = 0; !owner && hop < ancestorHops; hop++) {
      const hit = threads.get(current);
      if (!hit?.thread || now() - hit.at >= cacheTtlMs) break;
      const parent = hit.thread.parentThreadId;
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      owner = findBinding(parent);
      current = parent;
    }
    if (owner) humanResetAt.set(owner.id, now());
  }

  const pairWindowRows = db.prepare(`SELECT thread_id,created_at,
      json_extract(metadata_json,'$.targetAssistantId') AS targetAssistantId
    FROM assistant_decisions
    WHERE action='egress' AND outcome='allowed' AND created_at>=? AND assistant_id=?
      AND (json_extract(metadata_json,'$.targetAssistantId')=?
        OR json_extract(metadata_json,'$.targetAssistantId') IS NULL)
    ORDER BY created_at DESC,id DESC`);
  function pairLoopReached(sender: Binding, targetOwner: Binding, at: number,
    pending: { senderId: string; targetId: string }[] = []): boolean {
    const windowStart = at - botLoopWindowMs;
    const resetAt = Math.max(humanResetAt.get(sender.id) ?? 0, humanResetAt.get(targetOwner.id) ?? 0);
    const since = Math.max(windowStart, resetAt);
    const reached = (from: Binding, to: Binding) => {
      const rows = pairWindowRows.all(since, from.id, to.id) as
        { thread_id: string | null; created_at: number; targetAssistantId: string | null }[];
      return rows.some(row => {
        if (row.created_at <= resetAt) return false;
        const targetId = row.targetAssistantId ?? (row.thread_id ? findBinding(row.thread_id)?.id : undefined);
        return targetId === to.id;
      });
    };
    let forward = reached(sender, targetOwner);
    let backward = reached(targetOwner, sender);
    for (const event of pending) {
      if (event.senderId === sender.id && event.targetId === targetOwner.id) forward = true;
      if (event.senderId === targetOwner.id && event.targetId === sender.id) backward = true;
    }
    return forward && backward;
  }

  type BatchState = {
    usedToday: Map<string, number>;
    pairEvents: { senderId: string; targetId: string }[];
  };
  type EvaluatedMessage = {
    decision: MessageDispatchHookDecision;
    record?: NewDecision;
    pairEvent?: { senderId: string; targetId: string };
  };
  type PreparedMessage =
    | { kind: 'proceed' }
    | { kind: 'egress'; threadId: string; thread: ThreadInfo & { projectId: string }; senderThreadId: string;
        sender: Binding; projectId: string | null; targetOwner: Binding | undefined }
    | { kind: 'automation'; threadId: string; senderThreadId: string | null | undefined; originPluginId: string | null | undefined }
    | { kind: 'reject'; message: string };

  function evaluateEgress(threadId: string, thread: ThreadInfo & { projectId: string }, senderThreadId: string,
    sender: Binding, projectId: string | null, targetOwner: Binding | undefined,
    global: { paused: boolean; epoch: number }, batch: BatchState, at: number): EvaluatedMessage {
    const tripped = sender.trippedAt !== null;
    const level = effectiveLevel(sender.level, sender.trippedAt);
    const elevated = autonomyRanks[level] >= 2;
    const directChild = sender.rootThreadId !== null && thread.parentThreadId === sender.rootThreadId;
    const allowlisted = sender.allowedTellThreads.includes(threadId);
    let allowed = false;
    let policy = 'thread_tell';
    let reason = 'Для отправки в другой тред нужен уровень L2/L3 или явное разрешение целевого треда в настройках автономности.';
    if (global.paused) {
      policy = 'global_pause';
      reason = pausedMessage;
    } else if (tripped) {
      policy = 'tripwire';
      reason = trippedMessage;
    } else if (autonomyRanks[level] >= 1) {
      let scoped = true;
      if (directChild) {
        policy = 'thread_tell_child';
        reason = 'Отправка в собственный дочерний тред разрешена.';
      } else if (allowlisted) {
        policy = 'thread_tell_allowlist';
        reason = 'Отправка в тред из списка разрешённых целей разрешена.';
      } else if (!elevated) {
        scoped = false;
      } else if (sender.egressScope === 'any') {
        policy = 'egress_scope';
        reason = 'Отправка из автономного треда разрешена.';
      } else if (sender.egressScope === 'project') {
        scoped = projectId !== null && thread.projectId === projectId;
        policy = 'egress_scope';
        reason = 'Отправка из автономного треда разрешена.';
      } else {
        scoped = false;
      }
      if (!scoped) {
        policy = elevated ? 'egress_scope' : 'thread_tell';
        reason = elevated ? 'Целевой тред не входит в область отправки помощника.'
          : 'Для отправки в другой тред нужен уровень L2/L3 или явное разрешение целевого треда в настройках автономности.';
      } else {
        let exhausted = false;
        if (elevated) {
          const timezone = sender.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
          const dayStart = localDayStartMs(at, timezone);
          const usedToday = (db.prepare(`SELECT count(*) AS count FROM assistant_decisions
            WHERE assistant_id=? AND action='egress' AND outcome='allowed' AND created_at BETWEEN ? AND ?`)
            .get(sender.id, dayStart, at) as { count: number }).count + (batch.usedToday.get(sender.id) ?? 0);
          if (usedToday >= sender.dailyEgressLimit) {
            exhausted = true;
            policy = 'egress_budget';
            reason = 'Дневной лимит отправок в другие треды исчерпан.';
          }
        }
        if (!exhausted && targetOwner && targetOwner.id !== sender.id && pairLoopReached(sender, targetOwner, at, batch.pairEvents)) {
          policy = 'egress_loop';
          reason = 'Обмен сообщениями между помощниками приостановлен во избежание цикла.';
        } else if (!exhausted) {
          allowed = true;
        }
      }
    }
    const metadata: Record<string, string> = { senderThreadId };
    if (targetOwner) metadata.targetAssistantId = targetOwner.id;
    return {
      decision: allowed ? proceed : reject(reason),
      record: { epoch: global.epoch, assistantId: sender.id, level, action: 'egress', policy,
        outcome: allowed ? 'allowed' : 'rejected', reason, threadId, metadata },
      pairEvent: allowed && targetOwner && targetOwner.id !== sender.id ? { senderId: sender.id, targetId: targetOwner.id } : undefined,
    };
  }

  function evaluateAutomation(plan: Extract<PreparedMessage, { kind: 'automation' }>,
    global: { paused: boolean; epoch: number }, at: number): EvaluatedMessage {
    const owned = global.paused && ((plan.originPluginId === 'automations' &&
      db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?').get(plan.threadId)) ||
      db.prepare(`SELECT 1 FROM assistant_work_launches
        WHERE thread_id=? AND autonomy_level IS NOT NULL
        UNION ALL SELECT 1 FROM assistant_decisions d JOIN assistant_work_launches l ON l.decision_id=d.id
        WHERE d.thread_id=? AND l.state='submitting' AND l.autonomy_level IS NOT NULL LIMIT 1`).get(plan.threadId, plan.threadId));
    if (!owned) return { decision: proceed };
    const owner = findBinding(plan.threadId);
    return {
      decision: reject(pausedMessage),
      record: { epoch: global.epoch, assistantId: owner?.id ?? null, level: owner?.level ?? null,
        action: 'egress', policy: 'global_pause', outcome: 'rejected', reason: pausedMessage,
        threadId: plan.threadId, metadata: {
          ...(plan.senderThreadId ? { senderThreadId: plan.senderThreadId } : {}),
          ...(plan.originPluginId ? { originPluginId: plan.originPluginId } : {}),
        } },
    };
  }

  async function prepareMessage(thread: MessageDispatchHookContext['thread'],
    { initiator, senderThreadId, originPluginId }: Pick<MessageDispatchHookContext, 'initiator' | 'senderThreadId' | 'originPluginId'>,
    deadlineMs: number): Promise<PreparedMessage> {
    const threadId = thread.id;
    if (initiator === 'system' || (initiator === 'user' && originPluginId !== 'automations')) {
      if (initiator === 'user') noteHumanActivity(threadId);
      return { kind: 'proceed' };
    }
    if (initiator === 'agent' && senderThreadId && senderThreadId !== threadId) {
      const senderResult = await resolveBinding(senderThreadId, deadlineMs);
      if (senderResult.status === 'unknown')
        return { kind: 'reject', message: 'Не удалось подтвердить происхождение отправителя автономного сообщения.' };
      if (senderResult.status === 'found') {
        const sender = senderResult.binding;
        const [projectId, targetResult] = await Promise.all([projectOf(sender, deadlineMs), resolveBinding(threadId, deadlineMs)]);
        if (targetResult.status === 'unknown')
          return { kind: 'reject', message: 'Не удалось проверить правила автономности.' };
        return { kind: 'egress', threadId, thread, senderThreadId, sender, projectId,
          targetOwner: targetResult.status === 'found' ? targetResult.binding : undefined };
      }
    }
    return { kind: 'automation', threadId, senderThreadId, originPluginId };
  }

  function evaluateMessage(plan: PreparedMessage, global: { paused: boolean; epoch: number }, batch: BatchState, at: number): EvaluatedMessage {
    if (plan.kind === 'proceed') return { decision: proceed };
    if (plan.kind === 'reject') return { decision: reject(plan.message) };
    if (plan.kind === 'automation') return evaluateAutomation(plan, global, at);
    return evaluateEgress(plan.threadId, plan.thread, plan.senderThreadId, plan.sender, plan.projectId,
      plan.targetOwner, global, batch, at);
  }

  return async (ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> => {
    let ours = false;
    try {
      const submission = ctx.experimental_submission;
      const data = submission?.data;
      const ticket = data && typeof data === 'object' && !Array.isArray(data) ? data.ticket : null;
      ours = submission?.pluginId === bb.pluginId && ticket != null;
      warm(ctx.thread);
      if (ours && ctx.attempt !== 'join-turn') return transaction(() => {
        const invalid = () => reject('Билет автономного запуска недействителен или истёк.');
        if (typeof ticket !== 'string') return invalid();
        const at = now();
        const row = db.prepare(`SELECT d.id,d.epoch,d.outcome,d.updated_at,l.project_id,
          p.autonomy_level,p.autonomy_tripped_at FROM assistant_decisions d
          JOIN assistant_work_launches l ON l.decision_id=d.id JOIN assistant_profiles p ON p.id=l.assistant_id
          WHERE d.ticket=? AND d.action='launch' AND l.autonomy_level IS NOT NULL AND l.state='submitting'`)
          .get(ticket) as { id: string; epoch: number; outcome: string; updated_at: number; project_id: string;
            autonomy_level: AutonomyLevel; autonomy_tripped_at: number | null } | undefined;
        if (!row || row.outcome !== 'pending' || at - row.updated_at > ticketTtlMs) return invalid();
        const worktree = ctx.environment ? isManagedWorktree(ctx.environment)
          : ctx.environmentIntent?.kind === 'provider' && isWorktreeProvider(ctx.environmentIntent.environmentProviderId);
        if (ctx.requestedExecution.permissionMode !== 'accept-edits' || !worktree || ctx.thread.projectId !== row.project_id ||
          ctx.thread.originPluginId !== bb.pluginId || ctx.thread.parentThreadId || ctx.thread.sourceThreadId ||
          ctx.thread.lifecycleOwnerThreadId || ctx.thread.deletedAt != null)
          return reject('Для автономного запуска нужны accept-edits и отдельный worktree проекта.');
        const global = readGlobalAutonomy(db);
        if (global.paused || global.epoch !== row.epoch || row.autonomy_tripped_at !== null || autonomyRanks[row.autonomy_level] < 2)
          return reject('Допуск к автономному запуску отозван.');
        if (activeAutonomySlots(db, row.id) >= global.maxParallel) {
          db.prepare(`UPDATE assistant_decisions SET outcome='deferred',policy='parallel_limit',reason=?,ticket=NULL,
            claim_ticket=NULL,expires_at=coalesce(expires_at,?),deferred_until=NULL,updated_at=? WHERE id=?`)
            .run(parallelMessage, at + deferredTtlMs, at, row.id);
          db.prepare("UPDATE assistant_work_launches SET state='failed',claim_ticket=NULL,updated_at=? WHERE decision_id=?")
            .run(at, row.id);
          return reject(parallelMessage);
        }
        db.prepare(`UPDATE assistant_decisions SET outcome='allowed',thread_id=?,updated_at=? WHERE id=?`)
          .run(ctx.thread.id, at, row.id);
        return proceed;
      });
      const messages = ctx.queuedMessages?.length ? ctx.queuedMessages : [ctx];
      const deadlineMs = now() + coldPathBudgetMs;
      const plans: PreparedMessage[] = [];
      for (const message of messages) plans.push(await prepareMessage(ctx.thread, message, deadlineMs));
      // Manual-only dispatches write no decisions: skip BEGIN IMMEDIATE entirely.
      if (plans.every(plan => plan.kind === 'proceed')) return proceed;
      return transaction(() => {
        const global = readGlobalAutonomy(db);
        const at = now();
        const batch: BatchState = { usedToday: new Map(), pairEvents: [] };
        const records: NewDecision[] = [];
        let rejected: ReturnType<typeof reject> | undefined;
        for (const plan of plans) {
          const evaluated = evaluateMessage(plan, global, batch, at);
          if (evaluated.record) records.push(evaluated.record);
          if (evaluated.decision.action === 'reject') rejected ??= evaluated.decision as ReturnType<typeof reject>;
          if (evaluated.record?.outcome === 'allowed') {
            batch.usedToday.set(String(evaluated.record.assistantId), (batch.usedToday.get(String(evaluated.record.assistantId)) ?? 0) + 1);
            if (evaluated.pairEvent) batch.pairEvents.push(evaluated.pairEvent);
          }
        }
        for (const record of records) {
          if (rejected && record.action === 'egress' && record.outcome === 'allowed') continue;
          recordDecision(db, record, at);
        }
        return rejected ?? proceed;
      });
    } catch {
      try {
        const submission = ctx.experimental_submission;
        const data = submission?.data;
        const ticket = data && typeof data === 'object' && !Array.isArray(data) ? data.ticket : null;
        ours = ours || (submission?.pluginId === bb.pluginId && ticket != null);
        const queued = ctx.queuedMessages?.length ? ctx.queuedMessages : [ctx];
        const allSafe = !ours && queued.every(message => message.initiator === 'system' ||
          (message.initiator === 'user' && message.originPluginId !== 'automations'));
        if (allSafe) return proceed;
      } catch { /* A failed re-check stays fail-closed below. */ }
      return reject(ours ? 'Не удалось проверить билет автономного запуска.' : 'Не удалось проверить правила автономности.');
    }
  };
}
