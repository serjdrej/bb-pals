import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { insertRoutineSeed } from '../assistant-storage.ts';
import { builtinTemplates } from '../builtin-templates.ts';
import { architectToolNames } from '../work-roles.ts';
import { builderInputs, oneOffSpawnInput } from '../ui-logic.ts';
import { architectBlueprint, architectRitual, architectWatcher, assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { flush, harness, makeThread } from './server-fixture.mjs';

const projectId = composerRequest.projectId;
const [catalogTool, setTool] = architectToolNames;
const empty = { tools: [], skills: [] };
const oneOff = { version: 1, outcome: 'one_off', destination: 'bb', rationale: 'One review is enough.',
  preferences: profileInput.preferences, initialPrompt: 'Review the release notes.' };
const launchInput = () => ({ requestId: randomUUID(), request: composerRequest });

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function fixture(t, options = {}) {
  const rows = options.rows ?? [], metadata = options.metadata ?? new Map();
  const h = harness(t, { ...options, rows, metadata });
  const rpc = async (method, input) => unwrap(await h.call(method, input));
  const launch = async (input = launchInput()) => {
    const result = await rpc('interviewStart', input);
    return { ...result, thread: rows.find(row => row.id === result.threadId) };
  };
  const tool = async (name, params, thread, context = {}) => {
    const value = await h.invoke(name, params, { threadId: thread.id, projectId: thread.projectId,
      signal: new AbortController().signal, ...context });
    return typeof value === 'string' ? JSON.parse(value) : JSON.parse(value.content[0].text);
  };
  const counts = () => Object.fromEntries(['profiles', 'memory_blocks', 'routines', 'routine_ops'].map(table =>
    [table, h.db.prepare('SELECT count(*) AS n FROM assistant_' + table).get().n]));
  return { ...h, rpc, rows, metadata, launch, tool, counts,
    configureThread: thread => h.configure({ thread, pluginMetadata: metadata.get(thread.id) }) };
}

test('first synchronous configure binds a single interview before spawn returns', async t => {
  const h = fixture(t);
  assert.equal(await h.rpc('interviewActive'), null);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  const input = launchInput();
  h.threads.spawn.mock.mockImplementation(async args => {
    assert.equal(args.visibility, 'hidden');
    assert.deepEqual(args.input, input.request.input);
    for (const key of ['parentThreadId', 'sourceThreadId', 'lifecycleOwnerThreadId'])
      assert.equal(Object.hasOwn(args, key), false);
    const thread = makeThread('thr_first_interview', { projectId: args.projectId });
    const { pluginMetadata } = args;
    const row = () => h.db.prepare('SELECT * FROM assistant_interviews').get();
    assert.equal(row().state, 'starting');
    assert.equal(row().nonce, pluginMetadata.nonce);
    assert.equal(row().request_id, input.requestId);
    assert.equal(row().thread_id, null);
    for (const patch of [
      { pluginMetadata: { ...pluginMetadata, nonce: 'forged' } }, { project: { id: 'proj_fake' } },
      { origin: { pluginId: 'untrusted', kind: null } }, { origin: { pluginId: h.bb.pluginId, kind: 'fork' } },
      { thread: makeThread(thread.id, { originPluginId: 'untrusted' }) },
      { thread: makeThread(thread.id, { lifecycleOwnerThreadId: 'thr_owner' }) },
      { thread: makeThread(thread.id, { archivedAt: 0 }) },
    ]) assert.deepEqual(h.configure({ thread, pluginMetadata, ...patch }), empty);
    assert.equal(row().thread_id, null);
    // Match the documented SDK shape: the first hook does not get lifecycle timestamps.
    const first = h.configure({ thread: { id: thread.id, title: null, parentThreadId: null, sourceThreadId: null },
      origin: { pluginId: h.bb.pluginId, kind: null }, project: { id: projectId }, pluginMetadata });
    assert.deepEqual(first.tools, architectToolNames);
    assert.deepEqual(first.skills, ['assistant-architect']);
    assert.match(first.instructions, /expectedRevision/);
    assert.equal(row().state, 'open');
    assert.equal(row().thread_id, thread.id);
    assert.deepEqual(h.configure({ thread: makeThread('thr_copy'), pluginMetadata }), empty);
    h.rows.push(thread);
    h.metadata.set(thread.id, pluginMetadata);
    throw Error('spawn response lost after configure');
  });
  const { thread, ...started } = await h.launch(input);
  assert.deepEqual(started, { interviewId: started.interviewId, threadId: thread.id, state: 'open', revision: 0, mode: 'create' });
  h.reload();
  assert.deepEqual(await h.rpc('interviewActive'), started);
  assert.deepEqual(h.configureThread(thread).tools, architectToolNames);
  assert.deepEqual(await h.rpc('interviewStart', input), started);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

test('a lost interviewStart response is recoverable by the original request ID after reload', async t => {
  const h = fixture(t);
  const input = launchInput();
  const replies = await Promise.all([h.rpc('interviewStart', input), h.rpc('interviewStart', input)]);
  assert.equal(replies[0].interviewId, input.requestId);
  assert.equal(replies[1].interviewId, input.requestId);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
  h.reload();
  const first = await h.rpc('interviewGet', { interviewId: input.requestId });
  assert.equal(first.state, 'open');
  assert.equal(first.threadId, replies[0].threadId);
  assert.deepEqual(await h.rpc('interviewActive'), first);
  assert.equal(h.threads.spawn.mock.callCount(), 1);

  const second = await h.launch();
  assert.notEqual(second.interviewId, first.interviewId);
  assert.notEqual(second.threadId, first.threadId);
  assert.equal((await h.rpc('interviewGet', { interviewId: first.interviewId })).state, 'open');
  h.threads.experimental_listCascade = async () => ({ threads: [{ threadId: first.threadId, cascadeThreadIds: [first.threadId] }] });
  h.threads.experimental_listDescendants = async () => ({ threads: [{ threadId: first.threadId, descendantIds: [] }] });
  h.threads.archive = async ({ threadId }) => {
    assert.equal(threadId, first.threadId);
    h.rows.find(row => row.id === threadId).archivedAt = Date.now();
    return { archivedThreadIds: [threadId] };
  };
  assert.equal((await h.rpc('interviewArchive', { interviewId: first.interviewId, expectedRevision: first.revision })).state, 'archived');
  assert.equal((await h.rpc('interviewActive')).interviewId, second.interviewId);
});

test('lost start reconciles a unique owned hidden thread and retries only a definite rejection', async t => {
  const h = fixture(t);
  const input = launchInput();
  let seed;
  h.threads.spawn.mock.mockImplementation(async args => { seed = args.pluginMetadata; throw Error('lost spawn'); });
  const uncertain = await h.rpc('interviewStart', input);
  assert.equal(uncertain.state, 'uncertain');
  const wrong = makeThread('thr_wrong_origin', { originPluginId: null });
  const fork = makeThread('thr_fork', { sourceThreadId: 'thr_origin' });
  const main = makeThread('thr_reconciled');
  const duplicate = makeThread('thr_duplicate');
  h.rows.push(wrong, fork, main, duplicate);
  for (const row of h.rows) h.metadata.set(row.id, seed);
  h.reload();
  assert.deepEqual(await h.rpc('interviewGet', { interviewId: uncertain.interviewId }), uncertain);
  assert.deepEqual(h.configureThread(main), empty);
  duplicate.deletedAt = 1;
  assert.equal((await h.rpc('interviewStart', input)).threadId, main.id);
  assert.equal(h.threads.spawn.mock.callCount(), 1);
  assert.equal((await h.call('interviewStart', { ...input, request: { ...input.request, model: 'other-model' } })).code, 'CONFLICT');

  const retry = launchInput();
  let rejectedNonce;
  h.threads.spawn.mock.mockImplementationOnce(async ({ pluginMetadata }) => {
    rejectedNonce = pluginMetadata.nonce;
    throw Object.assign(Error('rejected'), { status: 422, code: 'invalid_input' });
  });
  const failed = await h.rpc('interviewStart', retry);
  assert.equal(failed.state, 'failed');
  h.threads.spawn.mock.mockImplementation(async ({ pluginMetadata }) => {
    assert.equal(pluginMetadata.interviewId, failed.interviewId);
    assert.notEqual(pluginMetadata.nonce, rejectedNonce);
    const thread = makeThread('thr_retry');
    h.rows.push(thread);
    h.metadata.set(thread.id, pluginMetadata);
    return thread;
  });
  const opened = await h.rpc('interviewStart', retry);
  assert.equal(opened.state, 'open');
  assert.equal((await h.rpc('interviewActive')).interviewId, opened.interviewId);
  assert.equal((await h.rpc('interviewGet', { interviewId: uncertain.interviewId })).threadId, main.id);
});

test('catalog pages active profiles and projects only safe fields and exact target matches', async t => {
  const root = makeThread('thr_legacy_root', { originPluginId: null });
  const archived = makeThread('thr_archived_root', { archivedAt: 0 });
  const h = fixture(t, { rows: [root, archived], metadata: new Map([[root.id, {}], [archived.id, { kind: 'excluded' }]]) });
  await h.call('list');
  h.metadata.set(archived.id, {});
  await h.call('save', { ...profileInput, instructions: 'private SOP contents' });
  const archivedId = 'asst_' + randomUUID(), rootOwner = 'asst_' + randomUUID();
  for (const [owner, thread] of [[rootOwner, root], [archivedId, archived]]) {
    await h.call('save', { ...profileInput, id: owner, name: owner });
    h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(thread.id, owner);
  }
  const { thread } = await h.launch();
  const fork = makeThread('thr_catalog_fork', { sourceThreadId: thread.id });
  h.rows.push(fork);
  h.metadata.set(fork.id, h.metadata.get(thread.id));
  h.importThread(fork.id);
  assert.ok(!(await h.call('list')).some(row => row.id === fork.id || row.id === thread.id));
  for (let i = 0; i < 26; i++) await h.call('save', { ...profileInput, id: 'thr_catalog_' + i, name: 'Extra ' + i });
  const memory = { assistantId, key: 'secret', title: 'private memory', body: 'private model context', pinned: true, active: true };
  await h.rpc('memoryPut', memory);
  h.db.prepare("INSERT INTO assistant_routines (id,assistant_id,kind,project_id,state,desired_config_json,created_at,updated_at) VALUES (?,?,?,?, 'draft', ?,1,1)")
    .run('routine_' + 'a'.repeat(32), assistantId, architectWatcher.kind, projectId, JSON.stringify(architectWatcher));
  h.db.prepare("INSERT INTO assistant_routines (id,assistant_id,kind,project_id,state,desired_config_json,created_at,updated_at) VALUES (?,?,?,?, 'draft', ?,1,1)")
    .run('routine_' + 'b'.repeat(32), assistantId, architectRitual.kind, projectId, JSON.stringify(architectRitual));
  h.db.prepare("INSERT INTO assistant_watcher_state (routine_id,snapshot_json,created_at,updated_at) VALUES (?, ?,1,1)")
    .run('routine_' + 'a'.repeat(32), JSON.stringify({ secret: 'private snapshot' }));
  h.db.prepare("INSERT INTO assistant_inbox_items VALUES ('private-item',?,'watch','event','key','private inbox','private chat','{}',NULL,'normal','open',NULL,NULL,1,1,1,0,NULL)").run(assistantId);
  const first = await h.tool(catalogTool, { target: { projectId, repo: 'SAMPLE/HIDDEN-PR', number: 27 } }, thread);
  assert.equal(first.profiles.length, 25);
  assert.equal(first.revision, 0);
  assert.ok(first.nextAfter);
  assert.deepEqual(first.matches, [{ assistantId, routineId: 'routine_' + 'a'.repeat(32) }]);
  assert.deepEqual(first.profiles.find(row => row.id === assistantId), {
    id: assistantId, name: profileInput.name, projectId: null, hasRoot: false, routineCount: 2,
    routines: [{ projectId, kind: 'watcher', targetCount: 2, trigger: architectWatcher.trigger },
      { projectId, kind: 'ritual', targetCount: 0, trigger: architectRitual.trigger }],
  });
  assert.deepEqual(first.profiles.find(row => row.id === rootOwner), {
    id: rootOwner, name: rootOwner, projectId, hasRoot: true, routineCount: 0, routines: [],
  });
  const rest = await h.tool(catalogTool, { after: first.nextAfter }, thread);
  assert.equal(rest.nextAfter, null);
  assert.equal(new Set([...first.profiles, ...rest.profiles].map(row => row.id)).size, 28);
  assert.ok(![...first.profiles, ...rest.profiles].some(row => row.id === archivedId));
  assert.doesNotMatch(JSON.stringify(first), /private|visible-repo|hidden-pr|instructions|memory|prompt|env|path|snapshot|thr_legacy_root/);
  assert.deepEqual((await h.tool(catalogTool, { target: { projectId: 'proj_other', repo: 'sample/visible-repo' } }, thread)).matches, []);
  assert.equal((await h.tool(catalogTool, {}, fork)).code, 'FORBIDDEN');
  assert.equal((await h.tool(catalogTool, {}, thread, { projectId: 'proj_other' })).code, 'FORBIDDEN');
  assert.equal((await h.tool(catalogTool, {}, thread, { threadId: 'thr_missing' })).code, 'FORBIDDEN');
  assert.equal(h.threads.output.mock.callCount(), 0);
});

test('model and manual edits share a CAS and reject writes once applied', async t => {
  const h = fixture(t);
  const { interviewId, thread } = await h.launch();
  const view = () => h.rpc('blueprintGet', { interviewId });
  assert.deepEqual(await view(), { interviewId, revision: 0, blueprint: null, applied: false, applyResult: null, memoryBudget: null });
  const params = { expectedRevision: 0, blueprint: architectBlueprint };
  assert.deepEqual(await h.tool(setTool, params, thread), { interviewId, revision: 1 });
  assert.deepEqual((await view()).memoryBudget.includedKeys, ['cadence']);
  const conflict = await h.call('blueprintEdit', { ...params, interviewId });
  assert.equal(conflict.code, 'CONFLICT');
  assert.equal(conflict.currentRevision, 1);
  assert.equal((await h.rpc('blueprintEdit', { interviewId, expectedRevision: 1, blueprint: oneOff })).revision, 2);
  const { version, rationale, ...result } = oneOff;
  const input = { interviewId, expectedRevision: 2, requestId: randomUUID() };
  assert.deepEqual(await h.rpc('blueprintApply', input), result);
  assert.deepEqual(await h.rpc('blueprintApply', input), result);
  assert.deepEqual((await view()).applyResult, result);
  assert.equal((await view()).applied, true);
  assert.equal((await h.tool(setTool, { expectedRevision: 2, blueprint: oneOff }, thread)).currentRevision, 2);
  assert.equal((await h.call('blueprintEdit', { ...params, expectedRevision: 2, interviewId })).code, 'CONFLICT');
  assert.equal((await h.call('blueprintApply', { ...input, expectedRevision: 1 })).code, 'CONFLICT');
  assert.equal((await h.call('blueprintApply', { ...input, requestId: randomUUID() })).code, 'CONFLICT');
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('blueprint') && call.arguments[0].includes(interviewId)));
  assert.equal(h.threads.spawn.mock.callCount(), 1);
});

function automationMock(check) {
  const records = new Map();
  const calls = [];
  let reject = true;
  const read = ({ automationId }) => records.get(automationId);
  function state(input, enabled) {
    const row = read(input);
    row.enabled = enabled;
    const { resolvedWorkingDirectory, ...execution } = row.execution;
    return { ...row, execution };
  }
  const methods = {
    automations_create(input) {
      if (calls.length < 2) check(input);
      calls.push(input);
      if (calls.length === 2 && reject) {
        reject = false;
        throw Object.assign(Error('private error detail'), { code: 'invalid_input', status: 422 });
      }
      const id = 'auto_' + calls.length;
      const execution = input.execution.mode === 'script' ? { ...input.execution, scriptFile: 'generated.sh',
        storedScriptPath: '/private/generated.sh', resolvedWorkingDirectory: '/private/' } : input.execution;
      const row = { ...input, id, execution,
        createdByThreadId: null, nextRunAt: null, lastRunAt: null, runCount: 0,
        lastRunStatus: null, lastRunThreadId: null, lastError: null, createdAt: 1, updatedAt: 1 };
      records.set(id, row);
      return row;
    },
    automations_get: read,
    automations_update(input) { return Object.assign(read(input), { name: input.name }); },
    automations_pause: input => state(input, false),
    automations_resume: input => state(input, true),
  };
  const rpcReplies = Object.fromEntries(Object.entries(methods).map(([name, run]) =>
    ['automations/' + name, async ({ input }) => structuredClone(run(input))]));
  return { calls, rpcReplies };
}

test('new assistant commits local data first and reports partial Automation failure without duplicates', async t => {
  const external = automationMock(() => {
    assert.deepEqual(h.counts(), { profiles: 1, memory_blocks: 5, routines: 3, routine_ops: 3 });
    assert.equal(h.db.prepare('SELECT state FROM assistant_routines WHERE kind=?').get('ritual').state, 'waiting_root');
    const row = h.db.prepare('SELECT apply_request_id,apply_result_json FROM assistant_blueprints').get();
    assert.equal(row.apply_request_id, apply.requestId);
    assert.equal(JSON.parse(row.apply_result_json).routines[0].status, 'pending');
  });
  const h = fixture(t, { rpcReplies: external.rpcReplies, sdk: {
    projects: { list: async () => [{ id: projectId }] },
  } });
  const { interviewId, thread } = await h.launch();
  const { memory: [block] } = architectBlueprint;
  const blueprint = { ...architectBlueprint, routines: [architectWatcher,
    { ...architectWatcher, name: 'Other watcher' }, architectRitual], memory: [
    { ...block, key: 'a', body: 'a'.repeat(1000), pinned: false },
    { ...block, key: 'b', body: 'b'.repeat(1000), pinned: true },
    { ...block, key: 'c', body: 'c'.repeat(1000), pinned: true },
    { ...block, key: 'd', body: 'd'.repeat(100), pinned: false },
    { ...block, key: 'inactive', active: false },
  ] };
  const edited = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint });
  assert.deepEqual(edited.memoryBudget.includedKeys, ['b', 'c', 'd']);
  const apply = { interviewId, expectedRevision: edited.revision, requestId: randomUUID() };
  const [created, replay] = await Promise.all([h.rpc('blueprintApply', apply), h.rpc('blueprintApply', apply)]);
  assert.deepEqual(replay, created);
  assert.match(created.assistantId, /^asst_/);
  assert.deepEqual(created.routines.map(row => row.status), ['ready', 'failed', 'waiting_root']);
  assert.ok(created.routines[1].message);
  assert.doesNotMatch(JSON.stringify(created), /private/);
  const { assistantId: id } = created;
  assert.deepEqual((await h.call('list')).map(({ id, name, instructions }) => ({ id, name, instructions })),
    [{ id, name: blueprint.profile.name, instructions: blueprint.profile.instructions }]);
  const memory = await h.rpc('memoryList', { assistantId: id });
  assert.deepEqual(memory.includedIds.map(id => memory.blocks.find(block => block.id === id).key), edited.memoryBudget.includedKeys);
  assert.ok(memory.blocks.every(block => block.source === 'user'));
  assert.equal((await h.rpc('pushSettingsGet', { assistantId: id })).timezone, 'UTC');
  assert.equal((await h.tool(setTool, { expectedRevision: edited.revision, blueprint }, thread)).code, 'CONFLICT');
  h.reload();
  assert.deepEqual(await h.rpc('blueprintApply', apply), created);
  assert.equal(external.calls.length, 2);
  const failed = created.routines[1], failedView = await h.rpc('routineGet', { assistantId: id, routineId: failed.routineId });
  assert.ok(failedView.actions.includes('retry'));
  const recovered = await h.rpc('routineRetry', { assistantId: id, routineId: failed.routineId, requestId: randomUUID() });
  assert.equal(recovered.state, 'ready');
  assert.deepEqual(await h.rpc('blueprintApply', apply), created);
});

