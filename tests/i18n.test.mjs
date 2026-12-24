import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { avatarPalette, lensName, lenses } from '../avatars.ts';
import { en, formatDay, localeStorageKey, modelRationaleText, modelReasonText, plural, resolveLocale, rpcFailureText, ru, t } from '../i18n.ts';
import { assistantsRpc } from '../rpc.ts';
import { serverText } from '../server-i18n.ts';
import { architectProtocol } from '../architect-tools.ts';
import { approvalProtocol, diagnosticProtocol } from '../autonomy-tools.ts';
import { workProtocol } from '../work-report-tool.ts';
import {
  attentionBadge, fullTime, profileGroupLabels, profileStatus,
  relativeTime, routineStatusLabel, routineTime, watchBadge, workOutcomeLabel,
} from '../ui-logic.ts';
import { profileInput } from './fixtures.mjs';
import { harness, makeThread } from './server-fixture.mjs';

test('explicit locales override the browser and Auto only selects Russian for ru', () => {
  assert.equal(resolveLocale('en', 'ru-RU'), 'en');
  assert.equal(resolveLocale('ru', 'en-US'), 'ru');
  for (const language of ['ru-RU', 'ru', 'RU-ru']) assert.equal(resolveLocale('auto', language), 'ru');
  for (const language of ['en-US', 'de-DE', 'rup', undefined, null, '']) assert.equal(resolveLocale('auto', language), 'en');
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


test('allowed target thread copy is complete in both UI locales and server English', () => {
  for (const key of ['allowedTargetThreads', 'allowedTargetThreadsHint', 'allowedTargetThreadInput', 'allowedTargetThreadInvalid',
    'allowedTargetThreadDuplicate', 'allowedTargetThreadsLimit', 'addAllowedThread', 'removeAllowedThread']) {
    assert.ok(en[key], key);
    assert.ok(ru[key], key);
  }
  assert.equal(serverText('en', 'Разрешённые цели отправки должны быть идентификаторами тредов вида thr_.'),
    'Allowed target threads must be thread IDs starting with thr_.');
  assert.equal(serverText('en', 'Отправка в тред из списка разрешённых целей разрешена.'),
    'Sending to a thread from the allowed target list was allowed.');
});



test('UI source has no raw Cyrillic outside comments', () => {
  const root = new URL('../', import.meta.url);
  const componentFiles = [];
  function collect(directory) {
    for (const entry of readdirSync(new URL(directory, root), { withFileTypes: true })) {
      const path = directory + entry.name;
      if (entry.isDirectory()) collect(path + '/');
      else if (/\.tsx?$/.test(entry.name) && !entry.name.startsWith('i18n')) componentFiles.push(path);
    }
  }
  collect('components/');
  const files = ['app.tsx', 'ui-logic.ts', 'avatars.ts', 'shell-hooks.ts', 'today-view-store.ts', 'handoff-actions.ts', ...componentFiles];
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


test('English backend memory, work preparation, and agent protocols contain no Cyrillic', async t => {
  const thread = makeThread('thr_english_root');
  const h = harness(t, { rows: [thread], metadata: new Map([[thread.id, { assistantId: profileInput.id }]]), locale: 'en' });
  await h.call('save', { ...profileInput, name: 'Release Pal', instructions: 'Check releases and report blockers.' });
  await h.call('list');
  const configured = h.configure({ thread, pluginMetadata: { assistantId: profileInput.id } }).instructions;
  const prepared = await h.call('workPrepare', { assistantId: profileInput.id });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const texts = [configured, prepared.data.initialPrompt, workProtocol('Release Pal', 'en'),
    diagnosticProtocol('en'), approvalProtocol('en'), architectProtocol('en')];
  for (const text of texts) assert.doesNotMatch(text, /\p{Script=Cyrillic}/u, text.slice(0, 160));
  assert.match(prepared.data.initialPrompt, /Expected result:/);
});

test('RPC failures and model advice use localized copy without replacing custom text', () => {
  const failure = { code: 'CONFLICT', message: 'Данные изменились.' };
  assert.equal(rpcFailureText('en', failure), en.rpcConflict);
  assert.equal(rpcFailureText('ru', failure), failure.message);
  assert.equal(rpcFailureText('en', { ...failure, message: 'The expected revision was 9.' }), 'The expected revision was 9.');
  assert.equal(rpcFailureText('en', { code: 'SELECTION_MISMATCH', message: 'x', reason: 'selection_required' }), en.inboxSelectionRequired);
  assert.equal(rpcFailureText('ru', { code: 'SELECTION_MISMATCH', message: 'x', reason: 'selection_changed' }), ru.inboxSelectionChanged);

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

test('Today chat badges and status strip have explicit English and Russian labels', () => {
  for (const [key, english, russian] of [
    ['todayChatWaiting', 'Waiting for reply', 'Чат ждёт ответа'],
    ['todayUnreadReply', 'Unread reply', 'Есть непрочитанное'],
    ['todayWaitingForReply', 'Waiting for reply', 'Ждёт ответа в чате'],
    ['todayUnreadChats', 'Unread chat messages', 'Есть непрочитанные сообщения'],
  ]) {
    assert.equal(t('en', key), english);
    assert.equal(t('ru', key), russian);
  }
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

test('avatar labels localize with stable IDs and colors', () => {
  assert.equal(lensName(lenses[0], 'en'), 'Watch');
  assert.equal(lensName(lenses[0], 'ru'), 'Дозор');
  assert.deepEqual(avatarPalette('en')[0], ['amber', 'Amber', '#E5A44F']);
  assert.deepEqual(avatarPalette('ru')[0], ['amber', 'Янтарь', '#E5A44F']);

});

test('template list, details and seed copy follow the active locale for all six built-ins', async t => {
  const h = harness(t);
  const expected = [
    ['builtin:releases', 'Release & PR Watcher', 'Наблюдатель релизов и PR'],
    ['builtin:review', 'PR & Code Quality Reviewer', 'Ревьюер PR и качества кода'],
    ['builtin:docs', 'Documentation Maintainer', 'Хранитель документации'],
    ['builtin:digest', 'Morning Coordinator', 'Утренний координатор'],
    ['builtin:triage', 'Bug & Incident Triage', 'Триаж багов и инцидентов'],
    ['builtin:research', 'Researcher', 'Исследователь'],
  ];
  for (const preference of [null, 'ru', 'en']) {
    const locale = preference ?? 'en';
    const nameIndex = locale === 'en' ? 1 : 2;
    if (preference) {
      await h.call('localeSet', { preference: locale, resolved: locale });
      assert.deepEqual(h.invalidate.mock.calls.at(-1).arguments, [['templates', 'today', 'decisions', 'assistants', 'memory', 'session', 'blueprint']]);
    }
    const list = (await h.call('templateList', { source: 'builtin' })).data.items;
    assert.deepEqual(list.map(({ templateId, name }) => [templateId, name]), expected.map(row => [row[0], row[nameIndex]]));
    for (const row of list) {
      const { data: template } = await h.call('templateGet', { templateId: row.templateId });
      assert.equal(template.description, row.description);
      assert.equal(template.category, row.category);
      assert.equal(template.memory.length, 2);
      assert.equal(template.routines.length, 1);
      if (locale === 'en') assert.doesNotMatch(JSON.stringify(template), /\p{Script=Cyrillic}/u);
      else {
        const [routine] = template.routines;
        for (const text of [template.category, template.description, template.instructions, routine.name,
          ...template.memory.flatMap(block => [block.title, block.body]), ...(routine.kind === 'ritual' ? [routine.prompt] : [])]) {
          assert.match(text, /\p{Script=Cyrillic}/u);
        }
      }
    }
  }
});

test('locale switches update server faults, existing decision reasons, @Pals context, and Push', async t => {
  const h = harness(t);
  const profile = { ...profileInput, name: 'Personal Assistant', instructions: 'Prepare a daily brief.' };
  await h.call('save', profile);
  const { id: assistantId } = profile;
  const memory = await h.call('memoryPut', {
    assistantId, key: 'digest', title: 'Evening Brief', body: 'Summarize open work.', active: true, pinned: true,
  });
  assert.equal(memory.ok, true);
  h.db.prepare(`INSERT INTO assistant_decisions(id,epoch,action,policy,outcome,reason,metadata_json,created_at,updated_at)
    VALUES ('example',0,'launch','level','rejected','Для запуска нужен уровень L2 или L3.','{}',1,1)`).run();

  for (const preference of [null, 'ru', 'en']) {
    const locale = preference ?? 'en';
    if (preference) await h.call('localeSet', { preference, resolved: locale });
    const english = locale === 'en';
    const failure = await h.call('templateGet', { templateId: 'builtin:missing' });
    assert.equal(failure.code, 'NOT_FOUND');
    assert.equal(failure.message, english ? 'Template not found.' : 'Шаблон не найден.');
    await assert.rejects(h.call('save', { ...profile, expectedProfileRevision: 99 }), {
      code: 'CONFLICT', message: english ? 'The data changed. Refresh the panel.' : 'Данные изменились. Обновите панель.',
    });
    const { data: decision } = await h.call('decisionGet', { decisionId: 'example' });
    assert.equal(decision.reason, english ? 'This launch requires L2 or L3 autonomy.' : 'Для запуска нужен уровень L2 или L3.');
    const { context } = h.mention.resolve(assistantId);
    assert.match(context, english ? /Autonomy level: L1\nInstructions \(SOP\) and active memory:/ :
      /Уровень автономности: L1\nИнструкции \(SOP\) и активная память:/);
    assert.match(context, /Prepare a daily brief\.[\s\S]*Evening Brief/);
    if (english) assert.doesNotMatch(context, /\p{Script=Cyrillic}/u);
    h.kv.delete('push-test:' + assistantId);
    assert.equal((await h.call('pushTest', { assistantId })).ok, true);
    const { input } = h.plugins.callRpc.mock.calls.at(-1).arguments[0];
    assert.equal(input.title, english ? 'Test notification: Personal Assistant' : 'Проверка уведомлений: Personal Assistant');
  }
});

test('settings descriptor and CLI help use the locale loaded at registration', async t => {
  const h = harness(t);
  assert.equal(h.settingsDescriptors.threadId.description, 'Import an existing thread into Pals.');
  assert.match((await h.runCli(['--help'])).stdout, /Pals — AI assistants for BB/);
  await h.call('localeSet', { preference: 'ru', resolved: 'ru' });
  await h.reload({ factory: true });
  assert.equal(h.settingsDescriptors.threadId.description, 'Импортирует существующий тред в раздел «Pals».');
  assert.match((await h.runCli(['--help'])).stdout, /Pals — помощники BB/);
  assert.equal((await h.call('templateList', { source: 'builtin' })).data.items[0].name, 'Наблюдатель релизов и PR');
});

test('server English translates bb pals delete CLI copy', () => {
  assert.equal(serverText('en', 'Удалить помощника безвозвратно.'), 'Delete the Pal permanently.');
  assert.equal(serverText('en', 'Подтвердить удаление без интерактивного запроса.'), 'Confirm deletion without an interactive prompt.');
  assert.equal(serverText('en', 'Удаление необратимо. Повторите с флагом --yes.'), 'Deletion is irreversible. Repeat with the --yes flag.');
});

test('server English translates the root-conflict and routine-busy faults', () => {
  for (const source of ['Корневой чат помощника изменился.', 'Подождите, пока завершится операция рутины.']) {
    const translated = serverText('en', source);
    assert.ok(translated.length > 0);
    assert.notEqual(translated, source);
    assert.doesNotMatch(translated, /\p{Script=Cyrillic}/u);
  }
  assert.equal(serverText('en', 'Корневой чат помощника изменился.'), 'The Pal’s root chat changed.');
  assert.equal(serverText('en', 'Подождите, пока завершится операция рутины.'), 'Wait for the routine operation to finish.');
});

test('every Cyrillic server string passed to translators or used in the CLI has an English translation', () => {
  const root = new URL('../', import.meta.url);
  const serverFiles = ['server.ts', 'work-launch-service.ts', 'dispatch-hook.ts', 'routine-service.ts',
    'pals-cli.ts', 'work-results.ts', 'pr-enrichment.ts', 'inbox-service.ts', 'memory-service.ts',
    'autonomy-gate.ts', 'autonomy-tools.ts', 'architect-tools.ts', 'work-report-tool.ts', 'approval-service.ts',
    'architect-service.ts', 'model-advisor.ts', 'session-freshness.ts', 'template-service.ts', 'efficiency-service.ts'];
  const translators = new Set(['text', 'serverText', 'guardText']);
  const violations = [];
  const untranslated = (literal, file, position) => {
    if (/\p{Script=Cyrillic}/u.test(serverText('en', literal))) violations.push(`${file}:${position}: ${literal.slice(0, 90)}`);
  };
  for (const file of serverFiles) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
    function scan(node) {
      if (ts.isStringLiteralLike(node) && /\p{Script=Cyrillic}/u.test(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        // pals-cli descriptions and messages are user-facing CLI copy localized dynamically, so every literal is a key.
        if (file === 'pals-cli.ts') untranslated(node.text, file, line + 1);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && translators.has(node.expression.text)) {
        for (const arg of node.arguments) {
          if (ts.isStringLiteralLike(arg) && /\p{Script=Cyrillic}/u.test(arg.text)) {
            const { line } = source.getLineAndCharacterOfPosition(arg.getStart(source));
            untranslated(arg.text, file, line + 1);
          }
        }
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'WatchFault') {
        for (const arg of node.arguments ?? []) {
          if (ts.isStringLiteralLike(arg) && /\p{Script=Cyrillic}/u.test(arg.text)) {
            const { line } = source.getLineAndCharacterOfPosition(arg.getStart(source));
            untranslated(arg.text, file, line + 1);
          }
        }
      }
      node.forEachChild(scan);
    }
    scan(source);
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('Wave 5A CLI copy matches the English translations exactly', () => {
  assert.equal(serverText('en', 'Репозитории owner/repo для 15 последних обновлённых PR через запятую.'),
    'Comma-separated owner/repo repositories for the 15 most recently updated PRs.');
  assert.equal(serverText('en', 'Рабочая папка вызова недоступна на хосте плагина. Передайте текст через stdin или используйте локальный абсолютный путь к файлу.'),
    'The caller working directory is unavailable on the plugin host. Pass the text through stdin or use a local absolute file path.');
});
