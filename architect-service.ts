import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hashDto, insertRoutineSeed, readRoutine, type Database, type Invalidate, type StoredProfile, type Transaction } from './assistant-storage.ts';
import { architectTarget } from './architect-target.ts';
import { failure, WatchFault } from './automations-adapter.ts';
import { previewMemory } from './memory-context.ts';
import type { memoryService } from './memory-service.ts';
import { modelPlacements, type modelAdvisor } from './model-advisor.ts';
import type { pushService } from './push-service.ts';
import { blueprintApplyResult, blueprintSchema, modelRoute, type Blueprint, type BlueprintApplyResult,
  type ModelRoute, type RpcData, type RpcInput } from './rpc.ts';
import type { routineService } from './routine-service.ts';
import { matchesArchitectThread, type InterviewClaim, type ThreadRole, type ThreadRoleInput } from './thread-roles.ts';
import { payloadHash, spawnInputRejected } from './work-launch-service.ts';

type Interview = InterviewClaim & { request_hash: string; revision: number; target_assistant_id: string | null; base_digest: string | null;
  source_template_id: string | null; source_template_revision: number | null };
type DraftRow = { blueprint_json: string; revision: number; apply_request_id: string | null;
  apply_hash: string | null; apply_result_json: string | null };
type Thread = Pick<Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>,
  'id' | 'projectId' | 'environmentId' | 'originPluginId' | 'visibility' | 'parentThreadId' | 'sourceThreadId' |
  'lifecycleOwnerThreadId' | 'deletedAt' | 'archivedAt'> & { originKind?: 'fork' | null };
type Metadata = ThreadRoleInput['pluginMetadata'];
type ArchitectRole = Extract<ThreadRole, { role: 'architect' }>;
type NewAssistant = Extract<Blueprint, { outcome: 'new_assistant' }>;
type ApplyInput = RpcInput<'blueprintApply'>;
type AppliedRoutine = Extract<BlueprintApplyResult, { outcome: 'new_assistant' }>['routines'][number];

function profileHostRoute(hostId: string, projectId: string | null): ModelRoute {
  return { kind: 'host', hostId, ...(projectId ? { projectId } : {}) };
}