test('one transaction rolls profile, memory, settings and routine intent back on a local failure', async t => {
  const h = fixture(t, { sdk: { projects: { list: async () => [{ id: projectId }] } } });
  const { interviewId } = await h.launch();
  const blueprint = { ...architectBlueprint, routines: [architectWatcher,
    { ...architectRitual, trigger: { triggerType: 'once', runAt: 1 } }] };
  await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint });
  assert.equal((await h.call('blueprintApply', { interviewId, expectedRevision: 1, requestId: randomUUID() })).code, 'INVALID_AUTOMATION');
  assert.deepEqual(h.counts(), { profiles: 0, memory_blocks: 0, routines: 0, routine_ops: 0 });
  assert.equal((await h.rpc('blueprintGet', { interviewId })).applied, false);
  assert.equal(h.plugins.callRpc.mock.calls.filter(call => call.arguments[0].pluginId === 'automations').length, 0);
});

test('a transferred blueprint keeps every field and its waiting ritual activates in the actual root project', async t => {
  const actualProject = 'proj_actual';
  const external = automationMock(() => {});
  const h = fixture(t, { rpcReplies: external.rpcReplies, sdk: {
    projects: { list: async () => [{ id: projectId }, { id: actualProject }] },
    providers: { list: async () => [{ id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits'] } }] },
  } });
  h.threads.defaultExecutionOptions = async () => ({ model: 'root-model', reasoningLevel: 'high', permissionMode: 'accept-edits' });
  const originalSpawn = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await originalSpawn(input);
    if (input.pluginMetadata.kind === 'assistant-root') {
      thread.environmentId = 'env_actual';
      thread.providerId = 'codex';
    }
    return thread;
  };
  const { interviewId } = await h.launch();
  const blueprint = { ...architectBlueprint, routines: [architectRitual], profile: { ...architectBlueprint.profile, name: 'Edited in manual mode' },
    routineSeeds: [{ kind: 'watcher', name: 'Seed for later', trigger: null }],
    push: { mode: 'urgent_only', timezone: 'Europe/Moscow', quietHours: { start: 1320, end: 420 }, dailyLimit: 4 } };
  const edited = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint });
  const apply = { interviewId, expectedRevision: edited.revision, requestId: randomUUID() };
  const created = await h.rpc('blueprintApply', apply);
  const { assistantId, routines: [ritual] } = created;
  assert.equal(ritual.status, 'waiting_root');
  assert.deepEqual((await h.rpc('routineSeedList', { assistantId })).map(row => row.seed), blueprint.routineSeeds);
  assert.equal(external.calls.length, 0);
  const [profile] = await h.call('list');
  assert.deepEqual({ name: profile.name, instructions: profile.instructions, avatar: profile.avatar, preferences: profile.preferences }, blueprint.profile);
  const { blocks } = await h.rpc('memoryList', { assistantId });
  assert.deepEqual(blocks.map(({ key, body, title, active, pinned }) => ({ key, body, title, active, pinned })), blueprint.memory);
  const { mode, timezone, quietHours, dailyLimit } = await h.rpc('pushSettingsGet', { assistantId });
  assert.deepEqual({ mode, timezone, quietHours, dailyLimit }, blueprint.push);

  const request = { ...composerRequest, projectId: actualProject };
  const { threadId } = await h.call('start', { id: assistantId, request });
  await flush();
  const current = await h.rpc('routineGet', { assistantId, routineId: ritual.routineId });
  assert.equal(current.state, 'ready');
  assert.deepEqual(current.spec, { ...architectRitual, projectId: actualProject });
  assert.equal(external.calls.length, 1);
  assert.equal(external.calls[0].projectId, actualProject);
  assert.deepEqual(external.calls[0].execution, { mode: 'agent', prompt: architectRitual.prompt, providerId: 'codex',
    model: 'root-model', reasoningLevel: 'high', permissionMode: 'accept-edits', targetThreadId: threadId,
    environment: { type: 'reuse', environmentId: 'env_actual' } });
  await h.call('start', { id: assistantId, request });
  await flush();
  assert.equal(external.calls.length, 1);
  assert.deepEqual(await h.rpc('blueprintApply', apply), created);
});

