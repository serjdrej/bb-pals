import { defaultServerLocale, serverText } from './server-i18n.ts';
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from '@get-bb/plugin-sdk';
import type { Database, Transaction } from './assistant-storage.ts';
import { autonomyRanks, effectiveLevel, type AutonomyLevel } from './autonomy-policy.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { recordDecision } from './decision-log.ts';
import { parseAllowedTellThreadsJson } from './rpc.ts';

export const ticketTtlMs = 120_000;
export const deferredTtlMs = 24 * 60 * 60 * 1000;
const pausedMessage = 'Автономность помощников приостановлена.';
const proceed = { action: 'proceed' } as const;
export const parallelMessage = 'Автономный запуск отложен: все слоты заняты';
export const worktreeProvider = 'git-worktree';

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

export function dispatchHook(bb: Pick<BbPluginApi, 'pluginId'>, db: Database, transaction: Transaction, now = Date.now, getLocale = defaultServerLocale) {
  const reject = (message: string) => ({ action: 'reject', message: serverText(getLocale(), message) } as const);
  const binding = db.prepare(`SELECT p.id, p.autonomy_level AS level, p.autonomy_tripped_at AS trippedAt,
      p.allowed_tell_threads_json AS allowedTellThreadsJson
    FROM assistant_profiles p WHERE p.root_thread_id=?
    UNION ALL
    SELECT p.id, min(p.autonomy_level,l.autonomy_level),
      CASE WHEN l.guard_state='tripped' THEN l.guard_checked_at ELSE p.autonomy_tripped_at END,
      p.allowed_tell_threads_json
    FROM assistant_work_launches l JOIN assistant_profiles p ON p.id=l.assistant_id
      LEFT JOIN assistant_decisions d ON d.id=l.decision_id AND d.outcome='allowed'
    WHERE l.autonomy_level IS NOT NULL AND ((l.state='linked' AND l.thread_id=?) OR
      (l.state='submitting' AND d.thread_id=?)) LIMIT 1`);
  const findBinding = (id: string) => {
    const row = binding.get(id, id, id) as
      { id: string; level: AutonomyLevel; trippedAt: number | null; allowedTellThreadsJson: string } | undefined;
    return row && { ...row, allowedTellThreads: parseAllowedTellThreadsJson(row.allowedTellThreadsJson) };
  };
  function checkMessage(threadId: string,
    { initiator, senderThreadId, originPluginId }: Pick<MessageDispatchHookContext, 'initiator' | 'senderThreadId' | 'originPluginId'>) {
    if (initiator === 'system' || (initiator === 'user' && originPluginId !== 'automations')) return proceed;
    const { paused, epoch } = readGlobalAutonomy(db);
    if (initiator === 'agent' && senderThreadId && senderThreadId !== threadId) {
      const sender = findBinding(senderThreadId);
      if (sender) {
        const tripped = sender.trippedAt !== null;
        const level = effectiveLevel(sender.level, sender.trippedAt);
        const elevated = autonomyRanks[level] >= 2;
        const allowlisted = !tripped && level === 'L1' && sender.allowedTellThreads.includes(threadId);
        const allowed = !paused && !tripped && (elevated || allowlisted);
        const reason = allowed
          ? allowlisted ? 'Отправка в тред из списка разрешённых целей разрешена.' : 'Отправка из автономного треда разрешена.'
          : paused ? pausedMessage : tripped ? 'Автономность ограничена после проверки worktree.'
            : 'Для отправки в другой тред нужен уровень L2/L3 или явное разрешение целевого треда в настройках автономности.';
        recordDecision(db, { epoch, assistantId: sender.id, level, action: 'egress',
          policy: paused ? 'global_pause' : tripped ? 'tripwire' : allowlisted ? 'thread_tell_allowlist' : 'thread_tell',
          outcome: allowed ? 'allowed' : 'rejected', reason,
          threadId, metadata: { senderThreadId } }, now());
        return allowed ? proceed : reject(reason);
      }
    }
    if (paused && ((originPluginId === 'automations' &&
      db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?').get(threadId)) ||
      db.prepare(`SELECT 1 FROM assistant_work_launches
        WHERE thread_id=? AND autonomy_level IS NOT NULL
        UNION ALL SELECT 1 FROM assistant_decisions d JOIN assistant_work_launches l ON l.decision_id=d.id
        WHERE d.thread_id=? AND l.state='submitting' AND l.autonomy_level IS NOT NULL LIMIT 1`).get(threadId, threadId))) {
      const owner = findBinding(threadId);
      recordDecision(db, { epoch, assistantId: owner?.id ?? null, level: owner?.level ?? null,
        action: 'egress', policy: 'global_pause', outcome: 'rejected', reason: pausedMessage,
        threadId, metadata: { senderThreadId, originPluginId } }, now());
      return reject(pausedMessage);
    }
    return proceed;
  }
  return (ctx: MessageDispatchHookContext): MessageDispatchHookDecision => {
    let ours = false;
    try {
      const submission = ctx.experimental_submission;
      const data = submission?.data;
      const ticket = data && typeof data === 'object' && !Array.isArray(data) ? data.ticket : null;
      ours = submission?.pluginId === bb.pluginId && ticket != null;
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
      let rejected: ReturnType<typeof reject> | undefined;
      for (const message of ctx.queuedMessages?.length ? ctx.queuedMessages : [ctx]) {
        const decision = checkMessage(ctx.thread.id, message);
        if (decision.action === 'reject') rejected ??= decision;
      }
      return rejected ?? proceed;
    } catch {
      return ours ? reject('Не удалось проверить билет автономного запуска.') : proceed;
    }
  };
}
