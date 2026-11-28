import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { quotaFreshnessMs } from './autonomy-policy.ts';
import { hashDto, type Database, type Invalidate, type Transaction } from './assistant-storage.ts';
import { entityId, type RpcData } from './rpc.ts';

const listMethod = 'provider-usage.v1.listResources';
const getMethod = 'provider-usage.v1.getResource';
const windowSchema = z.object({
  kind: z.string(), usedPercent: z.number().nonnegative(), resetsAt: z.string().nullable(),
});
const knownKinds = new Set(['five-hour', 'daily', 'weekly', 'custom']);
const resource = z.object({
  id: z.string().min(1), providerId: entityId,
  scope: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('host'), hostId: entityId }),
    z.object({ kind: z.literal('shared') }),
  ]),
});
const inventory = z.object({ resources: z.array(resource) });
const measurement = z.object({
  accountKey: z.string().nullable().default(null), observedAt: z.int().nonnegative().nullable(),
  usage: z.discriminatedUnion('status', [
    z.object({ status: z.literal('ok'), windows: z.array(windowSchema) }),
    z.object({ status: z.literal(['not_installed', 'unauthenticated', 'expired', 'error']) }),
  ]),
});

type Snapshot = RpcData<'quotaList'>['items'][number];
const fields = `resource_id AS resourceId,plugin_id AS pluginId,provider_id AS providerId,host_id AS hostId,
  status,remaining_pct AS remainingPct,resets_at AS resetsAt,observed_at AS observedAt,fetched_at AS fetchedAt`;
const refreshTimeoutMs = 45_000;

export function readAdmissionQuota(db: Database, providerId: string, hostId: string, now: number) {
  // Prefer a fresh snapshot for the selected machine. A shared source is the fallback.
  return db.prepare(`SELECT remaining_pct AS remainingPct,observed_at AS observedAt,resets_at AS resetsAt
    FROM assistant_quota_snapshots WHERE provider_id=? AND (host_id=? OR host_id IS NULL)
    AND status='ok' AND remaining_pct IS NOT NULL AND observed_at BETWEEN ? AND ?
    ORDER BY host_id IS NOT NULL DESC,remaining_pct,observed_at DESC,resource_id LIMIT 1`)
    .get(providerId, hostId, now - quotaFreshnessMs, now) as
    Pick<Snapshot, 'remainingPct' | 'observedAt' | 'resetsAt'> | undefined ?? null;
}

async function collect<T, R>(items: T[], action: (item: T) => Promise<R>) {
  let index = 0;
  const results: R[] = [];
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    while (index < items.length) {
      const position = index++;
      results[position] = await action(items[position]);
    }
  }));
  return results;
}

