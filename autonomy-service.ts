import { defaultServerLocale, guardText } from './server-i18n.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hashDto, readAutonomyReceipt, writeAutonomyReceipt, type Database, type Invalidate,
  type StoredProfile, type Transaction } from './assistant-storage.ts';
import { autonomyRanks, effectiveLevel, localDayStartMs } from './autonomy-policy.ts';
import { WatchFault } from './automations-adapter.ts';
import { recordDecision } from './decision-log.ts';
import { autonomyTag, normalizeAllowedTellThreads, parseAllowedTellThreadsJson, preferences, type RpcData, type RpcInput } from './rpc.ts';

type ProfileState = RpcData<'autonomySave'>;
type GlobalState = RpcData<'globalSettingsGet'>;
type Availability = RpcData<'autonomyGet'>['availability'];
type Placement = Pick<StoredProfile, 'root_thread_id' | 'preferences_json'>;

export function samePlacement(a: Placement, b: Placement) {
  return a.root_thread_id === b.root_thread_id && a.preferences_json === b.preferences_json;
}

function promotes(current: ProfileState, target: ProfileState['level']) {
  return autonomyRanks[target] >= autonomyRanks.L2 && autonomyRanks[target] > autonomyRanks[current.level];
}

function checkRevision(currentRevision: number, expectedRevision: number) {
  if (currentRevision !== expectedRevision) throw new WatchFault('CONFLICT', undefined, currentRevision);
}

export function readGlobalAutonomy(db: Database): GlobalState {
  const { paused, ...settings } = db.prepare(`SELECT paused,epoch,max_parallel AS maxParallel,
    decision_retention_days AS decisionRetentionDays,paused_at AS pausedAt,revision,updated_at AS updatedAt
    FROM assistant_global_state WHERE id=1`).get() as Omit<GlobalState, 'paused'> & { paused: number };
  return { ...settings, paused: paused === 1 };
}

export function readAutonomy(db: Database, assistantId: string) {
  const row = db.prepare(`SELECT autonomy_level AS level,autonomy_daily_budget AS dailyBudget,
    autonomy_loop_window_hours AS loopWindowHours,autonomy_quota_floor_pct AS quotaFloorPct,
    autonomy_quota_action AS quotaAction,autonomy_respect_quiet AS respectQuiet,autonomy_revision AS autonomyRevision,
    autonomy_tripped_at AS trippedAt,autonomy_tripped_reason AS trippedReason,allowed_tell_threads_json AS allowedTellThreadsJson,
    autonomy_egress_scope AS egressScope,autonomy_daily_egress_limit AS dailyEgressLimit,
    root_thread_id,preferences_json,push_timezone,push_quiet_start,push_quiet_end FROM assistant_profiles WHERE id=?`)
    .get(assistantId) as (Omit<ProfileState, 'respectQuiet' | 'allowedTellThreads'> & Placement & {
      respectQuiet: number; allowedTellThreadsJson: string;
      push_timezone: string | null; push_quiet_start: number | null; push_quiet_end: number | null;
    }) | undefined;
  if (!row) throw new WatchFault('NOT_FOUND');
  const { root_thread_id, preferences_json, push_timezone, push_quiet_start, push_quiet_end, respectQuiet, allowedTellThreadsJson, ...fields } = row;
  const state: ProfileState = { ...fields, respectQuiet: respectQuiet === 1, allowedTellThreads: parseAllowedTellThreadsJson(allowedTellThreadsJson) };
  return {
    state, root_thread_id, preferences_json,
    timezone: push_timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    quietHours: push_quiet_start === null || push_quiet_end === null ? null : { start: push_quiet_start, end: push_quiet_end },
  };
}

export function usedAutonomyToday(db: Database, assistantId: string, start: number, now: number): number {
  return (db.prepare(`SELECT count(*) AS count FROM assistant_decisions WHERE assistant_id=? AND action='launch'
    AND outcome IN ('pending','allowed') AND updated_at BETWEEN ? AND ?`).get(assistantId, start, now) as { count: number }).count;
}

