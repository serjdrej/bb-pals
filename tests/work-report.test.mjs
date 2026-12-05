import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { workReport } from '../work-report-tool.ts';
import { prEnrichment } from '../pr-enrichment.ts';
import { autonomyToolNames, rootToolNames, workToolNames } from '../work-roles.ts';
import { assistantId, profileInput } from './fixtures.mjs';
import { flush, makeThread, workFixture } from './server-fixture.mjs';

const done = { status: 'done', summary: 'Готово' };
const note = { key: 'Ключ', title: 'Заметка', body: 'Текст' };
const ctx = (h, row) => ({ thread: row, pluginMetadata: h.metadata.get(row.id) ?? {} });

test('report input rejects unsafe text, URLs, paths, collisions, excess lengths and unknown fields', () => {
  const invalid = [
    { summary: 'a\u061cb' }, { summary: 'a\u0085b' },
    { artifacts: [{ kind: 'url', label: 'docs', url: 'https:docs.example.org' }] },
    { summary: 'a\u0001b' }, { summary: 'a\u202eb' }, { summary: 'a'.repeat(2001) }, { followups: ['a\nb'] },
    { followups: ['x'.repeat(301)] }, { memoryCandidates: [{ ...note, title: 'a\u2069b' }] },
    ...['javascript:alert(1)', 'http://bb.test/x', 'https://a:b@bb.test', 'https://127.0.0.1', 'https://[::1]',
      'https://bb.test:3000', 'https://bb.test/a b'].map(url => ({ artifacts: [{ kind: 'url', label: 'x', url }] })),
    ...['a/../b','a\\..\\b','/root','C:\\root','\\\\host\\path'].map(path => ({ artifacts: [{ kind: 'file', path }] })),
    { artifacts: [{ kind: 'pull_request', url: 'https://github.com/a/b/issues/1' }] },
    { artifacts: [{ kind: 'commit', sha: 'deadbee', extra: 1 }] }, { artifacts: Array(11).fill({ kind: 'file', path: 'a' }) },
    { followups: Array(9).fill('a') }, { memoryCandidates: Array(6).fill(note) },
    { memoryCandidates: [note, { ...note, key: 'КЛЮЧ' }] },
    { memoryCandidates: [{ ...note, key: 'é' }, { ...note, key: 'E\u0301' }] }, { assistantId },
  ];
  for (const patch of invalid) assert.equal(workReport.safeParse({ ...done, ...patch }).success, false, JSON.stringify(patch));
  assert.ok(workReport.safeParse({ ...done, summary: 'a\nb', artifacts: [
    { kind: 'file', path: 'docs/a.md' }, { kind: 'url', label: 'docs', url: 'https://docs.example.org' },
    { kind: 'pull_request', url: 'https://github.com/a/b/pull/10' }, { kind: 'commit', sha: 'deadbee' }] }).success);
});

test('configure grants root, pending, submitting and linked roles independently of metadata claims', async t => {
  const h = await workFixture(t);
  const rootTools = [...rootToolNames, autonomyToolNames.status];
  assert.deepEqual(h.configure(ctx(h, h.root)).tools, rootTools);
  const second = 'asst_' + randomUUID(), pending = makeThread('thr_pending');
  await h.call('save', { ...profileInput, id: second });
  h.db.prepare('UPDATE assistant_profiles SET root_start_nonce=? WHERE id=?').run('nonce', second);
  assert.deepEqual(h.configure({ thread: pending, pluginMetadata: { kind: 'assistant-root', assistantId: second, startNonce: 'nonce' } }).tools, rootTools);
  const linked = h.configure(ctx(h, h.thread));
  assert.deepEqual(linked.tools, workToolNames);
  for (const origin of [{ kind: 'fork', pluginId: 'bb-pals' }, { kind: null, pluginId: 'foreign' }])
    assert.deepEqual(h.configure({ ...ctx(h, h.thread), origin }).tools, []);
  assert.ok(linked.instructions.length <= 900 && !linked.instructions.includes(profileInput.instructions));
  const claim = h.metadata.get(h.thread.id), spoof = makeThread('thr_spoof');
  h.rows.push(spoof);
  h.metadata.set(spoof.id, claim);
  assert.equal((await h.report(done, spoof)).code, 'FORBIDDEN');
  assert.deepEqual(h.configure({ thread: spoof, pluginMetadata: claim }).tools, []);
  h.db.exec("UPDATE assistant_work_launches SET state='submitting',observe_state=NULL,thread_id=NULL");
  for (const patch of [{ parentThreadId: 'parent' }, { sourceThreadId: 'fork' }, { originPluginId: 'foreign' }]) {
    const thread = { ...h.thread, ...patch };
    assert.deepEqual(h.configure({ thread, pluginMetadata: claim }).tools, []);
  }
  assert.deepEqual(h.configure(ctx(h, h.thread)).tools, workToolNames);
  const reply = await h.report(done);
  assert.equal(reply.reportSeq, 1);
  assert.equal(h.launch().observe_state, 'reported');
  h.db.prepare('UPDATE assistant_profiles SET root_thread_id=? WHERE id=?').run(h.thread.id, assistantId);
  assert.deepEqual(h.configure(ctx(h, h.thread)).tools, []);
  assert.equal((await h.report(done)).code, 'FORBIDDEN');
});