export function quotaService(bb: BbPluginApi, db: Database, transaction: Transaction, invalidate: Invalidate, now = Date.now) {
  const put = db.prepare(`INSERT INTO assistant_quota_snapshots(resource_id,plugin_id,provider_id,host_id,account_key,
    status,remaining_pct,resets_at,observed_at,raw_json,fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(resource_id) DO UPDATE SET provider_id=excluded.provider_id,host_id=excluded.host_id,
    account_key=excluded.account_key,status=excluded.status,remaining_pct=excluded.remaining_pct,
    resets_at=excluded.resets_at,observed_at=excluded.observed_at,raw_json=excluded.raw_json,fetched_at=excluded.fetched_at`);
  const read = db.prepare(`SELECT ${fields} FROM assistant_quota_snapshots ORDER BY provider_id,host_id,plugin_id,resource_id`);
  const remove = db.prepare('DELETE FROM assistant_quota_snapshots WHERE resource_id=?');
  const markError = db.prepare(`UPDATE assistant_quota_snapshots SET status='error',remaining_pct=NULL,resets_at=NULL,
    fetched_at=? WHERE plugin_id=?`);
  const lifetime = new AbortController();
  let polling: Promise<void> | undefined;
  let forced: Promise<void> | undefined;

  async function poll(refresh: boolean) {
    if (lifetime.signal.aborted) return;
    const requestSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(refreshTimeoutMs)]);
    const sdk = bb.sdk.plugins;
    let pluginIds: string[];
    try {
      const discovered = await sdk.experimental_discoverRpc({ method: listMethod, signal: requestSignal() });
      pluginIds = [...new Set(discovered.flatMap(({ pluginId }) => entityId.safeParse(pluginId).success ? [pluginId] : []))];
    } catch {
      if (!lifetime.signal.aborted) bb.log.debug('Не удалось обнаружить источники квот.');
      return;
    }
    const inventories = await collect(pluginIds, async pluginId => {
      const signal = requestSignal();
      try {
        signal.throwIfAborted();
        const { resources } = await sdk.callRpc({ pluginId, method: listMethod, input: {}, outputSchema: inventory, signal });
        return { pluginId, resources: [...new Map(resources.map(item => [item.id, item])).values()] };
      } catch { return { pluginId, resources: null }; }
    });
    const snapshots = await collect(inventories.flatMap(({ pluginId, resources }) =>
      (resources ?? []).map(item => ({ pluginId, item }))), async ({ pluginId, item }) => {
      let response: z.infer<typeof measurement> | null = null;
      const signal = requestSignal();
      try {
        signal.throwIfAborted();
        response = await sdk.callRpc({ pluginId, method: getMethod, input: { resourceId: item.id, refresh },
          outputSchema: measurement, signal });
      } catch { /* Report a failed resource independently of the rest of the source. */ }
      const fetchedAt = now(), usage = response?.usage;
      const windows = usage?.status === 'ok' ? usage.windows.filter(window => knownKinds.has(window.kind)) : [];
      const remainingPct = windows.length ? Math.max(0, 100 - Math.max(...windows.map(window => window.usedPercent))) : null;
      const resets = windows.filter(window => Math.max(0, 100 - window.usedPercent) === remainingPct)
        .map(window => window.resetsAt === null ? NaN : Date.parse(window.resetsAt)).filter(reset => reset > fetchedAt);
      return { pluginId, item, response, status: usage?.status === 'ok' && !windows.length ? 'unknown' : usage?.status ?? 'error',
        remainingPct,
        resetsAt: resets.length ? Math.min(...resets) : null, fetchedAt, windows };
    });
    if (lifetime.signal.aborted) return;
    const available = new Set(snapshots.map(({ pluginId, item }) => hashDto([pluginId, item.id])));
    const failed = new Set(inventories.filter(source => source.resources === null).map(source => source.pluginId));
    transaction(() => {
      for (const row of read.all() as Snapshot[])
        if (!available.has(row.resourceId) && !failed.has(row.pluginId)) remove.run(row.resourceId);
      for (const pluginId of failed) markError.run(now(), pluginId);
      for (const { pluginId, item, response, status, remainingPct, resetsAt, fetchedAt, windows } of snapshots)
        put.run(hashDto([pluginId, item.id]), pluginId, item.providerId, item.scope.kind === 'host' ? item.scope.hostId : null,
          response?.accountKey ?? null, status, remainingPct, resetsAt, response?.observedAt ?? null, JSON.stringify(windows), fetchedAt);
    });
    invalidate(['quotas']);
  }

  function refresh(force: boolean) {
    if (forced) return forced;
    if (!force && polling) return polling;
    const start = () => poll(force).catch(() => {
      if (!lifetime.signal.aborted) bb.log.warn('Не удалось обновить кэш квот.');
    });
    if (force) {
      forced = (polling ?? Promise.resolve()).then(start).finally(() => { forced = undefined; });
      return forced;
    }
    polling = start().finally(() => { polling = undefined; });
    return polling;
  }

  const startup = setTimeout(() => void refresh(false), 1500).unref();
  bb.background.schedule('quota-tick', '*/5 * * * *', () => refresh(false));
  bb.onDispose(() => { clearTimeout(startup); lifetime.abort(); });
  function cached(at = now()): RpcData<'quotaList'> {
    const items = (read.all() as Snapshot[]).map(row => row.status === 'ok' &&
      (row.observedAt === null || row.observedAt < at - quotaFreshnessMs || row.observedAt > at)
      ? { ...row, status: 'unknown' as const, remainingPct: null, resetsAt: null } : row);
    return { items };
  }
  return {
    cached,
    async list(input: { refresh?: boolean }): Promise<RpcData<'quotaList'>> {
      if (input.refresh) await refresh(true);
      lifetime.signal.throwIfAborted();
      return cached();
    },
  };
}
