import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { RE2 } from 're2-wasm';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  assistantAvatar, assistantTemplate, assistantsRpc, blueprintSchema, blueprintSet, dryReport, normalizeAllowedTellThreads,
  parseAllowedTellThreadsJson, rpcFailure, routineView, tellThreadIdPattern, runView, watchAlert, watchConfig, watchErrorCode,
} from '../rpc.ts';
import { z } from 'zod';
import { handoffEligibilityInput, handoffPrepareInput, handoffSendInput, templateExportSelection, templatePreviewInput,
  workPrepareInput, workStartInput } from '../ui-logic.ts';
import { builtinTemplates } from '../builtin-templates.ts';
import { architectBlueprint, architectWatcher, assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';
import { harness, migrate, workFixture } from './server-fixture.mjs';
import { storageMigrations } from '../storage-migrations.ts';
import { hashDto } from '../assistant-storage.ts';

const save = assistantsRpc.save.input;
const list = assistantsRpc.list.output;
const start = assistantsRpc.start.input;
const initialProfile = { profileRevision: 0, templateId: null, onboardingState: 'none' };

test('pause, quota and session RPC schemas are strict and preserve JSON on the wire', () => {
  const requestId = 'a931020b-9872-45ac-a8ca-00669fa640a7';
  const routineId = 'routine_' + 'a'.repeat(32);
  const pause = { paused: true, epoch: 1, revision: 1, pausedAt: 50, activeAutonomousCount: 0,
    routines: [{ routineId, assistantId, wasEnabled: true, pauseResult: 'paused', resumedAt: null }] };
  const desiredDigest = 'a'.repeat(64);
  const cases = [
    ['pauseGet', {}, pause],
    ['pauseSet', { requestId, expectedRevision: 0, paused: true, stopRunning: true },
      { ...pause, stoppedCount: 1, stopFailures: [{ threadId: 'thr_auto', code: 'failed' }] }],
    ['pauseResumeRoutines', { requestId, epoch: 1, routineIds: [routineId] },
      { epoch: 1, items: [{ routineId, status: 'resumed' }] }],
    ['quotaList', { refresh: true }, { items: [{ resourceId: 'quota', pluginId: 'provider-codex', providerId: 'codex',
      hostId: null, status: 'ok', remainingPct: 12.5, resetsAt: 100, observedAt: 50, fetchedAt: 51 }] }],
    ['sessionStatus', { assistantId }, { status: 'stale', desiredDigest, confirmedDigest: null, preparedDigest: null,
      omittedActiveCount: 1, canRelease: false, canClear: true, presumedByIdleReaper: false }],
    ['sessionApply', { requestId, assistantId, expectedDigest: desiredDigest, mode: 'clear', confirm: true },
      { status: 'applying', mode: 'clear' }],
  ];
  const roundTrip = value => JSON.parse(JSON.stringify(z.json().parse(value)));
  for (const [method, input, data] of cases) {
    const { input: inputSchema, output } = assistantsRpc[method];
    assert.deepEqual(roundTrip(inputSchema.parse(input)), input, method);
    const success = { ok: true, data };
    assert.deepEqual(roundTrip(output.parse(success)), success, method);
    const failure = { ok: false, code: 'CONFLICT', message: 'Changed', retryable: false, currentRevision: 1 };
    assert.deepEqual(roundTrip(output.parse(failure)), failure, method);
    assert.equal(inputSchema.safeParse({ ...input, extra: true }).success, false, method);
    assert.equal(output.safeParse({ ok: true, data: { ...data, extra: true } }).success, false, method);
  }
  assert.deepEqual(assistantsRpc.pauseGet.tags(), ['pause']);
  assert.deepEqual(assistantsRpc.quotaList.tags(), ['quotas']);
  assert.ok(assistantsRpc.sessionStatus.tags({ assistantId }).includes(assistantId));
  assert.deepEqual(assistantsRpc.quotaList.input.parse({}), {});
  const resume = assistantsRpc.pauseResumeRoutines.input;
  assert.equal(resume.safeParse({ requestId, epoch: -1, routineIds: [routineId] }).success, false);
  assert.equal(resume.safeParse({ requestId, epoch: 1, routineIds: Array.from({ length: 51 }, (_, i) => 'routine-' + i) }).success, false);
  assert.equal(resume.safeParse({ requestId, epoch: 1, routineIds: [routineId, routineId] }).success, false);
  assert.equal(assistantsRpc.sessionApply.input.safeParse({ ...cases[5][1], expectedDigest: 'invalid' }).success, false);
  const legacyRelease = { requestId, assistantId, expectedDigest: desiredDigest, mode: 'release' };
  assert.deepEqual(assistantsRpc.sessionApply.input.parse(legacyRelease), legacyRelease);
  const releaseFailure = { ok: false, code: 'INVALID_CONFIG', retryable: false,
    message: 'На текущей версии BB обновление настроек требует сброса контекста.' };
  assert.deepEqual(roundTrip(assistantsRpc.sessionApply.output.parse(releaseFailure)), releaseFailure);
  assert.equal(assistantsRpc.quotaList.output.safeParse({ ok: true, data: { items: [
    { ...cases[3][2].items[0], accountKey: 'private' },
  ] } }).success, false);
});

test('routine automation lastError accepts exactly 240 chars and rejects 241', () => {
  const view = {
    assistantId, routineId: 'routine_' + 'a'.repeat(32), projectId: null, automationId: null,
    kind: 'ritual', revision: 1, state: 'ready', spec: null,
    automation: { name: 'Routine', enabled: true,
      trigger: { triggerType: 'schedule', cron: '* * * * *', timezone: 'UTC' },
      nextRunAt: null, lastRunStatus: null, lastError: 'x'.repeat(240) },
    health: null, actions: ['delete'], pendingRequestId: null,
  };
  assert.deepEqual(assistantsRpc.routineGet.output.parse({ ok: true, data: view }), { ok: true, data: view });
  const tooLong = { ...view, automation: { ...view.automation, lastError: 'x'.repeat(241) } };
  assert.equal(assistantsRpc.routineGet.output.safeParse({ ok: true, data: tooLong }).success, false);
});

test('migration #13 detaches bound watch targets into legacy routines and preserves fifteen pinned hashes', () => {
  const hashes = [
    '532bcc7f9b0a3bccb9e6c5cdd18db24e31041ceb1edfc3e925a3b0b93a656de6',
    '1ea8019e701716bca4907a3cc5ce4a30357fa1bb2e818d876771e9e00c54e968',
    '2c38e821433f0c3d7c36d66a3bd5db66d223a7a2f7c6907035fd3c5a182dc356',
    '7e27a0d9cedaa9fccae2b9e2e74f0dc020a4dcfd94126a39e1ff3ffd14632b48',
    'bf37f803715004fd4e909696e9fa9d2844831d5f109a1e19b819bf83ab2f029f',
    '988ab3088cc3c26d95625f7e872021d993eb6047b2b2190e5c592305e45d43a6',
    '0d37b7e32556c07eddd8390b6160b90115ce8c8d88daca6fbf5ba70f2f13ac67',
    'cc65e40ac57aba589a002a470bbd73905829ccfee0d70a9555c1ce1407f814f4',
    'ce54a38d86dd9a768d10b44435568896196e1fdad6c2879506e2163f8168874c',
    '48dffd4c088a99c9c5795e6d565fc8096eee4ba6c92a816f431a01c1871636e2',
    '7ddfd905994542008f555cb97dc73ba3ad395cccdec9470af267db66c1ef7796',
    '5e4ceafd8067d60625ea70effd1de42e6e83ea4fccac653b298642a5eac195e0',
    '99fa95e37c2bd962ed5fdbb86d77e53ca64244ea5c43250378c9f0781c4d83b1',
    '80f082f3b3234d38d0d6632936e361601313f55d6340d582e543f5f408a5c6a9',
    '10b74cb41f4a2523363c5347ad28dcbcd61d316d7706d78fcba6d7a5080f7d14',
  ];
  assert.deepEqual(storageMigrations.map(sql => createHash('sha256').update(sql).digest('hex')), hashes);
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db, storageMigrations.slice(0, 8));
    db.exec(`INSERT INTO assistant_profiles(id,name,instructions,preferences_json,created_at,updated_at,watch_project_id,watch_automation_id,watch_revision)
      VALUES ('p','Profile','SOP','{}',1,2,'proj_watch','auto_watch',3);
      INSERT INTO assistant_root_sessions(assistant_id,root_thread_id,updated_at) VALUES ('p','thr_root',1);
      INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision)
      VALUES ('mu','p','note/user','User note','keep','user',1,1,1,1,0),
        ('ma','p','note/assistant','Pal note','suggest','assistant',0,0,1,1,0);
      INSERT INTO assistant_pause_routines(epoch, routine_id,assistant_id,was_enabled,pause_result,created_at)
      VALUES (1,'routine_p','p',1,'paused',1);`);
    migrate(db, storageMigrations);
    migrate(db, storageMigrations);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT allowed_tell_threads_json FROM assistant_profiles WHERE id=?').get('p').allowed_tell_threads_json, '[]');
    assert.throws(() => db.exec("UPDATE assistant_profiles SET allowed_tell_threads_json='{}' WHERE id='p'"), /CHECK/i);
    assert.throws(() => db.exec("UPDATE assistant_profiles SET allowed_tell_threads_json='not json' WHERE id='p'"), /CHECK/i);
    db.exec("UPDATE assistant_profiles SET allowed_tell_threads_json='[\"thr_orchestrator\"]' WHERE id='p'");
    assert.equal(db.prepare('SELECT status FROM assistant_root_sessions').get().status, 'unknown');
    assert.equal(db.prepare('SELECT pause_result FROM assistant_pause_routines').get().pause_result, 'paused');
    assert.deepEqual(db.prepare('SELECT id,source,pinned,active,revision FROM assistant_memory_blocks ORDER BY id').all().map(row => ({ ...row })), [
      { id: 'ma', source: 'assistant', pinned: 0, active: 0, revision: 0 },
      { id: 'mu', source: 'user', pinned: 1, active: 1, revision: 0 },
    ]);
    db.exec("INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision) VALUES ('ms','p','state/cursor','State','cursor','assistant_state',0,1,2,2,0)");
    assert.throws(() => db.exec("INSERT INTO assistant_memory_blocks(id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision) VALUES ('mx','p','x','x','x','system',0,1,2,2,0)"), /CHECK/i);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='memory_profile'").get());
    const profile = db.prepare('SELECT autonomy_egress_scope AS scope, autonomy_daily_egress_limit AS egressLimit FROM assistant_profiles WHERE id=?').get('p');
    assert.deepEqual({ ...profile }, { scope: 'allowlist_and_children', egressLimit: 20 });
    assert.equal(db.prepare('SELECT content_digest FROM assistant_root_sessions WHERE assistant_id=?').get('p').content_digest, null);
    assert.throws(() => db.exec("UPDATE assistant_profiles SET autonomy_egress_scope='sometimes' WHERE id='p'"), /CHECK/i);
    assert.throws(() => db.exec('UPDATE assistant_profiles SET autonomy_daily_egress_limit=0 WHERE id=?'.replace('?', "'p'")), /CHECK/i);
    assert.throws(() => db.exec('UPDATE assistant_profiles SET autonomy_daily_egress_limit=201 WHERE id=?'.replace('?', "'p'")), /CHECK/i);
    db.exec("UPDATE assistant_profiles SET autonomy_egress_scope='project',autonomy_daily_egress_limit=7 WHERE id='p'");
    for (const index of ['idx_routine_ops_updated', 'idx_autonomy_receipts_created', 'idx_template_receipts_created',
      'idx_watch_receipts_created', 'idx_push_deliveries_created'])
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index), index);
    const legacy = db.prepare("SELECT * FROM assistant_routines WHERE assistant_id='p'").get();
    assert.match(legacy.id, /^routine_[a-f\d]{32}$/);
    assert.deepEqual([legacy.kind, legacy.project_id, legacy.automation_id, legacy.state, legacy.revision,
      legacy.created_at, legacy.updated_at], ['legacy', 'proj_watch', 'auto_watch', 'ready', 0, 2, 2]);
    assert.deepEqual({ ...db.prepare('SELECT watch_project_id,watch_automation_id,watch_revision FROM assistant_profiles WHERE id=?').get('p') },
      { watch_project_id: null, watch_automation_id: null, watch_revision: 3 });
    const applied = db.prepare('SELECT statement_hash FROM _bb_migrations ORDER BY id').all().map(row => row.statement_hash);
    assert.deepEqual(applied, hashes);
  } finally { db.close(); }
});

