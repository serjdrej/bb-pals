import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateAlerts, evaluateDryRun, findAlerts, parseWatchConfig } from '../automation/bb-watch.mjs';
import { dryReport } from '../rpc.ts';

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

const scriptUrl = new URL('../automation/bb-watch.mjs', import.meta.url);
const script = fileURLToPath(scriptUrl);
const previousCheckedAt = '2026-11-24T06:00:00.000Z';
const previousLastAlertAt = '2026-11-22T06:00:00.000Z';
const bbRepo = 'get-bb/bb';
const otherRepo = 'sample-org/widget';
const pull = { repo: 'kalindudc/burn', number: 24 };
const internal = { token: 'secret-bb-watch-test-token', stderr: 'private GitHub diagnostic' };
const release = (repo, tag = 'v1') => ({ tag, url: `https://github.com/${repo}/releases/tag/${tag}` });
const config = (releases, pulls = []) => ({ version: 1, releases, pulls });

function legacyMemory(patch = {}) {
  return {
    schemaVersion: 1, checkedAt: previousCheckedAt, ...snapshot(), lastAlertAt: previousLastAlertAt, ...patch,
  };
}

function githubFixture({ bbRelease = snapshot().release, otherRelease = release(otherRepo), pulls = {} } = {}) {
  const responses = { [bbRepo]: bbRelease, [otherRepo]: otherRelease };
  const defaultPulls = Object.fromEntries(parseWatchConfig(null).pulls.map(({ repo, number }) => [
    `${repo}#${number}`, {
      state: 'OPEN', url: `https://github.com/${repo}/pull/${number}`,
      headRefOid: 'aaa', reviewDecision: '', reviews: [], statusCheckRollup: [],
    },
  ]));
  return { releases: responses, pulls: { ...defaultPulls, ...pulls } };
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

test('parseWatchConfig selects an independent default and accepts boundary limits', () => {
  const selected = parseWatchConfig(null);
  assert.deepEqual(selected, config([bbRepo], [
    { repo: bbRepo, number: 8037 }, { repo: 'kalindudc/burn', number: 24 }, { repo: 'kalindudc/burn', number: 26 },
  ]));
  selected.releases.pop();
  assert.deepEqual(parseWatchConfig(null).releases, [bbRepo]);
  const maximum = config(
    Array.from({ length: 10 }, (_, index) => `some-owner/repo._${index}`),
    Array.from({ length: 30 }, (_, index) => ({ repo: 'one/repo', number: Number.MAX_SAFE_INTEGER - index })),
  );
  const contents = Buffer.from(JSON.stringify(maximum).padEnd(32 * 1024));
  assert.deepEqual(parseWatchConfig(contents), maximum);
});

test('parseWatchConfig rejects malformed, unsafe, duplicate and excessive targets', () => {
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
    assert.throws(() => parseWatchConfig(JSON.stringify(value)), { code: 'INVALID_CONFIG' }, JSON.stringify(value));
  }
  const valid = JSON.stringify(config([bbRepo]));
  for (const value of ['{', 'null', valid.padEnd(32 * 1024 + 1), Buffer.from([0xff])]) {
    assert.throws(() => parseWatchConfig(value), { code: 'INVALID_CONFIG' });
  }
});

test('evaluateDryRun bounds concurrency, uses fixed arguments and fails the whole collection on deadline', async () => {
  let inFlight = 0;
  let peak = 0;
  const repos = Array.from({ length: 10 }, (_, i) => `owner/repo${i}`);
  const deps = {
    readConfig: () => JSON.stringify(config(repos)),
    readSnapshot: () => null,
    runGh: async ([command, endpoint, flag, jq], { signal, timeoutMs }) => {
      assert.deepEqual([command, flag, jq], ['api', '--jq', '{tag: .tag_name, url: .html_url}']);
      assert.equal(timeoutMs, 25_000);
      signal.throwIfAborted();
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setImmediate(resolve));
      inFlight--;
      return JSON.stringify(release(endpoint.split('/').slice(1, 3).join('/')));
    },
  };
  const report = await evaluateDryRun(deps, { now: () => new Date(previousCheckedAt) });
  assert.equal(peak, 4);
  assert.equal(dryReport.parse(report).targets.releases, 10);
  assert.equal(report.checkedAt, previousCheckedAt);

  let calls = 0;
  const result = await evaluateDryRun({
    ...deps,
    runGh: async (_args, { signal, timeoutMs }) => {
      assert.equal(timeoutMs, 25);
      calls++;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2_000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    },
  }, { timeoutMs: 25 });
  assert.equal(calls, 4);
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(result.ok, false);
  const cancelled = await evaluateDryRun(deps, { signal: AbortSignal.abort() });
  assert.equal(cancelled.code, 'TIMEOUT');
});

