import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeInboxItem } from '../inbox-service.ts';
import { builtinTemplates } from '../builtin-templates.ts';
import { maxCliFileBytes, readBody } from '../pals-cli.ts';
import { assistantId, profileInput } from './fixtures.mjs';
import { flush, harness, makeThread } from './server-fixture.mjs';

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
  const runRecords = new Map();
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
  const replies = {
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
    'automations/automations_run': async ({ input }) => {
      const value = read(input);
      const run = { id: 'run_' + value.id, automationId: value.id, runMode: 'script', threadId: null, status: 'succeeded',
        trigger: 'manual', skipReason: null, error: null, output: '', exitCode: 0, scheduledFor: 1, startedAt: 1, finishedAt: 2 };
      runRecords.set(value.id, [...(runRecords.get(value.id) ?? []), run]);
      return { run };
    },
    'automations/automations_runs': async ({ input }) => ({ runs: runRecords.get(input.automationId) ?? [], nextCursor: null }),
    'automations/automations_delete': async ({ input }) => { read(input); records.delete(input.automationId); return { ok: true }; },
  };
  replies.records = records;
  replies.runRecords = runRecords;
  return replies;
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
  for (const args of [['--help'], ['create', '--help'], ['routine', 'add-watcher', '--help'], ['watch', 'run', '--help']]) {
    const result = await h.runCli(args, {});
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /bb pals/);
  }
  const help = (await h.runCli(['--help'], {})).stdout;
  for (const command of ['list', 'show', 'create', 'start', 'routine', 'memory', 'watch run'])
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

test('bb pals update shares the operation lock, syncs the root title and scopes invalidation', async t => {
  const locked = fixture(t);
  locked.threads.spawn.mock.mockImplementationOnce(async () => new Promise(() => {}));
  void locked.runCli(['start', assistantId, '--json'], {});
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(locked.threads.spawn.mock.calls.length, 1);
  const blocked = await failed(locked, ['update', assistantId, '--name', 'Blocked', '--json']);
  const blockedError = JSON.parse(blocked.stdout).error;
  assert.equal(blockedError.code, 'BUSY');
  assert.equal(blockedError.message, 'Wait for the Pal’s chat to open.');

  const h = fixture(t);
  parse(await h.runCli(['start', assistantId, '--json'], {}));
  h.threads.update.mock.resetCalls();
  h.invalidate.mock.resetCalls();
  const renamed = parse(await h.runCli(['update', assistantId, '--name', 'Renamed CLI Pal', '--json'], {}));
  assert.equal(renamed.name, 'Renamed CLI Pal');
  assert.equal(h.threads.update.mock.calls.length, 1);
  assert.equal(h.threads.update.mock.calls[0].arguments[0].title, 'Renamed CLI Pal');
  assert.ok(h.invalidate.mock.calls.some(call => call.arguments[0].includes('memory') &&
    call.arguments[0].includes(assistantId)));

  h.threads.update.mock.resetCalls();
  h.invalidate.mock.resetCalls();
  const moved = parse(await h.runCli(['update', assistantId, '--project', project.id, '--json'], {}));
  assert.equal(moved.preferences.projectId, project.id);
  assert.equal(h.threads.update.mock.calls.length, 0);
  assert.ok(h.invalidate.mock.calls.some(call => {
    const tags = call.arguments[0];
    return tags.includes('assistants') && !tags.includes('memory');
  }), JSON.stringify(h.invalidate.mock.calls.map(call => call.arguments[0])));
});

