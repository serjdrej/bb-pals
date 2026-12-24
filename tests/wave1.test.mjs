import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hashDto } from '../assistant-storage.ts';
import { pruneOperationalTables } from '../decision-log.ts';
import { writeInboxItem } from '../inbox-service.ts';
import { rpcFailureText } from '../i18n.ts';
import { bindingDigest } from '../pause-service.ts';
import { assistantsRpc } from '../rpc.ts';
import { storageMigrations } from '../storage-migrations.ts';
import { collect, compare, parseSnapshot } from '../watcher-engine.ts';
import { assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { autonomyFixture, flush, harness, makeThread, migrate } from './server-fixture.mjs';
import { DatabaseSync } from 'node:sqlite';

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
  const ackView = unwrap(await h.call('pauseGet', { detail: true }));
  const acked = unwrap(await h.call('pauseAckStopFailures', { epoch: ackView.epoch, expectedRevision: ackView.revision,
    expectedStopFailuresRevision: ackView.stopFailuresRevision }));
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
    '../rpc.ts': {}, '../ui-logic.ts': { compactPanel: () => false }, '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false, usePanelWidth: () => 1200 },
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

  const bulk = harness(t, { legacy: true });
  await bulk.call('save', profileInput);
  const many = Array.from({ length: 200 }, (_, i) => writeInboxItem(bulk.db, {
    assistantId, source: 'watch', kind: 'event', key: 'bulk-' + i, title: 'Bulk ' + i, evidence: 'x', importance: 'normal',
  }, 1000 + i).item);
  const snapshot = many.map(item => ({ itemId: item.id, expectedRevision: item.revision }));
  for (const sel of [[], [...snapshot, snapshot[0]], [snapshot[0], snapshot[0]]])
    assert.equal(assistantsRpc.inboxBulkResolve.input.safeParse({ items: sel }).success, false);
  const legacy = await bulk.call('inboxBulkResolve', { limit: 200 });
  assert.equal(legacy.reason, 'selection_required');
  const snoozed = writeInboxItem(bulk.db, {
    assistantId, source: 'watch', kind: 'event', key: 'bulk-snooze', title: 'Snoozed', evidence: 'x', importance: 'normal',
  }, 2000).item;
  unwrap(await bulk.call('inboxSetState', { itemId: snoozed.id, expectedRevision: snoozed.revision, action: 'snooze', until: Date.now() + 60_000 }));
  bulk.db.prepare('UPDATE assistant_inbox_items SET snoozed_until=? WHERE id=?').run(Date.now() - 1, snoozed.id);
  const beforeSnooze = bulk.db.prepare('SELECT status, revision, snoozed_until FROM assistant_inbox_items WHERE id=?').get(snoozed.id);
  assert.equal((await bulk.call('inboxBulkResolve', { limit: 200 })).reason, 'selection_required');
  assert.deepEqual({ ...bulk.db.prepare('SELECT status, revision, snoozed_until FROM assistant_inbox_items WHERE id=?').get(snoozed.id) }, { ...beforeSnooze });
  const drifted = structuredClone(snapshot);
  drifted.at(-1).expectedRevision++;
  assert.equal((await bulk.call('inboxBulkResolve', { items: drifted })).code, 'SELECTION_MISMATCH');
  assert.equal((await bulk.call('inboxBulkResolve', { items: [{ itemId: 'missing', expectedRevision: 0 }] })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET status='resolved' WHERE id=?").run(many[0].id);
  assert.equal((await bulk.call('inboxBulkResolve', { items: snapshot })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET status='open' WHERE id=?").run(many[0].id);
  bulk.db.prepare("UPDATE assistant_inbox_items SET importance='urgent', revision=revision+1 WHERE id=?").run(many[1].id);
  assert.equal((await bulk.call('inboxBulkResolve', { items: snapshot })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET importance='normal', revision=? WHERE id=?").run(many[1].revision, many[1].id);
  assert.equal(unwrap(await bulk.call('inboxBulkResolve', { items: snapshot })).resolvedCount, 200);
  assert.equal((await bulk.call('inboxBulkResolve', { items: snapshot })).code, 'SELECTION_MISMATCH');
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
  const stamp = (sec, ms = 0) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec, ms));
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
  const sampleFractional = async nodes => {
    const value = await collect(config, async () => {
      clock = 8;
      return JSON.stringify({ data: { repository: { pullRequests: { nodes } } } });
    }, { now: () => stamp(3, 250) });
    return parseSnapshot(JSON.stringify(value));
  };
  const fractionalBase = await sampleFractional([]);
  assert.equal(fractionalBase.checkedAt, stamp(3, 250).toISOString());
  const sameSecond = { ...pr, createdAt: stamp(3).toISOString() };
  const fractionalNext = await sampleAtClock([sameSecond]);
  assert.equal(compare(fractionalBase, fractionalNext)[0].event.kind, 'pr_opened');
  assert.deepEqual(compare(fractionalNext, await sampleAtClock([sameSecond])), []);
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

test('F1 upgrade keeps the v1.0.1 seven-field binding digest', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await h.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  const live = h.db.prepare(`SELECT id AS routineId, assistant_id AS assistantId, project_id AS projectId,
    automation_id AS automationId, revision, external_fingerprint AS fingerprint, state FROM assistant_routines WHERE id=?`)
    .get(row.routineId);
  const digest = hashDto({ routineId: live.routineId, assistantId: live.assistantId, projectId: live.projectId,
    automationId: live.automationId, revision: live.revision, fingerprint: live.fingerprint, state: live.state });
  assert.equal(bindingDigest(live), digest);
  h.db.prepare('UPDATE assistant_pause_routines SET binding_digest=? WHERE routine_id=?').run(digest, row.routineId);
  const resumed = unwrap(await h.call('pauseResumeRoutines', { epoch: 1, routineIds: [row.routineId], requestId: rid() }));
  assert.equal(resumed.items[0].status, 'resumed');
  assert.equal(h.records.get(row.automationId).enabled, true);

  const drifted = await fixture(t, { root: true });
  const other = unwrap(await drifted.create(ritual));
  unwrap(await drifted.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await drifted.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  drifted.db.prepare('UPDATE assistant_routines SET revision=revision+1 WHERE id=?').run(other.routineId);
  const changed = unwrap(await drifted.call('pauseResumeRoutines', { epoch: 1, routineIds: [other.routineId], requestId: rid() }));
  assert.equal(changed.items[0].status, 'changed');
  assert.equal(drifted.records.get(other.automationId).enabled, false);
});

test('F2 tampered watcher or ritual recipient before pause cannot resume', async t => {
  const watcher = await fixture(t);
  const watch = unwrap(await watcher.create());
  watcher.records.get(watch.automationId).execution.script = 'echo tampered';
  unwrap(await watcher.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await watcher.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  assert.equal(unwrap(await watcher.call('pauseResumeRoutines', {
    epoch: 1, routineIds: [watch.routineId], requestId: rid() })).items[0].status, 'changed');
  assert.equal(watcher.records.get(watch.automationId).enabled, false);

  const ritualFix = await fixture(t, { root: true });
  const ritualRow = unwrap(await ritualFix.create(ritual));
  ritualFix.records.get(ritualRow.automationId).execution.targetThreadId = 'thr_other';
  unwrap(await ritualFix.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await ritualFix.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  assert.equal(unwrap(await ritualFix.call('pauseResumeRoutines', {
    epoch: 1, routineIds: [ritualRow.routineId], requestId: rid() })).items[0].status, 'changed');
  assert.equal(ritualFix.records.get(ritualRow.automationId).enabled, false);

  const intact = await fixture(t);
  const intactRow = unwrap(await intact.create());
  unwrap(await intact.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await intact.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  assert.equal(unwrap(await intact.call('pauseResumeRoutines', {
    epoch: 1, routineIds: [intactRow.routineId], requestId: rid() })).items[0].status, 'resumed');
  assert.equal(intact.records.get(intactRow.automationId).enabled, true);
  const tick = await intact.tick(intactRow, 'run_f2', {});
  assert.equal(tick.exitCode, 0, tick.stdout + tick.stderr);
});

test('F3 same requestId recovers an interrupted resume without a second enable', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  unwrap(await h.call('pauseSet', { paused: true, expectedRevision: 0, requestId: rid() }));
  unwrap(await h.call('pauseSet', { paused: false, expectedRevision: 1, requestId: rid() }));
  const requestId = rid();
  const resumesBefore = h.calls.filter(call => call.method === 'automations_resume').length;
  h.overrides.automations_resume = (input, ok) => { ok(input); throw timeout(); };
  assert.equal(unwrap(await h.call('pauseResumeRoutines', {
    epoch: 1, routineIds: [row.routineId], requestId })).items[0].status, 'failed');
  delete h.overrides.automations_resume;
  h.reload();
  const replayed = unwrap(await h.call('pauseResumeRoutines', { epoch: 1, routineIds: [row.routineId], requestId }));
  assert.equal(replayed.items[0].status, 'failed');
  assert.equal(h.calls.filter(call => call.method === 'automations_resume').length, resumesBefore + 1);
  const recovered = unwrap(await h.call('pauseResumeRoutines', { epoch: 1, routineIds: [row.routineId], requestId: rid() }));
  assert.equal(recovered.items[0].status, 'resumed');
  assert.equal(h.calls.filter(call => call.method === 'automations_resume').length, resumesBefore + 1);
});

test('F4 seed crash and uncertain activation survive a 31-day prune', async t => {
  const h = await fixture(t, { root: true });
  const seedId = rid();
  const { projectId: _project, enabled: _enabled, ...definition } = ritual;
  h.db.prepare('INSERT INTO assistant_routine_seeds VALUES(?,?,?,1,1,1)').run(seedId, assistantId, JSON.stringify(definition));
  const input = { assistantId, seedId, expectedRevision: 1, requestId: rid(), spec: ritual };
  const original = h.db.prepare.bind(h.db);
  let blocked = true;
  h.db.prepare = sql => {
    if (blocked && /DELETE FROM assistant_routine_seeds WHERE assistant_id=\? AND id=\? AND revision=\?/.test(sql)) {
      blocked = false;
      throw new Error('crash before seed consumption');
    }
    return original(sql);
  };
  const crashed = await h.call('routineSeedActivate', input);
  h.db.prepare = original;
  assert.equal(crashed.ok, false);
  pruneOperationalTables(h.db, Date.now() + 14 * day);
  pruneOperationalTables(h.db, Date.now() + 15 * day);
  pruneOperationalTables(h.db, Date.now() + 30 * day);
  pruneOperationalTables(h.db, Date.now() + 31 * day);
  const recovered = unwrap(await h.call('routineSeedActivate', input));
  assert.equal(h.records.size, 1);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM assistant_routines').get().n, 1);
  assert.equal(recovered.routineId, h.db.prepare('SELECT id FROM assistant_routines').get().id);

  const uncertain = await fixture(t, { root: true });
  const otherSeed = rid();
  uncertain.db.prepare('INSERT INTO assistant_routine_seeds VALUES(?,?,?,1,1,1)').run(otherSeed, assistantId, JSON.stringify(definition));
  const uncertainInput = { assistantId, seedId: otherSeed, expectedRevision: 1, requestId: rid(), spec: ritual };
  uncertain.overrides.automations_create = (input, ok) => { ok(input); throw timeout(); };
  uncertain.overrides.automations_list = () => { throw timeout(); };
  uncertain.overrides.automations_get = () => { throw timeout(); };
  assert.equal((await uncertain.call('routineSeedActivate', uncertainInput)).ok, false);
  pruneOperationalTables(uncertain.db, Date.now() + 31 * day);
  assert.ok(uncertain.db.prepare('SELECT 1 FROM assistant_template_receipts WHERE request_id=?').get(uncertainInput.requestId));
  delete uncertain.overrides.automations_create;
  delete uncertain.overrides.automations_list;
  delete uncertain.overrides.automations_get;
  const replay = unwrap(await uncertain.call('routineSeedActivate', uncertainInput));
  assert.equal(replay.routineId, uncertain.db.prepare('SELECT routine_id AS id FROM assistant_routine_seed_reservations').get().id);
});

test('F5 interrupted, merged, lifted and acknowledged stop failures stay durable', async t => {
  const h = await autonomyFixture(t);
  const started = await h.invokeTool('bb_pals_autonomy_launch', h.task);
  let release, entered;
  const pending = new Promise(resolve => { release = resolve; });
  const start = new Promise(resolve => { entered = resolve; });
  h.threads.stop = async () => { entered(); return pending; };
  const input = { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true };
  const done = h.call('pauseSet', input).catch(() => null);
  await start;
  h.reload();
  release({ ok: false });
  await done;
  await flush();
  const interrupted = unwrap(await h.call('pauseGet', { detail: true }));
  assert.ok(interrupted.pendingStopFailures.length > 0);
  assert.equal(typeof interrupted.stopFailuresRevision, 'number');

  const retry = await autonomyFixture(t);
  const launched = await retry.invokeTool('bb_pals_autonomy_launch', retry.task);
  retry.threads.stop = async () => ({ ok: false });
  unwrap(await retry.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  retry.threads.list = async () => { throw new Error('offline'); };
  unwrap(await retry.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: true, stopRunning: true }));
  const merged = unwrap(await retry.call('pauseGet', { detail: true }));
  assert.ok(merged.pendingStopFailures.some(item => item.threadId === launched.threadId));
  assert.ok(merged.pendingStopFailures.some(item => item.code === 'unavailable'));
  unwrap(await retry.call('pauseSet', { requestId: rid(), expectedRevision: merged.revision, paused: false }));
  const lifted = unwrap(await retry.call('pauseGet', { detail: true }));
  assert.ok(lifted.pendingStopFailures.length > 0);

  const ack = await autonomyFixture(t);
  await ack.invokeTool('bb_pals_autonomy_launch', ack.task);
  ack.threads.stop = async () => ({ ok: false });
  const paused = unwrap(await ack.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  const detail = unwrap(await ack.call('pauseGet', { detail: true }));
  let releaseStop, enteredStop;
  const hold = new Promise(resolve => { releaseStop = resolve; });
  const began = new Promise(resolve => { enteredStop = resolve; });
  ack.threads.stop = async () => { enteredStop(); return hold; };
  const inflight = ack.call('pauseSet', { requestId: rid(), expectedRevision: paused.revision, paused: true, stopRunning: true });
  await began;
  assert.equal((await ack.call('pauseAckStopFailures', { epoch: detail.epoch, expectedRevision: detail.revision,
    expectedStopFailuresRevision: detail.stopFailuresRevision })).code, 'BUSY');
  releaseStop({ ok: false });
  unwrap(await inflight);
  const fresh = unwrap(await ack.call('pauseGet', { detail: true }));
  assert.equal((await ack.call('pauseAckStopFailures', {
    epoch: fresh.epoch, expectedRevision: fresh.revision, expectedStopFailuresRevision: detail.stopFailuresRevision,
  })).code, 'CONFLICT');
});

test('F6 parallel todayRefreshRoutines keeps legacy and detail shapes', async t => {
  for (const detailFirst of [true, false]) {
    const h = await fixture(t, { root: true });
    unwrap(await h.create(ritual));
    const detail = () => h.call('todayRefreshRoutines', { detail: true });
    const legacy = () => h.call('todayRefreshRoutines', {});
    const pair = await Promise.all(detailFirst ? [detail(), legacy()] : [legacy(), detail()]);
    const [detailed, plain] = detailFirst ? pair : pair.reverse();
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.deepEqual(Object.keys(plain.data).sort(), healthKeys);
    assert.equal('checks' in plain.data, false);
    assert.ok(detailed.data.checks.length > 0);
  }
});

test('F7 unified health agrees across surfaces and avoids per-row routine reads', async t => {
  const h = await fixture(t, { root: true });
  const rows = [];
  for (let i = 0; i < 4; i++) rows.push(unwrap(await h.create({ ...ritual, name: 'Job ' + i })));
  let queries = 0;
  const original = h.db.prepare.bind(h.db);
  h.db.prepare = sql => {
    if (/FROM assistant_routines WHERE id\s*=/i.test(sql)) queries++;
    return original(sql);
  };
  unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  h.db.prepare = original;
  assert.equal(queries, 0);
  h.records.get(rows[0].automationId).trigger = { ...trigger, cron: '0 13 * * *' };
  const view = unwrap(await h.call('routineGet', { ...key(rows[0]), detail: true }));
  const today = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  const badges = unwrap(await h.call('routineBadges', { ids: [assistantId] })).items.find(item => item.routineId === rows[0].routineId);
  const ctx = { threadId: h.thread.id, projectId: h.thread.projectId, signal: new AbortController().signal };
  const status = parseTool(await h.invoke('bb_pals_self_status', {}, ctx));
  assert.equal(view.health, 'CONFLICT');
  assert.equal(today.checks.find(check => check.routineId === rows[0].routineId).configAligned, 'conflict');
  assert.equal(badges.conflict, true);
  assert.equal(badges.attention, true);
  assert.equal(status.routines.find(item => item.id === rows[0].routineId).health, 'CONFLICT');
  h.overrides.automations_get = () => { throw http(503); };
  h.overrides.automations_list = () => { throw http(503); };
  const unavailable = unwrap(await h.call('routineGet', { ...key(rows[1]), detail: true }));
  assert.equal(unavailable.check.configAligned, 'unavailable');
  h.db.prepare("UPDATE assistant_routines SET desired_config_json=json_set(desired_config_json,'$.enabled',NULL) WHERE id=?")
    .run(rows[2].routineId);
  delete h.overrides.automations_get;
  delete h.overrides.automations_list;
  const legacyEnabled = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(legacyEnabled.checks.find(check => check.routineId === rows[2].routineId).localEnabled, null);
});

test('F8 sync and single-field reconcile keep unrelated conflicts and hide drifted prompts', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const automation = h.records.get(row.automationId);
  automation.execution.prompt = 'manual change';
  const synced = unwrap(await h.call('routineSyncExecution', cas(row)));
  assert.equal(automation.execution.prompt, 'manual change');
  assert.equal(synced.health, 'CONFLICT');
  const afterSync = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(afterSync.health, 'CONFLICT');
  assert.deepEqual(afterSync.check.changedFields, ['prompt']);
  assert.equal(unwrap(await h.call('todayRefreshRoutines', { detail: true })).checks[0].configAligned, 'conflict');

  automation.name = 'Other name';
  const preview = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const accepted = unwrap(await h.call('routineReconcile', {
    ...cas(preview), action: 'accept_external', field: 'name', confirm: true, expectedExternalVersion: preview.check.externalVersion,
  }));
  assert.equal(accepted.spec.name, 'Other name');
  const afterAccept = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  assert.equal(afterAccept.health, 'CONFLICT');
  assert.deepEqual(afterAccept.check.changedFields, ['prompt']);

  automation.execution.environment = { type: 'reuse', environmentId: 'env_changed' };
  const env = await h.call('routineSyncExecution', cas(unwrap(await h.call('routineGet', key(row)))));
  assert.equal(env.code, 'TARGET_CHANGED');

  automation.execution.targetThreadId = 'thr_other';
  automation.execution.prompt = 'secret-after-redirect';
  const hidden = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const hiddenToday = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(hidden.check.externalPrompt, undefined);
  assert.equal(hiddenToday.checks[0].externalPrompt, undefined);

  const watch = await fixture(t);
  const watcher = unwrap(await watch.create());
  const ext = watch.records.get(watcher.automationId);
  ext.name = 'Renamed watch';
  ext.execution.env = { TOKEN: 'changed' };
  const watchPreview = unwrap(await watch.call('routineGet', { ...key(watcher), detail: true }));
  const refused = await watch.call('routineReconcile', {
    ...cas(watchPreview), action: 'accept_external', field: 'name', confirm: true,
    expectedExternalVersion: watchPreview.check.externalVersion,
  });
  assert.equal(refused.ok, false);
  assert.equal(unwrap(await watch.call('routineGet', { ...key(watcher), detail: true })).health, 'CONFLICT');

  const invalid = await fixture(t, { root: true });
  const named = unwrap(await invalid.create(ritual));
  invalid.records.get(named.automationId).name = '';
  const invalidPreview = unwrap(await invalid.call('routineGet', { ...key(named), detail: true }));
  assert.equal((await invalid.call('routineReconcile', {
    ...cas(invalidPreview), action: 'accept_external', field: 'name', confirm: true,
    expectedExternalVersion: invalidPreview.check.externalVersion,
  })).code, 'INVALID_AUTOMATION');
  invalid.records.get(named.automationId).lastRunStatus = 'succeeded';
  assert.equal(unwrap(await invalid.call('routineGet', { ...key(named), detail: true })).check.lastOutcome, 'succeeded');
});

test('F9 stale detach conflicts and restore_local recovers a lost ACK', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  const automation = h.records.get(row.automationId);
  automation.name = 'rename';
  const preview = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  automation.name = 'renamed after preview';
  assert.equal((await h.call('routineReconcile', {
    ...cas(preview), action: 'detach_local', confirm: true, expectedExternalVersion: preview.check.externalVersion,
  })).code, 'CONFLICT');

  const ritualFix = await fixture(t, { root: true });
  const ritualRow = unwrap(await ritualFix.create(ritual));
  ritualFix.records.get(ritualRow.automationId).name = 'Other';
  const restorePreview = unwrap(await ritualFix.call('routineGet', { ...key(ritualRow), detail: true }));
  ritualFix.overrides.automations_update = (input, ok) => { ok(input); throw timeout(); };
  const request = { ...cas(restorePreview), action: 'restore_local', field: 'name', confirm: true,
    expectedExternalVersion: restorePreview.check.externalVersion };
  const updatesBefore = ritualFix.calls.filter(call => call.method === 'automations_update').length;
  assert.equal((await ritualFix.call('routineReconcile', request)).ok, false);
  delete ritualFix.overrides.automations_update;
  ritualFix.reload();
  const retry = unwrap(await ritualFix.call('routineReconcile', request));
  const last = unwrap(await ritualFix.call('routineGet', key(ritualRow)));
  assert.equal(retry.routineId, ritualRow.routineId);
  assert.equal(last.pendingRequestId, null);
  assert.equal(ritualFix.calls.filter(call => call.method === 'automations_update').length, updatesBefore + 1);

  const unrelated = await fixture(t, { root: true });
  const other = unwrap(await unrelated.create(ritual));
  unrelated.records.get(other.automationId).name = 'Other';
  const otherPreview = unwrap(await unrelated.call('routineGet', { ...key(other), detail: true }));
  unrelated.overrides.automations_update = (input, ok) => { ok(input); throw timeout(); };
  const otherRequest = { ...cas(otherPreview), action: 'restore_local', field: 'name', confirm: true,
    expectedExternalVersion: otherPreview.check.externalVersion };
  assert.equal((await unrelated.call('routineReconcile', otherRequest)).ok, false);
  delete unrelated.overrides.automations_update;
  unrelated.records.get(other.automationId).execution.prompt = 'unrelated';
  unrelated.reload();
  assert.equal((await unrelated.call('routineReconcile', otherRequest)).code, 'CONFLICT');
});

test('F11 v13 archived_at=0 sentinel becomes visible after migration 14', async t => {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db, storageMigrations.slice(0, 14));
    db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,updated_at,archived_at)
      VALUES ('sentinel','Sentinel','SOP','{}',1,1,0), ('archived','Archived','SOP','{}',1,1,50)`).run();
    migrate(db, storageMigrations);
    assert.equal(db.prepare("SELECT archived_at AS archivedAt FROM assistant_profiles WHERE id='sentinel'").get().archivedAt, null);
    assert.equal(db.prepare("SELECT archived_at AS archivedAt FROM assistant_profiles WHERE id='archived'").get().archivedAt, 50);
    assert.ok(db.prepare('PRAGMA table_info(assistant_global_state)').all().some(column => column.name === 'pending_stop_failures_revision'));
  } finally {
    db.close();
  }

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startup = await fixture(t, { root: true });
  startup.db.prepare('UPDATE assistant_profiles SET archived_at=0 WHERE id=?').run(assistantId);
  startup.db.prepare(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,updated_at,archived_at,root_thread_id)
    VALUES ('archived-pal','Archived Pal','SOP','{}',1,1,50,NULL)`).run();
  const original = startup.threads.list;
  startup.threads.list = async () => { throw new Error('SDK unavailable'); };
  startup.reload();
  await flush();
  const mention = () => startup.bb.ui.registerMentionProvider.mock.calls.at(-1).arguments[0];
  const team = unwrap(await startup.call('todayGet', {}));
  assert.equal(team.team.some(row => row.assistantId === assistantId), true);
  assert.equal(team.team.some(row => row.assistantId === 'archived-pal'), false);
  assert.throws(() => mention().resolve(assistantId));
  assert.throws(() => mention().resolve('archived-pal'));
  startup.threads.list = original;
  t.mock.timers.tick(30_000);
  await flush();
  await flush();
  assert.equal(unwrap(await startup.call('todayGet', {})).team.some(row => row.assistantId === assistantId), true);
  assert.equal(mention().resolve(assistantId).context.includes('bb Watch'), true);
});

test('F12 inbox, pause UI, unicode search and profile save stay consistent', async t => {
  const pill = readFileSync('components/EmergencyPausePill.tsx', 'utf8');
  const bar = readFileSync('components/EmergencyPauseBar.tsx', 'utf8');
  const inbox = readFileSync('components/InboxPanel.tsx', 'utf8');
  const panel = readFileSync('components/PalsPanel.tsx', 'utf8');
  assert.match(pill, /todayInputs\.pause\(data\.revision, crypto\.randomUUID\(\), true, true\)/);
  assert.match(pill, /\{paused && <button[\s\S]*retryStop/);
  assert.match(bar, /\{paused && <button[\s\S]*retryStop/);
  assert.doesNotMatch(pill, /!paused && <button[\s\S]*retryStop/);
  assert.doesNotMatch(bar, /!paused &&[\s\S]{0,80}retryStop/);
  assert.match(inbox, /maxLength=\{200\}/);
  assert.match(panel, /\{ cursors, search \}/);
  assert.equal(rpcFailureText('en', { code: 'SELECTION_MISMATCH', message: 'x', reason: 'selection_required' }),
    'Confirm the exact set of inbox cards before closing them.');
  assert.equal(rpcFailureText('ru', { code: 'SELECTION_MISMATCH', message: 'x', reason: 'selection_changed' }),
    'Состав карточек изменился. Проверьте список и повторите.');

  const h = harness(t, { legacy: true, locale: 'en' });
  await h.call('save', profileInput);
  const search = 'İ'.repeat(200);
  for (let i = 0; i < 3; i++) writeInboxItem(h.db, {
    assistantId, source: 'watch', kind: 'event', key: 'uni-' + i, title: 'uni-' + i, evidence: search,
  }, 10 + i);
  const first = unwrap(await h.call('inboxList', { status: 'open', search, limit: 2 }));
  assert.equal(first.items.length, 2);
  const second = unwrap(await h.call('inboxList', { status: 'open', search, limit: 2, cursor: first.nextCursor }));
  assert.equal(second.items.length, 1);
  const cli = await h.runCli(['inbox', 'list', assistantId, '--search', 'x'.repeat(201), '--json'], {});
  assert.notEqual(cli.exitCode, 0);

  const created = await fixture(t);
  await assert.rejects(created.call('save', { ...profileInput, name: 'Nope', mode: 'update',
    expectedProfileRevision: 9, expectedInstructionsRevision: 0 }), error => {
    assert.equal(error.code, 'CONFLICT');
    assert.equal(typeof error.currentRevision, 'number');
    return true;
  });
});

function pauseUi(name, data) {
  const req = createRequire(process.cwd() + '/package.json');
  const ts = req('typescript');
  const src = readFileSync('components/' + name + '.tsx', 'utf8');
  const js = ts.transpileModule(src, { fileName: name + '.tsx', compilerOptions: {
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  const slots = [], effects = [], sent = [], queries = [];
  let idx = 0;
  const noop = () => null;
  const hooks = {
    useState(initial) { const i = idx++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = idx++; return slots[i] ??= { current: initial }; },
    useEffect(effect, deps) { const i = idx++; if (!slots[i] || !deps.every((val, j) => Object.is(val, slots[i][j]))) effects.push(effect); slots[i] = deps; },
    useId: () => 'id',
  };
  const rpc = { call: async (method, input) => { sent.push({ method, input }); return { ok: true, data: { acknowledged: true } }; } };
  const mocks = {
    react: hooks, '../ui-logic.ts': { compactPanel: () => false, todayInputs: { pause: (revision, requestId, paused, stopRunning = true) => ({ expectedRevision: revision, requestId, paused, ...(paused ? { stopRunning } : {}) }), resume: () => ({}), snapshot: () => ({ detail: true }) }, pluralKey: () => 'x', fullTime: () => '', chunkIds: ids => [ids], pauseAckInput: snapshot => snapshot.stopFailuresRevision === undefined ? undefined : { epoch: snapshot.epoch, expectedRevision: snapshot.revision, expectedStopFailuresRevision: snapshot.stopFailuresRevision }, stopFailureLabel: failure => (failure.threadId ?? 'none') + ':' + failure.code },
    '../rpc.ts': { assistantsRpc },
    '@get-bb/plugin-sdk/app': { useRpc: () => rpc, useBbNavigate: () => ({}), experimental_useRpcQuery: ({ input, enabled }) => { queries.push(input); if (enabled === false) return { data: undefined, refetch: noop, isFetching: false }; const queryData = data && typeof data === 'object' && data.snapshot ? data.snapshot : data; return { data: { ok: true, data: queryData }, refetch: noop, isFetching: false }; } },
    '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false, usePanelWidth: () => 1200 },
    './LocaleContext.tsx': { useLocale: () => ({ locale: 'en', t: key => key, rpcMessage: noop }) },
    '../use-visible-polling.ts': { useInboxWakeup: noop }, sonner: { toast: { error: noop, success: noop } },
    './PanelUi.tsx': { PanelIcon: () => null }, '@/components/ui/popover': { Popover: ({ children }) => children, PopoverContent: ({ children }) => children, PopoverTrigger: ({ children }) => children },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async (_key, action) => action(rid()) }) },
    '../i18n.ts': { pluralKey: () => 'pendingStopFailures' },
  };
  const exports = {};
  new Function('require', 'exports', js)(n => mocks[n] ?? (n === 'react/jsx-runtime' ? req(n) : new Proxy({}, { get: () => noop })), exports);
  function render(props = {}) {
    idx = 0;
    const all = [];
    function walk(node) { if (Array.isArray(node)) node.forEach(walk); else if (node?.props) { all.push(node); walk(node.props.children); } }
    walk(exports[name](props));
    effects.splice(0).forEach(f => f());
    return key => all.find(e => e.props.children === key || e.props.type === key)?.props;
  }
  return { sent, queries, render };
}

test('R2-1 ritual environment, permission, root project and legacy script resume', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  h.records.get(row.automationId).execution.environment = { type: 'project-default' };
  const detailed = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const today = unwrap(await h.call('todayRefreshRoutines', { detail: true }));
  assert.equal(detailed.check.externalPrompt, undefined);
  assert.equal(today.checks[0].externalPrompt, undefined);
  assert.equal((await h.call('routineSyncExecution', cas(row))).code, 'TARGET_CHANGED');

  const perm = await fixture(t, { root: true });
  const ritualRow = unwrap(await perm.create(ritual));
  perm.records.get(ritualRow.automationId).execution.permissionMode = 'auto';
  const preview = unwrap(await perm.call('routineGet', key(ritualRow)));
  assert.equal(preview.health, 'CONFLICT');
  assert.equal((await perm.call('routineSyncExecution', cas(preview))).code, 'INVALID_AUTOMATION');
  assert.equal(unwrap(await perm.call('routineGet', key(ritualRow))).health, 'CONFLICT');

  const moved = await fixture(t, { root: true });
  const movedRow = unwrap(await moved.create(ritual));
  unwrap(await moved.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
  unwrap(await moved.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: false }));
  moved.thread.projectId = 'proj_other';
  const movedResume = unwrap(await moved.call('pauseResumeRoutines', { epoch: 1, requestId: rid(), routineIds: [movedRow.routineId] }));
  assert.equal(movedResume.items[0].status, 'changed');
  assert.equal(moved.records.get(movedRow.automationId).enabled, false);

  const legacy = await fixture(t, { root: true });
  const attachedAuto = external({ execution: { mode: 'script', interpreter: 'sh', script: 'echo legacy' } });
  legacy.records.set(attachedAuto.id, attachedAuto);
  const attached = unwrap(await legacy.call('routineAttach', { assistantId, requestId: rid(), target: { projectId, automationId: attachedAuto.id } }));
  assert.equal(attached.kind, 'legacy');
  unwrap(await legacy.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
  unwrap(await legacy.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: false }));
  const resumed = unwrap(await legacy.call('pauseResumeRoutines', { epoch: 1, requestId: rid(), routineIds: [attached.routineId] }));
  assert.equal(resumed.items[0].status, 'resumed');
  assert.equal(attachedAuto.enabled, true);
});

test('R2-2 stop failure CAS, epoch preservation, clean retry and disposed callbacks', async t => {
  const h = await autonomyFixture(t);
  const started = await h.invokeTool('bb_pals_autonomy_launch', h.task);
  h.threads.stop = async () => ({ ok: false });
  unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  const snapshot = unwrap(await h.call('pauseGet', { detail: true }));
  const pill = pauseUi('EmergencyPausePill', snapshot);
  pill.render()('ackStopFailures').onClick();
  await flush();
  assert.equal(pill.sent[0].method, 'pauseAckStopFailures');
  assert.equal(pill.sent[0].input.expectedStopFailuresRevision, snapshot.stopFailuresRevision);
  unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: snapshot.revision, paused: true, stopRunning: true }));
  const newer = unwrap(await h.call('pauseGet', { detail: true }));
  assert.equal((await h.call('pauseAckStopFailures', pill.sent[0].input)).code, 'CONFLICT');
  assert.equal(unwrap(await h.call('pauseGet', { detail: true })).pendingStopFailures.length, newer.pendingStopFailures.length);

  const bar = pauseUi('EmergencyPauseBar', { snapshot: newer, refetch: async () => {} });
  bar.render({ snapshot: newer, refetch: async () => {} })('ackStopFailures')?.onClick?.();
  await flush();
  const barAck = bar.sent.find(item => item.method === 'pauseAckStopFailures');
  assert.equal(barAck?.input.expectedStopFailuresRevision, newer.stopFailuresRevision);

  const retry = await autonomyFixture(t);
  const launched = await retry.invokeTool('bb_pals_autonomy_launch', retry.task);
  const list = retry.threads.list;
  retry.threads.list = async () => { throw http(503); };
  const failed = unwrap(await retry.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  assert.equal(unwrap(await retry.call('pauseGet', { detail: true })).pendingStopFailures[0].code, 'unavailable');
  retry.threads.list = list;
  retry.threads.stop = async () => { retry.rows.find(row => row.id === launched.threadId).status = 'idle'; return { ok: true }; };
  unwrap(await retry.call('pauseSet', { requestId: rid(), expectedRevision: failed.revision, paused: true, stopRunning: true }));
  assert.deepEqual(unwrap(await retry.call('pauseGet', { detail: true })).pendingStopFailures, []);

  const epoch = await autonomyFixture(t);
  await epoch.invokeTool('bb_pals_autonomy_launch', epoch.task);
  epoch.threads.stop = async () => ({ ok: false });
  const first = unwrap(await epoch.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true }));
  const lifted = unwrap(await epoch.call('pauseSet', { requestId: rid(), expectedRevision: first.revision, paused: false }));
  const shown = unwrap(await epoch.call('pauseGet', { detail: true }));
  unwrap(await epoch.call('pauseSet', { requestId: rid(), expectedRevision: lifted.revision, paused: true, stopRunning: false }));
  assert.deepEqual(unwrap(await epoch.call('pauseGet', { detail: true })).pendingStopFailures, shown.pendingStopFailures);

  const disposed = await autonomyFixture(t);
  const threadId = (await disposed.invokeTool('bb_pals_autonomy_launch', disposed.task)).threadId;
  let onStarted, release;
  const began = new Promise(resolve => { onStarted = resolve; });
  disposed.threads.stop = async () => { onStarted(); return new Promise(resolve => { release = resolve; }); };
  const old = disposed.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: true });
  await began;
  disposed.reload();
  disposed.threads.stop = async () => { disposed.rows.find(row => row.id === threadId).status = 'idle'; return { ok: true }; };
  unwrap(await disposed.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: true, stopRunning: true }));
  assert.deepEqual(unwrap(await disposed.call('pauseGet', { detail: true })).pendingStopFailures, []);
  release({ ok: false });
  await old;
  assert.deepEqual(unwrap(await disposed.call('pauseGet', { detail: true })).pendingStopFailures, []);

  const sql = await autonomyFixture(t);
  sql.db.exec('DROP TABLE assistant_work_launches');
  assert.equal((await sql.call('pauseGet', { detail: true })).code, 'UNAVAILABLE');
  assert.equal(started.threadId !== undefined, true);
});

