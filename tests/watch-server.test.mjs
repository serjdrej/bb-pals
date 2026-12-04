import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { assistantsRpc } from '../rpc.ts';
import { runView } from '../automations-adapter.ts';
import { watchStagingSuffix } from '../watch-evaluator.ts';
import { configSha, currentSha, ghChildEnvironment, installedGh, legacySha, runWatchGh, watchService } from '../watch-service.ts';
import { harness, makeThread } from './server-fixture.mjs';
import { assistantId, profileInput } from './fixtures.mjs';

const script = '// Fixture for the pilot with Inbox delivery';
const legacy = '// Fixture for the pilot with embedded targets';
const configScript = '// Fixture for the pilot with editable targets';
const fingerprints = new Map([[legacy, legacySha], [configScript, configSha], [script, currentSha]]);
const target = { projectId: 'proj_example', automationId: 'auto_example' };
const hostId = 'host_example';
const id = 'thr_example';
const pilotConfig = { ...target, host: hostId, thread: id, directory: '/tmp/example-watch' };
const memoryPath = join(pilotConfig.directory, 'bb-watch-memory.json');
const pilotService = (directory = pilotConfig.directory, github) => watchService(
  { ...pilotConfig, directory }, github, undefined, source => fingerprints.get(source) ?? hash('sha256', source),
);
const bound = { id, expectedRevision: 1 };
const key = randomUUID();
const run = {
  id: 'arun_example_1',
  automationId: target.automationId,
  runMode: 'script',
  threadId: null,
  status: 'skipped',
  trigger: 'manual',
  skipReason: 'empty output',
  error: null,
  output: null,
  exitCode: 0,
  scheduledFor: 100,
  startedAt: 100,
  finishedAt: 101,
};
const history = [run, { ...run, id: 'arun_example_2' }, { ...run, id: 'arun_example_3' }];
const http = (status, code) => Object.assign(new Error('private token in external error'), { status, code });
function pilot() {
  return {
    id: target.automationId,
    projectId: target.projectId,
    name: 'bb Watch',
    enabled: true,
    trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Moscow' },
    origin: 'agent',
    createdByThreadId: 'thr_other',
    execution: {
      mode: 'script',
      interpreter: 'node',
      timeoutMs: 120000,
      workingDirectory: { type: 'project' },
      script: legacy,
      env: { BB_WATCH_THREAD_ID: id, BB_WATCH_MEMORY_PATH: memoryPath },
    },
    nextRunAt: 12345,
    lastRunAt: null,
    runCount: 0,
    lastRunStatus: 'skipped',
    lastRunThreadId: null,
    lastError: null,
    createdAt: 100,
    updatedAt: 100,
  };
}

function installation(source) {
  const a = pilot();
  a.execution.script = source;
  const version = pilotService().pilotVersion(a);
  assert.ok(version);
  return version;
}
const legacyInstallation = installation(legacy);
const configInstallation = installation(configScript);
const currentInstallation = installation(script);

async function setup(t, options = {}) {
  const a = pilot();
  if (options.directory) a.execution.env.BB_WATCH_MEMORY_PATH = join(options.directory, 'bb-watch-memory.json');
  const thread = makeThread(id, { projectId: target.projectId, originPluginId: null });
  const calls = [];
  const handlers = {
    automations_list: input => (input.targetThreadId ? [] : [a]),
    automations_get: () => ({
      ...a,
      execution: { ...a.execution, resolvedWorkingDirectory: pilotConfig.directory },
    }),
    automations_runs: () => ({ runs: history, nextCursor: null }),
    automations_pause: () => {
      a.enabled = false;
      a.nextRunAt = null;
      return a;
    },
    automations_resume: () => {
      a.enabled = true;
      a.nextRunAt = 456;
      return a;
    },
    automations_run: () => ({ run: { ...run, status: 'running', finishedAt: null } }),
  };
  const sdk = {
    system: { config: async () => ({ primaryHostId: hostId }) },
    hosts: { list: async () => [{ id: hostId, name: 'MacBook' }] },
    projects: { list: async () => [{ id: target.projectId }, { id: 'proj_manual' }] },
    plugins: {
      async callRpc({ pluginId, method, input, outputSchema, signal }) {
        calls.push({ method, input });
        assert.equal(pluginId, 'automations');
        assert.ok(Object.hasOwn(handlers, method));
        assert.ok(outputSchema instanceof z.ZodType);
        assert.ok(signal instanceof AbortSignal);
        return outputSchema.parse(await handlers[method](input));
      },
    },
  };
  const service = options.service ?? pilotService(options.directory);
  const h = harness(t, {
    rows: [thread, ...(options.rows ?? [])],
    legacy: options.legacy,
    metadata: options.metadata,
    importedId: id,
    sdk,
    service, locale: options.locale,
  });
  await h.call('list');
  const bind = () => h.call('watchSetBinding', { id, expectedRevision: 0, target });
  if (options.bind !== false) assert.deepEqual(await bind(), { ok: true, data: { revision: 1, target } });
  return { ...h, bind, a, sdk, calls, handlers, thread };
}

test('the production pilot classifier rejects unknown scripts at the expected target', () => {
  const service = watchService(pilotConfig);
  for (const source of fingerprints.keys()) {
    const a = pilot();
    a.execution.script = source;
    assert.equal(service.pilotVersion(a), null);
  }
});

test('the default installation allows automation control and disables pilot-only features', async t => {
  const h = await setup(t, { service: watchService() });
  h.a.execution.script = script;
  const view = (await h.call('watchGet', { id })).data;
  assert.deepEqual(view.capabilities, { control: true, dryRun: false, configRead: false, configWrite: false, inboxDelivery: false });
  assert.equal((await h.call('watchConfigGet', bound)).code, 'UNSUPPORTED');
  assert.equal(JSON.parse((await h.runCli(['watch-ingest', '--json'])).stdout).error.code, 'UNSUPPORTED');
});