test('report is idempotent, returns only identifiers and refuses mismatched runtime ownership', async t => {
  const h = await workFixture(t);
  const first = await h.report({ ...done, memoryCandidates: [note] });
  assert.deepEqual(Object.keys(first).sort(), ['itemId','link','reportSeq','status']);
  assert.deepEqual(await h.report({ memoryCandidates: [note], ...done }), first);
  const detail = await h.rpc('workResultGet', { itemId: first.itemId });
  assert.equal(detail.report.seq, 1);
  assert.equal(detail.item.evidence, done.summary);
  assert.equal(detail.report.memoryCandidates[0].accepted, null);
  assert.equal(detail.lastOutput, null);
  for (const patch of [{ originPluginId: 'other' }, { parentThreadId: 'parent' }, { sourceThreadId: 'source' }, { deletedAt: 10 }]) {
    const original = { ...h.thread };
    Object.assign(h.thread, patch);
    assert.equal((await h.report(done)).code, 'FORBIDDEN');
    Object.assign(h.thread, original);
  }
  for (const overrides of [{ projectId: 'other' }, { signal: AbortSignal.abort() }])
    assert.equal((await h.invokeTool(workToolNames[0], done, h.thread, overrides)).code, 'FORBIDDEN');
  h.db.exec("UPDATE assistant_work_launches SET observe_state='gone'");
  assert.equal((await h.report(done)).code, 'FORBIDDEN');
  assert.equal((await h.report(done, h.root)).code, 'FORBIDDEN');
  h.rows.splice(h.rows.indexOf(h.thread), 1);
  assert.equal((await h.report(done)).code, 'FORBIDDEN');
});

test('rolling ten-minute, lifetime and assistant-wide hourly limits allow exact repeats', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const h = await workFixture(t);
  const send = (i, thread) => h.report({ ...done, summary: 'report ' + i }, thread);
  for (let i = 1; i <= 30; i++) {
    if (i > 1 && i % 6 === 1) {
      assert.equal((await send(i)).code, 'LIMIT_REACHED');
      assert.equal((await send(i - 1)).reportSeq, i - 1);
      t.mock.timers.tick(600000);
    }
    assert.equal((await send(i)).reportSeq, i);
  }
  t.mock.timers.tick(600000);
  assert.equal((await send(31)).code, 'LIMIT_REACHED');
  for (let j = 0; j < 5; j++) {
    const another = await h.start();
    for (let i = 1; i <= 6; i++) assert.equal((await send(i, another)).reportSeq, i);
  }
  const next = await h.start();
  assert.equal((await send(1, next)).code, 'LIMIT_REACHED');
  t.mock.timers.tick(600001);
  assert.equal((await send(1, next)).reportSeq, 1);
});

