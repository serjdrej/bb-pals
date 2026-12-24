import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pruneOperationalTables } from '../decision-log.ts';
import { writeInboxItem } from '../inbox-service.ts';
import { assistantsRpc } from '../rpc.ts';
import { collect, compare, parseSnapshot } from '../watcher-engine.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { autonomyFixture, flush, harness, makeThread } from './server-fixture.mjs';

const projectId = 'proj_test';
const trigger = { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Moscow' };
const watch = { version: 1, releases: ['get-bb/bb'], pulls: [{ repo: 'get-bb/bb', number: 1 }] };
const watcherSpec = { name: 'Daily GitHub watch', projectId, kind: 'watcher', trigger, enabled: true, watchConfig: watch };
const ritual = { kind: 'ritual', projectId, name: 'Report', trigger, enabled: true, prompt: 'Summarize updates.' };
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
const day = 86_400_000;
const pauseKeys = ['activeAutonomousCount', 'epoch', 'paused', 'pausedAt', 'revision', 'routines'];
const healthKeys = ['checkedAt', 'healthyCount', 'issues', 'uncheckedCount'];

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function parseTool(output) {
  return typeof output === 'string' ? JSON.parse(output) : JSON.parse(output.content[0].text);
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

function withoutResolvedDirectory(a) {
  if (a.execution.mode !== 'script') return a;
  const { resolvedWorkingDirectory, ...execution } = a.execution;
  return { ...a, execution };
}

async function fixture(t, { root = false } = {}) {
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
      if (input.agent) Object.assign(value.execution, input.agent);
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
  const thread = makeThread('thr_root', { providerId: 'codex', environmentId: 'env_root' });
  const h = harness(t, {
    rows: root ? [thread] : [],
    metadata: root ? new Map([[thread.id, { kind: 'assistant-root', assistantId }]]) : new Map(),
    rpcReplies: replies,
    sdk: {
      projects: { list: async () => [{ id: projectId }] },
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
  const create = (routineSpec = watcherSpec, requestId = rid()) => h.call('routineCreate', { assistantId, requestId, spec: routineSpec });
  async function tick(row, id, ctx) {
    running.set(id, { ...position({ automationId: row.automationId }), id, trigger: 'schedule' });
    return h.runCli(['watch', 'run', row.routineId, '--project', row.projectId,
      '--automation', row.automationId, '--run', id], ctx);
  }
  return { ...h, calls, records, running, overrides, rpcReplies: replies, create, tick, thread, sample: runner => { github = runner; } };
}

function addLaunch(h, threadId, index) {
  const id = rid();
  h.db.prepare(`INSERT INTO assistant_work_launches(request_id,assistant_id,kind,project_id,request_hash,state,
    thread_id,observe_state,settled_at,autonomy_level,created_at,updated_at)
    VALUES (?,?,'launched-thread','proj_test',?,'linked',?,'working',NULL,'L2',?,?)`)
    .run(id, assistantId, 'hash-' + index, threadId, Date.now(), Date.now());
}

test('S1-1 pauseGet stays available when thread listing fails and keeps the legacy shape', async t => {
  const h = await autonomyFixture(t);
  const started = await h.invokeTool('bb_pals_autonomy_launch', h.task);
  assert.ok(started.threadId);
  h.threads.list = async () => { throw Error('offline'); };
  const legacy = unwrap(await h.call('pauseGet', {}));
  assert.deepEqual(Object.keys(legacy).sort(), pauseKeys);
  assert.equal(typeof legacy.revision, 'number');
  const detail = unwrap(await h.call('pauseGet', { detail: true }));
  assert.equal(detail.activeCountUnavailable, true);
  assert.equal(detail.revision, legacy.revision);
  const paused = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: detail.revision, paused: true, stopRunning: true }));
  assert.equal(paused.paused, true);
  assert.equal(paused.stopFailures[0].code, 'unavailable');
});

test('S1-1 second batch failure reports a lower bound and local read failure is UNAVAILABLE', async t => {
  const h = await autonomyFixture(t);
  await h.call('save', profileInput);
  for (let i = 0; i < 201; i++) {
    const thread = makeThread('thr_batch_' + i, { status: 'active' });
    h.rows.push(thread);
    addLaunch(h, thread.id, i);
  }
  const original = h.threads.list.bind(h.threads);
  h.threads.list = async args => {
    if (args.threadIds?.includes('thr_batch_200')) throw Error('offline');
    return original(args);
  };
  const detail = unwrap(await h.call('pauseGet', { detail: true }));
  assert.equal(detail.activeCountUnavailable, true);
  assert.ok(detail.activeAutonomousCount >= 1);
  assert.ok(detail.activeAutonomousCount < 201);
  h.db.exec('DROP TABLE assistant_global_state');
  const failed = await h.call('pauseGet', {});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'UNAVAILABLE');
  assert.equal(failed.currentRevision, undefined);
});

test('S1-1 pending stop failures survive reads, restart and pause without stopRunning', async t => {
  const h = await autonomyFixture(t);
  const started = await h.invokeTool('bb_pals_autonomy_launch', h.task);
  h.threads.stop = async () => ({ ok: false });
  const first = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  assert.equal(first.stopFailures[0].threadId, started.threadId);
  const read = unwrap(await h.call('pauseGet', { detail: true }));
  assert.equal(read.pendingStopFailures[0].threadId, started.threadId);
  assert.equal('pendingStopFailures' in unwrap(await h.call('pauseGet', {})), false);
  const keep = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: read.revision, paused: true, stopRunning: false }));
  assert.equal(keep.epoch, first.epoch);
  h.reload();
  const restarted = unwrap(await h.call('pauseGet', { detail: true }));
  assert.equal(restarted.pendingStopFailures[0].threadId, started.threadId);
  const replayId = rid();
  h.threads.stop = async ({ threadId }) => {
    h.rows.find(row => row.id === threadId).status = 'idle';
    return { ok: true };
  };
  const retry = { requestId: replayId, expectedRevision: restarted.revision, paused: true, stopRunning: true };
  const stopped = unwrap(await h.call('pauseSet', retry));
  assert.deepEqual(unwrap(await h.call('pauseSet', retry)), stopped);
  assert.equal(stopped.epoch, first.epoch);
  assert.deepEqual(unwrap(await h.call('pauseGet', { detail: true })).pendingStopFailures, []);
});