test('bb pals archive and unarchive use the freshly scanned root binding and session clear reaches BB', async t => {
  const rows = [];
  const metadata = new Map();
  const root = makeThread('thr_cli_archive_root');
  rows.push(root);
  metadata.set(root.id, { assistantId });
  const h = fixture(t, { rows, metadata });
  h.threads.experimental_listCascade = async () => ({ threads: [{ threadId: root.id, cascadeThreadIds: [root.id] }] });
  h.threads.archive = async ({ threadId }) => {
    const row = rows.find(value => value.id === threadId);
    row.archivedAt = 100;
    return { archivedThreadIds: [threadId] };
  };
  h.threads.unarchive = async ({ threadId }) => {
    const row = rows.find(value => value.id === threadId);
    row.archivedAt = null;
    return row;
  };
  const archived = parse(await h.runCli(['archive', assistantId, '--json'], {}));
  assert.equal(archived.archived, true);
  assert.equal(rows[0].archivedAt, 100);
  const unarchived = parse(await h.runCli(['unarchive', assistantId, '--json'], {}));
  assert.equal(unarchived.archived, false);
  assert.equal(rows[0].archivedAt, null);

  rows[0].status = 'idle';
  h.threads.clearContext = async () => ({ ok: true });
  const status = parse(await h.runCli(['session', assistantId, '--json'], {}));
  assert.equal(status.status, 'unknown');
  const cleared = parse(await h.runCli(['session', assistantId, '--clear', '--json'], {}));
  assert.equal(cleared.mode, 'clear');
  assert.equal(cleared.status, 'applying');
});

test('bb pals file options resolve relative paths against the caller cwd or reject them', async t => {
  const h = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'pals-cli-cwd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'note.txt'), 'Remember from the caller cwd.');
  // A relative --body-file resolves against ctx.cwd, never the host process.cwd().
  const memory = parse(await h.runCli(['memory', 'set', assistantId, '--key', 'fact', '--title', 'Fact',
    '--body-file', 'note.txt', '--json'], { cwd: dir }));
  assert.equal(memory.body, 'Remember from the caller cwd.');
  parse(await h.runCli(['update', assistantId, '--instructions-file', 'note.txt', '--json'], { cwd: dir }));
  assert.equal(h.db.prepare('SELECT instructions FROM assistant_profiles WHERE id=?').get(assistantId).instructions,
    'Remember from the caller cwd.');
  // Without a usable ctx.cwd a relative path is rejected rather than resolved on the plugin host.
  for (const ctx of [{}, { cwd: 'relative-cwd' }, { cwd: join(dir, 'missing') }]) {
    const result = await h.runCli(['memory', 'set', assistantId, '--key', 'fact', '--title', 'Fact',
      '--body-file', 'note.txt'], ctx);
    assert.notEqual(result.exitCode, 0, JSON.stringify(ctx));
  }
});

test('readBody reads through one descriptor and enforces the exact 32 KiB cap', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pals-read-body-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'exact.txt');
  writeFileSync(file, 'x'.repeat(maxCliFileBytes));
  assert.equal(readBody(undefined, file, 'bad').length, maxCliFileBytes);
  writeFileSync(file, 'x'.repeat(maxCliFileBytes + 1));
  assert.throws(() => readBody(undefined, file, 'bad'), { code: 'INVALID_CONFIG' });
  writeFileSync(join(dir, 'rel.txt'), 'inside cwd');
  assert.equal(readBody(undefined, 'rel.txt', 'bad', dir), 'inside cwd');
  // A relative path requires a real absolute cwd directory; anything else is rejected.
  for (const cwd of [undefined, '', 'relative-cwd', join(dir, 'missing')])
    assert.throws(() => readBody(undefined, 'rel.txt', 'bad', cwd), { code: 'INVALID_CONFIG' });
  assert.throws(() => readBody(undefined, dir, 'bad', dir), { code: 'INVALID_CONFIG' });
  assert.throws(() => readBody('inline', 'rel.txt', 'bad', dir), { code: 'INVALID_CONFIG' });
});