test('pilot discovery, binding CAS, three quiet runs at zero count and legacy targets', async t => {
  const h = await setup(t, { bind: false, locale: 'ru' });
  assert.deepEqual((await h.call('watchGet', { id })).data, {
    id,
    target: null,
    revision: 0,
    state: 'unbound',
    hasThread: true,
  });
  const { items, partial } = (await h.call('watchCandidates', { id })).data;
  assert.deepEqual(items, [{
    target, name: 'bb Watch', mode: 'script', enabled: true, match: 'watch-env', updatedAt: h.a.updatedAt,
  }]);
  assert.equal(partial, false);
  assert.deepEqual(h.calls, [
    { method: 'automations_list', input: { targetThreadId: id } },
    { method: 'automations_list', input: { projectId: target.projectId } },
  ]);
  assert.deepEqual(await h.bind(), await h.bind());
  const view = (await h.call('watchGet', { id })).data;
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.host, { id: hostId, label: 'MacBook · сервер BB' });
  assert.deepEqual(
    view.runs.map(r => r.outcome),
    ['quiet', 'quiet', 'quiet'],
  );
  assert.deepEqual(view.lastCompleted, view.runs[0]);
  assert.deepEqual(view.capabilities, { control: true, configRead: true, configWrite: false, dryRun: true, inboxDelivery: false });
  assert.match(view.capabilityReason, /встроенные/);
  assert.deepEqual(h.calls.at(-1), { method: 'automations_runs', input: { ...target, limit: 10 } });
  const config = (await h.call('watchConfigGet', bound)).data;
  assert.equal(config.etag, 'default');
  assert.equal(config.config.pulls.length, 3);
  assert.equal(config.editable, false);
  assert.equal(
    (await h.call('watchConfigSave', { ...bound, config: config.config, expectedEtag: 'default' })).code,
    'UNSUPPORTED',
  );
  h.a.execution.script = script;
  assert.equal((await h.call('watchGet', { id })).data.capabilities.configWrite, true);
  assert.equal((await h.call('watchDryRunResult', { ...bound, jobId: key })).code, 'EXPIRED');
  h.sdk.hosts.list = async () => {
    throw http(503);
  };
  assert.equal((await h.call('watchGet', { id })).data.host.label, 'Сервер BB');
});

test('partial, deduplicated and manual candidates require compatible explicit recipients', async t => {
  const h = await setup(t, { bind: false });
  h.handlers.automations_list = () => [h.a];
  assert.equal((await h.call('watchCandidates', { id })).data.items.length, 1);
  h.handlers.automations_list = input => {
    if (input.targetThreadId) throw http(503);
    return [h.a];
  };
  assert.equal((await h.call('watchCandidates', { id })).data.partial, true);
  h.handlers.automations_list = () => {
    throw http(503);
  };
  assert.equal((await h.call('watchCandidates', { id })).code, 'UNAVAILABLE');
  h.a.projectId = 'proj_manual';
  delete h.a.execution.env.BB_WATCH_THREAD_ID;
  h.handlers.automations_list = () => [h.a];
  assert.equal((await h.call('watchCandidates', { id, projectId: 'proj_manual' })).data.items[0].match, 'manual');
  assert.equal((await h.call('watchCandidates', { id, projectId: 'proj_unknown' })).code, 'NOT_FOUND');
  h.a.execution.env.BB_WATCH_THREAD_ID = 'thr_else';
  assert.deepEqual((await h.call('watchCandidates', { id, projectId: 'proj_manual' })).data.items, []);
  assert.equal(
    (await h.call('watchSetBinding', { id, expectedRevision: 0, target: { ...target, projectId: 'proj_manual' } }))
      .code,
    'TARGET_CHANGED',
  );
  assert.equal((await h.bind()).code, 'TARGET_CHANGED');
  await h.call('save', profileInput);
  assert.equal((await h.call('watchCandidates', { id: assistantId })).code, 'NO_THREAD');
});

for (const [label, error, code] of [
  ['unknown plugin', http(404), 'UNAVAILABLE'],
  ['unknown method', http(404, 'unknown_method'), 'INCOMPATIBLE'],
  ['offline', http(503), 'UNAVAILABLE'],
  ['access', http(403), 'FORBIDDEN'],
  ['input', http(400, 'invalid_input'), 'INCOMPATIBLE'],
  ['handler', http(500, 'handler_error'), 'INTERNAL'],
  ['output', http(500, 'invalid_output'), 'INCOMPATIBLE'],
  ['timeout', Object.assign(Error('private'), { name: 'BbRequestTimeoutError' }), 'TIMEOUT'],
  ['cancel', Object.assign(Error('private'), { name: 'AbortError' }), 'TIMEOUT'],
  ['connection', TypeError('private'), 'UNAVAILABLE'],
])
  test('external failure is sanitized and keeps binding: ' + label, async t => {
    const h = await setup(t, { locale: 'ru' });
    h.handlers.automations_get = () => {
      throw error;
    };
    const r = await h.call('watchRunNow', { ...bound, requestId: key });
    assert.equal(r.code, code);
    assert.doesNotMatch(JSON.stringify(r), /private/);
    assert.deepEqual(
      h.calls.filter(c => c.method === 'automations_run'),
      [],
    );
    assert.equal(
      h.db.prepare('SELECT watch_revision FROM assistant_profiles WHERE id=?').get(id).watch_revision,
      1,
    );
    assert.equal((await h.call('watchSetBinding', { ...bound, target: null })).data.revision, 2);
  });

test('Problem variants, schema drift and confirmed absence preserve explicit reset', async t => {
  const h = await setup(t);
  for (const problem of [
    { id: target.automationId, projectId: target.projectId, name: 'x', problem: 'invalid-stored-data' },
    {
      ...h.a,
      problem: 'missing-agent-prompt',
      execution: {
        mode: 'agent',
        prompt: '',
        providerId: 'a',
        model: 'b',
        reasoningLevel: 'medium',
        permissionMode: 'auto',
        environment: { type: 'project-default' },
      },
    },
  ]) {
    h.handlers.automations_get = () => problem;
    assert.equal((await h.call('watchGet', { id })).data.state, 'invalid');
    assert.equal((await h.call('watchRunNow', { ...bound, requestId: key })).code, 'INCOMPATIBLE');
  }
  h.handlers.automations_get = () => ({ ...h.a, enabled: 'true' });
  assert.equal((await h.call('watchGet', { id })).data.state, 'incompatible');
  h.handlers.automations_get = () => {
    throw http(500, 'handler_error');
  };
  h.handlers.automations_list = () => [];
  assert.equal((await h.call('watchGet', { id })).data.state, 'missing');
  assert.deepEqual(h.calls.at(-1).input, { projectId: target.projectId });
  h.db.prepare('UPDATE assistant_profiles SET watch_automation_id=NULL WHERE id=?').run(id);
  const broken = (await h.call('watchGet', { id })).data;
  assert.equal(broken.state, 'invalid');
  assert.equal(broken.target, null);
  assert.equal((await h.call('watchSetBinding', { ...bound, target: null })).data.revision, 2);
});

test('partial history preserves first page and separates running from last completed', async t => {
  const h = await setup(t);
  const first = { runs: [{ ...run, status: 'running', finishedAt: null }], nextCursor: 'next' };
  h.handlers.automations_runs = input => (input.cursor ? { runs: [run], nextCursor: null } : first);
  const get = async () => (await h.call('watchGet', { id })).data;
  const ready = await get();
  assert.deepEqual(
    ready.runs.map(r => r.outcome),
    ['running'],
  );
  assert.equal(ready.lastCompleted.outcome, 'quiet');
  assert.deepEqual(h.calls.at(-1).input, { ...target, limit: 10, cursor: 'next' });
  h.handlers.automations_runs = input => {
    if (input.cursor) throw http(503);
    return first;
  };
  const partial = await get();
  assert.equal(partial.historyState, 'unavailable');
  assert.equal(partial.runs.length, 1);
  assert.equal(partial.lastCompleted, null);
  h.handlers.automations_runs = () => {
    throw http(503);
  };
  const unavailable = await get();
  assert.equal(unavailable.enabled, true);
  assert.equal(unavailable.historyState, 'unavailable');
  assert.deepEqual(unavailable.runs, []);
});

