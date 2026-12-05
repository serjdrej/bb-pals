import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateAlerts } from '../watch-evaluator.ts';
import { collect, parseConfig } from '../watcher-engine.ts';

const ref = 'kalindudc/burn#24';
const url = 'https://github.com/kalindudc/burn/pull/24';
const findAlerts = (previous, current, locale) =>
  evaluateAlerts(previous, current, locale).map(alert => alert.text);

function snapshot({ release = {}, pull = {} } = {}) {
  return {
    release: { tag: 'desktop-v0.50.1', url: 'https://github.com/get-bb/bb/releases/tag/desktop-v0.50.1', ...release },
    pulls: { [ref]: { state: 'OPEN', url, head: 'aaa', reviewDecision: '', changesRequested: [], failures: [], ...pull } },
  };
}

function expectPullAlert(previous, current, message) {
  const alerts = findAlerts(snapshot({ pull: previous }), snapshot({ pull: current }), 'ru');
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].includes(`[${ref}](${url})`));
  assert.match(alerts[0], message);
}

test('bb Watch is silent without changes', () => {
  assert.deepEqual(findAlerts(snapshot(), snapshot()), []);
});

test('bb Watch reports a new release with its link', () => {
  const release = { tag: 'desktop-v0.50.2', url: 'https://github.com/get-bb/bb/releases/tag/desktop-v0.50.2' };
  const alerts = findAlerts(snapshot(), snapshot({ release }));
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].includes(`[bb ${release.tag}](${release.url})`));
});

test('bb Watch reports a PR merged', () => {
  expectPullAlert({}, { state: 'MERGED' }, /принят/);
});

test('bb Watch reports a PR closed without merging', () => {
  expectPullAlert({}, { state: 'CLOSED' }, /закрыт без слияния/);
});

test('bb Watch reports a new CHANGES_REQUESTED review with the same review decision', () => {
  const previous = { reviewDecision: 'CHANGES_REQUESTED', changesRequested: ['review_1'] };
  expectPullAlert(previous, { ...previous, changesRequested: ['review_1', 'review_2'] }, /запрос на правки/);
});

test('bb Watch reports the transition to CHANGES_REQUESTED without a new review ID', () => {
  const changesRequested = ['review_1'];
  expectPullAlert({ changesRequested, reviewDecision: 'REVIEW_REQUIRED' }, { changesRequested, reviewDecision: 'CHANGES_REQUESTED' }, /запрос на правки/);
});

test('bb Watch reports a newly failing CI check on the same head', () => {
  expectPullAlert({ failures: ['lint'] }, { failures: ['lint', 'test'] }, /упала проверка CI/);
});

test('bb Watch reports the same failing CI check on a new head', () => {
  expectPullAlert({ failures: ['test'] }, { head: 'bbb', failures: ['test'] }, /упала проверка CI/);
});

test('bb Watch deduplicates a repeated CI failure on the same head', () => {
  const state = snapshot({ pull: { failures: ['test'] } });
  assert.deepEqual(findAlerts(state, snapshot({ pull: { failures: ['test'] } })), []);
});

test('bb Watch ignores new review and CI failures on an already closed PR', () => {
  const previous = snapshot({ pull: { state: 'CLOSED' } });
  const current = snapshot({ pull: {
    state: 'CLOSED', head: 'bbb', reviewDecision: 'CHANGES_REQUESTED', changesRequested: ['review_1'], failures: ['test'],
  } });
  assert.deepEqual(findAlerts(previous, current), []);
});

const previousCheckedAt = '2026-11-24T06:00:00.000Z';
const previousLastAlertAt = '2026-11-22T06:00:00.000Z';
const bbRepo = 'get-bb/bb';
const otherRepo = 'sample-org/widget';
const pull = { repo: 'kalindudc/burn', number: 24 };
const release = (repo, tag = 'v1') => ({ tag, url: `https://github.com/${repo}/releases/tag/${tag}` });
const config = (releases, pulls = []) => ({ version: 1, releases, pulls });

function legacyMemory(patch = {}) {
  return {
    schemaVersion: 1, checkedAt: previousCheckedAt, ...snapshot(), lastAlertAt: previousLastAlertAt, ...patch,
  };
}

test('evaluateAlerts reports structured events and legacy messages from the same comparison', () => {
  const previous = snapshot();
  const current = snapshot({
    release: release(bbRepo, 'v2'),
    pull: { reviewDecision: 'CHANGES_REQUESTED', changesRequested: ['R1'], failures: ['lint'] },
  });
  const alerts = evaluateAlerts(previous, current);
  assert.deepEqual(alerts.map(({ text, ...alert }) => alert), [
    { kind: 'release', repo: bbRepo, url: current.release.url },
    { kind: 'changes_requested', ...pull, url },
    { kind: 'ci_failed', ...pull, url },
  ]);
  assert.deepEqual(alerts.map(alert => alert.text), findAlerts(previous, current));
});

