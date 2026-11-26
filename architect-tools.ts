import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { architectService } from './architect-service.ts';
import type { Database } from './assistant-storage.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { architectCatalogInput, blueprintSet, preferences, type WatchConfig, type WatchTarget } from './rpc.ts';
import type { routineService } from './routine-service.ts';
import type { ThreadRole, ThreadRoleInput } from './thread-roles.ts';
import { architectToolNames } from './work-roles.ts';

export const architectProtocol = 'Ты ведёшь интервью по созданию помощника BB. Сначала вызови bb_assistants_catalog_summary и проверь подходящих помощников и названные цели. ' +
  'Короткими раундами уточни цель, частоту, источник, получателя и критерий пользы. Нумеруй независимые вопросы и предлагай варианты по умолчанию. ' +
  'Для простой задачи хватит одного раунда. Выбери новый профиль, рутину для существующего или разовое действие. ' +
  'Сохраняй и уточняй черновик через bb_assistants_blueprint_set с актуальным expectedRevision. Применение и отправку подтверждает пользователь в панели.';

type Profile = { id: string; name: string; preferences_json: string; root_thread_id: string | null };
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number];

export function registerArchitectTools(bb: BbPluginApi, db: Database, architect: ReturnType<typeof architectService>,
  routines: ReturnType<typeof routineService>,
  roleOf: (thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'], pluginOrigin: boolean) => ThreadRole,
  confirmedRoots: (page: Thread[]) => Promise<Map<string, Thread>>,
  legacyConfig: (assistantId: string, binding: WatchTarget) => Promise<WatchConfig | undefined>) {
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

  async function execute(ctx: PluginAgentToolContext, action: (interviewId: string, authorize: () => string) => unknown) {
    try {
      ctx.signal.throwIfAborted();
      const info = await architect.threadInfo(ctx.threadId, ctx.signal);
      if (!info || info.thread.projectId !== ctx.projectId) throw new WatchFault('FORBIDDEN');
      const { thread, metadata } = info;
      function authorize() {
        ctx.signal.throwIfAborted();
        const role = roleOf(thread, metadata, thread.originPluginId === bb.pluginId);
        if (role.role !== 'architect' || role.pending || architect.revoked(thread.id)) throw new WatchFault('FORBIDDEN');
        return role.interviewId;
      }
      return JSON.stringify(await action(authorize(), authorize));
    } catch (error) {
      const f = failure(ctx.signal.aborted ? new WatchFault('FORBIDDEN') : error);
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(f) }] };
    }
  }

  bb.agents.registerTool({
    name: architectToolNames[0], description: 'Сверить активных помощников и их рутины. after продолжает страницу, target проверяет одну явно названную цель в проекте.',
    parameters: architectCatalogInput,
    execute: (params, ctx) => execute(ctx, async (interviewId, authorize) => {
      const summary = await catalog(params, ctx.signal);
      if (authorize() !== interviewId) throw new WatchFault('FORBIDDEN');
      const draft = architect.blueprintView(interviewId);
      return { ...summary, revision: draft.revision, applied: draft.applied };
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