test('bb pals routine dry-run polls a slow job and aborting frees the concurrency slot at once', async t => {
  const pull = { state: 'OPEN', url: 'https://github.com/owner/repo/pull/42', headRefOid: 'a'.repeat(40), reviewDecision: '',
    reviews: [], statusCheckRollup: [], mergedAt: null, closedAt: null, updatedAt: '2026-08-01T10:00:00Z' };
  const ghReply = args => args[0] === 'pr' ? JSON.stringify(pull)
    : JSON.stringify({ tag: 'v1', url: 'https://github.com/owner/repo/releases/tag/v1' });
  const gate = Promise.withResolvers();
  let calls = 0;
  const h = fixture(t, { rpcReplies: automationReplies(), observerOptions: { routineGithub: async args => {
    calls += 1;
    if (calls === 1) await gate.promise;
    return ghReply(args);
  } } });
  parse(await h.runCli(['start', assistantId, '--json'], {}));
  const view = parse(await h.runCli(['routine', 'add-watcher', assistantId, '--name', 'Slow watch',
    '--releases', 'owner/repo', '--prs', 'owner/repo#42', '--schedule', '0 9 * * *', '--timezone', 'UTC', '--json'], {}));
  const controller = new AbortController();
  const running = h.runCli(['routine', 'dry-run', assistantId, view.routineId, '--json'], { signal: controller.signal });
  for (let i = 0; calls === 0 && i < 100; i += 1) await flush();
  assert.ok(calls > 0);
  controller.abort();
  const aborted = await running;
  assert.notEqual(aborted.exitCode, 0, aborted.stdout);
  // The cancelled job frees its slot before the suspended collect ever finishes.
  const retry = parse(await h.runCli(['routine', 'dry-run', assistantId, view.routineId, '--json'], {}));
  assert.equal(retry.state, 'done');
  gate.resolve();
  await flush();
});

test('bb pals memory set and update reject oversized body and instruction files before reading them', async t => {
  const h = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'pals-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const big = join(dir, 'large.txt');
  writeFileSync(big, 'x'.repeat(32 * 1024 + 1));
  for (const args of [
    ['memory', 'set', assistantId, '--key', 'fact', '--title', 'Fact', '--body-file', big],
    ['update', assistantId, '--instructions-file', big],
  ]) {
    const result = await failed(h, args);
    assert.match(result.stderr + result.stdout, /Invalid (memory|Pal) parameters/);
  }
  const small = join(dir, 'small.txt');
  writeFileSync(small, 'Remember this.');
  const memory = parse(await h.runCli(['memory', 'set', assistantId, '--key', 'fact', '--title', 'Fact', '--body-file', small, '--json'], {}));
  assert.equal(memory.key, 'fact');
});