test('multiple release repos compare by identity, with a case-insensitive baseline', () => {
  const previous = legacyMemory({
    releases: { [bbRepo]: release(bbRepo, 'v1'), [otherRepo]: release(otherRepo, 'v2') },
  });
  const current = legacyMemory({
    releases: {
      'GET-BB/BB': release(bbRepo, 'v2'),
      [otherRepo]: release(otherRepo, 'v1'),
      'third/repo': release('third/repo'),
    },
  });
  assert.deepEqual(evaluateAlerts(previous, current).map(({ repo, kind }) => ({ repo, kind })), [
    { repo: 'GET-BB/BB', kind: 'release' }, { repo: otherRepo, kind: 'release' },
  ]);
  assert.deepEqual(evaluateAlerts(previous, { releases: {}, pulls: {} }), []);
  assert.deepEqual(evaluateAlerts({ release: previous.release, releases: {}, pulls: {} }, current), []);
});

test('a legacy release baseline is used only for get-bb/bb and a new PR has no alert', () => {
  const previous = legacyMemory({ pulls: {} });
  const current = {
    releases: { [bbRepo]: release(bbRepo, 'v2'), [otherRepo]: release(otherRepo) },
    pulls: snapshot({ pull: { state: 'MERGED' } }).pulls,
  };
  assert.deepEqual(evaluateAlerts(previous, current).map(alert => alert.repo), [bbRepo]);
});

test('parseConfig accepts boundary limits', () => {
  const maximum = config(
    Array.from({ length: 10 }, (_, index) => `some-owner/repo._${index}`),
    Array.from({ length: 30 }, (_, index) => ({ repo: 'one/repo', number: Number.MAX_SAFE_INTEGER - index })),
  );
  const contents = Buffer.from(JSON.stringify(maximum).padEnd(32 * 1024));
  assert.deepEqual(parseConfig(contents), maximum);
});

test('parseConfig rejects malformed, unsafe, duplicate and excessive targets', () => {
  const invalidRepos = [
    'https://github.com/get-bb/bb', '-flag/repo', 'owner/--flag', 'owner/..', '../repo',
    'owner/.', 'owner/repo/extra', 'owner/repo?query', 'owner/repo#hash', 'owner/repo\n', 'owner/repo;whoami',
    'owner/repo%2fextra', 'owner/ｂｂ', 'owner//repo', 'owner\\repo', 'a'.repeat(40) + '/repo',
  ];
  const invalid = [
    ...invalidRepos.flatMap(repo => [config([repo]), config([], [{ ...pull, repo }])]),
    config([bbRepo, 'Get-BB/BB']), config([], [pull, { ...pull, repo: 'Kalindudc/Burn' }]),
    config(Array.from({ length: 11 }, (_, i) => `owner/repo${i}`)),
    config([], Array.from({ length: 31 }, (_, i) => ({ ...pull, number: i + 1 }))),
    config([]), { ...config([bbRepo]), version: '1' }, { ...config([bbRepo]), extra: true },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '24'].map(number => config([], [{ ...pull, number }])),
    config([], [{ ...pull, extra: true }]),
  ];
  for (const value of invalid) {
    assert.throws(() => parseConfig(JSON.stringify(value)), { code: 'INVALID_CONFIG' }, JSON.stringify(value));
  }
  const valid = JSON.stringify(config([bbRepo]));
  for (const value of ['{', 'null', valid.padEnd(32 * 1024 + 1), Buffer.from([0xff])]) {
    assert.throws(() => parseConfig(value), { code: 'INVALID_CONFIG' });
  }
});

test('collect bounds concurrency, uses fixed arguments and fails the whole collection on deadline', async () => {
  let inFlight = 0;
  let peak = 0;
  const repos = Array.from({ length: 10 }, (_, i) => `owner/repo${i}`);
  const watchConfig = config(repos);
  const runGh = async ([command, endpoint, flag, jq], { signal, timeoutMs }) => {
    assert.deepEqual([command, flag, jq], ['api', '--jq', '{tag: .tag_name, url: .html_url}']);
    assert.equal(timeoutMs, 25_000);
    signal.throwIfAborted();
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return JSON.stringify(release(endpoint.split('/').slice(1, 3).join('/')));
  };
  const now = () => new Date(previousCheckedAt);
  const sample = await collect(watchConfig, runGh, { now });
  assert.equal(peak, 4);
  assert.equal(Object.keys(sample.releases).length, 10);
  assert.equal(sample.checkedAt, previousCheckedAt);

  let calls = 0;
  await assert.rejects(collect(watchConfig, async (_args, { signal, timeoutMs }) => {
    assert.equal(timeoutMs, 25);
    calls++;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2_000);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  }, { now, timeoutMs: 25 }), { code: 'TIMEOUT' });
  assert.equal(calls, 4);
  await assert.rejects(collect(watchConfig, runGh, { now, signal: AbortSignal.abort() }), { code: 'TIMEOUT' });
});
