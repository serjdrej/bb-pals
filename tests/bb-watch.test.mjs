import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAlerts } from '../automation/bb-watch.mjs';

const ref = 'kalindudc/burn#24';
const url = 'https://github.com/kalindudc/burn/pull/24';

function snapshot({ release = {}, pull = {} } = {}) {
  return {
    release: { tag: 'desktop-v0.50.1', url: 'https://github.com/get-bb/bb/releases/tag/desktop-v0.50.1', ...release },
    pulls: { [ref]: { state: 'OPEN', url, head: 'aaa', reviewDecision: '', changesRequested: [], failures: [], ...pull } },
  };
}

function expectPullAlert(previous, current, message) {
  const alerts = findAlerts(snapshot({ pull: previous }), snapshot({ pull: current }));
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
