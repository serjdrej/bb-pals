import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mentionProfileMigration, mentionProvider } from '../mention-provider.ts';
import { storageMigrations } from '../storage-migrations.ts';
import { harness } from './server-fixture.mjs';

const query = (query = '', threadId = null) => ({ trigger: '@', query, projectId: null, threadId });

function addProfile(db, id, name, { summary = '', instructions = '', updated = 1, root = null, archived = null } = {}) {
  db.prepare(`INSERT INTO assistant_profiles
    (id, name, summary, instructions, preferences_json, created_at, updated_at, root_thread_id, archived_at)
    VALUES (?,?,?,?,'{}',1,?,?,?)`).run(id, name, summary, instructions, updated, root, archived);
}

test('mention search ranks Cyrillic matches by field, timestamp and name', t => {
  const { db, mention } = harness(t);
  addProfile(db, 'instructions', 'Архитектор', { instructions: 'Следи за РЕЛИЗАМИ', updated: 70 });
  addProfile(db, 'summary', 'Обзор', { summary: 'Знает о релизах', updated: 60 });
  addProfile(db, 'substring', 'Помощник по релизам', { updated: 50 });
  addProfile(db, 'prefix-b', 'Релизы Б', { updated: 20 });
  addProfile(db, 'prefix-a', 'Релизы А', { updated: 20 });
  addProfile(db, 'prefix-new', 'Релизы В', { updated: 30, root: 'thr_release' });
  addProfile(db, 'archive', 'Релизы в архиве', { updated: 99, archived: 1 });
  const ids = (threadId = null) => mention.search(query('рЕЛИЗ', threadId)).map(item => item.id);
  assert.deepEqual(ids('thr_ordinary'), ['prefix-new', 'prefix-a', 'prefix-b', 'substring', 'summary', 'instructions']);
  assert.deepEqual(ids('thr_release'), ['prefix-a', 'prefix-b', 'substring', 'summary', 'instructions']);
  assert.deepEqual(mention.search(query('без совпадений')), []);
});

test('empty mention search prioritizes roots, caps results, and has no undefined keys', t => {
  const { db, mention } = harness(t);
  addProfile(db, 'draft', 'Черновик', { updated: 99 });
  addProfile(db, 'older-root', 'Релизы', { root: 'thr_older', summary: 'а'.repeat(120) });
  addProfile(db, 'newer-root', 'Тесты', { root: 'thr_newer', updated: 2 });
  for (let i = 0; i < 12; i++) addProfile(db, 'draft-' + i, 'Черновик ' + i);
  const items = mention.search(query());
  assert.equal(items.length, 12);
  assert.deepEqual(items.slice(0, 3).map(({ id }) => id), ['newer-root', 'older-root', 'draft']);
  assert.deepEqual(items[0], { id: 'newer-root', title: 'Тесты', subtitle: 'L1 · Pal' });
  assert.equal(items[1].subtitle, 'L1 · ' + 'а'.repeat(74) + '…');
  for (const item of items) assert.deepEqual(Object.keys(item), ['id', 'title', 'subtitle']);
});

test('mention search isolates SQLite failures', () => {
  const db = new DatabaseSync(':memory:');
  for (const sql of [...storageMigrations, mentionProfileMigration]) db.exec(sql);
  const provider = mentionProvider(db, () => ({ instructions: '', omittedActiveCount: 0 }));
  db.close();
  assert.deepEqual(provider.search(query()), []);
});

test('mention context uses current SOP, bounded active memory, open titles and effective autonomy', t => {
  const { db, mention } = harness(t);
  addProfile(db, 'pal', 'Дозор', { summary: 'Проверяет релизы', instructions: 'Действующий регламент' });
  addProfile(db, 'archive', 'Архив', { archived: 1 });
  db.prepare(`UPDATE assistant_profiles SET autonomy_level='L3', autonomy_tripped_at=5,
    autonomy_tripped_reason='warning', root_start_nonce='private-root-nonce' WHERE id='pal'`).run();
  const notes = db.prepare(`INSERT INTO assistant_memory_blocks
    (id, assistant_id, key, title, body, source, active, pinned, created_at, updated_at, revision)
    VALUES (?, 'pal', ?, ?, ?, ?, ?, ?, 1, ?, 0)`);
  notes.run('pinned', 'pinned', 'Закреплено', 'Я'.repeat(1550), 'user', 1, 1, 1);
  notes.run('overflow', 'overflow', 'За пределами бюджета', 'Б'.repeat(1550), 'user', 1, 0, 3);
  notes.run('inactive', 'inactive', 'Отключённая заметка', 'Скрыто', 'user', 0, 1, 4);
  notes.run('suggested', 'suggested', 'Непринятая заметка', 'Скрыто', 'assistant', 0, 0, 5);
  const inbox = db.prepare(`INSERT INTO assistant_inbox_items
    (id, assistant_id, source, kind, dedupe_key, title, evidence, source_ref_json, importance, status, created_at, updated_at, last_seen_at, revision)
    VALUES (?, 'pal', 'assistant', 'event', ?, ?, 'private-claim-ticket', '{}', 'normal', ?, 1, ?, 1, 0)`);
  for (let i = 0; i < 6; i++) inbox.run('item-' + i, 'dedupe-' + i, 'Карточка ' + i, 'open', i);
  inbox.run('done', 'dedupe-done', 'Закрытая карточка', 'resolved', 999);

  assert.equal(mention.search(query('дозор'))[0].subtitle, 'L1 · Проверяет релизы');
  const resolved = mention.resolve('pal');
  assert.deepEqual(Object.keys(resolved), ['context']);
  assert.match(resolved.context, /^\[Pal «Дозор» \(bb-pals\)\]\nУровень автономности: L1\nОписание: Проверяет релизы\nИнструкции \(SOP\) и активная память:/);
  assert.match(resolved.context, /Действующий регламент[\s\S]*Закреплено/);
  assert.match(resolved.context, /Открытые карточки во «Входящих» \(6\):\n- Карточка 5\n- Карточка 4\n- Карточка 3\n- Карточка 2\n- Карточка 1$/);
  assert.doesNotMatch(resolved.context, /ticket|nonce|Отключённая|Непринятая|бюджета|Карточка 0|Закрытая/);
  assert.throws(() => mention.resolve('archive'), /Помощник не найден или находится в архиве/);
  assert.throws(() => mention.resolve('unknown'), /Помощник не найден или находится в архиве/);
});