test('after losing the final apply result a replay recovers the committed routine without recreating it', async t => {
  const external = automationMock(() => {});
  const h = fixture(t, { rpcReplies: external.rpcReplies, sdk: { projects: { list: async () => [{ id: projectId }] } } });
  const { interviewId } = await h.launch();
  const blueprint = { ...architectBlueprint, routines: [architectWatcher] };
  await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint });
  h.db.exec(`CREATE TRIGGER lose_result BEFORE UPDATE OF apply_result_json ON assistant_blueprints
    WHEN OLD.apply_request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'simulated result write failure'); END`);
  const input = { interviewId, expectedRevision: 1, requestId: randomUUID() };
  assert.equal((await h.call('blueprintApply', input)).code, 'INTERNAL');
  const committed = await h.rpc('blueprintGet', { interviewId });
  assert.equal(committed.applied, true);
  assert.equal(committed.applyResult.routines[0].status, 'pending');
  h.db.exec('DROP TRIGGER lose_result');
  h.reload();
  const replay = await h.rpc('blueprintApply', input);
  assert.equal(replay.assistantId, committed.applyResult.assistantId);
  assert.equal(replay.routines[0].routineId, committed.applyResult.routines[0].routineId);
  assert.equal(replay.routines[0].status, 'ready');
  assert.equal(external.calls.length, 1);
  assert.deepEqual(h.counts(), { profiles: 1, memory_blocks: 1, routines: 1, routine_ops: 1 });
});