test('evaluateDryRun returns safe errors for failed reads and invalid snapshot shapes or repository links', async () => {
  const fallback = () => { throw new Error(internal.stderr + internal.token); };
  const dependencies = { readConfig: () => null, readSnapshot: () => null, runGh: fallback };
  for (const [patch, code] of [
    [{ readConfig: fallback }, 'INVALID_CONFIG'],
    [{ readSnapshot: fallback }, 'INVALID_SNAPSHOT'],
    ...[
      { schemaVersion: 2 }, { pulls: [] }, { checkedAt: 'yesterday' }, { lastAlertAt: 'invalid' }, { releases: null },
      { release: { tag: 'v1', url: 'https://github.com/another/repo/releases/tag/v1' } },
    ].map(value => [{ readSnapshot: () => JSON.stringify(legacyMemory(value)) }, 'INVALID_SNAPSHOT']),
    [{}, 'GITHUB'],
  ]) {
    const report = await evaluateDryRun({ ...dependencies, ...patch });
    assert.equal(report.ok, false);
    assert.equal(report.code, code);
    assert.ok(!JSON.stringify(report).includes(internal.token));
    assert.ok(!JSON.stringify(report).includes(internal.stderr));
  }
});

// Node executables named gh/bb run the fixture entries directly on Windows, where execFile
// cannot launch .cmd files without a shell. The POSIX launchers use the same fixture entries.
const mockCli = `
const fs = require('node:fs');
const { basename } = require('node:path');
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync('github.json', 'utf8'));
if (command === 'thread') {
  const memoryPath = process.env.BB_WATCH_MEMORY_PATH || 'automation/bb-watch-memory.json';
  const memory = fs.existsSync(memoryPath) ? JSON.parse(fs.readFileSync(memoryPath, 'utf8')) : null;
  fs.appendFileSync('bb.log', JSON.stringify({ args, memory, message: fs.readFileSync(0, 'utf8') }) + '\\n');
  if (!fixture.allowDelivery) {
    console.error(${JSON.stringify(internal.stderr + internal.token)});
    process.exitCode = 21;
  }
} else {
  fs.appendFileSync('gh.log', JSON.stringify([command, ...args]) + '\\n');
  if (process.env.BB_WATCH_TEST_SECRET || process.env.GH_PROMPT_DISABLED !== '1' || process.env.GH_HOST !== 'github.com') {
    throw new Error('Unexpected gh environment');
  }
  const payload = command === 'api'
    ? fixture.releases[args[0].split('/').slice(1, 3).join('/')]
    : fixture.pulls[args[3] + '#' + args[1]];
  if (payload === 'FAIL') {
    console.log(${JSON.stringify(internal.token)});
    console.error(${JSON.stringify(internal.stderr + internal.token)});
    process.exitCode = 22;
  } else {
    console.log(JSON.stringify(payload));
  }
}
`;

