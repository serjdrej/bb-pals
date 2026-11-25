import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { assistantAvatar, assistantsRpc, preferences, type AssistantAvatar, type AssistantPreferences, type Result, type WatchTarget, type WatchView } from './rpc.ts';
import { automaticAvatar, resolveAvatarDisplay } from './avatars.ts';
import { automationsAdapter, failure, recipient, WatchFault, type Automation } from './automations-adapter.ts';
import { inspectInstallation, pilotVersion, watchService } from './watch-service.ts';

async function result<T>(action: () => Promise<T> | T): Promise<Result<T>> {
  try { return { ok: true, data: await action() }; } catch (error) { return failure(error); }
}

interface ProfileRow {
  id: string;
  name: string;
  instructions: string;
  preferences_json: string;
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

export default function plugin(bb: BbPluginApi) {
  registerAssistants(bb, watchService());
}

export function registerAssistants(bb: BbPluginApi, service: ReturnType<typeof watchService>) {
  const settings = bb.settings.define({
    threadId: {
      type: 'string',
      label: 'ID существующего треда',
      description: 'Импортирует существующий тред в раздел «Помощники».',
      default: '',
    },
  });
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE assistant_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `ALTER TABLE assistant_profiles ADD COLUMN avatar_json TEXT;
     ALTER TABLE assistant_profiles ADD COLUMN updated_at INTEGER;`,
    `ALTER TABLE assistant_profiles ADD COLUMN watch_project_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_automation_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_revision INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX assistant_profiles_watch_target
  ON assistant_profiles(watch_project_id, watch_automation_id)
  WHERE watch_project_id IS NOT NULL AND watch_automation_id IS NOT NULL;`,
  ]);

  const profileColumns =
    'id, name, instructions, preferences_json, avatar_json, created_at, updated_at, watch_project_id, watch_automation_id, watch_revision';
  const readProfile = db.prepare(`SELECT ${profileColumns} FROM assistant_profiles WHERE id = ?`);
  const readProfiles = db.prepare(`SELECT ${profileColumns} FROM assistant_profiles ORDER BY created_at, id`);
  const importProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, created_at)
    VALUES (?, ?, '', ?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const saveProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, avatar_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, instructions = excluded.instructions, preferences_json = excluded.preferences_json,
      avatar_json = excluded.avatar_json, updated_at = excluded.updated_at
  `);
  const deleteProfile = db.prepare('DELETE FROM assistant_profiles WHERE id = ?');
  const operations = new Set<string>();
  const refresh = () => bb.rpc.experimental_invalidate(['assistants']);
  settings.onChange(refresh);

  async function ownedThreads(archived: boolean) {
    const entries = [];
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.threads.list({ includeHidden: true, originPluginId: bb.pluginId, archived, limit: 200, offset });
      if (page.length === 0) break;
      const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: page.map(thread => thread.id) });
      const metadata = new Map(threads.map(item => [item.threadId, item.metadata]));
      entries.push(...page.map(thread => ({ thread, assistantId: metadata.get(thread.id)?.assistantId })));
      if (page.length < 200) break;
    }
    return entries;
  }

  async function configuredThread(id: string) {
    const query = { threadIds: [id], includeHidden: true };
    const [thread] = await bb.sdk.threads.list(query);
    if (thread) return thread;
    const [archived] = await bb.sdk.threads.list({ ...query, archived: true });
    return archived;
  }

  async function linkedThreads() {
    const { threadId } = await settings.get();
    const importedId = threadId.trim();
    const [active, archived, imported] = await Promise.all([
      ownedThreads(false),
      ownedThreads(true),
      importedId ? configuredThread(importedId) : undefined,
    ]);
    const threads = new Map<string, (typeof active)[number]['thread']>();
    const entries = [...active, ...archived];
    if (imported && !entries.some(({ thread }) => thread.id === imported.id)) {
      entries.push({ thread: imported, assistantId: undefined });
    }
    for (const { thread, assistantId } of entries) {
      if (thread.parentThreadId || thread.sourceThreadId) continue;
      if (typeof assistantId === 'string') {
        if (!threads.has(assistantId)) threads.set(assistantId, thread);
      } else if (thread.deletedAt === null) {
        importProfile.run(thread.id, thread.title || thread.titleFallback || 'Помощник', JSON.stringify(emptyPreferences), thread.createdAt);
        threads.set(thread.id, thread);
      }
    }
    return threads;
  }

  const adapter = automationsAdapter(bb.sdk);
  bb.onDispose(() => service.dispose());
  const updateBinding = db.prepare(`UPDATE assistant_profiles SET watch_project_id=?, watch_automation_id=?,
    watch_revision=watch_revision+1 WHERE id=? AND watch_revision=?`);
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
      const keys = [row && targetOf(row), next].flatMap(k => (k ? [pairKey(k)] : []));
      if (keys.some(key => pairLocks.has(key))) throw new WatchFault('BUSY');
      operations.add(id);
      keys.forEach(key => pairLocks.add(key));
      try {
        return await action();
      } finally {
        operations.delete(id);
        keys.forEach(key => pairLocks.delete(key));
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
  async function actionContext(id: string, revision: number) {
    const row = profile(id);
    const k = bound(row, revision);
    const [thread, a] = await Promise.all([requireThread(id), validAutomation(k)]);
    checkRevision(profile(id), revision);
    if (!controlMatches(row, a, thread.id)) throw new WatchFault('TARGET_CHANGED');
    remember(row, a);
    return { k, a, thread };
  }
  async function installation(id: string, revision: number) {
    const { k, a, thread } = await actionContext(id, revision);
    const { version, reason } = inspectInstallation(a, thread.id, (await adapter.host(a)).id);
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
        return { ...base, state: 'invalid', message: 'Неполная локальная связь. Сбросьте привязку.' };
      return { ...base, state: 'unbound', hasThread: !!thread };
    }
    try {
      const a = await adapter.get(target);
      if ('problem' in a) return { ...base, state: 'invalid', message: 'Повреждена запись автоматизации.' };
      const host = await adapter.host(a);
      const { version, reason } = inspectInstallation(a, thread?.id, host.id);
      const history = await adapter.history(target, !!pilotVersion(a));
      checkRevision(profile(id), row.watch_revision);
      const control = controlMatches(row, a, thread?.id);
      if (control) remember(row, a);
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
          configWrite: control && version === 'current',
        },
        capabilityReason: control ? reason : 'Проверьте получателя и привяжите автоматизацию заново.',
      };
    } catch (error) {
      const f = failure(error);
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

  bb.agents.configure(({ thread, pluginMetadata }) => {
    if (thread.parentThreadId || thread.sourceThreadId) return { tools: [], skills: [] };
    const id = typeof pluginMetadata.assistantId === 'string' ? pluginMetadata.assistantId : thread.id;
    const profile = readProfile.get(id) as ProfileRow | undefined;
    if (!profile) return { tools: [], skills: [] };
    const role = ['Твоё имя — ' + JSON.stringify(profile.name) + '.', profile.instructions].filter(Boolean).join('\n\n');
    return { tools: [], skills: [], instructions: role };
  });

  bb.rpc.register(assistantsRpc, {
    async list() {
      const threads = await linkedThreads();
      return (readProfiles.all() as ProfileRow[]).map(row => {
        const thread = threads.get(row.id);
        return {
          id: row.id,
          name: row.name,
          instructions: row.instructions,
          preferences: preferences.parse(JSON.parse(row.preferences_json)),
          threadId: thread?.id ?? null,
          avatar: parseAvatar(row.avatar_json),
          archived: thread?.archivedAt != null,
          updatedAt: Math.max(row.updated_at ?? row.created_at, thread?.updatedAt ?? 0),
        };
      });
    },
    async catalog() {
      const [projects, hosts] = await Promise.all([
        bb.sdk.projects.list({ includePersonal: true }),
        bb.sdk.hosts.list(),
      ]);
      return {
        projects: projects.map(project => ({ id: project.id, name: project.kind === 'personal' ? 'Без проекта' : project.name })),
        hosts: hosts.map(host => ({ id: host.id, name: host.name })),
        personalProjectId: projects.find(project => project.kind === 'personal')?.id ?? null,
      };
    },
    async save({ id, name, instructions, preferences: selected, avatar }) {
      if (operations.has(id)) throw new Error('Подождите, пока откроется чат помощника.');
      const previous = readProfile.get(id) as ProfileRow | undefined;
      const now = Date.now();
      saveProfile.run(
        id,
        name,
        instructions,
        JSON.stringify(selected),
        avatar === undefined ? (previous?.avatar_json ?? null) : avatar === null ? null : JSON.stringify(avatar),
        now,
        now,
      );
      if (previous && previous.name !== name) {
        operations.add(id);
        try {
          const thread = (await linkedThreads()).get(id);
          if (thread) await bb.sdk.threads.update({ threadId: thread.id, title: name });
        } catch (error) {
          bb.log.warn(`Не удалось обновить заголовок чата помощника ${id}: ${String(error)}`);
        } finally {
          operations.delete(id);
        }
      }
      refresh();
      return { id };
    },
    async discardDraft({ id }) {
      if (operations.has(id)) throw new Error('Помощник уже открывает чат.');
      operations.add(id);
      try {
        if (id.startsWith('thr_') || (await linkedThreads()).has(id)) throw new Error('У помощника есть чат.');
        const discarded = deleteProfile.run(id).changes > 0;
        refresh();
        return { discarded };
      } finally {
        operations.delete(id);
      }
    },
    async start({ id, request }) {
      if (operations.has(id)) throw new Error('Помощник уже открывает чат.');
      operations.add(id);
      try {
        if (!readProfile.get(id)) throw new Error('Профиль помощника не найден.');
        const attached = (await linkedThreads()).get(id);
        if (attached) return { threadId: attached.id };
        const { name } = readProfile.get(id) as ProfileRow;
        // The metadata and chat are persisted together before BB dispatches the first turn.
        const thread = await bb.sdk.threads.spawn({
          ...(request as NewThreadRequest),
          title: name,
          visibility: 'hidden',
          pluginMetadata: { assistantId: id },
        });
        refresh();
        return { threadId: thread.id };
      } finally {
        operations.delete(id);
      }
    },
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
          try {
            if (
              !updateBinding.run(target?.projectId ?? null, target?.automationId ?? null, id, expectedRevision)
                .changes
            ) {
              profile(id);
              throw new WatchFault('CONFLICT');
            }
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes('UNIQUE constraint failed: assistant_profiles.watch_project_id')
            )
              throw new WatchFault('ALREADY_BOUND');
            throw error;
          }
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
        const projects = [...new Set(rows.flatMap(row => row.watch_project_id ?? []))];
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
            return { id: row.id, paused: !stale && !!badge?.paused, failed: !stale && !!badge?.failed, stale };
          }),
        };
      }),
    watchSetEnabled: ({ id, expectedRevision, enabled, expectedEnabled }) =>
      mutate(id, async () => {
        const { k, a } = await actionContext(id, expectedRevision);
        if (a.enabled === enabled) return { enabled, nextRunAt: a.nextRunAt };
        if (a.enabled !== expectedEnabled) throw new WatchFault('CONFLICT');
        try {
          await adapter.setEnabled(k, enabled);
        } finally {
          adapter.invalidate(k.projectId);
        }
        const actual = await actionContext(id, expectedRevision);
        return { enabled: actual.a.enabled, nextRunAt: actual.a.nextRunAt };
      }),
    watchRunNow: ({ id, expectedRevision, requestId }) =>
      mutate(id, async () => {
        const { k, a } = await actionContext(id, expectedRevision);
        const recognized = !!pilotVersion(a);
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
        return service.start(id, expectedRevision, pairKey(k), requestId, version);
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
          db.exec('BEGIN IMMEDIATE');
          try {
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
              `INSERT INTO assistant_profiles (id, name, instructions, preferences_json, avatar_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              draftId,
              source.name,
              source.instructions,
              source.preferences_json,
              JSON.stringify(copy),
              now,
              now,
            );
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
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
        const [visibleDependentCount, watch] = await Promise.all([
          archived ? null : cascade(thread.id),
          archiveWatch(profile(id)),
        ]);
        return { threadId: thread.id, archived, visibleDependentCount, watch };
      }),
    setArchived: ({ id, expectedThreadId, archived, confirmCascade }) =>
      mutate(id, async () => {
        const thread = await requireThread(id);
        if (thread.id !== expectedThreadId) throw new WatchFault('TARGET_CHANGED');
        let affectedThreadIds: string[] = [];
        if (archived !== (thread.archivedAt !== null)) {
          const args = { threadId: thread.id };
          if (archived) {
            if (!confirmCascade)
              throw new WatchFault('CONFLICT', 'Подтвердите архивацию с возможными зависимыми тредами.');
            await cascade(thread.id);
            affectedThreadIds = (await bb.sdk.threads.archive(args)).archivedThreadIds;
          } else {
            await bb.sdk.threads.unarchive(args);
            affectedThreadIds = [thread.id];
          }
          refresh();
        }
        const actual = await requireThread(id);
        if (actual.id !== expectedThreadId) throw new WatchFault('TARGET_CHANGED');
        const k = targetOf(profile(id));
        if (k) adapter.invalidate(k.projectId);
        return { id, archived: actual.archivedAt !== null, affectedThreadIds };
      }),
  });
}
