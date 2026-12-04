import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantId, profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

const host = { id: 'host_test', name: 'Test host', status: 'connected', lifecycle: { phase: 'active' } };
const project = { id: 'proj_test', name: 'Test project', kind: 'standard',
  sources: [{ hostId: host.id, isDefault: true, path: '/tmp/project' }] };
const model = { id: 'test-model', model: 'test-model', isDefault: true, reasoningDiscovery: 'known',
  supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] };
const cliSdk = {
  hosts: { list: async () => [host], get: async () => host },
  projects: { list: async () => [project], defaultExecutionOptions: async () => ({ providerId: 'codex' }) },
  providers: { list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'host' } }],
    models: async () => ({ models: [model], selectedOnlyModels: [], modelLoadError: null }) },
  system: { config: async () => ({ primaryHostId: host.id, generalSettings: {} }) },
};


function automationReplies() {
  const records = new Map();
  let sequence = 0;
  const external = input => {
    const { execution } = input;
    return { id: 'auto_' + ++sequence, projectId: input.projectId, name: input.name, enabled: input.enabled ?? true,
      trigger: input.trigger, createdByThreadId: null, origin: input.origin ?? 'human',
      execution: execution.mode === 'script'
        ? { ...execution, timeoutMs: execution.timeoutMs ?? 120000, workingDirectory: execution.workingDirectory ?? { type: 'automation-storage' },
            resolvedWorkingDirectory: '/storage', scriptFile: 'script.sh', storedScriptPath: '/storage/script.sh' }
        : { ...execution, reasoningLevel: execution.reasoningLevel ?? 'medium' },
      nextRunAt: 1000, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
      lastError: null, createdAt: 100, updatedAt: 100 };
  };
  const read = ({ automationId }) => {
    const value = records.get(automationId);
    if (!value) throw Object.assign(new Error('missing'), { status: 404 });
    return value;
  };
  const withoutResolved = value => {
    if (value.execution.mode !== 'script') return value;
    const { resolvedWorkingDirectory, ...execution } = value.execution;
    return { ...value, execution };
  };
  return {
    'automations/automations_create': async ({ input }) => {
      const value = external(input);
      records.set(value.id, value);
      return value;
    },
    'automations/automations_get': async ({ input }) => read(input),
    'automations/automations_list': async ({ input }) => [...records.values()].filter(value => value.projectId === input.projectId).map(withoutResolved),
    'automations/automations_update': async ({ input }) => {
      const value = read(input);
      if (input.name) value.name = input.name;
      if (input.trigger) value.trigger = input.trigger;
      return value;
    },
    'automations/automations_pause': async ({ input }) => { const value = read(input); value.enabled = false; return withoutResolved(value); },
    'automations/automations_resume': async ({ input }) => { const value = read(input); value.enabled = true; return withoutResolved(value); },
  };
}

function fixture(t, options = {}) {
  return harness(t, { legacy: true, sdk: cliSdk, locale: 'en', ...options });
}
function parse(result) {
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}
async function failed(h, args) {
  const result = await h.runCli(args, {});
  assert.notEqual(result.exitCode, 0, result.stdout);
  return result;
}

test('bb pals list and show expose only the safe Pal DTO and filter archived roots', async t => {
  const archivedRoot = makeThread('thr_archived', { archivedAt: 500 });
  const h = fixture(t, { rows: [archivedRoot], metadata: new Map([[archivedRoot.id, { assistantId }]]) });
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=?,autonomy_tripped_at=?,autonomy_tripped_reason=? WHERE id=?').run(archivedRoot.id, 123, 'test trip', assistantId);
  assert.deepEqual(parse(await h.runCli(['list', '--json'], {})), []);
  const rows = parse(await h.runCli(['list', '--include-archived', '--json'], {}));
  assert.deepEqual(rows, [{ id: assistantId, name: profileInput.name, autonomyLevel: 'L1', tripped: true,
    rootThreadId: archivedRoot.id, archived: true, routineCount: 0 }]);
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=NULL,allowed_tell_threads_json=? WHERE id=?').run(JSON.stringify(['thr_orchestrator']), assistantId);
  const shown = parse(await h.runCli(['show', assistantId, '--json'], {}));
  assert.deepEqual(Object.keys(shown).sort(), ['allowedTellThreads', 'archived', 'autonomyLevel', 'id', 'instructions', 'memory',
    'name', 'omittedActiveMemory', 'preferences', 'rootThreadId', 'routineSeedsCount', 'routines', 'suggestedMemoryCount', 'tripped'].sort());
  assert.deepEqual(shown.allowedTellThreads, ['thr_orchestrator']);
  assert.equal(shown.rootThreadId, null);
  assert.equal(shown.autonomyLevel, 'L1');
  assert.equal(shown.tripped, true);
  assert.doesNotMatch(JSON.stringify(shown), /nonce|ticket|avatar_json|root_start/);
  await failed(h, ['show', 'not-a-pal', '--json']);
  await failed(h, ['show', 'asst_00000000-0000-4000-8000-000000000000', '--json']);
});