test('bb pals routine lifecycle covers runs, run, enable, disable, retry with the pending request id, sync-model and delete', async t => {
  const replies = automationReplies();
  const h = fixture(t, { rpcReplies: replies });
  const created = parse(await h.runCli(['routine', 'add-watcher', assistantId, '--name', 'Lifecycle watch',
    '--releases', 'owner/repo', '--project', project.id, '--disabled', '--json'], {}));
  assert.equal(created.kind, 'watcher');
  const key = [assistantId, created.routineId];
  const shown = parse(await h.runCli(['routine', 'show', ...key, '--json'], {}));
  assert.equal(shown.state, 'ready');
  assert.equal(shown.automation.enabled, false);

  const run = parse(await h.runCli(['routine', 'run', ...key, '--json'], {}));
  assert.equal(run.run.status, 'succeeded');
  const enabled = parse(await h.runCli(['routine', 'enable', ...key, '--json'], {}));
  assert.equal(enabled.automation.enabled, true);
  const disabled = parse(await h.runCli(['routine', 'disable', ...key, '--json'], {}));
  assert.equal(disabled.automation.enabled, false);

  const op = h.db.prepare("SELECT request_id FROM assistant_routine_ops WHERE routine_id=? AND action='create'").get(created.routineId);
  assert.ok(op);
  h.db.prepare("UPDATE assistant_routine_ops SET state='uncertain',result_json=NULL WHERE request_id=?").run(op.request_id);
  const pending = parse(await h.runCli(['routine', 'show', ...key, '--json'], {}));
  assert.equal(pending.pendingRequestId, op.request_id);
  const opCount = () => h.db.prepare('SELECT count(*) AS count FROM assistant_routine_ops WHERE routine_id=?').get(created.routineId).count;
  const beforeRetry = opCount();
  const retried = parse(await h.runCli(['routine', 'retry', ...key, '--json'], {}));
  assert.equal(retried.state, 'ready');
  assert.equal(opCount(), beforeRetry);
  assert.equal(h.db.prepare('SELECT state FROM assistant_routine_ops WHERE request_id=?').get(op.request_id).state, 'done');

  const sync = await failed(h, ['routine', 'sync-model', ...key, '--json']);
  assert.match(sync.stderr + sync.stdout, /ritual|unsupported|not supported/i);

  const automation = [...replies.records.values()][0];
  const raw = replies.runRecords.get(automation.id)[0];
  raw.status = 'failed';
  raw.exitCode = 1;
  raw.error = 'failure with Bearer abcdef1234567890';
  replies.runRecords.get(automation.id).push({ ...raw, id: 'run_second', error: 'second failure with github_pat_1234567890abcdef' });
  const page = parse(await h.runCli(['routine', 'runs', ...key, '--json'], {}));
  assert.equal(page.runs.length, 2);
  assert.equal(page.runs[0].errorDetail.includes('abcdef1234567890'), false);
  assert.match(page.runs[0].errorDetail, /\[redacted\]/);
  const limited = parse(await h.runCli(['routine', 'runs', ...key, '--limit', '1', '--json'], {}));
  assert.equal(limited.runs.length, 1);

  const deleted = parse(await h.runCli(['routine', 'delete', ...key, '--json'], {}));
  assert.equal(deleted.state, 'deleted');
});

test('bb pals inbox list filters kind in SQL with a valid cursor and show/resolve operate on the item', async t => {
  const h = fixture(t);
  const write = (input, now) => writeInboxItem(h.db, input, now).item;
  for (let index = 0; index < 3; index += 1) {
    write({ assistantId, source: 'work', kind: 'work_result', workThreadId: 'thr_work_' + index,
      workOutcome: 'done', key: 'work-' + index, title: 'Work ' + index, evidence: 'done' }, 300 + index);
  }
  const events = [];
  for (let index = 0; index < 3; index += 1) {
    events.push(write({ assistantId, source: 'watch', kind: 'event', key: 'event-' + index,
      title: 'Event ' + index, evidence: 'evidence' }, 100 + index));
  }
  const page = parse(await h.runCli(['inbox', 'list', assistantId, '--kind', 'event', '--limit', '2', '--json'], {}));
  assert.deepEqual(page.items.map(item => item.title), ['Event 2', 'Event 1']);
  assert.ok(page.nextCursor);
  const rest = await h.call('inboxList', { assistantId, status: 'open', kind: 'event', cursor: page.nextCursor, limit: 2 });
  assert.equal(rest.ok, true, JSON.stringify(rest));
  assert.deepEqual(rest.data.items.map(item => item.title), ['Event 0']);
  assert.equal(rest.data.nextCursor, null);

  const shown = parse(await h.runCli(['inbox', 'show', events[0].id, '--json'], {}));
  assert.equal(shown.id, events[0].id);
  assert.equal(shown.status, 'open');
  const resolved = parse(await h.runCli(['inbox', 'resolve', events[0].id, '--json'], {}));
  assert.equal(resolved.status, 'resolved');
});