test('R2-3 restore_local keeps unrelated drift and sync replay is byte-identical', async t => {
  for (const type of ['watcher-env', 'ritual-model', 'ritual-serviceTier']) {
    const watcher = type.startsWith('watcher');
    const h = await fixture(t, { root: !watcher });
    const row = unwrap(await h.create(watcher ? watcherSpec : ritual));
    const automation = h.records.get(row.automationId);
    automation.name = 'Other name';
    if (watcher) automation.execution.env = { EXAMPLE_TEST: 'other' };
    else if (type === 'ritual-model') automation.execution.model = 'different-model';
    else automation.execution.serviceTier = 'different-tier';
    const preview = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
    const restored = await h.call('routineReconcile', { ...cas(preview), action: 'restore_local', field: 'name',
      confirm: true, expectedExternalVersion: preview.check.externalVersion });
    if (restored.ok) assert.equal(unwrap(await h.call('routineGet', key(row))).health, 'CONFLICT');
    else assert.equal(restored.code, 'CONFLICT');
    assert.equal(unwrap(await h.call('routineGet', key(row))).health, 'CONFLICT');
    unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
    unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: false }));
    const status = unwrap(await h.call('pauseResumeRoutines', { epoch: 1, requestId: rid(), routineIds: [row.routineId] })).items[0].status;
    assert.equal(status, 'changed');
    assert.equal(automation.enabled, false);
  }

  const named = await fixture(t, { root: true });
  const namedRow = unwrap(await named.create(ritual));
  named.records.get(namedRow.automationId).name = 'Rename';
  const namedPreview = unwrap(await named.call('routineGet', { ...key(namedRow), detail: true }));
  unwrap(await named.call('routineReconcile', { ...cas(namedPreview), action: 'restore_local', field: 'name',
    confirm: true, expectedExternalVersion: namedPreview.check.externalVersion }));
  assert.equal(unwrap(await named.call('routineGet', key(namedRow))).health, null);

  const prompt = await fixture(t, { root: true });
  const promptRow = unwrap(await prompt.create(ritual));
  const promptAuto = prompt.records.get(promptRow.automationId);
  promptAuto.name = 'Other';
  promptAuto.execution.prompt = 'manual';
  const promptPreview = unwrap(await prompt.call('routineGet', { ...key(promptRow), detail: true }));
  unwrap(await prompt.call('routineReconcile', { ...cas(promptPreview), action: 'restore_local', field: 'name',
    confirm: true, expectedExternalVersion: promptPreview.check.externalVersion }));
  const afterPrompt = unwrap(await prompt.call('routineGet', { ...key(promptRow), detail: true }));
  assert.equal(afterPrompt.health, 'CONFLICT');
  assert.deepEqual(afterPrompt.check.changedFields, ['prompt']);

  const sync = await fixture(t, { root: true });
  const syncRow = unwrap(await sync.create(ritual));
  sync.records.get(syncRow.automationId).execution.prompt = 'Changed externally';
  const input = cas(syncRow);
  const first = unwrap(await sync.call('routineSyncExecution', input));
  const replay = unwrap(await sync.call('routineSyncExecution', input));
  assert.equal(first.health, 'CONFLICT');
  assert.deepEqual(replay, first);
});