test('allowed target thread normalization is trimmed, deduplicated, RE2-safe and fails closed', () => {
  assert.doesNotThrow(() => new RE2(tellThreadIdPattern.source, 'u'));
  assert.deepEqual(normalizeAllowedTellThreads([' thr_orchestrator ', 'thr_orchestrator', 'thr_ops']), ['thr_orchestrator', 'thr_ops']);
  for (const values of [['not_a_thread'], ['thr_bad/id'], ['   '], ['thr_' + 'x'.repeat(125)]])
    assert.equal(normalizeAllowedTellThreads(values), null);
  assert.deepEqual(parseAllowedTellThreadsJson('[" thr_orchestrator ","bad","thr_orchestrator","thr_ops"]'), ['thr_orchestrator', 'thr_ops']);
  assert.deepEqual(parseAllowedTellThreadsJson('not json'), []);
  assert.deepEqual(parseAllowedTellThreadsJson('{}'), []);
  assert.equal(parseAllowedTellThreadsJson(JSON.stringify(Array.from({ length: 25 }, (_, i) => 'thr_' + i))).length, 20);
});

test('todayGet is a strict local snapshot query subscribed to all related invalidation tags', () => {
  const { input, output, tags } = assistantsRpc.todayGet;
  assert.deepEqual(input.parse(z.json().parse({})), {});
  assert.equal(input.safeParse({ refresh: true }).success, false);
  assert.equal(input.safeParse({ extra: undefined }).success, false);
  assert.equal(input.safeParse(null).success, false);
  for (const tag of ['today', 'pause', 'approvals', 'inbox', 'inbox-counts', 'decisions', 'quotas', 'routines'])
    assert.ok(tags({}).includes(tag), tag);
  const routinesHealth = { healthyCount: 0, uncheckedCount: 0, checkedAt: null, issues: [] };
  const snapshot = { asOf: 0, pause: { paused: false, epoch: 0, revision: 0, pausedAt: null,
    activeAutonomousCount: 0, unresumedCount: 0, routines: [] }, approvals: [], urgent: { items: [], trips: [] },
    team: [], upcomingRoutines: [], activeWork: [], recentResults: [], routinesHealth,
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, decisionRetentionDays: 30, revision: 0, budgets: [], quotas: [] } };
  assert.deepEqual(output.parse(z.json().parse({ ok: true, data: snapshot })), { ok: true, data: snapshot });
  const row = { routineId: 'r1', assistantId, assistantName: 'Pal', name: 'Watch', scheduleState: 'unknown',
    nextRunAt: null, problem: null };
  const enriched = { ...snapshot, team: [{ assistantId, effectiveLevel: 'L0', tripped: false }], upcomingRoutines: [row] };
  assert.deepEqual(output.parse({ ok: true, data: enriched }).data, enriched);
  assert.equal(output.safeParse({ ok: true, data: { ...enriched, upcomingRoutines: [{ ...row, scheduleState: 'absent' }] } }).success, false);
  assert.equal(output.safeParse({ ok: true, data: { ...snapshot, urgent: { ...snapshot.urgent, unknown: true } } }).success, false);
  assert.equal(output.safeParse({ ok: true, data: { ...snapshot, approvals: [{}] } }).success, false);
  assert.equal(assistantsRpc.todayRefreshRoutines.input.safeParse({ refresh: true }).success, false);
  assert.deepEqual(assistantsRpc.todayRefreshRoutines.output.parse({ ok: true, data: routinesHealth }), { ok: true, data: routinesHealth });
});

test('all autonomy and decision RPC contracts have strict JSON inputs and result schemas', () => {
  const requestId = 'a931020b-9872-45ac-a8ca-00669fa640a7';
  const expectedRevision = 0;
  const policy = { level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true,
    allowedTellThreads: ['thr_orchestrator'], egressScope: 'project', dailyEgressLimit: 7 };
  const state = { ...policy, autonomyRevision: 1, trippedAt: null, trippedReason: null };
  const global = { maxParallel: 2, decisionRetentionDays: 30, paused: false, epoch: 0, pausedAt: null, updatedAt: 0, revision: 0 };
  const decision = { id: 'decision', epoch: 0, assistantId, level: 'L2', action: 'config_apply', policy: 'autonomy_settings',
    outcome: 'allowed', reason: 'Saved', sourceItemId: null, threadId: null, dedupeKey: null, deferredUntil: null,
    expiresAt: null, metadata: { before: 'L1' }, createdAt: 1, updatedAt: 1 };
  const failure = { ok: false, code: 'CONFLICT', message: 'Revision changed', retryable: false, currentRevision: 1 };
  const cases = [
    ['autonomyGet', { assistantId }, { ...state, effectiveLevel: 'L2', usedToday: 0, localDayStartMs: 0, timezone: 'UTC',
      availability: { projectId: 'proj_test', hostId: 'host_test', status: 'available' } }],
    ['autonomySave', { assistantId, requestId, expectedRevision, ...policy, confirm: true }, state],
    ['autonomyResetTrip', { assistantId, requestId, expectedRevision }, state],
    ['globalSettingsGet', {}, global],
    ['globalSettingsSave', { requestId, expectedRevision, maxParallel: 2, decisionRetentionDays: 30 }, global],
    ['decisionList', {}, { items: [decision], nextCursor: null }],
    ['decisionGet', { decisionId: decision.id }, decision],
  ];
  const jsonRoundTrip = value => JSON.parse(JSON.stringify(z.json().parse(value)));
  for (const [method, input, data] of cases) {
    const spec = assistantsRpc[method];
    assert.deepEqual(spec.input.parse(jsonRoundTrip(input)), input, method);
    const success = { ok: true, data };
    assert.deepEqual(spec.output.parse(jsonRoundTrip(success)), success, method);
    assert.deepEqual(spec.output.parse(jsonRoundTrip(failure)), failure, method);
    assert.equal(spec.input.safeParse({ ...input, extra: true }).success, false, method);
    assert.equal(spec.output.safeParse({ ok: true, data: { ...data, extra: true } }).success, false, method);
    assert.equal(spec.output.safeParse({ ...failure, extra: true }).success, false, method);
  }
  const invalid = [
    ['autonomyGet', { assistantId: 'none' }],
    ...[{ expectedRevision: -1 }, { requestId: 'bad' }, { dailyBudget: 21 }, { dailyBudget: 1.5 }, { loopWindowHours: 0 },
      { quotaFloorPct: 96 }, { quotaAction: 'continue' }, { level: 'L4' }, { confirm: 'true' },
      { allowedTellThreads: 'thr_orchestrator' }, { allowedTellThreads: ['thr_orchestrator', undefined] },
      { allowedTellThreads: Array.from({ length: 21 }, (_, index) => 'thr_' + index) },
      { egressScope: 'sometimes' }, { dailyEgressLimit: 0 }, { dailyEgressLimit: 201 }, { dailyEgressLimit: 1.5 }]
      .map(patch => ['autonomySave', { ...cases[1][1], ...patch }]),
    ['autonomyResetTrip', { assistantId, requestId }],
    ['globalSettingsSave', { ...cases[4][1], maxParallel: 0 }],
    ['globalSettingsSave', { ...cases[4][1], decisionRetentionDays: 366 }],
    ['decisionList', { since: 2, until: 1 }], ['decisionList', { action: 'spawn' }], ['decisionList', { outcome: 'failed' }],
    ['decisionList', { limit: 101 }], ['decisionGet', { decisionId: '' }],
  ];
  for (const [method, input] of invalid) assert.equal(assistantsRpc[method].input.safeParse(input).success, false, method);
  assert.equal(assistantsRpc.decisionGet.output.safeParse({ ok: true, data: { ...decision, ticket: 'secret' } }).success, false);
  assert.equal(assistantsRpc.decisionList.output.safeParse({ ok: true, data: { items: [{ ...decision, claimTicket: 'secret' }], nextCursor: null } }).success, false);
});