test('S1-1 retry with a new requestId re-stops without bumping epoch and ack clears failures', async t => {
  const h = await autonomyFixture(t);
  const started = await h.invokeTool('bb_pals_autonomy_launch', h.task);
  h.threads.stop = async () => ({ ok: false });
  const first = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  const again = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: first.revision, paused: true, stopRunning: true }));
  assert.equal(again.epoch, first.epoch);
  assert.equal(again.stopFailures[0].threadId, started.threadId);
  assert.equal((await h.call('pauseSet', { requestId: rid(), expectedRevision: first.revision, paused: true, stopRunning: true },
    { kind: 'plugin', pluginId: 'foreign' })).code, 'FORBIDDEN');
  const acked = unwrap(await h.call('pauseAckStopFailures', { epoch: again.epoch, expectedRevision: again.revision }));
  assert.deepEqual(acked, { acknowledged: true });
  assert.deepEqual(unwrap(await h.call('pauseGet', { detail: true })).pendingStopFailures, []);
  const stale = await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: false });
  assert.equal(stale.code, 'CONFLICT');
  assert.equal(stale.currentRevision, again.revision);
});

test('S1-1 EmergencyPausePill keeps the trigger enabled and offers Retry after a failed load', async () => {
  const req = createRequire(process.cwd() + '/package.json');
  const ts = req('typescript'), React = req('react');
  const { renderToStaticMarkup } = req('react-dom/server');
  const source = readFileSync('components/EmergencyPausePill.tsx', 'utf8');
  const js = ts.transpileModule(source, { fileName: 'EmergencyPausePill.tsx', compilerOptions: {
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  const wrap = ({ children }) => children;
  let data = { ok: false, code: 'UNAVAILABLE' };
  const mocks = {
    '@get-bb/plugin-sdk/app': { useRpc: () => ({}), useBbNavigate: () => ({}), experimental_useRpcQuery: () => ({ data, refetch: async () => {}, isFetching: false }) },
    '../rpc.ts': {}, '../ui-logic.ts': {}, '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false },
    './LocaleContext.tsx': { useLocale: () => ({ t: key => key }) }, './PanelUi.tsx': { PanelIcon: () => null },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  };
  const exports = {};
  new Function('require', 'exports', js)(name => mocks[name] ?? req(name), exports);
  const render = () => renderToStaticMarkup(React.createElement(exports.EmergencyPausePill));
  const failed = render();
  assert.doesNotMatch(failed, /disabled=""/);
  assert.match(failed, /pauseLoadFailed/);
  assert.match(failed, /retry/);
  assert.doesNotMatch(failed, /loadingAutonomy/);
  data = { ok: true, data: { paused: false, revision: 0, epoch: 0, pausedAt: null, activeAutonomousCount: 1,
    routines: [], activeCountUnavailable: true, pendingStopFailures: [] } };
  const unavailable = render();
  assert.doesNotMatch(unavailable, /disabled=""/);
  assert.match(unavailable, /activateEmergencyPause/);
  assert.match(unavailable, /activeCountUnavailable/);
});

test('S1-2 inbox search is literal, Cyrillic-insensitive and bound to the cursor', async t => {
  const h = harness(t, { legacy: true });
  await h.call('save', profileInput);
  const write = (key, title, at, extra = {}) => writeInboxItem(h.db, {
    assistantId, source: 'watch', kind: 'event', key, title, evidence: extra.evidence ?? 'evidence',
    recommendation: extra.recommendation, importance: 'normal',
  }, at).item;
  for (let i = 0; i < 30; i++) write('page-' + i, 'Page ' + i, 1000 + i);
  const hidden = write('hidden', 'Needle card', 1);
  write('cyr', 'Релиз готов', 2);
  write('pct', '100% done', 3);
  write('und', 'a_b card', 4);
  const first = unwrap(await h.call('inboxList', { status: 'open', limit: 30, search: 'needle' }));
  assert.deepEqual(first.items.map(item => item.id), [hidden.id]);
  const cyr = unwrap(await h.call('inboxList', { status: 'open', search: 'релиз' }));
  assert.equal(cyr.items[0].title, 'Релиз готов');
  const pct = unwrap(await h.call('inboxList', { status: 'open', search: '%' }));
  assert.deepEqual(pct.items.map(item => item.title), ['100% done']);
  const und = unwrap(await h.call('inboxList', { status: 'open', search: '_' }));
  assert.deepEqual(und.items.map(item => item.title), ['a_b card']);
  const page = unwrap(await h.call('inboxList', { status: 'open', limit: 30 }));
  assert.ok(page.nextCursor);
  const mismatch = await h.call('inboxList', { status: 'open', limit: 30, cursor: page.nextCursor, search: 'needle' });
  assert.equal(mismatch.code, 'INVALID_CONFIG');
  const same = [write('same-a', 'Same A', 50), write('same-b', 'Same B', 50), write('same-c', 'Same C', 50)];
  for (const item of same) h.db.prepare('UPDATE assistant_inbox_items SET updated_at=50 WHERE id=?').run(item.id);
  const tied = unwrap(await h.call('inboxList', { status: 'open', search: 'Same', limit: 2 }));
  assert.equal(tied.items.length, 2);
  assert.ok(tied.nextCursor);
  const rest = unwrap(await h.call('inboxList', { status: 'open', search: 'Same', limit: 2, cursor: tied.nextCursor }));
  assert.equal(rest.items.length, 1);
});

test('S1-2 CLI inbox list pages with --cursor and --search', async t => {
  const h = harness(t, { legacy: true, locale: 'en' });
  await h.call('save', profileInput);
  for (let i = 0; i < 3; i++) writeInboxItem(h.db, {
    assistantId, source: 'watch', kind: 'event', key: 'cli-' + i, title: 'Find ' + i, evidence: 'e',
  }, 10 + i);
  const parse = result => { assert.equal(result.exitCode, 0, result.stdout + result.stderr); return JSON.parse(result.stdout); };
  const page = parse(await h.runCli(['inbox', 'list', assistantId, '--search', 'Find', '--limit', '2', '--json'], {}));
  assert.equal(page.items.length, 2);
  assert.ok(page.nextCursor);
  const rest = parse(await h.runCli(['inbox', 'list', assistantId, '--search', 'Find', '--limit', '2', '--cursor', page.nextCursor, '--json'], {}));
  assert.equal(rest.items.length, 1);
  assert.equal(rest.nextCursor, null);
});

test('S1-2 confirmed bulk resolve closes only the snapshot and rejects drift', async t => {
  const h = harness(t, { legacy: true });
  await h.call('save', profileInput);
  const write = key => writeInboxItem(h.db, {
    assistantId, source: 'watch', kind: 'event', key, title: key, evidence: 'x', importance: 'normal',
  }, Date.now()).item;
  const first = write('one');
  const second = write('two');
  const items = [first, second].map(item => ({ itemId: item.id, expectedRevision: item.revision }));
  const extra = write('three');
  const closed = unwrap(await h.call('inboxBulkResolve', { includeUrgent: false, items }));
  assert.equal(closed.resolvedCount, 2);
  assert.equal(unwrap(await h.call('inboxGet', { itemId: extra.id })).status, 'open');
  const again = await h.call('inboxBulkResolve', { items });
  assert.equal(again.code, 'SELECTION_MISMATCH');
  assert.equal(again.reason, 'selection_changed');
  const open = write('four');
  h.db.prepare("UPDATE assistant_inbox_items SET importance='urgent', revision=revision+1 WHERE id=?").run(open.id);
  const urgent = await h.call('inboxBulkResolve', { items: [{ itemId: open.id, expectedRevision: open.revision }] });
  assert.equal(urgent.code, 'SELECTION_MISMATCH');
  assert.equal(unwrap(await h.call('inboxGet', { itemId: open.id })).status, 'open');
  assert.equal(assistantsRpc.inboxBulkResolve.input.safeParse({ items: Array.from({ length: 201 }, (_, i) => ({ itemId: 'i' + i, expectedRevision: 0 })) }).success, false);
});

test('S1-3 cold start is unchecked and Today agrees with routineGet after an external edit', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const cold = unwrap(await h.call('todayGet', {}));
  assert.equal(cold.routinesHealth.healthyCount, 0);
  assert.ok(cold.routinesHealth.uncheckedCount >= 1);
  assert.deepEqual(Object.keys(cold.routinesHealth).sort(), healthKeys);
  h.records.get(row.automationId).execution.model = 'new-model';
  const details = unwrap(await h.call('routineGet', key(row)));
  assert.equal(details.health, 'CONFLICT');
  assert.equal('check' in details, false);
  const health = unwrap(await h.call('todayRefreshRoutines', {}));
  assert.equal(health.healthyCount, 0);
  assert.equal(health.issues.some(issue => issue.routineId === row.routineId && issue.problem === 'uncertain'), true);
  const detailed = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(detailed.checks.find(check => check.routineId === row.routineId).configAligned, 'conflict');
  const ctx = { threadId: h.thread.id, projectId: h.thread.projectId, signal: new AbortController().signal };
  const status = parseTool(await h.invoke('bb_pals_self_status', {}, ctx));
  assert.equal(status.routines.find(item => item.id === row.routineId).health, 'CONFLICT');
});

test('S1-3 planned pause stays healthy-ineligible without becoming a conflict, connection loss is unavailable', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  unwrap(await h.call('todayRefreshRoutines', {}));
  unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  const paused = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  const check = paused.checks.find(item => item.routineId === row.routineId);
  assert.equal(check.configAligned, 'healthy');
  assert.equal(paused.healthyCount, 0);
  unwrap(await h.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  unwrap(await h.call('pauseResumeRoutines', { epoch: 1, routineIds: [row.routineId], requestId: rid() }));
  h.records.get(row.automationId).enabled = false;
  const externalPause = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(externalPause.checks.find(item => item.routineId === row.routineId).configAligned, 'conflict');
  h.rpcReplies['automations/automations_list'] = async () => { throw http(503); };
  const lost = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(lost.checks.find(item => item.routineId === row.routineId).configAligned, 'unavailable');
  assert.equal(lost.issues.find(item => item.routineId === row.routineId).problem, 'unavailable');
});

test('S1-3 refresh uses one routine scan and records quiet versus stale ticks', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create());
  let perRoutine = 0;
  const original = h.db.prepare.bind(h.db);
  h.db.prepare = sql => {
    if (/FROM assistant_routines WHERE id\s*=/i.test(sql)) perRoutine++;
    return original(sql);
  };
  unwrap(await h.call('todayRefreshRoutines', {}));
  unwrap(await h.call('todayGet', { detail: true }));
  h.db.prepare = original;
  assert.equal(perRoutine, 0);
  assert.equal((await h.tick(row, 'run_base', {})).exitCode, 0);
  const first = await h.tick(row, 'run_quiet', {});
  assert.equal(first.exitCode, 0, first.stdout + first.stderr);
  assert.equal(h.db.prepare('SELECT last_tick_kind AS kind FROM assistant_routines WHERE id=?').get(row.routineId).kind, 'quiet');
  unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  const stale = await h.tick(row, 'run_stale', {});
  assert.equal(stale.exitCode, 0, stale.stdout + stale.stderr);
  assert.equal(h.db.prepare('SELECT last_tick_kind AS kind FROM assistant_routines WHERE id=?').get(row.routineId).kind, 'stale');
});

