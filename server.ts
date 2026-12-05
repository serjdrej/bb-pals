import { storageMigrations } from './storage-migrations.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { immediateTransaction, type StoredProfile } from './assistant-storage.ts';
import { registerAssistantTools } from './assistant-tools.ts';
import { architectToolNames, autonomyToolNames, workRoles, workToolNames } from './work-roles.ts';
import { architectService } from './architect-service.ts';
import { architectProtocol, registerArchitectTools } from './architect-tools.ts';
import { workObserver, type ObserverOptions } from './work-observer.ts';
import { registerWorkReport, workProtocol } from './work-report-tool.ts';
import { workResultGet } from './work-results.ts';
import { pushService, type PushItem } from './push-service.ts';
import { prEnrichment } from './pr-enrichment.ts';
import { inboxService, inboxTags } from './inbox-service.ts';
import { memoryService } from './memory-service.ts';
import { mentionProvider } from './mention-provider.ts';
import { spawnInputRejected, workLaunchService } from './work-launch-service.ts';
import { classifyThreadRole, type ThreadRoleInput } from './thread-roles.ts';
import type { NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { assistantAvatar, assistantsRpc, handoffSourceTag, localeState, preferences, sessionTag, type AssistantAvatar, type AssistantPreferences, type Result, type WatchTarget, type WatchView } from './rpc.ts';
import { defaultLocaleState, localeStorageKey, type Locale } from './i18n.ts';
import { serverTranslator } from './server-i18n.ts';
import { automaticAvatar, resolveAvatarDisplay } from './avatars.ts';
import { automationsAdapter, failure, recipient, WatchFault, type Automation } from './automations-adapter.ts';
import { acceptWatchBatch, inboxUpgradeReason, watchService } from './watch-service.ts';
import { routineService } from './routine-service.ts';
import { attentionService } from './attention-service.ts';
import { handoffDeliveryError, handoffService } from './handoff-service.ts';
import { modelAdvisor, modelPlacements } from './model-advisor.ts';
import { templateService } from './template-service.ts';
import { autonomyService, readGlobalAutonomy } from './autonomy-service.ts';
import { autonomyGate } from './autonomy-gate.ts';
import { approvalProtocol, diagnosticProtocol, registerAutonomyTools } from './autonomy-tools.ts';
import { approvalService } from './approval-service.ts';
import type { executePullAction } from './pr-executor.ts';
import { dispatchHook } from './dispatch-hook.ts';
import { worktreeGuard } from './worktree-guard.ts';
import { getDecision, listDecisions, pruneDecisions, pruneOperationalTables, recordDecision } from './decision-log.ts';
import { pauseService } from './pause-service.ts';
import { quotaService } from './quota-service.ts';
import { todayService } from './today-service.ts';
import { sessionFreshness } from './session-freshness.ts';
import { registerPalsCli, type PalsCliProfile } from './pals-cli.ts';

async function readLocale(bb: BbPluginApi) {
  const stored = localeState.safeParse(await bb.storage.kv.get(localeStorageKey));
  return stored.success ? stored.data : defaultLocaleState;
}

interface ProfileRow extends StoredProfile {
  avatar_json: string | null;
  watch_revision: number;
  watch_project_id: string | null;
  watch_automation_id: string | null;
  created_at: number;
  updated_at: number | null;
}

const emptyPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };

function parseAvatar(json: string | null): AssistantAvatar | null {
  if (json === null) return null;
  try {
    return assistantAvatar.safeParse(JSON.parse(json)).data ?? null;
  } catch {
    return null;
  }
}

export default async function plugin(bb: BbPluginApi) {
  const { resolved } = await readLocale(bb).catch(() => defaultLocaleState);
  registerAssistants(bb, watchService(), { initialLocale: resolved });
}

