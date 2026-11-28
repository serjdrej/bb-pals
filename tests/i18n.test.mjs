import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { avatarPalette, lensName, lenses } from '../avatars.ts';
import { en, formatDay, localeStorageKey, modelRationaleText, modelReasonText, plural, resolveLocale, rpcFailureText, ru, t } from '../i18n.ts';
import { assistantsRpc } from '../rpc.ts';
import {
  attentionBadge, fullTime, localizedProfilePresets, profileGroupLabels, profileStatus,
  relativeTime, routineStatusLabel, routineTime, watchBadge, workOutcomeLabel,
} from '../ui-logic.ts';
import { profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

test('explicit locales override the browser and Auto only selects Russian for ru', () => {
  assert.equal(resolveLocale('en', 'ru-RU'), 'en');
  assert.equal(resolveLocale('ru', 'en-US'), 'ru');
  for (const language of ['ru-RU', 'ru', 'RU-ru']) assert.equal(resolveLocale('auto', language), 'ru');
  for (const language of ['en-US', 'de-DE', undefined, null, '']) assert.equal(resolveLocale('auto', language), 'en');
});

test('dictionaries share keys and placeholders, and English copy has no Cyrillic', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ru).sort());
  const placeholders = message => [...message.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const [key, message] of Object.entries(en)) {
    assert.doesNotMatch(message, /\p{Script=Cyrillic}/u, key);
    assert.deepEqual(placeholders(message), placeholders(ru[key]), key);
  }
  assert.equal(t('en', 'slots', { active: 0, max: 4 }), 'Slots 0 / 4');
  assert.equal(t('ru', 'palInbox', { name: 'Pal {count}' }), 'Входящие помощника «Pal {count}»');
});