test('S1-4 reasoning-only drift offers sync and mixed conflicts keep prompt and schedule', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  h.threads.defaultExecutionOptions = async () => ({
    model: 'model-from-root', reasoningLevel: 'low', serviceTier: 'fast', permissionMode: 'accept-edits',
  });
  const reasoning = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(reasoning.check.executionDrift, true);
  assert.ok(reasoning.actions.includes('sync'));
  h.threads.defaultExecutionOptions = async () => ({
    model: 'model-from-root', reasoningLevel: 'high', permissionMode: 'accept-edits',
  });
  const tier = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(tier.check.executionDrift, true);
  const ext = h.records.get(row.automationId);
  ext.trigger = { ...trigger, cron: '0 13 * * *' };
  ext.execution.prompt = 'New external instruction';
  const before = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  unwrap(await h.call('routineSyncExecution', cas(before)));
  const after = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(ext.execution.prompt, 'New external instruction');
  assert.equal(ext.trigger.cron, '0 13 * * *');
  assert.equal(ext.execution.permissionMode, 'accept-edits');
  assert.equal(after.health, 'CONFLICT');
  assert.ok(after.check.changedFields.includes('trigger'));
  assert.ok(after.check.changedFields.includes('prompt'));
  const stale = await h.call('routineReconcile', { ...cas(after), expectedExternalVersion: 'stale-version',
    action: 'restore_local', field: 'prompt', confirm: true });
  assert.equal(stale.code, 'CONFLICT');
});

