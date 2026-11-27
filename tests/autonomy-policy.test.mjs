import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveLevel, evaluateAdmission, localDayStartMs, quietWindowEndMs } from '../autonomy-policy.ts';

const now = Date.parse('2026-11-27T23:30:00.000Z');
const minute = 60_000;
const quietHours = { start: 22 * 60, end: 7 * 60 };
const quietEnd = Date.parse('2026-11-28T07:00:00.000Z');
const quota = { remainingPct: 14, observedAt: now - minute, resetsAt: now + 45 * minute };
const ready = { now, timezone: 'UTC', globalPaused: false, tripped: false, effectiveLevel: 'L2',
  hasGitWorkspace: true, hasHost: true, loopBlocked: false, derivedFromAutonomous: false, usedToday: 0,
  dailyBudget: 3, respectQuiet: true, quietHours: null, activeSlots: 0, maxParallel: 2, quotaFloorPct: 15,
  quotaAction: 'wait', quota: null };

const rejected = policy => ({ outcome: 'rejected', policy, deferredUntil: null });
const deferred = (policy, deferredUntil = null) => ({ outcome: 'deferred', policy, deferredUntil });
const allowed = { outcome: 'allow', policy: null, deferredUntil: null };
for (const [name, changes, expected] of [
  ['global pause', { globalPaused: true }, rejected('global_pause')],
  ['tripped', { tripped: true }, rejected('tripped')],
  ['L0', { effectiveLevel: 'L0' }, rejected('level')],
  ['L1', { effectiveLevel: 'L1' }, rejected('level')],
  ['missing git', { hasGitWorkspace: false }, rejected('environment')],
  ['missing host', { hasHost: false }, rejected('environment')],
  ['dedupe loop', { loopBlocked: true }, rejected('loop')],
  ['derived from autonomous work', { derivedFromAutonomous: true }, rejected('loop')],
  ['budget at limit', { usedToday: 3 }, rejected('daily_budget')],
  ['budget over limit', { usedToday: 4 }, rejected('daily_budget')],
  ['quiet hours', { quietHours }, deferred('quiet_hours', quietEnd)],
  ['ignore quiet hours', { quietHours, respectQuiet: false }, allowed],
  ['slots at limit', { activeSlots: 2 }, deferred('parallel_limit')],
  ['slots over limit', { activeSlots: 3 }, deferred('parallel_limit')],
  ['fresh low quota waits for reset', { quota }, deferred('quota', quota.resetsAt)],
  ['fresh low quota rejects', { quota, quotaAction: 'reject' }, rejected('quota')],
  ['low quota with no reset waits 15 minutes', { quota: { ...quota, resetsAt: null } }, deferred('quota', now + 15 * minute)],
  ['a past reset uses backoff', { quota: { ...quota, resetsAt: now - 1 } }, deferred('quota', now + 15 * minute)],
  ['a reset at the current instant uses backoff', { quota: { ...quota, resetsAt: now } }, deferred('quota', now + 15 * minute)],
  ['quota floor zero disables the check', { quota: { ...quota, remainingPct: 0 }, quotaFloorPct: 0 }, allowed],
  ['quota equal to the floor', { quota: { ...quota, remainingPct: 15 } }, allowed],
  ['an exactly 15-minute-old observation is fresh', { quota: { ...quota, observedAt: now - 15 * minute } }, deferred('quota', quota.resetsAt)],
  ['a snapshot older than 15 minutes is stale', { quota: { ...quota, observedAt: now - 15 * minute - 1 } }, allowed],
  ['future observation is ignored', { quota: { ...quota, observedAt: now + 1 } }, allowed],
  ['missing observation time is ignored', { quota: { ...quota, observedAt: null } }, allowed],
  ['missing percentage is ignored', { quota: { ...quota, remainingPct: null } }, allowed],
  ['L2 allowed', {}, allowed],
  ['L3 allowed below the budget and slot limits', { effectiveLevel: 'L3', usedToday: 2, activeSlots: 1 }, allowed],
  ['pause precedes trip', { globalPaused: true, tripped: true }, rejected('global_pause')],
  ['trip precedes effective level', { tripped: true, effectiveLevel: 'L1' }, rejected('tripped')],
  ['level precedes environment', { effectiveLevel: 'L1', hasHost: false }, rejected('level')],
  ['environment precedes loop', { hasGitWorkspace: false, loopBlocked: true }, rejected('environment')],
  ['loop precedes daily budget', { derivedFromAutonomous: true, usedToday: 3 }, rejected('loop')],
  ['daily budget precedes quiet hours', { usedToday: 3, quietHours }, rejected('daily_budget')],
  ['quiet hours precede slots and quota', { quietHours, activeSlots: 2, quota }, deferred('quiet_hours', quietEnd)],
  ['slots precede quota', { activeSlots: 2, quota }, deferred('parallel_limit')],
]) test(`admission · ${name}`, () => {
  const input = Object.freeze({ ...ready, ...changes });
  assert.deepEqual(evaluateAdmission(input), expected);
  assert.deepEqual(evaluateAdmission(input), expected);
});