export async function autonomyAvailability(bb: BbPluginApi, row: Placement): Promise<Availability> {
  const selected = preferences.parse(JSON.parse(row.preferences_json));
  let projectId = selected.projectId;
  let hostId: string | null = null;
  const signal = AbortSignal.timeout(5000);
  try {
    if (row.root_thread_id) {
      const thread = await bb.sdk.threads.get({ threadId: row.root_thread_id, signal });
      projectId = thread.projectId;
      if (thread.archivedAt != null || thread.deletedAt != null) return { projectId, hostId, status: 'unavailable' };
    }
    if (!projectId || projectId === 'proj_personal') return { projectId, hostId, status: 'no_git_workspace' };
    const project = await bb.sdk.projects.get({ projectId, signal });
    if (project.kind === 'personal' || !project.sources.length) return { projectId, hostId, status: 'no_git_workspace' };
    const hosts = new Set((await bb.sdk.hosts.list({ signal })).filter(host => host.status === 'connected'
      && host.lifecycle.phase === 'active').map(host => host.id));
    const sources = project.sources.filter(source => hosts.has(source.hostId)
      && (!selected.hostId || selected.hostId === source.hostId));
    hostId = (sources.find(source => source.isDefault) ?? sources[0])?.hostId ?? null;
    if (!hostId) return { projectId, hostId, status: 'no_host' };
    const { checkout } = await bb.sdk.projects.branches({ projectId, hostId, limit: '1', signal });
    // A worktree needs a base commit. A remote URL alone does not prove a checkout exists.
    return { projectId, hostId, status: (checkout.kind === 'branch' || checkout.kind === 'detached') && checkout.headSha
      ? 'available' : 'no_git_workspace' };
  } catch (cause) {
    const status = (cause as { status?: number } | null)?.status;
    return { projectId, hostId, status: status === 404 && hostId ? 'no_git_workspace' : 'unavailable' };
  }
}