test('apply validates the project, machine and model before writing local data', async t => {
  const model = { providerId: 'codex', model: 'model-a', reasoningLevel: 'high' };
  const options = t.mock.fn(async () => ({ models: [{ id: 'model-b', model: 'model-b' }], modelLoadError: null }));
  const h = fixture(t, { sdk: {
    projects: { list: async () => [{ id: projectId }] },
    hosts: { list: async () => [{ id: 'host_test', status: 'connected', lifecycle: { phase: 'active' } }] },
    providers: { models: options },
  } });
  const { interviewId } = await h.launch();
  const selected = { projectId, hostId: 'host_test', model };
  const input = { interviewId, requestId: randomUUID() };
  for (const [revision, preferences] of [{ ...selected, projectId: 'proj_unknown' },
    { ...selected, hostId: 'host_unknown' }, selected].entries()) {
    await h.rpc('blueprintEdit', { interviewId, expectedRevision: revision, blueprint: { ...oneOff, preferences } });
    assert.equal((await h.call('blueprintApply', { ...input, expectedRevision: revision + 1 })).code, 'NOT_FOUND');
    assert.equal((await h.rpc('blueprintGet', { interviewId })).applied, false);
  }
  assert.deepEqual(options.mock.calls.map(call => call.arguments[0]), [{ projectId, hostId: 'host_test', providerId: 'codex' }]);
  options.mock.mockImplementation(async () => ({ models: [{ id: model.model, model: model.model }], modelLoadError: null }));
  assert.deepEqual((await h.rpc('blueprintApply', { ...input, expectedRevision: 3 })).preferences, selected);
  const next = await h.launch();
  const projectless = { projectId: null, hostId: null, model };
  await h.rpc('blueprintEdit', { interviewId: next.interviewId, expectedRevision: 0, blueprint: { ...oneOff, preferences: projectless } });
  await h.rpc('blueprintApply', { interviewId: next.interviewId, expectedRevision: 1, requestId: randomUUID() });
  assert.deepEqual(options.mock.calls.at(-1).arguments[0], { providerId: 'codex' });
});