test('accept links only visible latest candidates to original owner, atomically and without a card revision', async t => {
  const h = await workFixture(t);
  await h.call('save', { ...profileInput, id: 'asst_' + randomUUID() });
  const { itemId } = await h.report({ ...done, memoryCandidates: [note, { ...note, key: 'два' }] });
  const detail = () => h.rpc('workResultGet', { itemId });
  const first = await detail();
  const args = { itemId, reportId: first.report.id, candidateIndex: 0, expectedItemRevision: first.item.revision };
  const accept = (p = {}) => h.call('workMemoryAccept', { ...args, ...p });
  assert.equal((await accept({ expectedItemRevision: 90 })).code, 'CONFLICT');
  const [a, b] = await Promise.all([accept(), accept()]);
  assert.deepEqual(b.data, { ...a.data, alreadyAccepted: true });
  assert.equal(a.data.alreadyAccepted, false);
  const updated = await detail();
  assert.equal(updated.report.memoryCandidates[0].accepted.blockId, a.data.blockId);
  assert.equal(updated.item.revision, first.item.revision);
  const memory = await h.rpc('memoryList', { assistantId });
  assert.equal(memory.blocks.length, 1);
  assert.deepEqual([memory.blocks[0].assistantId, memory.blocks[0].source, memory.blocks[0].active], [assistantId, 'user', true]);
  await h.rpc('memoryPut', { assistantId, ...note, key: 'два', pinned: false, active: true });
  assert.equal((await accept({ candidateIndex: 1 })).code, 'CONFLICT');
  await h.report({ ...done, memoryCandidates: [{ ...note, key: 'три' }] });
  const second = await detail();
  assert.equal(second.item.revision, first.item.revision + 1);
  assert.equal((await accept({ expectedItemRevision: second.item.revision })).code, 'CONFLICT');
  for (let i = 2; i < 32; i++) await h.rpc('memoryPut', { assistantId, ...note, key: 'note' + i, pinned: false, active: true });
  assert.equal((await accept({ expectedItemRevision: second.item.revision, reportId: second.report.id })).code, 'LIMIT_REACHED');
  assert.equal((await detail()).report.memoryCandidates[0].accepted, null);
});

test('PR enrichment calls refresh fail-open before pullRequests', async t => {
  const replies = {}, h = await workFixture(t, { rpcReplies: replies });
  h.thread.environmentId = 'env';
  const calls = [];
  replies['bb--github-pr-status/refresh'] = args => {
    calls.push(['refresh', args.input]);
    throw { status: 503 };
  };
  replies['bb--github-pr-status/pullRequests'] = args => {
    calls.push(['pullRequests', args.input]);
    return { env: { outcome: 'absent' } };
  };
  await prEnrichment(h.bb, h.db)(h.launch().request_id);
  assert.deepEqual(calls, [
    ['refresh', { environmentId: 'env' }],
    ['pullRequests', { keys: ['env'] }],
  ]);
  const absent = JSON.parse(h.launch().pr_json);
  assert.equal(absent.outcome, 'absent');
  assert.equal(typeof absent.checkedAt, 'number');
});

test('PR enrichment uses a five-second absent TTL and a sixty-second available TTL', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const replies = {}, h = await workFixture(t, { rpcReplies: replies });
  h.thread.environmentId = 'env';
  const available = { number: 9, title: 'Branch', state: 'open', url: 'https://github.com/a/b/pull/9', baseRefName: 'main',
    headRefName: 'fix', updatedAt: '2026-03-08T00:00:00Z', checks: { state: 'passing', failedCount: 0, pendingCount: 0 },
    review: { state: 'approved' }, attention: 'none' };
  let pulls = 0, outcome = 'absent';
  replies['bb--github-pr-status/refresh'] = () => ({ ok: true });
  replies['bb--github-pr-status/pullRequests'] = () => {
    pulls++;
    return { env: outcome === 'absent' ? { outcome: 'absent' } : { outcome: 'available', pullRequest: available } };
  };
  const refresh = prEnrichment(h.bb, h.db), requestId = h.launch().request_id;
  await refresh(requestId);
  assert.equal(pulls, 1);
  await refresh(requestId);
  assert.equal(pulls, 1);
  t.mock.timers.setTime(1004999);
  await refresh(requestId);
  assert.equal(pulls, 1);
  t.mock.timers.setTime(1005000);
  await refresh(requestId);
  assert.equal(pulls, 2);

  outcome = 'available';
  t.mock.timers.setTime(1010000);
  await refresh(requestId);
  assert.equal(pulls, 3);
  assert.equal(JSON.parse(h.launch().pr_json).number, 9);
  t.mock.timers.setTime(1069999);
  await refresh(requestId);
  assert.equal(pulls, 3);
  t.mock.timers.setTime(1070000);
  await refresh(requestId);
  assert.equal(pulls, 4);
});

test('a new work report resets pr_checked_at before the next enrichment', async t => {
  const replies = {}, h = await workFixture(t, { rpcReplies: replies });
  h.thread.environmentId = 'env';
  replies['bb--github-pr-status/pullRequests'] = () => new Promise(() => {});
  await h.report(done);
  h.db.prepare('UPDATE assistant_work_launches SET pr_checked_at=123').run();
  const second = await h.report({ ...done, summary: 'Новый итог' });
  assert.equal(second.reportSeq, 2);
  assert.equal(h.launch().pr_checked_at, null);
});