test('outcome rules require the exact watch protocol and hide raw output', () => {
  for (const [patch, recognized, outcome, count] of [
    [{ status: 'running' }, true, 'running'],
    [{ status: 'failed', error: 'private' }, true, 'error'],
    [{}, true, 'quiet'],
    [{}, false, 'skipped'],
    [{ skipReason: 'interrupted' }, true, 'skipped'],
    [{ skipReason: 'wakeAgent false' }, false, 'quiet'],
    [{ exitCode: 1 }, true, 'skipped'],
    [{ status: 'succeeded', output: 'bb watch: 2 actionable changes sent\n' }, true, 'events', 2],
    [{ status: 'succeeded', output: 'bb watch: 2 actionable changes sent\nwarning' }, true, 'success'],
    [{ status: 'succeeded', output: 'bb watch: 0 actionable changes sent' }, true, 'success'],
    [{ status: 'succeeded', output: 'bb watch: 2 actionable changes sent' }, false, 'success'],
    [{ status: 'succeeded', runMode: 'agent', output: 'bb watch: 2 actionable changes sent' }, true, 'success'],
  ]) {
    const view = runView({ ...run, ...patch }, recognized);
    assert.deepEqual([view.outcome, view.count], [outcome, count ?? null]);
    assert.doesNotMatch(JSON.stringify(view), /actionable changes/);
    if (patch.error) assert.equal(view.errorDetail, patch.error);
  }
});

test('badge summaries group by project, expire, invalidate and degrade independently of history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = await setup(t);
  await h.call('save', profileInput);
  h.db
    .prepare('UPDATE assistant_profiles SET watch_project_id=?,watch_automation_id=? WHERE id=?')
    .run(target.projectId, 'auto_second', assistantId);
  h.handlers.automations_list = () => [
    h.a,
    { ...h.a, id: 'auto_second', lastRunStatus: 'failed', enabled: false },
  ];
  h.calls.length = 0;
  const read = async () => (await h.call('watchBadges', { ids: [id, assistantId] })).data.items;
  const expected = [
    { id, paused: false, failed: false, stale: false },
    { id: assistantId, paused: true, failed: true, stale: false },
  ];
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  assert.deepEqual(h.calls, [{ method: 'automations_list', input: { projectId: target.projectId } }]);
  h.handlers.automations_list = () => {
    throw http(503);
  };
  t.mock.timers.setTime(31000);
  assert.ok((await read()).every(b => b.stale && !b.failed && !b.paused));
  h.handlers.automations_list = () => [h.a];
  assert.deepEqual((await read())[0], expected[0]);
  assert.equal(
    (await h.call('watchSetEnabled', { ...bound, expectedEnabled: true, enabled: false })).data.enabled,
    false,
  );
  assert.equal((await read())[0].paused, true);
});

