import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const memoryPath = process.env.BB_WATCH_MEMORY_PATH ?? join(process.cwd(), 'automation', 'bb-watch-memory.json');
const watchedPulls = [
  ['get-bb/bb', 8037],
  ['kalindudc/burn', 24],
  ['kalindudc/burn', 26],
];
const runway = { encoding: 'utf8', timeout: 25_000, maxBuffer: 4 * 1024 * 1024 };
const failedChecks = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function github(args) {
  return JSON.parse(execFileSync('gh', args, {
    ...runway,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function sample() {
  const release = github(['api', 'repos/get-bb/bb/releases/latest', '--jq', '{tag: .tag_name, url: .html_url}']);
  const pulls = {};
  for (const [repo, number] of watchedPulls) {
    const pr = github([
      'pr', 'view', String(number), '--repo', repo, '--json',
      'state,reviewDecision,reviews,statusCheckRollup,url,headRefOid',
    ]);
    pulls[`${repo}#${number}`] = {
      state: pr.state,
      url: pr.url,
      head: pr.headRefOid,
      reviewDecision: pr.reviewDecision,
      changesRequested: pr.reviews.filter(review => review.state === 'CHANGES_REQUESTED').map(review => review.id),
      failures: [...new Set(pr.statusCheckRollup
        .filter(check => failedChecks.has(check.conclusion ?? check.state))
        .map(check => check.name ?? check.context ?? 'CI'))].sort(),
    };
  }
  return { schemaVersion: 1, checkedAt: new Date().toISOString(), release, pulls };
}

export function findAlerts(previous, current) {
  const alerts = [];
  if (current.release.tag !== previous.release.tag) {
    alerts.push(`Вышел [bb ${current.release.tag}](${current.release.url}). Посмотреть изменения и решить, когда обновить сервер.`);
  }
  for (const [ref, pr] of Object.entries(current.pulls)) {
    const old = previous.pulls[ref];
    if (!old) continue;
    const link = `[${ref}](${pr.url})`;
    if (old.state !== pr.state && pr.state === 'MERGED') {
      alerts.push(`${link} принят. Для локального форка проверьте, когда изменение попадёт в релиз.`);
    }
    if (old.state !== pr.state && pr.state === 'CLOSED') {
      alerts.push(`${link} закрыт без слияния. Проверьте причину закрытия.`);
    }
    if (pr.state !== 'OPEN') continue;
    const newReview = pr.changesRequested.some(id => !old.changesRequested.includes(id));
    if (newReview || (pr.reviewDecision === 'CHANGES_REQUESTED' && old.reviewDecision !== pr.reviewDecision)) {
      alerts.push(`${link} получил запрос на правки. Откройте замечания ревью.`);
    }
    if (pr.failures.length && (old.head !== pr.head || pr.failures.some(name => !old.failures.includes(name)))) {
      alerts.push(`В ${link} упала проверка CI. Откройте вкладку Checks.`);
    }
  }
  return alerts;
}

function deliver(alerts, threadId) {
  if (!/^thr_[a-zA-Z0-9]+$/.test(threadId ?? '')) throw new Error('BB_WATCH_THREAD_ID is missing or invalid');
  const report = alerts.map(alert => `- ${alert}`).join('\n');
  execFileSync('bb', ['thread', 'tell', threadId, '--mode', 'queue', '--message-file', '-'], {
    ...runway,
    input: `Ежедневная проверка bb нашла события для пользователя. Верни краткую сводку из этих пунктов. Пройди только по этим фактам, без инструментов и без действий с релизами или PR.\n\n${report}\n`,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function run() {
  const previous = existsSync(memoryPath) ? JSON.parse(readFileSync(memoryPath, 'utf8')) : null;
  if (previous && previous.schemaVersion !== 1) throw new Error('Unexpected bb watch memory schema');
  const current = sample();
  const alerts = previous ? findAlerts(previous, current) : [];
  if (alerts.length) deliver(alerts, process.env.BB_WATCH_THREAD_ID);
  const memory = { ...current, lastAlertAt: alerts.length ? current.checkedAt : previous?.lastAlertAt ?? null };
  const staged = `${memoryPath}.tmp`;
  writeFileSync(staged, `${JSON.stringify(memory, null, 2)}\n`, { mode: 0o600 });
  renameSync(staged, memoryPath);
  if (alerts.length) console.log(`bb watch: ${alerts.length} actionable changes sent`);
}

if (import.meta.main) {
  try {
    run();
  } catch (error) {
    console.error(`bb watch failed: ${String(error.message).split('\n')[0]}`);
    process.exitCode = 1;
  }
}
