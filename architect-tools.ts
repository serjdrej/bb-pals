import { defaultServerLocale } from './server-i18n.ts';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { architectService } from './architect-service.ts';
import { hashDto, type Database } from './assistant-storage.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import type { modelAdvisor } from './model-advisor.ts';
import { architectCatalogInput, blueprintSet, preferences, type WatchConfig, type WatchTarget } from './rpc.ts';
import type { routineService } from './routine-service.ts';
import type { ThreadRole, ThreadRoleInput } from './thread-roles.ts';
import { architectToolNames } from './work-roles.ts';

export const architectProtocol = 'Ты ведёшь интервью о помощнике BB. Сначала вызови bb_pals_catalog_summary и определи mode. ' +
  'Короткими раундами уточни цель, частоту, источник, получателя и критерий пользы. Нумеруй независимые вопросы и предлагай варианты по умолчанию. ' +
  'В create выбери новый профиль, рутину для существующего или разовое действие. В template уточняй предзаполненный new_assistant и сохраняй routineSeeds. ' +
  'В target предложи только update_assistant без assistantId. Пропущенные блоки памяти и заготовки сохраняются. Для изменений живой рутины предложи локальную заготовку через seedOps. ' +
  'Выбирай подтверждённую тройку providerId/model/reasoningLevel из каталога: light · low для простых задач, balanced · medium для регулярных, deep · medium или high для сложных. ' +
  'Для интервью в Claude Code предпочитай Opus · medium. Кратко заполни modelRationale. ' +
  'Сохраняй и уточняй черновик через bb_pals_blueprint_set с актуальным expectedRevision. Применение и отправку подтверждает пользователь в панели.';

type Profile = { id: string; name: string; preferences_json: string; root_thread_id: string | null };
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];