test('bb pals create always stores L1, returns the escalation note, and start launches the hidden root', async t => {
  const h = fixture(t);
  const created = parse(await h.runCli(['create', '--name', 'CLI Pal', '--instructions', 'Review pull requests.', '--json'], {}));
  assert.match(created.id, /^asst_[0-9a-f-]{36}$/);
  assert.equal(created.name, 'CLI Pal');
  assert.equal(created.autonomyLevel, 'L1');
  assert.equal(created.rootThreadId, null);
  assert.equal(created.settingsPath, `pals/${created.id}/edit`);
  assert.match(created.autonomyNote, /L1/);
  assert.match(created.autonomyNote, /L2/);
  assert.match(created.autonomyNote, /L3/);
  assert.match(created.autonomyNote, /Pals UI/);
  const row = h.db.prepare('SELECT autonomy_level,root_thread_id,instructions FROM assistant_profiles WHERE id=?').get(created.id);
  assert.equal(row.autonomy_level, 'L1');
  assert.equal(row.root_thread_id, null);
  assert.equal(row.instructions, 'Review pull requests.');

  const started = parse(await h.runCli(['start', created.id, '--json'], {}));
  assert.equal(started.id, created.id);
  assert.equal(started.rootThreadId, 'thr_spawned');
  const spawn = h.threads.spawn.mock.calls[0].arguments[0];
  assert.equal(spawn.visibility, 'hidden');
  assert.equal(spawn.projectId, project.id);
  assert.equal(spawn.providerId, 'codex');
  assert.equal(spawn.model, 'test-model');
  assert.equal(spawn.reasoningLevel, 'medium');
  assert.equal(spawn.input[0].text, 'Hello. Please follow your SOP and memory.');
  assert.equal(h.db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?').get(created.id).root_thread_id, 'thr_spawned');
  await failed(h, ['start', created.id, '--json']);
});

test('bb pals create --start resolves explicit placement and rejects incomplete model preferences', async t => {
  const h = fixture(t);
  const created = parse(await h.runCli(['create', '--name', 'Placed', '--project', project.id, '--host', host.id,
    '--provider', 'codex', '--model', 'test-model', '--reasoning', 'medium', '--start', '--json'], {}));
  assert.equal(created.rootThreadId, 'thr_spawned');
  const request = h.threads.spawn.mock.calls[0].arguments[0];
  assert.equal(request.environment.hostId, host.id);
  assert.equal(request.executionInputSources.providerId, 'explicit');
  for (const args of [
    ['create', '--name', 'Bad', '--provider', 'codex'],
    ['create', '--name', ''],
    ['create', '--name', 'x'.repeat(81)],
    ['create', '--name', 'Bad', '--instructions', 'x'.repeat(3501)],
  ]) await failed(h, args);
});

test('bb pals memory add validates limits and show returns only active blocks', async t => {
  const h = fixture(t);
  const block = parse(await h.runCli(['memory', 'add', assistantId, '--key', 'release-rules', '--title', 'Release rules',
    '--content', 'Check labels before merge.', '--pinned', '--json'], {}));
  assert.equal(block.key, 'release-rules');
  assert.equal(block.active, true);
  assert.equal(block.pinned, true);
  assert.equal(Object.hasOwn(block, 'assistantId'), false);
  const shown = parse(await h.runCli(['show', assistantId, '--json'], {}));
  assert.equal(shown.memory.length, 1);
  assert.equal(shown.memory[0].body, 'Check labels before merge.');
  for (const args of [
    ['memory', 'add', assistantId, '--key', '', '--title', 'x', '--content', 'x'],
    ['memory', 'add', assistantId, '--key', 'x'.repeat(65), '--title', 'x', '--content', 'x'],
    ['memory', 'add', assistantId, '--key', 'x', '--title', 'x'.repeat(81), '--content', 'x'],
    ['memory', 'add', assistantId, '--key', 'x', '--title', 'x', '--content', 'x'.repeat(1001)],
  ]) await failed(h, args);
});

test('bb pals routine commands validate targets and cron, create watchers and rituals, dry-run safely, and obey the global pause', async t => {
  const pull = { state: 'OPEN', url: 'https://github.com/owner/repo/pull/42', headRefOid: 'a'.repeat(40), reviewDecision: '',
    reviews: [], statusCheckRollup: [], mergedAt: null, closedAt: null, updatedAt: '2026-08-01T10:00:00Z' };
  const h = fixture(t, { rpcReplies: automationReplies(), observerOptions: { routineGithub: args => args[0] === 'pr'
    ? JSON.stringify(pull) : JSON.stringify({ tag: 'v1', url: 'https://github.com/owner/repo/releases/tag/v1' }) } });
  parse(await h.runCli(['start', assistantId, '--json'], {}));
  for (const args of [
    ['routine', 'add-watcher', assistantId, '--name', 'Bad', '--releases', 'bad repo'],
    ['routine', 'add-watcher', assistantId, '--name', 'Bad', '--prs', 'owner/repo#0'],
    ['routine', 'add-watcher', assistantId, '--name', 'Bad', '--releases', 'owner/repo', '--schedule', 'not cron'],
    ['routine', 'add-ritual', assistantId, '--name', 'Bad', '--prompt', 'x', '--schedule', '61 * * * *'],
  ]) await failed(h, args);

  const view = parse(await h.runCli(['routine', 'add-watcher', assistantId, '--name', 'Repo watch',
    '--releases', 'owner/repo', '--prs', 'owner/repo#42', '--schedule', '0 9 * * *', '--timezone', 'UTC', '--json'], {}));
  assert.equal(view.kind, 'watcher');
  assert.equal(view.state, 'ready');
  assert.equal(view.spec.enabled, true);
  assert.deepEqual(view.spec.watchConfig, { version: 1, releases: ['owner/repo'], pulls: [{ repo: 'owner/repo', number: 42 }] });
  const rows = parse(await h.runCli(['routine', 'list', assistantId, '--json'], {}));
  assert.deepEqual(rows.map(row => [row.routineId, row.kind, row.state]), [[view.routineId, 'watcher', 'ready']]);
  assert.deepEqual(rows[0].trigger, { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' });
  assert.deepEqual(rows[0].watchConfig, view.spec.watchConfig);
  const shown = parse(await h.runCli(['show', assistantId, '--json'], {}));
  assert.equal(shown.routines.length, 1);

  const ritual = parse(await h.runCli(['routine', 'add-ritual', assistantId, '--name', 'Morning review',
    '--prompt', 'Review open pull requests.', '--schedule', '30 8 * * *', '--timezone', 'UTC', '--json'], {}));
  assert.equal(ritual.kind, 'ritual');
  assert.equal(ritual.state, 'waiting_root');
  assert.equal(ritual.spec.prompt, 'Review open pull requests.');

  const before = h.db.prepare('SELECT snapshot_json,snapshot_revision FROM assistant_watcher_state WHERE routine_id=?').get(view.routineId);
  const dry = parse(await h.runCli(['routine', 'dry-run', assistantId, view.routineId, '--json'], {}));
  assert.equal(dry.state, 'done');
  assert.equal(dry.report.mode, 'dry-run');
  assert.deepEqual(dry.report.targets, { releases: 1, pulls: 1 });
  const after = h.db.prepare('SELECT snapshot_json,snapshot_revision FROM assistant_watcher_state WHERE routine_id=?').get(view.routineId);
  assert.deepEqual(after, before);
  await failed(h, ['routine', 'dry-run', assistantId, ritual.routineId, '--json']);

  h.db.prepare('UPDATE assistant_global_state SET paused=1,paused_at=1 WHERE id=1').run();
  const paused = await failed(h, ['routine', 'add-ritual', assistantId, '--name', 'Paused', '--prompt', 'Work',
    '--schedule', '0 9 * * *', '--json']);
  assert.match(paused.stdout + paused.stderr, /pause|paused|пауз/i);
});


test('bb pals create --start failure names the saved draft id and never accepts an allowlist option', async t => {
  const h = fixture(t);
  h.threads.spawn.mock.mockImplementationOnce(async () => { throw Object.assign(Error('spawn rejected'), { status: 422, code: 'invalid_input' }); });
  const result = await failed(h, ['create', '--name', 'Retryable', '--project', project.id, '--host', host.id,
    '--provider', 'codex', '--model', 'test-model', '--reasoning', 'medium', '--start', '--json']);
  const output = result.stdout + result.stderr;
  const id = /asst_[0-9a-f-]{36}/.exec(output)?.[0];
  assert.ok(id, output);
  assert.ok(output.includes(`bb pals start ${id}`), output);
  assert.equal(h.db.prepare('SELECT root_thread_id FROM assistant_profiles WHERE id=?').get(id).root_thread_id, null);
  const started = parse(await h.runCli(['start', id, '--json'], {}));
  assert.equal(started.rootThreadId, 'thr_spawned');
  await failed(h, ['create', '--name', 'Bad', '--allowedTellThreads', 'thr_orchestrator', '--json']);
});

test('bb pals create --start defaults an empty reasoning level list to default', async t => {
  const emptyModel = { ...model, supportedReasoningEfforts: [] };
  const sdk = { ...cliSdk, providers: { ...cliSdk.providers,
    models: async () => ({ models: [emptyModel], selectedOnlyModels: [], modelLoadError: null }) } };
  const h = fixture(t, { sdk });
  const created = parse(await h.runCli(['create', '--name', 'No reasoning levels', '--project', project.id, '--host', host.id,
    '--provider', 'codex', '--model', 'test-model', '--start', '--json'], {}));
  assert.equal(created.rootThreadId, 'thr_spawned');
  assert.equal(h.threads.spawn.mock.calls[0].arguments[0].reasoningLevel, 'default');
});

test('routine project auto-selection is unambiguous or requires --project', async t => {
  const secondHost = { ...host, id: 'host_second' };
  const secondProject = { ...project, id: 'proj_second', sources: [{ hostId: secondHost.id, isDefault: false, path: '/tmp/second' }] };
  const multiSdk = { ...cliSdk,
    hosts: { ...cliSdk.hosts, list: async () => [host, secondHost] },
    projects: { ...cliSdk.projects, list: async () => [project, secondProject] } };
  const ambiguous = fixture(t, { sdk: multiSdk, rpcReplies: automationReplies() });
  const failure = await failed(ambiguous, ['routine', 'add-ritual', assistantId, '--name', 'Ambiguous',
    '--prompt', 'Work', '--schedule', '0 9 * * *', '--json']);
  assert.match(failure.stdout + failure.stderr, /--project/);

  const inactiveHost = { ...secondHost, status: 'disconnected' };
  const inactiveProject = { ...secondProject, sources: [{ hostId: inactiveHost.id, isDefault: false, path: '/tmp/inactive' }] };
  const singleHostedSdk = { ...multiSdk,
    hosts: { ...cliSdk.hosts, list: async () => [host, inactiveHost] },
    projects: { ...cliSdk.projects, list: async () => [project, inactiveProject] } };
  const h = fixture(t, { sdk: singleHostedSdk, rpcReplies: automationReplies() });
  const ritual = parse(await h.runCli(['routine', 'add-ritual', assistantId, '--name', 'Automatic project',
    '--prompt', 'Work', '--schedule', '0 9 * * *', '--json'], {}));
  assert.equal(ritual.spec.projectId, project.id);
});

test('bb pals help exposes the full command tree and keeps the existing watcher commands', async t => {
  const h = fixture(t);
  for (const args of [['--help'], ['create', '--help'], ['routine', 'add-watcher', '--help'], ['watch', 'run', '--help'], ['watch-ingest', '--help']]) {
    const result = await h.runCli(args, {});
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /bb pals/);
  }
  const help = (await h.runCli(['--help'], {})).stdout;
  for (const command of ['list', 'show', 'create', 'start', 'routine', 'memory', 'watch run', 'watch-ingest'])
    assert.ok(help.includes(command), command);
});

test('bb pals v2 manages memory, watcher v2 targets, routines and inbox surface', async t => {
  const h = fixture(t, { rpcReplies: automationReplies() });
  let out = parse(await h.runCli(['memory', 'set', assistantId, '--key', 'note', '--title', 'Note', '--body', 'Body', '--json'], {}));
  assert.equal(out.key, 'note');
  out = parse(await h.runCli(['memory', 'list', assistantId, '--json'], {}));
  assert.equal(out.blocks.length, 1);
  assert.equal(out.blocks[0].includedInContext, true);
  assert.equal(typeof out.usedPromptChars, 'number');
  assert.equal(typeof out.omittedActiveCount, 'number');
  out = parse(await h.runCli(['routine', 'add-watcher', assistantId, '--name', 'Watch', '--tags', 'o/r', '--repo-prs', 'o/r', '--branches', 'o/r@main', '--json'], {}));
  assert.equal(out.kind, 'watcher');
  assert.equal(out.spec.watchConfig.version, 2);
  assert.deepEqual(out.spec.watchConfig.tags, ['o/r']);
  assert.deepEqual(out.spec.watchConfig.repoPulls, ['o/r']);
  assert.deepEqual(out.spec.watchConfig.branches, [{ repo: 'o/r', branch: 'main' }]);
  const routine = parse(await h.runCli(['routine', 'show', assistantId, out.routineId ?? out.id, '--json'], {}));
  assert.equal(routine.kind, 'watcher');
  assert.ok(Array.isArray(parse(await h.runCli(['inbox', 'list', assistantId, '--json'], {})).items));
  const removed = parse(await h.runCli(['memory', 'remove', assistantId, 'note', '--json'], {}));
  assert.equal(removed.deleted, true);
});