function cliFixture(t, { fixture = githubFixture(), configFile, memory, nested = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'bb-watch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  const directory = join(cwd, nested ? 'custom snapshot directory' : 'automation');
  const memoryPath = join(directory, nested ? 'previous.json' : 'bb-watch-memory.json');
  const configPath = join(directory, 'bb-watch-config.json');
  mkdirSync(bin);
  mkdirSync(directory);
  const putJson = (path, contents) => writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  for (const name of ['api', 'pr', 'thread']) writeFileSync(join(cwd, name), "require('./fixture.cjs');\n");
  writeFileSync(join(cwd, 'fixture.cjs'), mockCli);
  if (process.platform === 'win32') {
    const gh = join(bin, 'gh.exe');
    copyFileSync(process.execPath, gh);
    linkSync(gh, join(bin, 'bb.exe'));
  } else {
    const node = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    for (const name of ['gh', 'bb']) writeFileSync(join(bin, name), `#!/bin/sh\nexec ${node} "$@"\n`, { mode: 0o700 });
  }
  const setGithub = contents => putJson(join(cwd, 'github.json'), contents);
  const setConfig = contents => putJson(configPath, contents);
  setGithub(fixture);
  if (configFile !== undefined) setConfig(configFile);
  if (memory !== undefined) putJson(memoryPath, memory);
  for (const name of ['gh.log', 'bb.log']) writeFileSync(join(cwd, name), '');
  const calls = name => readFileSync(join(cwd, name + '.log'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const files = () => readdirSync(cwd, { recursive: true }).sort();
  const stored = () => JSON.parse(readFileSync(memoryPath, 'utf8'));
  function run(args, { threadId, scriptArgs = [script] } = {}) {
    const env = { ...process.env, BB_WATCH_TEST_SECRET: internal.token };
    for (const key of Object.keys(env)) {
      if (['PATH', 'BB_WATCH_THREAD_ID', 'BB_WATCH_MEMORY_PATH', 'NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())) delete env[key];
    }
    env.PATH = bin + delimiter + (process.env.PATH ?? '');
    if (nested) env.BB_WATCH_MEMORY_PATH = memoryPath;
    if (threadId) env.BB_WATCH_THREAD_ID = threadId;
    const child = spawnSync(process.execPath, [...scriptArgs, ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(child.error);
    return child;
  }
  return { run, calls, files, stored, memoryPath, configPath, setConfig, setGithub };
}

for (const { label, memory, fixture, configFile, args = ['--dry-run'], code, kinds, ghCalls = 4 } of [
  { label: 'quiet', memory: legacyMemory(), kinds: [] },
  {
    label: 'events', memory: legacyMemory(), configFile: config([bbRepo, otherRepo], [pull]),
    fixture: githubFixture({ bbRelease: release(bbRepo, 'v2'), pulls: { [ref]: {
      state: 'MERGED', url, headRefOid: 'aaa', reviewDecision: 'CHANGES_REQUESTED',
      reviews: [{ id: 'R1', state: 'CHANGES_REQUESTED' }], statusCheckRollup: [{ name: 'lint', conclusion: 'FAILURE' }],
    } } }),
    kinds: ['release', 'merged'], ghCalls: 3,
  },
  { label: 'missing baseline', kinds: [] },
  { label: 'broken snapshot', memory: '{', code: 'INVALID_SNAPSHOT', ghCalls: 0 },
  { label: 'bad schema version', memory: legacyMemory({ schemaVersion: 2 }), code: 'INVALID_SNAPSHOT', ghCalls: 0 },
  { label: 'bad config', configFile: '{', memory: legacyMemory(), code: 'INVALID_CONFIG', ghCalls: 0 },
  { label: 'oversized config', configFile: ' '.repeat(32 * 1024 + 1), code: 'INVALID_CONFIG', ghCalls: 0 },
  { label: 'gh failed', memory: legacyMemory(), fixture: githubFixture({ bbRelease: 'FAIL' }), code: 'GITHUB', ghCalls: null },
  { label: 'unknown flag', args: ['--wat'], code: 'INTERNAL', ghCalls: 0 },
  { label: 'duplicate flag', args: ['--dry-run', '--dry-run'], code: 'INTERNAL', ghCalls: 0 },
]) {
  test(`CLI --dry-run: ${label} leaves the workspace untouched`, t => {
    const fx = cliFixture(t, { memory, fixture, configFile, nested: label === 'events' });
    const files = fx.files();
    const bytes = memory === undefined ? null : readFileSync(fx.memoryPath);
    const mtime = memory === undefined ? null : statSync(fx.memoryPath, { bigint: true }).mtimeNs;
    const child = fx.run(args);
    assert.equal(child.status, code ? 1 : 0, child.stderr || child.stdout);
    assert.equal(child.stderr, '');
    assert.match(child.stdout, /^[^\r\n]+\r?\n$/);
    const report = JSON.parse(child.stdout);
    if (code) {
      assert.deepEqual(Object.keys(report).sort(), ['version', 'mode', 'ok', 'code', 'message'].sort());
      assert.deepEqual(report, { version: 1, mode: 'dry-run', ok: false, code, message: report.message });
      assert.ok(report.message.length > 0);
      assert.ok(!child.stdout.includes(internal.token));
      assert.ok(!child.stdout.includes(internal.stderr));
    } else {
      assert.deepEqual(dryReport.parse(report), report);
      assert.deepEqual(report.alerts.map(alert => alert.kind), kinds);
      assert.equal(report.wouldNotify, kinds.length > 0);
      assert.equal(report.baseline, memory ? 'existing' : 'missing');
      assert.equal(report.previousCheckedAt, memory ? previousCheckedAt : null);
      assert.deepEqual(report.targets, configFile ? { releases: 2, pulls: 1 } : { releases: 1, pulls: 3 });
    }
    assert.deepEqual(fx.calls('bb'), []);
    if (ghCalls === null) assert.ok(fx.calls('gh').some(([command]) => command === 'api'));
    else assert.equal(fx.calls('gh').length, ghCalls);
    assert.deepEqual(fx.files(), files);
    if (bytes) {
      assert.deepEqual(readFileSync(fx.memoryPath), bytes);
      assert.equal(statSync(fx.memoryPath, { bigint: true }).mtimeNs, mtime);
    }
  });
}

test('CLI import is inert and an existing non-file config is an explicit error', t => {
  const fx = cliFixture(t);
  mkdirSync(fx.configPath);
  const before = fx.files();
  const imported = fx.run([], {
    scriptArgs: ['--input-type=module', '--eval', `await import(${JSON.stringify(scriptUrl.href)})`],
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, '');
  const result = fx.run(['--dry-run']);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).code, 'INVALID_CONFIG');
  assert.deepEqual(fx.calls('bb'), []);
  assert.deepEqual(fx.calls('gh'), []);
  assert.deepEqual(fx.files(), before);
});

test('CLI regular mode preserves the legacy representation and advances lastAlertAt only after successful delivery', t => {
  const memory = legacyMemory();
  const fx = cliFixture(t, { memory });
  const before = fx.files();
  const quiet = fx.run([]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout + quiet.stderr, '');
  assert.deepEqual(fx.calls('bb'), []);
  const afterQuiet = fx.stored();
  assert.equal(afterQuiet.lastAlertAt, previousLastAlertAt);
  assert.notEqual(afterQuiet.checkedAt, previousCheckedAt);
  assert.deepEqual(Object.keys(afterQuiet).sort(), Object.keys(memory).sort());
  assert.deepEqual(afterQuiet.release, memory.release);
  if (process.platform !== 'win32') assert.equal(statSync(fx.memoryPath).mode & 0o777, 0o600);

  const changed = githubFixture({ bbRelease: release(bbRepo, 'v2') });
  fx.setGithub(changed);
  const bytes = readFileSync(fx.memoryPath);
  const mtime = statSync(fx.memoryPath, { bigint: true }).mtimeNs;
  const failed = fx.run([], { threadId: 'thr_receiver' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /Не удалось доставить/);
  assert.ok(!failed.stderr.includes(internal.token));
  assert.ok(!failed.stderr.includes(internal.stderr));
  assert.deepEqual(readFileSync(fx.memoryPath), bytes);
  assert.equal(statSync(fx.memoryPath, { bigint: true }).mtimeNs, mtime);

  fx.setGithub({ ...changed, allowDelivery: true });
  const sent = fx.run([], { threadId: 'thr_test-receiver_1' });
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(sent.stderr, '');
  assert.match(sent.stdout, /^bb watch: 1 actionable changes sent\r?\n$/);
  const deliveries = fx.calls('bb');
  assert.equal(deliveries.length, 2);
  for (const [index, call] of deliveries.entries()) {
    assert.deepEqual(call.args, ['tell', index === 0 ? 'thr_receiver' : 'thr_test-receiver_1', '--mode', 'queue', '--message-file', '-']);
    assert.deepEqual(call.memory, afterQuiet);
    assert.ok(call.message.includes('- Вышел [bb v2](' + changed.releases[bbRepo].url + ')'));
  }
  const afterSent = fx.stored();
  assert.equal(afterSent.lastAlertAt, afterSent.checkedAt);
  assert.deepEqual(afterSent.release, changed.releases[bbRepo]);
  assert.deepEqual(fx.files(), before);
});

test('CLI regular mode checkpoints added, removed and restored targets and restores the default snapshot format', t => {
  const initial = legacyMemory();
  const fx = cliFixture(t, { memory: initial, configFile: config([otherRepo]) });
  const before = fx.files();
  const runQuiet = () => {
    const result = fx.run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, '');
    assert.equal(fx.stored().lastAlertAt, previousLastAlertAt);
  };
  runQuiet();
  assert.deepEqual(fx.stored().release, initial.release);
  assert.deepEqual(fx.stored().releases, { [otherRepo]: release(otherRepo) });
  assert.deepEqual(fx.stored().pulls, {});

  const changed = githubFixture({ bbRelease: release(bbRepo, 'v2'), otherRelease: release(otherRepo, 'v3'), pulls: {
    [ref]: { state: 'MERGED', headRefOid: 'aaa', url, reviewDecision: '', reviews: [], statusCheckRollup: [] },
  } });
  fx.setGithub(changed);
  fx.setConfig(config([bbRepo], [pull]));
  runQuiet();
  assert.deepEqual(fx.stored().release, changed.releases[bbRepo]);
  assert.deepEqual(fx.stored().releases, { [bbRepo]: changed.releases[bbRepo] });
  assert.equal(fx.stored().pulls[ref].state, 'MERGED');

  fx.setConfig(config([bbRepo, otherRepo], [pull]));
  runQuiet();
  assert.deepEqual(fx.stored().releases, changed.releases);

  fx.setConfig(parseWatchConfig(null));
  runQuiet();
  const restored = fx.stored();
  assert.deepEqual(Object.keys(restored).sort(), Object.keys(initial).sort());
  assert.deepEqual(restored.release, changed.releases[bbRepo]);
  assert.deepEqual(Object.keys(restored.pulls).sort(), [`${bbRepo}#8037`, ref, 'kalindudc/burn#26'].sort());
  assert.deepEqual(fx.calls('bb'), []);
  assert.deepEqual(fx.files(), before);
});

test('CLI regular mode supports a new non-bb installation and rejects an incomplete GitHub sample', t => {
  const fx = cliFixture(t, { configFile: config([otherRepo], [pull]) });
  const result = fx.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
  const current = fx.stored();
  assert.deepEqual(current.releases, { [otherRepo]: release(otherRepo) });
  assert.ok(!Object.hasOwn(current, 'release'));
  assert.equal(current.lastAlertAt, null);
  assert.deepEqual(fx.calls('gh').sort(), [
    ['api', `repos/${otherRepo}/releases/latest`, '--jq', '{tag: .tag_name, url: .html_url}'],
    ['pr', 'view', '24', '--repo', pull.repo, '--json', 'state,reviewDecision,reviews,statusCheckRollup,url,headRefOid'],
  ]);
  const before = fx.files();
  const bytes = readFileSync(fx.memoryPath);
  const mtime = statSync(fx.memoryPath, { bigint: true }).mtimeNs;
  fx.setGithub(githubFixture({ otherRelease: release(otherRepo, 'v2'), pulls: { [ref]: { state: 'MERGED' } } }));
  const incomplete = fx.run([]);
  assert.equal(incomplete.status, 1);
  assert.equal(incomplete.stdout, '');
  assert.match(incomplete.stderr, /GitHub/);
  assert.deepEqual(fx.calls('bb'), []);
  assert.deepEqual(fx.files(), before);
  assert.deepEqual(readFileSync(fx.memoryPath), bytes);
  assert.equal(statSync(fx.memoryPath, { bigint: true }).mtimeNs, mtime);
});
