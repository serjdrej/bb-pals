import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { automationsAdapter, runView } from '../automations-adapter.ts';
import { watcherCommand, watcherExecution, watcherNodeScript } from '../routine-service.ts';
import { assistantsRpc } from '../rpc.ts';
import { watchInboxEvent } from '../watch-evaluator.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { flush, harness, makeThread } from './server-fixture.mjs';

const projectId = 'proj_test';
const trigger = { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Moscow' };
const config = { version: 1, releases: ['get-bb/bb'], pulls: [{ repo: 'get-bb/bb', number: 1 }] };
const spec = { name: 'Daily GitHub watch', projectId, kind: 'watcher', trigger, enabled: true, watchConfig: config };
const rid = randomUUID;
const key = row => ({ assistantId, routineId: row.routineId });
const cas = (row, requestId = rid()) => ({ ...key(row), expectedRevision: row.revision, requestId });
const timeout = () => Object.assign(new Error('Untrusted timeout details'), { name: 'TimeoutError' });
const http = (status, code) => Object.assign(new Error('Untrusted RPC details'), { status, code });
const sampleAt = '2026-08-01T10:00:00Z';
const pullUrl = 'https://github.com/get-bb/bb/pull/1';
const head = 'a'.repeat(40);
const healthyPull = { state: 'OPEN', url: pullUrl, headRefOid: head, reviewDecision: '', reviews: [],
  statusCheckRollup: [], mergedAt: null, closedAt: null, updatedAt: sampleAt };
const failingPull = { ...healthyPull, reviewDecision: 'CHANGES_REQUESTED',
  reviews: [{ state: 'CHANGES_REQUESTED', id: 'review-1' }], statusCheckRollup: [{ conclusion: 'FAILURE', name: 'test' }] };

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function external(input, id = 'auto_external') {
  const { execution } = input;
  return { id, projectId: input.projectId ?? projectId, name: input.name ?? 'External', enabled: input.enabled ?? true,
    trigger: input.trigger ?? trigger, createdByThreadId: null, origin: input.origin ?? 'human',
    execution: execution.mode === 'script'
      ? { ...execution, timeoutMs: execution.timeoutMs ?? 120000, workingDirectory: execution.workingDirectory ?? { type: 'automation-storage' },
          resolvedWorkingDirectory: '/storage', ...(execution.script ? { scriptFile: 'script.sh', storedScriptPath: '/storage/script.sh' } : {}) }
      : { ...execution, reasoningLevel: execution.reasoningLevel ?? 'medium' },
    nextRunAt: 1000, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
    lastError: null, createdAt: 100, updatedAt: 100 };
}

function sample(tag, pr = healthyPull) {
  return args => args[0] === 'pr' ? JSON.stringify(pr) : JSON.stringify({
    tag, url: 'https://github.com/get-bb/bb/releases/tag/' + tag,
  });
}

async function fixture(t, { root = false, extraProjects = [], push, locale } = {}) {
  const records = new Map();
  const running = new Map();
  const calls = [];
  const overrides = {};
  let github = sample('v1');
  let sequence = 0;
  const read = input => {
    const value = records.get(input.automationId);
    if (!value) throw http(404);
    return value;
  };
  const position = ({ automationId, idempotencyKey }) => ({
    id: idempotencyKey ?? 'run_unknown', automationId, runMode: 'script', threadId: null, status: 'running',
    trigger: 'manual', skipReason: null, error: null, output: null, exitCode: null, scheduledFor: 1, startedAt: 1, finishedAt: null,
  });
  const methods = {
    automations_create(input) {
      const value = external(input, 'auto_' + ++sequence);
      records.set(value.id, value);
      return value;
    },
    automations_list: input => [...records.values()].filter(a => a.projectId === input.projectId).map(a => {
      if (a.execution.mode === 'agent') return a;
      const { resolvedWorkingDirectory, script, ...execution } = a.execution;
      return { ...a, execution };
    }),
    automations_get: read,
    automations_update(input) {
      const value = read(input);
      if (input.name) value.name = input.name;
      if (input.trigger) value.trigger = input.trigger;
      if (input.agent) {
        Object.assign(value.execution, input.agent);
        if (input.agent.serviceTier === null) delete value.execution.serviceTier;
      }
      if (input.execution) value.execution = structuredClone(input.execution);
      return value;
    },
    automations_pause(input) { const a = read(input); a.enabled = false; return withoutResolvedDirectory(a); },
    automations_resume(input) { const a = read(input); a.enabled = true; return withoutResolvedDirectory(a); },
    automations_delete(input) { read(input); records.delete(input.automationId); return { ok: true }; },
    automations_run(input) {
      const run = position(input);
      running.set(run.id, run);
      return { run };
    },
    automations_runs(input) {
      read(input);
      return { runs: [...running.values()].filter(r => r.automationId === input.automationId), nextCursor: null };
    },
  };
  const replies = Object.fromEntries(Object.entries(methods).map(([method, fallback]) => [
    'automations/' + method, async ({ input }) => {
      calls.push({ method, input: structuredClone(input) });
      return structuredClone(await (overrides[method] ?? fallback)(input, fallback));
    },
  ]));
  if (push) replies['push-notifications/notifications.send'] = push;
  const thread = makeThread('thr_root', { providerId: 'codex', environmentId: 'env_root' });
  const h = harness(t, {
    rows: root ? [thread] : [],
    metadata: root ? new Map([[thread.id, { kind: 'assistant-root', assistantId }]]) : new Map(),
    rpcReplies: replies, locale,
    sdk: {
      projects: { list: async () => [projectId, ...extraProjects].map(id => ({ id })) },
      providers: { list: async () => [{ id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits'] } }] },
    },
    observerOptions: { routineGithub: (...args) => github(...args) },
  });
  h.threads.defaultExecutionOptions = async () => ({
    model: 'model-from-root', reasoningLevel: 'high', serviceTier: 'fast', permissionMode: 'accept-edits',
  });
  await h.call('save', profileInput);
  if (root) h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(thread.id, assistantId);
  await flush();
  const create = (routineSpec = spec, requestId = rid()) => h.call('routineCreate', { assistantId, requestId, spec: routineSpec });
  async function tick(row, id, ctx) {
    running.set(id, { ...position({ automationId: row.automationId }), id, trigger: 'schedule' });
    return h.runCli(['watch', 'run', row.routineId, '--project', row.projectId,
      '--automation', row.automationId, '--run', id], ctx);
  }
  const rows = table => h.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  return { ...h, calls, records, running, overrides, create, tick, rows, thread, sample: runner => { github = runner; } };
}

function withoutResolvedDirectory(a) {
  if (a.execution.mode !== 'script') return a;
  const { resolvedWorkingDirectory, ...execution } = a.execution;
  return { ...a, execution };
}

test('Automations writes send the exact wire variants and distinguish validation, authorization and bad replies', async () => {
  const calls = [];
  let reject;
  const agent = { mode: 'agent', prompt: 'Summarize', providerId: 'codex', model: 'model', permissionMode: 'auto',
    targetThreadId: 'thr_root', environment: { type: 'reuse', environmentId: 'env_root' } };
  const sdk = { plugins: { async callRpc({ pluginId, method, input, outputSchema }) {
    assert.equal(pluginId, 'automations');
    calls.push({ method, input });
    if (reject) throw reject;
    const out = method === 'automations_delete' ? { ok: true } : external({ ...input, execution: input.execution ?? agent });
    return outputSchema.parse(out);
  } } };
  const a = automationsAdapter(sdk);
  const target = { projectId, automationId: 'auto_external' };
  const agentCreate = { projectId, name: 'Ritual', trigger, execution: agent };
  await a.create(agentCreate);
  assert.deepEqual(calls.at(-1), { method: 'automations_create', input: { ...agentCreate, origin: 'app' } });
  const workspace = { type: 'unmanaged', path: null, branch: { kind: 'new', baseBranch: 'main' } };
  const environment = { type: 'host', hostId: 'host_test', workspace };
  await a.create({ ...agentCreate, execution: { ...agent, environment } });
  assert.deepEqual(calls.at(-1).input.execution.environment, environment);
  await assert.rejects(a.create({ ...agentCreate, execution: {
    ...agent, environment: { ...environment, workspace: { ...workspace, branch: { kind: 'new', name: 'main' } } },
  } }), { code: 'INVALID_AUTOMATION' });
  await assert.rejects(a.create({ ...agentCreate, execution: { ...agent, environment: undefined } }), { code: 'INVALID_AUTOMATION' });
  const script = { mode: 'script', script: 'echo ready', interpreter: 'sh', timeoutMs: 7250,
    workingDirectory: { type: 'path', path: 'C:/scripts' }, env: { TEST: '1' } };
  const scriptCreate = { projectId, name: 'Script', enabled: false, trigger, execution: script };
  await a.create(scriptCreate);
  assert.deepEqual(calls.at(-1).input, { ...scriptCreate, origin: 'app' });
  await a.update(target, { agent: { serviceTier: null, target: { type: 'target-thread', threadId: 'thr_root' } } });
  assert.deepEqual(calls.at(-1), { method: 'automations_update', input: {
    ...target, agent: { serviceTier: null, target: { type: 'target-thread', threadId: 'thr_root' } },
  } });
  await a.update(target, { script: { script: 'echo new', scriptFile: 'custom.sh', env: {} } });
  assert.deepEqual(calls.at(-1).input.script, { script: 'echo new', scriptFile: 'custom.sh', env: {} });
  await a.update(target, { execution: { mode: 'script', scriptFile: 'saved.sh' } });
  const scriptDetail = external(scriptCreate);
  const detailAdapter = automationsAdapter({ plugins: {
    callRpc: async ({ outputSchema }) => outputSchema.parse(scriptDetail),
  } });
  await detailAdapter.setEnabled(target, false);
  await detailAdapter.setEnabled(target, true);
  const beforeInvalid = calls.length;
  for (const patch of [{}, { enabled: false }, { script: {} }, { script: { scriptFile: 'new.sh' } },
    { execution: script, agent: { prompt: 'both' } }, { trigger: { ...trigger, cron: '0 25 * * *' } },
    { trigger: { ...trigger, timezone: 'Unknown/Zone' } }]) {
    await assert.rejects(a.update(target, patch), { code: 'INVALID_AUTOMATION' });
  }
  for (const edit of [
    { trigger: { triggerType: 'once', runAt: 1 } }, { trigger: { ...trigger, cron: '0 * * *' } },
    { execution: { ...script, scriptFile: 'also.sh' } }, { execution: { ...script, timeoutMs: 0 } },
    { execution: { ...script, workingDirectory: { type: 'path', path: 'relative/path' } } },
  ]) {
    await assert.rejects(a.create({ ...scriptCreate, ...edit }), { code: 'INVALID_AUTOMATION' });
  }
  assert.equal(calls.length, beforeInvalid);
  await a.delete(target);
  assert.deepEqual(calls.at(-1), { method: 'automations_delete', input: target });
  for (const [error, code] of [[http(400, 'invalid_input'), 'INVALID_AUTOMATION'], [http(403), 'FORBIDDEN'],
    [http(503), 'UNAVAILABLE'], [http(422, 'invalid_output'), 'INCOMPATIBLE'], [timeout(), 'TIMEOUT']]) {
    reject = error;
    await assert.rejects(a.create(agentCreate), { code });
  }
});

test('run error detail redacts the complete PEM body and tokens before clipping', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nvery-secret-key-body\n-----END OPENSSH PRIVATE KEY-----';
  const secret = `failed ${pem} ghp_abcdef123456 sk-abcdef123456 AIza12345678901234567890 Bearer abcdefghi`;
  const view = runView({ id: 'run_secret', automationId: 'auto_external', runMode: 'script', threadId: null,
    status: 'failed', trigger: 'schedule', skipReason: null, error: secret + 'x'.repeat(300), output: null,
    exitCode: 1, scheduledFor: 1, startedAt: 1, finishedAt: 2 }, false, 'en');
  assert.ok(view.errorDetail.length <= 240);
  for (const leaked of ['very-secret-key-body', 'PRIVATE KEY', 'ghp_abcdef123456', 'sk-abcdef123456',
    'AIza12345678901234567890', 'Bearer abcdefghi']) assert.ok(!view.errorDetail.includes(leaked), leaked);
  assert.ok(view.errorDetail.includes('[redacted]'));
});

test('routine views expose only a clipped and redacted automation lastError', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nprivate-material\n-----END RSA PRIVATE KEY-----';
  h.records.get(row.automationId).lastError = `${pem}\nghp_abcdef123456 ${'detail'.repeat(100)}`;
  const view = unwrap(await h.call('routineGet', key(row)));
  assert.ok(view.automation.lastError.length <= 240);
  for (const leaked of ['private-material', 'PRIVATE KEY', 'ghp_abcdef123456']) {
    assert.ok(!view.automation.lastError.includes(leaked), leaked);
    assert.ok(!JSON.stringify(view).includes(leaked), leaked);
  }
  assert.ok(view.automation.lastError.includes('[redacted]'));
});

for (const candidates of [0, 1, 2]) {
  test(`lost create response with ${candidates} matches keeps one intent across restart`, async t => {
    const h = await fixture(t);
    const requestId = rid();
    h.overrides.automations_create = (input, write) => {
      assert.equal(input.enabled, false);
      assert.equal(input.origin, 'app');
      assert.equal('createdByThreadId' in input, false);
      assert.ok(input.name.length <= 200 && input.name.includes(requestId));
      for (let i = 0; i < candidates; i++) write(input);
      throw timeout();
    };
    const reply = await h.create({ ...spec, name: '🚀'.repeat(100) }, requestId);
    const [row] = unwrap(await h.call('routineList', { assistantId }));
    h.reload();
    const retry = await h.call('routineRetry', { ...key(row), requestId });
    assert.equal(h.records.size, candidates);
    assert.equal(h.calls.filter(c => c.method === 'automations_create').length, 1);
    if (candidates === 1) {
      assert.deepEqual(retry, reply);
      assert.equal(unwrap(reply).state, 'ready');
      assert.equal(unwrap(reply).automation.enabled, true);
      const [record] = h.records.values();
      assert.equal(record.execution.script, watcherExecution(row.routineId).script);
      assert.equal(record.execution.interpreter, watcherExecution(row.routineId).interpreter);
      assert.equal(record.name, '🚀'.repeat(100));
    } else {
      assert.equal(row.state, 'uncertain');
      assert.equal(reply.code, 'ROUTINE_UNCERTAIN');
      assert.equal(retry.code, 'ROUTINE_UNCERTAIN');
      assert.ok([...h.records.values()].every(record => !record.enabled));
    }
  });
}

test('one candidate with the wrong command is left paused and cannot be adopted', async t => {
  const h = await fixture(t);
  h.overrides.automations_create = (input, write) => {
    write({ ...input, execution: { ...input.execution, script: 'echo changed elsewhere' } });
    throw timeout();
  };
  assert.equal((await h.create()).code, 'ROUTINE_UNCERTAIN');
  assert.equal(h.rows('assistant_routines')[0].automation_id, null);
  assert.equal(h.calls.some(c => c.method === 'automations_resume'), false);
});

test('a lost response after linking resumes the first create at the confirmed external step', async t => {
  const h = await fixture(t);
  const requestId = rid();
  h.overrides.automations_update = (input, write) => { write(input); throw timeout(); };
  assert.equal((await h.create(spec, requestId)).code, 'ROUTINE_UNCERTAIN');
  const [incomplete] = unwrap(await h.call('routineList', { assistantId }));
  assert.equal(incomplete.state, 'uncertain');
  assert.ok(incomplete.automationId);
  assert.equal(h.records.get(incomplete.automationId).enabled, false);
  h.reload();
  const ready = unwrap(await h.call('routineRetry', { ...key(incomplete), requestId }));
  assert.equal(ready.automationId, incomplete.automationId);
  assert.equal(ready.automation.enabled, true);
  assert.equal(h.calls.filter(c => c.method === 'automations_create').length, 1);
  assert.equal(h.calls.filter(c => c.method === 'automations_update').length, 1);
});

test('reserved requests replay after reload and competing configuration edits are detected', async t => {
  const h = await fixture(t);
  const requestId = rid();
  const response = await h.create(spec, requestId);
  const row = unwrap(response);
  const live = h.records.get(row.automationId);
  live.runCount++;
  live.nextRunAt++;
  live.updatedAt++;
  const request = { ...cas(row), patch: { name: 'Renamed' } };
  h.overrides.automations_update = (input, write) => { write(input); throw timeout(); };
  assert.equal((await h.call('routineUpdate', request)).code, 'ROUTINE_UNCERTAIN');
  assert.equal((await h.call('routineUpdate', { ...request, patch: { name: 'Altered payload' } })).code, 'CONFLICT');
  assert.equal((await h.call('routineSetEnabled', { ...cas(row), enabled: false })).code, 'BUSY');
  h.reload();
  const updated = unwrap(await h.call('routineRetry', { ...key(row), requestId: request.requestId }));
  assert.equal(updated.automation.name, 'Renamed');
  assert.equal(updated.revision, row.revision + 1);
  assert.equal(h.calls.filter(c => c.method === 'automations_update' && c.input.name === 'Renamed').length, 1);
  assert.deepEqual(unwrap(await h.call('routineUpdate', request)), updated);
  assert.deepEqual(await h.create(spec, requestId), response);
  assert.equal((await h.create({ ...spec, enabled: false }, requestId)).code, 'CONFLICT');
  live.trigger = { ...trigger, cron: '30 9 * * *' };
  assert.equal(unwrap(await h.call('routineGet', key(row))).health, 'CONFLICT');
  assert.equal((await h.call('routineSetEnabled', { ...cas(updated), enabled: false })).code, 'CONFLICT');
  assert.equal(live.enabled, true);
  assert.equal((await h.call('routineUpdate', { ...cas(row), patch: { name: 'stale' } })).code, 'CONFLICT');
});

test('pause prevents enable and automatic ritual creation when a waiting root binds', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create({ ...spec, enabled: false }));
  const ritual = unwrap(await h.create({ kind: 'ritual', projectId, name: 'Pending', trigger, enabled: true, prompt: 'Summary' }));
  const paused = unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  assert.ok(!paused.routines.some(item => item.routineId === ritual.routineId));
  const operations = h.rows('assistant_routine_ops').length;
  assert.equal((await h.call('routineSetEnabled', { ...cas(row), enabled: true })).code, 'BUSY');
  assert.equal((await h.create()).code, 'BUSY');
  await h.call('start', { id: assistantId, request: composerRequest });
  await flush();
  assert.equal(h.rows('assistant_routine_ops').length, operations);
  assert.equal(h.records.size, 1);
});

