import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateDryRun } from '../watch-evaluator.ts';
import { failure } from '../automations-adapter.ts';
import { collect, compare, parseConfig, parseSnapshot } from '../watcher-engine.ts';

const repo = 'get-bb/bb';
const ref = repo + '#23';
const config = { version: 1, releases: [repo], pulls: [{ repo, number: 23 }] };
const now = () => new Date('2026-08-01T11:00:00Z');
const checkedAt = '2026-08-01T10:00:00Z';
const past = '2026-08-01T10:30:00Z';
const tag = version => ({ tag: version, url: `https://github.com/${repo}/releases/tag/${version}` });
const url = `https://github.com/${repo}/pull/23`;
const initial = {
  schemaVersion: 1, checkedAt, lastAlertAt: null, release: tag('v1'),
  pulls: { [ref]: { state: 'OPEN', url, head: 'a'.repeat(40), reviewDecision: '', changesRequested: [], failures: [] } },
};
const pr = { state: 'OPEN', url, headRefOid: 'a'.repeat(40), reviewDecision: '', reviews: [],
  statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '', name: 'pending' }],
  mergedAt: null, closedAt: null, updatedAt: past };

function github(version, pull) {
  return async args => args[0] === 'api' ? JSON.stringify(tag(version)) : JSON.stringify(pull);
}

const legacy = (readSnapshot, runGh, input = config) => evaluateDryRun({
  readConfig: () => JSON.stringify(input), readSnapshot: () => readSnapshot, runGh,
}, { now });

for (const [name, previous, version, metadata, expected] of [
  ['first baseline', null, 'v2', { state: 'MERGED', mergedAt: past }, []],
  ['release stayed the same', initial, 'v1', {}, []],
  ['release', initial, 'v2', {}, ['release']],
  ['merged', initial, 'v1', { state: 'MERGED', mergedAt: past }, ['merged']],
  ['closed', initial, 'v1', { state: 'CLOSED', closedAt: past }, ['closed']],
  ['review IDs', initial, 'v1',
    { reviews: [{ id: 'review_id', state: 'CHANGES_REQUESTED' }], reviewDecision: 'CHANGES_REQUESTED' }, ['changes_requested']],
  ['change request with no newly visible review ID', initial, 'v1', { reviewDecision: 'CHANGES_REQUESTED' }, ['changes_requested']],
  ['CI', initial, 'v1', { statusCheckRollup: [{ conclusion: 'FAILURE', name: 'build' }] }, ['ci_failed']],
  ['added target', { ...initial, pulls: {} }, 'v1', { state: 'CLOSED', closedAt: past }, []],
  ['case-only edit', { ...initial, pulls: { [ref.toUpperCase()]: initial.pulls[ref] } }, 'v1',
    { state: 'CLOSED', closedAt: past }, ['closed']],
]) {
  test(`watcher comparison matches the pinned pilot for ${name}`, async () => {
    const bytes = previous ? JSON.stringify(previous) : null;
    const runGh = github(version, { ...pr, ...metadata });
    const report = await legacy(bytes, runGh);
    assert.equal(report.ok, true, JSON.stringify(report));
    const snapshot = await collect(parseConfig(JSON.stringify(config)), runGh, { now });
    const events = compare(parseSnapshot(bytes), parseSnapshot(JSON.stringify(snapshot)));
    assert.deepEqual(events.map(({ alert }) => alert.kind), expected);
    assert.deepEqual(events.map(({ alert: { importance, ...alert } }) => alert), report.alerts);
    assert.deepEqual(events.map(({ alert }) => alert.importance),
      expected.map(kind => ['ci_failed', 'changes_requested'].includes(kind) ? 'urgent' : 'normal'));
  });
}

test('a repeated close has a distinct persisted transition identity and overlapping observations share it', async () => {
  const before = parseSnapshot(JSON.stringify(initial));
  const first = await collect(config, github('v1', { ...pr, state: 'CLOSED', closedAt: past }), { now });
  const overlap = await collect(config, github('v1', { ...pr, state: 'CLOSED', closedAt: past }), {
    now: () => new Date('2026-08-01T11:01:00Z'),
  });
  const later = await collect(config, github('v1', { ...pr, state: 'CLOSED', closedAt: '2026-08-02T09:00:00Z' }), { now });
  assert.equal(compare(before, first)[0].transitionId, compare(before, overlap)[0].transitionId);
  assert.notEqual(compare(before, first)[0].transitionId, compare(before, later)[0].transitionId);
  assert.deepEqual(compare(parseSnapshot(JSON.stringify(first)), overlap), []);
});