test('legacy autonomyResetTrip receipts are normalized before output schema validation', async t => {
  const h = harness(t, { legacy: true });
  const input = { assistantId, requestId: 'a931020b-9872-45ac-a8ca-00669fa640a7', expectedRevision: 0 };
  const legacy = { level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait',
    respectQuiet: true, autonomyRevision: 1, trippedAt: null, trippedReason: null };
  h.db.prepare('INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
    .run(input.requestId, hashDto({ method: 'autonomyResetTrip', input }), JSON.stringify(legacy), 123);
  const reply = await h.call('autonomyResetTrip', input);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(assistantsRpc.autonomyResetTrip.output.parse(reply), reply);
  assert.deepEqual(reply.data, { ...legacy, allowedTellThreads: [], egressScope: 'allowlist_and_children', dailyEgressLimit: 20 });
});

test('legacy autonomySave receipts accept replay with an empty allowed target list', async t => {
  const h = harness(t, { legacy: true });
  const legacyInput = { assistantId, requestId: 'a931020b-9872-45ac-a8ca-00669fa640a7', expectedRevision: 0,
    level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true,
    confirm: true };
  const input = { ...legacyInput, allowedTellThreads: [] };
  const legacy = { level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait',
    respectQuiet: true, autonomyRevision: 1, trippedAt: null, trippedReason: null };
  h.db.prepare('INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
    .run(input.requestId, hashDto({ method: 'autonomySave', input: legacyInput }), JSON.stringify(legacy), 123);
  const reply = await h.call('autonomySave', input);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(assistantsRpc.autonomySave.output.parse(reply), reply);
  assert.deepEqual(reply.data, { ...legacy, allowedTellThreads: [], egressScope: 'allowlist_and_children', dailyEgressLimit: 20 });
});

test('legacy autonomySave hash fallback rejects modern receipts and non-empty target lists', async t => {
  const h = harness(t, { legacy: true });
  const legacyInput = { assistantId, requestId: 'a931020b-9872-45ac-a8ca-00669fa640a7', expectedRevision: 0,
    level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true,
    confirm: true };
  const legacy = { level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait',
    respectQuiet: true, autonomyRevision: 1, trippedAt: null, trippedReason: null };
  const seed = (requestId, receipt) => {
    h.db.prepare('INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
      .run(requestId, hashDto({ method: 'autonomySave', input: { ...legacyInput, requestId } }), JSON.stringify(receipt), 123);
  };
  const modernRequestId = '0b98dd57-3700-45ba-9d78-187876022c35';
  seed(modernRequestId, { ...legacy, allowedTellThreads: [] });
  const modernReplay = await h.call('autonomySave', { ...legacyInput, requestId: modernRequestId, allowedTellThreads: [] });
  assert.equal(modernReplay.ok, false);
  assert.equal(modernReplay.code, 'CONFLICT');
  const nonEmptyRequestId = '47b50d59-9ea1-4e42-a1a2-4bbc25f0cf0e';
  seed(nonEmptyRequestId, legacy);
  const nonEmptyReplay = await h.call('autonomySave', { ...legacyInput, requestId: nonEmptyRequestId,
    allowedTellThreads: ['thr_orchestrator'] });
  assert.equal(nonEmptyReplay.ok, false);
  assert.equal(nonEmptyReplay.code, 'CONFLICT');
});

test('approval RPCs round-trip strict JSON and keep native form proof private', () => {
  const approvalId = 'a931020b-9872-45ac-a8ca-00669fa640a7';
  const decisionId = '0b98dd57-3700-45ba-9d78-187876022c35';
  const payload = { kind: 'file_edit', title: 'Correct example', plan: ['Edit one file'], risk: 'Low',
    files: ['README.md'], diffExcerpt: '+<script>', rollback: 'Revert the edit' };
  const summary = { approvalId, decisionId, assistantId, threadId: 'thr_work', kind: payload.kind, title: payload.title,
    status: 'pending', revision: 0, createdAt: 1, expiresAt: 100, decidedAt: null, executedAt: null };
  const decide = { approvalId, expectedRevision: 0, requestId: decisionId, choice: 'approve' };
  const cases = [
    ['approvalList', { assistantId, status: 'pending', limit: 10 }, { items: [summary], nextCursor: null }],
    ['approvalGet', { approvalId }, { ...summary, payload, note: null, execution: null, canApprove: true }],
    ['approvalDecide', decide, { approvalId, status: 'approved', revision: 1 }],
  ];
  for (const [method, input, data] of cases) {
    const rpc = assistantsRpc[method];
    assert.deepEqual(rpc.input.parse(JSON.parse(JSON.stringify(z.json().parse(input)))), input);
    const result = { ok: true, data };
    assert.deepEqual(rpc.output.parse(JSON.parse(JSON.stringify(z.json().parse(result)))), result);
    assert.equal(rpc.input.safeParse({ ...input, extra: true }).success, false);
    assert.equal(rpc.output.safeParse({ ok: true, data: { ...data, nonce: approvalId } }).success, false);
  }
  assert.deepEqual(assistantsRpc.approvalList.input.parse({}), {});
  assert.deepEqual(assistantsRpc.approvalGet.tags(), ['approvals']);
  assert.deepEqual(assistantsRpc.approvalList.tags(), ['approvals']);
  assert.equal(assistantsRpc.approvalList.input.safeParse({ limit: 101 }).success, false);
  assert.equal(assistantsRpc.approvalList.input.safeParse({ status: 'allowed' }).success, false);
  assert.equal(assistantsRpc.approvalGet.input.safeParse({ approvalId: 'bad' }).success, false);
  for (const patch of [{ expectedRevision: -1 }, { requestId: 'bad' }, { choice: 'cancel' }, { note: 'a'.repeat(1001) }])
    assert.equal(assistantsRpc.approvalDecide.input.safeParse({ ...decide, ...patch }).success, false);
  assert.equal(assistantsRpc.approvalList.output.safeParse({ ok: true,
    data: { items: [{ ...summary, hash: 'a'.repeat(64) }], nextCursor: null } }).success, false);
});

test('handoff RPC inputs are strict and client-built values survive JSON round trips', () => {
  const thread = { kind: 'thread', threadId: 'thr_source' };
  const message = { ...thread, kind: 'message', seq: 4, messageId: 'msg_4' };
  const ticket = '0b98dd57-3700-45ba-9d78-187876022c35';
  const requestId = 'a931020b-9872-45ac-a8ca-00669fa640a7';
  const comment = '📌 Проверьте данные';
  const { input: _input, sendAt: _sendAt, ...execution } = composerRequest;
  const first = handoffSendInput(ticket, requestId, comment, { ...execution, environment: {
    ...execution.environment, workspace: { ...execution.environment.workspace, branch: undefined },
  }, executionInputSources: { ...execution.executionInputSources, permissionMode: undefined } });

  for (const [method, value] of [
    ['handoffEligibility', handoffEligibilityInput(['thr_source', 'thr_source'])],
    ['handoffPrepare', handoffPrepareInput(assistantId, thread)],
    ['handoffPrepare', handoffPrepareInput(assistantId, { ...message, selectedText: undefined })],
    ['handoffPrepare', handoffPrepareInput(assistantId, { ...message, selectedText: '😀'.repeat(6000) })],
    ['handoffSend', handoffSendInput(ticket, requestId, comment)],
    ['handoffSend', first],
  ]) {
    const roundTrip = JSON.parse(JSON.stringify(z.json().parse(value)));
    assert.deepEqual(roundTrip, value);
    assert.deepEqual(assistantsRpc[method].input.parse(roundTrip), value);
  }
  assert.deepEqual(first.execution, execution);
  const prepare = assistantsRpc.handoffPrepare.input;
  for (const source of [{ ...thread, seq: 4 }, { ...message, seq: 0 }, { ...message, seq: 3.5 },
    { ...message, messageId: '' }, { ...message, selectedText: '😀'.repeat(6001) }, { ...message, text: 'untrusted' }])
    assert.equal(prepare.safeParse({ assistantId, source }).success, false);
  assert.equal(prepare.safeParse({ assistantId, source: thread, rootThreadId: 'thr_forged' }).success, false);

  const send = assistantsRpc.handoffSend.input;
  assert.equal(send.safeParse({ ...first, kind: 'existing' }).success, false);
  assert.equal(send.safeParse({ ...first, ticket: 'not-a-ticket' }).success, false);
  assert.equal(send.safeParse({ ...first, rootThreadId: 'thr_forged' }).success, false);
  for (const patch of [{ input: composerRequest.input }, { sendAt: Date.now() }, { attachments: [] },
    { permissionMode: 'invalid' }, { sessionOptions: { value: [] } }, { executionInputSources: { model: 'invalid' } },
    { environment: { ...execution.environment, arbitrary: true } }])
    assert.equal(send.safeParse({ ...first, execution: { ...execution, ...patch } }).success, false);
});

test('save accepts legacy profiles and trims name and instructions', () => {
  assert.deepEqual(save.parse({ ...profileInput, name: ' bb Watch ', instructions: '\nCheck releases and pull requests. ' }), profileInput);
  assert.equal(save.parse({ ...profileInput, id: 'thr_bb-watch', avatar: null }).avatar, null);
  assert.deepEqual(save.parse({ ...profileInput, avatar }).avatar, avatar);
  assert.equal(Object.hasOwn(save.parse({ ...profileInput, allowedTellThreads: ['thr_forge'] }), 'allowedTellThreads'), false);
});

test('save rejects invalid profile IDs, names, instructions and preferences', () => {
  const invalid = [
    { id: 'asst_not-a-uuid' }, { id: 'thr_' }, { id: 'thr_a/b' }, { id: 'profile_123' },
    { name: '  ' }, { name: 'x'.repeat(81) }, { instructions: 'x'.repeat(3501) },
    { preferences: { ...profileInput.preferences, projectId: '' } },
    { preferences: { ...profileInput.preferences, model: { providerId: '', model: 'model', reasoningLevel: 'high' } } },
  ];
  for (const patch of invalid) {
    assert.equal(save.safeParse({ ...profileInput, ...patch }).success, false, JSON.stringify(patch));
  }
  assert.equal(save.parse({ ...profileInput, expectedProfileRevision: 3 }).expectedProfileRevision, 3);
  assert.equal(save.safeParse({ ...profileInput, expectedProfileRevision: -1 }).success, false);
});

test('modelCatalog has a strict, JSON-safe route union and coherently scoped manual inputs', () => {
  const { input, output } = assistantsRpc.modelCatalog;
  const host = { kind: 'host', hostId: 'host_lm', projectId: 'proj_test' };
  const environment = { kind: 'environment', environmentId: 'env_test' };
  const choice = { providerId: 'opencode2', selectedModel: 'openrouter/model:free', reasoningLevel: 'medium' };
  for (const value of [{ route: host, tier: 'architect' }, { route: environment, tier: 'light', ...choice },
    { route: host, tier: 'deep', ...choice, serviceTier: 'fast', refresh: true }]) {
    assert.deepEqual(input.parse(z.json().parse(value)), value);
    assert.deepEqual(input.parse(JSON.parse(JSON.stringify(value))), value);
  }
  for (const value of [
    { route: { ...host, environmentId: 'env_test' } }, { route: { ...environment, projectId: 'proj_test' } },
    { route: { ...host, projectId: undefined } }, { route: { kind: 'host' } }, { route: { ...host, hostId: 'u@domain.test' } },
    { providerId: undefined }, { providerId: null }, { selectedModel: 'a' }, { reasoningLevel: 'medium' },
    { providerId: 'codex', selectedModel: '/host/private' }, { cursor: 'unknown' }, { refresh: true },
    { ...choice, refresh: true, cursor: 'a'.repeat(64) + '.25' }, { detail: 'secret' }, { tier: 'high' },
  ]) assert.equal(input.safeParse({ route: environment, tier: 'architect', ...value }).success, false, JSON.stringify(value));
  assert.equal(z.toJSONSchema(input, { io: 'input' }).type, 'object');
  assert.doesNotThrow(() => z.toJSONSchema(output));
});

test('avatar v1 accepts preset, icon, emoji sequences and initials', () => {
  const variants = [
    avatar,
    { v: 1, kind: 'icon', icon: 'BotMessageSquare', color: '#22Cc99' },
    { v: 1, kind: 'emoji', emoji: '👩🏽‍💻', color: 'violet_2' },
    { v: 1, kind: 'initials', color: 'slate' },
  ];
  for (const variant of variants) assert.deepEqual(assistantAvatar.parse(variant), variant);
});

test('avatar rejects unknown versions and kinds, invalid IDs, colors and lengths', () => {
  const invalid = [
    { ...avatar, v: 2 }, { ...avatar, kind: 'image' },
    { ...avatar, presetId: '' }, { ...avatar, presetId: '../bot' }, { ...avatar, presetId: 'x'.repeat(81) },
    { ...avatar, color: '' }, { ...avatar, color: '#ABC' }, { ...avatar, color: '#FFFFFF00' },
    { ...avatar, color: '#00FFFF\n' }, { ...avatar, color: '#00FFGG' },
    { ...avatar, color: 'rgb(0,0,0)' }, { ...avatar, color: 'sky blue' }, { ...avatar, color: 'x'.repeat(33) },
    { v: 1, kind: 'icon', icon: 'bot/chat', color: 'blue' },
    { v: 1, kind: 'emoji', emoji: ' ', color: 'blue' },
    { v: 1, kind: 'emoji', emoji: '🤖'.repeat(33), color: 'blue' },
  ];
  for (const value of invalid) assert.equal(assistantAvatar.safeParse(value).success, false, JSON.stringify(value));
  assert.equal(save.safeParse({ ...profileInput, avatar: invalid[0] }).success, false);
});

test('list requires revision and onboarding fields and an integer nonnegative timestamp', () => {
  const { avatar, ...remaining } = { ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 0 };
  const profile = { ...remaining, ...initialProfile, avatar, instructionsRevision: 0, instructionsUpdatedAt: null };
  assert.deepEqual(list.parse([profile]), [profile]);
  assert.equal(list.safeParse([remaining]).success, false);
  for (const patch of [{ archived: 'false' }, { updatedAt: -1 }, { updatedAt: 0.5 }, { profileRevision: -1 }, { onboardingState: 'invalid' }]) {
    assert.equal(list.safeParse([{ ...profile, ...patch }]).success, false);
  }
});

test('start preserves session options, scheduling, custom reasoning and attachments', () => {
  const input = { id: assistantId, request: composerRequest };
  assert.deepEqual(start.parse(input), input);
  const { sendAt, sessionOptions, ...immediate } = composerRequest;
  assert.deepEqual(start.parse({ id: assistantId, request: immediate }).request, immediate);
});

test('start rejects invalid send times and missing or malformed composer input', () => {
  for (const patch of [{ sendAt: -1 }, { sendAt: 1.25 }, { sessionOptions: [] }, { input: [] }, { input: [{}] }]) {
    const input = { id: assistantId, request: { ...composerRequest, ...patch } };
    assert.equal(start.safeParse(input).success, false, JSON.stringify(patch));
  }
});

test('legacy RPC inputs and outputs preserve their original shapes and unknown-key behavior', () => {
  const checks = [
    ['list', {}, [{ ...profileInput, ...initialProfile, instructionsRevision: 0, instructionsUpdatedAt: null, threadId: 'thr_linked', avatar: null, archived: false, updatedAt: 2 }]],
    ['catalog', {}, { projects: [{ id: 'proj_one', name: 'Project' }], hosts: [{ id: 'host_one', name: 'Host' }], personalProjectId: null }],
    ['save', profileInput, { id: assistantId }],
    ['discardDraft', { id: 'thr_legacy' }, { discarded: false }],
    ['start', { id: assistantId, request: composerRequest }, { threadId: 'thr_new' }],
  ];
  for (const [name, input, output] of checks) {
    const method = assistantsRpc[name];
    assert.deepEqual(method.input.parse({ ...input, legacyExtra: true }), input, name);
    assert.deepEqual(method.output.parse(output), output, name);
  }
  assert.deepEqual(assistantAvatar.parse({ ...avatar, legacyExtra: true }), avatar);
  assert.equal(Object.hasOwn(save.parse(profileInput), 'avatar'), false);
  assert.equal(save.parse({ ...profileInput, avatar: null }).avatar, null);
});

test('handoffEligibility accepts only a bounded JSON batch and returns strict per-thread decisions', () => {
  const { input, output, tags } = assistantsRpc.handoffEligibility;
  const request = handoffEligibilityInput(['thr_a', 'thr_b', 'thr_a']);
  assert.deepEqual(input.parse(z.json().parse(request)), request);
  assert.deepEqual(input.parse(JSON.parse(JSON.stringify(request))), request);
  assert.deepEqual(tags(request), ['handoff-source:thr_a', 'handoff-source:thr_b']);
  assert.equal(input.safeParse({ threadIds: Array(200).fill('thr_test') }).success, true);
  for (const value of [{}, { threadIds: [] }, { threadIds: [''] }, { threadIds: [undefined] },
    { threadIds: ['x'.repeat(129)] }, { threadIds: Array(201).fill('thr_test') }, { ...request, environmentId: undefined }]) {
    assert.equal(input.safeParse(value).success, false);
  }
  const eligible = [{ threadId: 'thr_a', allowed: true }, { threadId: 'thr_b', allowed: false }];
  const reply = { ok: true, data: { eligible } };
  assert.deepEqual(output.parse(z.json().parse(reply)), reply);
  for (const data of [{ eligible, extra: true }, { eligible: [{ ...eligible[0], extra: true }] },
    { eligible: [{ ...eligible[0], allowed: 'true' }] }]) {
    assert.equal(output.safeParse({ ok: true, data }).success, false);
  }
});

const id = 'thr_bb-watch';
const target = { projectId: 'proj_example', automationId: 'auto_example' };
const uuid = '86ad98cd-9d69-4553-9a85-062445b97bf7';
const routineId = 'routine_' + 'a'.repeat(32);
const routineKey = { assistantId, routineId };
const routineCas = { ...routineKey, expectedRevision: 0, requestId: uuid };
const candidate = { target, name: 'bb Watch', mode: 'script', enabled: true, match: 'watch-env' };
const run = {
  id: 'arun_xxuq9mzduzu', startedAt: 100, finishedAt: 200, trigger: 'manual',
  status: 'skipped', outcome: 'quiet', count: null, exitCode: 0, summary: null,
};
const config = { version: 1, releases: ['get-bb/bb'], pulls: [{ repo: 'get-bb/bb', number: 8037 }] };
const watcherSpec = { kind: 'watcher', name: 'bb Watch', projectId: target.projectId,
  trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Moscow' }, enabled: true, watchConfig: config };
const routine = {
  ...routineKey, projectId: target.projectId, automationId: target.automationId,
  kind: 'watcher', revision: 0, state: 'ready', spec: watcherSpec,
  automation: { name: 'bb Watch', enabled: true,
    trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'Europe/Moscow' },
    nextRunAt: 300, lastRunStatus: 'skipped', lastError: null },
  health: null, actions: ['run', 'dry_run', 'detach', 'delete'], pendingRequestId: null,
};
const release = {
  kind: 'release', repo: 'get-bb/bb', url: 'https://github.com/get-bb/bb/releases/tag/v0.5.0', text: 'Вышел релиз.',
};
const report = {
  version: 1, mode: 'dry-run', ok: true, checkedAt: '2026-11-25T12:46:25.087Z',
  baseline: 'existing', previousCheckedAt: '2026-11-24T06:00:00.000Z',
  targets: { releases: 1, pulls: 1 }, alerts: [release], wouldNotify: true,
};
const routineReport = { ...report, alerts: [{ ...release, importance: 'urgent' }] };
const unavailable = { ok: false, code: 'UNAVAILABLE', message: 'Метод подключается на следующем шаге.', retryable: false };
const archivePreview = { threadId: id, archived: false, visibleDependentCount: null };
const archiveInput = { id, expectedThreadId: id, archived: true, confirmCascade: true };
const archiveResult = { id, archived: true, affectedThreadIds: [id, 'thr_child'] };
const owner = { assistantId };
const item = { ...owner, id: 'item', source: 'watch', kind: 'event', workOutcome: null, dedupeKey: 'pr/42', title: 'Review', evidence: 'Changes requested',
  recommendation: null, sourceRef: { kind: 'github', repo: 'get-bb/bb', url: 'https://github.com/get-bb/bb/pull/42' },
  importance: 'urgent', status: 'open', snoozedUntil: null, workThreadId: null, revision: 0, createdAt: 1, updatedAt: 1, lastSeenAt: 1 };
const wake = { serverNow: 1, nextWakeAt: null };
const blockInput = { ...owner, key: 'language', title: 'Language', body: 'Russian', pinned: true, active: false };
const block = { ...blockInput, id: 'block', source: 'user', createdAt: 1, updatedAt: 1, revision: 0 };
const v4Methods = [
  ['inboxList', { status: 'open', limit: 30 }, { items: [item], nextCursor: null, ...wake }],
  ['inboxGet', { itemId: item.id }, item],
  ['inboxCounts', { assistantIds: [assistantId] }, { open: 1, urgent: 1, byAssistant: { [assistantId]: { open: 1, urgent: 1 } }, ...wake }],
  ['inboxSetState', { itemId: item.id, expectedRevision: 0, action: 'resolve' }, { ...item, status: 'resolved', revision: 1 }],
  ['workPrepare', owner, { requestId: uuid, initialPrompt: 'Review this', title: 'Review', preferences: profileInput.preferences }],
  ['workStart', { ...owner, requestId: uuid, request: composerRequest }, { threadId: id, reused: false, canSpawnChild: true, visibility: 'visible' }],
  ['workGet', { requestId: uuid }, { state: 'linked', availability: 'archived', threadId: id, canSpawnChild: false }],
  ['workRecover', { requestId: uuid, confirm: true }, { state: 'failed' }],
  ['memoryList', owner, { blocks: [block], maxBlocks: 32, usedPromptChars: 0, includedIds: [], omittedActiveCount: 0 }],
  ['memoryPut', blockInput, block],
  ['memoryDelete', { ...owner, blockId: block.id, expectedRevision: 0 }, { deleted: true }],
  ['sopSave', { ...owner, text: '', expectedRevision: 0 }, { instructions: '', revision: 0, updatedAt: null }],
];
test('v4 reads expose the same tags invalidated by writers', () => {
  for (const method of ['inboxList', 'inboxGet', 'workGet', 'workRecover']) assert.deepEqual(assistantsRpc[method].tags({}), ['inbox']);
  assert.deepEqual(assistantsRpc.inboxCounts.tags({}), ['inbox-counts']);
  assert.deepEqual(assistantsRpc.memoryList.tags(owner), ['memory', assistantId]);
});
const resultItem = { ...item, source: 'work', kind: 'work_result', workThreadId: id, workOutcome: 'done' };
const workResult = {
  guardState: null, guardSummary: null,
  item: resultItem, launch: { requestId: uuid, threadId: id, observeState: 'reported', lastSignal: 'report',
    signalAt: 1, settledAt: null, reportCount: 1, failureText: null },
  report: { id: 'report', seq: 1, status: 'done', summary: 'Ready', artifacts: [
    { kind: 'url', url: 'https://example.com/build', label: 'Build' },
    { kind: 'pull_request', url: 'https://github.com/get-bb/bb/pull/42' },
    { kind: 'commit', sha: 'abcdef0' }, { kind: 'file', path: 'src/index.ts' },
  ], followups: ['Review'], memoryCandidates: [{ index: 0, key: 'lang', title: 'Language', body: 'Russian',
    accepted: { blockId: 'block', at: 2 } }], createdAt: 1 },
  lastOutput: null, pr: { outcome: 'available', pullRequest: { number: 42, title: 'Change', state: 'open',
    url: 'https://github.com/get-bb/bb/pull/42', headRefName: 'work', checks: 'passing', review: 'approved', attention: 'none' } },
  prCheckedAt: 2,
};
const pushSettings = { mode: 'urgent_only', quietHours: { start: 1320, end: 420 }, timezone: 'Europe/Moscow', dailyLimit: 5 };
const pushRead = { ...pushSettings, revision: 2, sentToday: 1, recent: [{ itemId: item.id, itemRevision: 3,
  reason: 'urgent', state: 'sent', detail: null, channels: ['mobile'], at: 1 }] };
const pushSave = { ...owner, ...pushSettings, expectedRevision: 2 };
const status = { plugin: 'ready', channels: { mobile: { enabled: true, devices: 0 }, web: { enabled: true }, desktop: { enabled: true } },
  reach: 'open_clients_only', hints: ['register_mobile'] };
const newMethods = [
  ...v4Methods,
  ['workResultGet', { itemId: item.id }, workResult],
  ['workMemoryAccept', { itemId: item.id, expectedItemRevision: 0, reportId: 'report', candidateIndex: 4 },
    { blockId: 'block', alreadyAccepted: false }],
  ['pushSettingsGet', owner, pushRead],
  ['pushSettingsSave', pushSave, { revision: 3 }],
  ['pushStatus', {}, status],
  ['pushTest', owner, { channels: [] }],
  ['routineList', { assistantId }, [routine]],
  ['routineGet', routineKey, routine],
  ['routineCreate', { assistantId, requestId: uuid, spec: watcherSpec }, routine],
  ['routineAttach', { assistantId, requestId: uuid, target }, { ...routine, kind: 'legacy', spec: null }],
  ['routineUpdate', { ...routineCas, patch: { name: 'Renamed watch' } }, routine],
  ['routineSetEnabled', { ...routineCas, enabled: false }, routine],
  ['routineRunNow', routineCas, { run }],
  ['routineHistory', routineKey, { runs: [run], nextCursor: null }],
  ['routineDryStart', routineCas, { jobId: uuid }],
  ['routineDryGet', { ...routineKey, jobId: uuid }, { state: 'done', report: routineReport }],
  ['routineDetach', routineCas, routine],
  ['routineDelete', { ...routineCas, confirm: true }, routine],
  ['routineRetry', { ...routineKey, requestId: uuid }, routine],
  ['routineSyncExecution', routineCas, routine],
  ['routineCandidates', { id, projectId: target.projectId }, { items: [candidate], partial: false }],
  ['routineBadges', { ids: [id, assistantId] }, { items: [{ assistantId: id, routineId,
    enabled: true, paused: false, missing: false, unavailable: false, conflict: false, attention: false }] }],
  ['cloneProfile', { id, draftId: `asst_${uuid}` }, { id: `asst_${uuid}` }],
  ['archivePreview', { id }, archivePreview],
  ['setArchived', archiveInput, archiveResult],
];

for (const [name, input, data] of newMethods) {
  test(`${name} parses its exact input and both Result branches`, () => {
    const method = assistantsRpc[name];
    const success = { ok: true, data };
    assert.deepEqual(method.input.parse(input), input);
    assert.deepEqual(method.output.parse(success), success);
    assert.deepEqual(method.output.parse(unavailable), unavailable);
    for (const extra of ['execution', 'env', 'output']) {
      assert.equal(method.input.safeParse({ ...input, [extra]: {} }).success, false);
      assert.equal(method.output.safeParse({ ...success, [extra]: {} }).success, false);
      assert.equal(method.output.safeParse({ ...success, data: { ...data, [extra]: {} } }).success, false);
      assert.equal(method.output.safeParse({ ...unavailable, [extra]: {} }).success, false);
    }
    assert.equal(method.output.safeParse({ ...success, code: 'INTERNAL' }).success, false);
    assert.equal(method.output.safeParse({ ...unavailable, data }).success, false);
    assert.equal(method.output.safeParse({ ok: true }).success, false);
    assert.equal(method.output.safeParse({ ok: false }).success, false);
    assert.equal(method.output.safeParse({ ...unavailable, ok: 'false' }).success, false);
  });
}

test('work and push reads expose invalidation tags and validate nested values', () => {
  assert.deepEqual(assistantsRpc.workResultGet.tags({ itemId: 'card' }), ['inbox','work:card']);
  assert.deepEqual(assistantsRpc.pushSettingsGet.tags(owner), ['push', assistantId]);
  assert.deepEqual(assistantsRpc.pushStatus.tags({}), ['push-status']);
  const valid = (method, data) => assistantsRpc[method].output.safeParse({ ok: true, data }).success;
  for (const outcome of ['done','blocked','needs_decision','needs_input','failed','settled'])
    assert.ok(valid('inboxGet', { ...resultItem, workOutcome: outcome }));
  for (const patch of [{ workOutcome: null }, { workOutcome: 'unknown' }, { kind: 'event' }, { source: 'watch' }, { workThreadId: null }])
    assert.equal(valid('inboxGet', { ...resultItem, ...patch }), false);
  assert.equal(valid('inboxGet', { ...item, workOutcome: 'done' }), false);
  const linked = { state: 'linked', threadId: id, availability: 'active' };
  for (const resultItemId of [undefined, null, item.id]) assert.ok(valid('workGet', { ...linked, resultItemId }));
  assert.equal(valid('workGet', { ...linked, resultItemId: 123 }), false);
  for (const pr of [null, { outcome: 'absent' }, { outcome: 'unavailable' }, { outcome: 'unavailable', lastCheckedAt: null },
    { outcome: 'unavailable', lastKnown: workResult.pr.pullRequest, lastCheckedAt: 2 }])
    assert.ok(valid('workResultGet', { ...workResult, pr, report: null }));
  for (const pr of [{ outcome: 'unknown' }, { outcome: 'available' }, { outcome: 'unavailable', message: 'offline' },
    { outcome: 'unavailable', lastKnown: { number: 1 } }, { outcome: 'unavailable', lastCheckedAt: 'stale' }])
    assert.equal(valid('workResultGet', { ...workResult, pr }), false);
  const report = workResult.report;
  for (const patch of [{ launch: { ...workResult.launch, observeState: 'unknown' } }, { lastOutput: 'x'.repeat(1201) },
    { report: { ...report, seq: 0 } }, { report: { ...report, artifacts: Array(11).fill(report.artifacts[0]) } },
    { report: { ...report, artifacts: [{ kind: 'url', label: 'x', url: 'http://example.com/' }] } },
    { report: { ...report, memoryCandidates: [{ ...report.memoryCandidates[0], index: 5 }] } }])
    assert.equal(valid('workResultGet', { ...workResult, ...patch }), false);
  assert.equal(assistantsRpc.workMemoryAccept.input.safeParse({ itemId: 'i', expectedItemRevision: 1, reportId: 'r', candidateIndex: 5 }).success, false);
  for (const patch of [{ timezone: 'Invalid/Nowhere' }, { timezone: '+01:00' }, { quietHours: { start: 7, end: 7 } },
    { quietHours: { start: -1, end: 1440 } }, { dailyLimit: 51 }, { mode: 'always' }])
    assert.equal(assistantsRpc.pushSettingsSave.input.safeParse({ ...pushSave, ...patch }).success, false);
  assert.ok(assistantsRpc.pushSettingsSave.input.safeParse({ ...pushSave, quietHours: null, timezone: 'UTC' }).success);
  assert.equal(valid('pushSettingsGet', { ...pushRead, recent: Array(11).fill(pushRead.recent[0]) }), false);
  assert.equal(valid('pushSettingsGet', { ...pushRead, recent: [{ ...pushRead.recent[0], state: 'pending' }] }), false);
  assert.ok(valid('pushStatus', { ...status, channels: { ...status.channels, mobile: { enabled: false, devices: null } } }));
  assert.equal(valid('pushStatus', { ...status, hints: ['unknown'] }), false);
  assert.equal(valid('pushStatus', { ...status, channels: { ...status.channels, mobile: { enabled: true, devices: -1 } } }), false);
  assert.equal(valid('pushTest', { channels: ['sms'] }), false);
});

test('profile work launch omits item fields from the prepare and start RPC inputs', () => {
  const prepare = workPrepareInput(assistantId, undefined);
  const start = workStartInput(prepare, { requestId: uuid, itemRevision: undefined }, composerRequest);
  assert.deepEqual(prepare, { assistantId });
  assert.deepEqual(start, { assistantId, requestId: uuid, request: composerRequest });
  for (const [method, input] of [['workPrepare', prepare], ['workStart', start]]) {
    assert.deepEqual(z.json().parse(input), input);
    assert.deepEqual(assistantsRpc[method].input.parse(input), input);
  }
});

test('inbox work launch includes the item ID and preserves revision zero in the RPC inputs', () => {
  const prepare = workPrepareInput(assistantId, item.id);
  const start = workStartInput(prepare, { requestId: uuid, itemRevision: 0 }, composerRequest);
  assert.deepEqual(prepare, { assistantId, itemId: item.id });
  assert.deepEqual(start, { ...prepare, requestId: uuid, expectedItemRevision: 0, request: composerRequest });
  for (const [method, input] of [['workPrepare', prepare], ['workStart', start]]) {
    assert.deepEqual(z.json().parse(input), input);
    assert.deepEqual(assistantsRpc[method].input.parse(input), input);
  }
});

test('v4 contracts enforce limits, conditional fields, safe source links and strict composer ownership', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const reject = (method, input) => assert.equal(assistantsRpc[method].input.safeParse(input).success, false, method);
  const setState = { itemId: item.id, expectedRevision: 0, action: 'snooze' };
  const max = 1000 + 90 * 86400000;
  assert.equal(assistantsRpc.inboxList.input.parse({ status: 'open' }).limit, 30);
  assert.equal(assistantsRpc.inboxSetState.input.parse({ ...setState, until: max }).until, max);
  reject('inboxList', { status: 'open', limit: 101 });
  reject('inboxCounts', { assistantIds: Array(101).fill(assistantId) });
  for (const patch of [{}, { until: 1000 }, { until: max + 1 }, { action: 'resolve', until: max }])
    reject('inboxSetState', { ...setState, ...patch });
  reject('memoryPut', { ...blockInput, key: 'a'.repeat(65) });
  reject('memoryPut', { ...blockInput, blockId: block.id });
  assert.equal(assistantsRpc.memoryPut.input.parse({ ...blockInput, blockId: block.id, expectedRevision: 0 }).blockId, block.id);
  reject('memoryDelete', { ...owner, blockId: block.id });
  reject('sopSave', { ...owner, text: 'a'.repeat(3501), expectedRevision: 0 });
  reject('workGet', { requestId: uuid, itemId: item.id });
  reject('workGet', {});
  reject('workRecover', { requestId: uuid, itemId: item.id });
  reject('workRecover', {});
  reject('workRecover', { itemId: item.id, confirm: 'yes' });
  assert.deepEqual(assistantsRpc.workRecover.input.parse({ itemId: item.id }), { itemId: item.id });
  const launch = { ...owner, requestId: uuid, request: composerRequest };
  for (const patch of [{ sessionOptions: { inherited: null } }, { originPluginId: 'x' }, { pluginMetadata: {} }, { parentThreadId: id },
    { environment: { type: 'host' } }, { input: [{ type: 'localImage' }] }])
    reject('workStart', { ...launch, request: { ...composerRequest, ...patch } });
  for (const url of ['https://github.com/another/repo/pull/42', 'https://github.com/get-bb/bb/settings',
    'https://x@github.com/get-bb/bb/pull/42', 'https://github.com/get-bb/bb/pull/42?token=x',
    ...['../v1', '%2e%2e/v1', '%252e%252e/v1', 'pkg%2F..%2Fv1'].map(tag =>
      'https://github.com/get-bb/bb/releases/tag/' + tag)]) {
    assert.equal(assistantsRpc.inboxGet.output.safeParse({ ok: true, data: { ...item, sourceRef: { ...item.sourceRef, url } } }).success, false);
  }
});

test('Result failures have the complete vocabulary and bounded safe message shape', () => {
  const codes = [
    'NOT_FOUND', 'NO_THREAD', 'UNBOUND', 'ALREADY_BOUND', 'CONFLICT', 'BUSY', 'UNAVAILABLE',
    'INCOMPATIBLE', 'FORBIDDEN', 'TARGET_CHANGED', 'UNSUPPORTED', 'INVALID_CONFIG', 'INVALID_SNAPSHOT',
    'GITHUB', 'TIMEOUT', 'EXPIRED', 'INTERNAL', 'LIMIT_REACHED', 'LAUNCH_UNCERTAIN',
    'INVALID_AUTOMATION', 'ROUTINE_UNCERTAIN', 'SELECTION_MISMATCH', 'INVALID_COMMENT',
  ];
  assert.deepEqual(watchErrorCode.options, codes);
  for (const code of codes) assert.equal(rpcFailure.parse({ ...unavailable, code }).code, code);
  for (const patch of [{ code: 'EACCES' }, { message: 'x'.repeat(301) }, { retryable: 'true' }]) {
    assert.equal(rpcFailure.safeParse({ ...unavailable, ...patch }).success, false);
  }
});

test('routine candidate and badge inputs check identifiers, revisions and badge limits', () => {
  const reject = (name, input) => assert.equal(assistantsRpc[name].input.safeParse(input).success, false, JSON.stringify(input));
  assert.deepEqual(assistantsRpc.routineCandidates.input.parse({ id }), { id });
  assert.deepEqual(assistantsRpc.routineBadges.input.parse({ ids: [] }), { ids: [] });
  assert.equal(assistantsRpc.routineBadges.input.parse({ ids: Array.from({ length: 100 }, (_, i) => `asst_${uuid.slice(0, 8)}-0000-4000-8000-${String(i).padStart(12, '0')}`) }).ids.length, 100);
  const badgeItem = { assistantId: id, routineId, enabled: true, paused: false, missing: false,
    unavailable: false, conflict: false, attention: false };
  assert.equal(assistantsRpc.routineBadges.output.safeParse({ ok: true, data: { items: Array(801).fill(badgeItem) } }).success, true);
  for (const projectId of ['prj_wrong', 'proj_', 'proj_has/slash', 'proj_' + 'x'.repeat(124)]) {
    reject('routineCandidates', { id, projectId });
    reject('routineAttach', { assistantId, requestId: uuid, target: { projectId, automationId: target.automationId } });
  }
  for (const automationId of ['run_wrong', 'auto_', 'auto_has space', 'auto_' + 'x'.repeat(124)]) {
    reject('routineAttach', { assistantId, requestId: uuid, target: { ...target, automationId } });
  }
  reject('routineAttach', { assistantId, requestId: uuid, target: null });
  reject('routineAttach', { assistantId, requestId: uuid, target: { ...target, env: {} } });
  reject('routineAttach', { assistantId, requestId: uuid, target: { projectId: target.projectId } });
  for (const expectedRevision of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', undefined]) {
    reject('routineSetEnabled', { ...routineKey, expectedRevision, requestId: uuid, enabled: false });
  }
  reject('routineBadges', { ids: [id, id] });
  reject('routineBadges', { ids: Array.from({ length: 101 }, (_, i) => `thr_${i}`) });
  reject('routineBadges', { ids: ['thr_'] });
  reject('routineSetEnabled', { ...routineCas, enabled: 'yes' });
  for (const invalid of ['request-1', '00000000-0000-0000-0000-00000000000x', `asst_${uuid}`, undefined]) {
    reject('routineRunNow', { ...routineKey, expectedRevision: 0, requestId: invalid });
    reject('routineDryStart', { ...routineKey, expectedRevision: 0, requestId: invalid });
    reject('routineDryGet', { ...routineKey, jobId: invalid });
  }
});


test('candidate replies expose only the declared Automation fields and match reasons', () => {
  const schema = assistantsRpc.routineCandidates.output;
  const response = (patch, partial = true) => ({ ok: true, data: { items: [{ ...candidate, ...patch }], partial } });
  for (const match of ['target-thread', 'watch-env', 'manual']) assert.deepEqual(schema.parse(response({ match })), response({ match }));
  assert.deepEqual(schema.parse(response({ updatedAt: 123 })), response({ updatedAt: 123 }));
  for (const patch of [{ match: 'created-by' }, { mode: 'python3' }, { env: {} }, { execution: {} }, { output: 'text' }, { updatedAt: -1 }]) {
    assert.equal(schema.safeParse(response(patch)).success, false);
  }
  assert.equal(schema.safeParse(response({}, 'yes')).success, false);
});

test('routineView distinguishes all states and validates nested triggers, automation details and actions', () => {
  for (const state of ['draft', 'pending', 'waiting_root', 'ready', 'uncertain', 'failed', 'detached', 'deleted'])
    assert.equal(routineView.parse({ ...routine, state }).state, state);
  for (const patch of [
    { state: 'paused' }, { revision: -1 }, { kind: 'pilot' }, { projectId: 'bad' }, { automationId: 'bad' },
    { health: 'EACCES' }, { legacyWatch: false }, { actions: ['explode'] }, { pendingRequestId: 'x' },
    { spec: { ...watcherSpec, extra: true } }, { spec: { ...watcherSpec, kind: 'ritual' } },
    { automation: { ...routine.automation, url: 'https://example.com' } },
    { automation: { ...routine.automation, trigger: { triggerType: 'once', runAt: -1 } } },
    { automation: { ...routine.automation, lastError: 'x'.repeat(241) } },
  ]) {
    assert.equal(routineView.safeParse({ ...routine, ...patch }).success, false, JSON.stringify(patch));
  }
  const running = { ...run, status: 'running', outcome: 'running', finishedAt: null, exitCode: null };
  assert.deepEqual(runView.parse(running), running);
  for (const outcome of ['running', 'quiet', 'events', 'error', 'skipped', 'success']) {
    assert.equal(runView.parse({ ...run, outcome }).outcome, outcome);
  }
  for (const patch of [
    { status: 'cancelled' }, { trigger: 'system' }, { startedAt: -1 }, { count: 1.5 },
    { exitCode: '0' }, { summary: 'x'.repeat(301) }, { output: 'raw' },
  ]) assert.equal(runView.safeParse({ ...run, ...patch }).success, false, JSON.stringify(patch));
});

test('routineDryGet validates the running, done and failed job states', () => {
  const dryGet = assistantsRpc.routineDryGet.output;
  for (const state of [
    { state: 'running' }, { state: 'done', report: routineReport }, { state: 'failed', code: 'TIMEOUT', message: 'Просрочено.' },
  ]) assert.deepEqual(dryGet.parse({ ok: true, data: state }), { ok: true, data: state });
  for (const state of [
    { state: 'running', report: routineReport }, { state: 'done' }, { state: 'failed', code: 'timeout', message: 'bad status' },
  ]) assert.equal(dryGet.safeParse({ ok: true, data: state }).success, false);
});

test('WatchConfig rejects invalid or duplicate targets, extra properties and out-of-range inputs', () => {
  const repos = Array.from({ length: 11 }, (_, i) => `owner/repo${i}`);
  const pulls = Array.from({ length: 31 }, (_, i) => ({ repo: 'owner/repo', number: i + 1 }));
  const boundary = { version: 1, releases: repos.slice(1), pulls: pulls.slice(1) };
  assert.deepEqual(watchConfig.parse(boundary), boundary);
  assert.deepEqual(watchConfig.parse({ ...config, releases: [] }).releases, []);
  for (const patch of [
    { version: 2 }, { releases: repos }, { pulls }, { releases: [], pulls: [] }, { extra: true },
    { releases: ['get-bb/bb', 'Get-BB/BB'] }, { pulls: [config.pulls[0], { repo: 'Get-BB/BB', number: 8037 }] },
    { pulls: [{ ...config.pulls[0], extra: true }] },
    ...['https://github.com/a/b', 'a/..', '-a/b', 'a/-b', 'a/b/c', 'a/b?x', 'a/b\n', 'a/β', 'a/repo;cmd']
      .flatMap(repo => [{ releases: [repo] }, { pulls: [{ repo, number: 1 }] }]),
    ...[0, -1, 2.5, '1', Number.MAX_SAFE_INTEGER + 1].map(number => ({ pulls: [{ repo: 'a/b', number }] })),
  ]) assert.equal(watchConfig.safeParse({ ...config, ...patch }).success, false, JSON.stringify(patch));
});

test('DryReport checks report variants, counts, timestamps, alert kinds and repository URL ownership', () => {
  const missing = { ...report, baseline: 'missing', previousCheckedAt: null, alerts: [], wouldNotify: false };
  assert.deepEqual(dryReport.parse(missing), missing);
  for (const patch of [
    { mode: 'live' }, { version: 2 }, { ok: false }, { checkedAt: 'now' }, { previousCheckedAt: -1 },
    { baseline: 'new' }, { targets: { releases: 11, pulls: 0 } }, { targets: { releases: 1, pulls: 31 } },
    { targets: { releases: 0, pulls: 1, other: 2 } }, { wouldNotify: false }, { alerts: [] },
  ]) assert.equal(dryReport.safeParse({ ...report, ...patch }).success, false, JSON.stringify(patch));
  for (const kind of ['merged', 'closed', 'changes_requested', 'ci_failed']) {
    const alert = { ...release, kind, number: 8037, url: 'https://github.com/Get-BB/BB/pull/8037' };
    assert.deepEqual(watchAlert.parse(alert), alert);
  }
  for (const patch of [
    { kind: 'pull' }, { number: 0 }, { extra: true },
    ...[
      'http://github.com/get-bb/bb', 'https://github.com.evil/get-bb/bb', 'https://github.com/get-bb/bb2',
      'https://github.com/other/bb', 'https://x:y@github.com/get-bb/bb', 'https://github.com:123/get-bb/bb',
      'https://github.com/get-bb/bb\n', 'https://github.com/get-bb/bb/../wrong',
    ].map(url => ({ url })),
  ]) assert.equal(watchAlert.safeParse({ ...release, ...patch }).success, false, JSON.stringify(patch));
});

test('cloneProfile accepts a legacy source and requires a complete new assistant UUID', () => {
  const schema = assistantsRpc.cloneProfile.input;
  assert.equal(schema.parse({ id, draftId: `asst_${uuid}` }).draftId, `asst_${uuid}`);
  for (const draftId of [id, uuid, `asst_${uuid.toUpperCase()}`, 'asst_' + '-'.repeat(36), `asst_${uuid}.extra`, `asst_x${uuid}`, 'asst_']) {
    assert.equal(schema.safeParse({ id, draftId }).success, false);
  }
});

test('archivePreview and setArchived expose preview uncertainty and strictly typed cascade confirmation', () => {
  const preview = assistantsRpc.archivePreview.output;
  for (const state of ['enabled', 'paused', 'unbound', 'error']) {
    const data = { ...archivePreview, routines: [{ routineId, name: 'bb Watch', state }], visibleDependentCount: 0 };
    assert.deepEqual(preview.parse({ ok: true, data }).data, data);
  }
  for (const patch of [
    { routines: [{ routineId: 'x', name: 'bb Watch', state: 'enabled' }] },
    { routines: [{ routineId, name: 'bb Watch', state: 'scheduled' }] },
    { visibleDependentCount: 0.5 }, { threadId: null }, { watch: 'unbound' },
  ]) {
    assert.equal(preview.safeParse({ ok: true, data: { ...archivePreview, ...patch } }).success, false);
  }
  const { input, output } = assistantsRpc.setArchived;
  assert.equal(input.parse({ ...archiveInput, archived: false, confirmCascade: false }).confirmCascade, false);
  for (const patch of [{ confirmCascade: undefined }, { expectedThreadId: null }, { archived: 1 }]) {
    assert.equal(input.safeParse({ ...archiveInput, ...patch }).success, false);
  }
  assert.equal(output.safeParse({ ok: true, data: { ...archiveResult, affectedThreadIds: [1] } }).success, false);
});

test('all builder RPC inputs are strict and use JSON-safe contracts', () => {
  const interviewId = 'f6926eb7-6848-4694-abc7-a6b9c94b25a6', requestId = '67ea924a-a310-434f-9e90-5fe2171368ad';
  const cas = { interviewId, expectedRevision: 0 };
  const inputs = {
    interviewStart: { requestId, request: composerRequest }, interviewGet: { interviewId }, interviewActive: {},
    interviewArchive: cas, blueprintGet: { interviewId }, blueprintEdit: { ...cas, blueprint: architectBlueprint },
    blueprintApply: { ...cas, requestId },
  };
  for (const [name, input] of Object.entries(inputs)) {
    const schema = assistantsRpc[name].input;
    assert.deepEqual(schema.parse(z.json().parse(input)), input, name);
    assert.equal(schema.safeParse({ ...input, unknown: true }).success, false, name);
    const json = z.toJSONSchema(schema, { io: 'input' });
    assert.equal(json.type, 'object', name);
    assert.doesNotThrow(() => JSON.stringify(json));
    assert.doesNotThrow(() => JSON.stringify(z.toJSONSchema(assistantsRpc[name].output)));
  }
  const start = assistantsRpc.interviewStart.input;
  for (const patch of [{ parentThreadId: 'thr_fake' }, { originPluginId: 'other' }, { pluginMetadata: {} },
    { input: [{ type: 'text', text: '' }] }, { environment: { ...composerRequest.environment, path: 'injected' } },
    { sessionOptions: { injected: { level: 'admin' } } }])
    assert.equal(start.safeParse({ requestId, request: { ...composerRequest, ...patch } }).success, false);
  assert.equal(assistantsRpc.blueprintApply.input.safeParse({ ...cas, requestId, expectedRevision: -1 }).success, false);
  assert.deepEqual(assistantsRpc.blueprintGet.tags({ interviewId }), ['blueprint', interviewId]);
  assert.equal(blueprintSet.safeParse({ ...cas, blueprint: architectBlueprint }).success, false);
  assert.equal(z.toJSONSchema(blueprintSet, { io: 'input' }).type, 'object');
});

test('all fourteen native tool schemas compile with Ajv 2020-12 and their patterns with re2-wasm', t => {
  const localizedHarnesses = new Map([['en', harness(t, { locale: 'en' })], ['ru', harness(t, { locale: 'ru' })]]);
  const { tools } = localizedHarnesses.get('en');
  assert.deepEqual([...tools.keys()].sort(), [
    'bb_pals_autonomy_launch', 'bb_pals_autonomy_status', 'bb_pals_blueprint_set',
    'bb_pals_catalog_summary', 'bb_pals_diagnostic_claim', 'bb_pals_inbox_list', 'bb_pals_inbox_upsert',
    'bb_pals_memory_suggest', 'bb_pals_memory_upsert_state', 'bb_pals_propose_thread', 'bb_pals_request_approval',
    'bb_pals_self_status', 'bb_pals_work_report', 'bb_pals_work_result_get',
  ]);

  function checkPatterns(schema, path) {
    if (schema === null || typeof schema !== 'object') return;
    for (const [key, value] of Object.entries(schema)) {
      const childPath = `${path}/${key}`;
      if (key === 'pattern' && typeof value === 'string') {
        assert.doesNotThrow(() => new RE2(value, 'u'), childPath);
      }
      checkPatterns(value, childPath);
    }
  }

  for (const [locale, localized] of localizedHarnesses) {
    for (const [name, tool] of localized.tools) {
      const { presentation } = tool;
      assert.equal(presentation?.icon?.glyph, 'Bot', `${locale}:${name}`);
      for (const label of [presentation?.label?.pending, presentation?.label?.completed]) {
        assert.equal(typeof label, 'string', `${locale}:${name}`);
        assert.ok(label.length >= 1 && label.length <= 80, `${locale}:${name}: ${label}`);
      }
    }
  }

  const schemas = new Map();
  const ajv = new Ajv2020({ strict: false });
  for (const [name, tool] of tools) {
    const { parameters } = tool;
    const schema = z.toJSONSchema(parameters, { io: 'input', target: 'draft-2020-12', unrepresentable: 'any' });
    assert.equal(schema.type, 'object', name);
    checkPatterns(schema, name);
    assert.equal(ajv.validateSchema(schema), true, name);
    const validate = ajv.compile(schema);
    assert.equal(validate({ unknown: true }), false, name);
    schemas.set(name, schema);
  }

  const catalog = 'bb_pals_catalog_summary';
  const setBlueprint = ajv.compile(schemas.get('bb_pals_blueprint_set'));
  const { profile, push, memory, rationale } = architectBlueprint;
  const update = { version: 1, outcome: 'update_assistant', profile, push, rationale, modelRationale: 'Recurring analysis.',
    memoryOps: memory.map(block => ({ block, expectedRevision: null })), seedOps: [] };
  assert.equal(setBlueprint({ expectedRevision: 0, blueprint: update }), true, JSON.stringify(setBlueprint.errors));
  assert.equal(setBlueprint({ expectedRevision: 0, blueprint: { ...update, assistantId } }), false);
  const repo = tools.get(catalog).parameters.shape.target.unwrap().shape.repo;
  assert.equal(repo.parse('Get-BB/bb'), 'Get-BB/bb');
  for (const invalid of ['get-bb/bb\n', 'get-bb/bb\r', 'get-bb/.', 'get-bb/..']) {
    assert.equal(repo.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  const { pattern } = schemas.get(catalog).properties.target.properties.repo;
  assert.equal(typeof pattern, 'string');
  assert.ok(new RegExp(pattern).test('Get-BB/bb'));
  const approval = ajv.compile(schemas.get('bb_pals_request_approval'));
  const request = { kind: 'pr_merge', title: 'Merge', risk: 'CI', plan: ['Review changes'],
    target: { repo: 'get-bb/bb', prNumber: 42, headSha: 'abc0123', mergeMethod: 'squash' } };
  assert.equal(approval(request), true);
  for (const target of [{ ...request.target, extra: true }, { ...request.target, headSha: '123-456' },
    { ...request.target, repo: 'https://github.com/get-bb/bb' }, { ...request.target, prNumber: 0 }])
    assert.equal(approval({ ...request, target }), false);
});

test('adaptation contracts require complete starts, scope-bound updates and JSON-safe values', () => {
  const requestId = '67ea924a-a310-434f-9e90-5fe2171368ad', interviewId = 'f6926eb7-6848-4694-abc7-a6b9c94b25a6';
  const old = { ...architectBlueprint, routines: [] };
  const seed = { kind: 'watcher', name: 'Release monitor', trigger: null };
  const draft = { ...old, routineSeeds: [seed], modelRationale: 'A short recurring check.' };
  const update = { version: 1, outcome: 'update_assistant', rationale: old.rationale, profile: old.profile, push: old.push,
    modelRationale: 'Medium effort handles release context.', memoryOps: [{ block: old.memory[0], expectedRevision: 0 }],
    seedOps: [{ seed, seedId: null, expectedRevision: null }] };
  const start = { requestId, request: composerRequest };
  const template = { templateId: builtinTemplates.ru[0].id, expectedRevision: 1, draft };
  assert.deepEqual(blueprintSchema.parse(old), old);
  assert.deepEqual(blueprintSchema.parse(draft), draft);
  assert.deepEqual(blueprintSchema.parse(update), update);
  const { modelRationale: _explanation, ...updateWithoutExplanation } = update;
  assert.deepEqual(blueprintSchema.parse(updateWithoutExplanation), updateWithoutExplanation);
  assert.equal(blueprintSchema.safeParse({ ...update, assistantId }).success, false);
  for (const modelRationale of ['', 'x'.repeat(241)])
    for (const blueprint of [old, update]) assert.equal(blueprintSchema.safeParse({ ...blueprint, modelRationale }).success, false);
  for (const patch of [{ seedId: requestId }, { expectedRevision: 1 }]) {
    const seedOps = [{ ...update.seedOps[0], ...patch }];
    assert.equal(blueprintSchema.safeParse({ ...update, seedOps }).success, false);
  }
  const valid = { ...start, ...template };
  assert.deepEqual(assistantsRpc.interviewStart.input.parse(z.json().parse(valid)), valid);
  for (const patch of [{ templateId: template.templateId }, { draft }, { ...template, targetAssistantId: assistantId },
    { ...template, draft: { ...draft, modelRationale: undefined } }])
    assert.equal(assistantsRpc.interviewStart.input.safeParse({ ...start, ...patch }).success, false);
  const rebase = { interviewId, expectedRevision: 1, blueprint: update, currentDigest: 'a'.repeat(64) };
  assert.deepEqual(assistantsRpc.blueprintRebase.input.parse(z.json().parse(rebase)), rebase);
  assert.equal(assistantsRpc.blueprintRebase.input.safeParse({ ...rebase, blueprint: old }).success, false);
});

test('template, onboarding and seed RPC inputs are strict JSON and serialize to schemas', () => {
  const requestId = '67ea924a-a310-434f-9e90-5fe2171368ad';
  const { id, source, revision, ...template } = builtinTemplates.ru[0];
  const userId = 'user:' + requestId;
  const route = { kind: 'host', hostId: 'host_mac', projectId: 'proj_test' };
  const preview = templatePreviewInput(id, 1, route);
  const draft = { ...architectBlueprint, routines: [], routineSeeds: template.routines };
  const seedId = 'f6926eb7-6848-4694-abc7-a6b9c94b25a6';
  const seedCas = { assistantId, seedId, expectedRevision: 1 };
  const selection = templateExportSelection(assistantId);
  const sourceRevisions = { profile: 0, instructions: 0, push: 0, memory: [], routines: [], seeds: [] };
  const inputs = {
    templateList: { source }, templateGet: { templateId: id }, templatePreview: preview,
    templateCreateProfile: { ...preview, requestId, draft }, templateSavePreview: selection,
    templateCreate: { requestId, template, ...selection, sourceRevisions },
    templateUpdate: { templateId: userId, expectedRevision: 1, requestId, template },
    templateDelete: { templateId: userId, expectedRevision: 1, requestId },
    onboardingDismiss: { assistantId }, routineSeedList: { assistantId },
    routineSeedEdit: { ...seedCas, seed: template.routines[0] }, routineSeedDelete: seedCas,
    routineSeedActivate: { ...seedCas, requestId, spec: architectWatcher },
  };
  for (const [name, input] of Object.entries(inputs)) {
    const contract = assistantsRpc[name];
    assert.deepEqual(contract.input.parse(z.json().parse(input)), input, name);
    assert.equal(contract.input.safeParse({ ...input, unexpected: true }).success, false, name);
    assert.doesNotThrow(() => JSON.stringify(z.toJSONSchema(contract.input, { io: 'input' })), name);
    assert.doesNotThrow(() => JSON.stringify(z.toJSONSchema(contract.output)), name);
  }

  const invalid = [
    ['templateList', { source: undefined }], ['templateGet', { templateId: 'user:invalid' }],
    ['templatePreview', { ...preview, timezone: undefined }],
    ['templatePreview', { ...preview, route: { kind: 'host', hostId: 'host_mac', projectId: undefined } }],
    ['templateCreateProfile', { ...inputs.templateCreateProfile, draft: { ...draft, routines: [architectWatcher] } }],
    ['templateCreateProfile', { ...inputs.templateCreateProfile, draft: { ...draft, routineSeeds: [undefined] } }],
    ['templateSavePreview', { ...selection, memoryIds: ['equal', 'equal'] }],
    ['templateCreate', { requestId, template: { ...template, sessionOptions: {} } }],
    ['templateCreate', { requestId, template: { ...template, placement: { hostId: undefined } } }],
    ['templateCreate', { requestId, template: { ...template, defaultModel: {
      providerId: 'codex', model: 'm', reasoningLevel: '', serviceTier: undefined,
    } } }],
    ['templateUpdate', { ...inputs.templateUpdate, template: { ...template, id: userId } }],
    ['templateDelete', { ...inputs.templateDelete, expectedRevision: 0 }],
    ['onboardingDismiss', { assistantId, ownerId: 'another-owner' }],
    ['routineSeedEdit', { ...seedCas, seed: { ...template.routines[0], automation_id: 'auto_secret' } }],
    ['routineSeedEdit', { ...seedCas, seed: { ...template.routines[0], watchConfig: { version: 1, releases: [], pulls: [] } } }],
    ['routineSeedEdit', { ...seedCas, seed: { ...template.routines[0], watchConfig: undefined } }],
    ['routineSeedDelete', { ...seedCas, expectedRevision: 0 }],
    ['routineSeedActivate', { ...seedCas, requestId, spec: template.routines[0] }],
  ];
  for (const [name, data] of invalid) assert.equal(assistantsRpc[name].input.safeParse(data).success, false, name);
  assert.equal(assistantTemplate.safeParse({ ...template, version: 1, id, revision, source: 'user' }).success, false);
  assert.equal(assistantTemplate.safeParse({ ...template, version: 1, id, revision, source,
    placement: { hostId: 'host_mac' } }).success, false);
});

test('blueprints validate all outcomes and apply the profile, memory, push and routine limits recursively', () => {
  const base = { version: 1, rationale: 'Use an existing workflow.' };
  const add = { ...base, outcome: 'add_routine', assistantId, routine: architectWatcher };
  const one = { ...base, outcome: 'one_off', destination: 'bb', initialPrompt: 'Do one review.', preferences: profileInput.preferences };
  const work = { ...one, destination: 'work', assistantId };
  const original = architectBlueprint;
  const block = original.memory[0];
  for (const blueprint of [original, add, one, work])
    assert.deepEqual(blueprintSchema.parse(JSON.parse(JSON.stringify(blueprint))), blueprint);
  for (const blueprint of [
    { ...original, version: 2 }, { ...original, rationale: 'x'.repeat(801) }, { ...original, rationale: ' ' },
    { ...original, profile: { ...original.profile, id: assistantId } },
    { ...original, profile: { ...original.profile, instructions: 'x'.repeat(3501) } },
    { ...original, profile: { ...original.profile, avatar: { ...avatar, unknown: true } } },
    { ...original, memory: [block, { ...block, key: ' ' + block.key + ' ' }] },
    { ...original, memory: Array.from({ length: 33 }, (_, i) => ({ ...block, key: String(i) })) },
    ...[{ body: 'x'.repeat(1001) }, { key: 'x'.repeat(65) }, { title: '' }, { active: 'true' }, { source: 'user' }]
      .map(patch => ({ ...original, memory: [{ ...block, ...patch }] })),
    ...[{ timezone: null }, { timezone: 'Not/AZone' }, { timezone: '+03:00' }, { dailyLimit: 51 },
      { quietHours: { start: 10, end: 10 } }, { quietHours: { start: 1440, end: 0 } }, { extra: true }]
      .map(patch => ({ ...original, push: { ...original.push, ...patch } })),
    { ...original, routines: Array(9).fill(add.routine) },
    { ...add, script: 'echo test' }, { ...add, routine: { ...add.routine, automationId: 'auto_external' } },
    { ...add, routine: { ...add.routine, watchConfig: { ...add.routine.watchConfig, env: {} } } },
    { ...add, routine: { ...add.routine, trigger: { ...add.routine.trigger, path: 'private' } } },
    { ...one, assistantId }, { ...one, destination: 'work' }, { ...work, assistantId: 'missing-prefix' },
    { ...one, initialPrompt: 'x'.repeat(32769) }, { ...one, initialPrompt: '' },
    { ...one, preferences: { ...one.preferences, permissionMode: 'full' } },
    { ...one, preferences: { ...one.preferences, model: { providerId: 'codex', model: 'm', reasoningLevel: 'low', extra: true } } },
  ]) assert.equal(blueprintSchema.safeParse(blueprint).success, false, JSON.stringify(blueprint).slice(0, 100));
});

test('legacy autonomySave receipts replay with non-empty allowed targets and no egress fields', async t => {
  const h = harness(t, { legacy: true });
  const legacyInput = { assistantId, requestId: '9b28fa63-df2e-4f82-a661-b33f43ec52d9', expectedRevision: 0,
    level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait', respectQuiet: true,
    allowedTellThreads: ['thr_orchestrator'], confirm: true };
  const legacyReceipt = { level: 'L2', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 15, quotaAction: 'wait',
    respectQuiet: true, allowedTellThreads: ['thr_orchestrator'], autonomyRevision: 1, trippedAt: null, trippedReason: null };
  h.db.prepare('INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
    .run(legacyInput.requestId, hashDto({ method: 'autonomySave', input: legacyInput }), JSON.stringify(legacyReceipt), 123);
  const reply = await h.call('autonomySave', { ...legacyInput, egressScope: 'allowlist_and_children', dailyEgressLimit: 20 });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.data, { ...legacyReceipt, egressScope: 'allowlist_and_children', dailyEgressLimit: 20 });
});


test('threadPalContext keyed RPC resolves work and architect threads and nulls unrelated rows', async t => {
  const h = await workFixture(t);
  await h.report({ status: 'done', summary: 'Ready' });
  const launch = h.launch();
  const adaptThread = 'thr_interview_adapt';
  const createThread = 'thr_interview_create';
  const templateThread = 'thr_interview_template';
  const templateId = 'builtin:releases';
  const insertInterview = (threadId, { target = false, template = null } = {}) => {
    h.db.prepare(`INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,thread_id,state,created_at,updated_at,
      target_assistant_id,base_digest,source_template_id,source_template_revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), randomUUID(), 'hash:' + threadId, 'proj_test', 'nonce:' + threadId,
      threadId, 'open', 1, 1, target ? assistantId : null, target ? 'base' : null, template, template ? 1 : null);
  };
  insertInterview(adaptThread, { target: true });
  insertInterview(createThread);
  insertInterview(templateThread, { template: templateId });

  assert.deepEqual(await h.call('threadPalContext', { keys: [] }), {});
  assert.deepEqual(assistantsRpc.threadPalContext.keyTags({ keys: [] }), ['inbox', 'interviews', 'assistants']);
  const work = {
    kind: 'work', assistantId, assistantName: profileInput.name,
    itemId: launch.result_item_id, workOutcome: 'done', templateId: null,
  };
  const rows = await h.call('threadPalContext', { keys: [h.thread.id, adaptThread, createThread, templateThread, 'thr_unrelated'] });
  assert.deepEqual(rows[h.thread.id], work);
  assert.deepEqual(rows[adaptThread], {
    kind: 'architect', assistantId, assistantName: profileInput.name, itemId: null, workOutcome: null, templateId: null,
  });
  assert.deepEqual(rows[createThread], {
    kind: 'architect', assistantId: null, assistantName: 'Pal', itemId: null, workOutcome: null, templateId: null,
  });
  assert.deepEqual(rows[templateThread], {
    kind: 'architect', assistantId: null, assistantName: 'Pal', itemId: null, workOutcome: null, templateId,
  });
  assert.equal(rows.thr_unrelated, null);

  const duplicateRows = await h.call('threadPalContext', { keys: [h.thread.id, h.thread.id, adaptThread, adaptThread, 'thr_unrelated'] });
  assert.deepEqual(Object.keys(duplicateRows).sort(), [h.thread.id, adaptThread, 'thr_unrelated'].sort());
  assert.deepEqual(duplicateRows[h.thread.id], work);

  const bulkKeys = Array.from({ length: 250 }, (_, index) => 'thr_bulk_' + index);
  bulkKeys[0] = h.thread.id;
  bulkKeys[1] = templateThread;
  const bulkRows = await h.call('threadPalContext', { keys: bulkKeys });
  assert.equal(Object.keys(bulkRows).length, 250);
  assert.deepEqual(bulkRows[h.thread.id], work);
  assert.deepEqual(bulkRows[templateThread], rows[templateThread]);
  assert.equal(bulkRows.thr_bulk_249, null);
});

test('Wave 5B contracts are strict, bounded and expose invalidation tags', () => {
  const requestId = randomUUID();
  const templateId = 'user:' + randomUUID();
  const exportInput = assistantsRpc.templateExport.input;
  assert.deepEqual(exportInput.parse({ templateId }), { templateId });
  assert.equal(exportInput.safeParse({ templateId, extra: true }).success, false);
  const importInput = assistantsRpc.templateImport.input;
  assert.deepEqual(importInput.parse({ payload: { format: 'bb-pals-template' }, requestId }), { payload: { format: 'bb-pals-template' }, requestId });
  assert.equal(importInput.safeParse({ payload: {}, requestId, extra: true }).success, false);
  assert.equal(importInput.safeParse({ payload: {}, requestId: 'not-a-uuid' }).success, false);
  const bulk = assistantsRpc.inboxBulkResolve.input;
  assert.deepEqual(bulk.parse({}), {});
  assert.equal(bulk.safeParse({ includeUrgent: true }).success, false);
  assert.equal(bulk.safeParse({ includeUrgent: false, extra: true }).success, false);
  assert.equal(bulk.safeParse({ limit: 0 }).success, false);
  assert.equal(bulk.safeParse({ limit: 201 }).success, false);
  const snapshot = { items: [{ itemId: 'item_1', expectedRevision: 0 }] };
  assert.deepEqual(bulk.parse(snapshot), snapshot);
  assert.equal(bulk.safeParse({ items: [] }).success, false);
  assert.equal(bulk.safeParse({ items: [{ itemId: 'item_1', expectedRevision: 0 }, { itemId: 'item_1', expectedRevision: 1 }] }).success, false);
  const efficiency = assistantsRpc.efficiencyGet.input;
  assert.deepEqual(efficiency.parse({}), {});
  assert.deepEqual(efficiency.parse({ detail: true }), { detail: true });
  assert.equal(efficiency.safeParse({ detail: false }).success, false);
  assert.equal(efficiency.safeParse({ days: 0 }).success, false);
  assert.equal(efficiency.safeParse({ days: 31 }).success, false);
  assert.equal(efficiency.safeParse({ days: 1, extra: true }).success, false);
  assert.deepEqual(assistantsRpc.efficiencyGet.tags({}), ['today', 'decisions', 'inbox', 'approvals']);
});
