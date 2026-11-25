import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import plugin, { registerAssistants } from '../server.ts';
import { profileInput } from './fixtures.mjs';

const pluginId = 'bb-assistants';
const v1 = `CREATE TABLE assistant_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;

function migrate(db, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, statement_hash TEXT NOT NULL)');
  const read = db.prepare('SELECT statement_hash FROM _bb_migrations WHERE id = ?');
  const record = db.prepare('INSERT INTO _bb_migrations (id, statement_hash) VALUES (?, ?)');
  db.exec('BEGIN');
  try {
    for (const [index, sql] of migrations.entries()) {
      const hash = createHash('sha256').update(sql).digest('hex');
      const applied = read.get(index);
      if (applied) {
        assert.equal(hash, applied.statement_hash, `Migration ${index} changed`);
      } else {
        db.exec(sql);
        record.run(index, hash);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function makeThread(id, patch = {}) {
  return {
    id, title: null, titleFallback: null, visibility: 'hidden', originPluginId: pluginId,
    projectId: 'proj_test', createdAt: 100, updatedAt: 200, archivedAt: null, deletedAt: null,
    parentThreadId: null, sourceThreadId: null, lifecycleOwnerThreadId: null, canSpawnChild: true, ...patch,
  };
}

export function harness(t, { rows = [], metadata = new Map(), legacy = false, importedId = '', sdk = {}, initV2, initV3, service } = {}) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  if (legacy) {
    migrate(db, [v1]);
    db.prepare('INSERT INTO assistant_profiles VALUES (?, ?, ?, ?, ?)')
      .run(profileInput.id, profileInput.name, profileInput.instructions, JSON.stringify(profileInput.preferences), 123);
  }

  if (initV2 || initV3) {
    const migrations = [v1, `ALTER TABLE assistant_profiles ADD COLUMN avatar_json TEXT;
     ALTER TABLE assistant_profiles ADD COLUMN updated_at INTEGER;`];
    if (initV3) migrations.push(`ALTER TABLE assistant_profiles ADD COLUMN watch_project_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_automation_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_revision INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX assistant_profiles_watch_target
  ON assistant_profiles(watch_project_id, watch_automation_id)
  WHERE watch_project_id IS NOT NULL AND watch_automation_id IS NOT NULL;`);
    migrate(db, migrations);
    (initV3 ?? initV2)(db);
  }

  const invalidate = t.mock.fn();
  const warn = t.mock.fn();
  let handlers;
  let contract;
  let configure;
  let onSettingsChange;
  const tools = new Map();
  let spawned = 0;
  const threads = {
    get: t.mock.fn(async ({ threadId }) => {
      const row = rows.find(t => t.id === threadId);
      if (!row) throw Object.assign(Error('missing'), { status: 404 });
      return row;
    }),
    list: t.mock.fn(async ({ archived = false, originPluginId, threadIds, includeHidden, offset = 0, limit = 200 }) => rows
      .filter(row => row.deletedAt === null && (row.archivedAt !== null) === archived
        && (includeHidden || row.visibility !== 'hidden')
        && (!originPluginId || row.originPluginId === originPluginId)
        && (!threadIds || threadIds.includes(row.id)))
      .slice(offset, offset + limit)),
    experimental_listPluginMetadata: t.mock.fn(async ({ threadIds }) => {
      assert.ok(threadIds.length > 0 && threadIds.length <= 200);
      return { threads: threadIds.filter(id => metadata.has(id)).map(threadId => ({ threadId, metadata: metadata.get(threadId) })) };
    }),
    spawn: t.mock.fn(async ({ title, visibility, pluginMetadata, projectId }) => {
      const thread = makeThread(++spawned === 1 ? 'thr_spawned' : 'thr_spawned_' + spawned, { title, visibility, projectId });
      rows.push(thread);
      metadata.set(thread.id, pluginMetadata);
      return thread;
    }),
    update: t.mock.fn(async ({ threadId, title }) => {
      const thread = rows.find(row => row.id === threadId);
      assert.ok(thread);
      thread.title = title;
      return thread;
    }),
  };
  // Minimal BbPluginApi mock. SQLite and RPC validation run against the real implementations.
  const kv = new Map();
  const bb = {
    pluginId,
    log: { warn },
    settings: { define: () => ({
      get: async () => ({ threadId: importedId }),
      onChange: callback => { onSettingsChange = callback; },
    }) },
    storage: {
      database: () => db,
      migrate(db, sql) {
        assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
        migrate(db, sql);
      },
      kv: { get: async key => kv.get(key), set: async (key, value) => { kv.set(key, value); } },
    },
    sdk: { threads, ...sdk },
    onDispose: hook => t.after(hook),
    agents: { registerTool(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); }, configure: callback => { configure = callback; } },
    rpc: {
      register(schema, methods) { contract = schema; handlers = methods; },
      experimental_invalidate: invalidate,
    },
  };
  const reload = () => { tools.clear(); return service ? registerAssistants(bb, service) : plugin(bb); };
  reload();
  return {
    db, threads, invalidate, warn, kv, tools,
    invoke(name, params, ctx) {
      const tool = tools.get(name);
      return tool.execute(tool.parameters.parse(params), ctx);
    },
    reload,
    async call(method, input = {}) {
      const result = await handlers[method](contract[method].input.parse(input));
      return contract[method].output.parse(result);
    },
    configure: context => configure({ origin: { pluginId: context.thread.originPluginId }, ...context }),
    importThread(id) { importedId = id; onSettingsChange(); },
  };
}