test('add_routine uses the selected owner and one_off prepares work without sending', async t => {
  const h = fixture(t, { sdk: { projects: { list: async () => [{ id: projectId }] } } });
  await h.call('save', profileInput);
  const add = await h.launch();
  const work = await h.launch();
  const addDraft = { version: 1, outcome: 'add_routine', rationale: 'The owner already reviews releases.',
    assistantId, routine: architectRitual };
  const workDraft = { ...oneOff, destination: 'work', assistantId };
  await h.rpc('blueprintEdit', { interviewId: add.interviewId, expectedRevision: 0, blueprint: addDraft });
  await h.rpc('blueprintEdit', { interviewId: work.interviewId, expectedRevision: 0, blueprint: workDraft });
  const idempotency = { expectedRevision: 1, requestId: randomUUID() };
  const added = await h.rpc('blueprintApply', { ...idempotency, interviewId: add.interviewId });
  assert.equal(added.assistantId, assistantId);
  assert.deepEqual(added.routine, { routineId: added.routine.routineId, kind: 'ritual', name: architectRitual.name, status: 'waiting_root' });
  assert.equal((await h.call('blueprintApply', { ...idempotency, interviewId: work.interviewId })).code, 'CONFLICT');
  const { version, rationale, ...transition } = workDraft;
  assert.deepEqual(await h.rpc('blueprintApply', { ...idempotency, requestId: randomUUID(), interviewId: work.interviewId }), transition);
  assert.deepEqual(h.counts(), { profiles: 1, memory_blocks: 0, routines: 1, routine_ops: 1 });
  assert.equal(h.threads.spawn.mock.callCount(), 2);
});

test('a confirmed one-off BB chat stays out of assistant imports, including a fresh scan', async t => {
  const input = oneOffSpawnInput(composerRequest);
  const thread = makeThread('thr_once', { visibility: input.visibility });
  const h = fixture(t, { rows: [thread], importedId: thread.id, metadata: new Map([[thread.id, input.pluginMetadata]]) });
  assert.equal(input.visibility, 'visible');
  assert.deepEqual(await h.call('list'), []);
  assert.deepEqual(h.configureThread(thread), empty);
});

test('archive revokes tools before BB settles, reconciles a lost reply and blocks a cascade', async t => {
  const h = fixture(t);
  const { interviewId, thread } = await h.launch();
  const other = await h.launch();
  h.threads.experimental_listCascade = t.mock.fn(async () => ({ threads: [] }));
  h.threads.experimental_listDescendants = t.mock.fn(async ({ threadIds: [threadId], includeHidden }) => {
    assert.equal(includeHidden, true);
    return { threads: [{ threadId, descendantIds: [] }] };
  });
  h.threads.archive = t.mock.fn(async ({ threadId }) => {
    assert.equal(threadId, thread.id);
    assert.deepEqual(h.configureThread(thread), empty);
    assert.equal((await h.tool(setTool, { expectedRevision: 0, blueprint: oneOff }, thread)).code, 'FORBIDDEN');
    thread.archivedAt = 40;
    throw Error('archive response lost');
  });
  const archive = { interviewId, expectedRevision: 0 };
  const archived = await h.rpc('interviewArchive', archive);
  assert.deepEqual(archived, { interviewId, threadId: thread.id, state: 'archived', revision: 1, mode: 'create' });
  assert.deepEqual(await h.rpc('interviewArchive', archive), archived);
  assert.equal(h.threads.archive.mock.callCount(), 1);
  assert.equal((await h.rpc('interviewActive')).interviewId, other.interviewId);
  h.threads.experimental_listCascade.mock.mockImplementation(async () => ({
    threads: [{ threadId: other.thread.id, cascadeThreadIds: [other.thread.id, 'thr_dependent'] }],
  }));
  assert.equal((await h.call('interviewArchive', { ...archive, interviewId: other.interviewId })).code, 'CONFLICT');
  assert.equal(h.threads.archive.mock.callCount(), 1);
  assert.equal(other.thread.archivedAt, null);
  assert.deepEqual(h.configureThread(other.thread), empty);
  h.threads.experimental_listCascade.mock.mockImplementation(async () => ({
    threads: [{ threadId: other.thread.id, cascadeThreadIds: [other.thread.id] }],
  }));
  h.threads.experimental_listDescendants.mock.mockImplementation(async () => ({
    threads: [{ threadId: other.thread.id, descendantIds: ['thr_hidden'] }],
  }));
  assert.equal((await h.call('interviewArchive', { ...archive, interviewId: other.interviewId })).code, 'CONFLICT');
  assert.equal(h.threads.archive.mock.callCount(), 1);
});

test('live tool checks reject metadata changes, external archive and conflicting local bindings', async t => {
  const h = fixture(t);
  const { thread } = await h.launch();
  const meta = h.metadata.get(thread.id);
  for (const patch of [{ projectId: 'proj_other' }, { lifecycleOwnerThreadId: 'thr_parent' }, { sourceThreadId: 'thr_parent' },
    { deletedAt: 0 }, { archivedAt: 0 }, { originPluginId: null }, { originKind: 'fork' }]) {
    const restore = Object.fromEntries(Object.keys(patch).map(key => [key, thread[key]]));
    Object.assign(thread, patch);
    assert.equal((await h.tool(catalogTool, {}, thread, { projectId })).code, 'FORBIDDEN');
    Object.assign(thread, restore);
  }
  h.metadata.set(thread.id, { ...meta, nonce: 'forged' });
  assert.equal((await h.tool(setTool, { expectedRevision: 0, blueprint: oneOff }, thread)).code, 'FORBIDDEN');
  h.metadata.set(thread.id, meta);
  thread.archivedAt = 10;
  await h.emit('thread.archived', { thread });
  const configure = () => h.configure({ thread: { id: thread.id, title: null, parentThreadId: null, sourceThreadId: null },
    origin: { pluginId: h.bb.pluginId, kind: null }, project: { id: projectId }, pluginMetadata: meta });
  assert.deepEqual(configure(), empty);
  thread.archivedAt = null;
  await h.emit('thread.unarchived', { thread });
  assert.deepEqual(configure().tools, architectToolNames);
  await h.call('save', profileInput);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(thread.id, assistantId);
  assert.deepEqual(h.configureThread(thread), empty);
  assert.equal((await h.tool(catalogTool, {}, thread)).code, 'FORBIDDEN');
  await flush();
});

test('manifest declares the architect skill and its YAML frontmatter names the registered skill', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.bb.skills, ['skills']);
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.5.4');
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  const skill = readFileSync(new URL('../skills/assistant-architect/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /^---\r?\nname: assistant-architect\r?\ndescription: [^:\r\n]+\r?\n---\r?\n/);
});

const otherId = 'asst_22222222-2222-4222-8222-222222222222';
const hostId = composerRequest.environment.hostId;
const drySeed = { kind: 'watcher', name: 'Observe releases', trigger: null };
const confirmedModel = { providerId: 'codex', model: 'gpt-6-astra', reasoningLevel: 'medium' };
const updateDraft = {
  version: 1, outcome: 'update_assistant', rationale: 'Review the scope of release monitoring.',
  profile: { ...architectBlueprint.profile, name: 'Adapted watch', preferences: { projectId, hostId, model: confirmedModel } },
  push: architectBlueprint.push, modelRationale: 'Medium covers the recurring analysis.',
  memoryOps: [], seedOps: [],
};