export function registerAssistants(bb: BbPluginApi, service: ReturnType<typeof watchService>,
  options: ObserverOptions & {
    initialLocale?: Locale; routineGithub?: Parameters<typeof watchService>[1]; approvalGithub?: Parameters<typeof executePullAction>[3];
  } = {}) {
  let locale: Locale = options.initialLocale ?? defaultLocaleState.resolved;
  const getLocale = () => locale;
  const text = serverTranslator(getLocale);
  async function result<T>(action: () => Promise<T> | T): Promise<Result<T>> {
    try { return { ok: true, data: await action() }; } catch (error) { return failure(error, locale); }
  }
  async function localizeFault<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      if (error instanceof WatchFault) throw new WatchFault(error.code, text(error.message), error.currentRevision);
      throw error;
    }
  }
  const settings = bb.settings.define({
    threadId: {
      type: 'string',
      label: text('ID существующего треда'),
      description: text('Импортирует существующий тред в раздел «Pals».'),
      default: '',
    },
  });
  const db = bb.storage.database();
  db.exec('PRAGMA foreign_keys = ON');
  bb.storage.migrate(db, storageMigrations);
  // Until startup has checked a linked root, keep it out of mention context.
  db.exec('UPDATE assistant_profiles SET archived_at=0 WHERE root_thread_id IS NOT NULL AND archived_at IS NULL');

  const readProfile = db.prepare('SELECT * FROM assistant_profiles WHERE id = ?');
  const readProfiles = db.prepare('SELECT * FROM assistant_profiles ORDER BY created_at, id');
  const importProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, created_at)
    VALUES (?, ?, '', ?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const saveProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, avatar_json, created_at, updated_at, instructions_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, instructions = excluded.instructions, preferences_json = excluded.preferences_json,
      avatar_json = excluded.avatar_json, updated_at = excluded.updated_at,
      instructions_revision = instructions_revision + (instructions <> excluded.instructions),
      instructions_updated_at = CASE WHEN instructions <> excluded.instructions THEN excluded.updated_at ELSE instructions_updated_at END
  `);
  function writeProfile(id: string, name: string, instructions: string, selected: AssistantPreferences, avatarJson: string | null) {
    const now = Date.now();
    saveProfile.run(id, name, instructions, JSON.stringify(selected), avatarJson, now, now, now);
  }
  const deleteProfile = db.prepare('DELETE FROM assistant_profiles WHERE id = ?');
  const operations = new Set<string>();
  const invalidate = (tags: string[]) => bb.rpc.experimental_invalidate(tags);
  function invalidateConfiguration(tags: string[]) {
    const memoryIndex = tags.indexOf('memory');
    const assistantId = memoryIndex < 0 ? tags.find(tag => tag.startsWith('autonomy:'))?.slice('autonomy:'.length) : tags[memoryIndex + 1];
    if (assistantId) {
      try { sessions.changed(assistantId); }
      catch { bb.log.warn('Не удалось сохранить состояние конфигурации корневого чата.'); }
      invalidate(memoryIndex < 0 ? [...tags, sessionTag(assistantId)] : tags);
    } else invalidate(tags);
  }
  const refresh = () => invalidate(['assistants', 'attention']);
  settings.onChange(refresh);

  const transaction = immediateTransaction(db);
  bb.experimental_hooks.on('message.dispatch', dispatchHook(bb, db, transaction, options.now, getLocale));
  bb.experimental_hooks.on('thread.delete_finalize', async ({ threadId }) => {
    // Never block BB thread deletion: local SQLite state is updated transactionally,
    // Automation pauses are best-effort with a short timeout, and the answer is always proceed.
    const pauseTargets: WatchTarget[] = [];
    let ownerId: string | undefined;
    let workLaunchGone = false;
    try {
      const at = (options.now ?? Date.now)();
      workLaunchGone = transaction(() => {
        const owner = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?').get(threadId) as { id: string } | undefined;
        ownerId = owner?.id;
        if (owner) {
          const legacy = profile(owner.id);
          if (legacy.watch_project_id && legacy.watch_automation_id)
            pauseTargets.push({ projectId: legacy.watch_project_id, automationId: legacy.watch_automation_id });
          db.prepare(`UPDATE assistant_profiles SET root_thread_id=NULL,root_start_nonce=NULL,archived_at=NULL
            WHERE id=? AND root_thread_id=?`).run(owner.id, threadId);
          db.prepare('DELETE FROM assistant_root_sessions WHERE assistant_id=?').run(owner.id);
          const rows = db.prepare(`SELECT project_id,automation_id FROM assistant_routines
            WHERE assistant_id=? AND automation_id IS NOT NULL AND state NOT IN ('detached','deleted')`)
            .all(owner.id) as { project_id: string; automation_id: string }[];
          for (const row of rows) pauseTargets.push({ projectId: row.project_id, automationId: row.automation_id });
          resetRoutinesForRootLoss(owner.id, at);
          recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId: owner.id, threadId,
            action: 'config_apply', policy: 'root_thread_deleted', outcome: 'allowed',
            reason: 'Корневой чат удалён.' }, at);
        }
        const launchGone = db.prepare(`UPDATE assistant_work_launches
          SET observe_state='gone',observe_revision=observe_revision+1,idle_due_at=NULL,updated_at=?
          WHERE thread_id=? AND state='linked' AND observe_state<>'gone'`).run(at, threadId).changes > 0;
        db.prepare(`UPDATE assistant_interviews SET state='archived',revision=revision+1,updated_at=?
          WHERE thread_id=? AND state IN ('starting','open','uncertain')`).run(at, threadId);
        return launchGone;
      });
    } catch (error) {
      bb.log.warn(`Не удалось обработать удаление треда ${threadId}: ${String(error)}`);
    }
    await pauseAutomationTargets(pauseTargets);
    if (workLaunchGone) {
      gate.wake();
      invalidate(['today', 'inbox']);
    }
    if (ownerId) invalidate(['assistants', 'today', 'attention', 'routines', sessionTag(ownerId), ownerId]);
    return { action: 'proceed' as const };
  });
  const autonomy = autonomyService(bb, db, transaction, invalidateConfiguration, options.now, () => gate.policyChanged(), getLocale);
  function pruneDecisionLog() {
    try {
      const at = (options.now ?? Date.now)();
      if (pruneDecisions(db, at) + pruneOperationalTables(db, at)) invalidate(['decisions']);
    } catch {
      bb.log.warn('Не удалось очистить журнал решений.');
    }
  }
  pruneDecisionLog();
  const retentionTimer = setInterval(pruneDecisionLog, 60 * 60 * 1000).unref();
  bb.onDispose(() => clearInterval(retentionTimer));
  const workThread = db.prepare(`SELECT 1 FROM assistant_work_launches WHERE thread_id=?
    UNION ALL SELECT 1 FROM assistant_inbox_items WHERE work_thread_id=? LIMIT 1`);
  const knownWork = (threadId: string) => !!workThread.get(threadId, threadId);
  const setMentionArchive = db.prepare('UPDATE assistant_profiles SET archived_at=? WHERE root_thread_id=? AND archived_at IS NOT ?');
  let mentionRootChanges: Map<string, number | null> | undefined;
  function trackMentionRoot(id: string, archivedAt: number | null) {
    mentionRootChanges?.set(id, archivedAt);
    if (setMentionArchive.run(archivedAt, id, archivedAt).changes) invalidate(['today']);
  }
  for (const event of ['thread.archived', 'thread.unarchived', 'thread.deleted'] as const)
    bb.events.on(event, ({ thread }) => {
      trackMentionRoot(thread.id, thread.deletedAt ?? thread.archivedAt);
      if (event === 'thread.deleted') invalidate([handoffSourceTag(thread.id)]);
    });
  const rootOwner = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  const bindRoot = db.prepare(`UPDATE assistant_profiles SET root_thread_id=?, root_start_nonce=NULL,
    onboarding_state=CASE WHEN onboarding_state='offered' THEN 'closed' ELSE onboarding_state END
    WHERE id=? AND root_thread_id IS NULL AND root_start_nonce IS ?`);
  function roleOf(thread: ThreadRoleInput['thread'], pluginMetadata: ThreadRoleInput['pluginMetadata'],
    pluginOrigin: boolean, historical = false, imported = false) {
    const owner = rootOwner.get(thread.id) as { id: string } | undefined;
    const claimant = typeof pluginMetadata?.assistantId === 'string'
      ? readProfile.get(pluginMetadata.assistantId) as ProfileRow | undefined : undefined;
    return classifyThreadRole({
      thread, pluginMetadata, pluginOrigin, historical, imported,
      knownWork: knownWork(thread.id), boundAssistantId: owner?.id,
      pendingNonce: claimant?.root_start_nonce, interview: architect.claimFor(thread.id, pluginMetadata),
    });
  }

  type Thread = Awaited<ReturnType<typeof bb.sdk.threads.list>>[number];
  async function withMetadata<T extends { id: string }>(page: T[]) {
    if (!page.length) return [];
    // A successful batch omits absent namespaces. A rejected batch aborts the
    // scan, so it cannot grant a binding or advance the reconciliation marker.
    const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map(t => t.id) });
    const metadata = new Map(threads.map(item => [item.threadId, item.metadata]));
    return page.map(thread => ({ thread, pluginMetadata: metadata.get(thread.id) ?? {} }));
  }

  async function ownedThreads(archived: boolean) {
    const entries = [];
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.threads.list({ includeHidden: true, originPluginId: bb.pluginId, archived, limit: 200, offset });
      for (const entry of await withMetadata(page)) {
        // Discard excluded roles early on large historical scans. Recheck the
        // local ownership of surviving candidates together at binding time.
        const role = roleOf(entry.thread, entry.pluginMetadata, entry.thread.originPluginId === bb.pluginId, true);
        if (role.role !== 'work' && role.role !== 'foreign' && role.role !== 'architect') entries.push(entry);
      }
      if (page.length < 200) break;
    }
    return entries;
  }

  // Includes explicitly configured imports and older external thr_* rows,
  // even when the setting has since moved to a different thread.
  async function configuredThreads(ids: string[]) {
    const entries = [];
    for (let i = 0; i < ids.length; i += 200) {
      const query = { threadIds: ids.slice(i, i + 200), includeHidden: true, limit: 200 };
      const pages = await Promise.all([false, true].map(archived => bb.sdk.threads.list({ ...query, archived })));
      for (const page of pages) entries.push(...await withMetadata(page));
    }
    return entries;
  }

  const markerKey = 'assistant-roots-v4';
  function matchesRootOwner(thread: Pick<Thread, 'id' | 'originKind' | 'lifecycleOwnerThreadId' | 'originPluginId'>,
    metadata: Record<string, unknown>, id: string) {
    if (thread.originKind === 'fork' || thread.lifecycleOwnerThreadId != null) return false;
    if (thread.id !== id) return thread.originPluginId === bb.pluginId && metadata.assistantId === id;
    // An explicitly imported root can predate plugin attribution.
    return metadata.assistantId === id || (metadata.assistantId === undefined && metadata.kind !== 'assistant-root');
  }
  type HistoricalClaim = { threadId: string; assistantId: string };
  // A pending operation from a previous load may have multiple claimants.
  // Reconcile it before accepting its first synchronous configure on this load.
  let disputedRoots = new Set((readProfiles.all() as ProfileRow[]).filter(p => p.root_start_nonce).map(p => p.id));
  async function scanThreads() {
    const changed = new Map<string, number | null>();
    mentionRootChanges = changed;
    const [{ threadId }, marker] = await Promise.all([settings.get(), bb.storage.kv.get<HistoricalClaim[]>(markerKey)]);
    const importedId = threadId.trim();
    const profiles = readProfiles.all() as ProfileRow[];
    const entries = new Map<string, Awaited<ReturnType<typeof withMetadata<Thread>>>[number]>();
    if (!marker || profiles.some(p => p.root_start_nonce)) {
      for (const page of await Promise.all([ownedThreads(false), ownedThreads(true)]))
        for (const entry of page) entries.set(entry.thread.id, entry);
    }
    const previousClaims = new Map(marker?.map(c => [c.threadId, c.assistantId]));
    const ids = new Set([importedId, ...previousClaims.keys()]);
    for (const p of profiles) {
      if (p.root_thread_id) ids.add(p.root_thread_id);
      else if (!marker && p.id.startsWith('thr_')) ids.add(p.id);
    }
    for (const entry of await configuredThreads([...ids].filter(id => id && !entries.has(id))))
      entries.set(entry.thread.id, entry);

    const threads = new Map<string, Thread>();
    const conflicts = new Set<string>();
    // Remember older external imports that BB temporarily omitted, even after
    // the one-time window for anonymous plugin-owned roots closes.
    const retry: HistoricalClaim[] = profiles
      .filter(p => p.id.startsWith('thr_') && !p.root_thread_id && !entries.has(p.id)
        && (!marker || previousClaims.get(p.id) === p.id))
      .map(p => ({ threadId: p.id, assistantId: p.id }));
    const newlyBound: string[] = [];
    let mentionArchiveChanged = false;
    transaction(() => {
      const candidates = new Map<string, { thread: Thread; nonce: string | null }[]>();
      for (const { thread, pluginMetadata } of entries.values()) {
        const historical = !marker || (previousClaims.has(thread.id) && previousClaims.get(thread.id) === pluginMetadata.assistantId);
        const imported = thread.id === importedId || previousClaims.get(thread.id) === thread.id
          || (!marker && thread.id.startsWith('thr_') && !!readProfile.get(thread.id));
        const role = roleOf(thread, pluginMetadata, thread.originPluginId === bb.pluginId, historical, imported);
        if (role.role === 'root') {
          threads.set(role.assistantId, thread);
        } else if (role.role === 'pending' || role.role === 'legacy') {
          const candidatesForProfile = candidates.get(role.assistantId) ?? [];
          candidatesForProfile.push({ thread, nonce: role.role === 'pending' ? role.nonce : null });
          candidates.set(role.assistantId, candidatesForProfile);
        }
      }
      for (const [id, claims] of candidates) {
        if (threads.has(id)) continue;
        if (claims.length > 1) {
          conflicts.add(id);
          bb.log.warn(`Несколько тредов претендуют на профиль ${id}: ${claims.map(c => c.thread.id).join(', ')}`);
          for (const { thread } of claims) retry.push({ threadId: thread.id, assistantId: id });
          continue;
        }
        const [{ thread, nonce }] = claims;
        if (id === thread.id)
          importProfile.run(id, thread.title || thread.titleFallback || text('Помощник'), JSON.stringify(emptyPreferences), thread.createdAt);
        if (bindRoot.run(thread.id, id, nonce).changes) {
          threads.set(id, thread);
          newlyBound.push(id);
        }
      }
      for (const thread of threads.values()) {
        const eventArchive = changed.get(thread.id);
        const archivedAt = eventArchive === undefined ? thread.deletedAt ?? thread.archivedAt : eventArchive;
        if (setMentionArchive.run(archivedAt, thread.id, archivedAt).changes) mentionArchiveChanged = true;
      }
    });
    if (mentionArchiveChanged) invalidate(['today']);
    if (newlyBound.length) {
      invalidate(['assistants', 'attention', ...newlyBound.map(id => handoffSourceTag(threads.get(id)!.id))]);
      for (const id of newlyBound) if (threads.get(id)?.archivedAt == null) resumeAfterBinding(id);
    }
    disputedRoots = conflicts;
    if (!marker || JSON.stringify(marker) !== JSON.stringify(retry)) await bb.storage.kv.set(markerKey, retry);
    const unconfirmed = new Set<string>();
    for (const [id, thread] of threads)
      if (!matchesRootOwner(thread, entries.get(thread.id)!.pluginMetadata, id)) unconfirmed.add(id);
    return { threads, conflicts, unconfirmed };
  }

  // Concurrent readers share a complete scan, never a partially collected page.
  let scanning: ReturnType<typeof scanThreads> | undefined;
  function scan() {
    return scanning ??= scanThreads().finally(() => { scanning = undefined; mentionRootChanges = undefined; });
  }
  async function linkedThreads() { return (await scan()).threads; }

  const adapter = automationsAdapter(bb.sdk, getLocale);
  function resetRoutinesForRootLoss(assistantId: string, at: number) {
    db.prepare(`UPDATE assistant_routines
      SET state='waiting_root',automation_id=NULL,external_fingerprint=NULL,revision=revision+1,updated_at=?
      WHERE assistant_id=? AND kind='ritual' AND state IN ('pending','ready','uncertain','failed')`).run(at, assistantId);
  }
  async function pauseAutomationTargets(targets: WatchTarget[]) {
    const unique = [...new Map(targets.map(target => [target.projectId + '/' + target.automationId, target])).values()];
    if (!unique.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), 2000);
      timer.unref();
    });
    try {
      const results = await Promise.allSettled(unique.map(async target => {
        await Promise.race([adapter.setEnabled(target, false), timeout]);
        adapter.invalidate(target.projectId);
      }));
      for (const [index, result] of results.entries())
        if (result.status === 'rejected')
          bb.log.warn(`Не удалось приостановить автоматизацию ${unique[index].automationId} удалённого чата.`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  bb.onDispose(() => service.dispose());
  const updateBinding = db.prepare(`UPDATE assistant_profiles SET watch_project_id=?, watch_automation_id=?,
    watch_revision=watch_revision+1 WHERE id=? AND watch_revision=?`);
  const readWatchOwner = db.prepare('SELECT * FROM assistant_profiles WHERE watch_project_id=? AND watch_automation_id=?');
  const watchOwner = (target: WatchTarget) => readWatchOwner.get(target.projectId, target.automationId) as ProfileRow | undefined;
  const pairLocks = new Set<string>();
  const observed = new Map<string, { revision: number; mode: string; recipient: string | undefined }>();
  const pairKey = (k: WatchTarget) => k.projectId + '/' + k.automationId;
  const profile = (id: string) => {
    const row = readProfile.get(id) as ProfileRow | undefined;
    if (!row) throw new WatchFault('NOT_FOUND');
    return row;
  };
  const targetOf = (row: ProfileRow) =>
    row.watch_project_id && row.watch_automation_id
      ? { projectId: row.watch_project_id, automationId: row.watch_automation_id }
      : null;
  function checkRevision(row: ProfileRow, expected: number) {
    if (row.watch_revision !== expected) throw new WatchFault('CONFLICT');
  }
  function bound(row: ProfileRow, expected: number) {
    checkRevision(row, expected);
    const target = targetOf(row);
    if (!target) throw new WatchFault('UNBOUND');
    return target;
  }
  // Start, save and discard share this profile lock. Acquire both old and new
  // Automation keys before any SDK read, even when changing projects.
  function mutate<T>(id: string, action: () => Promise<T> | T, next?: WatchTarget | null) {
    return result(async () => {
      if (operations.has(id)) throw new WatchFault('BUSY');
      const row = readProfile.get(id) as ProfileRow | undefined;
      const targets = [row && targetOf(row), next];
      const keys = targets.flatMap(k => (k ? [pairKey(k)] : []));
      if (keys.some(key => pairLocks.has(key))) throw new WatchFault('BUSY');
      for (const target of targets) {
        if (!target) continue;
        const routine = db.prepare('SELECT id FROM assistant_routines WHERE project_id=? AND automation_id=?')
          .get(target.projectId, target.automationId) as { id: string } | undefined;
        if (routine && routines.hasPending(routine.id)) throw new WatchFault('BUSY');
      }
      operations.add(id);
      keys.forEach(key => pairLocks.add(key));
      try {
        return await action();
      } finally {
        operations.delete(id);
        keys.forEach(key => pairLocks.delete(key));
        pause.retryAfterOperation(id);
      }
    });
  }
  async function requireThread(id: string) {
    const thread = (await linkedThreads()).get(id);
    profile(id);
    if (!thread) throw new WatchFault('NO_THREAD');
    return thread;
  }
  async function validAutomation(k: WatchTarget) {
    const a = await adapter.get(k);
    if ('problem' in a) throw new WatchFault('INCOMPATIBLE', 'Повреждена запись автоматизации.');
    return a;
  }
  function controlMatches(row: ProfileRow, a: Automation, threadId?: string) {
    const explicit = recipient(a);
    const previous = observed.get(row.id);
    return (
      !!threadId &&
      (explicit === undefined || explicit === threadId) &&
      (!previous ||
        previous.revision !== row.watch_revision ||
        (previous.mode === a.execution.mode && previous.recipient === explicit))
    );
  }
  function remember(row: ProfileRow, a: Automation) {
    observed.set(row.id, { revision: row.watch_revision, mode: a.execution.mode, recipient: recipient(a) });
  }
  type ReadRoot = (id: string) => Promise<{ id: string }>;
  async function actionContext(id: string, revision: number, readThread: ReadRoot = requireThread) {
    const row = profile(id);
    const k = bound(row, revision);
    const [thread, a] = await Promise.all([readThread(id), validAutomation(k)]);
    checkRevision(profile(id), revision);
    if (!controlMatches(row, a, thread.id)) throw new WatchFault('TARGET_CHANGED');
    remember(row, a);
    return { k, a, thread };
  }
  async function installation(id: string, revision: number, readThread: ReadRoot = requireThread) {
    const { k, a, thread } = await actionContext(id, revision, readThread);
    const { version, reason } = service.inspectInstallation(a, thread.id, (await adapter.host(a)).id, locale);
    checkRevision(profile(id), revision);
    if (!version) throw new WatchFault('UNSUPPORTED', reason ?? undefined);
    return { k, version };
  }
  async function watchView(id: string): Promise<WatchView> {
    const thread = (await linkedThreads()).get(id);
    const row = profile(id);
    const target = targetOf(row);
    const base = { id, target, revision: row.watch_revision };
    if (!target) {
      if (row.watch_project_id !== null || row.watch_automation_id !== null)
        return { ...base, state: 'invalid', message: text('Неполная локальная связь. Сбросьте привязку.') };
      return { ...base, state: 'unbound', hasThread: !!thread };
    }
    try {
      const a = await adapter.get(target);
      if ('problem' in a) return { ...base, state: 'invalid', message: text('Повреждена запись автоматизации.') };
      const host = await adapter.host(a);
      const { version, reason } = service.inspectInstallation(a, thread?.id, host.id, locale);
      const history = await adapter.history(target, !!service.pilotVersion(a));
      checkRevision(profile(id), row.watch_revision);
      const control = controlMatches(row, a, thread?.id);
      if (control) remember(row, a);
      const capabilityReason = control ? reason : text('Проверьте получателя и привяжите автоматизацию заново.');
      return {
        ...base,
        state: 'ready',
        name: a.name,
        enabled: a.enabled,
        mode: a.execution.mode,
        trigger: a.trigger,
        host,
        nextRunAt: a.nextRunAt,
        ...history,
        capabilities: {
          control,
          dryRun: control && !!version,
          configRead: control && !!version,
          configWrite: control && !!version?.configWrite,
          inboxDelivery: control && !!version?.inboxDelivery,
        },
        capabilityReason,
        inboxDeliveryReason: control && version ? (version.inboxDelivery ? null : text(inboxUpgradeReason)) : capabilityReason,
      };
    } catch (error) {
      const f = failure(error, locale);
      const state =
        f.code === 'NOT_FOUND' ? 'missing' : f.code === 'INCOMPATIBLE' ? 'incompatible' : 'unavailable';
      if (!['NOT_FOUND', 'INCOMPATIBLE', 'UNAVAILABLE'].includes(f.code)) throw error;
      return { ...base, state, message: f.message };
    } finally {
      checkRevision(profile(id), row.watch_revision);
    }
  }
  async function cascade(threadId: string) {
    const preview = await bb.sdk.threads.experimental_listCascade({ action: 'archive', threadIds: [threadId] });
    const entry = preview.threads.find(t => t.threadId === threadId);
    return entry ? new Set(entry.cascadeThreadIds.filter(id => id !== threadId)).size : null;
  }
  async function archiveWatch(row: ProfileRow) {
    const k = targetOf(row);
    if (!k)
      return row.watch_project_id === null && row.watch_automation_id === null
        ? ('unbound' as const)
        : ('unknown' as const);
    try {
      return (await validAutomation(k)).enabled ? ('enabled' as const) : ('paused' as const);
    } catch {
      return 'unknown' as const;
    }
  }

  const push = pushService(bb, db, options.now, getLocale);
  bb.onDispose(push.dispose);
  const approvals = approvalService(bb, db, transaction, { now: options.now, push: push.approval, runGh: options.approvalGithub }, getLocale);
  void approvals.reconcileApprovals(true).catch(() => bb.log.warn('Не удалось восстановить одобрения.'));
  bb.background.schedule('approval-tick', '* * * * *', () => approvals.reconcileApprovals());
  push.recoverInterruptedSending((options.now ?? Date.now)(), true);
  void push.drainWatchQueue();
  const routines = routineService(bb, db, transaction, adapter, invalidate, {
    github: options.routineGithub, legacyBusy: id => operations.has(id), confirmedRoots,
    pilotVersion: service.pilotVersion,
    onWatcherCommit: () => { void push.drainWatchQueue(); },
    onOperationFinished: id => pause.retryAfterOperation(id),
  }, getLocale);
  bb.onDispose(routines.dispose);
  function resumeAfterBinding(id: string) {
    // start releases its profile lock in finally. A later configure or scan
    // can discover the root independently after a lost spawn response.
    if (!operations.has(id))
      void routines.resumeWaiting(id).catch(() => bb.log.warn('Не удалось восстановить ожидающие ритуалы.'));
  }
  const prRefresh = prEnrichment(bb, db);
  const guard = worktreeGuard(bb, db, transaction, push.tripwire, options.now, invalidateConfiguration);
  const observer = workObserver(bb, db, transaction, prRefresh, push, options, { check: guard, slotReleased: () => gate.wake() }, getLocale);
  const startupScan = scan();
  void startupScan.then(observer.reconcile).catch(error => bb.log.warn(`Сверка при старте отложена: ${String(error)}`));
  void startupScan.then(async ({ threads }) => {
    const owners = db.prepare("SELECT DISTINCT assistant_id FROM assistant_routines WHERE state='waiting_root'")
      .all() as { assistant_id: string }[];
    for (const { assistant_id } of owners) {
      const thread = threads.get(assistant_id);
      if (thread && thread.archivedAt === null) await routines.resumeWaiting(assistant_id);
    }
  }).catch(() => bb.log.warn('Не удалось восстановить ожидающие ритуалы.'));
  const inbox = inboxService(db, transaction, invalidate);
  async function confirmedRoots<T extends ThreadRoleInput['thread'] & { originPluginId: string | null }>(page: T[]) {
    const roots = new Map<string, T>();
    for (const { thread, pluginMetadata } of await withMetadata(page)) {
      const role = roleOf(thread, pluginMetadata, thread.originPluginId === bb.pluginId);
      if (role.role === 'root') roots.set(role.assistantId, thread);
    }
    return roots;
  }
  const attention = attentionService(bb, db, inbox, invalidate, confirmedRoots, options.now);
  const memory = memoryService(db, transaction, profile, invalidateConfiguration);
  bb.ui.registerMentionProvider(mentionProvider(db, memory.context, getLocale));
  async function activeAssistant(id: string) {
    const { threads, conflicts } = await scan();
    const row = profile(id);
    if (conflicts.has(id) || row.root_start_nonce) throw new WatchFault('CONFLICT');
    const thread = threads.get(id);
    if (row.root_thread_id && !thread) throw new WatchFault('UNAVAILABLE', 'Исходный чат недоступен.');
    if (thread?.archivedAt != null) throw new WatchFault('FORBIDDEN', 'Помощник в архиве.');
    return row;
  }
  function observeAutonomousLink(id: string) {
    void observer.reconcileThread(id);
  }
  const work = workLaunchService(bb, db, transaction, profile, async id => { await activeAssistant(id); }, observeAutonomousLink);
  const roles = workRoles(db, bb.pluginId, message => bb.log.warn(message));
  const models = modelAdvisor(bb.sdk, getLocale);
  const gate = autonomyGate(bb, db, transaction, models, work, roles, observeAutonomousLink, options.now, getLocale);
  const confirmedRoot = (id: string) => targetRoot(profile(id));
  const sessions = sessionFreshness(bb, db, transaction, invalidate, {
    readMemory: memory.context, confirmedRoot, withProfileOperation, now: options.now,
  }, getLocale);
  const pause = pauseService(bb, db, transaction, adapter, invalidate, {
    abortSettledForms: approvals.abortSettledForms, recheck: gate.policyChanged,
    checkRoot: confirmedRoot, withProfileOperation: (id, action) => withProfileOperation(id, action, false), now: options.now,
  });
  const quotas = quotaService(bb, db, transaction, invalidate, options.now);
  const today = todayService(db, { approvals, pause, quotas, adapter, invalidate, now: options.now,
    isSubmitting: id => work.isSubmitting(id) || gate.isSubmitting(id), isArchived: observer.isArchived }, getLocale);
  let warmupDisposed = false;
  bb.onDispose(() => { warmupDisposed = true; });
  void startupScan.then(() => {
    if (!warmupDisposed)
      void today.refreshRoutines().catch(() => bb.log.warn('Не удалось проверить рутины при старте.'));
  }, () => {});
  const saveBlueprintProfile = (id: string, { name, instructions, preferences, avatar }: Parameters<
    Parameters<typeof architectService>[4]['saveProfile']>[1]) =>
    writeProfile(id, name, instructions, preferences, avatar === null ? null : JSON.stringify(avatar));
  const templates = templateService(db, transaction, invalidate, { models, memory, push, saveProfile: saveBlueprintProfile }, getLocale);

  async function targetRoot(row: StoredProfile, requireOwnerClaim = false) {
    if (row.root_start_nonce) throw new WatchFault('CONFLICT', 'Запуск корневого чата ещё не завершён.');
    const threadId = row.root_thread_id;
    if (!threadId) return null;
    const read = () => bb.sdk.threads.get({ threadId }).catch(error => {
      if ((error as { status?: number })?.status === 404) throw new WatchFault('TARGET_CHANGED', 'Корневой чат удалён.');
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить корневой чат.');
    });
    const [{ pluginMetadata }] = await withMetadata([await read()]).catch(error => {
      if (error instanceof WatchFault) throw error;
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить привязку корневого чата.');
    });
    const actual = await read();
    if (actual.archivedAt != null || actual.deletedAt != null) throw new WatchFault('FORBIDDEN', 'Корневой чат архивирован или удалён.');
    const role = roleOf(actual, pluginMetadata, actual.originPluginId === bb.pluginId);
    const mismatchedClaim = requireOwnerClaim && !matchesRootOwner(actual, pluginMetadata, row.id);
    if (actual.id !== threadId || actual.originKind === 'fork' || actual.lifecycleOwnerThreadId != null ||
      (pluginMetadata.kind === 'assistant-root' && pluginMetadata.assistantId !== row.id) || mismatchedClaim ||
      role.role !== 'root' || role.assistantId !== row.id)
      throw new WatchFault('TARGET_CHANGED', 'Привязка корневого чата не подтверждена.');
    return actual;
  }

  async function withProfileOperation<T>(id: string, action: () => Promise<T>, retryPause = true) {
    if (operations.has(id)) throw new WatchFault('BUSY');
    operations.add(id);
    try { return await action(); }
    finally {
      operations.delete(id);
      if (retryPause) pause.retryAfterOperation(id);
    }
  }

  // Callers hold the profile lock across the last binding check and initial dispatch.
  const launchingRoots = new Set<string>();
  async function launchRoot(id: string, request: NewThreadRequest, handoff = false) {
    const row = profile(id);
    const startNonce = randomUUID();
    if (!db.prepare(`UPDATE assistant_profiles SET root_start_nonce=? WHERE id=?
      AND root_thread_id IS NULL AND root_start_nonce IS NULL`).run(startNonce, id).changes)
      throw new WatchFault(handoff ? 'TARGET_CHANGED' : 'LAUNCH_UNCERTAIN');
    const offered = row.onboarding_state === 'offered';
    if (offered) invalidate(['assistants']);
    const pluginMetadata = { kind: 'assistant-root', assistantId: id, startNonce };
    launchingRoots.add(startNonce);
    const thread = await bb.sdk.threads.spawn({ ...request, title: row.name, visibility: 'hidden', pluginMetadata })
      .catch((error: unknown) => {
        const fault = handoff ? handoffDeliveryError(error) : undefined;
        if (fault ? fault.code !== 'LAUNCH_UNCERTAIN' : spawnInputRejected(error)) {
          db.prepare('UPDATE assistant_profiles SET root_start_nonce=NULL WHERE id=? AND root_thread_id IS NULL AND root_start_nonce=?')
            .run(id, startNonce);
          if (offered) invalidate(['assistants']);
        }
        throw fault ?? error;
      }).finally(() => launchingRoots.delete(startNonce));
    try {
      const role = roleOf(thread, pluginMetadata, thread.originPluginId === bb.pluginId);
      if (role.role === 'pending' && bindRoot.run(thread.id, id, startNonce).changes) sessions.newRoot(thread.id);
      if ((role.role !== 'root' && role.role !== 'pending') || profile(id).root_thread_id !== thread.id)
        throw new WatchFault('TARGET_CHANGED');
      refresh();
      return { threadId: thread.id };
    } catch (error) {
      throw handoff ? handoffDeliveryError(error) : error;
    }
  }

  async function startProfile(id: string, request: NewThreadRequest) {
    try {
      return await withProfileOperation(id, async () => {
        if (!readProfile.get(id)) throw new Error(text('Профиль помощника не найден.'));
        const { threads, conflicts } = await scan();
        if (conflicts.has(id)) throw new WatchFault('CONFLICT');
        const attached = threads.get(id);
        if (attached) return { threadId: attached.id };
        return launchRoot(id, request);
      });
    } finally {
      if ((readProfile.get(id) as ProfileRow | undefined)?.root_thread_id)
        resumeAfterBinding(id);
    }
  }


  type ProfileUpdate = {
    id: string; name: string; instructions: string; preferences: AssistantPreferences; avatarJson: string | null;
    expectedInstructionsRevision?: number; expectedProfileRevision?: number;
  };
  async function updateProfile({ id, name, instructions, preferences: selected, avatarJson,
    expectedInstructionsRevision, expectedProfileRevision }: ProfileUpdate) {
    if (operations.has(id)) throw new WatchFault('BUSY', 'Подождите, пока откроется чат помощника.');
    const previous = transaction(() => {
      const row = readProfile.get(id) as ProfileRow | undefined;
      if (expectedProfileRevision !== undefined && expectedProfileRevision !== (row?.profile_revision ?? 0))
        throw new WatchFault('CONFLICT');
      if (expectedInstructionsRevision !== undefined && expectedInstructionsRevision !== (row?.instructions_revision ?? 0))
        throw new WatchFault('CONFLICT');
      writeProfile(id, name, instructions, selected, avatarJson);
      return row;
    });
    if (previous && previous.name !== name) {
      operations.add(id);
      try {
        const thread = (await linkedThreads()).get(id);
        if (thread) await bb.sdk.threads.update({ threadId: thread.id, title: name });
      } catch (error) {
        bb.log.warn(`Не удалось обновить заголовок чата помощника ${id}: ${String(error)}`);
      } finally {
        operations.delete(id);
        pause.retryAfterOperation(id);
      }
    }
    invalidateConfiguration(previous && (previous.name !== name || previous.instructions !== instructions)
      ? ['assistants', 'memory', id] : previous ? ['assistants'] : ['assistants', 'attention']);
    return { id };
  }

  function archiveProfile({ id, expectedThreadId, archived, confirmCascade }: {
    id: string; expectedThreadId: string; archived: boolean; confirmCascade: boolean;
  }) {
    return mutate(id, async () => {
      const thread = await requireThread(id);
      if (thread.id !== expectedThreadId) throw new WatchFault('TARGET_CHANGED');
      if (archived && thread.archivedAt === null) {
        if (!confirmCascade)
          throw new WatchFault('CONFLICT', 'Подтвердите архивацию с возможными зависимыми тредами.');
        await cascade(thread.id);
      }
      // Pause before BB archives the root and can change its agent schedules itself.
      const routineFailures = archived ? await routines.pauseForArchive(id) : [];
      let affectedThreadIds: string[] = [];
      if (archived !== (thread.archivedAt !== null)) {
        const args = { threadId: thread.id };
        if (archived) {
          affectedThreadIds = (await bb.sdk.threads.archive(args)).archivedThreadIds;
          for (const threadId of affectedThreadIds) trackMentionRoot(threadId, Date.now());
        } else {
          await bb.sdk.threads.unarchive(args);
          trackMentionRoot(thread.id, null);
          affectedThreadIds = [thread.id];
        }
        refresh();
      }
      const actual = await requireThread(id);
      if (actual.id !== expectedThreadId) throw new WatchFault('TARGET_CHANGED');
      const k = targetOf(profile(id));
      if (k) adapter.invalidate(k.projectId);
      return { id, archived: actual.archivedAt !== null, affectedThreadIds,
        ...(routineFailures.length ? { routineFailures } : {}) };
    });
  }

  const architect = architectService(bb, db, transaction, invalidateConfiguration, {
    hasRoleConflict: id => !!rootOwner.get(id) || knownWork(id),
    saveProfile: saveBlueprintProfile, activeAssistant, profile, push, memory, routines, models,
    checkTemplate: templates.current, targetRoot, withProfileOperation,
  }, getLocale);
  const handoff = handoffService(bb, db, knownWork, {
    async withProfileOperation(id, action) {
      const previous = (readProfile.get(id) as ProfileRow | undefined)?.root_thread_id;
      try { return await withProfileOperation(id, action); }
      finally {
        const current = (readProfile.get(id) as ProfileRow | undefined)?.root_thread_id;
        if (current && current !== previous) resumeAfterBinding(id);
      }
    },
    async destination(id, sourceThreadId) {
      let row = profile(id);
      if (!row.root_thread_id && !row.root_start_nonce) {
        await scan();
        row = profile(id);
      }
      if (row.root_thread_id === sourceThreadId || id === sourceThreadId)
        throw new WatchFault('FORBIDDEN', 'Нельзя передать контекст в тот же тред.');
      if (row.root_start_nonce || disputedRoots.has(id))
        throw new WatchFault('TARGET_CHANGED', 'Привязка чата помощника ещё не подтверждена.');
      const root = await targetRoot(row, true);
      if (root) return { kind: 'existing', rootThreadId: root.id };
      if (!id.startsWith('asst_'))
        throw new WatchFault('TARGET_CHANGED', 'Привязка чата помощника недоступна.');
      return { kind: 'first', preferences: preferences.parse(JSON.parse(row.preferences_json)) };
    },
    start: (id, request) => launchRoot(id, request, true),
  }, getLocale);
  registerAssistantTools(bb, db, transaction, roleOf, memory, push.evaluate, getLocale,
    (assistantId, routineId) => today.cachedRoutine(assistantId, routineId), invalidateConfiguration);
  registerWorkReport(bb, db, transaction, roles, work.linkInTransaction, prRefresh, push.evaluate, guard, getLocale);
  registerAutonomyTools(bb, db, gate, approvals, roles, roleOf, options.now, getLocale);
  registerArchitectTools(bb, db, architect, models, routines, roleOf, confirmedRoots, async (id, binding, targeted) => {
    const row = profile(id);
    if (row.watch_project_id !== binding.projectId || row.watch_automation_id !== binding.automationId) return;
    try {
      const readRoot = targeted ? async () => {
        const root = await targetRoot(row);
        if (!root) throw new WatchFault('NO_THREAD');
        return root;
      } : requireThread;
      return service.configGet((await installation(id, row.watch_revision, readRoot)).version).config;
    } catch { return undefined; }
  }, getLocale);

  registerPalsCli(bb, {
    service, routines, memory, inbox, sessions, models, transaction,
    readProfile: id => readProfile.get(id) as PalsCliProfile | undefined,
    readProfiles: () => readProfiles.all() as PalsCliProfile[],
    routineCount: id => (db.prepare("SELECT count(*) AS count FROM assistant_routines WHERE assistant_id=? AND state NOT IN ('detached','deleted')")
      .get(id) as { count: number }).count,
    writeProfile,
    updateProfile,
    scan,
    startProfile,
    setArchived: archiveProfile,
    deleteProfile: input => deleteProfileFlow(input),
    ingestWatch: async signal => {
      const target = service.pilotTarget;
      if (!target) throw new WatchFault('UNSUPPORTED', 'Пилот bb Watch не настроен.');
      const owner = watchOwner(target);
      if (!owner) throw new WatchFault('UNBOUND');
      const [thread, system] = await Promise.all([requireThread(owner.id), bb.sdk.system.config()]);
      const a = await validAutomation(target);
      const { version, reason } = service.inspectInstallation(a, thread.id, system.primaryHostId ?? null, locale);
      if (!version?.inboxDelivery) throw new WatchFault('UNSUPPORTED', version ? inboxUpgradeReason : reason ?? undefined);
      const batch = service.readInboxBatch();
      if (batch.projectId !== target.projectId || batch.automationId !== target.automationId
        || batch.recipientThreadId !== recipient(a)) throw new WatchFault('TARGET_CHANGED');
      signal?.throwIfAborted();
      const writes: PushItem[] = [];
      const ack = transaction(() => {
        const current = watchOwner(target);
        if (current?.id !== owner.id || current.watch_revision !== owner.watch_revision
          || current.root_thread_id !== batch.recipientThreadId) throw new WatchFault('CONFLICT');
        return acceptWatchBatch(db, owner.id, batch, item => writes.push({ itemId: item.id, revision: item.revision }), locale);
      });
      invalidate(inboxTags);
      void push.evaluate(writes);
      return ack;
    },
    invalidate: invalidateConfiguration,
    getLocale,
  });

  bb.agents.configure(({ thread, project, pluginMetadata, origin }) => {
    try {
      // Current SDK exposes the trusted plugin origin and project outside thread.
      const ownOrigin = origin?.pluginId === bb.pluginId && (!('originPluginId' in thread) || thread.originPluginId === bb.pluginId);
      const projectId = !('projectId' in thread) || thread.projectId === project?.id ? project?.id : undefined;
      const role = roleOf({ ...thread, projectId }, pluginMetadata, ownOrigin);
      const grant = roles.grantFor(role, thread, pluginMetadata, origin?.pluginId ?? null);
      if (grant.role === 'none') return { tools: [], skills: [] };
      if (grant.role === 'architect') {
        if (origin?.kind === 'fork' || !architect.configure(grant, thread.id)) return { tools: [], skills: [] };
        return { tools: [...architectToolNames], skills: ['assistant-architect'], instructions: architectProtocol };
      }
      if (grant.role === 'work') {
        if (origin?.kind === 'fork' || (origin?.pluginId != null && origin.pluginId !== bb.pluginId)) return { tools: [], skills: [] };
        const autonomous = db.prepare('SELECT autonomy_level FROM assistant_work_launches WHERE request_id=? AND autonomy_level IS NOT NULL')
          .get(grant.requestId);
        if (autonomous) {
          const useApproval = approvals.canConfigure(thread, projectId, grant);
          return { tools: [...workToolNames, autonomyToolNames.claim, autonomyToolNames.status,
            ...(useApproval ? [autonomyToolNames.approval] : [])], skills: [],
            instructions: (useApproval ? approvalProtocol : diagnosticProtocol) + '\n\n' + workProtocol(profile(grant.assistantId).name) };
        }
        return { tools: [...workToolNames], skills: [], instructions: workProtocol(profile(grant.assistantId).name) };
      }
      if (role.role === 'pending') {
        if (disputedRoots.has(role.assistantId) || !bindRoot.run(thread.id, role.assistantId, role.nonce).changes)
          return { tools: [], skills: [] };
        refresh();
        resumeAfterBinding(role.assistantId);
      }
      if (ownOrigin && typeof pluginMetadata.startNonce === 'string' && launchingRoots.delete(pluginMetadata.startNonce))
        sessions.newRoot(thread.id);
      const { configuration, digest, contentDigest } = sessions.desired(grant.assistantId);
      sessions.prepare(grant.assistantId, thread.id, { digest, contentDigest });
      return configuration;
    } catch (error) {
      bb.log.warn(`Не удалось определить профиль треда ${thread.id}: ${String(error)}`);
      return { tools: [], skills: [] };
    }
  });


  function deleteProfileFlow({ id, expectedProfileRevision }: { id: string; expectedProfileRevision?: number }) {
    return result(async () => {
      if (operations.has(id)) throw new WatchFault('BUSY', 'Подождите, пока выполняется операция помощника.');
      operations.add(id);
      try {
        let row = profile(id);
        if (expectedProfileRevision !== undefined && expectedProfileRevision !== row.profile_revision)
          throw new WatchFault('CONFLICT');
        if (row.id.startsWith('thr_')) throw new WatchFault('FORBIDDEN', 'Импортированный тред нельзя удалить как помощника.');
        const { threads, conflicts } = await scan();
        row = profile(id);
        if (expectedProfileRevision !== undefined && expectedProfileRevision !== row.profile_revision)
          throw new WatchFault('CONFLICT');
        if (row.root_start_nonce) throw new WatchFault('BUSY', 'Подождите, пока откроется чат помощника.');
        if (conflicts.has(id)) throw new WatchFault('CONFLICT', 'Корневой чат помощника изменился.');
        if (routines.hasPendingForAssistant(id)) throw new WatchFault('BUSY', 'Подождите, пока завершится операция рутины.');
        const rootThreadId = row.root_thread_id;
        let active = false;
        if (rootThreadId) {
          const root = threads.get(id);
          if (root) active = root.archivedAt === null && root.deletedAt == null;
          else {
            try {
              const thread = await bb.sdk.threads.get({ threadId: rootThreadId, signal: AbortSignal.timeout(5000) });
              active = thread.deletedAt == null && thread.archivedAt == null;
            } catch (error) {
              if ((error as { status?: number } | null)?.status !== 404) throw error;
            }
          }
        }
        if (active) throw new WatchFault('CONFLICT', 'Сначала архивируйте помощника.');
        const targets = new Map<string, WatchTarget>();
        if (row.watch_project_id && row.watch_automation_id)
          targets.set(row.watch_project_id + '/' + row.watch_automation_id,
            { projectId: row.watch_project_id, automationId: row.watch_automation_id });
        for (const routine of db.prepare(`SELECT project_id,automation_id FROM assistant_routines
          WHERE assistant_id=? AND automation_id IS NOT NULL AND state NOT IN ('detached','deleted')`).all(id) as
          { project_id: string; automation_id: string }[])
          targets.set(routine.project_id + '/' + routine.automation_id,
            { projectId: routine.project_id, automationId: routine.automation_id });
        // Best-effort: deleting or at least pausing external Automations must never block profile deletion.
        for (const target of targets.values()) {
          try {
            await Promise.race([
              adapter.delete(target),
              new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000).unref()),
            ]);
          } catch {
            try { await adapter.setEnabled(target, false); } catch { /* The automation may already be gone. */ }
          }
          adapter.invalidate(target.projectId);
        }
        transaction(() => {
          const current = profile(id);
          if (expectedProfileRevision !== undefined && expectedProfileRevision !== current.profile_revision)
            throw new WatchFault('CONFLICT');
          if ((current.root_thread_id ?? null) !== (row.root_thread_id ?? null)) throw new WatchFault('TARGET_CHANGED');
          if (current.root_start_nonce || routines.hasPendingForAssistant(id)) throw new WatchFault('BUSY');
          if (db.prepare("SELECT 1 FROM assistant_work_launches WHERE assistant_id=? AND state IN ('reserved','submitting') LIMIT 1").get(id))
            throw new WatchFault('LAUNCH_UNCERTAIN');
          db.prepare('DELETE FROM assistant_routines WHERE assistant_id=?').run(id);
          if (!deleteProfile.run(id).changes) throw new WatchFault('NOT_FOUND');
        });
        invalidate(['assistants', 'today', 'attention', 'inbox', 'inbox-counts', 'routines', 'memory', 'approvals', 'decisions', id]);
        return { id, deleted: true as const };
      } finally {
        operations.delete(id);
        pause.retryAfterOperation(id);
      }
    });
  }

  bb.rpc.register(assistantsRpc, {
    localeGet: () => readLocale(bb),
    async localeSet(input) {
      await bb.storage.kv.set(localeStorageKey, input);
      locale = input.resolved;
      invalidate(['templates', 'today', 'decisions', 'assistants']);
      return input;
    },
    templateList: input => result(() => templates.list(input)),
    templateGet: input => result(() => templates.get(input)),
    templatePreview: input => result(() => templates.preview(input)),
    templateCreateProfile: input => result(() => templates.createProfile(input)),
    templateSavePreview: input => result(() => templates.savePreview(input)),
    templateCreate: input => result(() => templates.create(input)),
    templateUpdate: input => result(() => templates.update(input)),
    templateDelete: input => result(() => templates.delete(input)),
    onboardingDismiss: input => result(() => templates.dismiss(input)),
    routineSeedList: input => result(() => routines.listSeeds(input)),
    routineSeedEdit: input => result(() => routines.editSeed(input)),
    routineSeedDelete: input => result(() => routines.deleteSeed(input)),
    routineSeedActivate: input => result(() => routines.activateSeed(input)),
    modelCatalog: input => result(() => models.page(input)),
    interviewStart: input => result(() => architect.start(input)),
    interviewGet: input => result(() => architect.get(input)),
    interviewActive: input => result(() => architect.active(input)),
    interviewArchive: input => result(() => architect.archive(input)),
    blueprintGet: ({ interviewId }) => result(() => architect.blueprintView(interviewId)),
    blueprintEdit: input => result(() => architect.edit(input)),
    blueprintRebase: input => result(() => architect.rebase(input)),
    blueprintApply: input => result(() => architect.apply(input)),
    attentionSummary: () => result(attention),
    handoffEligibility: input => result(() => handoff.eligibility(input)),
    async handoffMenuEligibility({ keys }) {
      const ids = [...new Set(keys)];
      const decisions: [string, boolean][] = [];
      for (let offset = 0; offset < ids.length; offset += 200) {
        const { eligible } = await handoff.eligibility({ threadIds: ids.slice(offset, offset + 200) });
        for (const { threadId, allowed } of eligible) decisions.push([threadId, allowed]);
      }
      return Object.fromEntries(decisions);
    },
    handoffPreview: input => result(() => handoff.preview(input)),
    handoffPrepare: input => result(() => handoff.prepare(input)),
    handoffSend: input => result(() => handoff.send(input)),
    routineList: input => result(() => routines.list(input)),
    routineGet: input => result(() => routines.get(input)),
    routineCreate: input => result(() => routines.create(input)),
    routineAttach: input => result(() => routines.attach(input)),
    routineUpdate: input => result(() => routines.update(input)),
    routineSyncExecution: input => result(() => routines.syncExecution(input)),
    routineSetEnabled: input => result(() => routines.setEnabled(input)),
    routineRunNow: input => result(() => routines.runNow(input)),
    routineHistory: input => result(() => routines.history(input)),
    routineDryStart: input => result(() => routines.dryStart(input)),
    routineDryGet: input => result(() => routines.dryGet(input)),
    routineDetach: input => result(() => routines.detach(input)),
    routineDelete: input => result(() => routines.delete(input)),
    routineRetry: input => result(() => routines.retry(input)),
    workResultGet: input => result(() => workResultGet(db, input, prRefresh, locale)),
    workMemoryAccept: input => result(() => memory.accept(input)),
    pushSettingsGet: input => result(() => push.pushSettingsGet(input)),
    pushSettingsSave: input => result(() => push.pushSettingsSave(input)),
    pushStatus: () => result(push.pushStatus),
    pushTest: input => result(() => push.pushTest(input)),
    autonomyGet: input => result(() => autonomy.get(input)),
    autonomySave: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return autonomy.save(input);
    }),
    autonomyResetTrip: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return autonomy.resetTrip(input);
    }),
    globalSettingsGet: () => result(() => readGlobalAutonomy(db)),
    globalSettingsSave: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return autonomy.globalSave(input);
    }),
    pauseGet: () => result(pause.get),
    todayGet: () => result(today.get),
    todayRefreshRoutines: () => result(today.refreshRoutines),
    pauseSet: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return pause.set(input);
    }),
    pauseResumeRoutines: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return pause.resume(input);
    }),
    quotaList: input => result(() => quotas.list(input)),
    sessionStatus: input => result(() => sessions.status(input)),
    sessionApply: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return sessions.apply(input);
    }),
    decisionList: input => result(() => listDecisions(db, input, locale)),
    decisionGet: ({ decisionId }) => result(() => getDecision(db, decisionId, locale)),
    approvalList: input => result(() => approvals.approvalList(input)),
    approvalGet: input => result(() => approvals.approvalGet(input)),
    approvalDecide: (input, { experimental_caller }) => result(() => {
      if (experimental_caller.kind !== 'client') throw new WatchFault('FORBIDDEN');
      return approvals.approvalDecide(input);
    }),
    inboxList: input => result(() => inbox.list(input)),
    inboxGet: input => result(() => inbox.get(input)),
    inboxCounts: input => result(() => inbox.counts(input)),
    inboxSetState: input => result(() => inbox.setState(input)),
    workPrepare: input => result(() => work.prepare(input)),
    workStart: input => result(() => work.start(input)),
    workGet: input => result(() => work.get(input)),
    memoryList: input => result(() => memory.list(input)),
    memoryPut: input => result(() => memory.put(input)),
    memoryDelete: input => result(() => memory.remove(input)),
    sopSave: input => result(() => memory.saveSop(input)),
    async list() {
      const { threads, conflicts, unconfirmed } = await scan();
      return (readProfiles.all() as ProfileRow[]).map(row => {
        const thread = threads.get(row.id);
        return {
          id: row.id,
          name: row.name,
          instructions: row.instructions,
          instructionsRevision: row.instructions_revision,
          instructionsUpdatedAt: row.instructions_updated_at,
          profileRevision: row.profile_revision,
          templateId: row.template_id,
          onboardingState: row.onboarding_state,
          ...(row.root_start_nonce ? { rootStartPending: true as const } : {}),
          ...((!thread && (row.root_thread_id || row.id.startsWith('thr_'))) || conflicts.has(row.id) || unconfirmed.has(row.id)
            ? { rootUnavailable: true as const } : {}),
          preferences: preferences.parse(JSON.parse(row.preferences_json)),
          threadId: thread?.id ?? null,
          ...(thread ? { rootProjectId: thread.projectId } : {}),
          avatar: parseAvatar(row.avatar_json),
          archived: thread?.archivedAt != null,
          updatedAt: Math.max(row.updated_at ?? row.created_at, thread?.updatedAt ?? 0),
        };
      });
    },
    async catalog({ withModelPlacement }) {
      const [projects, hosts, config] = await Promise.all([
        bb.sdk.projects.list({ includePersonal: true }),
        bb.sdk.hosts.list(),
        withModelPlacement ? bb.sdk.system.config().catch(() => null) : null,
      ]);
      return {
        projects: projects.map(project => ({ id: project.id, name: project.kind === 'personal' ? text('Без проекта') : project.name })),
        hosts: hosts.map(host => ({ id: host.id, name: host.name })),
        personalProjectId: projects.find(project => project.kind === 'personal')?.id ?? null,
        ...(withModelPlacement ? { placement: modelPlacements(hosts, projects, config?.primaryHostId, locale) } : {}),
      };
    },
    save: input => localizeFault(async () => {
      const { id, avatar, ...rest } = input;
      const row = readProfile.get(id) as ProfileRow | undefined;
      return updateProfile({
        id, ...rest,
        avatarJson: avatar === undefined ? (row?.avatar_json ?? null) : avatar === null ? null : JSON.stringify(avatar),
      });
    }),
    discardDraft: ({ id }) => localizeFault(async () => {
      if (operations.has(id)) throw new Error(text('Помощник уже открывает чат.'));
      operations.add(id);
      try {
        const { conflicts } = await scan();
        const discarded = transaction(() => {
          const row = readProfile.get(id) as ProfileRow | undefined;
          if (conflicts.has(id)) throw new WatchFault('CONFLICT');
          if (id.startsWith('thr_') || row?.root_thread_id || row?.root_start_nonce) throw new Error(text('У помощника есть чат.'));
          if (db.prepare("SELECT 1 FROM assistant_work_launches WHERE assistant_id=? AND state='submitting' LIMIT 1").get(id))
            throw new WatchFault('LAUNCH_UNCERTAIN');
          routines.removeForProfileDeletion(id);
          return deleteProfile.run(id).changes > 0;
        });
        invalidate(['assistants', ...inboxTags, 'memory', 'routines', id]);
        return { discarded };
      } finally {
        operations.delete(id);
      }
    }),
    start: ({ id, request }) => localizeFault(async () => {
      if (operations.has(id)) throw new Error(text('Помощник уже открывает чат.'));
      return startProfile(id, request as NewThreadRequest);
    }),
    watchGet: ({ id }) => result(() => watchView(id)),
    watchCandidates: ({ id, projectId }) =>
      result(async () => {
        const thread = await requireThread(id);
        if (projectId && !(await bb.sdk.projects.list({ includePersonal: true })).some(p => p.id === projectId))
          throw new WatchFault('NOT_FOUND');
        return adapter.candidates(thread, projectId);
      }),
    watchSetBinding: ({ id, target, expectedRevision }) =>
      mutate(
        id,
        async () => {
          const row = profile(id);
          const same =
            row.watch_project_id === (target?.projectId ?? null) &&
            row.watch_automation_id === (target?.automationId ?? null);
          if (!same) checkRevision(row, expectedRevision);
          let selected;
          if (target) {
            const [thread, a] = await Promise.all([requireThread(id), validAutomation(target)]);
            if (recipient(a) !== undefined && recipient(a) !== thread.id) throw new WatchFault('TARGET_CHANGED');
            if (same && !controlMatches(row, a, thread.id)) throw new WatchFault('TARGET_CHANGED');
            selected = a;
          }
          if (same) {
            checkRevision(profile(id), row.watch_revision);
            return { target, revision: row.watch_revision };
          }
          transaction(() => {
            profile(id);
            const existing = (target && db.prepare('SELECT assistant_id,kind FROM assistant_routines WHERE project_id=? AND automation_id=?')
              .get(target.projectId, target.automationId)) as { assistant_id: string; kind: string } | null | undefined;
            if (existing && (existing.assistant_id !== id || existing.kind !== 'legacy')) throw new WatchFault('ALREADY_BOUND');
            const owner = target && readWatchOwner.get(target.projectId, target.automationId) as ProfileRow | undefined;
            if (owner && owner.id !== id) throw new WatchFault('ALREADY_BOUND');
            if (!updateBinding.run(target?.projectId ?? null, target?.automationId ?? null, id, expectedRevision).changes)
              throw new WatchFault('CONFLICT');
            const now = Date.now();
            db.prepare(`UPDATE assistant_routines SET state='detached',automation_id=NULL,revision=revision+1,updated_at=?
              WHERE assistant_id=? AND kind='legacy' AND project_id=? AND automation_id IS ? AND state NOT IN ('detached','deleted')`)
              .run(now, id, row.watch_project_id ?? '', row.watch_project_id === null ? null : row.watch_automation_id);
            if (target && !existing) {
              db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
                VALUES (?,?, 'legacy',?,?,'ready',?,?,?)`).run('routine_' + randomUUID().replaceAll('-', ''), id,
                target.projectId, target.automationId, expectedRevision + 1, now, now);
            }
          });
          invalidate(['routines', id]);
          observed.delete(id);
          if (selected) remember(profile(id), selected);
          refresh();
          return { target, revision: expectedRevision + 1 };
        },
        target,
      ),
    watchBadges: ({ ids }) =>
      result(async () => {
        const rows = ids.flatMap(id => (readProfile.get(id) as ProfileRow | undefined) ?? []);
        const routineRows = db.prepare(`SELECT assistant_id AS assistantId,state,project_id AS projectId,
          automation_id AS automationId,json_extract(desired_config_json,'$.enabled') AS enabled
          FROM assistant_routines WHERE state NOT IN ('detached','deleted')`).all() as {
          assistantId: string; state: string; projectId: string | null; automationId: string | null; enabled: number | null }[];
        const routineOwners = new Set(rows.map(row => row.id));
        const relevantRoutines = routineRows.filter(row => routineOwners.has(row.assistantId));
        const projects = [...new Set([
          ...rows.flatMap(row => row.watch_project_id ?? []),
          ...relevantRoutines.flatMap(row => row.projectId && row.automationId ? [row.projectId] : []),
        ])];
        const summaries = new Map(
          await Promise.all(projects.map(async p => [p, await adapter.badges(p).catch(() => null)] as const)),
        );
        return {
          items: rows.map(row => {
            const k = targetOf(row);
            const badge = k && summaries.get(k.projectId)?.get(k.automationId);
            const current = readProfile.get(row.id) as ProfileRow | undefined;
            const stale =
              current?.watch_revision !== row.watch_revision ||
              (!badge && (row.watch_project_id !== null || row.watch_automation_id !== null));
            const routinesForProfile = relevantRoutines.filter(item => item.assistantId === row.id);
            const routineBadges = routinesForProfile.flatMap(item => {
              if (!item.projectId || !item.automationId) return [];
              const found = summaries.get(item.projectId)?.get(item.automationId);
              return [{ item, found }];
            });
            const routineFailed = routinesForProfile.some(item => item.state === 'failed' || item.state === 'uncertain' || item.state === 'waiting_root') ||
              routineBadges.some(({ found }) => !found || found.failed);
            const routinePaused = routineBadges.some(({ item, found }) => found?.paused || item.enabled === 0);
            return { id: row.id,
              paused: !stale && (!!badge?.paused || routinePaused),
              failed: !stale && (!!badge?.failed || routineFailed),
              stale };
          }),
        };
      }),
    watchSetEnabled: ({ id, expectedRevision, enabled, expectedEnabled }) =>
      mutate(id, async () => {
        const { k, a } = await actionContext(id, expectedRevision);
        if (a.enabled === enabled) return { enabled, nextRunAt: a.nextRunAt };
        if (a.enabled !== expectedEnabled) throw new WatchFault('CONFLICT');
        if (enabled && readGlobalAutonomy(db).paused) throw new WatchFault('BUSY', 'Сначала снимите общую паузу.');
        try {
          await adapter.setEnabled(k, enabled);
        } finally {
          adapter.invalidate(k.projectId);
        }
        const actual = await actionContext(id, expectedRevision);
        if (actual.a.enabled !== a.enabled) {
          db.prepare(`UPDATE assistant_routines SET external_fingerprint=NULL,revision=revision+1,updated_at=?
            WHERE project_id=? AND automation_id=? AND kind='legacy'`).run(Date.now(), k.projectId, k.automationId);
          invalidate(['routines', id]);
        }
        return { enabled: actual.a.enabled, nextRunAt: actual.a.nextRunAt };
      }),
    watchRunNow: ({ id, expectedRevision, requestId }) =>
      mutate(id, async () => {
        const { k, a } = await actionContext(id, expectedRevision);
        const recognized = !!service.pilotVersion(a);
        try {
          const run = await adapter.run(k, requestId, recognized);
          await actionContext(id, expectedRevision);
          return { run };
        } finally {
          adapter.invalidate(k.projectId);
        }
      }),
    watchDryRun: ({ id, expectedRevision, requestId }) =>
      mutate(id, async () => {
        const { k, version } = await installation(id, expectedRevision);
        return service.start(id, expectedRevision, pairKey(k), requestId, version, locale);
      }),
    watchDryRunResult: ({ id, expectedRevision, jobId }) =>
      result(() => {
        bound(profile(id), expectedRevision);
        return service.result(id, expectedRevision, jobId);
      }),
    watchConfigGet: ({ id, expectedRevision }) =>
      mutate(id, async () => service.configGet((await installation(id, expectedRevision)).version)),
    watchConfigSave: ({ id, expectedRevision, config, expectedEtag }) =>
      mutate(id, async () =>
        service.configSave((await installation(id, expectedRevision)).version, config, expectedEtag),
      ),
    cloneProfile: ({ id, draftId }) =>
      mutate(id, async () => {
        if (id === draftId || operations.has(draftId)) throw new WatchFault('CONFLICT');
        operations.add(draftId);
        try {
          if ((await linkedThreads()).has(draftId)) throw new WatchFault('CONFLICT');
          transaction(() => {
            const source = profile(id);
            if (readProfile.get(draftId)) throw new WatchFault('CONFLICT');
            const avatar = parseAvatar(source.avatar_json);
            let copy = avatar ?? automaticAvatar(id);
            if (avatar?.kind === 'icon' || avatar?.kind === 'preset') {
              const display = resolveAvatarDisplay(id, avatar);
              if (display.kind === 'preset')
                copy = { v: 1, kind: 'preset', presetId: display.lens.id, color: display.color };
            }
            const now = Date.now();
            db.prepare(
              `INSERT INTO assistant_profiles (id, name, instructions, preferences_json, avatar_json, created_at, updated_at, instructions_updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              draftId,
              source.name,
              source.instructions,
              source.preferences_json,
              JSON.stringify(copy),
              now,
              now,
              now,
            );
            routines.cloneDrafts(id, draftId);
          });
        } finally {
          operations.delete(draftId);
        }
        refresh();
        return { id: draftId };
      }),
    archivePreview: ({ id }) =>
      result(async () => {
        const thread = await requireThread(id);
        const archived = thread.archivedAt !== null;
        const [visibleDependentCount, watch, managed] = await Promise.all([
          archived ? null : cascade(thread.id),
          archiveWatch(profile(id)),
          routines.archivePreview(id),
        ]);
        return { threadId: thread.id, archived, visibleDependentCount, watch, ...(managed.length ? { routines: managed } : {}) };
      }),
    setArchived: archiveProfile,
    detachDeletedRoot: ({ id, expectedRootId }) => result(async () => {
      if (operations.has(id)) throw new WatchFault('BUSY', 'Подождите, пока откроется чат помощника.');
      operations.add(id);
      try {
        const row = profile(id);
        if (!row.root_thread_id) return { id, detached: true as const };
        if (expectedRootId !== undefined && row.root_thread_id !== expectedRootId)
          throw new WatchFault('TARGET_CHANGED', 'Корневой чат изменился.');
        const rootId = row.root_thread_id;
        let gone = false;
        try {
          const thread = await bb.sdk.threads.get({ threadId: rootId, signal: AbortSignal.timeout(5000) });
          gone = thread.deletedAt != null;
        } catch (error) {
          if ((error as { status?: number } | null)?.status === 404) gone = true;
          else throw error;
        }
        if (!gone) throw new WatchFault('CONFLICT', 'Корневой чат ещё существует. Сначала удалите или архивируйте его.');
        const at = Date.now();
        const pauseTargets: WatchTarget[] = [];
        transaction(() => {
          const current = profile(id);
          if (current.root_thread_id !== rootId) throw new WatchFault('TARGET_CHANGED', 'Корневой чат изменился.');
          if (current.watch_project_id && current.watch_automation_id)
            pauseTargets.push({ projectId: current.watch_project_id, automationId: current.watch_automation_id });
          const rows = db.prepare(`SELECT project_id,automation_id FROM assistant_routines
            WHERE assistant_id=? AND automation_id IS NOT NULL AND state NOT IN ('detached','deleted')`)
            .all(id) as { project_id: string; automation_id: string }[];
          for (const routine of rows) pauseTargets.push({ projectId: routine.project_id, automationId: routine.automation_id });
          db.prepare(`UPDATE assistant_profiles SET root_thread_id=NULL,root_start_nonce=NULL,archived_at=NULL
            WHERE id=? AND root_thread_id=?`).run(id, rootId);
          db.prepare('DELETE FROM assistant_root_sessions WHERE assistant_id=?').run(id);
          resetRoutinesForRootLoss(id, at);
          recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId: id, threadId: rootId,
            action: 'config_apply', policy: 'root_thread_detached', outcome: 'allowed',
            reason: 'Удалённый корневой чат отвязан от помощника.' }, at);
        });
        await pauseAutomationTargets(pauseTargets);
        invalidate(['assistants', 'today', 'attention', 'routines', sessionTag(id), id]);
        return { id, detached: true as const };
      } finally {
        operations.delete(id);
      }
    }),
    deleteProfile: deleteProfileFlow,
  });
}