test('S1-4 conflicted watcher has no detach action and detach_local leaves Automations untouched', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  h.records.get(row.automationId).name = 'Manually renamed';
  const actual = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(actual.health, 'CONFLICT');
  assert.equal(actual.actions.includes('detach'), false);
  assert.equal((await h.call('routineDetach', cas(actual))).code, 'CONFLICT');
  const detached = unwrap(await h.call('routineReconcile', { ...cas(actual),
    expectedExternalVersion: actual.check.externalVersion, action: 'detach_local', confirm: true }));
  assert.equal(detached.state, 'detached');
  assert.equal(h.records.get(row.automationId).name, 'Manually renamed');
  assert.equal(h.records.has(row.automationId), true);
});

test('S1-5 rootless watcher resumes, lost enable ACK recovers, deleted snapshots disappear', async t => {
  const pausedThenOff = async root => {
    const h = await fixture(t, { root });
    const row = unwrap(await h.create());
    const ext = h.records.get(row.automationId);
    unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
    unwrap(await h.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
    const resume = async (requestId = rid()) => unwrap(await h.call('pauseResumeRoutines', {
      epoch: 1, routineIds: [row.routineId], requestId,
    })).items[0].status;
    return { h, row, ext, resume };
  };
  const rootless = await pausedThenOff(false);
  assert.equal(await rootless.resume(), 'resumed');
  assert.equal(rootless.ext.enabled, true);
  const rooted = await pausedThenOff(true);
  rooted.h.overrides.automations_resume = (input, ok) => { ok(input); throw timeout(); };
  assert.equal(await rooted.resume(), 'failed');
  assert.equal(rooted.ext.enabled, true);
  delete rooted.h.overrides.automations_resume;
  rooted.h.reload();
  assert.equal(await rooted.resume(), 'resumed');
  const tick = await rooted.h.tick(rooted.row, 'run_probe', {});
  assert.equal(tick.exitCode, 0, tick.stdout + tick.stderr);
  const deleted = await pausedThenOff(true);
  const live = unwrap(await deleted.h.call('routineGet', key(deleted.row)));
  unwrap(await deleted.h.call('routineDelete', { ...cas(live), confirm: true }));
  const snapshot = unwrap(await deleted.h.call('todayGet', {}));
  assert.equal(snapshot.pause.unresumedCount, 0);
  assert.equal(snapshot.pause.routines.length, 0);
  assert.equal(await deleted.resume(), 'missing');
});

test('S1-5 concurrent seed activation creates one routine and 15-day replay still succeeds', async t => {
  const h = await fixture(t, { root: true });
  const seedId = rid();
  const { projectId: _project, enabled: _enabled, ...definition } = ritual;
  h.db.prepare('INSERT INTO assistant_routine_seeds VALUES(?,?,?,1,1,1)').run(seedId, assistantId, JSON.stringify(definition));
  const input = { assistantId, seedId, expectedRevision: 1, requestId: rid(), spec: ritual };
  const results = await Promise.all([input, { ...input, requestId: rid() }].map(q => h.call('routineSeedActivate', q)));
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.code === 'CONFLICT').length, 1);
  assert.equal(h.records.size, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM assistant_routines').get().n, 1);
  pruneOperationalTables(h.db, Date.now() + 15 * day);
  assert.equal(unwrap(await h.call('routineSeedActivate', input)).routineId, results.find(result => result.ok).data.routineId);
  pruneOperationalTables(h.db, Date.now() + 31 * day);
  const replay = await h.call('routineSeedActivate', input);
  assert.equal(replay.ok, false);
  assert.equal(h.records.size, 1);
});