function adaptationFixture(t, { beforeModels, ...options } = {}) {
  const host = { id: hostId, name: 'owner@example.com', status: 'connected', lifecycle: { phase: 'active' } };
  return fixture(t, { ...options, sdk: {
    hosts: { list: async () => [host], get: async () => host },
    projects: { list: async () => [{ id: projectId, kind: 'standard', name: '/secret/path',
      sources: [{ hostId, path: '/private/workspace' }] }], defaultExecutionOptions: async () => null },
    environments: { get: async ({ environmentId }) => ({ id: environmentId, hostId, projectId, lifecycle: { phase: 'active' } }) },
    system: { config: async () => ({ primaryHostId: hostId, generalSettings: {} }) },
    providers: {
      list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'workspace' } }],
      models: async input => {
        await beforeModels?.(input);
        return { modelLoadError: null, selectedOnlyModels: [], models: [
          ...Array.from({ length: 30 }, (_, n) => 'aaa-mini-' + n), confirmedModel.model,
        ].map(model => ({ id: model, model, reasoningDiscovery: 'known', isDefault: false,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], supportedServiceTiers: [] })) };
      },
    },
    ...options.sdk,
  } });
}

const targetLaunch = () => ({ ...launchInput(), targetAssistantId: assistantId });
const startOwner = async h => (await h.call('start', { id: assistantId, request: composerRequest })).threadId;
const saveBlock = (h, block) => h.rpc('memoryPut', { assistantId, ...block });
const memoryBlock = architectBlueprint.memory[0];
const getDraft = (h, interviewId) => h.rpc('blueprintGet', { interviewId });
const applyDraft = (snapshot, requestId = randomUUID()) =>
  builderInputs.blueprintApply(snapshot.interviewId, snapshot.revision, requestId, snapshot);

test('targeted tools isolate the bound profile, paginate context and models, and close on freeze', async t => {
  const h = adaptationFixture(t);
  await h.call('save', profileInput);
  await h.call('save', { ...profileInput, id: otherId, name: 'Other private assistant', instructions: 'Other private SOP' });
  for (let n = 0; n < 9; n++) await saveBlock(h, { ...memoryBlock, key: 'note-' + n });
  const ordinary = await h.launch();
  const input = targetLaunch();
  const [first, second] = await Promise.all([h.launch(input), h.launch(input)]);
  assert.deepEqual(first, second);
  const { thread, interviewId } = first;
  assert.equal(first.mode, 'target');
  assert.equal(first.targetAssistantId, assistantId);
  assert.equal((await h.call('interviewStart', { ...input, targetAssistantId: otherId })).code, 'CONFLICT');
  assert.equal((await h.rpc('interviewActive')).interviewId, ordinary.interviewId);
  assert.equal((await h.rpc('interviewActive', { scope: { targetAssistantId: assistantId } })).interviewId, interviewId);
  assert.equal(await h.rpc('interviewActive', { scope: { targetAssistantId: otherId } }), null);
  const page = await h.tool(catalogTool, {}, thread);
  assert.deepEqual(Object.keys(page).sort(), ['applied', 'mode', 'modelCatalog', 'revision', 'targetContext']);
  assert.equal(page.targetContext.profile.instructions, profileInput.instructions);
  assert.equal(page.targetContext.entries.length, 8);
  assert.equal(page.modelCatalog.models.length, 25);
  assert.deepEqual(page.modelCatalog.recommendation, confirmedModel);
  assert.ok(!page.modelCatalog.models.some(row => row.model === confirmedModel.model));
  assert.doesNotMatch(JSON.stringify(page), /Other private|owner@example|\/secret\/path|\/private\/workspace|automation_id|external_fingerprint|snapshot/);
  const next = await h.tool(catalogTool, { targetAfter: page.targetContext.nextAfter, modelAfter: page.modelCatalog.nextCursor }, thread);
  assert.equal(next.targetContext.entries.length, 1);
  assert.equal(next.targetContext.nextAfter, null);
  assert.ok(next.modelCatalog.models.some(row => row.model === confirmedModel.model));
  assert.equal((await h.tool(catalogTool, { modelAfter: page.modelCatalog.nextCursor }, ordinary.thread)).code, 'INVALID_CONFIG');
  assert.equal((await h.tool(catalogTool, { targetAfter: page.modelCatalog.nextCursor }, thread)).code, 'INVALID_CONFIG');
  for (const params of [{ after: otherId }, { target: { projectId, repo: 'get-bb/bb' } }])
    assert.equal((await h.tool(catalogTool, params, thread)).code, 'FORBIDDEN');
  const fork = makeThread('thr_target_fork', { sourceThreadId: thread.id });
  h.rows.push(fork);
  h.metadata.set(fork.id, h.metadata.get(thread.id));
  assert.equal((await h.tool(catalogTool, {}, fork)).code, 'FORBIDDEN');
  const invalid = { ...updateDraft, assistantId: otherId };
  await assert.rejects(h.tool(setTool, { blueprint: invalid, expectedRevision: 0 }, thread), /Unrecognized key/);
  assert.equal((await h.tool(setTool, { blueprint: updateDraft, expectedRevision: 0 }, ordinary.thread)).code, 'FORBIDDEN');
  assert.equal((await h.call('blueprintEdit', { interviewId: ordinary.interviewId, blueprint: updateDraft, expectedRevision: 0 })).code, 'FORBIDDEN');
  for (const blueprint of [architectBlueprint, oneOff, { version: 1, outcome: 'add_routine', rationale: 'Routine.',
    assistantId: otherId, routine: architectRitual }]) {
    assert.equal((await h.tool(setTool, { blueprint, expectedRevision: 0 }, thread)).code, 'FORBIDDEN');
    assert.equal((await h.call('blueprintEdit', { interviewId, blueprint, expectedRevision: 0 })).code, 'FORBIDDEN');
  }
  assert.deepEqual(await h.tool(setTool, { blueprint: updateDraft, expectedRevision: 0 }, thread), { interviewId, revision: 1 });
  assert.equal((await h.tool(catalogTool, { targetAfter: page.targetContext.nextAfter }, thread)).code, 'INVALID_CONFIG');
  const applied = await h.rpc('blueprintApply', applyDraft(await getDraft(h, interviewId)));
  assert.equal(applied.assistantId, assistantId);
  assert.equal((await h.tool(catalogTool, {}, thread)).code, 'FORBIDDEN');
  assert.equal((await h.tool(setTool, { blueprint: updateDraft, expectedRevision: 1 }, thread)).code, 'FORBIDDEN');
  assert.equal((await h.call('list')).find(profile => profile.id === otherId).instructions, 'Other private SOP');
});

test('a target interview loses access if BB changes its role during model discovery', async t => {
  let entered, resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const discovery = new Promise(resolve => { entered = resolve; });
  const h = adaptationFixture(t, { beforeModels: () => { entered(); return gate; } });
  await h.call('save', profileInput);
  const { thread } = await h.launch(targetLaunch());
  const read = h.threads.get.mock.calls.length;
  h.threads.get.mock.mockImplementation(async ({ threadId }) => ({ ...h.rows.find(row => row.id === threadId) }));
  const pending = h.tool(catalogTool, {}, thread);
  await discovery;
  thread.lifecycleOwnerThreadId = 'thr_new_owner';
  resume();
  assert.equal((await pending).code, 'FORBIDDEN');
  assert.ok(h.threads.get.mock.calls.length >= read + 2);
});