test('watchBadges reports waiting and failed assistant routines as attention needed', async t => {
  const h = await setup(t);
  await h.call('save', profileInput);
  const insert = h.db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,state,desired_config_json,created_at,updated_at)
    VALUES (?,?,'ritual',?,?,'{"enabled":true}',1,1)`);
  const badge = async () => (await h.call('watchBadges', { ids: [assistantId] })).data.items[0];
  insert.run('routine_' + 'a'.repeat(32), assistantId, target.projectId, 'waiting_root');
  assert.deepEqual(await badge(), { id: assistantId, paused: false, failed: true, stale: false });
  h.db.prepare("UPDATE assistant_routines SET state='failed'").run();
  assert.deepEqual(await badge(), { id: assistantId, paused: false, failed: true, stale: false });
  h.db.prepare('DELETE FROM assistant_routines').run();
  assert.deepEqual(await badge(), { id: assistantId, paused: false, failed: false, stale: false });
});

test('the legacy watch panel cannot enable the pilot during emergency pause', async t => {
  const h = await setup(t);
  h.a.enabled = false;
  h.db.exec('UPDATE assistant_global_state SET paused=1');
  assert.equal((await h.call('watchSetEnabled', { ...bound, expectedEnabled: false, enabled: true })).code, 'BUSY');
  assert.ok(!h.calls.some(call => call.method === 'automations_resume'));
});

test('an invalidated badge request cannot report the old schedule state', async t => {
  const h = await setup(t);
  const beforePause = structuredClone(h.a);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.handlers.automations_list = async () => {
    entered.resolve();
    await release.promise;
    return [beforePause];
  };
  const pending = h.call('watchBadges', { ids: [id] });
  await entered.promise;
  assert.equal((await h.call('watchSetEnabled', { ...bound, expectedEnabled: true, enabled: false })).ok, true);
  release.resolve();
  assert.deepEqual((await pending).data.items, [{ id, paused: false, failed: false, stale: true }]);
});

test('a replay of the current binding rechecks its revision after external reads', async t => {
  const h = await setup(t);
  const get = h.handlers.automations_get;
  h.handlers.automations_get = () => {
    h.db.prepare('UPDATE assistant_profiles SET watch_project_id=NULL, watch_automation_id=NULL, watch_revision=2 WHERE id=?').run(id);
    return get();
  };
  assert.equal((await h.bind()).code, 'CONFLICT');
});

test('binding locks, CAS, stale reads and uniqueness across profiles', async t => {
  const second = makeThread('thr_second');
  const h = await setup(t, { bind: false, legacy: true, rows: [second], metadata: new Map([[second.id, { assistantId }]]) });
  delete h.a.execution.env.BB_WATCH_THREAD_ID;
  const get = h.handlers.automations_get;
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  h.handlers.automations_get = async () => {
    entered.resolve();
    await release.promise;
    return get();
  };
  const pending = h.bind();
  await entered.promise;
  assert.equal((await h.call('watchSetBinding', { id, expectedRevision: 0, target: null })).code, 'BUSY');
  assert.equal((await h.call('watchSetBinding', { id: assistantId, expectedRevision: 0, target })).code, 'BUSY');
  release.resolve();
  assert.equal((await pending).data.revision, 1);
  assert.equal(
    (await h.call('watchSetBinding', { id: assistantId, expectedRevision: 0, target })).code,
    'ALREADY_BOUND',
  );
  assert.equal((await h.call('watchSetBinding', { id, expectedRevision: 0, target: null })).code, 'CONFLICT');
  const historyStarted = Promise.withResolvers(),
    historyRelease = Promise.withResolvers();
  h.handlers.automations_runs = async () => {
    historyStarted.resolve();
    await historyRelease.promise;
    return { runs: [], nextCursor: null };
  };
  const read = h.call('watchGet', { id });
  await historyStarted.promise;
  assert.equal((await h.call('watchSetBinding', { ...bound, target: null })).data.revision, 2);
  historyRelease.resolve();
  assert.equal((await read).code, 'CONFLICT');
  assert.equal((await h.call('watchRunNow', { ...bound, requestId: key })).code, 'CONFLICT');
});

test('concurrent run and pause, lost run response, idempotency key, external toggles and target drift', async t => {
  const h = await setup(t);
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const received = new Set();
  h.handlers.automations_run = async input => {
    assert.deepEqual(input, { ...target, idempotencyKey: 'bb-pals:' + key });
    started.resolve();
    await release.promise;
    if (!received.has(input.idempotencyKey)) {
      received.add(input.idempotencyKey);
      throw http(504);
    }
    return { run: { ...run, status: 'running', finishedAt: null } };
  };
  const request = () => h.call('watchRunNow', { ...bound, requestId: key });
  const pause = () => h.call('watchSetEnabled', { ...bound, expectedEnabled: true, enabled: false });
  const pending = request();
  await started.promise;
  assert.equal((await request()).code, 'BUSY');
  assert.equal((await pause()).code, 'BUSY');
  release.resolve();
  assert.equal((await pending).code, 'TIMEOUT');
  assert.equal((await request()).data.run.outcome, 'running');
  assert.equal(received.size, 1);
  const [first, second] = await Promise.all([pause(), pause()]);
  assert.deepEqual(first.data, { enabled: false, nextRunAt: null });
  assert.equal(second.code, 'BUSY');
  assert.equal((await pause()).data.enabled, false);
  assert.equal(h.calls.filter(c => c.method === 'automations_pause').length, 1);
  assert.equal(
    (await h.call('watchSetEnabled', { ...bound, enabled: true, expectedEnabled: false })).data.enabled,
    true,
  );
  h.handlers.automations_pause = () => ({ ...h.a, enabled: false }); // another client immediately resumed
  assert.equal((await pause()).data.enabled, true);
  h.a.execution.env.BB_WATCH_THREAD_ID = 'thr_other';
  assert.equal((await request()).code, 'TARGET_CHANGED');
  delete h.a.execution.env.BB_WATCH_THREAD_ID;
  assert.equal((await pause()).code, 'TARGET_CHANGED');
  h.handlers.automations_get = () => ({
    ...h.a,
    execution: {
      mode: 'agent',
      prompt: 'x',
      providerId: 'a',
      model: 'm',
      reasoningLevel: 'medium',
      permissionMode: 'auto',
      environment: { type: 'project-default' },
      targetThreadId: id,
    },
  });
  assert.equal((await request()).code, 'TARGET_CHANGED');
});

test('archive shows actual enabled, paused and unknown states without mutating schedule', async t => {
  const h = await setup(t);
  h.threads.experimental_listCascade = async () => ({ threads: [] });
  const preview = async () => (await h.call('archivePreview', { id })).data;
  assert.equal((await preview()).visibleDependentCount, null);
  assert.equal((await preview()).watch, 'enabled');
  h.threads.archive = async () => {
    h.thread.archivedAt = 10;
    return { archivedThreadIds: [id] };
  };
  assert.equal(
    (await h.call('setArchived', { id, expectedThreadId: id, archived: true, confirmCascade: true })).data
      .archived,
    true,
  );
  assert.equal((await preview()).watch, 'enabled');
  h.a.enabled = false;
  assert.equal((await preview()).watch, 'paused');
  h.handlers.automations_get = () => {
    throw http(503);
  };
  assert.equal((await preview()).watch, 'unknown');
  assert.ok(h.calls.every(c => c.method === 'automations_get'));
});

test('special operations verify fresh installed content, host, path, interpreter and recipient', async t => {
  const h = await setup(t);
  const cfg = { version: 1, releases: ['example/project'], pulls: [] };
  for (const [change, reset, code] of [
    [
      () => (h.sdk.system.config = async () => ({ primaryHostId: 'wrong' })),
      () => (h.sdk.system.config = async () => ({ primaryHostId: hostId })),
      'UNSUPPORTED',
    ],
    [
      () => (h.a.execution.env.BB_WATCH_MEMORY_PATH += '.other'),
      () => (h.a.execution.env.BB_WATCH_MEMORY_PATH = memoryPath),
      'UNSUPPORTED',
    ],
    [() => (h.a.execution.script = script + ' '), () => (h.a.execution.script = script), 'UNSUPPORTED'],
    [() => (h.a.execution.interpreter = 'bash'), () => (h.a.execution.interpreter = 'node'), 'UNSUPPORTED'],
    [
      () => (h.a.execution.env.BB_WATCH_THREAD_ID = 'thr_other'),
      () => (h.a.execution.env.BB_WATCH_THREAD_ID = id),
      'TARGET_CHANGED',
    ],
  ]) {
    change();
    assert.equal((await h.call('watchDryRun', { ...bound, requestId: key })).code, code);
    assert.equal((await h.call('watchConfigSave', { ...bound, config: cfg, expectedEtag: 'default' })).code, code);
    reset();
  }
  assert.equal(
    h.calls.some(c => c.method === 'automations_run'),
    false,
  );
  for (const method of ['watchDryRun', 'watchConfigGet', 'watchConfigSave']) {
    const input =
      method === 'watchDryRun'
        ? { ...bound, requestId: key }
        : method === 'watchConfigGet'
          ? bound
          : { ...bound, config: cfg, expectedEtag: 'default' };
    for (const field of ['path', 'cwd', 'argv', 'script', 'env', 'executable'])
      assert.equal(assistantsRpc[method].input.safeParse({ ...input, [field]: 'x' }).success, false);
  }
});

// Use a real, canonical directory. All I/O below stays in this disposable test installation.
function files(t) {
  const directory = mkdtempSync(join(realpathSync.native(process.cwd()), '.watch-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    config: join(directory, 'bb-watch-config.json'),
    memory: join(directory, 'bb-watch-memory.json'),
    staging: join(directory, 'bb-watch-memory.json' + watchStagingSuffix),
  };
}

const checkedAt = '2026-11-25T09:12:00.000Z';
const releaseRepo = 'get-bb/bb';
const releaseVersion = tag => ({ tag, url: `https://github.com/${releaseRepo}/releases/tag/${tag}` });
const releaseEvent = tag => ({
  kind: 'release', object: { repo: releaseRepo, url: releaseVersion(tag).url }, evidence: { tag },
});
const pullObject = number => ({ repo: 'sample/repo', number, url: `https://github.com/sample/repo/pull/${number}` });
const ciEvent = (head, failures) => ({ kind: 'ci_failed', object: pullObject(3), evidence: { head, failures } });
const stage = (events, batchId = randomUUID()) => ({
  phase: 'pending',
  batch: { version: 1, batchId, ...target, recipientThreadId: id, checkedAt, events },
  snapshot: { schemaVersion: 1, checkedAt, lastAlertAt: checkedAt, release: releaseVersion('v2'), pulls: {} },
});

const ingestArgs = ['watch-ingest', '--json'];
async function ingress(t, fixture = files(t)) {
  const h = await setup(t, { directory: fixture.directory, locale: 'ru' });
  h.a.execution.script = script;
  const staging = fixture.staging ?? fixture.stagingPath;
  return {
    ...h, ...fixture,
    write: value => writeFileSync(staging, JSON.stringify(value), { mode: 0o600 }),
    ingest: async () => {
      const result = await h.runCli(ingestArgs, { cwd: 'ignored', projectId: 'proj_other', threadId: 'thr_other' });
      return JSON.parse(result.stdout);
    },
    receipts: () => h.db.prepare('SELECT * FROM assistant_watch_receipts ORDER BY rowid').all(),
    items: async () => (await h.call('inboxList', { status: 'open' })).data.items,
  };
}

test('CLI registration, three capability levels and rejection of caller file or owner input', async t => {
  const h = await ingress(t);
  assert.equal(h.cliName, 'pals');
  assert.match((await h.runCli(['watch-ingest', '--help'])).stdout, /bb pals watch-ingest/);
  h.write(stage([releaseEvent('v2')]));
  for (const [source, configWrite, inboxDelivery] of [
    [legacy, false, false], [configScript, true, false], [script, true, true],
  ]) {
    h.a.execution.script = source;
    const view = (await h.call('watchGet', { id })).data;
    assert.deepEqual(view.capabilities, { control: true, dryRun: true, configRead: true, configWrite, inboxDelivery });
    assert.equal(view.inboxDeliveryReason, inboxDelivery ? null : 'Доставка во Входящие доступна после обновления сценария');
    if (!inboxDelivery) assert.equal((await h.ingest()).error.code, 'UNSUPPORTED');
  }
  for (const args of [
    ['--path', h.staging], ['--assistant-id', id], ['--project', target.projectId], ['{}'],
  ]) {
    const refused = await h.runCli([...ingestArgs, ...args]);
    assert.notEqual(refused.exitCode, 0);
    assert.match(JSON.parse(refused.stdout).error.code, /^(unknown_option|unexpected_argument)$/);
  }
  assert.deepEqual(h.receipts(), []);
  assert.deepEqual(await h.items(), []);
});

test('CLI commits all five event kinds, repeats an ACK, rejects a payload conflict and dedupes by facts', async t => {
  const h = await ingress(t);
  const firstHead = 'a'.repeat(40);
  const first = stage([
    releaseEvent('v2'),
    { kind: 'merged', object: pullObject(1), evidence: { from: 'OPEN', to: 'MERGED' } },
    { kind: 'closed', object: pullObject(2), evidence: { from: 'OPEN', to: 'CLOSED' } },
    { kind: 'changes_requested', object: pullObject(3), evidence: { reviewIds: ['R2', 'R1'] } },
    ciEvent(firstHead, ['lint']),
  ]);
  h.write(first);
  h.invalidate.mock.resetCalls();
  const [ack, replay] = await Promise.all([h.ingest(), h.ingest()]);
  const payloadHash = hash('sha256', JSON.stringify(first.batch));
  assert.deepEqual(ack, { ok: true, batchId: first.batch.batchId, payloadHash, createdAt: ack.createdAt });
  assert.deepEqual(replay, ack);
  assert.deepEqual({ ...h.receipts()[0] }, {
    batch_id: ack.batchId, payload_hash: payloadHash, assistant_id: id, created_at: ack.createdAt,
  });
  for (const { arguments: args } of h.invalidate.mock.calls) assert.deepEqual(args, [['inbox', 'inbox-counts', 'attention']]);
  assert.equal(h.invalidate.mock.callCount(), 2);
  const cards = await h.items();
  assert.equal(cards.length, 5);
  assert.ok(cards.every(card => card.assistantId === id && card.source === 'watch' && card.kind === 'event'));
  assert.deepEqual(cards.map(card => card.evidence).sort(), [
    `Head ${firstHead}\nУпавшие проверки: lint`, 'Новые ревью: R1, R2', 'Состояние PR: OPEN → CLOSED',
    'Состояние PR: OPEN → MERGED', 'Тег v2',
  ].sort());

  h.write({ ...first, phase: 'notified' });
  assert.deepEqual(await h.ingest(), ack);
  h.write(stage([releaseEvent('v3')], ack.batchId));
  assert.equal((await h.ingest()).error.code, 'CONFLICT');
  assert.deepEqual(await h.items(), cards);

  h.write(stage([releaseEvent('v2'), ciEvent(firstHead, ['test', 'lint'])]));
  assert.equal((await h.ingest()).ok, true);
  const previousCI = cards.find(card => card.evidence.startsWith('Head '));
  const updated = (await h.items()).find(card => card.id === previousCI.id);
  assert.equal(updated.revision, previousCI.revision + 1);
  assert.match(updated.evidence, /lint, test/);
  assert.equal((await h.items()).length, 5);

  h.write(stage([ciEvent('b'.repeat(40), ['lint']), first.batch.events[2]]));
  assert.equal((await h.ingest()).ok, true);
  const latest = await h.items();
  assert.equal(latest.length, 7);
  assert.equal(latest.filter(card => card.evidence === 'Состояние PR: OPEN → CLOSED').length, 2);
  assert.ok(latest.some(card => card.id !== previousCI.id && card.evidence.startsWith('Head ' + 'b'.repeat(40))));
});

test('watch-ingest preserves exact ACK bytes with push enabled and only dispatches committed writes once', async t => {
  const h = await ingress(t);
  const batch = stage([ciEvent('a'.repeat(40), ['lint'])]);
  h.write(batch);
  await h.call('pushSettingsSave', { assistantId: id, expectedRevision: 0, mode: 'urgent_only',
    quietHours: null, timezone: 'UTC', dailyLimit: 5 });
  const rpc = h.sdk.plugins.callRpc.bind(h.sdk.plugins);
  let delivered = 0;
  h.sdk.plugins.callRpc = async args => {
    if (args.pluginId !== 'push-notifications') return rpc(args);
    assert.equal(args.method, 'notifications.send');
    assert.equal(h.receipts().length, 2);
    delivered++;
    return args.outputSchema.parse({ ok: true, channels: ['web'] });
  };
  // The pilot's normal-priority CI record must keep its original ACK.
  const normal = await h.runCli(ingestArgs, {});
  const receipt = h.receipts()[0];
  assert.equal(normal.stdout, JSON.stringify({ ok: true, batchId: batch.batch.batchId, payloadHash: receipt.payload_hash,
    createdAt: receipt.created_at }) + '\n');
  assert.equal(delivered, 0);
  // Simulate an urgent Watch writer in this fixture without changing the pilot's priority mapping.
  h.db.exec(`CREATE TEMP TRIGGER urgent_watch_fixture AFTER INSERT ON assistant_inbox_items WHEN NEW.source='watch'
    BEGIN UPDATE assistant_inbox_items SET importance='urgent' WHERE id=NEW.id; END`);
  const urgent = stage([ciEvent('b'.repeat(40), ['lint'])]);
  h.write(urgent);
  const first = await h.runCli(ingestArgs, {});
  const expected = JSON.stringify({ ok: true, batchId: urgent.batch.batchId, payloadHash: hash('sha256', JSON.stringify(urgent.batch)),
    createdAt: h.receipts()[1].created_at }) + '\n';
  assert.equal(first.stdout, expected);
  assert.equal((await h.runCli(ingestArgs, {})).stdout, expected);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered, 1);
});