test('PR reads are single-flight, cached and nonfatal across invalid URL, absent, timeout and unavailable plugins', async t => {
  const replies = {}, h = await workFixture(t, { rpcReplies: replies });
  h.thread.environmentId = 'env';
  const available = { number: 9, title: 'Branch', state: 'open', url: 'https://github.com/a/b/pull/9', baseRefName: 'main',
    headRefName: 'fix', updatedAt: '2026-03-08T00:00:00Z', checks: { state: 'passing', failedCount: 0, pendingCount: 0 },
    review: { state: 'approved' }, attention: 'none', future: true };
  let finish, n = 0;
  const method = 'bb--github-pr-status/pullRequests';
  replies[method] = args => { n++; assert.deepEqual(args.input, { keys: ['env'] }); return new Promise(resolve => { finish = resolve; }); };
  const { itemId } = await h.report(done);
  const detail = () => h.rpc('workResultGet', { itemId });
  assert.equal((await detail()).pr, null);
  await detail();
  assert.equal(n, 1);
  finish({ env: { outcome: 'available', pullRequest: available } });
  await flush();
  assert.equal((await detail()).pr.pullRequest.checks, 'passing');
  assert.equal(h.launch().environment_id, 'env');
  const cached = h.launch().pr_json, refresh = prEnrichment(h.bb, h.db);
  await refresh(h.launch().request_id);
  assert.equal(n, 1);
  const lastKnown = { number: 9, title: 'Branch', state: 'open', url: 'https://github.com/a/b/pull/9',
    headRefName: 'fix', checks: 'passing', review: 'approved', attention: 'none' };
  const lastCheckedAt = JSON.parse(cached).checkedAt;
  assert.equal(typeof lastCheckedAt, 'number');
  for (const reply of [() => ({ env: { outcome: 'available', pullRequest: { ...available, url: 'http://invalid' } } }),
    () => ({ env: { outcome: 'unavailable', message: 'offline' } }), ...[404,503].map(status => () => { throw { status }; }),
    () => { throw new DOMException('timeout','TimeoutError'); }]) {
    h.db.exec('UPDATE assistant_work_launches SET pr_checked_at=0');
    replies[method] = reply;
    await detail();
    await flush();
    // Failed refreshes keep the last good snapshot instead of discarding it.
    const stored = JSON.parse(h.launch().pr_json);
    assert.equal(stored.outcome, 'unavailable');
    assert.deepEqual(stored.lastKnown, lastKnown);
    assert.equal(stored.lastCheckedAt, lastCheckedAt);
    assert.ok(h.launch().pr_checked_at > 0);
  }
  const stale = await detail();
  assert.deepEqual(stale.pr, { outcome: 'unavailable', lastKnown, lastCheckedAt });
  assert.equal(stale.prCheckedAt, lastCheckedAt);
  replies[method] = () => ({ env: { outcome: 'absent', extra: true } });
  h.db.exec('UPDATE assistant_work_launches SET pr_checked_at=0');
  await detail();
  await flush();
  assert.deepEqual((await detail()).pr, { outcome: 'absent' });
});

test('PR staleness survives unavailable refreshes with last known data and recovers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const replies = {}, h = await workFixture(t, { rpcReplies: replies });
  h.thread.environmentId = 'env';
  const available = { number: 9, title: 'Branch', state: 'open', url: 'https://github.com/a/b/pull/9', baseRefName: 'main',
    headRefName: 'fix', updatedAt: '2026-03-08T00:00:00Z', checks: { state: 'passing', failedCount: 0, pendingCount: 0 },
    review: { state: 'approved' }, attention: 'none' };
  const lastKnown = { number: 9, title: 'Branch', state: 'open', url: 'https://github.com/a/b/pull/9',
    headRefName: 'fix', checks: 'passing', review: 'approved', attention: 'none' };
  const method = 'bb--github-pr-status/pullRequests';
  replies['bb--github-pr-status/refresh'] = () => ({ ok: true });
  replies[method] = () => ({ env: { outcome: 'available', pullRequest: available } });
  const { itemId } = await h.report(done);
  const detail = () => h.rpc('workResultGet', { itemId });
  const recentPr = async () => (await h.rpc('todayGet')).recentResults.find(row => row.itemId === itemId)?.pr;

  // available → stored with a successful check time and shown in Today.
  await detail();
  await flush();
  let view = await detail();
  assert.equal(view.pr.outcome, 'available');
  assert.equal(view.pr.pullRequest.number, 9);
  const checkedAt = view.prCheckedAt;
  assert.equal(checkedAt, 1_000_000);
  assert.equal(JSON.parse(h.launch().pr_json).checkedAt, checkedAt);
  assert.equal((await recentPr())?.outcome, 'available');

  // available → unavailable: the last good snapshot and its check time are preserved.
  replies[method] = () => { throw Object.assign(Error('down'), { status: 503 }); };
  h.db.exec('UPDATE assistant_work_launches SET pr_checked_at=0');
  await detail();
  await flush();
  view = await detail();
  assert.deepEqual(view.pr, { outcome: 'unavailable', lastKnown, lastCheckedAt: checkedAt });
  assert.equal(view.prCheckedAt, checkedAt);
  // Today never surfaces the stale PR as a fresh live badge.
  const recent = await recentPr();
  assert.equal(recent?.outcome, 'unavailable');
  assert.equal('pullRequest' in recent, false);

  // Repeated failures keep the original successful check time, not the failed attempt.
  t.mock.timers.setTime(1_200_000);
  h.db.exec('UPDATE assistant_work_launches SET pr_checked_at=0');
  await detail();
  await flush();
  view = await detail();
  assert.deepEqual(view.pr, { outcome: 'unavailable', lastKnown, lastCheckedAt: checkedAt });
  assert.equal(view.prCheckedAt, checkedAt);

  // unavailable → available: the fresh check replaces the stale snapshot.
  replies[method] = () => ({ env: { outcome: 'available',
    pullRequest: { ...available, number: 10, url: 'https://github.com/a/b/pull/10' } } });
  h.db.exec('UPDATE assistant_work_launches SET pr_checked_at=0');
  await detail();
  await flush();
  view = await detail();
  assert.equal(view.pr.outcome, 'available');
  assert.equal(view.pr.pullRequest.number, 10);
  assert.equal(view.prCheckedAt, 1_200_000);
  assert.equal((await recentPr())?.outcome, 'available');
});