test('target rebase detects memory identity changes and apply is atomic, replayable and safe against an old profile editor', async t => {
  const h = adaptationFixture(t);
  await h.call('save', profileInput);
  const original = await saveBlock(h, memoryBlock);
  const kept = await saveBlock(h, { ...memoryBlock, key: 'keep' });
  const { interviewId } = await h.launch(targetLaunch());
  const { profileRevision: oldProfileRevision, instructionsRevision: oldSopRevision } = await getDraft(h, interviewId);
  const blueprint = { ...updateDraft, memoryOps: [{ block: { ...memoryBlock, body: 'Review every Friday' }, expectedRevision: original.revision }],
    seedOps: [{ seed: drySeed, seedId: null, expectedRevision: null }] };
  const draft = await h.rpc('blueprintEdit', { interviewId, blueprint, expectedRevision: 0 });
  await h.rpc('memoryDelete', { assistantId, blockId: original.id, expectedRevision: original.revision });
  const recreated = await saveBlock(h, memoryBlock);
  assert.notEqual(original.id, recreated.id);
  assert.equal(original.revision, recreated.revision);
  const stale = await getDraft(h, interviewId);
  assert.equal(stale.stale, true);
  assert.notEqual(stale.currentDigest, draft.baseDigest);
  assert.equal(stale.diff.memory[0].before.body, memoryBlock.body);
  assert.equal((await h.call('blueprintApply', applyDraft(draft))).code, 'CONFLICT');
  const rebased = await h.rpc('blueprintRebase', builderInputs.blueprintRebase(stale));
  assert.equal(rebased.revision, 2);
  assert.equal(rebased.stale, false);
  assert.equal(rebased.applied, false);
  assert.deepEqual(rebased.diff.preservedMemory, ['keep']);
  assert.deepEqual(rebased.memoryBudget.includedKeys.sort(), ['cadence', 'keep']);
  h.db.exec(`CREATE TRIGGER fail_target_freeze BEFORE UPDATE OF apply_request_id ON assistant_blueprints
    BEGIN SELECT RAISE(ABORT,'simulated freeze failure'); END`);
  const input = applyDraft(rebased);
  assert.equal((await h.call('blueprintApply', input)).code, 'INTERNAL');
  assert.equal((await getDraft(h, interviewId)).applied, false);
  assert.deepEqual(await h.rpc('routineSeedList', { assistantId }), []);
  assert.deepEqual((await h.rpc('memoryList', { assistantId })).blocks.find(row => row.id === recreated.id), recreated);
  assert.equal((await h.call('list'))[0].name, profileInput.name);
  h.db.exec('DROP TRIGGER fail_target_freeze');
  const [applied, replay] = await Promise.all([h.rpc('blueprintApply', input), h.rpc('blueprintApply', input)]);
  assert.deepEqual(applied, replay);
  assert.equal(applied.outcome, 'update_assistant');
  assert.deepEqual(applied.changedMemoryKeys, [memoryBlock.key]);
  assert.equal(applied.seedIds.length, 1);
  assert.equal((await h.rpc('routineSeedList', { assistantId }))[0].seedId, applied.seedIds[0]);
  assert.deepEqual((await h.rpc('memoryList', { assistantId })).blocks.find(row => row.id === kept.id), kept);
  await assert.rejects(h.call('save', { ...profileInput, expectedProfileRevision: oldProfileRevision,
    expectedInstructionsRevision: oldSopRevision }));
  h.reload();
  assert.deepEqual(await h.rpc('blueprintApply', input), applied);
  assert.equal((await h.call('blueprintApply', { ...input, expectedPushRevision: input.expectedPushRevision + 1 })).code, 'CONFLICT');
});

test('target apply requires the live root shown to the user and blocks archived, pending and deleted roots', async t => {
  const h = adaptationFixture(t);
  await h.call('save', profileInput);
  const { interviewId } = await h.launch(targetLaunch());
  const before = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint: updateDraft });
  assert.equal(before.currentRootId, null);
  const rootId = await startOwner(h);
  const root = h.rows.find(row => row.id === rootId);
  assert.equal((await h.call('blueprintApply', applyDraft(before))).code, 'TARGET_CHANGED');
  const fresh = await getDraft(h, interviewId);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.currentRootId, root.id);
  const input = applyDraft(fresh);
  root.archivedAt = 1;
  assert.equal((await h.call('interviewStart', targetLaunch())).code, 'FORBIDDEN');
  assert.equal((await h.call('blueprintApply', input)).code, 'FORBIDDEN');
  root.archivedAt = null;
  root.lifecycleOwnerThreadId = 'thr_other_root';
  assert.equal((await h.call('blueprintApply', input)).code, 'TARGET_CHANGED');
  root.lifecycleOwnerThreadId = null;
  root.originKind = 'fork';
  assert.equal((await h.call('blueprintApply', input)).code, 'TARGET_CHANGED');
  root.originKind = null;
  const rootMetadata = h.metadata.get(rootId);
  h.metadata.set(rootId, { ...rootMetadata, assistantId: otherId });
  assert.equal((await h.call('blueprintApply', input)).code, 'TARGET_CHANGED');
  h.metadata.set(rootId, rootMetadata);
  root.deletedAt = 1;
  assert.equal((await h.call('blueprintApply', input)).code, 'FORBIDDEN');
  root.deletedAt = null;
  root.projectId = 'proj_other';
  assert.equal((await h.call('interviewStart', targetLaunch())).code, 'INVALID_CONFIG');
  root.projectId = projectId;
  const setNonce = h.db.prepare('UPDATE assistant_profiles SET root_start_nonce=? WHERE id=?');
  setNonce.run(randomUUID(), assistantId);
  assert.equal((await h.call('blueprintApply', input)).code, 'CONFLICT');
  setNonce.run(null, assistantId);
  assert.equal((await h.rpc('blueprintApply', input)).outcome, 'update_assistant');
});

test('apply owns the profile operation during discovery and rechecks mutable records inside the transaction', async t => {
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const h = adaptationFixture(t, { beforeModels: () => { entered(); return gate; } });
  await h.call('save', profileInput);
  const rootId = await startOwner(h);
  const { interviewId } = await h.launch(targetLaunch());
  const before = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint: updateDraft });
  const input = applyDraft(before);
  const pending = h.call('blueprintApply', input);
  await started;
  assert.equal((await h.call('blueprintApply', { ...input, requestId: randomUUID() })).code, 'CONFLICT');
  assert.equal((await h.call('setArchived', { id: assistantId, expectedThreadId: rootId, archived: true, confirmCascade: true })).code, 'BUSY');
  await assert.rejects(h.call('start', { id: assistantId, request: composerRequest }), /уже открывает чат/);
  await h.rpc('pushSettingsSave', { assistantId, expectedRevision: before.pushRevision, ...updateDraft.push, dailyLimit: 12 });
  resume();
  assert.equal((await pending).code, 'CONFLICT');
  const stale = await getDraft(h, interviewId);
  assert.equal(stale.applied, false);
  assert.equal(stale.diff.push.before.dailyLimit, 12);
  assert.equal((await h.call('blueprintRebase', builderInputs.blueprintRebase(before))).code, 'CONFLICT');
  const rebased = await h.rpc('blueprintRebase', builderInputs.blueprintRebase(stale));
  assert.equal((await h.rpc('blueprintApply', applyDraft(rebased))).outcome, 'update_assistant');
  assert.equal((await h.rpc('pushSettingsGet', { assistantId })).dailyLimit, updateDraft.push.dailyLimit);
});