for (const [timezone, at, expected] of [
  ['UTC', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00Z'],
  ['UTC', '2026-11-27T23:59:59.999Z', '2026-11-27T00:00:00Z'],
  ['Europe/Moscow', '2026-11-27T21:15:00Z', '2026-11-27T21:00:00Z'],
  ['Europe/Moscow', '2026-11-27T20:59:59.999Z', '2026-11-26T21:00:00Z'],
  ['Europe/Moscow', '2010-03-28T09:00:00Z', '2010-03-27T21:00:00Z'],
  ['Europe/Moscow', '2010-10-31T09:00:00Z', '2010-10-30T20:00:00Z'],
  ['America/New_York', '2026-03-08T10:00:00Z', '2026-03-08T05:00:00Z'],
  ['America/New_York', '2026-11-01T10:00:00Z', '2026-11-01T04:00:00Z'],
  ['America/New_York', '2026-11-02T10:00:00Z', '2026-11-02T05:00:00Z'],
  ['America/Sao_Paulo', '2018-11-04T15:00:00Z', '2018-11-04T03:00:00Z'],
  ['Pacific/Apia', '2011-12-30T10:00:00Z', '2011-12-30T10:00:00Z'],
]) test(`local day · ${timezone} at ${at}`, () => {
  assert.equal(localDayStartMs(Date.parse(at), timezone), Date.parse(expected));
});

for (const [timezone, at, start, end, expected] of [
  ['UTC', '2026-11-27T22:00:00Z', 1320, 420, '2026-11-28T07:00:00Z'],
  ['UTC', '2026-11-28T06:59:59.999Z', 1320, 420, '2026-11-28T07:00:00Z'],
  ['UTC', '2026-11-28T07:00:00Z', 1320, 420, null],
  ['UTC', '2026-11-28T12:00:00Z', 600, 780, '2026-11-28T13:00:00Z'],
  ['UTC', '2026-11-28T12:00:00Z', 600, 600, null],
  ['UTC', '2026-11-28T22:12:00Z', 1320, 0, '2026-11-29T00:00:00Z'],
  ['Europe/Moscow', '2026-11-27T20:00:00Z', 1320, 420, '2026-11-28T04:00:00Z'],
  ['Europe/Moscow', '2010-03-27T22:30:00Z', 1320, 150, '2010-03-27T23:00:00Z'],
  ['Europe/Moscow', '2010-10-30T22:15:00Z', 1320, 150, '2010-10-30T22:30:00Z'],
  ['Europe/Moscow', '2010-10-30T23:15:00Z', 1320, 150, '2010-10-30T23:30:00Z'],
  ['America/New_York', '2026-03-08T06:55:00Z', 1320, 150, '2026-03-08T07:00:00Z'],
  ['America/New_York', '2026-03-08T06:55:00Z', 1320, 240, '2026-03-08T08:00:00Z'],
  ['America/New_York', '2026-03-08T07:01:00Z', 1320, 150, null],
  ['America/New_York', '2026-11-01T05:15:00Z', 1320, 90, '2026-11-01T05:30:00Z'],
  ['America/New_York', '2026-11-01T06:15:00Z', 1320, 90, '2026-11-01T06:30:00Z'],
  ['America/New_York', '2026-11-01T05:50:00Z', 105, 180, '2026-11-01T06:00:00Z'],
  ['America/New_York', '2026-11-01T05:50:00Z', 1320, 180, '2026-11-01T08:00:00Z'],
  ['Australia/Lord_Howe', '2026-10-03T15:29:59.999Z', 1320, 135, '2026-10-03T15:30:00Z'],
]) test(`quiet end · ${timezone} at ${at}, ${start}–${end}`, () => {
  assert.equal(quietWindowEndMs(Date.parse(at), timezone, { start, end }), expected === null ? null : Date.parse(expected));
});

test('tripwire caps autonomy at L1 and preserves an explicit L0 downgrade', () => {
  for (const level of ['L0', 'L1', 'L2', 'L3']) {
    assert.equal(effectiveLevel(level, null), level);
    assert.equal(effectiveLevel(level, 0), level === 'L0' ? 'L0' : 'L1');
  }
});