test('bb pals inbox masks secrets in stored failed work diagnostics but leaves user text alone', async t => {
  const h = fixture(t);
  const token = 'ghp_abcdefghij0123456789abcd';
  // A legacy row may have stored raw failure diagnostics before write-time redaction.
  const leaked = writeInboxItem(h.db, { assistantId, source: 'work', kind: 'work_result',
    workThreadId: 'thr_leak', workOutcome: 'failed', key: 'work-leak', title: 'Failed work',
    evidence: `run failed with ${token} and sk-abcdef123456` }, 300).item;
  assert.ok(h.db.prepare('SELECT evidence FROM assistant_inbox_items WHERE id=?').get(leaked.id).evidence.includes(token));
  const shown = parse(await h.runCli(['inbox', 'show', leaked.id, '--json'], {}));
  assert.equal(shown.evidence.includes(token), false);
  assert.equal(shown.evidence.includes('sk-abcdef123456'), false);
  assert.match(shown.evidence, /\[redacted\].*\[redacted\]/);
  const listed = parse(await h.runCli(['inbox', 'list', assistantId, '--kind', 'work_result', '--json'], {}));
  assert.equal(listed.items.length, 1);
  assert.doesNotMatch(JSON.stringify(listed.items[0].evidence), /ghp_|sk-abcdef/);
  // Other outcomes and kinds are user-authored and stay untouched.
  const done = writeInboxItem(h.db, { assistantId, source: 'work', kind: 'work_result',
    workThreadId: 'thr_done', workOutcome: 'done', key: 'work-done', title: 'Done work',
    evidence: `user mentioned ${token}` }, 301).item;
  const shownDone = parse(await h.runCli(['inbox', 'show', done.id, '--json'], {}));
  assert.equal(shownDone.evidence, `user mentioned ${token}`);
});

test('bb pals memory set is idempotent and rejects assistant_state keys', async t => {
  const h = fixture(t);
  const args = ['memory', 'set', assistantId, '--key', 'fact', '--title', 'Fact', '--body', 'Remember', '--json'];
  const first = parse(await h.runCli(args, {}));
  const second = parse(await h.runCli(args, {}));
  assert.equal(second.id, first.id);
  assert.equal(second.revision, first.revision);
  h.db.prepare(`INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision)
    VALUES ('mem_state',?,'state','State','{}','assistant_state',0,1,0,0,0)`).run(assistantId);
  await failed(h, ['memory', 'set', assistantId, '--key', 'state', '--title', 'State', '--body', '{}', '--json']);
});

test('bb pals delete requires --yes, removes a draft and refuses a live pal', async t => {
  const h = fixture(t);
  const refused = await failed(h, ['delete', assistantId]);
  assert.match(refused.stderr, /Deletion is irreversible. Repeat with the --yes flag./);
  assert.equal((parse(await h.runCli(['delete', assistantId, '--yes', '--json'], {}))).deleted, true);
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM assistant_profiles WHERE id=?').get(assistantId).n, 0);
  await failed(h, ['delete', assistantId, '--yes']);
  const created = parse(await h.runCli(['create', '--name', 'CLI Pal', '--instructions', 'Review pull requests.', '--json'], {}));
  parse(await h.runCli(['start', created.id, '--json'], {}));
  const live = await failed(h, ['delete', created.id, '--yes']);
  assert.match(live.stderr, /Archive the Pal first/);
});