test('target seed updates use owner and revision CAS and preserve live routine records', async t => {
  const h = adaptationFixture(t);
  await h.call('save', profileInput);
  await h.call('save', { ...profileInput, id: otherId });
  const seedId = insertRoutineSeed(h.db, assistantId, drySeed, 100);
  const preservedId = insertRoutineSeed(h.db, assistantId, { ...drySeed, name: 'Preserved' }, 101);
  const foreignId = insertRoutineSeed(h.db, otherId, { ...drySeed, name: 'Foreign' }, 101);
  const routine = await h.rpc('routineCreate', { assistantId, requestId: randomUUID(), spec: architectRitual });
  const { interviewId, thread } = await h.launch(targetLaunch());
  const context = (await h.tool(catalogTool, {}, thread)).targetContext;
  const shownRoutine = context.entries.find(entry => entry.kind === 'routine').routine;
  assert.deepEqual(shownRoutine.spec, architectRitual);
  assert.doesNotMatch(JSON.stringify(shownRoutine), /automationId|automation_id|external_fingerprint|snapshot/);
  const seed = { ...drySeed, name: 'Revised watcher' };
  const wrong = { ...updateDraft, seedOps: [{ seed, seedId: foreignId, expectedRevision: 1 }] };
  const denied = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint: wrong });
  assert.equal(denied.diff.operationConflict, true);
  assert.equal((await h.call('blueprintApply', applyDraft(denied))).code, 'CONFLICT');
  const corrected = { ...wrong, seedOps: [{ seed, seedId, expectedRevision: 1 }] };
  const before = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 1, blueprint: corrected });
  assert.deepEqual(before.diff.preservedSeeds.map(row => row.seedId), [preservedId]);
  assert.deepEqual(before.diff.preservedRoutines.map(row => row.routineId), [routine.routineId]);
  const applied = await h.rpc('blueprintApply', applyDraft(before));
  assert.deepEqual(applied.seedIds, [seedId]);
  const localSeeds = await h.rpc('routineSeedList', { assistantId });
  assert.deepEqual(localSeeds.find(row => row.seedId === seedId), { assistantId, seedId, revision: 2, seed });
  assert.equal((await h.rpc('routineSeedList', { assistantId: otherId }))[0].seed.name, 'Foreign');
  assert.deepEqual(await h.rpc('routineGet', { assistantId, routineId: routine.routineId }), routine);
});

test('both profile apply paths store the validated canonical model for a provider alias', async t => {
  const h = adaptationFixture(t, { sdk: { providers: {
    list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'workspace' } }],
    models: async () => ({ modelLoadError: null, selectedOnlyModels: [], models: [
      { id: 'provider-alias', model: confirmedModel.model, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
    ] }),
  } } });
  await h.call('save', profileInput);
  const profile = { ...updateDraft.profile, preferences: { projectId, hostId, model: { ...confirmedModel, model: 'provider-alias' } } };
  for (const [launch, blueprint] of [[launchInput(), { ...architectBlueprint, routines: [], profile }],
    [targetLaunch(), { ...updateDraft, profile }]]) {
    const { interviewId } = await h.launch(launch);
    const hostOnly = { ...profile, preferences: { ...profile.preferences, projectId: null } };
    const invalid = await h.rpc('blueprintEdit', { interviewId, expectedRevision: 0, blueprint: { ...blueprint, profile: hostOnly } });
    assert.equal((await h.call('blueprintApply', applyDraft(invalid))).code, 'INVALID_CONFIG');
    const draft = await h.rpc('blueprintEdit', { interviewId, expectedRevision: invalid.revision, blueprint });
    const applied = await h.rpc('blueprintApply', applyDraft(draft));
    assert.deepEqual((await h.call('list')).find(row => row.id === applied.assistantId).preferences.model, confirmedModel);
  }
});

test('template interview applies the edited seed and retains provenance after source deletion', async t => {
  const h = adaptationFixture(t);
  const { id, source, revision, ...template } = builtinTemplates[0];
  const templateInfo = await h.rpc('templateCreate', { requestId: randomUUID(), template });
  const { templateId } = templateInfo;
  const initial = { ...architectBlueprint, profile: { ...architectBlueprint.profile, name: 'Edited template',
    preferences: { projectId, hostId, model: confirmedModel } }, modelRationale: 'Medium for summaries.',
    routines: [], routineSeeds: [drySeed] };
  const input = { ...launchInput(), templateId, expectedRevision: templateInfo.revision, draft: initial };
  assert.equal((await h.call('interviewStart', { ...input, expectedRevision: templateInfo.revision + 1 })).code, 'CONFLICT');
  const { interviewId, thread, ...interview } = await h.launch(input);
  assert.equal(interview.mode, 'template');
  assert.equal(interview.sourceTemplateId, templateId);
  assert.equal(interview.sourceTemplateRevision, templateInfo.revision);
  assert.equal(h.counts().profiles, 0);
  const draft = await getDraft(h, interviewId);
  assert.equal(draft.revision, 1);
  assert.deepEqual(draft.blueprint, initial);
  assert.deepEqual((await h.tool(catalogTool, {}, thread)).templateDraft, initial);
  const executable = { ...initial, routines: [architectWatcher] };
  assert.equal((await h.tool(setTool, { expectedRevision: 1, blueprint: executable }, thread)).code, 'FORBIDDEN');
  assert.equal((await h.call('blueprintEdit', { interviewId, expectedRevision: 1, blueprint: executable })).code, 'FORBIDDEN');
  assert.equal((await h.rpc('interviewActive', { scope: { templateId } })).interviewId, interviewId);
  assert.equal((await h.tool(setTool, { blueprint: oneOff, expectedRevision: 1 }, thread)).code, 'FORBIDDEN');
  await h.rpc('templateDelete', { templateId, expectedRevision: templateInfo.revision, requestId: randomUUID() });
  assert.equal((await h.rpc('interviewStart', input)).interviewId, interviewId);
  const result = await h.rpc('blueprintApply', applyDraft(draft));
  const profile = (await h.call('list')).find(row => row.id === result.assistantId);
  assert.equal(profile.templateId, templateId);
  assert.equal(profile.onboardingState, 'closed');
  assert.equal(profile.name, initial.profile.name);
  assert.deepEqual((await h.rpc('routineSeedList', { assistantId: profile.id })).map(row => row.seed), [drySeed]);
  assert.equal(h.counts().routines, 0);
  assert.equal(h.db.prepare('SELECT source_template_id FROM assistant_interviews WHERE interview_id=?').get(interviewId).source_template_id, templateId);
});
