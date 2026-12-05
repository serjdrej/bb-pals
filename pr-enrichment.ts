import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database } from './assistant-storage.ts';
import { ghPull, prView } from './rpc.ts';
import type { WorkLaunch } from './work-results.ts';

const prRow = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('available'), pullRequest: z.object({
    number: prView.shape.number, state: prView.shape.state, title: z.string(), headRefName: z.string(), baseRefName: z.string(),
    updatedAt: z.string(), url: ghPull, checks: z.object({ state: prView.shape.checks, failedCount: z.int(), pendingCount: z.int() }),
    review: z.object({ state: prView.shape.review }), attention: prView.shape.attention,
  }) }), z.object({ outcome: z.literal('absent') }), z.object({ outcome: z.literal('unavailable'), message: z.string() }),
]);
export function prEnrichment(bb: BbPluginApi, db: Database) {
  const running = new Map<string, Promise<void>>();
  async function update(requestId: string) {
    const row = db.prepare('SELECT * FROM assistant_work_launches WHERE request_id=?').get(requestId) as WorkLaunch | undefined;
    const cached = row?.pr_json ? JSON.parse(row.pr_json) as { outcome?: string; checkedAt?: number; lastKnown?: unknown; lastCheckedAt?: number | null } : null;
    const ttl = cached?.outcome === 'absent' ? 5000 : cached?.outcome === 'unavailable' ? 15000 : 60000;
    if (!row || (row.pr_checked_at !== null && Date.now() - row.pr_checked_at < ttl)) return;
    let json: string | null = null;
    try {
      const signal = AbortSignal.timeout(15000);
      const env = row.environment_id ?? (await bb.sdk.threads.get({ threadId: row.thread_id, signal })).environmentId;
      if (!env) throw Error('no environment');
      if (!row.environment_id) db.prepare('UPDATE assistant_work_launches SET environment_id=? WHERE request_id=?').run(env, requestId);
      await bb.sdk.plugins.callRpc({ pluginId: 'bb--github-pr-status', method: 'refresh', input: { environmentId: env },
        outputSchema: z.object({ ok: z.literal(true) }), signal }).catch(() => undefined);
      const rows = await bb.sdk.plugins.callRpc({ pluginId: 'bb--github-pr-status', method: 'pullRequests', input: { keys: [env] },
        outputSchema: z.record(z.string(), prRow), signal });
      const match = rows[env];
      const at = Date.now();
      if (match?.outcome === 'absent') json = JSON.stringify({ outcome: 'absent', checkedAt: at });
      else if (match?.outcome === 'available') {
        const p = match.pullRequest;
        json = JSON.stringify({ outcome: 'available', number: p.number, title: p.title.slice(0, 300), state: p.state, url: p.url,
          headRefName: p.headRefName.slice(0, 256), checks: p.checks.state, review: p.review.state,
          attention: p.attention, updatedAt: p.updatedAt, checkedAt: at });
      } else throw Error('PR unavailable');
    } catch {
      bb.log.debug('PR недоступен для запуска ' + requestId);
      const at = Date.now();
      let lastKnown: unknown;
      let lastCheckedAt: number | null = null;
      if (cached?.outcome === 'unavailable') {
        lastKnown = cached.lastKnown;
        lastCheckedAt = cached.lastCheckedAt ?? null;
      } else if (cached && cached.outcome !== 'absent') {
        try {
          lastKnown = prView.strip().parse(cached);
          lastCheckedAt = cached.checkedAt ?? row.pr_checked_at;
        } catch { lastKnown = undefined; }
      }
      json = JSON.stringify({ outcome: 'unavailable', ...(lastKnown ? { lastKnown } : {}), lastCheckedAt });
    }
    db.prepare('UPDATE assistant_work_launches SET pr_json=?, pr_checked_at=? WHERE request_id=?')
      .run(json, Date.now(), requestId);
    if (row.result_item_id) bb.rpc.experimental_invalidate(['work:' + row.result_item_id, 'inbox']);
  }
  return (id: string) => {
    const pending = running.get(id);
    if (pending) return pending;
    const task = update(id).catch(() => bb.log.debug('Не удалось обновить PR')).finally(() => running.delete(id));
    running.set(id, task);
    return task;
  };
}