test('duplicate memory acceptance exposes a structured reason in EN and RU', async t => {
  for (const locale of ['en', 'ru']) {
    const h = await workFixture(t, { locale });
    const { itemId } = await h.report({ ...done, memoryCandidates: [note] });
    const first = await h.rpc('workResultGet', { itemId });
    await h.rpc('memoryPut', { assistantId, ...note, pinned: false, active: true });
    const duplicate = await h.call('workMemoryAccept', {
      itemId, reportId: first.report.id, candidateIndex: 0, expectedItemRevision: first.item.revision,
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, 'CONFLICT');
    assert.equal(duplicate.reason, 'duplicate_key');
    assert.equal(/\p{Script=Cyrillic}/u.test(duplicate.message), locale === 'ru');
  }
});

test('workResultGet refreshes pull requests on per-outcome thresholds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = await workFixture(t);
  const { itemId } = await h.report(done);
  const { workResultGet } = await import('../work-results.ts');
  const pr = { number: 10, title: 'Fix', state: 'open', url: 'https://github.com/a/b/pull/10',
    headRefName: 'feature-x', checks: 'passing', review: 'approved', attention: 'none' };
  const spy = t.mock.fn(async () => {});
  const setRow = (json, checkedAt) =>
    h.db.prepare('UPDATE assistant_work_launches SET pr_json=?, pr_checked_at=?').run(json, checkedAt);

  // unavailable: 15s threshold
  setRow(JSON.stringify({ outcome: 'unavailable', lastCheckedAt: 900_000 }), 1_000_000 - 15_000);
  spy.mock.resetCalls();
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 0, 'unavailable exactly at 15s stays fresh');
  setRow(JSON.stringify({ outcome: 'unavailable', lastCheckedAt: 900_000 }), 1_000_000 - 15_001);
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 1, 'unavailable past 15s refreshes');

  // absent: 5s threshold
  setRow(JSON.stringify({ outcome: 'absent', checkedAt: 900_000 }), 1_000_000 - 5_000);
  spy.mock.resetCalls();
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 0, 'absent exactly at 5s stays fresh');
  setRow(JSON.stringify({ outcome: 'absent', checkedAt: 900_000 }), 1_000_000 - 5_001);
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 1, 'absent past 5s refreshes');

  // available: 5min threshold
  setRow(JSON.stringify({ outcome: 'available', ...pr, checkedAt: 900_000 }), 1_000_000 - 300_000);
  spy.mock.resetCalls();
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 0, 'available exactly at 5min stays fresh');
  setRow(JSON.stringify({ outcome: 'available', ...pr, checkedAt: 900_000 }), 1_000_000 - 300_001);
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 1, 'available past 5min refreshes');

  // never checked: always refresh
  setRow(null, null);
  spy.mock.resetCalls();
  workResultGet(h.db, { itemId }, spy);
  assert.equal(spy.mock.callCount(), 1);
});
