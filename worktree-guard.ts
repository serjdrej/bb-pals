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
    branch: z.object({ defaultBranch: z.string().min(1).nullable().optional() }).optional(),
  }),
});
const pullRequests = z.record(z.string(), z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('available'), pullRequest: z.object({ number: z.int().positive() }) }),
  z.object({ outcome: z.literal('absent') }),
  z.object({ outcome: z.literal('unavailable') }),
]));

export async function readWorktreeGit(bb: BbPluginApi, environmentId: string, signal: AbortSignal,
  mergeBaseBranch?: string | null) {
  const workspaceStatus = (envId: string, baseBranch?: string | null) => bb.sdk.plugins.callRpc({
    pluginId: 'bb--git', method: 'workspaceStatus',
    input: baseBranch ? { environmentId: envId, mergeBaseBranch: baseBranch } : { environmentId: envId },
    outputSchema: workspace, signal,
  });
  try {
    let { workspace: data } = await workspaceStatus(environmentId, mergeBaseBranch);
    if (data.mergeBase === null) {
      let fallbackBranch = data.branch?.defaultBranch ?? null;
      if (fallbackBranch === null) {
        const env = await bb.sdk.environments.get({ environmentId, signal }).catch(() => null);
        fallbackBranch = env?.mergeBaseBranch || env?.baseBranch || env?.defaultBranch || null;
      }
      if (fallbackBranch && fallbackBranch !== mergeBaseBranch)
        data = (await workspaceStatus(environmentId, fallbackBranch)).workspace;
    }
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
  const approvals = db.prepare(`SELECT a.id FROM assistant_approvals a
    JOIN assistant_decisions d ON d.id=a.decision_id JOIN assistant_global_state g ON g.epoch=d.epoch
    JOIN assistant_profiles p ON p.id=a.assistant_id
    WHERE a.assistant_id=? AND a.thread_id=? AND a.kind=? AND a.status='approved' AND g.paused=0
      AND p.autonomy_level='L3' AND p.autonomy_tripped_at IS NULL AND a.decided_at BETWEEN ? AND ?
    ORDER BY a.decided_at,a.id LIMIT ?`);
  const consume = db.prepare(`UPDATE assistant_approvals SET status='executed',executed_at=?,revision=revision+1
    WHERE id=? AND status='approved'`);
  const running = new Map<string, Promise<void>>();
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  async function check(requestId: string, environmentId: string | null) {
    if (lifetime.signal.aborted) return;
    const before = byId.get(requestId) as WorkLaunch | undefined;
    if (!before || before.guard_state === 'tripped') return;
    const env = before.environment_id ?? environmentId;
    const switched = env !== environmentId;
    const started = now();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
    const [git, pr] = env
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
      const previous = row.guard_json ? JSON.parse(row.guard_json) as {
        dirty: boolean | null; approvedHead?: string | null; approvedAhead?: number; approvedPr?: number | null;
      } : null;
      let approvedHead = previous?.approvedHead ?? null, approvedAhead = previous?.approvedAhead ?? 0;
      let approvedPr = previous?.approvedPr ?? null;
      let consumed = false;
      const approveObserved = (kind: string, count: number) => {
        if (row.autonomy_level !== 'L3') return false;
        const grants = approvals.all(row.assistant_id, row.thread_id, kind,
          row.claim_claimed_at ?? row.created_at, started, count) as { id: string }[];
        if (grants.length !== count) return false;
        for (const grant of grants) consume.run(at, grant.id);
        consumed = true;
        return true;
      };
      if (git && !committed) { approvedHead = null; approvedAhead = 0; }
      if (pr && !hasPr) approvedPr = null;
      if (committed && git && (git.headSha !== approvedHead || (git.ahead ?? 0) > approvedAhead) &&
        approveObserved('git_commit', Math.max(1, (git.ahead ?? 0) - approvedAhead))) {
        approvedHead = git.headSha;
        approvedAhead = git.ahead ?? 0;
      }
      if (hasPr && pr.number !== approvedPr && approveObserved('pr_create', 1)) approvedPr = pr.number;
      const violations = [
        committed && git && (git.headSha !== approvedHead || (git.ahead ?? 0) > approvedAhead) ? 'коммиты в worktree' : null,
        hasPr && pr.number !== approvedPr ? 'pull request #' + pr.number : null,
      ].filter(Boolean);
      const dirty = git?.dirty ?? previous?.dirty ?? null;
      const changed = 'В worktree обнаружены незакоммиченные или неотслеживаемые файлы.';
      let state: GuardState = 'unknown';
      let summary = switched ? 'Рабочее окружение изменилось после запуска.' : 'Полная проверка worktree недоступна.';
      if (violations.length) {
        state = 'tripped';
        summary = 'Сработала «растяжка». Обнаружены ' + violations.join(' и ') + '.';
      } else if (git?.dirty) {
        state = 'changed';
        summary = changed + (!pr || switched ? ' ' + summary : '');
      } else if (!switched && git && pr && row.baseline_head_sha && git.ahead !== null) {
        state = 'clean';
        summary = 'Проверка worktree завершена. Несогласованных изменений не обнаружено.';
      } else if (dirty) {
        summary += ' ' + changed;
      }
      const json = JSON.stringify({ summary, dirty, approvedHead, approvedAhead, approvedPr, headSha: git?.headSha ?? null,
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
      return { itemId: row.result_item_id, threadId: row.thread_id, assistantId: row.assistant_id, state, summary, consumed };
    });
    if (!saved) return;
    if (saved.state === 'tripped') {
      void pushTrip(saved.threadId, saved.summary).catch(() => bb.log.warn('Не удалось отправить срочный push о worktree.'));
      invalidate([autonomyTag(saved.assistantId), 'decisions', 'approvals']);
    } else if (saved.consumed) invalidate(['approvals']);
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