test('S1-6 watcher v2 uses collect start, boundary seconds, urgent first signals and sibling abort', async () => {
  const repo = 'owner/repo';
  const config = { version: 2, releases: [], tags: [], pulls: [], branches: [], repoPulls: [repo] };
  const stamp = sec => new Date(Date.UTC(2026, 0, 1, 0, 0, sec));
  const pr = { number: 1, url: 'https://github.com/owner/repo/pull/1', state: 'OPEN', headRefOid: 'a'.repeat(40),
    createdAt: stamp(5).toISOString(), updatedAt: stamp(5).toISOString(), closedAt: null, mergedAt: null };
  let clock = 3;
  const sampleAtClock = async nodes => {
    const value = await collect(config, async () => {
      clock = 8;
      return JSON.stringify({ data: { repository: { pullRequests: { nodes } } } });
    }, { now: () => stamp(clock) });
    return parseSnapshot(JSON.stringify(value));
  };
  clock = 3;
  const base = await sampleAtClock([]);
  assert.equal(base.checkedAt, stamp(3).toISOString());
  clock = 8;
  const next = await sampleAtClock([pr]);
  assert.equal(compare(base, next)[0].event.kind, 'pr_opened');
  const boundary = { ...pr, createdAt: stamp(3).toISOString() };
  clock = 9;
  const atBoundary = await sampleAtClock([boundary]);
  assert.equal(compare(base, atBoundary)[0].event.kind, 'pr_opened');
  const old = { ...pr, number: 2, url: 'https://github.com/owner/repo/pull/2', createdAt: stamp(1).toISOString() };
  clock = 10;
  const returning = await sampleAtClock([old]);
  assert.deepEqual(compare(base, returning), []);
  const failing = { ...pr, statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', conclusion: 'FAILURE', name: 'build' }] } },
    reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', id: 'review-1' }] };
  clock = 11;
  const urgent = await sampleAtClock([failing]);
  assert.deepEqual(compare(base, urgent).map(item => item.event.kind).sort(), ['changes_requested', 'ci_failed', 'pr_opened']);
  clock = 12;
  const repeat = await sampleAtClock([failing]);
  assert.deepEqual(compare(urgent, repeat), []);
  let pendingSignal, siblingSettled = false;
  await assert.rejects(collect({ ...config, repoPulls: [repo, 'owner/other'] }, async (args, { signal }) => {
    if (args.includes('name=repo')) throw Error('offline');
    pendingSignal = signal;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    siblingSettled = true;
    return JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } });
  }, { now: () => stamp(1) }), error => error.code === 'GITHUB');
  assert.equal(pendingSignal.aborted, true);
  assert.equal(siblingSettled, true);
});