test('paused and revoked scheduled watcher ticks cannot publish a new observation', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  await h.tick(row, 'run_first');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  h.sample(async args => { entered.resolve(); await release.promise; return sample('v2')(args); });
  const tick = h.tick(row, 'run_collecting');
  await entered.promise;
  h.db.exec('UPDATE assistant_global_state SET epoch=epoch+1,paused=1');
  assert.equal((await h.tick(row, 'run_paused')).stdout, '');
  h.db.exec('UPDATE assistant_global_state SET paused=0');
  release.resolve();
  assert.equal((await tick).stdout, '');
  assert.deepEqual(h.rows('assistant_routine_ops').filter(op => op.action === 'tick').map(op => op.request_id), ['tick/run_first']);
});

test('ritual waits for a root then uses the actual root environment and execution options', async t => {
  const rootProject = 'proj_actual';
  const h = await fixture(t, { extraProjects: [rootProject] });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  assert.equal(row.state, 'waiting_root');
  assert.ok(row.actions.includes('open_root'));
  assert.equal(h.records.size, 0);
  assert.equal(h.threads.spawn.mock.calls.length, 0);
  const original = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await original(input);
    thread.providerId = 'codex';
    thread.environmentId = 'env_actual';
    return thread;
  };
  const { threadId } = await h.call('start', { id: assistantId, request: { ...composerRequest, projectId: rootProject } });
  await flush();
  const materialized = unwrap(await h.call('routineGet', key(row)));
  assert.equal(materialized.state, 'ready');
  assert.equal(materialized.projectId, rootProject);
  assert.equal(materialized.spec.projectId, rootProject);
  assert.deepEqual(h.records.get(materialized.automationId).execution, {
    mode: 'agent', prompt: ritual.prompt, providerId: 'codex', model: 'model-from-root', permissionMode: 'accept-edits',
    reasoningLevel: 'high', serviceTier: 'fast', environment: { type: 'reuse', environmentId: 'env_actual' }, targetThreadId: threadId,
  });
  const updated = unwrap(await h.call('routineUpdate', { ...cas(materialized), patch: { prompt: 'New instructions.' } }));
  assert.equal(updated.spec.prompt, 'New instructions.');
  assert.deepEqual(h.calls.find(c => c.method === 'automations_update' && c.input.agent).input.agent, { prompt: 'New instructions.' });
});

