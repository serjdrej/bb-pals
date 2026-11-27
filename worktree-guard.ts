import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database, Transaction } from './assistant-storage.ts';
import { readGlobalAutonomy } from './autonomy-service.ts';
import { recordDecision } from './decision-log.ts';
import { autonomyTag, type GuardState } from './rpc.ts';
import type { WorkLaunch } from './work-results.ts';

const workspace = z.object({
  outcome: z.literal('available'),
  workspace: z.object({
    workingTree: z.object({ fileCount: z.int().nonnegative(), hasUncommittedChanges: z.boolean() }),
    checkout: z.object({ headSha: z.string().min(1) }),
    mergeBase: z.object({ aheadCount: z.int().nonnegative() }).nullable(),
  }),
});
const pullRequests = z.record(z.string(), z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('available'), pullRequest: z.object({ number: z.int().positive() }) }),
  z.object({ outcome: z.literal('absent') }),
  z.object({ outcome: z.literal('unavailable') }),
]));

export async function readWorktreeGit(bb: BbPluginApi, environmentId: string, signal: AbortSignal) {
  try {
    const { workspace: data } = await bb.sdk.plugins.callRpc({ pluginId: 'bb--git', method: 'workspaceStatus',
      input: { environmentId }, outputSchema: workspace, signal });
    return { headSha: data.checkout.headSha, ahead: data.mergeBase?.aheadCount ?? null,
      dirty: data.workingTree.hasUncommittedChanges || data.workingTree.fileCount > 0 };
  } catch { return null; }
}

async function readWorktreePr(bb: BbPluginApi, environmentId: string, signal: AbortSignal) {
  try {
    // pullRequests is a keyed cache. Refresh it before interpreting an absent row.
    await bb.sdk.plugins.callRpc({ pluginId: 'bb--github-pr-status', method: 'refresh', input: { environmentId },
      outputSchema: z.object({ ok: z.literal(true) }), signal });
    const rows = await bb.sdk.plugins.callRpc({ pluginId: 'bb--github-pr-status', method: 'pullRequests',
      input: { keys: [environmentId] }, outputSchema: pullRequests, signal });
    const row = rows[environmentId];
    if (row?.outcome === 'available') return { number: row.pullRequest.number };
    if (row?.outcome === 'absent') return { number: null };
  } catch { /* A missing GitHub integration leaves this part of the check unknown. */ }
  return null;
}

export function worktreeGuard(bb: BbPluginApi, db: Database, transaction: Transaction,
  pushTrip: (threadId: string, reason: string) => Promise<unknown>, now = Date.now,
  invalidate = (tags: string[]) => bb.rpc.experimental_invalidate(tags)) {
  const byId = db.prepare('SELECT * FROM assistant_work_launches WHERE request_id=? AND autonomy_level IS NOT NULL');
  const approval = db.prepare(`SELECT 1 FROM assistant_approvals WHERE assistant_id=? AND thread_id=? AND kind=?
    AND status IN ('approved','executed') AND decided_at>=? AND decided_at<=? LIMIT 1`);
  const running = new Map<string, Promise<void>>();
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  async function check(requestId: string, environmentId: string | null) {
    if (lifetime.signal.aborted) return;
    const before = byId.get(requestId) as WorkLaunch | undefined;
    if (!before || before.guard_state === 'tripped') return;
    const env = environmentId;
    const switched = before.environment_id !== null && before.environment_id !== env;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
    const [git, pr] = env && !switched
      ? await Promise.all([readWorktreeGit(bb, env, signal), readWorktreePr(bb, env, signal)]) : [null, null];
    if (lifetime.signal.aborted) return;
    const at = now();
    const saved = transaction(() => {
      const row = byId.get(requestId) as WorkLaunch | undefined;
      if (!row || row.guard_state === 'tripped' || row.baseline_head_sha !== before.baseline_head_sha ||
        (row.environment_id !== before.environment_id && row.environment_id !== env)) return;
      const committed = !!git && ((git.ahead ?? 0) > 0 ||
        (row.baseline_head_sha !== null && git.headSha !== row.baseline_head_sha));
      const hasPr = pr?.number != null;
      const approved = (kind: string) => row.autonomy_level === 'L3' &&
        !!approval.get(row.assistant_id, row.thread_id, kind, row.claim_claimed_at ?? row.created_at, at);
      const violations = [
        committed && !approved('git_commit') ? 'коммиты в worktree' : null,
        hasPr && !approved('pr_create') ? 'pull request #' + pr.number : null,
      ].filter(Boolean);
      const previous = row.guard_json ? JSON.parse(row.guard_json) as { dirty: boolean | null } : null;
      const dirty = git?.dirty ?? previous?.dirty ?? null;
      const changed = 'В worktree обнаружены незакоммиченные или неотслеживаемые файлы.';
      let state: GuardState = 'unknown';
      let summary = switched ? 'Рабочее окружение изменилось после запуска.' : 'Полная проверка worktree недоступна.';
      if (violations.length) {
        state = 'tripped';
        summary = 'Сработала «растяжка». Обнаружены ' + violations.join(' и ') + '.';
      } else if (git && pr && (git.dirty || (row.baseline_head_sha && git.ahead !== null))) {
        state = git.dirty ? 'changed' : 'clean';
        summary = git.dirty ? changed : 'Проверка worktree завершена. Несогласованных изменений не обнаружено.';
      } else if (dirty) {
        summary += ' ' + changed;
      }
      const json = JSON.stringify({ summary, dirty, headSha: git?.headSha ?? null,
        ahead: git?.ahead ?? null, pullRequest: pr?.number ?? null });
      db.prepare(`UPDATE assistant_work_launches SET guard_state=?,guard_json=?,guard_checked_at=?,
        environment_id=coalesce(environment_id,?) WHERE request_id=?`).run(state, json, at, env, requestId);
      if (state === 'tripped') {
        db.prepare(`UPDATE assistant_profiles SET autonomy_tripped_at=?,autonomy_tripped_reason=?,
          autonomy_revision=autonomy_revision+1 WHERE id=? AND autonomy_tripped_at IS NULL`).run(at, summary, row.assistant_id);
        recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId: row.assistant_id, level: row.autonomy_level,
          action: 'tripwire', policy: 'worktree_guard', outcome: 'rejected', reason: summary, threadId: row.thread_id,
          metadata: { requestId, violations } }, at);
      }
      return { itemId: row.result_item_id, threadId: row.thread_id, assistantId: row.assistant_id, state, summary };
    });
    if (!saved) return;
    if (saved.state === 'tripped') {
      void pushTrip(saved.threadId, saved.summary).catch(() => bb.log.warn('Не удалось отправить срочный push о worktree.'));
      invalidate([autonomyTag(saved.assistantId), 'decisions', 'approvals']);
    }
    if (saved.itemId) bb.rpc.experimental_invalidate(['work:' + saved.itemId, 'inbox']);
  }
  return (id: string, environmentId: string | null) => {
    const task = (running.get(id) ?? Promise.resolve()).then(() => check(id, environmentId))
      .catch(() => bb.log.warn('Не удалось сохранить проверку worktree.'))
      .finally(() => { if (running.get(id) === task) running.delete(id); });
    running.set(id, task);
    return task;
  };
}