test('CLI rejects malformed, oversized, misplaced and symlinked staging without writes', async t => {
  const h = await ingress(t);
  const value = stage([releaseEvent('v2')]);
  const other = join(h.directory, 'other-file.json');
  writeFileSync(other, JSON.stringify(value), { mode: 0o600 });
  assert.equal((await h.ingest()).error.code, 'NOT_FOUND');
  let removeLink = unlinkSync;
  try {
    symlinkSync(other, h.staging, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    symlinkSync(h.directory, h.staging, 'junction');
    removeLink = rmdirSync;
  }
  assert.equal((await h.ingest()).error.code, 'FORBIDDEN');
  removeLink(h.staging);
  mkdirSync(h.staging);
  assert.equal((await h.ingest()).error.code, 'FORBIDDEN');
  rmdirSync(h.staging);
  writeFileSync(h.staging, ' '.repeat(256 * 1024 + 1), { mode: 0o600 });
  assert.equal((await h.ingest()).error.code, 'INVALID_SNAPSHOT');
  h.write(stage(Array.from({ length: 101 }, (_, i) => releaseEvent('v' + i))));
  assert.equal((await h.ingest()).error.code, 'INVALID_SNAPSHOT');
  h.write(stage([releaseEvent('x'.repeat(257))]));
  assert.equal((await h.ingest()).error.code, 'INVALID_SNAPSHOT');
  h.write({ ...value, batch: { ...value.batch, projectId: 'proj_other' } });
  assert.equal((await h.ingest()).error.code, 'TARGET_CHANGED');
  h.write({ ...value, batch: { ...value.batch, recipientThreadId: 'thr_other' } });
  assert.equal((await h.ingest()).error.code, 'TARGET_CHANGED');
  h.write(value);
  h.a.execution.env.BB_WATCH_MEMORY_PATH = other;
  assert.equal((await h.ingest()).error.code, 'UNSUPPORTED');
  h.a.execution.env.BB_WATCH_MEMORY_PATH = h.memory;
  delete h.a.execution.env.BB_WATCH_THREAD_ID;
  assert.equal((await h.ingest()).error.code, 'UNSUPPORTED');
  assert.deepEqual(h.receipts(), []);
  assert.deepEqual(await h.items(), []);
});

test('CLI rechecks binding revision in the transaction and rolls back an incomplete write', async t => {
  const h = await ingress(t);
  h.write(stage([releaseEvent('v2'), ciEvent('a'.repeat(40), ['lint'])]));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = h.handlers.automations_get;
  h.handlers.automations_get = async () => {
    entered.resolve();
    await release.promise;
    return get();
  };
  const pending = h.ingest();
  await entered.promise;
  try {
    assert.equal((await h.call('watchSetBinding', { ...bound, target: null })).data.revision, 2);
    h.handlers.automations_get = get;
    assert.equal((await h.call('watchSetBinding', { id, expectedRevision: 2, target })).data.revision, 3);
  } finally {
    release.resolve();
  }
  assert.equal((await pending).error.code, 'CONFLICT');
  assert.deepEqual(h.receipts(), []);
  assert.deepEqual(await h.items(), []);
  h.db.exec(`CREATE TRIGGER fail_ci BEFORE INSERT ON assistant_inbox_items
    WHEN NEW.title LIKE 'Ошибка CI%' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  assert.equal((await h.ingest()).error.code, 'INTERNAL');
  assert.deepEqual(h.receipts(), []);
  assert.deepEqual(await h.items(), []);
  h.db.exec('DROP TRIGGER fail_ci');
  assert.equal((await h.ingest()).ok, true);
  assert.equal((await h.items()).length, 2);
});

const custom = { version: 1, releases: ['example/test'], pulls: [] };
const legacyRepos = ['get-bb/bb', 'kalindudc/burn'];
async function fakeGh(args) {
  if (args[0] === 'api') {
    const [, owner, repo] = args[1].split('/');
    return JSON.stringify({ tag: 'v1', url: `https://github.com/${owner}/${repo}/releases/tag/v1` });
  }
  const repo = args[4];
  assert.ok(legacyRepos.includes(repo));
  return JSON.stringify({
    state: 'OPEN',
    headRefOid: 'abcdef',
    reviewDecision: '',
    reviews: [],
    statusCheckRollup: [],
    url: `https://github.com/${repo}/pull/${args[2]}`,
  });
}

async function completed(service, jobId, profile = id, revision = 1) {
  for (let i = 0; i < 100; i++) {
    const result = service.result(profile, revision, jobId);
    if (result.state !== 'running') return result;
    await tick();
  }
  assert.fail('Job did not complete');
}

test('old SHA uses only embedded goals; new SHA reads sidecar; neither writes a snapshot', async t => {
  const f = files(t);
  const args = [];
  const service = watchService(f.directory, async argv => {
    args.push(argv);
    return fakeGh(argv);
  });
  t.after(() => service.dispose());
  const sidecar = JSON.stringify(custom);
  writeFileSync(f.config, sidecar);
  const mtime = statSync(f.config).mtimeMs;
  for (const [version, counts] of [
    [legacyInstallation, { releases: 1, pulls: 3 }],
    [configInstallation, { releases: 1, pulls: 0 }],
    [currentInstallation, { releases: 1, pulls: 0 }],
  ]) {
    args.length = 0;
    const job = service.start(id, 1, 'pair', randomUUID(), version);
    const done = await completed(service, job.jobId);
    assert.equal(done.state, 'done');
    assert.deepEqual(done.report.targets, counts);
    assert.equal(done.report.baseline, 'missing');
    assert.equal(args.length, counts.releases + counts.pulls);
    assert.equal(
      args[0][1],
      version === legacyInstallation ? 'repos/get-bb/bb/releases/latest' : 'repos/example/test/releases/latest',
    );
    assert.deepEqual(readdirSync(f.directory), ['bb-watch-config.json']);
    assert.equal(statSync(f.config).mtimeMs, mtime);
    assert.equal(readFileSync(f.config, 'utf8'), sidecar);
  }
});

test('ETag hashes actual bytes, concurrent editors conflict and invalid input preserves files', async t => {
  const f = files(t);
  const service = watchService(f.directory, fakeGh);
  const get = () => service.configGet(currentInstallation);
  assert.deepEqual([get().source, get().etag, get().editable], ['default', 'default', true]);
  const [a, b] = await Promise.allSettled(
    [custom, { ...custom, releases: ['other/repo'] }].map(config =>
      Promise.resolve().then(() => service.configSave(currentInstallation, config, 'default')),
    ),
  );
  assert.equal(a.status, 'fulfilled');
  assert.deepEqual(a.value, { config: custom, etag: hash('sha256', readFileSync(f.config)) });
  assert.equal(b.reason.code, 'CONFLICT');
  const compact = JSON.stringify(custom);
  writeFileSync(f.config, compact);
  assert.notEqual(a.value.etag, get().etag);
  assert.throws(() => service.configSave(currentInstallation, custom, a.value.etag), { code: 'CONFLICT' });
  assert.throws(() => service.configSave(legacyInstallation, custom, 'default'), { code: 'UNSUPPORTED' });
  for (const repo of ['https://github.com/a/b', '--repo', 'a/b;ls', 'a/..', 'a/b\nc', 'a/../../b']) {
    assert.throws(() => service.configSave(currentInstallation, { ...custom, releases: [repo] }, get().etag), {
      code: 'INVALID_CONFIG',
    });
  }
  assert.equal(readFileSync(f.config, 'utf8'), compact);
  assert.deepEqual(readdirSync(f.directory), ['bb-watch-config.json']);
  if (process.platform !== 'win32') assert.equal(statSync(f.config).mode & 0o777, 0o600);
  writeFileSync(f.config, Buffer.alloc(32 * 1024 + 1));
  assert.throws(get, { code: 'INVALID_CONFIG' });
  rmSync(f.config);
  writeFileSync(f.memory, Buffer.alloc(4 * 1024 * 1024 + 1));
  const job = service.start(id, 1, 'pair', key, currentInstallation);
  assert.equal((await completed(service, job.jobId)).code, 'INVALID_SNAPSHOT');
  await service.dispose();
});

test('linked sidecar, snapshot and ancestor cannot redirect I/O', async t => {
  const f = files(t);
  const outside = join(f.directory, 'protected');
  const realDir = join(f.directory, 'real');
  const alias = join(f.directory, 'alias');
  mkdirSync(realDir);
  writeFileSync(outside, JSON.stringify(custom));
  symlinkSync(realDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const throughParent = watchService(alias, fakeGh);
  assert.throws(() => throughParent.configGet(currentInstallation), { code: 'FORBIDDEN' });
  assert.throws(() => throughParent.configSave(currentInstallation, custom, 'default'), { code: 'FORBIDDEN' });
  assert.deepEqual(readdirSync(realDir), []);
  for (const path of [f.memory, f.config]) {
    try {
      symlinkSync(outside, path, 'file');
    } catch (e) {
      if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
      // A junction is also a reparse point. Creating one needs no symlink privilege.
      symlinkSync(realDir, path, 'junction');
    }
  }
  const service = watchService(f.directory, fakeGh);
  assert.throws(() => service.configGet(currentInstallation), { code: 'FORBIDDEN' });
  assert.throws(() => service.configSave(currentInstallation, custom, 'default'), { code: 'FORBIDDEN' });
  const job = service.start(id, 1, 'pair', key, legacyInstallation);
  assert.equal((await completed(service, job.jobId)).code, 'INVALID_SNAPSHOT');
  assert.equal(readFileSync(outside, 'utf8'), JSON.stringify(custom));
  await service.dispose();
});

test('job ownership, replay after disconnect, one per pair, two per server, expiry and restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const f = files(t);
  writeFileSync(f.config, JSON.stringify(custom));
  const release = Promise.withResolvers();
  let requests = 0;
  const service = watchService(f.directory, async args => {
    requests++;
    await release.promise;
    return fakeGh(args);
  });
  const start = (profile, rev, pair, request) => service.start(profile, rev, pair, request, currentInstallation);
  const job = start(id, 1, 'one', key); // caller disconnects after acceptance
  assert.deepEqual(start(id, 1, 'one', key), job);
  assert.deepEqual(service.result(id, 1, job.jobId), { state: 'running' });
  assert.throws(() => service.result(assistantId, 1, job.jobId), { code: 'EXPIRED' });
  assert.throws(() => service.result(id, 2, job.jobId), { code: 'EXPIRED' });
  assert.throws(() => start(id, 1, 'one', randomUUID()), { code: 'BUSY' });
  const other = start(assistantId, 2, 'two', key);
  assert.throws(() => start('thr_third', 1, 'three', key), { code: 'BUSY' });
  release.resolve();
  assert.equal((await completed(service, job.jobId)).state, 'done');
  assert.equal((await completed(service, other.jobId, assistantId, 2)).state, 'done');
  assert.deepEqual(start(id, 1, 'one', key), job);
  assert.equal(requests, 2);
  assert.throws(() => watchService(f.directory, fakeGh).result(id, 1, job.jobId), { code: 'EXPIRED' });
  t.mock.timers.setTime(301000);
  assert.throws(() => service.result(id, 1, job.jobId), { code: 'EXPIRED' });
  await service.dispose();
});

test('deadline and unload cancel all in-flight GitHub requests', async t => {
  const f = files(t);
  for (const unload of [false, true]) {
    let children = 0;
    const started = Promise.withResolvers();
    const service = watchService(
      f.directory,
      async (_args, { signal }) => {
        children++;
        started.resolve();
        try {
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          );
        } finally {
          children--;
        }
      },
      unload ? 110000 : 15,
    );
    const job = service.start(id, 1, 'pair', key, legacyInstallation);
    await started.promise;
    if (unload) await service.dispose();
    else {
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await completed(service, job.jobId)).code, 'TIMEOUT');
      await service.dispose();
    }
    assert.equal(children, 0);
    assert.throws(() => service.result(id, 1, job.jobId), { code: 'EXPIRED' });
    assert.deepEqual(readdirSync(f.directory), []);
  }
});

