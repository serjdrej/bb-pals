import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { watchStagingSuffix } from '../automation/bb-watch.mjs';
import { watchService } from '../watch-service.ts';
import { registerAssistants } from '../server.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';

const pluginId = 'bb-assistants';
const v1 = `CREATE TABLE assistant_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;

// Match runPluginStorageMigrations in SDK 0.6.157 with node:sqlite's explicit transaction.
export function migrate(db, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, statement_hash TEXT)');
  if (!db.prepare('PRAGMA table_info(_bb_migrations)').all().some(column => column.name === 'statement_hash'))
    db.exec('ALTER TABLE _bb_migrations ADD COLUMN statement_hash TEXT');
  const applied = new Map(db.prepare('SELECT id, statement_hash FROM _bb_migrations ORDER BY id').all()
    .map(row => [row.id, row.statement_hash]));
  const hashes = migrations.map(sql => createHash('sha256').update(sql).digest('hex'));
  hashes.forEach((hash, index) => {
    if (applied.get(index) != null && applied.get(index) !== hash)
      throw Error(`migration ${index} does not match the recorded statement`);
  });
  const adopt = db.prepare('UPDATE _bb_migrations SET statement_hash=? WHERE id=? AND statement_hash IS NULL');
  const record = db.prepare('INSERT INTO _bb_migrations (id, applied_at, statement_hash) VALUES (?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const [index, hash] of applied)
      if (hash === null) adopt.run(hashes[index] ?? 'legacy-unknown', index);
    migrations.forEach((sql, index) => {
      if (applied.has(index)) return;
      db.exec(sql);
      record.run(index, Date.now(), hashes[index]);
    });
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
    status: 'active', environmentId: null, hasPendingInteraction: false, queuedWork: 'none', queuedMessageCount: 0,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeWorkflowCount: 0 },
    parentThreadId: null, sourceThreadId: null, lifecycleOwnerThreadId: null, canSpawnChild: true, ...patch,
  };
}

export function harness(t, {
  rows = [], metadata = new Map(), legacy = false, importedId = '', sdk = {}, initV2, initV3, service, observerOptions, rpcReplies = {},
} = {}) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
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
  let cli;
  let configure;
  let onSettingsChange;
  const tools = new Map();
  const dispatchHooks = new Map();
  const schedules = new Map();
  let spawned = 0;
  const threads = {
    output: t.mock.fn(async () => ({ output: 'Последний ответ' })),
    message: t.mock.fn(async () => { throw Object.assign(Error('missing'), { status: 404 }); }),
    send: t.mock.fn(async () => ({ ok: true, delivery: 'sent', messageSequence: 42 })),
    interactions: { list: t.mock.fn(async () => []) },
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
  const events = new Map();
  const hooks = [];
  const dispose = () => { for (const hook of hooks.splice(0).reverse()) hook(); events.clear(); };
  t.after(() => { dispose(); db.close(); });
  const plugins = {
    experimental_discoverRpc: t.mock.fn(async () => []),
    getSettings: t.mock.fn(async () => ({ ok: true, values: { webEnabled: true, mobileEnabled: true, desktopEnabled: true, defaultLevel: 'all' } })),
    callRpc: t.mock.fn(async args => {
      const { pluginId, method, input, outputSchema } = args;
      const reply = rpcReplies[pluginId + '/' + method];
      if (reply) return outputSchema.parse(typeof reply === 'function' ? await reply(args) : reply);
      if (pluginId === 'push-notifications') {
        if (method === 'notifications.send') return outputSchema.parse({ ok: true, channels: ['web'] });
        if (method === 'pushSubscriptions.list') return outputSchema.parse({ subscriptions: [] });
        if (method === 'threadNotifications.list') return outputSchema.parse({ threads: { [input.threadIds[0]]: { own: 'inherit', ancestorCap: null } } });
      }
      if (pluginId === 'provider-retry') return outputSchema.parse(null);
      if (pluginId === 'bb--github-pr-status') return outputSchema.parse({ [input.keys[0]]: { outcome: 'absent' } });
      throw Object.assign(Error('missing'), { status: 404 });
    }),
  };
  const bb = {
    pluginId,
    log: { warn, debug: t.mock.fn(), info: t.mock.fn() },
    events: { on(name, callback) {
      const previous = events.get(name);
      events.set(name, previous ? event => Promise.all([previous(event), callback(event)]) : callback);
    } },
    experimental_hooks: { on: (name, callback) => dispatchHooks.set(name, callback) },
    background: { schedule: (name, _cron, callback) => schedules.set(name, callback) },
    ui: { requestInput: t.mock.fn(async () => ({ outcome: 'cancelled', reason: 'user' })) },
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
    sdk: { threads, plugins, ...sdk },
    onDispose: hook => hooks.push(hook),
    agents: { registerTool(tool) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); }, configure: callback => { configure = callback; } },
    cli: { register(registration) { assert.equal(cli, undefined); cli = registration; } },
    rpc: {
      register(schema, methods) { contract = schema; handlers = methods; },
      experimental_invalidate: invalidate,
    },
  };
  const reload = () => {
    dispose();
    tools.clear();
    cli = undefined;
    return registerAssistants(bb, service ?? watchService(), observerOptions);
  };
  reload();
  return {
    bb, db, threads, plugins, dispose, events, dispatchHooks, schedules,
    async emit(name, event) { await new Promise(resolve => setImmediate(resolve)); await events.get(name)?.(event); },
    invalidate, warn, kv, tools,
    cliName: cli.name,
    runCli: (args, ctx = {}) => cli.run(args, ctx),
    invoke(name, params, ctx) {
      const tool = tools.get(name);
      return tool.execute(tool.parameters.parse(params), ctx);
    },
    reload,
    async call(method, input = {}, caller = { kind: 'client' }) {
      const result = await handlers[method](contract[method].input.parse(input),
        { experimental_caller: caller, experimental_signal: new AbortController().signal });
      return contract[method].output.parse(result);
    },
    configure: context => configure({ origin: { pluginId: context.thread.originPluginId },
      project: { id: context.thread.projectId }, ...context }),
    importThread(id) { importedId = id; onSettingsChange(); },
  };
}

export const flush = () => new Promise(resolve => setImmediate(resolve));

export async function autonomyFixture(t, { level = 'L2', maxParallel = 2, approvalGithub } = {}) {
  const root = makeThread('thr_assistant');
  const rows = [root], metadata = new Map([[root.id, { assistantId }]]);
  const host = { id: 'host_test', name: 'Test', status: 'connected', lifecycle: { phase: 'active' } };
  const project = { id: root.projectId, name: 'Test', kind: 'standard', sources: [{ hostId: host.id, isDefault: true }] };
  const branch = { kind: 'branch', branchName: 'main', headSha: 'a'.repeat(40) };
  const environment = (id, patch = {}) => ({ id, projectId: project.id, hostId: host.id, managed: true, isWorktree: true,
    isGitRepo: true, lifecycle: { phase: 'active' }, environmentProviderId: 'git-worktree', ...patch });
  const git = (patch = {}) => ({ outcome: 'available', workspace: { checkout: branch, mergeBase: { aheadCount: 0 },
    workingTree: { fileCount: 0, hasUncommittedChanges: false }, ...patch } });
  const sdk = {
    hosts: { list: async () => [host], get: async () => host },
    projects: { get: async () => project, branches: async () => ({ checkout: branch }), list: async () => [project],
      defaultExecutionOptions: async () => ({ providerId: 'codex' }) },
    providers: { list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'host' } }],
      models: async () => ({ models: [{ id: 'test-model', model: 'test-model', isDefault: true, reasoningDiscovery: 'known',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }], selectedOnlyModels: [] }) },
    system: { config: async () => ({ generalSettings: {} }) },
    environments: { get: async ({ environmentId }) => environment(environmentId) },
  };
  let at = Date.now(), next = 0;
  const rpcReplies = { 'bb--git/workspaceStatus': git(), 'bb--github-pr-status/refresh': { ok: true } };
  const h = harness(t, { legacy: true, rows, metadata, sdk, rpcReplies, observerOptions: { now: () => at, approvalGithub } });
  await h.call('list');
  h.db.prepare("UPDATE assistant_profiles SET autonomy_level=?,push_timezone='UTC'").run(level);
  h.db.prepare('UPDATE assistant_global_state SET max_parallel=?').run(maxParallel);
  const manualSpawn = h.threads.spawn;
  async function autoSpawn(input, { bypassHook = false, afterDispatch } = {}) {
    const thread = makeThread('thr_auto_' + ++next, { title: input.title, projectId: input.projectId,
      visibility: input.visibility, environmentId: 'env_auto_' + next });
    rows.push(thread);
    metadata.set(thread.id, input.pluginMetadata);
    if (!bypassHook) {
      const response = h.dispatchHooks.get('message.dispatch')({ thread, attempt: 'start-turn', initiator: 'user',
        originPluginId: h.bb.pluginId, experimental_submission: input.pluginSubmission, environment: null,
        requestedExecution: { permissionMode: input.permissionMode }, environmentIntent: { ...input.environment, kind: 'provider' } });
      if (response.action !== 'proceed')
        throw Object.assign(Error(response.message), { status: 409, code: 'dispatch_rejected' });
    }
    await afterDispatch?.(thread);
    return thread;
  }
  h.threads.spawn = t.mock.fn(input => input.pluginSubmission ? autoSpawn(input) : manualSpawn(input));
  const task = { key: 'look-at-ci', title: 'Проверить CI', mode: 'diagnose', objective: 'Find the failing task',
    expectedResult: 'List causes with evidence' };
  async function invokeTool(name, params, thread = root, patch = {}) {
    const out = await h.invoke(name, params, { threadId: thread.id, projectId: thread.projectId,
      signal: new AbortController().signal, ...patch });
    return typeof out === 'string' ? JSON.parse(out) : JSON.parse(out.content[0].text);
  }
  async function rpc(name, params) {
    const result = await h.call(name, params);
    assert.ok(result.ok, JSON.stringify(result));
    return result.data;
  }
  const launchRow = id => h.db.prepare('SELECT * FROM assistant_work_launches WHERE decision_id=? ORDER BY created_at DESC').get(id);
  return { ...h, rows, root, metadata, task, rpc, invokeTool, autoSpawn, sdk, git, rpcReplies, launchRow,
    now: () => at, advance: ms => { at += ms; }, tick: () => h.schedules.get('autonomy-tick')() };
}

export async function workFixture(t, options = {}) {
  const root = makeThread('thr_assistant');
  const rows = [root], metadata = new Map([[root.id, { assistantId }]]);
  const h = harness(t, { legacy: true, rows, metadata, ...options });
  async function rpc(name, input) {
    const result = await h.call(name, input);
    assert.ok(result.ok, JSON.stringify(result));
    return result.data;
  }
  await h.call('list');
  async function start() {
    const requestId = randomUUID();
    const { threadId } = await rpc('workStart', { assistantId, requestId, request: composerRequest });
    return rows.find(row => row.id === threadId);
  }
  const thread = await start();
  async function invoke(name, params, row = thread, overrides = {}) {
    const result = await h.invoke(name, params, { threadId: row.id, projectId: row.projectId,
      signal: new AbortController().signal, ...overrides });
    return typeof result === 'string' ? JSON.parse(result) : JSON.parse(result.content[0].text);
  }
  return { ...h, rpc, thread, root, rows, metadata, start, invokeTool: invoke,
    report: (params, row = thread) => invoke('bb_assistants_work_report', params, row),
    launch: () => h.db.prepare('SELECT * FROM assistant_work_launches WHERE thread_id=?').get(thread.id) };
}

// Node executables named gh/bb run the fixture entries directly on Windows, where execFile
// cannot launch .cmd files without a shell. The POSIX launchers use the same fixture entries.
const mockCli = internal => `
const fs = require('node:fs');
const { hash } = require('node:crypto');
const { basename } = require('node:path');
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync('github.json', 'utf8'));
const memoryPath = process.env.BB_WATCH_MEMORY_PATH || 'automation/bb-watch-memory.json';
if (command === 'assistants') {
  const staged = JSON.parse(fs.readFileSync(memoryPath + ${JSON.stringify(watchStagingSuffix)}, 'utf8'));
  fs.appendFileSync('bb.log', JSON.stringify({ command, args, staged }) + '\\n');
  if (fixture.ingestFailure === 'before') {
    process.exitCode = 23;
  } else {
    async function requestAck() {
      if (fixture.ingestUrl) {
        const response = await fetch(fixture.ingestUrl, {
          method: 'POST', body: JSON.stringify(args),
        });
        return response.json();
      }
      return { exitCode: 0, stdout: JSON.stringify({
        ok: true, batchId: staged.batch.batchId, payloadHash: hash('sha256', JSON.stringify(staged.batch)),
      }) };
    }
    requestAck().then(ack => {
      if (fixture.ingestFailure === 'lost-ack') process.exitCode = 23;
      else if (fixture.ingestFailure === 'wrong-ack') console.log('{"ok":true}');
      else {
        process.exitCode = ack.exitCode;
        process.stdout.write(ack.stdout ?? '');
        process.stderr.write(ack.stderr ?? '');
      }
    }).catch(() => { process.exitCode = 24; });
  }
} else if (command === 'thread') {
  const memory = fs.existsSync(memoryPath) ? JSON.parse(fs.readFileSync(memoryPath, 'utf8')) : null;
  fs.appendFileSync('bb.log', JSON.stringify({ command, args, memory, message: fs.readFileSync(0, 'utf8') }) + '\\n');
  if (!fixture.allowDelivery) {
    console.error(${JSON.stringify(internal.stderr + internal.token)});
    process.exitCode = 21;
  }
} else {
  fs.appendFileSync('gh.log', JSON.stringify([command, ...args]) + '\\n');
  if (process.env.BB_WATCH_TEST_SECRET || process.env.GH_PROMPT_DISABLED !== '1' || process.env.GH_HOST !== 'github.com') {
    throw new Error('Unexpected gh environment');
  }
  function reply() {
    const payload = command === 'api'
      ? fixture.releases[args[0].split('/').slice(1, 3).join('/')]
      : fixture.pulls[args[3] + '#' + args[1]];
    if (payload === 'FAIL') {
      console.log(${JSON.stringify(internal.token)});
      console.error(${JSON.stringify(internal.stderr + internal.token)});
      process.exitCode = 22;
    } else {
      console.log(JSON.stringify(payload));
    }
  }
  if (fixture.waitForGithub) {
    const timer = setInterval(() => {
      if (!fs.existsSync('github-release')) return;
      clearInterval(timer);
      reply();
    }, 20);
  } else {
    reply();
  }
}
`;

const watchScript = fileURLToPath(new URL('../automation/bb-watch.mjs', import.meta.url));
export function watchProcessFixture(t, {
  fixture, configFile, memory, nested = false, internal = { token: 'test token', stderr: 'private diagnostic' },
  projectId = 'proj_test', automationId = 'auto_test', threadId = 'thr_receiver', tempRoot = tmpdir(),
}) {
  const cwd = mkdtempSync(join(tempRoot, 'bb-watch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  const directory = join(cwd, nested ? 'custom snapshot directory' : 'automation');
  const memoryPath = join(directory, nested ? 'previous.json' : 'bb-watch-memory.json');
  const configPath = join(directory, 'bb-watch-config.json');
  mkdirSync(bin);
  mkdirSync(directory);
  const putJson = (path, contents) => writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  putJson(join(cwd, 'package.json'), { type: 'commonjs' });
  for (const name of ['api', 'pr', 'assistants', 'thread']) writeFileSync(join(cwd, name), "require('./fixture.cjs');\n");
  writeFileSync(join(cwd, 'fixture.cjs'), mockCli(internal));
  if (process.platform === 'win32') {
    const gh = join(bin, 'gh.exe');
    copyFileSync(process.execPath, gh);
    linkSync(gh, join(bin, 'bb.exe'));
  } else {
    const node = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    for (const name of ['gh', 'bb']) writeFileSync(join(bin, name), `#!/bin/sh\nexec ${node} "$@"\n`, { mode: 0o700 });
  }
  const setGithub = contents => putJson(join(cwd, 'github.json'), contents);
  const setConfig = contents => putJson(configPath, contents);
  setGithub(fixture);
  if (configFile !== undefined) setConfig(configFile);
  if (memory !== undefined) putJson(memoryPath, memory);
  for (const name of ['gh.log', 'bb.log']) writeFileSync(join(cwd, name), '');
  const calls = name => readFileSync(join(cwd, name + '.log'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const files = () => readdirSync(cwd, { recursive: true }).sort();
  const stored = () => JSON.parse(readFileSync(memoryPath, 'utf8'));
  const stagingPath = memoryPath + watchStagingSuffix;
  const staged = () => JSON.parse(readFileSync(stagingPath, 'utf8'));
  function command(args, { recipient = threadId, scriptArgs = [watchScript] } = {}) {
    const env = { ...process.env, BB_WATCH_TEST_SECRET: internal.token };
    for (const key of Object.keys(env)) {
      if (['PATH', 'BB_PROJECT_ID', 'BB_AUTOMATION_ID', 'BB_WATCH_THREAD_ID', 'BB_WATCH_MEMORY_PATH',
        'NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())) delete env[key];
    }
    env.PATH = bin + delimiter + (process.env.PATH ?? '');
    if (nested) env.BB_WATCH_MEMORY_PATH = memoryPath;
    if (recipient) env.BB_WATCH_THREAD_ID = recipient;
    env.BB_PROJECT_ID = projectId;
    env.BB_AUTOMATION_ID = automationId;
    return [[...scriptArgs, ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 }];
  }
  return {
    run(args, options) {
      const child = spawnSync(process.execPath, ...command(args, options));
      assert.ifError(child.error);
      return child;
    },
    runAsync(args, options) {
      return new Promise((resolve, reject) => {
        execFile(process.execPath, ...command(args, options), (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') reject(error);
          else resolve({ status: error?.code ?? 0, stdout, stderr });
        });
      });
    },
    calls, files, stored, staged, directory, memoryPath, stagingPath, configPath, setConfig, setGithub,
    releaseGithub: () => writeFileSync(join(cwd, 'github-release'), ''),
  };
}