test('routineSyncExecution normalizes empty reasoning and repairs conflict plus model/provider drift idempotently', async t => {
  const h = await fixture(t, { root: true });
  h.threads.defaultExecutionOptions = async () => ({ model: 'model-a', reasoningLevel: '', permissionMode: 'accept-edits' });
  const ritual = { kind: 'ritual', projectId, name: 'Sync execution', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  assert.equal(row.state, 'ready');
  const record = h.records.get(row.automationId);
  assert.equal(record.execution.reasoningLevel, 'medium');

  record.execution.model = 'externally-changed';
  const conflicted = unwrap(await h.call('routineGet', key(row)));
  assert.equal(conflicted.health, 'CONFLICT');
  assert.ok(conflicted.actions.includes('sync'));
  assert.equal((await h.call('routineSyncExecution', { ...key(row), expectedRevision: row.revision + 1, requestId: rid() })).code, 'CONFLICT');
  assert.equal(record.execution.model, 'externally-changed');

  const input = cas(conflicted);
  const updates = () => h.calls.filter(call => call.method === 'automations_update' && (call.input.execution || call.input.agent)).length;
  const before = updates();
  const synced = unwrap(await h.call('routineSyncExecution', input));
  assert.equal(synced.health, null);
  assert.equal(record.execution.model, 'model-a');
  assert.equal(record.execution.reasoningLevel, 'medium');
  assert.equal(updates(), before + 1);
  assert.deepEqual(unwrap(await h.call('routineSyncExecution', input)), synced);
  assert.equal(updates(), before + 1);

  h.threads.defaultExecutionOptions = async () => ({ model: 'model-b', reasoningLevel: ' ', permissionMode: 'accept-edits' });
  const modelDrift = unwrap(await h.call('routineGet', key(row)));
  assert.equal(modelDrift.health, null);
  assert.ok(modelDrift.actions.includes('sync'));
  unwrap(await h.call('routineSyncExecution', cas(modelDrift)));
  assert.equal(record.execution.model, 'model-b');
  assert.equal(record.execution.reasoningLevel, 'medium');

  h.bb.sdk.providers.list = async () => ['codex', 'claude'].map(id => ({
    id, available: true, capabilities: { permissionModes: ['accept-edits'] },
  }));
  h.thread.providerId = 'claude';
  const providerDrift = unwrap(await h.call('routineGet', key(row)));
  assert.ok(providerDrift.actions.includes('sync'));
  unwrap(await h.call('routineSyncExecution', cas(providerDrift)));
  assert.equal(record.execution.providerId, 'claude');
  assert.equal(unwrap(await h.call('routineGet', key(row))).actions.includes('sync'), false);
});

test('expired once and unavailable ritual provider leave no external Automation', async t => {
  const actualProject = 'proj_actual';
  const h = await fixture(t, { extraProjects: [actualProject], locale: 'ru' });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger: { triggerType: 'once', runAt: Date.now() + 30000 },
    enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  h.db.prepare('UPDATE assistant_routines SET desired_config_json=? WHERE id=?')
    .run(JSON.stringify({ ...ritual, trigger: { triggerType: 'once', runAt: 1 } }), row.routineId);
  const expired = await h.call('routineRetry', { ...key(row), requestId: rid() });
  assert.equal(expired.code, 'INVALID_AUTOMATION');
  assert.equal(h.records.size, 0);
  const failed = unwrap(await h.call('routineGet', key(row)));
  assert.equal(failed.health, 'INVALID_AUTOMATION');
  const corrected = unwrap(await h.call('routineUpdate', { ...cas(failed), patch: { trigger } }));
  const spawn = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await spawn(input);
    thread.environmentId = 'env_actual';
    thread.providerId = 'missing-provider';
    return thread;
  };
  await h.call('start', { id: assistantId, request: { ...composerRequest, projectId: actualProject } });
  const unavailable = await h.call('routineRetry', { ...key(corrected), requestId: rid() });
  assert.equal(unavailable.code, 'UNAVAILABLE');
  assert.match(unavailable.message, /Провайдер/);
  assert.equal(h.records.size, 0);
  (await h.threads.get({ threadId: 'thr_spawned' })).providerId = 'codex';
  const ready = unwrap(await h.call('routineRetry', { ...key(corrected), requestId: rid() }));
  assert.equal(ready.state, 'ready');
  assert.equal(ready.projectId, actualProject);
});