test('UI source has no raw Cyrillic outside comments', () => {
  const root = new URL('../', import.meta.url);
  const files = ['app.tsx', 'ui-logic.ts', 'avatars.ts', ...readdirSync(new URL('components/', root))
    .filter(name => /\.tsx?$/.test(name) && !name.startsWith('i18n'))
    .map(name => 'components/' + name)];
  const violations = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
    function scan(node) {
      if (ts.isJSDoc(node)) return;
      const children = node.getChildren(source);
      if (children.length) {
        children.forEach(scan);
        return;
      }
      // Cooked text catches JavaScript escapes. JSX can also encode characters as numeric entities.
      const token = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text : node.getText(source);
      const isJsx = ts.isJsxText(node) || ts.isJsxAttribute(node.parent);
      const text = isJsx ? token.replace(/&#(x[\da-f]+|\d+);/gi, (_, digits) => {
        const code = Number(digits[0].toLowerCase() === 'x' ? '0' + digits : digits);
        return code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }) : token;
      if (/\p{Script=Cyrillic}/u.test(text)) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${file}:${line + 1}:${character + 1}: ${text.trim()}`);
      }
    }
    scan(source);
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('RPC failures and model advice use localized copy without replacing custom text', () => {
  const failure = { code: 'CONFLICT', message: 'Данные изменились.' };
  assert.equal(rpcFailureText('en', failure), en.rpcConflict);
  assert.equal(rpcFailureText('ru', failure), failure.message);
  assert.equal(rpcFailureText('en', { ...failure, message: 'The expected revision was 9.' }), 'The expected revision was 9.');

  const reason = { code: 'manual_unavailable', message: ru.modelReasonManualUnavailable };
  assert.equal(modelReasonText('en', reason), en.modelReasonManualUnavailable);
  assert.equal(modelReasonText('ru', reason), reason.message);
  assert.equal(modelRationaleText('en', reason.message), en.modelReasonManualUnavailable);
  assert.equal(modelRationaleText('en', 'A saved rationale'), 'A saved rationale');
});

test('plural categories follow English and Russian rules', () => {
  const forms = { one: 'one', few: 'few', many: 'many' };
  const counts = [0, 1, 2, 5, 11, 21, 22, 1.5];
  assert.deepEqual(counts.map(n => plural('en', n, forms)), ['many', 'one', 'many', 'many', 'many', 'many', 'many', 'many']);
  assert.deepEqual(counts.map(n => plural('ru', n, forms)), ['many', 'one', 'few', 'many', 'many', 'one', 'few', 'many']);
});

test('locale RPCs persist explicit and Auto selections across server reload', async t => {
  const h = harness(t);
  assert.deepEqual(await h.call('localeGet', {}), { preference: 'auto', resolved: 'en' });
  for (const [preference, resolved] of [['ru', 'ru'], ['en', 'en'], ['auto', 'ru'], ['auto', 'en']]) {
    const input = { preference, resolved };
    const output = await h.call('localeSet', input);
    assert.deepEqual(output, input);
    assert.deepEqual(output, JSON.parse(JSON.stringify(output)));
    assert.deepEqual(h.kv.get(localeStorageKey), input);
    h.reload();
    assert.deepEqual(await h.call('localeGet', {}), input);
  }
  h.kv.set(localeStorageKey, { preference: 'ru' });
  assert.deepEqual(await h.call('localeGet', {}), { preference: 'auto', resolved: 'en' });
});

test('locale RPC schemas reject unknown keys, undefined and inconsistent selections', () => {
  const { localeGet, localeSet } = assistantsRpc;
  assert.equal(localeGet.input.safeParse({ extra: undefined }).success, false);
  const malformed = [
    { preference: undefined, resolved: 'en' }, { preference: 'auto', resolved: undefined },
    { preference: 'en', resolved: 'ru' }, { preference: 'de', resolved: 'en' },
    { preference: 'en', resolved: 'en', extra: undefined }, { preference: 'auto' },
  ];
  for (const input of malformed) {
    assert.equal(localeSet.input.safeParse(input).success, false);
    assert.equal(localeSet.output.safeParse(input).success, false);
    assert.equal(localeGet.output.safeParse(input).success, false);
  }
});

test('Today and UI date utilities format both locales and preserve the Russian default', () => {
  const friday = new Date(2026, 10, 27, 13, 5).getTime();
  assert.equal(formatDay('en', friday), 'Friday, November 27, 2026');
  assert.equal(formatDay('ru', friday), 'Пятница, 27 ноября 2026 г.');
  assert.match(fullTime(friday, 'en'), /November 27, 2026.*1:05\sPM/);
  assert.match(fullTime(friday, 'ru'), /27 ноября 2026 г\..*13:05/);
  assert.equal(fullTime(friday), fullTime(friday, 'ru'));
  assert.equal(relativeTime(friday, friday + 120_000, 'en'), '2 min ago');
  assert.equal(relativeTime(friday, friday + 120_000, 'ru'), '2 мин');
  const row = { nextRunAt: friday, scheduleState: 'scheduled' };
  assert.match(routineTime(row, friday, 'en'), /01:05\sPM/);
  assert.equal(routineTime(row, friday, 'ru'), '13:05');
  assert.equal(routineTime({ nextRunAt: null, scheduleState: 'unscheduled' }, friday, 'en'), 'Unscheduled');
  assert.equal(routineTime({ nextRunAt: null, scheduleState: 'unknown' }, friday), 'Время уточняется');
});

test('profile, work and routine statuses and attention badges follow the selected locale', () => {
  const profile = { ...profileInput, threadId: 'thr_test', archived: false };
  const thread = makeThread('thr_test', { indicator: 'waiting-for-input', indicatorLabel: 'Ждёт ответа' });
  assert.equal(profileStatus(profile, thread, 'en').accessible, 'Waiting for a reply');
  assert.equal(profileStatus(profile, thread, 'ru').label, 'Ждёт ответа');
  assert.equal(profileStatus({ ...profile, archived: true }, undefined, 'en').label, 'Archived');
  assert.equal(workOutcomeLabel('needs_decision', 'en'), 'Decision needed');
  assert.equal(workOutcomeLabel('needs_decision'), 'Нужно решение');
  assert.equal(routineStatusLabel('waiting_root', 'en'), 'Waiting for first chat');
  assert.equal(routineStatusLabel('waiting_root'), 'Ожидает первый чат');
  assert.equal(watchBadge({ paused: true }, 'en').label, 'Watch paused');
  const attention = { total: 1, tone: 'warning', open: 0, pendingRoots: 0, unreadRoots: 0, pendingApprovals: 1, tripped: 0 };
  assert.match(attentionBadge(attention, true, 'en').label, /L3 approvals: 1 · Data out of date$/);
  assert.match(attentionBadge(attention, true, 'ru').label, /Одобрения L3: 1 · Данные устарели$/);
  assert.deepEqual(profileGroupLabels('en').map(([, label]) => label), ['Active', 'Drafts', 'Archive']);
  assert.deepEqual(profileGroupLabels('ru').map(([, label]) => label), ['Активные', 'Черновики', 'Архив']);
});

test('avatar and profile preset labels localize with stable IDs and colors', () => {
  assert.equal(lensName(lenses[0], 'en'), 'Watch');
  assert.equal(lensName(lenses[0], 'ru'), 'Дозор');
  assert.deepEqual(avatarPalette('en')[0], ['amber', 'Amber', '#E5A44F']);
  assert.deepEqual(avatarPalette('ru')[0], ['amber', 'Янтарь', '#E5A44F']);
  const [blank, watcher] = localizedProfilePresets('en');
  assert.equal(blank.name, '');
  assert.equal(watcher.name, 'Release and PR Watcher');
  assert.deepEqual(watcher.avatar, localizedProfilePresets('ru')[1].avatar);
});