test('S1-7 stale save after delete is NOT_FOUND, expired snooze is visible without writes, startup failure is not archive', async t => {
  const h = await fixture(t);
  unwrap(await h.call('deleteProfile', { id: assistantId, expectedProfileRevision: 0, confirm: true }));
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM assistant_profiles').get().n, 0);
  await assert.rejects(h.call('save', { ...profileInput, name: 'stale', mode: 'update',
    expectedProfileRevision: 0, expectedInstructionsRevision: 0 }), { code: 'NOT_FOUND' });
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM assistant_profiles').get().n, 0);

  const live = await fixture(t, { root: true });
  const ctx = { threadId: live.thread.id, projectId: live.thread.projectId, signal: new AbortController().signal };
  const title = 'expired-probe-123';
  const upserted = parseTool(await live.invoke('bb_pals_inbox_upsert', { key: 'test', title, evidence: 'evidence', importance: 'urgent' }, ctx));
  const itemId = upserted.itemId;
  const item = unwrap(await live.call('inboxGet', { itemId }));
  unwrap(await live.call('inboxSetState', { itemId, expectedRevision: item.revision, action: 'snooze', until: Date.now() + 10000 }));
  live.db.prepare('UPDATE assistant_inbox_items SET snoozed_until=? WHERE id=?').run(Date.now() - 1, itemId);
  const before = live.db.prepare('SELECT status, revision, snoozed_until FROM assistant_inbox_items WHERE id=?').get(itemId);
  assert.ok(unwrap(await live.call('todayGet')).urgent.items.some(row => row.itemId === itemId));
  const inbox = parseTool(await live.invoke('bb_pals_inbox_list', { status: 'open' }, ctx));
  assert.equal(inbox.totalOpenCount, 1);
  assert.equal(inbox.items[0].status, 'open');
  assert.equal(live.mention.resolve(assistantId).context.includes(title), true);
  assert.deepEqual({ ...live.db.prepare('SELECT status, revision, snoozed_until FROM assistant_inbox_items WHERE id=?').get(itemId) }, { ...before });

  const startup = await fixture(t, { root: true });
  const original = startup.threads.list;
  startup.threads.list = async () => { throw new Error('SDK unavailable'); };
  startup.reload();
  await flush();
  const team = unwrap(await startup.call('todayGet', {}));
  assert.equal(team.team.length, 1);
  assert.equal(startup.db.prepare('SELECT archived_at FROM assistant_profiles WHERE id=?').get(assistantId).archived_at, null);
  startup.threads.list = original;
  await startup.call('list');
  assert.equal(unwrap(await startup.call('todayGet', {})).team.length, 1);
});

test('S1-8 unused diagnostics stay clean and legacy reads omit Wave 1 fields', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const pause = unwrap(await h.call('pauseGet', {}));
  const today = unwrap(await h.call('todayGet', {}));
  const view = unwrap(await h.call('routineGet', key(row)));
  const listed = unwrap(await h.call('routineList', { assistantId }));
  assert.deepEqual(Object.keys(pause).sort(), pauseKeys);
  assert.deepEqual(Object.keys(today.routinesHealth).sort(), healthKeys);
  assert.equal('activeCountUnavailable' in today.pause, false);
  assert.equal('check' in view, false);
  assert.equal('check' in listed[0], false);
  const detailed = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(detailed.check.routineId, row.routineId);
});
