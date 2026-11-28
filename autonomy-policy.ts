import type { AutonomyPolicy } from './rpc.ts';

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
export const quotaFreshnessMs = 15 * minuteMs;

export const autonomyRanks = { L0: 0, L1: 1, L2: 2, L3: 3 } as const;
export type AutonomyLevel = keyof typeof autonomyRanks;
export type QuietHours = { start: number; end: number };

export function effectiveLevel(level: AutonomyLevel, trippedAt: number | null): AutonomyLevel {
  return trippedAt !== null && level > 'L1' ? 'L1' : level;
}

function wallClock(timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return (at: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
      + at - Math.floor(at / 1000) * 1000;
  };
}

// A segment maps real instants to wall time with a constant UTC offset.
// Find a transition to the millisecond even when it skips the configured boundary.
function* offsetSegments(from: number, until: number, wall: ReturnType<typeof wallClock>) {
  const offsetAt = (at: number) => wall(at) - at;
  let start = from;
  let offset = offsetAt(start);
  for (let probe = from; probe < until;) {
    const next = Math.min(probe + 6 * hourMs, until);
    const nextOffset = offsetAt(next);
    if (nextOffset !== offset) {
      let lo = probe, hi = next;
      while (hi - lo > 1) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if (offsetAt(mid) === offset) lo = mid;
        else hi = mid;
      }
      yield { start, end: hi, offset };
      start = hi;
      offset = nextOffset;
    }
    probe = next;
  }
  yield { start, end: until, offset };
}

function midnight(wallMs: number) {
  return Math.floor(wallMs / dayMs) * dayMs;
}

export function localDayStartMs(now: number, timezone: string): number {
  const wall = wallClock(timezone);
  const day = midnight(wall(now));
  for (const { start, end, offset } of offsetSegments(day - 36 * hourMs, now + 1, wall)) {
    const candidate = Math.max(start, day - offset);
    if (candidate < end && candidate + offset < day + dayMs) return candidate;
  }
  throw new RangeError('Local day could not be resolved');
}

export function quietWindowEndMs(now: number, timezone: string, quiet: QuietHours | null): number | null {
  if (!quiet || quiet.start === quiet.end) return null;
  const wall = wallClock(timezone);
  const active = (wallMs: number) => {
    const minute = (wallMs - midnight(wallMs)) / minuteMs;
    return quiet.start < quiet.end ? quiet.start <= minute && minute < quiet.end
      : quiet.start <= minute || minute < quiet.end;
  };
  if (!active(wall(now))) return null;
  for (const { start, end, offset } of offsetSegments(now, now + 3 * dayMs, wall)) {
    const local = start + offset;
    if (!active(local)) return start;
    const sameDayEnd = midnight(local) + quiet.end * minuteMs;
    const candidate = sameDayEnd + (sameDayEnd <= local ? dayMs : 0) - offset;
    if (candidate < end) return candidate;
  }
  throw new RangeError('Quiet hours end could not be resolved');
}

type AdmissionInput = Pick<AutonomyPolicy, 'dailyBudget' | 'respectQuiet' | 'quotaFloorPct' | 'quotaAction'> & {
  now: number;
  timezone: string;
  quietHours: QuietHours | null;
  globalPaused: boolean;
  tripped: boolean;
  effectiveLevel: AutonomyLevel;
  hasGitWorkspace: boolean;
  hasHost: boolean;
  loopBlocked: boolean;
  derivedFromAutonomous: boolean;
  usedToday: number;
  activeSlots: number;
  maxParallel: number;
  quota: { remainingPct: number | null; observedAt: number | null; resetsAt: number | null } | null;
};

type Rejection = 'global_pause' | 'tripped' | 'level' | 'environment' | 'loop' | 'daily_budget' | 'quota';
export type Admission =
  | { outcome: 'rejected'; policy: Rejection; deferredUntil: null }
  | { outcome: 'deferred'; policy: 'quiet_hours' | 'parallel_limit' | 'quota'; deferredUntil: number | null }
  | { outcome: 'allow'; policy: null; deferredUntil: null };

const reject = (policy: Rejection): Admission => ({ outcome: 'rejected', policy, deferredUntil: null });

export function evaluateAdmission(input: AdmissionInput): Admission {
  const { now, quota } = input;
  if (input.globalPaused) return reject('global_pause');
  if (input.tripped) return reject('tripped');
  if (autonomyRanks[input.effectiveLevel] < autonomyRanks.L2) return reject('level');
  if (!input.hasGitWorkspace || !input.hasHost) return reject('environment');
  if (input.loopBlocked || input.derivedFromAutonomous) return reject('loop');
  if (input.usedToday >= input.dailyBudget) return reject('daily_budget');
  const quietEnd = input.respectQuiet ? quietWindowEndMs(now, input.timezone, input.quietHours) : null;
  if (quietEnd !== null) return { outcome: 'deferred', policy: 'quiet_hours', deferredUntil: quietEnd };
  if (input.activeSlots >= input.maxParallel) return { outcome: 'deferred', policy: 'parallel_limit', deferredUntil: null };
  if (input.quotaFloorPct > 0 && quota?.observedAt != null && quota.remainingPct !== null
    && now - quotaFreshnessMs <= quota.observedAt && quota.observedAt <= now && quota.remainingPct < input.quotaFloorPct) {
    if (input.quotaAction === 'reject') return reject('quota');
    const deferredUntil = quota.resetsAt !== null && quota.resetsAt > now ? quota.resetsAt : now + quotaFreshnessMs;
    return { outcome: 'deferred', policy: 'quota', deferredUntil };
  }
  return { outcome: 'allow', policy: null, deferredUntil: null };
}