test('registered config and dry-run RPCs round trip through the bound pilot and isolate the background job', async t => {
  const f = files(t);
  const release = Promise.withResolvers();
  const service = pilotService(f.directory, async args => {
    await release.promise;
    return fakeGh(args);
  });
  const h = await setup(t, { directory: f.directory, service });
  h.a.execution.script = script;
  const first = (await h.call('watchConfigGet', bound)).data;
  assert.deepEqual([first.etag, first.editable], ['default', true]);
  const edit = { ...bound, config: custom, expectedEtag: first.etag };
  const saved = await h.call('watchConfigSave', edit);
  assert.deepEqual(saved.data, { config: custom, etag: hash('sha256', readFileSync(f.config)) });
  assert.equal((await h.call('watchConfigSave', edit)).code, 'CONFLICT');
  const actual = (await h.call('watchConfigGet', bound)).data;
  assert.deepEqual(actual, { ...saved.data, editable: true, source: 'file' });
  const start = () => h.call('watchDryRun', { ...bound, requestId: key });
  const accepted = await start();
  const poll = () => h.call('watchDryRunResult', { ...bound, ...accepted.data });
  assert.deepEqual((await poll()).data, { state: 'running' });
  assert.deepEqual(await start(), accepted);
  assert.equal((await h.call('watchDryRun', { ...bound, requestId: randomUUID() })).code, 'BUSY');
  assert.deepEqual(await h.call('save', { ...profileInput, id }), { id });
  release.resolve();
  await completed(service, accepted.data.jobId);
  const done = (await poll()).data;
  assert.equal(done.state, 'done');
  assert.deepEqual(done.report.targets, { releases: 1, pulls: 0 });
  assert.equal((await h.call('watchSetBinding', { ...bound, target: null })).data.revision, 2);
  assert.equal((await poll()).code, 'CONFLICT');
  assert.equal(
    h.calls.some(c => c.method === 'automations_run'),
    false,
  );
  assert.deepEqual(readdirSync(f.directory), ['bb-watch-config.json']);
});