test('readBody rejects an unusable caller cwd with the stdin advisory instead of crashing', () => {
  const advisory = 'cwd advisory text';
  // A NUL byte makes statSync throw ERR_INVALID_ARG_VALUE even when throwIfNoEntry is false.
  const throwingCwd = process.platform === 'win32' ? 'C:\\bad\0path' : '/bad/\0path';
  assert.throws(() => readBody(undefined, 'rel.txt', 'bad input', throwingCwd, advisory),
    error => error.code === 'INVALID_CONFIG' && error.message === advisory);
  assert.throws(() => readBody(undefined, 'rel.txt', 'bad input', undefined, advisory),
    error => error.code === 'INVALID_CONFIG' && error.message === advisory);
  assert.throws(() => readBody(undefined, 'rel.txt', 'bad input', 'relative/cwd', advisory),
    error => error.code === 'INVALID_CONFIG' && error.message === advisory);
  const dir = mkdtempSync(join(tmpdir(), 'pals-cwd-'));
  try {
    writeFileSync(join(dir, 'ok.txt'), 'content');
    assert.equal(readBody(undefined, 'ok.txt', 'bad input', dir, advisory), 'content');
    // Files that cannot be opened keep the parameter error rather than the cwd advisory.
    assert.throws(() => readBody(undefined, 'missing.txt', 'bad input', dir, advisory),
      error => error.code === 'INVALID_CONFIG' && error.message === 'bad input');
  }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bb pals template export/import support files, stdin input, cwd rules, size cap and validation', async t => {
  const h = fixture(t);
  const { id, revision, source, ...content } = builtinTemplates.ru[0];
  const created = await h.call('templateCreate', { requestId: randomUUID(), template: content });
  assert.ok(created.ok, JSON.stringify(created));
  const exported = parse(await h.runCli(['template', 'export', created.data.templateId, '--json'], {}));
  assert.equal(exported.payload.format, 'bb-pals-template');
  const human = await h.runCli(['template', 'export', created.data.templateId], {});
  assert.equal(human.exitCode, 0);
  assert.equal(JSON.parse(human.stdout).format, 'bb-pals-template');

  const portableJson = JSON.stringify(exported.payload);
  const fromStdinRewrite = parse(await h.runCli(['template', 'import', '--input', portableJson, '--json'], {}));
  assert.equal(fromStdinRewrite.name, exported.payload.template.name);
  const help = await h.runCli(['template', 'import', '--help'], {});
  assert.match(help.stdout, /--input-stdin/);
  const directStdinMarker = await h.runCli(['template', 'import', '--input-stdin', portableJson, '--json'], {});
  assert.notEqual(directStdinMarker.exitCode, 0);
  assert.match(directStdinMarker.stderr, /--input-stdin is read by the bb CLI/);
  const dir = mkdtempSync(join(tmpdir(), 'pals-template-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'template.pals.json'), portableJson);
  const fromRelative = parse(await h.runCli(['template', 'import', '--file', 'template.pals.json', '--json'], { cwd: dir }));
  assert.equal(fromRelative.name, exported.payload.template.name);
  const cwdAdvice = /The caller working directory is unavailable on the plugin host\. Pass JSON through stdin or use a local absolute file path\./;
  for (const cwd of [undefined, process.platform === 'win32' ? 'C:\\bad\0path' : '/bad/\0path']) {
    const result = await h.runCli(['template', 'import', '--file', 'template.pals.json', '--json'], cwd === undefined ? {} : { cwd });
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.match(result.stderr, cwdAdvice);
  }
  const portableBytes = Buffer.byteLength(portableJson, 'utf8');
  const exactBoundary = portableJson + ' '.repeat(256 * 1024 - portableBytes);
  assert.equal(Buffer.byteLength(exactBoundary, 'utf8'), 256 * 1024);
  const acceptedBoundary = parse(await h.runCli(['template', 'import', '--input', exactBoundary, '--json'], {}));
  assert.equal(acceptedBoundary.name, exported.payload.template.name);
  const rejectedBoundary = await h.runCli(['template', 'import', '--input', exactBoundary + ' ', '--json'], {});
  assert.notEqual(rejectedBoundary.exitCode, 0, rejectedBoundary.stdout);
  assert.match(rejectedBoundary.stderr, /Invalid template file\./);
  await failed(h, ['template', 'import', '--input', '{bad json', '--json']);
  const secret = { ...exported.payload, template: { ...exported.payload.template, instructions: 'token sk-test123456' } };
  await failed(h, ['template', 'import', '--input', JSON.stringify(secret), '--json']);
});
