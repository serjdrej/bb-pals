import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantAvatar, assistantsRpc } from '../rpc.ts';
import { assistantId, avatar, composerRequest, profileInput } from './fixtures.mjs';

const save = assistantsRpc.save.input;
const list = assistantsRpc.list.output;
const start = assistantsRpc.start.input;

test('save accepts legacy profiles and trims name and instructions', () => {
  assert.deepEqual(save.parse({ ...profileInput, name: ' bb Watch ', instructions: '\nCheck releases and pull requests. ' }), profileInput);
  assert.equal(save.parse({ ...profileInput, id: 'thr_bb-watch', avatar: null }).avatar, null);
  assert.deepEqual(save.parse({ ...profileInput, avatar }).avatar, avatar);
});

test('save rejects invalid profile IDs, names, instructions and preferences', () => {
  const invalid = [
    { id: 'asst_not-a-uuid' }, { id: 'thr_' }, { id: 'thr_a/b' }, { id: 'profile_123' },
    { name: '  ' }, { name: 'x'.repeat(81) }, { instructions: 'x'.repeat(3501) },
    { preferences: { ...profileInput.preferences, projectId: '' } },
    { preferences: { ...profileInput.preferences, model: { providerId: '', model: 'model', reasoningLevel: 'high' } } },
  ];
  for (const patch of invalid) {
    assert.equal(save.safeParse({ ...profileInput, ...patch }).success, false, JSON.stringify(patch));
  }
});

test('avatar v1 accepts preset, icon, emoji sequences and initials', () => {
  const variants = [
    avatar,
    { v: 1, kind: 'icon', icon: 'BotMessageSquare', color: '#22Cc99' },
    { v: 1, kind: 'emoji', emoji: '👩🏽‍💻', color: 'violet_2' },
    { v: 1, kind: 'initials', color: 'slate' },
  ];
  for (const variant of variants) assert.deepEqual(assistantAvatar.parse(variant), variant);
});

test('avatar rejects unknown versions and kinds, invalid IDs, colors and lengths', () => {
  const invalid = [
    { ...avatar, v: 2 }, { ...avatar, kind: 'image' },
    { ...avatar, presetId: '' }, { ...avatar, presetId: '../bot' }, { ...avatar, presetId: 'x'.repeat(81) },
    { ...avatar, color: '' }, { ...avatar, color: '#ABC' }, { ...avatar, color: '#FFFFFF00' },
    { ...avatar, color: '#00FFFF\n' }, { ...avatar, color: '#00FFGG' },
    { ...avatar, color: 'rgb(0,0,0)' }, { ...avatar, color: 'sky blue' }, { ...avatar, color: 'x'.repeat(33) },
    { v: 1, kind: 'icon', icon: 'bot/chat', color: 'blue' },
    { v: 1, kind: 'emoji', emoji: ' ', color: 'blue' },
    { v: 1, kind: 'emoji', emoji: '🤖'.repeat(33), color: 'blue' },
  ];
  for (const value of invalid) assert.equal(assistantAvatar.safeParse(value).success, false, JSON.stringify(value));
  assert.equal(save.safeParse({ ...profileInput, avatar: invalid[0] }).success, false);
});

test('list requires the v0.4 fields and an integer nonnegative timestamp', () => {
  const { avatar, ...remaining } = { ...profileInput, threadId: null, avatar: null, archived: false, updatedAt: 0 };
  const profile = { ...remaining, avatar };
  assert.deepEqual(list.parse([profile]), [profile]);
  assert.equal(list.safeParse([remaining]).success, false);
  for (const patch of [{ archived: 'false' }, { updatedAt: -1 }, { updatedAt: 0.5 }]) {
    assert.equal(list.safeParse([{ ...profile, ...patch }]).success, false);
  }
});

test('start preserves session options, scheduling, custom reasoning and attachments', () => {
  const input = { id: assistantId, request: composerRequest };
  assert.deepEqual(start.parse(input), input);
  const { sendAt, sessionOptions, ...immediate } = composerRequest;
  assert.deepEqual(start.parse({ id: assistantId, request: immediate }).request, immediate);
});

test('start rejects invalid send times and missing or malformed composer input', () => {
  for (const patch of [{ sendAt: -1 }, { sendAt: 1.25 }, { sessionOptions: [] }, { input: [] }, { input: [{}] }]) {
    const input = { id: assistantId, request: { ...composerRequest, ...patch } };
    assert.equal(start.safeParse(input).success, false, JSON.stringify(patch));
  }
});
