import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automaticAvatar, lensFinish, resolveAvatarDisplay, validateEmoji } from '../avatars.ts';
import { assistantRoute, groupProfiles, profileStatus, relativeTime } from '../ui-logic.ts';
import { profileInput } from './fixtures.mjs';

test('lens finishes match the linear sRGB reference colors', () => {
  for (const [color, base, hi, shade] of [
    ['#000000', '#6F6F6F', '#C6C6C6', '#3F3F3F'],
    ['#FFFFFF', '#BFBFBF', '#E1E1E1', '#707070'],
    ['amber', '#E5A44F', '#F2D6BF', '#875F2B'],
  ]) {
    assert.deepEqual(lensFinish(color), { base, hi, shade });
  }
  assert.deepEqual(lensFinish('future-color'), lensFinish('slate'));
  assert.deepEqual(lensFinish('#e5a44f'), lensFinish('amber'));
});

test('automatic avatars hash the original profile ID as UTF-8', () => {
  for (const [id, lens, color] of [
    ['thr_watch12', 'watch', 'amber'],
    ['помощник', 'folio', 'tide'],
    ['🚀', 'watch', 'slate'],
    ['THR_WATCH12', 'pulse', 'jade'],
  ]) {
    const expected = { v: 1, kind: 'preset', presetId: 'lenses-v1-' + lens, color };
    assert.deepEqual(automaticAvatar(id), expected);
    assert.deepEqual(automaticAvatar(id), expected);
  }
});

test('display fallbacks preserve the stored avatar and its authored color', () => {
  const id = 'thr_watch12';
  assert.equal(resolveAvatarDisplay(id, null).color, 'amber');
  for (const legacy of [
    { v: 1, kind: 'icon', icon: 'Bot', color: 'unknown' },
    { v: 1, kind: 'initials', color: 'slate' },
    { v: 1, kind: 'preset', presetId: 'future-lens', color: '#ABCDEF' },
  ]) {
    const snapshot = { ...legacy };
    const display = resolveAvatarDisplay(id, Object.freeze(legacy));
    assert.equal(display.lens.id, 'lenses-v1-watch');
    assert.equal(display.color, snapshot.color);
    assert.deepEqual(legacy, snapshot);
  }
  const oldEmoji = { v: 1, kind: 'emoji', emoji: 'legacy text', color: 'rose' };
  assert.equal(resolveAvatarDisplay(id, oldEmoji), oldEmoji);
});

test('custom emoji accepts one emoji grapheme after trimming', () => {
  for (const emoji of ['🔭', '👩🏽‍💻', '🇷🇺', '🇷', '7️⃣']) assert.equal(validateEmoji(' ' + emoji + ' '), emoji);
  for (const value of ['', 'hello', 'Я', '7', 'A\u20E3', '\u20E3', '🔭🦉', '🚀 x', '😀' + '\u0301'.repeat(31)]) {
    assert.equal(validateEmoji(value), null);
  }
});

test('relative time uses elapsed minutes and hours, then a short local date', () => {
  const now = new Date(2026, 10, 25, 15).getTime();
  const minute = 60_000;
  assert.equal(relativeTime(now - minute + 1, now), 'сейчас');
  assert.equal(relativeTime(now - 2 * minute, now), '2 мин');
  assert.equal(relativeTime(now - 180 * minute, now), '3 ч');
  assert.equal(relativeTime(now - 24 * 60 * minute, now), 'вчера');
  const old = new Date(2026, 10, 18, 12).getTime();
  assert.equal(relativeTime(old, now), new Intl.DateTimeFormat('ru', { month: 'short', day: 'numeric' }).format(old));
});

function makeProfile(id, updatedAt, threadId = null, archived = false) {
  return { ...profileInput, id, threadId, archived, avatar: null, updatedAt };
}

test('groups follow the RPC lifecycle and sort by descending timestamp and ascending ID', () => {
  const profiles = [
    makeProfile('z', 10, 'thr_z'),
    makeProfile('a', 10, 'thr_a'),
    makeProfile('B', 10, 'thr_b'),
    makeProfile('recent', 11, 'thr_recent'),
    makeProfile('draft-older', 20),
    makeProfile('draft-newer', 21),
    makeProfile('archived', 24, 'thr_archived', true),
    makeProfile('archive-without-thread', 25, null, true),
  ];
  const groups = groupProfiles(Object.freeze(profiles));
  assert.deepEqual(Object.keys(groups), ['active', 'draft', 'archive']);
  assert.deepEqual(groups.active.map(profile => profile.id), ['recent', 'B', 'a', 'z']);
  assert.deepEqual(groups.draft.map(profile => profile.id), ['draft-newer', 'draft-older']);
  assert.deepEqual(groups.archive.map(profile => profile.id), ['archive-without-thread', 'archived']);
});

test('status follows the live indicator without changing the RPC lifecycle', () => {
  const profile = makeProfile('asst_test', 10, 'thr_test');
  const waiting = { indicator: 'waiting-for-input', indicatorLabel: 'Thread needs user input', status: 'active', runtimeStatus: 'active' };
  assert.deepEqual(profileStatus(profile, waiting), {
    label: 'Ждёт ответа', accessible: 'Thread needs user input', indicator: 'waiting-for-input', kind: 'thread',
  });
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'runtime', indicatorLabel: null }).label, 'В работе');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'none', runtimeStatus: 'waiting-for-host' }).label, 'Ждёт машину');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'runtime', runtimeStatus: 'future', indicatorLabel: 'Resuming' }).label, 'Resuming');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'future', indicatorLabel: '' }).label, 'В работе');
  assert.deepEqual(profileStatus(profile, { ...waiting, indicator: 'future-status', indicatorLabel: 'New status' }), {
    label: 'New status', accessible: 'New status', indicator: 'none', kind: 'thread',
  });
  assert.equal(profileStatus(profile).label, 'Чат открыт');
  assert.equal(profileStatus({ ...profile, archived: true }, waiting).label, 'В архиве');
  assert.equal(profileStatus({ ...profile, threadId: null }).label, 'Без чата');
});

test('the panel parses new, root and encoded profile routes safely', () => {
  assert.deepEqual(assistantRoute(''), { kind: 'root' });
  assert.deepEqual(assistantRoute('new'), { kind: 'new' });
  assert.deepEqual(assistantRoute('thr_%77atch12/edit'), { kind: 'profile', id: 'thr_watch12', edit: true });
  assert.deepEqual(assistantRoute('asst_test'), { kind: 'profile', id: 'asst_test', edit: false });
  for (const path of ['thr_%E0/edit', 'thr_test/edit/extra', 'thr_test/other']) {
    assert.deepEqual(assistantRoute(path), { kind: 'missing' });
  }
});