test('native agent target in another project is discovered and manual unrelated scripts keep ordinary outcomes', async t => {
  const h = await setup(t, { bind: false });
  const agent = {
    ...h.a,
    id: 'auto_native',
    projectId: 'proj_manual',
    execution: {
      mode: 'agent',
      prompt: 'watch',
      providerId: 'codex',
      model: 'm',
      reasoningLevel: 'medium',
      permissionMode: 'auto',
      environment: { type: 'project-default' },
      targetThreadId: id,
    },
  };
  h.handlers.automations_list = input => (input.targetThreadId ? [agent] : [h.a]);
  assert.deepEqual(
    (await h.call('watchCandidates', { id })).data.items.map(c => c.match),
    ['target-thread', 'watch-env'],
  );
  h.handlers.automations_get = () => agent;
  const selected = { projectId: agent.projectId, automationId: agent.id };
  assert.deepEqual((await h.call('watchSetBinding', { id, target: selected, expectedRevision: 0 })).data, {
    target: selected,
    revision: 1,
  });
  h.handlers.automations_runs = () => ({
    runs: [
      {
        ...run,
        automationId: agent.id,
        runMode: 'agent',
        status: 'succeeded',
        output: 'bb watch: 3 actionable changes sent',
      },
    ],
    nextCursor: null,
  });
  const view = (await h.call('watchGet', { id })).data;
  assert.equal(view.lastCompleted.outcome, 'success');
  assert.deepEqual(view.capabilities, { control: true, dryRun: false, configRead: false, configWrite: false, inboxDelivery: false });
});