export function autonomyService(bb: BbPluginApi, db: Database, transaction: Transaction, invalidate: Invalidate,
  now = Date.now, onPolicyChanged = () => {}, getLocale = defaultServerLocale) {
  const localized = <T extends ProfileState>(state: T): T => ({ ...state,
    trippedReason: state.trippedReason === null ? null : guardText(getLocale(), state.trippedReason),
  });
  function isLegacyProfileReceipt(receipt: object) {
    if (!('level' in receipt)) return false;
    const legacy = receipt as { allowedTellThreads?: unknown; egressScope?: unknown; dailyEgressLimit?: unknown };
    return legacy.allowedTellThreads === undefined || legacy.egressScope === undefined || legacy.dailyEgressLimit === undefined;
  }
  function normalizeLegacyProfileReceipt<T extends object>(receipt: T): T {
    if (!isLegacyProfileReceipt(receipt)) return receipt;
    const legacy = receipt as { allowedTellThreads?: unknown; egressScope?: unknown; dailyEgressLimit?: unknown };
    return { ...receipt,
      allowedTellThreads: legacy.allowedTellThreads ?? [],
      egressScope: legacy.egressScope ?? 'allowlist_and_children',
      dailyEgressLimit: legacy.dailyEgressLimit ?? 20 };
  }
  // Pre-0.9.1 inputs had no egress fields; pre-0.9 inputs had no allowlist either.
  // A retried input still at the defaults is logically identical to those legacy inputs.
  // Each fallback hash is only valid for receipts genuinely missing the fields its
  // input format predates: a receipt that has them under a legacy hash is corrupt.
  function legacyAutonomySaveHashes(input: RpcInput<'autonomySave'>): { hash: string; absent: string[] }[] {
    if (input.egressScope !== 'allowlist_and_children' || input.dailyEgressLimit !== 20) return [];
    const { egressScope: _egressScope, dailyEgressLimit: _dailyEgressLimit, ...v090Input } = input;
    const hashes = [{ hash: hashDto({ method: 'autonomySave', input: v090Input }), absent: ['egressScope', 'dailyEgressLimit'] }];
    if (input.allowedTellThreads.length === 0) {
      const { allowedTellThreads: _allowedTellThreads, ...v08Input } = v090Input;
      hashes.push({ hash: hashDto({ method: 'autonomySave', input: v08Input }),
        absent: ['allowedTellThreads', 'egressScope', 'dailyEgressLimit'] });
    }
    return hashes;
  }
  function readAutonomySaveReceipt(requestId: string, hash: string, legacyHashes: { hash: string; absent: string[] }[]) {
    try {
      return readAutonomyReceipt<ProfileState>(db, requestId, hash);
    } catch (error) {
      if (!legacyHashes.length || !(error instanceof WatchFault) || error.code !== 'CONFLICT') throw error;
      for (const legacy of legacyHashes) {
        try {
          const receipt = readAutonomyReceipt<ProfileState>(db, requestId, legacy.hash);
          if (!receipt) return undefined;
          const content = receipt as Record<string, unknown>;
          if (legacy.absent.some(field => content[field] !== undefined)) break;
          return receipt;
        } catch (legacyError) {
          if (!(legacyError instanceof WatchFault) || legacyError.code !== 'CONFLICT') throw legacyError;
        }
      }
      throw error;
    }
  }
  function saveOnce<T extends object>(requestId: string, hash: string, action: (at: number) => T,
    readReceipt: () => T | undefined = () => readAutonomyReceipt<T>(db, requestId, hash)) {
    return transaction(() => {
      const receipt = readReceipt();
      if (receipt) return { changed: false, data: normalizeLegacyProfileReceipt(receipt) };
      const at = now();
      const data = action(at);
      writeAutonomyReceipt(db, requestId, hash, data, at);
      return { changed: true, data };
    });
  }

  return {
    async get({ assistantId }: RpcInput<'autonomyGet'>): Promise<RpcData<'autonomyGet'>> {
      const placement = readAutonomy(db, assistantId);
      const environment = await autonomyAvailability(bb, placement);
      const { state, timezone, ...current } = readAutonomy(db, assistantId);
      const at = now();
      const start = localDayStartMs(at, timezone);
      return { ...localized(state), timezone, localDayStartMs: start, usedToday: usedAutonomyToday(db, assistantId, start, at),
        effectiveLevel: effectiveLevel(state.level, state.trippedAt),
        availability: samePlacement(placement, current) ? environment : { projectId: null, hostId: null, status: 'unavailable' } };
    },
    async save(input: RpcInput<'autonomySave'>) {
      const { assistantId, expectedRevision, requestId, confirm, ...rawPolicy } = input;
      const allowedTellThreads = normalizeAllowedTellThreads(rawPolicy.allowedTellThreads);
      if (allowedTellThreads === null)
        throw new WatchFault('INVALID_CONFIG', 'Разрешённые цели отправки должны быть идентификаторами тредов вида thr_.');
      const policy = { ...rawPolicy, allowedTellThreads };
      const hash = hashDto({ method: 'autonomySave', input });
      const legacyHashes = legacyAutonomySaveHashes(input);
      const readReceipt = () => readAutonomySaveReceipt(requestId, hash, legacyHashes);
      const receipt = readReceipt();
      if (receipt) return localized(normalizeLegacyProfileReceipt(receipt));
      const placement = readAutonomy(db, assistantId);
      checkRevision(placement.state.autonomyRevision, expectedRevision);
      const promotion = promotes(placement.state, policy.level);
      if (promotion && confirm !== true) throw new WatchFault('INVALID_CONFIG', 'Подтвердите повышение уровня автономности.');
      const environment = promotion ? await autonomyAvailability(bb, placement) : null;
      const saved = saveOnce(requestId, hash, at => {
        const current = readAutonomy(db, assistantId);
        const { autonomyRevision, trippedAt, trippedReason, ...previousPolicy } = current.state;
        checkRevision(autonomyRevision, expectedRevision);
        if (promotion && !samePlacement(placement, current)) throw new WatchFault('TARGET_CHANGED', 'Проект профиля изменился. Обновите панель.');
        if (environment && environment.status !== 'available') throw new WatchFault('UNAVAILABLE',
          'Для уровней L2 и L3 нужны Git-проект и доступная машина.');
        if (hashDto(policy) === hashDto(previousPolicy)) return current.state;
        db.prepare(`UPDATE assistant_profiles SET autonomy_level=?,autonomy_daily_budget=?,autonomy_loop_window_hours=?,
          autonomy_quota_floor_pct=?,autonomy_quota_action=?,autonomy_respect_quiet=?,allowed_tell_threads_json=?,
          autonomy_egress_scope=?,autonomy_daily_egress_limit=?,
          autonomy_revision=autonomy_revision+1
          WHERE id=? AND autonomy_revision=?`).run(policy.level, policy.dailyBudget, policy.loopWindowHours, policy.quotaFloorPct,
          policy.quotaAction, Number(policy.respectQuiet), JSON.stringify(policy.allowedTellThreads), policy.egressScope,
          policy.dailyEgressLimit, assistantId, expectedRevision);
        recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId, level: policy.level, action: 'config_apply',
          policy: 'autonomy_settings', outcome: 'allowed', reason: 'Изменены настройки автономности.',
          metadata: { before: previousPolicy, after: policy } }, at);
        return { ...policy, autonomyRevision: autonomyRevision + 1, trippedAt, trippedReason };
      }, readReceipt);
      if (saved.changed && saved.data.autonomyRevision !== expectedRevision) {
        invalidate([autonomyTag(assistantId), 'decisions', 'approvals']);
        onPolicyChanged();
      }
      return localized(saved.data);
    },
    resetTrip(input: RpcInput<'autonomyResetTrip'>) {
      const { assistantId, expectedRevision, requestId } = input;
      const saved = saveOnce(requestId, hashDto({ method: 'autonomyResetTrip', input }), at => {
        const { state } = readAutonomy(db, assistantId);
        checkRevision(state.autonomyRevision, expectedRevision);
        if (state.trippedAt === null) return state;
        db.prepare(`UPDATE assistant_profiles SET autonomy_tripped_at=NULL,autonomy_tripped_reason=NULL,
          autonomy_revision=autonomy_revision+1 WHERE id=? AND autonomy_revision=?`).run(assistantId, expectedRevision);
        recordDecision(db, { epoch: readGlobalAutonomy(db).epoch, assistantId, level: state.level, action: 'tripwire',
          policy: 'trip_reset', outcome: 'allowed', reason: 'Ограничение автономности снято вручную.',
          metadata: { trippedAt: state.trippedAt, trippedReason: state.trippedReason } }, at);
        return { ...state, autonomyRevision: expectedRevision + 1, trippedAt: null, trippedReason: null };
      });
      if (saved.changed && saved.data.autonomyRevision !== expectedRevision) {
        invalidate([autonomyTag(assistantId), 'decisions', 'approvals']);
        onPolicyChanged();
      }
      return localized(saved.data);
    },
    globalSave(input: RpcInput<'globalSettingsSave'>) {
      const { expectedRevision, requestId, maxParallel, decisionRetentionDays } = input;
      const saved = saveOnce(requestId, hashDto({ method: 'globalSettingsSave', input }), at => {
        const current = readGlobalAutonomy(db);
        checkRevision(current.revision, expectedRevision);
        if (current.maxParallel === maxParallel && current.decisionRetentionDays === decisionRetentionDays) return current;
        db.prepare(`UPDATE assistant_global_state SET max_parallel=?,decision_retention_days=?,revision=revision+1,updated_at=?
          WHERE id=1 AND revision=?`).run(maxParallel, decisionRetentionDays, at, expectedRevision);
        recordDecision(db, { epoch: current.epoch, action: 'config_apply', policy: 'global_settings', outcome: 'allowed',
          reason: 'Изменены общие настройки автономности.', metadata: {
            before: { maxParallel: current.maxParallel, decisionRetentionDays: current.decisionRetentionDays },
            after: { maxParallel, decisionRetentionDays },
          } }, at);
        return { ...current, maxParallel, decisionRetentionDays, updatedAt: at, revision: expectedRevision + 1 };
      });
      if (saved.changed && saved.data.revision !== expectedRevision) {
        invalidate(['autonomy-global', 'decisions']);
        onPolicyChanged();
      }
      return saved.data;
    },
  };
}
