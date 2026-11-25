import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, preferences, type AssistantPreferences } from './rpc.ts';

interface ProfileRow {
  id: string;
  name: string;
  instructions: string;
  preferences_json: string;
}

const emptyPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };

export default function plugin(bb: BbPluginApi) {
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
  ]);

  const readProfile = db.prepare('SELECT id, name, instructions, preferences_json FROM assistant_profiles WHERE id = ?');
  const readProfiles = db.prepare('SELECT id, name, instructions, preferences_json FROM assistant_profiles ORDER BY created_at, id');
  const importProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, created_at)
    VALUES (?, ?, '', ?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const saveProfile = db.prepare(`
    INSERT INTO assistant_profiles (id, name, instructions, preferences_json, created_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, instructions = excluded.instructions, preferences_json = excluded.preferences_json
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

  async function linkedThreads() {
    const { threadId } = await settings.get();
    const importedId = threadId.trim();
    const [active, archived, imported] = await Promise.all([
      ownedThreads(false),
      ownedThreads(true),
      importedId ? bb.sdk.threads.list({ threadIds: [importedId], includeHidden: true }) : [],
    ]);
    const threads = new Map<string, (typeof active)[number]['thread']>();
    for (const { thread, assistantId } of [...imported.map(thread => ({ thread, assistantId: undefined })), ...active, ...archived]) {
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
      return (readProfiles.all() as ProfileRow[]).map(row => ({
        id: row.id,
        name: row.name,
        instructions: row.instructions,
        preferences: preferences.parse(JSON.parse(row.preferences_json)),
        threadId: threads.get(row.id)?.id ?? null,
      }));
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
    save({ id, name, instructions, preferences: selected }) {
      if (operations.has(id)) throw new Error('Подождите, пока откроется чат помощника.');
      saveProfile.run(id, name, instructions, JSON.stringify(selected), Date.now());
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
  });
}
