import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database } from './assistant-storage.ts';
import type { autonomyGate } from './autonomy-gate.ts';
import { effectiveLevel, localDayStartMs } from './autonomy-policy.ts';
import { readAutonomy, readGlobalAutonomy, usedAutonomyToday } from './autonomy-service.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { activeAutonomySlots } from './dispatch-hook.ts';
import { eventFields } from './inbox-service.ts';
import { entityId, unsafeChars } from './rpc.ts';
import type { ThreadRole, ThreadRoleInput } from './thread-roles.ts';
import { autonomyToolNames, type workRoles } from './work-roles.ts';

export const diagnosticProtocol = 'Автономная диагностика в режиме только чтения. Сначала вызови bb_assistants_diagnostic_claim ' +
  'с билетом из первого сообщения. Если назначение не выдано, остановись. Разрешено читать и анализировать проект. ' +
  'Не меняй файлы, Git и pull requests. После диагностики передай итог через bb_assistants_work_report.';

const launchParameters = z.strictObject({
  key: eventFields.key.normalize('NFC').refine(value => !unsafeChars.test(value)),
  title: eventFields.title.refine(value => !unsafeChars.test(value)),
  objective: eventFields.evidence,
  expectedResult: z.string().trim().min(1).max(800),
  mode: z.enum(['diagnose', 'review', 'summarize']),
  sourceItemId: entityId.optional(),
});
type RoleOf = (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole;

export function registerAutonomyTools(bb: BbPluginApi, db: Database, gate: ReturnType<typeof autonomyGate>,
  roles: ReturnType<typeof workRoles>, roleOf: RoleOf, now = Date.now) {
  async function execute(ctx: PluginAgentToolContext, body: (scope: Awaited<ReturnType<typeof scopeOf>>) => unknown) {
    try { return JSON.stringify(await body(await scopeOf(ctx))); }
    catch (error) {
      const fault = ctx.signal.aborted ? new WatchFault('FORBIDDEN', 'Вызов отменён.') : error;
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure(fault)) }] };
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
      const launch = grant.role === 'work' ? db.prepare(`SELECT autonomy_level FROM assistant_work_launches
        WHERE request_id=? AND project_id=?`).get(grant.requestId, ctx.projectId) as { autonomy_level: 'L2' | 'L3' | null } | undefined
        : undefined;
      if (grant.role === 'work' && !launch?.autonomy_level) throw new WatchFault('FORBIDDEN');
      const { state, timezone } = readAutonomy(db, grant.assistantId);
      const global = readGlobalAutonomy(db), at = now();
      const level = launch?.autonomy_level && launch.autonomy_level < state.level ? launch.autonomy_level : state.level;
      return { level: state.level, effectiveLevel: effectiveLevel(level, state.trippedAt),
        paused: global.paused, tripped: state.trippedAt !== null, dailyBudget: state.dailyBudget,
        usedToday: usedAutonomyToday(db, grant.assistantId, localDayStartMs(at, timezone), at),
        activeSlots: activeAutonomySlots(db), maxParallel: global.maxParallel };
    }) });
}