test('R2-4 reconcile version is checked immediately before the first write', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const automation = h.records.get(row.automationId);
  automation.execution.prompt = 'Changed externally';
  const preview = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  let reads = 0;
  h.overrides.automations_get = (input, get) => {
    if (++reads === 3) automation.updatedAt++;
    return get(input);
  };
  const out = await h.call('routineReconcile', { ...cas(preview), action: 'restore_local', field: 'prompt',
    confirm: true, expectedExternalVersion: preview.check.externalVersion });
  assert.equal(out.code, 'CONFLICT');
  assert.equal(automation.execution.prompt, 'Changed externally');

  const accept = await fixture(t, { root: true });
  const acceptRow = unwrap(await accept.create(ritual));
  accept.records.get(acceptRow.automationId).name = 'Accepted';
  const acceptPreview = unwrap(await accept.call('routineGet', { ...key(acceptRow), detail: true }));
  const acceptReq = { ...cas(acceptPreview), action: 'accept_external', field: 'name', confirm: true,
    expectedExternalVersion: acceptPreview.check.externalVersion };
  unwrap(await accept.call('routineReconcile', acceptReq));
  accept.records.get(acceptRow.automationId).updatedAt++;
  const resumed = await fixture(t, { root: true });
  const resumedRow = unwrap(await resumed.create(ritual));
  resumed.records.get(resumedRow.automationId).name = 'Accepted';
  const resumedPreview = unwrap(await resumed.call('routineGet', { ...key(resumedRow), detail: true }));
  const resumeReq = { ...cas(resumedPreview), action: 'accept_external', field: 'name', confirm: true,
    expectedExternalVersion: resumedPreview.check.externalVersion };
  resumed.db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,result_json,created_at,updated_at)
    VALUES (?,?,?,?,?,'pending',NULL,?,?)`).run(resumeReq.requestId, resumedRow.routineId, 'reconcile',
    hashDto(['reconcile', resumeReq]), JSON.stringify({ action: 'reconcile', reconcile: resumeReq, steps: [], spec: { ...ritual, name: 'Accepted' },
      desiredFingerprint: resumedRow.fingerprint, phase: 'prepared', expectedExternalVersion: resumedPreview.check.externalVersion }), Date.now(), Date.now());
  resumed.records.get(resumedRow.automationId).updatedAt++;
  assert.equal((await resumed.call('routineReconcile', resumeReq)).code, 'CONFLICT');

  const unbound = await fixture(t);
  const unboundRow = unwrap(await unbound.create());
  unbound.db.prepare('UPDATE assistant_routines SET automation_id=NULL WHERE id=?').run(unboundRow.routineId);
  const unboundPreview = unwrap(await unbound.call('routineGet', { ...key(unboundRow), detail: true }));
  assert.equal((await unbound.call('routineReconcile', { ...cas(unboundPreview), action: 'detach_local', confirm: true,
    expectedExternalVersion: unboundPreview.check?.externalVersion ?? '0'.repeat(64) })).code, 'UNBOUND');
});

test('R2-5 seed reservation fallback validates the activation hash', async t => {
  const h = await fixture(t, { root: true });
  const seedId = rid();
  const { projectId: _project, enabled: _enabled, ...definition } = ritual;
  h.db.prepare('INSERT INTO assistant_routine_seeds VALUES(?,?,?,1,1,1)').run(seedId, assistantId, JSON.stringify(definition));
  const input = { assistantId, seedId, expectedRevision: 1, requestId: rid(), spec: ritual };
  unwrap(await h.call('routineSeedActivate', input));
  h.db.prepare('DELETE FROM assistant_template_receipts WHERE request_id=?').run(input.requestId);
  h.db.prepare('DELETE FROM assistant_routine_seeds WHERE id=?').run(seedId);
  assert.equal((await h.call('routineSeedActivate', { ...input, spec: { ...ritual, name: 'Other payload' } })).code, 'CONFLICT');
});

test('R2-6 batched revisions, post-await direct reads, missing versus unavailable', async t => {
  const results = [];
  for (const n of [1, 4, 8]) {
    const h = await fixture(t, { root: true });
    for (let i = 0; i < n; i++) unwrap(await h.create({ ...ritual, name: 'Job ' + i }));
    const prepare = h.db.prepare.bind(h.db);
    let reads = 0;
    h.db.prepare = sql => {
      const statement = prepare(sql);
      if (/SELECT id AS routineId, revision FROM assistant_routines/i.test(sql)) {
        const all = statement.all.bind(statement);
        statement.all = (...args) => { reads++; return all(...args); };
      }
      return statement;
    };
    unwrap(await h.call('todayRefreshRoutines', { detail: true }));
    h.db.prepare = prepare;
    results.push(reads);
  }
  assert.ok(results[2] <= results[0] + 1);

  const stale = await fixture(t, { root: true });
  const staleRow = unwrap(await stale.create(ritual));
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const original = stale.threads.defaultExecutionOptions;
  let blocked = true;
  stale.threads.defaultExecutionOptions = async (...args) => {
    if (blocked) {
      blocked = false;
      enter();
      await new Promise(resolve => { release = resolve; });
    }
    return original(...args);
  };
  const pending = stale.call('routineGet', { ...key(staleRow), detail: true });
  await entered;
  stale.db.prepare('UPDATE assistant_routines SET revision=revision+1 WHERE id=?').run(staleRow.routineId);
  release();
  const ret = unwrap(await pending);
  assert.equal(ret.revision, staleRow.revision + 1);
  assert.equal(ret.check.configAligned, 'unchecked');
  assert.equal(ret.check.externalPrompt, undefined);

  const missing = await fixture(t, { root: true });
  const missingRow = unwrap(await missing.create(ritual));
  missing.records.delete(missingRow.automationId);
  assert.equal(unwrap(await missing.call('routineGet', { ...key(missingRow), detail: true })).health, 'NOT_FOUND');
  unwrap(await missing.call('todayRefreshRoutines', { detail: true }));
  const missingBadges = unwrap(await missing.call('routineBadges', { ids: [assistantId] })).items[0];
  const missingStatus = parseTool(await missing.invoke('bb_pals_self_status', {}, { threadId: missing.thread.id, projectId, signal: new AbortController().signal }));
  assert.equal(missingBadges.missing, true);
  assert.equal(missingBadges.unavailable, false);
  assert.equal(missingStatus.routines[0].health, 'NOT_FOUND');
  assert.equal(unwrap(await missing.call('todayGet', { detail: true })).routinesHealth.checks[0].configAligned, 'unavailable');

  const down = await fixture(t, { root: true });
  const downRow = unwrap(await down.create(ritual));
  down.overrides.automations_get = () => { throw http(503); };
  down.overrides.automations_list = () => { throw http(503); };
  assert.equal(unwrap(await down.call('routineGet', { ...key(downRow), detail: true })).health, 'UNAVAILABLE');
  unwrap(await down.call('todayRefreshRoutines', { detail: true }));
  const downBadges = unwrap(await down.call('routineBadges', { ids: [assistantId] })).items[0];
  const downStatus = parseTool(await down.invoke('bb_pals_self_status', {}, { threadId: down.thread.id, projectId, signal: new AbortController().signal }));
  assert.equal(downBadges.unavailable, true);
  assert.equal(downBadges.missing, false);
  assert.equal(downStatus.routines[0].health, 'UNAVAILABLE');
});

test('R2-7 completed failed resume receipt does not re-execute', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
  unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 1, paused: false }));
  const input = { epoch: 1, requestId: rid(), routineIds: [row.routineId] };
  h.overrides.automations_get = () => { throw http(503); };
  const first = unwrap(await h.call('pauseResumeRoutines', input));
  assert.equal(first.items[0].status, 'failed');
  delete h.overrides.automations_get;
  const resumes = h.calls.filter(call => call.method === 'automations_resume').length;
  assert.deepEqual(unwrap(await h.call('pauseResumeRoutines', input)), first);
  assert.equal(h.calls.filter(call => call.method === 'automations_resume').length, resumes);
  assert.equal(h.records.get(row.automationId).enabled, false);
  const recovered = unwrap(await h.call('pauseResumeRoutines', { ...input, requestId: rid() }));
  assert.equal(recovered.items[0].status, 'resumed');
});

test('R2-8 overlapping ticks cannot overwrite a newer quiet result', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  let entered, release;
  const barrier = new Promise(resolve => { entered = resolve; });
  let first = true;
  const run = sample('v1');
  h.sample(async args => {
    if (args[0] === 'pr' && first) {
      first = false;
      entered();
      await new Promise(resolve => { release = resolve; });
    }
    return run(args);
  });
  const delayed = h.tick(row, 'run_old', {});
  await barrier;
  assert.equal((await h.tick(row, 'run_new', {})).exitCode, 0);
  const last = () => h.db.prepare('SELECT last_tick_kind AS k FROM assistant_routines WHERE id=?').get(row.routineId).k;
  assert.equal(last(), 'quiet');
  release();
  assert.equal((await delayed).exitCode, 0);
  assert.equal(last(), 'quiet');
});

test('R2-9 same-second PR re-entry emits only one pr_opened', async t => {
  const repo = 'owner/repo';
  const config = { version: 2, releases: [], tags: [], pulls: [], branches: [], repoPulls: [repo] };
  const fetchSnapshot = (millis, nodes) => collect(config, async () => JSON.stringify({
    data: { repository: { pullRequests: { nodes } } },
  }), { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, 3, millis)) });
  const first = { number: 1, url: 'https://github.com/owner/repo/pull/1', state: 'OPEN',
    createdAt: '2026-01-01T00:00:03Z', updatedAt: '2026-01-01T00:00:03Z', closedAt: null, mergedAt: null, headRefOid: 'a'.repeat(40) };
  const s0 = await fetchSnapshot(100, []);
  const s1 = await fetchSnapshot(200, [first]);
  assert.equal(compare(s0, s1)[0].event.kind, 'pr_opened');
  const opened = compare(s0, s1)[0];
  const again = { ...opened, event: { ...opened.event, evidence: { ...opened.event.evidence, head: 'b'.repeat(40) } } };
  const { watchInboxEvent } = await import('../watch-evaluator.ts');
  assert.equal(watchInboxEvent(opened.event, opened.transitionId).key, watchInboxEvent(again.event, again.transitionId).key);

  const h = await fixture(t);
  const spec = { ...watcherSpec, watchConfig: { version: 2, releases: [], pulls: [], tags: [], branches: [], repoPulls: ['get-bb/bb'] } };
  const row = unwrap(await h.create(spec));
  const pull = created => ({ number: 1, url: pullUrl, state: 'OPEN', headRefOid: head, reviewDecision: '', reviews: [],
    statusCheckRollup: [], mergedAt: null, closedAt: null, createdAt: created, updatedAt: created });
  h.sample(args => args[0] === 'pr' ? JSON.stringify(healthyPull) : JSON.stringify({
    data: { repository: { pullRequests: { nodes: [] } } },
  }));
  await h.tick(row, 'run_base');
  h.sample(args => args[0] === 'pr' ? JSON.stringify(healthyPull) : JSON.stringify({
    data: { repository: { pullRequests: { nodes: [pull(new Date().toISOString())] } } },
  }));
  await h.tick(row, 'run_open');
  const openedCount = () => h.db.prepare("SELECT COUNT(*) AS n FROM assistant_inbox_items WHERE title LIKE '%PR%' OR title LIKE '%pr%'").get().n;
  const firstCount = openedCount();
  h.sample(args => args[0] === 'pr' ? JSON.stringify(healthyPull) : JSON.stringify({
    data: { repository: { pullRequests: { nodes: [] } } },
  }));
  await h.tick(row, 'run_leave');
  h.sample(args => args[0] === 'pr' ? JSON.stringify({ ...healthyPull, headRefOid: 'b'.repeat(40) }) : JSON.stringify({
    data: { repository: { pullRequests: { nodes: [{ ...pull(new Date().toISOString()), headRefOid: 'b'.repeat(40) }] } } },
  }));
  await h.tick(row, 'run_return');
  assert.equal(openedCount(), firstCount);
});

test('R2-10 pause bar detail count and profile recovery distinction', async () => {
  const bar = readFileSync('components/EmergencyPauseBar.tsx', 'utf8');
  const editor = readFileSync('components/ProfileEditor.tsx', 'utf8');
  assert.match(bar, /pauseGet', input: \{ detail: true \}/);
  assert.match(bar, /activeCountUnavailable/);
  assert.match(bar, /expectedStopFailuresRevision/);
  assert.match(editor, /profileListUnavailable/);
  assert.match(editor, /latest\.instructions === instructions\.trim\(\)/);
  assert.match(editor, /profileDeleted/);
  assert.match(editor, /profileChanged/);
});

test('R2-11 TTL boundaries, profile delete after pause, and 200-item bulk drift', async t => {
  const h = await fixture(t);
  const at = Date.now();
  h.db.prepare(`INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)`)
    .run('ttl-receipt', 'hash', '{}', at);
  pruneOperationalTables(h.db, at + 14 * day);
  assert.ok(h.db.prepare('SELECT 1 FROM assistant_autonomy_receipts WHERE request_id=?').get('ttl-receipt'));
  pruneOperationalTables(h.db, at + 15 * day);
  assert.ok(h.db.prepare('SELECT 1 FROM assistant_autonomy_receipts WHERE request_id=?').get('ttl-receipt'));
  pruneOperationalTables(h.db, at + 30 * day);
  assert.ok(h.db.prepare('SELECT 1 FROM assistant_autonomy_receipts WHERE request_id=?').get('ttl-receipt'));
  pruneOperationalTables(h.db, at + 31 * day);
  assert.equal(h.db.prepare('SELECT 1 FROM assistant_autonomy_receipts WHERE request_id=?').get('ttl-receipt'), undefined);

  const paused = await fixture(t);
  const pausedRow = unwrap(await paused.create());
  const first = unwrap(await paused.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
  unwrap(await paused.call('pauseSet', { requestId: rid(), expectedRevision: first.revision, paused: false }));
  unwrap(await paused.call('deleteProfile', { id: assistantId, expectedProfileRevision: 0, confirm: true }));
  assert.equal(paused.db.prepare('SELECT COUNT(*) AS n FROM assistant_profiles').get().n, 0);
  assert.equal(unwrap(await paused.call('todayGet')).pause.unresumedCount, 0);
  assert.equal(unwrap(await paused.call('pauseGet')).routines.length, 0);
  assert.equal(paused.db.prepare('SELECT COUNT(*) AS n FROM assistant_pause_routines WHERE routine_id=?').get(pausedRow.routineId).n, 1);

  const bulk = harness(t, { legacy: true });
  await bulk.call('save', profileInput);
  const many = Array.from({ length: 200 }, (_, i) => writeInboxItem(bulk.db, {
    assistantId, source: 'watch', kind: 'event', key: 'r2-bulk-' + i, title: 'Bulk ' + i, evidence: 'x', importance: 'normal',
  }, 1000 + i).item);
  const snapshot = many.map(item => ({ itemId: item.id, expectedRevision: item.revision }));
  const drifted = structuredClone(snapshot);
  drifted.at(-1).expectedRevision++;
  assert.equal((await bulk.call('inboxBulkResolve', { items: drifted })).code, 'SELECTION_MISMATCH');
  assert.equal((await bulk.call('inboxBulkResolve', { items: [{ itemId: 'missing', expectedRevision: 0 }] })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET status='resolved' WHERE id=?").run(many[0].id);
  assert.equal((await bulk.call('inboxBulkResolve', { items: snapshot })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET status='open' WHERE id=?").run(many[0].id);
  bulk.db.prepare("UPDATE assistant_inbox_items SET importance='urgent', revision=revision+1 WHERE id=?").run(many[1].id);
  assert.equal((await bulk.call('inboxBulkResolve', { items: snapshot })).code, 'SELECTION_MISMATCH');
  bulk.db.prepare("UPDATE assistant_inbox_items SET importance='normal', revision=? WHERE id=?").run(many[1].revision, many[1].id);
  assert.equal(unwrap(await bulk.call('inboxBulkResolve', { items: snapshot })).resolvedCount, 200);
});

test('R3-1 sync checks the destination provider and refuses permission drift', async t => {
  const switched = await fixture(t, { root: true });
  const switchedRow = unwrap(await switched.create(ritual));
  switched.records.get(switchedRow.automationId).execution.permissionMode = 'auto';
  switched.thread.providerId = 'new-provider';
  switched.bb.sdk.providers.list = async () => [
    { id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits', 'auto'] } },
    { id: 'new-provider', available: true, capabilities: { permissionModes: ['accept-edits'] } },
  ];
  const before = switched.calls.filter(call => call.method === 'automations_update').length;
  const switchedResult = await switched.call('routineSyncExecution', cas(switchedRow));
  assert.deepEqual([switchedResult.code ?? (switchedResult.ok ? 'ok' : '?'),
    switched.calls.filter(call => call.method === 'automations_update').length - before], ['INVALID_AUTOMATION', 0]);

  const drifted = await fixture(t, { root: true });
  const driftedRow = unwrap(await drifted.create(ritual));
  drifted.records.get(driftedRow.automationId).execution.permissionMode = 'auto';
  drifted.bb.sdk.providers.list = async () => [
    { id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits', 'auto'] } },
  ];
  const driftResult = await drifted.call('routineSyncExecution', cas(driftedRow));
  assert.equal(driftResult.code, 'CONFLICT');
  assert.equal(unwrap(await drifted.call('routineGet', { ...key(driftedRow), detail: true })).health, 'CONFLICT');
});

test('R3-2 pause does not write after the local binding disappears during lookup', async t => {
  const h = await fixture(t);
  const row = unwrap(await h.create());
  const ext = h.records.get(row.automationId);
  let entered = false;
  h.overrides.automations_get = (input, get) => {
    if (!entered) {
      entered = true;
      h.db.prepare("UPDATE assistant_routines SET state='detached',automation_id=NULL,revision=revision+1 WHERE id=?").run(row.routineId);
    }
    return get(input);
  };
  const startWrites = h.calls.filter(call => call.method === 'automations_pause').length;
  await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true });
  assert.equal(h.db.prepare('SELECT state FROM assistant_routines WHERE id=?').get(row.routineId).state, 'detached');
  assert.deepEqual([h.calls.filter(call => call.method === 'automations_pause').length - startWrites, ext.enabled], [0, true]);
});

test('R3-3 concurrent sync replay cannot observe a preliminary done DTO', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  h.records.get(row.automationId).execution.prompt = 'Different prompt';
  const input = cas(row);
  let onEnter, release;
  const enter = new Promise(resolve => { onEnter = resolve; });
  let first = true;
  h.overrides.automations_get = (query, get) => {
    const op = h.db.prepare('SELECT state, intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(input.requestId);
    const intent = op?.intentJson ? JSON.parse(op.intentJson) : null;
    if (first && op?.state === 'pending' && intent?.localApplied) {
      first = false;
      onEnter();
      return new Promise(resolve => { release = () => resolve(get(query)); });
    }
    return get(query);
  };
  const inflight = h.call('routineSyncExecution', input);
  await enter;
  const replay = await h.call('routineSyncExecution', input);
  release();
  const completed = unwrap(await inflight);
  if (!replay.ok) assert.equal(replay.code, 'BUSY');
  else {
    assert.deepEqual(replay.data, completed);
    assert.notEqual(replay.data.health, null);
  }
  assert.equal(completed.health, 'CONFLICT');
  assert.deepEqual(unwrap(await h.call('routineSyncExecution', input)), completed);
});

test('R3-4 restore_local rejects an updatedAt-only change on the last pre-write get', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const ext = h.records.get(row.automationId);
  ext.execution.prompt = 'External';
  const view = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const request = { ...cas(view), action: 'restore_local', field: 'prompt', confirm: true,
    expectedExternalVersion: view.check.externalVersion };
  const counted = await fixture(t, { root: true });
  const countedRow = unwrap(await counted.create(ritual));
  counted.records.get(countedRow.automationId).execution.prompt = 'External';
  const countedView = unwrap(await counted.call('routineGet', { ...key(countedRow), detail: true }));
  let gets = 0, lastPreWrite = 0;
  counted.overrides.automations_get = (input, get) => { gets++; return get(input); };
  counted.overrides.automations_update = (input, update) => {
    if (!lastPreWrite) lastPreWrite = gets;
    return update(input);
  };
  unwrap(await counted.call('routineReconcile', { ...cas(countedView), action: 'restore_local', field: 'prompt', confirm: true,
    expectedExternalVersion: countedView.check.externalVersion }));
  const lastGet = lastPreWrite;
  let reads = 0;
  h.overrides.automations_get = (input, get) => {
    if (++reads === lastGet) ext.updatedAt++;
    return get(input);
  };
  const before = h.calls.filter(call => call.method === 'automations_update').length;
  const result = await h.call('routineReconcile', request);
  assert.equal(result.code, 'CONFLICT');
  assert.equal(ext.execution.prompt, 'External');
  assert.equal(h.calls.filter(call => call.method === 'automations_update').length - before, 0);
});

test('R3-5 SQL reads stay flat, stale missing is ignored, unavailable badges stay disabled', async t => {
  const listMetrics = [];
  const todayMetrics = [];
  for (const n of [1, 4, 8]) {
    const listed = await fixture(t, { root: true });
    for (let i = 0; i < n; i++) unwrap(await listed.create({ ...ritual, name: 'Job ' + i }));
    listMetrics.push(await countSqlReads(listed, () => listed.call('routineList', { assistantId, detail: true })));
    const today = await fixture(t, { root: true });
    for (let i = 0; i < n; i++) unwrap(await today.create({ ...ritual, name: 'Job ' + i }));
    todayMetrics.push(await countSqlReads(today, () => today.call('todayRefreshRoutines', { detail: true })));
  }
  assert.ok(listMetrics[2] <= listMetrics[0] + 1, JSON.stringify(listMetrics));
  assert.ok(todayMetrics[2] <= todayMetrics[0] + 1, JSON.stringify(todayMetrics));

  const stale = await fixture(t, { root: true });
  const staleRow = unwrap(await stale.create(ritual));
  stale.records.delete(staleRow.automationId);
  unwrap(await stale.call('todayRefreshRoutines', { detail: true }));
  stale.db.prepare('UPDATE assistant_routines SET revision=revision+1 WHERE id=?').run(staleRow.routineId);
  const today = unwrap(await stale.call('todayGet', { detail: true }));
  assert.equal(today.routinesHealth.checks[0].configAligned, 'unchecked');
  assert.equal(today.routinesHealth.issues.length, 0);
  assert.equal(today.routinesHealth.uncheckedCount, 1);

  const down = await fixture(t, { root: true });
  unwrap(await down.create(ritual));
  down.overrides.automations_list = () => { throw http(503); };
  const badge = unwrap(await down.call('routineBadges', { ids: [assistantId] })).items[0];
  assert.deepEqual([badge.unavailable, badge.enabled], [true, false]);
});

async function countSqlReads(h, action) {
  let reads = 0, live = false;
  const prepare = h.db.prepare.bind(h.db);
  h.db.prepare = sql => {
    const statement = prepare(sql);
    if (!/^SELECT/i.test(sql.trim())) return statement;
    for (const method of ['all', 'get']) {
      const call = statement[method].bind(statement);
      statement[method] = (...args) => { if (live) reads++; return call(...args); };
    }
    return statement;
  };
  h.reload();
  await flush();
  await flush();
  live = true;
  unwrap(await action());
  live = false;
  h.db.prepare = prepare;
  return reads;
}

function profileEditorHarness(rpc) {
  const req = createRequire(process.cwd() + '/package.json');
  const ts = req('typescript');
  const source = readFileSync('components/ProfileEditor.tsx', 'utf8');
  const js = ts.transpileModule(source, { fileName: 'ProfileEditor.tsx', compilerOptions: {
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  const slots = [], saved = [];
  let index = 0;
  const noop = () => {};
  const react = {
    useState(initial) { const i = index++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = index++; return slots[i] ??= { current: initial }; },
    useId: () => 'field-id', useEffect: noop, useLayoutEffect: noop,
  };
  const mocks = {
    react, 'react/jsx-runtime': req('react/jsx-runtime'), '../rpc.ts': { assistantsRpc },
    '@get-bb/plugin-sdk/app': { useRpc: () => rpc, experimental_useRpcQuery: () => ({}) },
    './LocaleContext.tsx': { useLocale: () => ({ locale: 'en', t: key => key, rpcMessage: noop }) },
    '../ui-logic.ts': { omitUndefined: o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)), fullTime: () => '' },
    sonner: { toast: { success: noop, error: noop } },
  };
  const exports = {};
  new Function('require', 'exports', js)(n => mocks[n] ?? new Proxy({}, { get: () => noop }), exports);
  function render(props) {
    index = 0;
    const element = exports.ProfileEditor(props);
    const all = [];
    function walk(node) { if (Array.isArray(node)) node.forEach(walk); else if (node?.props) { all.push(node); walk(node.props.children); } }
    walk(element.type(element.props));
    return all;
  }
  return { saved, render };
}

test('R3-6 ProfileEditor create recovery trims inputs and distinguishes list failures', async t => {
  const h = await fixture(t);
  const saved = [];
  let created;
  const lostAck = profileEditorHarness({ call: async (method, input) => {
    if (method === 'save') {
      created = await h.call('save', input);
      throw new Error('test response lost');
    }
    if (method === 'list') return h.call('list', {});
    throw new Error('Unexpected mocked RPC ' + method);
  } });
  const createProps = { now: Date.now(), onSaved: async id => saved.push(id) };
  const fields = lostAck.render(createProps).find(node => node.type.name === 'ProfileFields');
  fields.props.onChange({ name: '  New pal  ', instructions: '  Sample SOP  ' });
  lostAck.render(createProps).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await flush(); await flush();
  assert.ok(created);
  const stored = (await h.call('list', {})).find(profile => profile.id === created.id);
  assert.equal(stored.instructions, 'Sample SOP');
  assert.deepEqual(saved, [created.id]);

  const unavailableSaved = [];
  const unavailable = profileEditorHarness({ call: async method => {
    if (method === 'save') throw new Error('test response lost');
    if (method === 'list') throw new Error('list down');
    throw new Error('Unexpected mocked RPC ' + method);
  } });
  const unavailableProps = { now: Date.now(), onSaved: async id => unavailableSaved.push(id) };
  unavailable.render(unavailableProps).find(node => node.type.name === 'ProfileFields').props.onChange({ name: 'Pal', instructions: 'SOP' });
  unavailable.render(unavailableProps).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await flush(); await flush();
  assert.equal(unavailableSaved.length, 0);
  assert.equal(unavailable.render(unavailableProps).find(node => node.props.role === 'alert' && node.props.children === 'profileListUnavailable')?.props.children, 'profileListUnavailable');

  const listed = await h.call('list', {});
  const existing = listed.find(profile => profile.id === assistantId);
  const deletedSaved = [];
  const deleted = profileEditorHarness({ call: async method => {
    if (method === 'save') throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' });
    if (method === 'list') return [];
    throw new Error('Unexpected mocked RPC ' + method);
  } });
  const deletedProps = { profile: existing, now: Date.now(), onSaved: async id => deletedSaved.push(id), onCancel() {}, onDiscarded: async () => {},
    onRefresh: async () => {}, onCloned: async () => {}, onArchived: async () => {}, onRoutines() {} };
  deleted.render(deletedProps).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await flush(); await flush();
  assert.equal(deletedSaved.length, 0);
  assert.equal(deleted.render(deletedProps).find(node => node.props.role === 'alert' && node.props.children === 'profileDeleted')?.props.children, 'profileDeleted');

  const mismatchSaved = [];
  const mismatch = profileEditorHarness({ call: async (method, input) => {
    if (method === 'save') {
      await h.call('save', input);
      throw new Error('test response lost');
    }
    if (method === 'list') return (await h.call('list', {})).map(profile =>
      profile.name === 'Mismatch pal' ? { ...profile, instructions: 'Other SOP' } : profile);
    throw new Error('Unexpected mocked RPC ' + method);
  } });
  const mismatchProps = { now: Date.now(), onSaved: async id => mismatchSaved.push(id) };
  mismatch.render(mismatchProps).find(node => node.type.name === 'ProfileFields').props.onChange({ name: 'Mismatch pal', instructions: 'Expected SOP' });
  mismatch.render(mismatchProps).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await flush(); await flush();
  assert.equal(mismatchSaved.length, 0);
});

async function heldRoutineList(t) {
  const h = await fixture(t, { root: true });
  const a = unwrap(await h.create({ ...ritual, name: 'First' }));
  const b = unwrap(await h.create({ ...ritual, name: 'Second' }));
  h.db.prepare('UPDATE assistant_routines SET created_at=1 WHERE id=?').run(a.routineId);
  h.db.prepare('UPDATE assistant_routines SET created_at=2 WHERE id=?').run(b.routineId);
  let onEnter, release;
  const enter = new Promise(resolve => { onEnter = resolve; });
  let first = true;
  h.overrides.automations_get = (input, get) => {
    if (first && input.automationId === b.automationId) {
      first = false;
      onEnter();
      return new Promise(resolve => { release = () => resolve(get(input)); });
    }
    return get(input);
  };
  const inflight = h.call('routineList', { assistantId, detail: true });
  await enter;
  return { h, a, b, inflight, release };
}

test('R4-1 overlapping list cache cannot authorize run or disclose prompt after root archive', async t => {
  const runHold = await heldRoutineList(t);
  const getRoot = runHold.h.threads.get;
  runHold.h.threads.get = async input => ({ ...await getRoot(input), archivedAt: Date.now() });
  const before = runHold.h.calls.filter(call => call.method === 'automations_run').length;
  const run = await runHold.h.call('routineRunNow', cas(runHold.a));
  runHold.release();
  await runHold.inflight;
  assert.deepEqual([run.code ?? (run.ok ? 'ok' : '?'),
    runHold.h.calls.filter(call => call.method === 'automations_run').length - before], ['FORBIDDEN', 0]);

  const detailHold = await heldRoutineList(t);
  const getDetailRoot = detailHold.h.threads.get;
  detailHold.h.threads.get = async input => ({ ...await getDetailRoot(input), archivedAt: Date.now() });
  const detail = unwrap(await detailHold.h.call('routineGet', { ...key(detailHold.a), detail: true }));
  detailHold.release();
  await detailHold.inflight;
  assert.equal(detail.check.externalPrompt, undefined);
});

test('R4-2 sync refuses mixed model and permission drift and still accepts model-only drift', async t => {
  const mixed = await fixture(t, { root: true });
  const mixedRow = unwrap(await mixed.create(ritual));
  const remote = mixed.records.get(mixedRow.automationId);
  remote.execution.permissionMode = 'auto';
  remote.execution.model = 'external-model';
  mixed.bb.sdk.providers.list = async () => [{ id: 'codex', available: true, capabilities: { permissionModes: ['accept-edits', 'auto'] } }];
  const before = mixed.calls.filter(call => call.method === 'automations_update').length;
  const mixedResult = await mixed.call('routineSyncExecution', cas(mixedRow));
  assert.equal(mixedResult.code, 'CONFLICT');
  assert.equal(mixed.calls.filter(call => call.method === 'automations_update').length - before, 0);
  assert.equal(unwrap(await mixed.call('routineGet', { ...key(mixedRow), detail: true })).health, 'CONFLICT');

  const modelOnly = await fixture(t, { root: true });
  const modelRow = unwrap(await modelOnly.create(ritual));
  modelOnly.records.get(modelRow.automationId).execution.model = 'external-model';
  const synced = unwrap(await modelOnly.call('routineSyncExecution', cas(modelRow)));
  assert.equal(synced.health, null);
  assert.equal(modelOnly.records.get(modelRow.automationId).execution.model, 'model-from-root');

  const rootDrift = await fixture(t, { root: true });
  const rootRow = unwrap(await rootDrift.create(ritual));
  rootDrift.threads.defaultExecutionOptions = async () => ({
    model: 'model-from-root-v2', reasoningLevel: 'high', serviceTier: 'fast', permissionMode: 'accept-edits',
  });
  unwrap(await rootDrift.call('routineSyncExecution', cas(rootRow)));
  assert.equal(rootDrift.records.get(rootRow.automationId).execution.model, 'model-from-root-v2');
});

test('R4-3 completed sync and restore receipts have no pending retry action', async t => {
  const sync = await fixture(t, { root: true });
  const syncRow = unwrap(await sync.create(ritual));
  sync.records.get(syncRow.automationId).execution.prompt = 'External prompt';
  const syncInput = cas(syncRow);
  const completed = unwrap(await sync.call('routineSyncExecution', syncInput));
  const replay = unwrap(await sync.call('routineSyncExecution', syncInput));
  assert.deepEqual(completed, replay);
  assert.equal(completed.health, 'CONFLICT');
  assert.equal(completed.pendingRequestId, null);
  assert.equal(completed.actions.includes('retry'), false);
  assert.ok(completed.actions.includes('sync'));

  const restore = await fixture(t, { root: true });
  const restoreRow = unwrap(await restore.create(ritual));
  restore.records.get(restoreRow.automationId).name = 'External name';
  const view = unwrap(await restore.call('routineGet', { ...key(restoreRow), detail: true }));
  const input = { ...cas(view), action: 'restore_local', field: 'name', confirm: true,
    expectedExternalVersion: view.check.externalVersion };
  let onEnter, release;
  const enter = new Promise(resolve => { onEnter = resolve; });
  let first = true;
  const before = restore.calls.filter(call => call.method === 'automations_update').length;
  restore.overrides.automations_get = (query, get) => {
    const row = restore.db.prepare('SELECT state, intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(input.requestId);
    if (first && row && JSON.parse(row.intentJson).localApplied) {
      first = false;
      onEnter();
      return new Promise(resolve => { release = () => resolve(get(query)); });
    }
    return get(query);
  };
  const inflight = restore.call('routineReconcile', input);
  await enter;
  restore.reload();
  const recovered = unwrap(await restore.call('routineReconcile', input));
  release();
  assert.deepEqual(unwrap(await inflight), recovered);
  assert.equal(restore.calls.filter(call => call.method === 'automations_update').length - before, 1);
  assert.equal(recovered.health, null);
  assert.equal(recovered.pendingRequestId, null);
  assert.equal(recovered.actions.includes('retry'), false);
  assert.ok(recovered.actions.includes('run'));
  assert.deepEqual(unwrap(await restore.call('routineReconcile', input)), recovered);
});

test('R4-4 reconcile rejects version drift during recipient lookup and unissued matching state', async t => {
  const lookup = await fixture(t, { root: true });
  const lookupRow = unwrap(await lookup.create(ritual));
  const lookupExt = lookup.records.get(lookupRow.automationId);
  lookupExt.execution.prompt = 'External';
  const lookupView = unwrap(await lookup.call('routineGet', { ...key(lookupRow), detail: true }));
  const lookupInput = { ...cas(lookupView), action: 'restore_local', field: 'prompt', confirm: true,
    expectedExternalVersion: lookupView.check.externalVersion };
  let mutated = false;
  const getRoot = lookup.threads.get;
  lookup.threads.get = async input => {
    const op = lookup.db.prepare('SELECT intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(lookupInput.requestId);
    const intent = op?.intentJson ? JSON.parse(op.intentJson) : null;
    if (!mutated && intent?.phase === 'prepared' && intent.steps?.some(step => !step.issued)) {
      mutated = true;
      lookupExt.updatedAt++;
    }
    return getRoot(input);
  };
  const lookupBefore = lookup.calls.filter(call => call.method === 'automations_update').length;
  const lookupOut = await lookup.call('routineReconcile', lookupInput);
  assert.equal(mutated, true);
  assert.deepEqual([lookupOut.code ?? (lookupOut.ok ? 'ok' : '?'),
    lookup.calls.filter(call => call.method === 'automations_update').length - lookupBefore], ['CONFLICT', 0]);

  const raced = await fixture(t, { root: true });
  const racedRow = unwrap(await raced.create(ritual));
  const racedExt = raced.records.get(racedRow.automationId);
  racedExt.execution.prompt = 'External';
  const racedView = unwrap(await raced.call('routineGet', { ...key(racedRow), detail: true }));
  const racedInput = { ...cas(racedView), action: 'restore_local', field: 'prompt', confirm: true,
    expectedExternalVersion: racedView.check.externalVersion };
  let applied = false;
  raced.overrides.automations_get = (input, get) => {
    const op = raced.db.prepare('SELECT intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(racedInput.requestId);
    const intent = op?.intentJson ? JSON.parse(op.intentJson) : null;
    if (!applied && intent?.phase === 'prepared' && intent.steps?.length && !intent.steps.some(step => step.issued)) {
      applied = true;
      racedExt.updatedAt++;
      racedExt.execution.prompt = ritual.prompt;
    }
    return get(input);
  };
  const racedBefore = raced.calls.filter(call => call.method === 'automations_update').length;
  const racedOut = await raced.call('routineReconcile', racedInput);
  assert.equal(applied, true);
  assert.equal(racedOut.code, 'CONFLICT');
  assert.equal(raced.calls.filter(call => call.method === 'automations_update').length - racedBefore, 0);

  const lost = await fixture(t, { root: true });
  const lostRow = unwrap(await lost.create(ritual));
  lost.records.get(lostRow.automationId).name = 'Other';
  const lostView = unwrap(await lost.call('routineGet', { ...key(lostRow), detail: true }));
  lost.overrides.automations_update = (input, ok) => { ok(input); throw timeout(); };
  const lostInput = { ...cas(lostView), action: 'restore_local', field: 'name', confirm: true,
    expectedExternalVersion: lostView.check.externalVersion };
  const lostBefore = lost.calls.filter(call => call.method === 'automations_update').length;
  assert.equal((await lost.call('routineReconcile', lostInput)).ok, false);
  delete lost.overrides.automations_update;
  lost.reload();
  unwrap(await lost.call('routineReconcile', lostInput));
  assert.equal(lost.calls.filter(call => call.method === 'automations_update').length, lostBefore + 1);
});

test('R4-5 routineList drops a row deleted while another listed automation was being read', async t => {
  const { h, a, inflight, release } = await heldRoutineList(t);
  h.db.prepare('DELETE FROM assistant_routines WHERE id=?').run(a.routineId);
  release();
  const out = unwrap(await inflight);
  assert.equal(out.some(row => row.routineId === a.routineId), false);
});

test('R5-1 paused restore_local does not mark an unissued enable as applied', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const remote = h.records.get(row.automationId);
  remote.enabled = false;
  const paused = unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: 0, paused: true, stopRunning: false }));
  const view = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const input = { ...cas(view), action: 'restore_local', field: 'enabled', confirm: true,
    expectedExternalVersion: view.check.externalVersion };
  const before = h.calls.filter(call => call.method === 'automations_resume').length;
  const blocked = await h.call('routineReconcile', input);
  assert.equal(blocked.code, 'BUSY');
  assert.equal(h.calls.filter(call => call.method === 'automations_resume').length, before);
  const intent = JSON.parse(h.db.prepare('SELECT intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?')
    .get(input.requestId).intentJson);
  assert.equal(intent.steps[0].issued ?? false, false);
  unwrap(await h.call('pauseSet', { requestId: rid(), expectedRevision: paused.revision, paused: false }));
  remote.enabled = true;
  remote.updatedAt++;
  const replay = await h.call('routineReconcile', input);
  assert.equal(replay.code, 'CONFLICT');
  assert.equal(replay.ok, false);
  assert.equal(h.calls.filter(call => call.method === 'automations_resume').length, before);
});

test('R5-2 pre-write updatedAt conflict frees the routine for a fresh preview', async t => {
  const h = await fixture(t, { root: true });
  const row = unwrap(await h.create(ritual));
  const remote = h.records.get(row.automationId);
  remote.execution.prompt = 'External';
  const view = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const input = { ...cas(view), action: 'restore_local', field: 'prompt', confirm: true,
    expectedExternalVersion: view.check.externalVersion };
  let changed = false;
  h.overrides.automations_get = (query, get) => {
    const op = h.db.prepare('SELECT intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(input.requestId);
    const intent = op?.intentJson ? JSON.parse(op.intentJson) : null;
    if (!changed && intent?.phase === 'prepared' && intent.steps?.length && !intent.steps.some(step => step.issued)) {
      changed = true;
      remote.updatedAt++;
    }
    return get(query);
  };
  const writes = h.calls.filter(call => call.method === 'automations_update').length;
  const rejected = await h.call('routineReconcile', input);
  assert.equal(changed, true);
  assert.equal(rejected.code, 'CONFLICT');
  assert.equal(h.calls.filter(call => call.method === 'automations_update').length, writes);
  const saved = h.db.prepare('SELECT state, intent_json AS intentJson FROM assistant_routine_ops WHERE request_id=?').get(input.requestId);
  assert.equal(saved.state, 'done');
  assert.equal(JSON.parse(saved.intentJson).steps[0].issued ?? false, false);
  delete h.overrides.automations_get;
  const fresh = unwrap(await h.call('routineGet', { ...key(row), detail: true }));
  const retried = unwrap(await h.call('routineReconcile', { ...cas(fresh), action: 'restore_local', field: 'prompt',
    confirm: true, expectedExternalVersion: fresh.check.externalVersion }));
  assert.equal(retried.health, null);
  assert.equal(h.records.get(row.automationId).execution.prompt, ritual.prompt);
});

test('R5-3 routineList drops a later row deleted during re-read of an earlier changed row', async t => {
  const h = await fixture(t, { root: true });
  const first = unwrap(await h.create({ ...ritual, name: 'First' }));
  const second = unwrap(await h.create({ ...ritual, name: 'Second' }));
  h.db.prepare('UPDATE assistant_routines SET created_at=1 WHERE id=?').run(first.routineId);
  h.db.prepare('UPDATE assistant_routines SET created_at=2 WHERE id=?').run(second.routineId);
  let bumped = false, deleted = false, readsFirst = 0;
  h.overrides.automations_get = (input, get) => {
    if (!bumped && input.automationId === second.automationId) {
      bumped = true;
      h.db.prepare('UPDATE assistant_routines SET revision=revision+1 WHERE id=?').run(first.routineId);
    }
    if (input.automationId === first.automationId && ++readsFirst === 2 && bumped) {
      deleted = true;
      h.db.prepare('DELETE FROM assistant_routines WHERE id=?').run(second.routineId);
    }
    return get(input);
  };
  const out = unwrap(await h.call('routineList', { assistantId, detail: true }));
  assert.equal(bumped, true);
  assert.equal(deleted, true);
  assert.equal(out.some(row => row.routineId === second.routineId), false);
  const keptFirst = out.find(row => row.routineId === first.routineId);
  assert.ok(keptFirst);
  assert.equal(keptFirst.revision, h.db.prepare('SELECT revision FROM assistant_routines WHERE id=?').get(first.routineId).revision);
  assert.equal(keptFirst.check.configAligned, 'unchecked');
  assert.equal(keptFirst.check.checkDepth, 'none');
});

test('R6-1 routineList skips a routine deleted while that same routine is being re-read', async t => {
  const h = await fixture(t, { root: true });
  const first = unwrap(await h.create({ ...ritual, name: 'First' }));
  const second = unwrap(await h.create({ ...ritual, name: 'Second' }));
  h.db.prepare('UPDATE assistant_routines SET created_at=1 WHERE id=?').run(first.routineId);
  h.db.prepare('UPDATE assistant_routines SET created_at=2 WHERE id=?').run(second.routineId);
  let bumped = false, deleted = false, readsFirst = 0;
  h.overrides.automations_get = (input, get) => {
    if (!bumped && input.automationId === second.automationId) {
      bumped = true;
      h.db.prepare('UPDATE assistant_routines SET revision=revision+1 WHERE id=?').run(first.routineId);
    }
    if (input.automationId === first.automationId && ++readsFirst === 2 && bumped) {
      deleted = true;
      h.db.prepare('DELETE FROM assistant_routines WHERE id=?').run(first.routineId);
    }
    return get(input);
  };
  const listed = await h.call('routineList', { assistantId, detail: true });
  assert.equal(bumped, true);
  assert.equal(deleted, true);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.data.map(row => row.routineId), [second.routineId]);
});