test('corrupt snapshots fail before comparison in both engines', async () => {
  for (const bytes of ['{', JSON.stringify({ ...initial, lastAlertAt: 'yesterday' }),
    JSON.stringify({ ...initial, pulls: { [ref]: { ...initial.pulls[ref], failures: null } } })]) {
    assert.throws(() => parseSnapshot(bytes), { code: 'INVALID_SNAPSHOT' });
    const report = await legacy(bytes, () => assert.fail('a corrupt snapshot must not reach GitHub'));
    assert.equal(report.code, 'INVALID_SNAPSHOT');
  }
  assert.throws(() => parseConfig({ ...config, releases: [repo, repo.toUpperCase()] }), { code: 'INVALID_CONFIG' });
});

test('incomplete GitHub data cannot produce a sample', async () => {
  for (const pull of [{ ...pr, reviews: undefined }, { ...pr, headRefOid: undefined },
    { ...pr, state: 'CLOSED', closedAt: null }, { ...pr, url: `https://github.com/${repo}/pull/24` }]) {
    await assert.rejects(collect(config, github('v1', pull), { now }), { code: 'GITHUB' });
  }
  const report = await legacy(JSON.stringify(initial), github('v1', { ...pr, reviews: undefined }));
  assert.equal(report.code, 'GITHUB');
});

test('an existing repository without releases gets a nullable baseline and alerts on its first release', async () => {
  const releaseOnly = { version: 1, releases: [repo], pulls: [] };
  const calls = [];
  const withoutRelease = async args => {
    calls.push(args);
    if (args[1] === `repos/${repo}/releases/latest`)
      throw Object.assign(new Error('gh: Not Found'), { stderr: 'gh: Not Found (HTTP 404)', exitCode: 1 });
    if (args[1] === `repos/${repo}`) return JSON.stringify({ full_name: repo });
    assert.fail('unexpected gh call: ' + args.join(' '));
  };
  const empty = await collect(releaseOnly, withoutRelease, { now });
  assert.equal(empty.releases[repo], null);
  assert.deepEqual(calls.map(args => args[1]), [`repos/${repo}/releases/latest`, `repos/${repo}`]);
  const emptyParsed = parseSnapshot(JSON.stringify(empty));
  assert.equal(emptyParsed.releases[repo], null);
  assert.deepEqual(compare(emptyParsed, parseSnapshot(JSON.stringify(empty))), []);

  const first = { ...empty, releases: { [repo]: tag('v1') } };
  const events = compare(emptyParsed, parseSnapshot(JSON.stringify(first)));
  assert.deepEqual(events.map(({ alert }) => alert.kind), ['release']);
  assert.equal(events[0].event.evidence.tag, 'v1');

  const dryRun = await legacy(JSON.stringify(empty), withoutRelease, releaseOnly);
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun));
  assert.deepEqual(dryRun.alerts, []);
});

test('a missing repository does not count as an empty release baseline and errors name the target', async () => {
  const releaseOnly = { version: 1, releases: [repo], pulls: [] };
  const missing = async args => {
    throw Object.assign(new Error('gh: Not Found'), { stderr: 'gh: Not Found (HTTP 404)', exitCode: 1 });
  };
  try {
    await collect(releaseOnly, missing, { now });
    assert.fail('missing repositories must fail');
  } catch (error) {
    assert.equal(error.code, 'GITHUB');
    assert.match(error.message, new RegExp(repo.replace('/', '\\/')));
    assert.equal(failure(error, 'en').message, `Could not load GitHub data for ${repo}.`);
  }

  const brokenPull = async args => args[0] === 'api'
    ? JSON.stringify(tag('v1'))
    : (() => { throw Object.assign(new Error('private detail'), { stderr: 'HTTP 404', exitCode: 1 }); })();
  try {
    await collect(config, brokenPull, { now });
    assert.fail('missing pull requests must fail');
  } catch (error) {
    assert.equal(error.code, 'GITHUB');
    assert.match(error.message, /get-bb\/bb#23/);
    assert.equal(failure(error, 'en').message, `Could not load GitHub data for ${repo}#23.`);
  }
});