export function architectService(bb: BbPluginApi, db: Database, tx: Transaction, invalidate: Invalidate, deps: {
  hasRoleConflict: (threadId: string) => boolean;
  saveProfile: (id: string, input: NewAssistant['profile']) => void;
  activeAssistant: (id: string) => Promise<StoredProfile>;
  profile: (id: string) => StoredProfile;
  memory: ReturnType<typeof memoryService>;
  push: ReturnType<typeof pushService>;
  routines: ReturnType<typeof routineService>;
  models: ReturnType<typeof modelAdvisor>;
  checkTemplate(input: Pick<RpcInput<'templatePreview'>, 'templateId' | 'expectedRevision'>): void;
  targetRoot(profile: StoredProfile): Promise<Thread | null>;
  withProfileOperation<T>(assistantId: string, action: () => Promise<T>): Promise<T>;
}, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  const byId = db.prepare('SELECT * FROM assistant_interviews WHERE interview_id=?');
  const byThread = db.prepare('SELECT * FROM assistant_interviews WHERE thread_id=?');
  const byRequest = db.prepare('SELECT * FROM assistant_interviews WHERE request_id=?');
  const latest = (where: string) => db.prepare(`SELECT * FROM assistant_interviews WHERE state<>'archived' AND ${where}
    ORDER BY created_at DESC,rowid DESC LIMIT 1`);
  const byLatest = latest('target_assistant_id IS NULL');
  const byTargetLatest = latest('target_assistant_id=?');
  const byTemplateLatest = latest('source_template_id=?');
  const draft = db.prepare('SELECT * FROM assistant_blueprints WHERE interview_id=?');
  const byApplyRequest = db.prepare('SELECT interview_id,apply_hash FROM assistant_blueprints WHERE apply_request_id=?');
  const launching = new Set<string>();
  const starting = new Map<string, { hash: string; promise: Promise<RpcData<'interviewStart'>> }>();
  const archiving = new Map<string, Promise<RpcData<'interviewArchive'>>>();
  const applying = new Map<string, { requestId: string; hash: string; promise: Promise<BlueprintApplyResult> }>();
  const target = architectTarget(db, deps, getLocale);
  // Configure lacks archive, deletion and lifecycle-owner fields. Use BB
  // snapshots and events for bound interviews, with live checks on tool calls.
  const eligible = new Map<string, boolean>();
  let disposed = false;
  bb.onDispose(() => { disposed = true; });

  const load = (id: string) => byId.get(id) as Interview | undefined;
  function interview(id: string) {
    const row = load(id);
    if (!row) throw new WatchFault('NOT_FOUND');
    return row;
  }
  const view = (row: Interview): RpcData<'interviewGet'> => ({
    interviewId: row.interview_id, state: row.state, revision: row.revision,
    mode: row.target_assistant_id ? 'target' : row.source_template_id ? 'template' : 'create',
    ...(row.target_assistant_id ? { targetAssistantId: row.target_assistant_id } : {}),
    ...(row.source_template_id ? { sourceTemplateId: row.source_template_id, sourceTemplateRevision: row.source_template_revision! } : {}),
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
  });
  const notify = (id: string) => invalidate(['interviews', 'interview:' + id, 'blueprint', id]);
  const conflict = (revision: number) => new WatchFault('CONFLICT', undefined, revision);
  function remember(thread: Thread, row: Interview) {
    eligible.set(thread.id, thread.originKind !== 'fork' &&
      thread.visibility === 'hidden' && thread.projectId === row.project_id && thread.originPluginId === bb.pluginId &&
      thread.parentThreadId == null && thread.sourceThreadId == null && thread.lifecycleOwnerThreadId == null &&
      thread.deletedAt == null && thread.archivedAt == null);
  }
  for (const event of ['thread.archived', 'thread.unarchived', 'thread.deleted', 'experimental_thread.parentChanged'] as const) {
    bb.events.on(event, ({ thread }) => {
      const row = byThread.get(thread.id) as Interview | undefined;
      if (row?.state === 'open') remember(thread, row);
    });
  }
  const open = db.prepare("SELECT * FROM assistant_interviews WHERE state='open'").all() as Interview[];
  for (let i = 0; i < open.length; i += 200) {
    const batch = open.slice(i, i + 200);
    void bb.sdk.threads.list({ threadIds: batch.map(row => row.thread_id!), includeHidden: true, archived: false, limit: 200 })
      .then(threads => {
        if (disposed) return;
        const matches = new Map(threads.map(thread => [thread.id, thread]));
        for (const row of batch) {
          const thread = matches.get(row.thread_id!);
          if (thread && !eligible.has(thread.id)) remember(thread, row);
        }
      }).catch(() => bb.log.warn('Не удалось сверить открытые интервью при запуске.'));
  }

  function claimFor(threadId: string, metadata: Metadata) {
    const bound = byThread.get(threadId) as Interview | undefined;
    return bound ?? (metadata?.kind === 'assistant-architect' && typeof metadata.interviewId === 'string'
      ? load(metadata.interviewId) : undefined);
  }
  function bind(row: Interview, threadId: string, archived: boolean) {
    const current = interview(row.interview_id);
    if (current.thread_id === threadId) return current;
    if (current.thread_id || current.nonce !== row.nonce || !['starting', 'uncertain'].includes(current.state) ||
      deps.hasRoleConflict(threadId) || byThread.get(threadId)) throw new WatchFault('TARGET_CHANGED');
    db.prepare('UPDATE assistant_interviews SET thread_id=?,state=?,updated_at=? WHERE interview_id=?')
      .run(threadId, archived ? 'archived' : 'open', Date.now(), row.interview_id);
    return interview(row.interview_id);
  }
  function configure(role: ArchitectRole, threadId: string) {
    if (!role.pending) return eligible.get(threadId) === true;
    if (!launching.has(role.interviewId)) return false;
    tx(() => bind(interview(role.interviewId), threadId, false));
    eligible.set(threadId, true);
    notify(role.interviewId);
    return true;
  }

  function matches(thread: Thread, metadata: Metadata, row: Interview) {
    return thread.visibility === 'hidden' && !deps.hasRoleConflict(thread.id) &&
      matchesArchitectThread(thread, metadata, thread.originPluginId === bb.pluginId, row);
  }
  async function threadInfo(threadId: string, signal?: AbortSignal) {
    async function read() {
      try {
        const thread = await bb.sdk.threads.get({ threadId, signal });
        if (thread.id !== threadId) throw new WatchFault('TARGET_CHANGED');
        return thread;
      } catch (error) {
        if (error instanceof WatchFault) throw error;
        if ((error as { status?: number })?.status === 404) return null;
        throw new WatchFault('UNAVAILABLE', 'Не удалось проверить тред интервью.');
      }
    }
    if (!await read()) return null;
    const namespace = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId], signal }).catch(() => {
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить метаданные треда интервью.');
    });
    const thread = await read();
    return thread ? { thread, metadata: namespace.threads.find(entry => entry.threadId === threadId)?.metadata ?? null } : null;
  }
  async function reconcile(row: Interview) {
    if (row.thread_id || launching.has(row.interview_id) || !['starting', 'uncertain'].includes(row.state)) return row;
    const candidates = new Map<string, Thread>();
    try {
      for (const archived of [false, true]) {
        for (let offset = 0; ; offset += 200) {
          const page = await bb.sdk.threads.list({ projectId: row.project_id, includeHidden: true, originPluginId: bb.pluginId,
            archived, limit: 200, offset });
          if (!page.length) break;
          const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map(thread => thread.id) });
          const metadata = new Map(threads.map(entry => [entry.threadId, entry.metadata]));
          for (const thread of page)
            if (matches(thread, metadata.get(thread.id) ?? null, row) && thread.visibility === 'hidden')
              candidates.set(thread.id, thread);
          if (page.length < 200) break;
        }
      }
    } catch {
      throw new WatchFault('UNAVAILABLE', 'Не удалось сверить запуск интервью с BB.');
    }
    if (candidates.size === 1) {
      const thread = [...candidates.values()][0];
      const linked = tx(() => bind(row, thread.id, thread.archivedAt != null));
      if (!eligible.has(thread.id)) remember(thread, linked);
      notify(row.interview_id);
      return linked;
    }
    const changed = db.prepare("UPDATE assistant_interviews SET state='uncertain',updated_at=? WHERE interview_id=? AND state='starting'")
      .run(Date.now(), row.interview_id);
    if (changed.changes) notify(row.interview_id);
    return interview(row.interview_id);
  }

  async function placements() {
    const [hosts, projects, config] = await Promise.all([
      bb.sdk.hosts.list(), bb.sdk.projects.list({ includePersonal: true }), bb.sdk.system.config().catch(() => null),
    ]).catch(() => { throw new WatchFault('UNAVAILABLE', 'Не удалось проверить машины и проекты.'); });
    return modelPlacements(hosts, projects, config?.primaryHostId, getLocale());
  }

  async function hostRoute(projectId: string, hostId?: string | null): Promise<ModelRoute> {
    if (!hostId) {
      const placement = await placements();
      const hosts = placement.projects.find(project => project.id === projectId)?.hostIds ?? [];
      hostId = hosts.length === 1 ? hosts[0] : hosts.find(id => id === placement.primaryHostId);
    }
    const route = modelRoute.safeParse({ kind: 'host', projectId, hostId });
    if (!route.success) throw new WatchFault('UNAVAILABLE', 'Выберите доступную машину для этого проекта.');
    return route.data;
  }

  async function threadRoute(thread: Pick<Thread, 'id' | 'projectId' | 'environmentId'>) {
    if (thread.environmentId) return modelRoute.parse({ kind: 'environment', environmentId: thread.environmentId });
    const rows = await bb.sdk.threads.list({ threadIds: [thread.id], includeHidden: true, archived: false, limit: 1 });
    const hostId = rows.find(item => item.id === thread.id && item.projectId === thread.projectId)?.environmentHostId;
    return hostRoute(thread.projectId, hostId);
  }

  async function checkLaunchPlacement(request: RpcInput<'interviewStart'>['request']) {
    const { environment, projectId } = request;
    if (environment.type === 'provider' && environment.machine?.type !== 'existing')
      throw new WatchFault('INVALID_CONFIG', 'Выберите существующее размещение для интервью.');
    const route = environment.type === 'reuse' ? modelRoute.parse({ kind: 'environment', environmentId: environment.environmentId })
      : await hostRoute(projectId, environment.type === 'host' ? environment.hostId : environment.type === 'provider' &&
        environment.machine?.type === 'existing' ? environment.machine.hostId : undefined);
    const { placement } = await deps.models.resolvePlacement(route);
    if (placement.projectId !== projectId) throw new WatchFault('INVALID_CONFIG', 'Размещение интервью относится к другому проекту.');
  }

  function sameRoot(before: StoredProfile, after: StoredProfile) {
    if (before.root_thread_id !== after.root_thread_id || before.root_start_nonce !== after.root_start_nonce || after.root_start_nonce)
      throw new WatchFault('TARGET_CHANGED', 'Корневой чат изменился. Сверьте предпросмотр.');
  }

  async function start(input: RpcInput<'interviewStart'>) {
    const { requestId, request } = input;
    const assistantId = input.targetAssistantId ?? null;
    const template = input.templateId && input.expectedRevision !== undefined && input.draft
      ? { templateId: input.templateId, expectedRevision: input.expectedRevision, draft: input.draft } : null;
    const hash = payloadHash(assistantId || template ? input : request);
    const pending = starting.get(requestId);
    if (pending) {
      if (pending.hash !== hash) throw new WatchFault('CONFLICT');
      return pending.promise;
    }
    function replay() {
      const previous = byRequest.get(requestId) as Interview | undefined;
      if (previous && previous.request_hash !== hash) throw conflict(previous.revision);
      return previous;
    }
    const prior = replay();
    if (prior && prior.state !== 'failed') return view(await reconcile(prior));
    const promise = (assistantId ? deps.withProfileOperation(assistantId, reserve) : reserve())
      .then(({ row, spawn }) => spawn ? spawnInterview(row, request) : reconcile(row).then(view))
      .finally(() => starting.delete(requestId));
    starting.set(requestId, { hash, promise });
    return promise;

    async function reserve() {
      if (assistantId || template) await checkLaunchPlacement(request);
      const before = assistantId ? deps.profile(assistantId) : null;
      if (before) {
        const root = await deps.targetRoot(before);
        if (root && root.projectId !== request.projectId)
          throw new WatchFault('INVALID_CONFIG', 'Интервью должно проходить в проекте корневого чата.');
      }
      const reservation = tx(() => {
        const previous = replay();
        if (previous && previous.state !== 'failed') return { row: previous, spawn: false };
        const base = assistantId ? target.snapshot(assistantId) : null;
        if (base && before) sameRoot(before, base.row);
        if (template && !previous) deps.checkTemplate(template);
        // The client can reconcile its exact interview even if the start reply was lost.
        const id = previous?.interview_id ?? requestId, nonce = randomUUID(), now = Date.now();
        db.prepare(`INSERT INTO assistant_interviews (interview_id,request_id,request_hash,project_id,nonce,state,created_at,updated_at,
          target_assistant_id,base_digest,source_template_id,source_template_revision)
          VALUES (?,?,?,?,?,'starting',?,?,?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET
            nonce=excluded.nonce,state='starting',updated_at=excluded.updated_at,base_digest=excluded.base_digest`)
          .run(id, requestId, hash, request.projectId, nonce, now, now, assistantId, base?.digest ?? null,
            template?.templateId ?? null, template?.expectedRevision ?? null);
        if (template && !previous)
          db.prepare('INSERT INTO assistant_blueprints (interview_id,blueprint_json,revision) VALUES (?,?,1)')
            .run(id, JSON.stringify(template.draft));
        return { row: interview(id), spawn: true };
      });
      if (reservation.spawn) launching.add(reservation.row.interview_id);
      return reservation;
    }
  }

  async function spawnInterview(row: Interview, request: RpcInput<'interviewStart'>['request']) {
    notify(row.interview_id);
    const metadata = { kind: 'assistant-architect', interviewId: row.interview_id, nonce: row.nonce };
    let spawned: Thread;
    try {
      spawned = await bb.sdk.threads.spawn({ ...request, title: text('Интервью о помощнике'), visibility: 'hidden', pluginMetadata: metadata });
    } catch (error) {
      launching.delete(row.interview_id);
      if (spawnInputRejected(error)) {
        db.prepare("UPDATE assistant_interviews SET state='failed',updated_at=? WHERE interview_id=? AND state='starting' AND nonce=?")
          .run(Date.now(), row.interview_id, row.nonce);
        notify(row.interview_id);
        return view(interview(row.interview_id));
      }
      return view(await reconcile(interview(row.interview_id)));
    }
    launching.delete(row.interview_id);
    if (!matches(spawned, metadata, row) || spawned.visibility !== 'hidden') {
      if (claimFor(spawned.id, null)) eligible.set(spawned.id, false);
      return view(await reconcile(interview(row.interview_id)));
    }
    const linked = tx(() => bind(row, spawned.id, spawned.archivedAt != null));
    if (!eligible.has(spawned.id) || spawned.archivedAt != null) remember(spawned, linked);
    notify(row.interview_id);
    return view(linked);
  }

  async function get({ interviewId }: RpcInput<'interviewGet'>) {
    const row = await reconcile(interview(interviewId));
    if (row.state === 'open' && row.thread_id && !eligible.has(row.thread_id)) {
      const info = await threadInfo(row.thread_id);
      if (info && matches(info.thread, info.metadata, row) && !eligible.has(row.thread_id)) remember(info.thread, row);
    }
    return view(row);
  }

  async function archiveThread(row: Interview): Promise<RpcData<'interviewArchive'>> {
    const threadId = row.thread_id;
    if (!threadId) return view(row);
    const info = await threadInfo(threadId);
    if (!info || info.thread.deletedAt != null) return view(row);
    if (!matches(info.thread, info.metadata, row)) throw new WatchFault('TARGET_CHANGED');
    if (info.thread.archivedAt != null) return view(row);

    const preview = await bb.sdk.threads.experimental_listCascade({ action: 'archive', threadIds: [threadId] }).catch(() => {
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить каскад архивации.');
    });
    const cascade = preview.threads.find(entry => entry.threadId === threadId);
    const hasVisibleDependents = cascade?.cascadeThreadIds.some(id => id !== threadId);
    if (hasVisibleDependents)
      throw new WatchFault('CONFLICT', 'У интервью есть зависимые треды. Сначала разберите их.', row.revision);
    // Even a returned cascade entry omits hidden descendants.
    const dependents = await bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId], includeHidden: true })
      .then(reply => reply.threads.find(entry => entry.threadId === threadId)?.descendantIds)
      .catch(() => undefined);
    if (!dependents) throw new WatchFault('UNAVAILABLE', 'Не удалось проверить зависимые треды интервью.');
    if (dependents.length)
      throw new WatchFault('CONFLICT', 'У интервью есть зависимые треды. Сначала разберите их.', row.revision);
    // BB can omit hidden rows from the preview. Use its single-thread archive.
    const current = await threadInfo(threadId);
    if (!current || current.thread.deletedAt != null) return view(row);
    if (!matches(current.thread, current.metadata, row)) throw new WatchFault('TARGET_CHANGED');
    if (current.thread.archivedAt != null) return view(row);
    try {
      const reply = await bb.sdk.threads.archive({ threadId });
      if (reply.archivedThreadIds.length === 1 && reply.archivedThreadIds[0] === threadId) return view(row);
    } catch { /* A committed archive may have lost its response. */ }
    const actual = await threadInfo(threadId);
    if (actual && matches(actual.thread, actual.metadata, row) && actual.thread.archivedAt != null) return view(row);
    throw new WatchFault('UNAVAILABLE', 'Не удалось подтвердить архивацию треда интервью.');
  }

  async function archive({ interviewId, expectedRevision }: RpcInput<'interviewArchive'>) {
    await reconcile(interview(interviewId));
    const row = tx(() => {
      const current = interview(interviewId);
      if (current.state === 'archived' && (current.revision === expectedRevision || current.revision === expectedRevision + 1))
        return current;
      if (current.revision !== expectedRevision) throw conflict(current.revision);
      if (['starting', 'uncertain'].includes(current.state))
        throw new WatchFault(launching.has(interviewId) ? 'BUSY' : 'LAUNCH_UNCERTAIN');
      db.prepare("UPDATE assistant_interviews SET state='archived',revision=revision+1,updated_at=? WHERE interview_id=?")
        .run(Date.now(), interviewId);
      return interview(interviewId);
    });
    if (row.thread_id) eligible.delete(row.thread_id);
    notify(interviewId);
    let pending = archiving.get(interviewId);
    if (!pending) {
      pending = archiveThread(row).finally(() => archiving.delete(interviewId));
      archiving.set(interviewId, pending);
    }
    return pending;
  }

  function blueprintView(id: string): RpcData<'blueprintGet'> {
    const current = interview(id);
    const row = draft.get(id) as DraftRow | undefined;
    const blueprint = row ? blueprintSchema.parse(JSON.parse(row.blueprint_json)) : null;
    const base = current.target_assistant_id && !row?.apply_request_id ? target.snapshot(current.target_assistant_id) : null;
    return { interviewId: id, revision: row?.revision ?? 0, blueprint,
      applied: row?.apply_request_id != null,
      applyResult: row?.apply_result_json ? blueprintApplyResult.parse(JSON.parse(row.apply_result_json)) : null,
      memoryBudget: blueprint?.outcome === 'new_assistant' ? previewMemory(blueprint, getLocale()) : null,
      ...(base ? { stale: base.digest !== current.base_digest, baseDigest: current.base_digest!, currentDigest: base.digest,
        ...base.revisions, currentRootId: base.row.root_thread_id,
        ...(blueprint?.outcome === 'update_assistant' ? target.preview(base, blueprint) : {}) } : {}) };
  }

  function assertOutcome(row: Interview, blueprint: Blueprint) {
    if (row.source_template_id && blueprint.outcome === 'new_assistant' && blueprint.routines.length)
      throw new WatchFault('FORBIDDEN', 'В шаблонном интервью рутины сохраняются как заготовки.');
    if (row.target_assistant_id ? blueprint.outcome !== 'update_assistant'
      : blueprint.outcome === 'update_assistant' || (row.source_template_id && blueprint.outcome !== 'new_assistant'))
      throw new WatchFault('FORBIDDEN', 'Этот исход недоступен в данном интервью.');
  }

  function writeDraft(input: RpcInput<'blueprintEdit'>, authorize?: () => string, currentDigest?: string, checkedRoot?: StoredProfile) {
    const { interviewId, expectedRevision, blueprint } = input;
    const saved = tx(() => {
      if (authorize && authorize() !== interviewId) throw new WatchFault('FORBIDDEN');
      const row = interview(interviewId);
      const previous = draft.get(interviewId) as DraftRow | undefined;
      const revision = previous?.revision ?? 0;
      if (previous?.apply_request_id && authorize && row.target_assistant_id) throw new WatchFault('FORBIDDEN');
      if (previous?.apply_request_id || expectedRevision !== revision) throw conflict(revision);
      if (row.state !== 'open') throw new WatchFault('FORBIDDEN');
      assertOutcome(row, blueprint);
      if (currentDigest !== undefined) {
        if (!row.target_assistant_id || !checkedRoot || blueprint.outcome !== 'update_assistant') throw new WatchFault('FORBIDDEN');
        const base = target.snapshot(row.target_assistant_id);
        sameRoot(checkedRoot, base.row);
        if (currentDigest !== base.digest) throw new WatchFault('CONFLICT', 'Профиль изменился. Загрузите актуальный предпросмотр.');
        if (target.preview(base, blueprint).diff.operationConflict)
          throw new WatchFault('CONFLICT', 'Проверьте ревизии и лимиты памяти и заготовок.');
        db.prepare('UPDATE assistant_interviews SET base_digest=?,updated_at=? WHERE interview_id=?')
          .run(currentDigest, Date.now(), interviewId);
      }
      db.prepare('INSERT INTO assistant_blueprints (interview_id,blueprint_json,revision) VALUES (?,?,?) ' +
        'ON CONFLICT(interview_id) DO UPDATE SET blueprint_json=excluded.blueprint_json,revision=excluded.revision')
        .run(interviewId, JSON.stringify(blueprint), revision + 1);
      return blueprintView(interviewId);
    });
    notify(interviewId);
    return saved;
  }

  async function rebase(input: RpcInput<'blueprintRebase'>) {
    const { target_assistant_id: id } = interview(input.interviewId);
    if (!id) throw new WatchFault('FORBIDDEN');
    return deps.withProfileOperation(id, async () => {
      const before = deps.profile(id);
      await deps.targetRoot(before);
      return writeDraft(input, undefined, input.currentDigest, before);
    });
  }

  function catalogScope(id: string) {
    const row = interview(id);
    const saved = draft.get(id) as DraftRow | undefined;
    const applied = saved?.apply_request_id != null;
    if (row.target_assistant_id && applied) throw new WatchFault('FORBIDDEN');
    return { targetAssistantId: row.target_assistant_id, mode: view(row).mode, revision: saved?.revision ?? 0, applied };
  }

  function templateDraftForCatalog(id: string) {
    const saved = draft.get(id) as DraftRow | undefined;
    return saved && !saved.apply_request_id ? blueprintSchema.parse(JSON.parse(saved.blueprint_json)) : null;
  }

  async function checkTargetContext(assistantId: string) {
    const before = deps.profile(assistantId);
    await deps.targetRoot(before);
    return before;
  }

  function targetCatalog(before: StoredProfile, route: ModelRoute | null, id: string, cursor?: string) {
    const scope = catalogScope(id);
    if (scope.targetAssistantId !== before.id) throw new WatchFault('FORBIDDEN');
    const base = target.snapshot(before.id);
    sameRoot(before, base.row);
    return target.catalog(base, route, id, scope.revision, cursor);
  }

  async function checkPlacement(blueprint: Blueprint, route?: ModelRoute) {
    const selected = blueprint.outcome === 'new_assistant' ? blueprint.profile.preferences
      : blueprint.outcome === 'one_off' ? blueprint.preferences : null;
    const specs = blueprint.outcome === 'new_assistant' ? blueprint.routines : blueprint.outcome === 'add_routine' ? [blueprint.routine] : [];
    const projectIds = new Set(specs.map(spec => spec.projectId));
    if (selected?.projectId) projectIds.add(selected.projectId);
    if (projectIds.size) {
      const projects = await bb.sdk.projects.list({ includePersonal: true }).catch(() => { throw new WatchFault('UNAVAILABLE'); });
      if ([...projectIds].some(id => !projects.some(project => project.id === id)))
        throw new WatchFault('NOT_FOUND', 'Выбранный проект недоступен.');
    }
    if (route && (blueprint.outcome === 'new_assistant' || blueprint.outcome === 'update_assistant')) {
      const { projectId, hostId, model } = blueprint.profile.preferences;
      const { placement } = await deps.models.resolvePlacement(route);
      // An explicit host with no project launches the first chat in BB's personal workspace.
      const changed = (hostId && (hostId !== placement.hostId || projectId !== placement.projectId)) ||
        (projectId && projectId !== placement.projectId);
      const future = changed ? profileHostRoute(hostId ?? placement.hostId, projectId) : route;
      if (model) {
        const input = { route: future, tier: 'architect' as const, providerId: model.providerId, selectedModel: model.model,
          reasoningLevel: model.reasoningLevel, ...(model.serviceTier ? { serviceTier: model.serviceTier } : {}), refresh: true as const };
        const catalog = await deps.models.page(input);
        if (!catalog.recommendation) throw new WatchFault('INVALID_CONFIG', 'Проверьте модель и режим на выбранном размещении.');
        return catalog.recommendation;
      } else if (future !== route) await deps.models.resolvePlacement(future);
      return;
    }
    if (!selected) return;
    const { projectId, hostId, model } = selected;
    if (hostId) {
      const hosts = await bb.sdk.hosts.list().catch(() => { throw new WatchFault('UNAVAILABLE'); });
      const host = hosts.find(host => host.id === hostId);
      if (!host) throw new WatchFault('NOT_FOUND', 'Выбранная машина недоступна.');
      if (host.status !== 'connected' || host.lifecycle.phase !== 'active')
        throw new WatchFault('UNAVAILABLE', 'Выбранная машина сейчас недоступна.');
    }
    if (!model) return;
    const options = { ...(projectId ? { projectId } : {}), providerId: model.providerId };
    const catalog = await bb.sdk.providers.models(hostId ? { ...options, hostId } : options).catch(() => {
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить доступные модели.');
    });
    if (catalog.modelLoadError) throw new WatchFault('UNAVAILABLE', 'Не удалось проверить доступные модели.');
    if (!catalog.models.some(option => option.model === model.model || option.id === model.model))
      throw new WatchFault('NOT_FOUND', 'Выбранная модель недоступна.');
  }

  function assertApply(input: ApplyInput, hash: string) {
    const { interviewId, requestId, expectedRevision } = input;
    const prior = byApplyRequest.get(requestId) as { interview_id: string; apply_hash: string } | undefined;
    const row = interview(interviewId);
    const current = draft.get(interviewId) as DraftRow | undefined;
    const revision = current?.revision ?? 0;
    if (prior && (prior.interview_id !== interviewId || prior.apply_hash !== hash)) throw conflict(revision);
    if (prior && current?.apply_result_json)
      return { applied: blueprintApplyResult.parse(JSON.parse(current.apply_result_json)) } as const;
    if (current?.apply_request_id || revision !== expectedRevision) throw conflict(revision);
    if (row.state !== 'open') throw new WatchFault('FORBIDDEN');
    if (!current) throw new WatchFault('NOT_FOUND', 'Черновик ещё не сохранён.');
    const blueprint = blueprintSchema.parse(JSON.parse(current.blueprint_json));
    assertOutcome(row, blueprint);
    return { blueprint, row } as const;
  }

  function freeze(input: ApplyInput, hash: string, result: BlueprintApplyResult) {
    db.prepare('UPDATE assistant_blueprints SET apply_request_id=?,apply_hash=?,apply_result_json=?,applied_at=? WHERE interview_id=?')
      .run(input.requestId, hash, JSON.stringify(result), Date.now(), input.interviewId);
    return result;
  }

  async function applyTarget(input: ApplyInput, hash: string, assistantId: string, blueprint: Extract<Blueprint, { outcome: 'update_assistant' }>,
    projectId: string) {
    return deps.withProfileOperation(assistantId, async () => {
      const before = deps.profile(assistantId);
      const root = await deps.targetRoot(before);
      if ((input.confirmedRootId ?? null) !== before.root_thread_id)
        throw new WatchFault('TARGET_CHANGED', 'Подтвердите актуальный корневой чат в предпросмотре.');
      const placement = blueprint.profile.preferences;
      const route = root ? await threadRoute(root) : placement.hostId
        ? profileHostRoute(placement.hostId, placement.projectId) : await hostRoute(placement.projectId ?? projectId);
      const model = await checkPlacement(blueprint, route);
      // Recheck BB after model discovery, immediately before the local transaction.
      if (root) await deps.targetRoot(before);
      return tx(() => {
        const current = assertApply(input, hash);
        if (current.applied) return current.applied;
        if (current.row.target_assistant_id !== assistantId || current.blueprint.outcome !== 'update_assistant')
          throw new WatchFault('FORBIDDEN');
        const base = target.snapshot(assistantId);
        sameRoot(before, base.row);
        const { profileRevision, instructionsRevision, pushRevision } = base.revisions;
        if (input.baseDigest !== current.row.base_digest || input.baseDigest !== base.digest ||
          input.expectedProfileRevision !== profileRevision || input.expectedInstructionsRevision !== instructionsRevision ||
          input.expectedPushRevision !== pushRevision)
          throw new WatchFault('CONFLICT', 'Профиль изменился. Сверьте предложение с текущим состоянием.');
        if (model) current.blueprint.profile.preferences.model = model;
        return freeze(input, hash, target.apply(base, current.blueprint));
      });
    });
  }

  async function applyOnce(input: ApplyInput, hash: string) {
    const initial = assertApply(input, hash);
    let applied: BlueprintApplyResult;
    if (initial.applied) {
      applied = initial.applied;
    } else {
      const { blueprint, row } = initial;
      if (blueprint.outcome === 'update_assistant') {
        const updated = await applyTarget(input, hash, row.target_assistant_id!, blueprint, row.project_id);
        notify(input.interviewId);
        invalidate(['assistants', 'attention']);
        for (const tag of ['memory', 'push', 'routines']) invalidate([tag, row.target_assistant_id!]);
        return updated;
      }
      const owner = blueprint.outcome === 'add_routine' || (blueprint.outcome === 'one_off' && blueprint.destination === 'work')
        ? blueprint.assistantId : null;
      let route: ModelRoute | undefined;
      if (blueprint.outcome === 'new_assistant' && (row.source_template_id || blueprint.profile.preferences.model)) {
        const { projectId, hostId } = blueprint.profile.preferences;
        if (hostId) route = profileHostRoute(hostId, projectId);
        else {
          const info = await threadInfo(row.thread_id!);
          route = info ? await threadRoute(info.thread) : await hostRoute(row.project_id);
        }
      }
      const [active, model] = await Promise.all([owner ? deps.activeAssistant(owner) : null, checkPlacement(blueprint, route)]);
      applied = tx(() => {
        const current = assertApply(input, hash);
        if (current.applied) return current.applied;
        if (active) {
          const profile = deps.profile(active.id);
          if (profile.root_thread_id !== active.root_thread_id || profile.root_start_nonce !== active.root_start_nonce)
            throw new WatchFault('TARGET_CHANGED');
        }
        function reserve(assistantId: string, spec: RpcInput<'routineCreate'>['spec']): AppliedRoutine {
          const routine = deps.routines.reserveCreateInTransaction({ assistantId, requestId: randomUUID(), spec });
          return { routineId: routine.id, name: spec.name, kind: spec.kind, status: routine.state };
        }
        let result: BlueprintApplyResult;
        if (blueprint.outcome === 'new_assistant') {
          const assistantId = 'asst_' + randomUUID();
          if (model) blueprint.profile.preferences.model = model;
          deps.saveProfile(assistantId, blueprint.profile);
          if (current.row.source_template_id)
            db.prepare("UPDATE assistant_profiles SET template_id=?,onboarding_state='closed' WHERE id=?")
              .run(current.row.source_template_id, assistantId);
          deps.memory.seedInTransaction(assistantId, blueprint.memory);
          deps.push.saveInTransaction({ assistantId, expectedRevision: 0, ...blueprint.push });
          for (const seed of blueprint.routineSeeds ?? []) insertRoutineSeed(db, assistantId, seed, Date.now());
          result = { outcome: blueprint.outcome, assistantId, routines: blueprint.routines.map(spec => reserve(assistantId, spec)) };
        } else if (blueprint.outcome === 'add_routine') {
          const { assistantId, routine } = blueprint;
          result = { outcome: blueprint.outcome, assistantId, routine: reserve(assistantId, routine) };
        } else {
          const { version: _version, rationale: _rationale, ...transition } = blueprint;
          result = transition;
        }
        return freeze(input, hash, result);
      });
      notify(input.interviewId);
      invalidate(['assistants', 'attention']);
      if (applied.outcome !== 'one_off') {
        invalidate(['routines', applied.assistantId]);
        if (applied.outcome === 'new_assistant') {
          invalidate(['memory', applied.assistantId]);
          invalidate(['push', applied.assistantId]);
        }
      }
    }
    if (applied.outcome === 'one_off' || applied.outcome === 'update_assistant') return applied;

    const { assistantId } = applied;
    async function finish(routine: AppliedRoutine): Promise<AppliedRoutine> {
      if (routine.status !== 'pending') return routine;
      const { routineId, name, kind } = routine;
      try {
        const row = await deps.routines.materializeReserved({ assistantId, routineId });
        return { routineId, name, kind, status: row?.state ?? 'deleted',
          ...(row?.health ? { message: new WatchFault(row.health).message } : {}) };
      } catch (error) {
        return { routineId, name, kind, status: readRoutine(db, routineId)?.state ?? 'deleted', message: failure(error, getLocale()).message };
      }
    }
    const routines = applied.outcome === 'new_assistant' ? applied.routines : [applied.routine];
    if (!routines.some(routine => routine.status === 'pending')) return applied;
    // Persist reported outcomes. Pending intents survive process exit and
    // materialization reuses the saved operation when the same request replays.
    const settled = await Promise.all(routines.map(finish));
    const result = applied.outcome === 'new_assistant' ? { ...applied, routines: settled } : { ...applied, routine: settled[0] };
    db.prepare('UPDATE assistant_blueprints SET apply_result_json=? WHERE interview_id=? AND apply_request_id=?')
      .run(JSON.stringify(result), input.interviewId, input.requestId);
    notify(input.interviewId);
    return result;
  }

  function apply(input: ApplyInput) {
    const { requestId, ...payload } = input;
    const targeted = interview(input.interviewId).target_assistant_id;
    if (!targeted && Object.keys(payload).length !== 2) throw new WatchFault('INVALID_CONFIG');
    const hash = payloadHash(payload);
    const pending = applying.get(input.interviewId);
    if (pending) {
      if (pending.requestId !== requestId || pending.hash !== hash)
        throw conflict((draft.get(input.interviewId) as DraftRow | undefined)?.revision ?? 0);
      return pending.promise;
    }
    const promise = applyOnce(input, hash).finally(() => applying.delete(input.interviewId));
    applying.set(input.interviewId, { requestId, hash, promise });
    return promise;
  }

  return {
    claimFor, configure, threadInfo, start, get, archive, edit: writeDraft, rebase, apply, blueprintView,
    catalogScope, checkTargetContext, targetCatalog, templateDraftForCatalog, threadRoute, placements,
    revoked: (threadId: string) => eligible.get(threadId) === false,
    active({ scope }: RpcInput<'interviewActive'>) {
      const row = (scope ? 'targetAssistantId' in scope ? byTargetLatest.get(scope.targetAssistantId)
        : byTemplateLatest.get(scope.templateId) : byLatest.get()) as Interview | undefined;
      return row ? get({ interviewId: row.interview_id }) : null;
    },
  };
}
