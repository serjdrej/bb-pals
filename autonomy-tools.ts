import { defaultServerLocale, serverText, serverTranslator } from './server-i18n.ts';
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

type Locale = Parameters<typeof serverText>[0];
const claimProtocol = (locale: Locale = 'ru') => serverText(locale,
  'Сначала вызови bb_pals_diagnostic_claim с билетом из первого сообщения. Если назначение не выдано, остановись. После диагностики передай итог через bb_pals_work_report.');
export const diagnosticProtocol = (locale: Locale = 'ru') => claimProtocol(locale) + serverText(locale,
  ' Автономная диагностика в режиме только чтения. Разрешено читать и анализировать проект. Не меняй файлы, Git и pull requests.');
export const approvalProtocol = (locale: Locale = 'ru') => claimProtocol(locale) + serverText(locale,
  ' Для любого изменения или внешнего действия сначала вызови bb_pals_request_approval с точным планом и дождись решения. Выполняй только одобренный объём (scope). Для git_commit укажи текущий SHA до коммита в target.headSha, для pr_create укажи репозиторий и ветку в target.repo и target.ref. pr_merge выполняет сам плагин. pr_ready носит информационный характер: не запускай gh pr ready, а попроси пользователя нажать Ready for review на GitHub. После статуса uncertain запроси проверку результата у пользователя.');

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
  const text = serverTranslator(getLocale);
  const presentation = (pending: string, completed: string) => ({
    label: { pending: text(pending), completed: text(completed) }, icon: { glyph: 'Bot' as const },
  });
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
  bb.agents.registerTool({ name: autonomyToolNames.launch, description: text('Запустить диагностику в отдельном worktree помощника.'),
    presentation: presentation('Запуск автономной диагностики…', 'Автономная диагностика запущена'),
    parameters: launchParameters, execute: (params, ctx) => execute(ctx, ({ role, grant }) => {
      if (role.role !== 'root' || grant.role !== 'root') throw new WatchFault('FORBIDDEN');
      return gate.requestAutonomousLaunch({ ...params, assistantId: grant.assistantId }, ctx);
    }) });
  bb.agents.registerTool({ name: autonomyToolNames.claim, description: text('Однократно получить задание после проверки worktree.'),
    presentation: presentation('Получение задания диагностики…', 'Задание диагностики получено'),
    parameters: z.strictObject({ ticket: z.string().min(16).max(128) }),
    execute: ({ ticket }, ctx) => execute(ctx, ({ grant, thread, metadata }) => {
      if (grant.role !== 'work') throw new WatchFault('FORBIDDEN');
      return gate.diagnosticClaim(ticket, ctx, thread, metadata);
    }) });
  bb.agents.registerTool({ name: autonomyToolNames.status, description: text('Прочитать уровень автономности, бюджет и паузу.'),
    presentation: presentation('Чтение статуса автономности…', 'Статус автономности прочитан'),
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
  bb.agents.registerTool({ name: autonomyToolNames.approval, description: text('Запросить одобрение пользователя на конкретное действие L3.'),
    presentation: presentation('Запрос одобрения пользователя…', 'Одобрение пользователя запрошено'),
    parameters: approvalParameters, execute: (params, ctx) => execute(ctx, ({ role, grant }) => {
      if (role.role !== 'work' || grant.role !== 'work') throw new WatchFault('FORBIDDEN');
      return approvals.requestApproval(ctx, params);
    }) });
}
