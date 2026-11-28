import { defaultServerLocale } from './server-i18n.ts';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database } from './assistant-storage.ts';
import type { approvalService } from './approval-service.ts';
import type { autonomyGate } from './autonomy-gate.ts';
import { effectiveLevel, localDayStartMs } from './autonomy-policy.ts';
import { readAutonomy, readGlobalAutonomy, usedAutonomyToday } from './autonomy-service.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { activeAutonomySlots } from './dispatch-hook.ts';
import { eventFields } from './inbox-service.ts';
import { approvalParameters, entityId, unsafeChars } from './rpc.ts';
import type { ThreadRole, ThreadRoleInput } from './thread-roles.ts';
import { autonomyToolNames, type workRoles } from './work-roles.ts';

const claimProtocol = 'Сначала вызови bb_pals_diagnostic_claim с билетом из первого сообщения. ' +
  'Если назначение не выдано, остановись. После диагностики передай итог через bb_pals_work_report.';
export const diagnosticProtocol = claimProtocol + ' Автономная диагностика в режиме только чтения. Разрешено читать и анализировать проект. ' +
  'Не меняй файлы, Git и pull requests.';
export const approvalProtocol = claimProtocol + ' Для любого изменения или внешнего действия сначала вызови ' +
  'bb_pals_request_approval с точным планом и дождись решения. Выполняй только одобренный объём (scope). ' +
  'Для git_commit укажи текущий SHA до коммита в target.headSha, для pr_create укажи репозиторий и ветку в target.repo и target.ref. ' +
  'pr_ready и pr_merge выполняет сам плагин. После статуса uncertain запроси проверку результата у пользователя.';

const launchParameters = z.strictObject({
  key: eventFields.key.normalize('NFC').refine(value => !unsafeChars.test(value)),
  title: eventFields.title.refine(value => !unsafeChars.test(value)),
  objective: eventFields.evidence,
  expectedResult: z.string().trim().min(1).max(800),
  mode: z.enum(['diagnose', 'review', 'summarize']),
  sourceItemId: entityId.optional(),
});
type RoleOf = (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole;

export function registerAutonomyTools(bb: BbPluginApi, db: Database, gate: ReturnType<typeof autonomyGate>, approvals: ReturnType<typeof approvalService>,
  roles: ReturnType<typeof workRoles>, roleOf: RoleOf, now = Date.now, getLocale = defaultServerLocale) {
  async function execute(ctx: PluginAgentToolContext, body: (scope: Awaited<ReturnType<typeof scopeOf>>) => unknown) {
    try { return JSON.stringify(await body(await scopeOf(ctx))); }
    catch (error) {
      const fault = ctx.signal.aborted ? new WatchFault('FORBIDDEN', 'Вызов отменён.') : error;
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure(fault, getLocale())) }] };
    }
  }
  async function scopeOf({ threadId, projectId, signal }: PluginAgentToolContext) {
    signal.throwIfAborted();
    const [thread, namespace] = await Promise.all([bb.sdk.threads.get({ threadId, signal }),
      bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId], signal })]);
    signal.throwIfAborted();
    if (thread.id !== threadId || thread.projectId !== projectId || thread.deletedAt != null || thread.archivedAt != null)
      throw new WatchFault('FORBIDDEN');
    const metadata = namespace.threads.find(entry => entry.threadId === threadId)?.metadata ?? {};
    const role = roleOf(thread, metadata, thread.originPluginId === bb.pluginId);
    const grant = roles.grantFor(role, thread, metadata, thread.originPluginId);
    return { thread, metadata, role, grant };
  }
  bb.agents.registerTool({ name: autonomyToolNames.launch, description: 'Запустить диагностику в отдельном worktree помощника.',
    parameters: launchParameters, execute: (params, ctx) => execute(ctx, ({ role, grant }) => {
      if (role.role !== 'root' || grant.role !== 'root') throw new WatchFault('FORBIDDEN');
      return gate.requestAutonomousLaunch({ ...params, assistantId: grant.assistantId }, ctx);
    }) });
  bb.agents.registerTool({ name: autonomyToolNames.claim, description: 'Однократно получить задание после проверки worktree.',
    parameters: z.strictObject({ ticket: z.string().min(16).max(128) }),
    execute: ({ ticket }, ctx) => execute(ctx, ({ grant, thread, metadata }) => {
      if (grant.role !== 'work') throw new WatchFault('FORBIDDEN');
      return gate.diagnosticClaim(ticket, ctx, thread, metadata);
    }) });
  bb.agents.registerTool({ name: autonomyToolNames.status, description: 'Прочитать уровень автономности, бюджет и паузу.',
    parameters: z.strictObject({}), execute: (_params, ctx) => execute(ctx, ({ role, grant }) => {
      if (grant.role !== 'root' && grant.role !== 'work') throw new WatchFault('FORBIDDEN');
      if (grant.role === 'root' && role.role !== 'root') throw new WatchFault('FORBIDDEN');
      const launch = grant.role === 'work' ? db.prepare(`SELECT autonomy_level,
        CASE WHEN guard_state='tripped' THEN guard_checked_at END AS trippedAt FROM assistant_work_launches
        WHERE request_id=? AND project_id=?`).get(grant.requestId, ctx.projectId) as
        { autonomy_level: 'L2' | 'L3' | null; trippedAt: number | null } | undefined
        : undefined;
      if (grant.role === 'work' && !launch?.autonomy_level) throw new WatchFault('FORBIDDEN');
      const { state, timezone } = readAutonomy(db, grant.assistantId);
      const global = readGlobalAutonomy(db), at = now();
      const level = launch?.autonomy_level && launch.autonomy_level < state.level ? launch.autonomy_level : state.level;
      const trippedAt = state.trippedAt ?? launch?.trippedAt ?? null;
      return { level: state.level, effectiveLevel: effectiveLevel(level, trippedAt),
        paused: global.paused, tripped: trippedAt !== null, dailyBudget: state.dailyBudget,
        usedToday: usedAutonomyToday(db, grant.assistantId, localDayStartMs(at, timezone), at),
        activeSlots: activeAutonomySlots(db), maxParallel: global.maxParallel };
    }) });
  bb.agents.registerTool({ name: autonomyToolNames.approval, description: 'Запросить одобрение пользователя на конкретное действие L3.',
    parameters: approvalParameters, execute: (params, ctx) => execute(ctx, ({ role, grant }) => {
      if (role.role !== 'work' || grant.role !== 'work') throw new WatchFault('FORBIDDEN');
      return approvals.requestApproval(ctx, params);
    }) });
}