test('late first-root reconciliation activates a waiting ritual after a lost spawn reply', async t => {
  const h = await fixture(t);
  const waiting = unwrap(await h.create({ kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summary' }));
  const spawn = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await spawn(input);
    Object.assign(thread, { providerId: 'codex', environmentId: 'env_late' });
    throw timeout();
  };
  await assert.rejects(h.call('start', { id: assistantId, request: composerRequest }), { name: 'TimeoutError' });
  assert.equal(h.records.size, 0);
  await h.call('list');
  await flush();
  assert.equal(unwrap(await h.call('routineGet', key(waiting))).state, 'ready');
  assert.equal(h.records.size, 1);
});

test('a bound service thread cannot receive a ritual meant for an assistant root', async t => {
  const h = await fixture(t, { root: true });
  h.threads.experimental_listPluginMetadata.mock.mockImplementation(async () => ({
    threads: [{ threadId: h.thread.id, metadata: { kind: 'assistant-architect' } }],
  }));
  const result = await h.create({ kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summary' });
  assert.equal(result.code, 'TARGET_CHANGED');
  assert.equal(h.records.size, 0);
});

test('removing an incomplete migrated v5 binding clears only its local pair', async t => {
  const h = harness(t, { initV3(db) {
    const insert = db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,
      watch_project_id,watch_automation_id) VALUES (?,'Watch','','{}',0,?,?)`);
    insert.run(assistantId, null, 'auto_missing_project');
    insert.run('thr_project_only', projectId, null);
  } });
  for (const owner of [assistantId, 'thr_project_only']) {
    const [row] = unwrap(await h.call('routineList', { assistantId: owner }));
    assert.equal(row.state, 'failed');
    unwrap(await h.call('routineDelete', { ...cas(row), assistantId: owner, confirm: true }));
    const profile = h.db.prepare('SELECT * FROM assistant_profiles WHERE id=?').get(owner);
    assert.deepEqual([profile.watch_project_id, profile.watch_automation_id, profile.watch_revision], [null, null, 0]);
  }
  assert.equal((await h.call('discardDraft', { id: assistantId })).discarded, true);
  assert.equal(h.plugins.callRpc.mock.callCount(), 0);
});

test('owned watcher pauses on detach, a legacy binding leaves the schedule running, and delete reconciles absence', async t => {
  const h = await fixture(t, { root: true });
  const watcher = unwrap(await h.create());
  const detached = unwrap(await h.call('routineDetach', cas(watcher)));
  assert.equal(detached.state, 'detached');
  assert.equal(h.records.get(watcher.automationId).enabled, false);
  const legacy = external({ execution: { mode: 'script', script: 'echo legacy' } }, 'auto_legacy');
  h.records.set(legacy.id, legacy);
  const target = { projectId, automationId: legacy.id };
  unwrap(await h.call('routineAttach', { assistantId, target, requestId: rid() }));
  assert.equal((await h.call('routineAttach', { assistantId, target, requestId: rid() })).code, 'ALREADY_BOUND');
  const [bound] = unwrap(await h.call('routineList', { assistantId }));
  assert.deepEqual([bound.kind, bound.automationId, bound.revision], ['legacy', legacy.id, 1]);
  assert.equal(unwrap(await h.call('routineDetach', cas(bound))).state, 'detached');
  assert.equal(legacy.enabled, true);
  assert.deepEqual(unwrap(await h.call('routineList', { assistantId })), []);
  const attached = unwrap(await h.call('routineAttach', { assistantId, target, requestId: rid() }));
  h.overrides.automations_delete = (input, write) => { write(input); throw timeout(); };
  const request = { ...cas(attached), confirm: true };
  assert.equal((await h.call('routineDelete', request)).code, 'ROUTINE_UNCERTAIN');
  h.reload();
  assert.equal(unwrap(await h.call('routineRetry', { ...key(attached), requestId: request.requestId })).state, 'deleted');
  assert.equal(h.calls.filter(c => c.method === 'automations_delete').length, 1);
});

test('archive pauses managed routines, reports individual failures and never resumes schedules on unarchive', async t => {
  const h = await fixture(t, { root: true });
  const one = unwrap(await h.create());
  const two = unwrap(await h.create());
  const paused = unwrap(await h.create({ ...spec, enabled: false }));
  h.thread.environmentId = null;
  const waiting = unwrap(await h.create({ kind: 'ritual', name: 'Waiting', prompt: 'Summary', projectId, trigger, enabled: true }));
  h.thread.environmentId = 'env_root';
  h.overrides.automations_create = () => { throw timeout(); };
  assert.equal((await h.create({ ...spec, name: 'Uncertain' })).code, 'ROUTINE_UNCERTAIN');
  const uncertain = unwrap(await h.call('routineList', { assistantId })).find(row => row.state === 'uncertain');
  h.threads.experimental_listCascade = async () => ({ threads: [] });
  h.threads.archive = async () => {
    assert.equal(h.records.get(one.automationId).enabled, false);
    h.thread.archivedAt = Date.now();
    return { archivedThreadIds: [h.thread.id] };
  };
  h.threads.unarchive = async () => { h.thread.archivedAt = null; };
  h.overrides.automations_pause = (input, write) => {
    if (input.automationId === two.automationId) throw http(403);
    return write(input);
  };
  const input = { id: assistantId, expectedThreadId: h.thread.id, confirmCascade: true };
  const preview = unwrap(await h.call('archivePreview', { id: assistantId }));
  assert.deepEqual(new Map(preview.routines.map(row => [row.routineId, row.state])), new Map([
    [one.routineId, 'enabled'], [two.routineId, 'enabled'], [paused.routineId, 'paused'],
    [waiting.routineId, 'unbound'], [uncertain.routineId, 'error'],
  ]));
  const archived = unwrap(await h.call('setArchived', { ...input, archived: true }));
  assert.deepEqual(new Map(archived.routineFailures.map(({ routineId, code }) => [routineId, code])),
    new Map([[two.routineId, 'FORBIDDEN'], [uncertain.routineId, 'ROUTINE_UNCERTAIN']]));
  assert.equal(h.records.get(one.automationId).enabled, false);
  assert.equal(unwrap(await h.call('routineGet', key(waiting))).spec.enabled, false);
  unwrap(await h.call('setArchived', { ...input, archived: false }));
  assert.equal(h.records.get(one.automationId).enabled, false);
});

test('cloning stages editable routine proposals and discarding the clone removes them atomically', async t => {
  const h = await fixture(t);
  const source = unwrap(await h.create());
  const draftId = 'asst_' + rid();
  const count = h.calls.filter(c => c.method === 'automations_create').length;
  unwrap(await h.call('cloneProfile', { id: assistantId, draftId }));
  const [draft] = unwrap(await h.call('routineList', { assistantId: draftId }));
  assert.equal(draft.state, 'draft');
  assert.equal(draft.automationId, null);
  assert.notEqual(draft.routineId, source.routineId);
  assert.deepEqual(draft.spec, source.spec);
  assert.equal(h.calls.filter(c => c.method === 'automations_create').length, count);
  assert.equal((await h.call('discardDraft', { id: draftId })).discarded, true);
  assert.deepEqual(h.rows('assistant_routines').map(row => row.id), [source.routineId]);
  assert.deepEqual(h.rows('assistant_watcher_state').map(row => row.routine_id), [source.routineId]);
});

test('deleting a rootless profile requires detaching its active automation and atomically removes local rows', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  const draft = { id: assistantId };
  await assert.rejects(h.call('discardDraft', draft), { code: 'CONFLICT' });
  assert.equal(h.rows('assistant_profiles').length, 1);
  unwrap(await h.call('routineDetach', cas(row)));
  assert.equal(h.records.get(row.automationId).enabled, false);
  assert.equal((await h.call('discardDraft', draft)).discarded, true);
  for (const table of ['assistant_profiles', 'assistant_routines', 'assistant_watcher_state', 'assistant_routine_ops'])
    assert.deepEqual(h.rows(table), []);
});

test('deleting a rootless profile is blocked by an uncertain creation without an automation ID', async t => {
  const h = await fixture(t);
  h.overrides.automations_create = () => { throw timeout(); };
  assert.equal((await h.create()).code, 'ROUTINE_UNCERTAIN');
  const [row] = h.rows('assistant_routines');
  assert.equal(row.automation_id, null);
  assert.equal(row.state, 'uncertain');
  await assert.rejects(h.call('discardDraft', { id: assistantId }), { code: 'CONFLICT' });
  assert.equal(h.rows('assistant_routine_ops')[0].state, 'uncertain');
  assert.equal(h.rows('assistant_profiles').length, 1);
});

test('run now replays by request ID and exposes paginated, bounded history', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create({ ...spec, enabled: false }));
  const input = cas(row);
  const first = unwrap(await h.call('routineRunNow', input));
  h.reload();
  assert.deepEqual(unwrap(await h.call('routineRunNow', input)), first);
  assert.equal(h.calls.filter(c => c.method === 'automations_run').length, 1);
  assert.equal(h.calls.find(c => c.method === 'automations_run').input.idempotencyKey, 'bb-pals:' + input.requestId);
  const record = h.running.get(first.run.id);
  record.status = 'succeeded';
  record.exitCode = 0;
  record.output = 'bb watch: 2 actionable changes\n';
  const history = unwrap(await h.call('routineHistory', { ...key(row), cursor: 'next' }));
  assert.equal(history.runs[0].outcome, 'events');
  assert.equal(history.runs[0].count, 2);
  assert.deepEqual(h.calls.filter(call => call.method === 'automations_runs').at(-1).input,
    { projectId, automationId: row.automationId, limit: 50, cursor: 'next' });
});

test('concurrent snapshots discard a late result and replay the committed run without GitHub or side effects', async t => {
  const h = await fixture(t, { locale: 'ru' });
  const row = unwrap(await h.create());
  assert.match((await h.runCli(['watch', 'run', '--help'])).stdout, /bb pals watch run/);
  const baseline = await h.tick(row, 'run_baseline');
  assert.equal(baseline.exitCode, 0);
  assert.equal(Buffer.byteLength(baseline.stdout), 0);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.sample(async args => {
    entered.resolve();
    await release.promise;
    return sample('v2', failingPull)(args);
  });
  const late = h.tick(row, 'run_old');
  await entered.promise;
  h.sample(sample('v3', failingPull));
  const fresh = await h.tick(row, 'run_new');
  assert.deepEqual([fresh.exitCode, fresh.stdout], [0, 'bb watch: 3 actionable changes\n']);
  release.resolve();
  assert.equal((await late).stdout, '');
  const snapshot = h.rows('assistant_watcher_state')[0];
  assert.equal(snapshot.snapshot_revision, 2);
  assert.equal(JSON.parse(snapshot.snapshot_json).releases['get-bb/bb'].tag, 'v3');
  assert.equal(h.rows('assistant_inbox_items').length, 3);
  assert.deepEqual(h.rows('assistant_inbox_items').map(r => r.importance).sort(), ['normal', 'urgent', 'urgent']);
  const pilotKey = watchInboxEvent({ kind: 'ci_failed', object: { repo: 'get-bb/bb', number: 1, url: pullUrl },
    evidence: { head, failures: ['test'] } }, 'pilot-batch').key;
  assert.equal(h.rows('assistant_inbox_items').find(r => r.evidence.includes('Упавшие')).dedupe_key, 'event/' + pilotKey);
  assert.deepEqual(h.rows('assistant_watch_push_queue'), []);
  assert.deepEqual(h.rows('assistant_routine_ops').filter(r => r.action === 'tick').map(r => r.request_id), ['tick/run_baseline', 'tick/run_new']);
  h.reload();
  h.sample(() => { assert.fail('replay must not collect'); });
  assert.equal((await h.tick(row, 'run_new')).stdout, fresh.stdout);
});

test('a configuration CAS invalidates a collecting tick and a re-added target establishes a fresh baseline', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  await h.tick(row, 'run_first');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.sample(async args => {
    entered.resolve();
    await release.promise;
    return sample('v2')(args);
  });
  const tick = h.tick(row, 'run_before_edit');
  await entered.promise;
  const prOnly = unwrap(await h.call('routineUpdate', { ...cas(row), patch: { watchConfig: { ...config, releases: [] } } }));
  const readded = unwrap(await h.call('routineUpdate', { ...cas(prOnly), patch: { watchConfig: config } }));
  release.resolve();
  assert.equal((await tick).stdout, '');
  h.sample(sample('v3'));
  assert.equal((await h.tick(readded, 'run_readded')).stdout, '');
  assert.deepEqual(h.rows('assistant_inbox_items'), []);
  assert.deepEqual(h.rows('assistant_routine_ops').filter(r => r.action === 'tick').map(r => r.request_id), ['tick/run_first', 'tick/run_readded']);
});

test('overlapping routines share card and push identities for the same GitHub fact', async t => {
  const h = await fixture(t);
  unwrap(await h.call('pushSettingsSave', { assistantId, expectedRevision: 0, mode: 'urgent_only',
    timezone: 'UTC', quietHours: null, dailyLimit: 10 }));
  const one = unwrap(await h.create());
  const two = unwrap(await h.create({ ...spec, watchConfig: {
    version: 1, releases: ['GET-BB/BB'], pulls: [{ repo: 'GET-BB/BB', number: 1 }],
  } }));
  for (const [index, routine] of [one, two].entries()) await h.tick(routine, 'run_baseline_' + index);
  h.sample(sample('v2', failingPull));
  assert.equal((await h.tick(one, 'run_one')).stdout, 'bb watch: 3 actionable changes\n');
  assert.equal((await h.tick(two, 'run_two')).stdout, '');
  assert.equal(h.rows('assistant_inbox_items').length, 3);
  await flush();
  assert.deepEqual(h.rows('assistant_watch_push_queue'), []);
  assert.deepEqual(h.rows('assistant_push_deliveries').map(row => row.state), ['sent', 'sent']);
  assert.equal(h.plugins.callRpc.mock.calls.filter(call => call.arguments[0].method === 'notifications.send').length, 2);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
});

test('watcher push with a lost response is interrupted and never sent again on tick replay or restart', async t => {
  const h = await fixture(t, { push: () => { throw timeout(); } });
  unwrap(await h.call('pushSettingsSave', { assistantId, expectedRevision: 0, mode: 'urgent_only',
    timezone: 'UTC', quietHours: null, dailyLimit: 10 }));
  const row = unwrap(await h.create());
  await h.tick(row, 'run_baseline');
  h.sample(sample('v1', { ...healthyPull, statusCheckRollup: failingPull.statusCheckRollup }));
  assert.deepEqual(await h.tick(row, 'run_delta'), { exitCode: 0, stdout: 'bb watch: 1 actionable changes\n' });
  await flush();
  const deliveries = h.rows('assistant_push_deliveries');
  assert.deepEqual(deliveries.map(receipt => [receipt.state, receipt.detail]), [['failed', 'interrupted']]);
  assert.deepEqual(h.rows('assistant_watch_push_queue'), []);
  h.reload();
  await h.tick(row, 'run_delta');
  await flush();
  assert.deepEqual(h.rows('assistant_push_deliveries'), deliveries);
  assert.equal(h.plugins.callRpc.mock.calls.filter(call => call.arguments[0].method === 'notifications.send').length, 1);
});

test('wrong run identity, malformed snapshots and partial GitHub replies leave the tick uncommitted', async t => {
  const h = await fixture(t, { locale: 'ru' });
  const row = unwrap(await h.create());
  const args = ['watch', 'run', row.routineId, '--project', row.projectId,
    '--automation', row.automationId, '--run', 'run_unknown'];
  const invalidRun = await h.runCli(args);
  assert.equal(invalidRun.exitCode, 1);
  assert.equal(Buffer.byteLength(invalidRun.stdout ?? ''), 0);
  assert.match(invalidRun.stderr, /TARGET_CHANGED|Получатель/);
  assert.doesNotMatch(invalidRun.stderr, /Untrusted|private/);
  h.db.prepare('UPDATE assistant_watcher_state SET snapshot_json=?').run('{"broken":true}');
  h.sample(() => assert.fail('invalid snapshot must be rejected before calling GitHub'));
  assert.equal((await h.tick(row, 'run_invalid')).exitCode, 1);
  h.db.exec('UPDATE assistant_watcher_state SET snapshot_json=NULL');
  h.sample(sample('v2', { ...healthyPull, reviews: null }));
  assert.equal((await h.tick(row, 'run_partial')).exitCode, 1);
  assert.equal(h.rows('assistant_watcher_state')[0].snapshot_revision, 0);
  assert.equal(h.rows('assistant_routine_ops').filter(r => r.action === 'tick').length, 0);
  assert.deepEqual(h.rows('assistant_inbox_items'), []);
});

test('dry run returns a revision-specific urgent preview without writes or Automations calls', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  await h.tick(row, 'run_baseline');
  h.sample(sample('v2', failingPull));
  const tables = ['assistant_watcher_state', 'assistant_inbox_items', 'assistant_watch_push_queue', 'assistant_routine_ops'];
  const before = tables.map(h.rows);
  const rpcCount = h.calls.length;
  const intent = cas(row);
  const job = unwrap(await h.call('routineDryStart', intent));
  assert.deepEqual(unwrap(await h.call('routineDryStart', intent)), job);
  await flush();
  const report = unwrap(await h.call('routineDryGet', { ...key(row), ...job }));
  assert.equal(report.state, 'done');
  assert.deepEqual(report.report.alerts.map(a => a.importance), ['normal', 'urgent', 'urgent']);
  assert.equal(h.calls.length, rpcCount);
  assert.deepEqual(tables.map(h.rows), before);
  assert.equal((await h.call('routineUpdate', { ...intent, patch: { name: 'reused' } })).code, 'CONFLICT');
  const changed = unwrap(await h.call('routineUpdate', { ...cas(row), patch: { name: 'new revision' } }));
  assert.equal((await h.call('routineDryGet', { ...key(changed), ...job })).code, 'CONFLICT');
});

test('aborting a CLI dry run cancels the job and frees the concurrency slot at once', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  const other = unwrap(await h.create({ ...spec, name: 'Second watch' }));
  const third = unwrap(await h.create({ ...spec, name: 'Third watch' }));
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  h.sample(async args => { started.resolve(); await gate.promise; return sample('v1')(args); });
  // The CLI owns its dry-run job; hold its collect open so the job stays running.
  const controller = new AbortController();
  const cli = h.runCli(['routine', 'dry-run', assistantId, row.routineId, '--json'], { signal: controller.signal });
  await started.promise;
  const second = unwrap(await h.call('routineDryStart', cas(other)));
  assert.equal((await h.call('routineDryStart', cas(third))).code, 'BUSY');
  controller.abort();
  const aborted = await cli;
  assert.notEqual(aborted.exitCode, 0, aborted.stdout);
  // dryCancel frees the slot immediately, while the suspended collect is still open.
  const restarted = unwrap(await h.call('routineDryStart', cas(third)));
  assert.ok(restarted.jobId);
  assert.equal(unwrap(await h.call('routineDryGet', { ...key(third), ...restarted })).state, 'running');
  gate.resolve();
  for (let i = 0; i < 20; i += 1) {
    await flush();
    if (unwrap(await h.call('routineDryGet', { ...key(third), ...restarted })).state === 'done'
      && unwrap(await h.call('routineDryGet', { ...key(other), ...second })).state === 'done') break;
  }
  assert.equal(unwrap(await h.call('routineDryGet', { ...key(other), ...second })).state, 'done');
  assert.equal(unwrap(await h.call('routineDryGet', { ...key(third), ...restarted })).state, 'done');
});

test('tick rollback keeps snapshot, receipt and inbox unchanged when urgent queue insertion fails', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  await h.tick(row, 'run_baseline');
  const previous = h.rows('assistant_watcher_state');
  h.sample(sample('v2', failingPull));
  h.db.exec(`CREATE TRIGGER fail_push BEFORE INSERT ON assistant_watch_push_queue
    BEGIN SELECT RAISE(ABORT, 'force rollback'); END`);
  assert.equal((await h.tick(row, 'run_recover')).exitCode, 1);
  assert.deepEqual(h.rows('assistant_watcher_state'), previous);
  assert.deepEqual(h.rows('assistant_inbox_items'), []);
  assert.deepEqual(h.rows('assistant_watch_push_queue'), []);
  assert.equal(h.rows('assistant_routine_ops').some(op => op.request_id === 'tick/run_recover'), false);
  h.db.exec('DROP TRIGGER fail_push');
  assert.equal((await h.tick(row, 'run_recover')).stdout, 'bb watch: 3 actionable changes\n');
});

test('routine contracts reject arbitrary script, role fields, mixed specs and unconfirmed deletes', () => {
  const row = { routineId: 'routine_' + 'a'.repeat(32), revision: 0 };
  const reject = (method, input) => assert.equal(assistantsRpc[method].input.safeParse(input).success, false);
  reject('routineCreate', { assistantId, requestId: rid(), spec: { ...spec, script: 'echo injected' } });
  reject('routineCreate', { assistantId, requestId: rid(), spec: { ...spec, kind: 'ritual', prompt: 'Summary' } });
  reject('routineUpdate', { ...cas(row), patch: { targetThreadId: 'thr_other' } });
  reject('routineAttach', { assistantId, requestId: rid(), target: { projectId, automationId: 'auto_ok', env: {} } });
  reject('routineDelete', { ...cas(row), confirm: false });
  assert.throws(() => watcherCommand('routine_$(echo injected)'), { code: 'INVALID_CONFIG' });
  assert.throws(() => watcherNodeScript('routine_$(echo injected)'), { code: 'INVALID_CONFIG' });
});

test('watcher execution keeps the legacy POSIX snapshot and uses an isolated node launcher on Windows', t => {
  const id = 'routine_' + 'a'.repeat(32);
  const posix = watcherExecution(id, 'linux');
  assert.equal(posix.interpreter, 'sh');
  assert.equal(posix.script, watcherCommand(id));
  const windows = watcherExecution(id, 'win32');
  assert.equal(windows.interpreter, 'node');
  assert.equal(windows.script, watcherNodeScript(id));
  assert.notEqual(windows.script, watcherCommand(id));

  const root = mkdtempSync(join(tmpdir(), 'pals-watch-launcher-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'fake-bb');
  const capture = join(root, 'argv.json');
  writeFileSync(cli, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(cli, 0o755);
  const script = join(root, 'watcher.js');
  writeFileSync(script, watcherNodeScript(id));
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, BB_CLI: cli, CAPTURE: capture, BB_PROJECT_ID: projectId,
      BB_AUTOMATION_ID: 'auto_test', BB_AUTOMATION_RUN_ID: 'run_test' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), ['pals', 'watch', 'run', id, '--project', projectId,
    '--automation', 'auto_test', '--run', 'run_test']);

  if (process.platform === 'win32') {
    const cmdDirectory = join(root, 'cmd bin');
    mkdirSync(cmdDirectory);
    const captureCmd = join(root, 'argv-cmd.json');
    const captureJs = join(root, 'capture-argv.js');
    writeFileSync(captureJs, `require('node:fs').writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));\n`);
    writeFileSync(join(cmdDirectory, 'cmd bb.cmd'), '@echo off\r\n"%NODE_EXE%" "' + captureJs + '" %*\r\n');
    const viaCmd = spawnSync(process.execPath, [script], {
      env: { ...process.env, PATH: '"' + cmdDirectory + '"' + delimiter + process.env.PATH, NODE_EXE: process.execPath,
        BB_CLI: 'cmd bb', CAPTURE: captureCmd, BB_PROJECT_ID: projectId,
        BB_AUTOMATION_ID: 'auto_test', BB_AUTOMATION_RUN_ID: 'run_test' },
      encoding: 'utf8',
    });
    assert.equal(viaCmd.status, 0, viaCmd.stderr);
    assert.deepEqual(JSON.parse(readFileSync(captureCmd, 'utf8')), ['pals', 'watch', 'run', id, '--project', projectId,
      '--automation', 'auto_test', '--run', 'run_test']);
  }
});

for (const [tag, path] of [['lib@2.0.0', 'lib@2.0.0'], ['pkg/v1.0.0', 'pkg%2Fv1.0.0']]) {
  test(`scheduled Watch persists release ${tag} and an independent merged PR in one tick`, async t => {
    const h = await fixture(t);
    const row = unwrap(await h.create());
    assert.equal((await h.tick(row, 'run_seed')).exitCode, 0);
    const releaseUrl = 'https://github.com/get-bb/bb/releases/tag/' + path;
    const pr = { ...healthyPull, state: 'MERGED', mergedAt: sampleAt };
    h.sample(args => JSON.stringify(args[0] === 'pr' ? pr : { tag, url: releaseUrl }));
    assert.equal((await h.tick(row, 'run_release')).stdout, 'bb watch: 2 actionable changes\n');
    const items = h.rows('assistant_inbox_items');
    assert.deepEqual(items.map(item => JSON.parse(item.source_ref_json).url).sort(), [pullUrl, releaseUrl].sort());
    assert.equal(h.rows('assistant_watcher_state')[0].snapshot_revision, 2);
    assert.equal(h.rows('assistant_routine_ops').filter(op => op.request_id === 'tick/run_release').length, 1);
    assert.equal((await h.tick(row, 'run_release')).exitCode, 0);
    assert.deepEqual(h.rows('assistant_inbox_items'), items);
  });
}

test('detachDeletedRoot cleans the stale ritual automation so a new root recreates it cleanly', async t => {
  const h = await fixture(t, { root: true });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  assert.equal(row.state, 'ready');
  const oldAutomation = h.records.get(row.automationId);
  h.thread.deletedAt = 500;
  const detached = await h.call('detachDeletedRoot', { id: assistantId });
  assert.equal(detached.ok, true, JSON.stringify(detached));
  // Confirmed cleanup: disabled then deleted, then the binding is cleared.
  assert.equal(oldAutomation.enabled, false);
  assert.ok(!h.records.has(row.automationId));
  const waiting = h.db.prepare('SELECT state,automation_id,external_fingerprint FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.deepEqual({ ...waiting }, { state: 'waiting_root', automation_id: null, external_fingerprint: null });

  const spawn = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await spawn(input);
    Object.assign(thread, { providerId: 'codex', environmentId: 'env_new_root' });
    return thread;
  };
  const started = await h.call('start', { id: assistantId, request: composerRequest });
  assert.ok(started.threadId, JSON.stringify(started));
  await flush();
  const recovered = unwrap(await h.call('routineGet', key(row)));
  assert.equal(recovered.state, 'ready');
  assert.notEqual(recovered.automationId, row.automationId);
  assert.equal(h.records.get(recovered.automationId).execution.targetThreadId, started.threadId);
  assert.equal(h.records.size, 1);
});

test('root loss survives a restart with the stale binding until the old automation is confirmed gone', async t => {
  const h = await fixture(t, { root: true });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  const oldAutomationId = row.automationId;
  // External delete keeps failing: the binding must be preserved, the automation at least disabled.
  h.overrides.automations_delete = () => { throw timeout(); };
  h.thread.deletedAt = 500;
  const detached = await h.call('detachDeletedRoot', { id: assistantId });
  assert.equal(detached.ok, true, JSON.stringify(detached));
  const stale = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.deepEqual({ ...stale }, { state: 'waiting_root', automation_id: oldAutomationId });
  const staleRecord = h.records.get(oldAutomationId);
  assert.equal(staleRecord.enabled, false);
  // Retry refuses to create a second Automation while the stale one is still bound.
  assert.equal((await h.call('routineRetry', { ...key(row), requestId: rid() })).code, 'ROUTINE_UNCERTAIN');
  h.reload();
  await flush();
  assert.equal(h.db.prepare('SELECT automation_id FROM assistant_routines WHERE id=?').get(row.routineId).automation_id, oldAutomationId);
  assert.ok(h.records.has(oldAutomationId));
  const spawn = h.threads.spawn;
  h.threads.spawn = async input => {
    const thread = await spawn(input);
    Object.assign(thread, { providerId: 'codex', environmentId: 'env_new_root' });
    return thread;
  };
  delete h.overrides.automations_delete;
  const started = await h.call('start', { id: assistantId, request: composerRequest });
  await flush();
  const recovered = unwrap(await h.call('routineGet', key(row)));
  assert.equal(recovered.state, 'ready');
  assert.notEqual(recovered.automationId, oldAutomationId);
  assert.equal(h.records.get(recovered.automationId).execution.targetThreadId, started.threadId);
  // Zero orphans: the old Automation was deleted before the replacement existed.
  assert.ok(!h.records.has(oldAutomationId));
  assert.equal(h.records.size, 1);
  const deleteAt = h.calls.reduce((last, c, i) =>
    (c.method === 'automations_delete' && c.input.automationId === oldAutomationId) ? i : last, -1);
  const createAt = h.calls.reduce((last, c, i) => c.method === 'automations_create' ? i : last, -1);
  assert.ok(deleteAt >= 0 && createAt > deleteAt);
});

test('concurrent root-loss reconciliation coalesces into a single cleanup', async t => {
  const h = await fixture(t, { root: true });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  assert.equal(row.state, 'ready');
  const oldAutomationId = row.automationId;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let pauses = 0, deletes = 0;
  h.overrides.automations_pause = async (input, fallback) => {
    pauses += 1;
    entered.resolve();
    await release.promise;
    return fallback(input);
  };
  h.overrides.automations_delete = async (input, fallback) => { deletes += 1; return fallback(input); };
  h.thread.deletedAt = 500;
  const hook = h.dispatchHooks.get('thread.delete_finalize');
  const decision = await hook({ threadId: h.thread.id, projectId: h.thread.projectId });
  assert.equal(decision.action, 'proceed');
  await entered.promise;
  // The retry-driven reconcile must await the in-flight cleanup instead of running a second one.
  const retried = h.call('routineRetry', { ...key(row), requestId: rid() });
  await flush();
  release.resolve();
  const result = await retried;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(pauses, 1);
  assert.equal(deletes, 1);
  assert.ok(!h.records.has(oldAutomationId));
  const stale = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.equal(stale.automation_id, null);
  assert.equal(stale.state, 'waiting_root');
});

test('a root detached during ritual creation keeps the row waiting_root for cleanup', async t => {
  const h = await fixture(t, { root: true });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  h.overrides.automations_resume = async (input, fallback) => {
    entered.resolve();
    await release.promise;
    return fallback(input);
  };
  const creating = h.create(ritual);
  await entered.promise;
  h.thread.deletedAt = 500;
  const decision = await h.dispatchHooks.get('thread.delete_finalize')({ threadId: h.thread.id, projectId: h.thread.projectId });
  assert.equal(decision.action, 'proceed');
  release.resolve();
  const created = await creating;
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.data.state, 'waiting_root');
  const stale = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(created.data.routineId);
  assert.equal(stale.state, 'waiting_root');
  assert.equal(stale.automation_id, created.data.automationId);
  const retried = await h.call('routineRetry', { ...key(created.data), requestId: rid() });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const afterCleanup = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(created.data.routineId);
  assert.deepEqual({ ...afterCleanup }, { state: 'waiting_root', automation_id: null });
  assert.ok(!h.records.has(created.data.automationId));
});

test('retry completes a pending non-create op before blocking on root-loss cleanup', async t => {
  const h = await fixture(t, { root: true });
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const row = unwrap(await h.create(ritual));
  assert.equal(row.state, 'ready');
  // The disable reaches the Automation but its reply is lost: the operation stays uncertain.
  h.overrides.automations_pause = async (input, fallback) => { await fallback(input); throw timeout(); };
  const requestId = rid();
  const failed = await h.call('routineSetEnabled', { ...cas(row, requestId), enabled: false });
  assert.equal(failed.ok, false);
  assert.equal(h.db.prepare("SELECT state FROM assistant_routine_ops WHERE request_id=?").get(requestId).state, 'uncertain');
  // Root loss moves the row to waiting_root with the binding still tracked.
  h.thread.deletedAt = 500;
  const detached = await h.call('detachDeletedRoot', { id: assistantId });
  assert.equal(detached.ok, true, JSON.stringify(detached));
  const waiting = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.equal(waiting.state, 'waiting_root');
  assert.equal(waiting.automation_id, row.automationId);
  // Retrying the same operation completes it instead of dying behind the root-loss guard.
  delete h.overrides.automations_pause;
  const retried = await h.call('routineRetry', { ...key(row), requestId });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(h.db.prepare("SELECT state FROM assistant_routine_ops WHERE request_id=?").get(requestId).state, 'done');
  assert.equal(retried.data.state, 'waiting_root');
  assert.equal(retried.data.automationId, null);
  const afterRetry = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.deepEqual({ ...afterRetry }, { state: 'waiting_root', automation_id: null });
  assert.ok(!h.records.has(row.automationId));
  assert.equal(h.calls.filter(call => call.method === 'automations_delete' && call.input.automationId === row.automationId).length, 1);
});

test('a failed create replay keeps waiting_root rows with a live binding inside reconcile scope', async t => {
  const h = await fixture(t);
  const ritual = { kind: 'ritual', projectId, name: 'Summary', trigger, enabled: true, prompt: 'Summarize updates.' };
  const requestId = rid();
  const row = unwrap(await h.create(ritual, requestId));
  assert.equal(row.state, 'waiting_root');
  // Simulate the root-loss race: the create op is still pending while the row keeps a stale binding.
  h.db.prepare("UPDATE assistant_routine_ops SET state='pending',result_json=NULL WHERE request_id=?").run(requestId);
  h.db.prepare("UPDATE assistant_routines SET automation_id='auto_stale',external_fingerprint='fp' WHERE id=?").run(row.routineId);
  const replayed = await h.call('routineCreate', { assistantId, requestId, spec: ritual });
  assert.equal(replayed.ok, false);
  assert.equal(replayed.code, 'ROUTINE_UNCERTAIN');
  const stale = h.db.prepare('SELECT state,automation_id FROM assistant_routines WHERE id=?').get(row.routineId);
  assert.equal(stale.state, 'waiting_root');
  assert.equal(stale.automation_id, 'auto_stale');
});