test('SQL CAS reports a competing writer and a deleted row discovered during external lookup', async t => {
  const h = await setup(t, { bind: false });
  const get = h.handlers.automations_get;
  h.handlers.automations_get = () => {
    h.db.prepare('UPDATE assistant_profiles SET watch_revision=1 WHERE id=?').run(id);
    return get();
  };
  assert.equal((await h.bind()).code, 'CONFLICT');
  h.handlers.automations_get = () => get();
  const select = () => h.call('watchSetBinding', { ...bound, target });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.handlers.automations_get = async () => {
    started.resolve();
    await release.promise;
    return get();
  };
  const pending = select();
  await started.promise;
  await tick();
  h.db.prepare('DELETE FROM assistant_profiles WHERE id=?').run(id);
  release.resolve();
  assert.equal((await pending).code, 'NOT_FOUND');
});

test('Windows gh resolution uses GH_PATH, fixed locations and only absolute PATH entries', t => {
  const root = mkdtempSync(join(tmpdir(), 'pals-gh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const explicit = join(root, 'explicit.exe');
  const fixedDirectory = join(root, 'fixed', 'GitHub CLI');
  const pathDirectory = join(root, 'path');
  mkdirSync(fixedDirectory, { recursive: true });
  mkdirSync(pathDirectory);
  for (const file of [explicit, join(fixedDirectory, 'gh.exe'), join(pathDirectory, 'gh.exe')]) writeFileSync(file, '');

  assert.equal(installedGh('win32', { GH_PATH: explicit, PATH: pathDirectory }), explicit);
  assert.equal(installedGh('win32', { ProgramFiles: join(root, 'fixed'), PATH: pathDirectory }), join(fixedDirectory, 'gh.exe'));
  assert.equal(installedGh('win32', { PATH: `relative;${pathDirectory}` }), join(pathDirectory, 'gh.exe'));
  assert.throws(() => installedGh('win32', { PATH: 'relative' }), { code: 'GITHUB' });
});

test('gh child environments are minimal and platform-specific', () => {
  const windows = ghChildEnvironment('win32', {
    PATH: 'C:\\tools', APPDATA: 'C:\\appdata', LOCALAPPDATA: 'C:\\local', USERPROFILE: 'C:\\user',
    SYSTEMROOT: 'C:\\windows', COMSPEC: 'C:\\windows\\cmd.exe', PATHEXT: '.EXE', GH_CONFIG_DIR: 'C:\\gh',
    GITHUB_TOKEN: 'token', HTTPS_PROXY: 'https-proxy', HTTP_PROXY: 'http-proxy', NO_PROXY: 'no-proxy',
    ALL_PROXY: 'all-proxy', HOME: 'home-value',
  });
  assert.equal(windows.PATH, 'C:\\tools');
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'GH_CONFIG_DIR',
    'GITHUB_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY'])
    assert.ok(Object.hasOwn(windows, key), key);
  assert.equal(windows.HOME, 'home-value');
  assert.equal(Object.hasOwn(windows, 'RANDOM'), false);

  const posix = ghChildEnvironment('linux', { PATH: '/custom', HOME: '/home/example', ALL_PROXY: 'all-proxy' });
  assert.equal(posix.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(posix.HOME, '/home/example');
  assert.equal(posix.ALL_PROXY, 'all-proxy');
  assert.equal(Object.hasOwn(posix, 'APPDATA'), false);
});

test('a failing gh child preserves stderr and exitCode', async () => {
  const previous = process.env.GH_PATH;
  process.env.GH_PATH = process.execPath;
  try {
    await assert.rejects(
      runWatchGh(['api', 'definitely/not-a-node-entrypoint'], { signal: new AbortController().signal, timeoutMs: 5000 }),
      error => error.exitCode === 1 && typeof error.stderr === 'string' && error.stderr.length > 0,
    );
  } finally {
    if (previous === undefined) delete process.env.GH_PATH;
    else process.env.GH_PATH = previous;
  }
});