export function registerArchitectTools(bb: BbPluginApi, db: Database, architect: ReturnType<typeof architectService>,
  models: ReturnType<typeof modelAdvisor>,
  routines: ReturnType<typeof routineService>,
  roleOf: (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole,
  confirmedRoots: (page: Thread[]) => Promise<Map<string, Thread>>,
  legacyConfig: (assistantId: string, binding: WatchTarget, targeted?: boolean) => Promise<WatchConfig | undefined>,
  getLocale = defaultServerLocale) {
  const profiles = db.prepare('SELECT id,name,preferences_json,root_thread_id FROM assistant_profiles WHERE id>? ORDER BY id LIMIT 26');

  async function catalog({ after, target }: z.infer<typeof architectCatalogInput>, signal: AbortSignal) {
    const pageSize = 25;
    const selected: { id: string; name: string; projectId: string | null; hasRoot: boolean }[] = [];
    let cursor = after ?? '';
    while (selected.length <= pageSize) {
      signal.throwIfAborted();
      const rows = profiles.all(cursor) as Profile[];
      const ids = rows.flatMap(row => row.root_thread_id ? [row.root_thread_id] : []);
      const roots = ids.length ? await confirmedRoots(await bb.sdk.threads.list({
        threadIds: ids, includeHidden: true, archived: false, limit: 200, signal,
      })) : new Map<string, Thread>();
      for (const row of rows) {
        const root = roots.get(row.id);
        if (row.root_thread_id && (!root || root.id !== row.root_thread_id || root.archivedAt != null)) continue;
        const selectedProject = preferences.safeParse(JSON.parse(row.preferences_json)).data?.projectId ?? null;
        selected.push({ id: row.id, name: row.name, projectId: root?.projectId ?? selectedProject, hasRoot: !!root });
        if (selected.length > pageSize) break;
      }
      if (rows.length <= pageSize) break;
      cursor = rows.at(-1)!.id;
    }
    const entries = await Promise.all(selected.slice(0, pageSize).map(async profile => {
      const rows = await routines.catalog(profile.id, target, legacyConfig);
      return { profile: { ...profile, routineCount: rows.length, routines: rows.map(row => row.summary) },
        matches: rows.filter(row => row.matches).map(row => ({ assistantId: profile.id, routineId: row.routineId })) };
    }));
    return { profiles: entries.map(entry => entry.profile),
      nextAfter: selected.length > pageSize ? selected[pageSize - 1].id : null,
      ...(target ? { matches: entries.flatMap(entry => entry.matches) } : {}) };
  }

  type Auth = NonNullable<Awaited<ReturnType<typeof architect.threadInfo>>>;

  async function execute(ctx: PluginAgentToolContext,
    action: (interviewId: string, authorize: () => string, refresh: () => Promise<Auth['thread']>, thread: Auth['thread']) => unknown) {
    try {
      let info: Auth | null = null;
      function authorize() {
        ctx.signal.throwIfAborted();
        if (!info || info.thread.projectId !== ctx.projectId || info.thread.visibility !== 'hidden') throw new WatchFault('FORBIDDEN');
        const { thread, metadata } = info;
        const role = roleOf(thread, metadata, thread.originPluginId === bb.pluginId);
        if (role.role !== 'architect' || role.pending || architect.revoked(thread.id)) throw new WatchFault('FORBIDDEN');
        return role.interviewId;
      }
      async function refresh() {
        ctx.signal.throwIfAborted();
        info = await architect.threadInfo(ctx.threadId, ctx.signal);
        authorize();
        return info!.thread;
      }
      const thread = await refresh();
      return JSON.stringify(await action(authorize(), authorize, refresh, thread));
    } catch (error) {
      const f = failure(ctx.signal.aborted ? new WatchFault('FORBIDDEN') : error, getLocale());
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(f) }] };
    }
  }

  async function modelSummary(params: z.infer<typeof architectCatalogInput>, thread: Auth['thread'], interviewId: string, revision: number) {
    try {
      const [route, placements] = await Promise.all([architect.threadRoute(thread), architect.placements()]);
      const signature = hashDto(['models', route, interviewId, revision, params.providerId ?? null]);
      const after = params.modelAfter;
      if (after && !after.startsWith(signature + '.')) throw new WatchFault('INVALID_CONFIG', 'Курсор относится к другой странице каталога.');
      const page = await models.page({ route, tier: 'architect',
        ...(params.providerId ? { providerId: params.providerId } : {}),
        ...(after ? { cursor: after.slice(signature.length + 1) } : {}) });
      if (page.placement.projectId !== thread.projectId)
        throw new WatchFault('INVALID_CONFIG', 'Размещение относится к другому проекту.');
      return { route, modelCatalog: { ...page, ...placements,
        nextCursor: page.nextCursor ? signature + '.' + page.nextCursor : null } };
    } catch (error) {
      if (params.modelAfter) {
        if (error instanceof WatchFault) throw error;
        throw new WatchFault('UNAVAILABLE', 'Не удалось загрузить страницу моделей.');
      }
      return { route: null, modelCatalog: null };
    }
  }

  bb.agents.registerTool({
    name: architectToolNames[0], description: 'Прочитать каталог моделей и контекст текущего интервью. modelAfter продолжает модели, targetAfter — контекст адаптации. after/target доступны при создании.',
    parameters: architectCatalogInput,
    execute: (params, ctx) => execute(ctx, async (interviewId, authorize, refresh, thread) => {
      const scope = architect.catalogScope(interviewId);
      const { targetAssistantId } = scope;
      if (targetAssistantId && (params.after || params.target)) throw new WatchFault('FORBIDDEN');
      if (!targetAssistantId && params.targetAfter) throw new WatchFault('INVALID_CONFIG');
      const modelPage = await modelSummary(params, thread, interviewId, scope.revision);
      if (authorize() !== interviewId) throw new WatchFault('FORBIDDEN');
      await refresh();
      const { revision, applied, mode } = architect.catalogScope(interviewId);
      if (revision !== scope.revision || applied !== scope.applied) throw new WatchFault('CONFLICT', undefined, revision);
      if (targetAssistantId) {
        const before = await architect.checkTargetContext(targetAssistantId);
        const currentThread = await refresh();
        if (authorize() !== interviewId || currentThread.environmentId !== thread.environmentId) throw new WatchFault('FORBIDDEN');
        let targetContext = architect.targetCatalog(before, modelPage.route, interviewId, params.targetAfter);
        if (targetContext.entries.some(entry => entry.kind === 'routine' && 'routine' in entry && entry.routine.kind === 'legacy')) {
          const legacy = await routines.catalog(targetAssistantId, undefined, (id, binding) => legacyConfig(id, binding, true));
          const verified = await refresh();
          if (authorize() !== interviewId || verified.environmentId !== thread.environmentId) throw new WatchFault('FORBIDDEN');
          const latest = architect.targetCatalog(before, modelPage.route, interviewId, params.targetAfter);
          targetContext = { ...latest, entries: latest.entries.map(entry => {
            if (!('routine' in entry) || entry.routine.kind !== 'legacy') return entry;
            return { ...entry, legacySummary: legacy.find(row => row.routineId === entry.routine.routineId)?.summary ?? null };
          }) };
        }
        if (architect.catalogScope(interviewId).revision !== revision) throw new WatchFault('CONFLICT');
        return { mode, targetContext, modelCatalog: modelPage.modelCatalog, revision, applied };
      }
      const summary = await catalog(params, ctx.signal);
      const currentThread = await refresh();
      if (currentThread.environmentId !== thread.environmentId) throw new WatchFault('TARGET_CHANGED');
      if (authorize() !== interviewId) throw new WatchFault('FORBIDDEN');
      const current = architect.catalogScope(interviewId);
      if (current.revision !== revision || current.applied !== applied) throw new WatchFault('CONFLICT', undefined, current.revision);
      return { ...summary, mode, modelCatalog: modelPage.modelCatalog, revision, applied,
        ...(mode === 'template' && !applied ? { templateDraft: architect.templateDraftForCatalog(interviewId) } : {}) };
    }),
  });
  bb.agents.registerTool({
    name: architectToolNames[1], description: 'Записать черновик текущего интервью с проверкой expectedRevision. Возвращает новую или конфликтующую ревизию.',
    parameters: blueprintSet,
    execute: (params, ctx) => execute(ctx, (interviewId, authorize) => {
      const saved = architect.edit({ ...params, interviewId }, authorize);
      return { interviewId, revision: saved.revision };
    }),
  });
}
