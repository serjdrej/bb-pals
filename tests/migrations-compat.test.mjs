import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { storageMigrations } from '../storage-migrations.ts';
import { migrate } from './server-fixture.mjs';

const pinnedHashes = [
  '532bcc7f9b0a3bccb9e6c5cdd18db24e31041ceb1edfc3e925a3b0b93a656de6',
  '1ea8019e701716bca4907a3cc5ce4a30357fa1bb2e818d876771e9e00c54e968',
  '2c38e821433f0c3d7c36d66a3bd5db66d223a7a2f7c6907035fd3c5a182dc356',
  '7e27a0d9cedaa9fccae2b9e2e74f0dc020a4dcfd94126a39e1ff3ffd14632b48',
  'bf37f803715004fd4e909696e9fa9d2844831d5f109a1e19b819bf83ab2f029f',
  '988ab3088cc3c26d95625f7e872021d993eb6047b2b2190e5c592305e45d43a6',
  '0d37b7e32556c07eddd8390b6160b90115ce8c8d88daca6fbf5ba70f2f13ac67',
  'cc65e40ac57aba589a002a470bbd73905829ccfee0d70a9555c1ce1407f814f4',
  'ce54a38d86dd9a768d10b44435568896196e1fdad6c2879506e2163f8168874c',
  '48dffd4c088a99c9c5795e6d565fc8096eee4ba6c92a816f431a01c1871636e2',
  '7ddfd905994542008f555cb97dc73ba3ad395cccdec9470af267db66c1ef7796',
  '5e4ceafd8067d60625ea70effd1de42e6e83ea4fccac653b298642a5eac195e0',
  '99fa95e37c2bd962ed5fdbb86d77e53ca64244ea5c43250378c9f0781c4d83b1',
  '80f082f3b3234d38d0d6632936e361601313f55d6340d582e543f5f408a5c6a9',
  '10b74cb41f4a2523363c5347ad28dcbcd61d316d7706d78fcba6d7a5080f7d14',
];

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
}

function insertExisting(db, table, row) {
  const columns = tableColumns(db, table);
  const entries = Object.entries(row).filter(([key]) => columns.has(key));
  assert.ok(entries.length > 0, `${table} must exist at this checkpoint`);
  const names = entries.map(([key]) => key);
  db.prepare(`INSERT INTO ${table}(${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
    .run(...entries.map(([, value]) => value));
}

function open(path) {
  return new DatabaseSync(path, { enableForeignKeyConstraints: true });
}

function seedCheckpoint(db, tag) {
  const profileId = `${tag}_pal`;
  insertExisting(db, 'assistant_profiles', {
    id: profileId,
    name: 'Release Pal',
    instructions: 'Standard operating procedure',
    preferences_json: '{"model":{"model":"test-model"}}',
    created_at: 10,
    updated_at: 20,
    watch_project_id: 'proj_legacy',
    watch_automation_id: 'auto_legacy',
    watch_revision: 3,
    instructions_revision: 1,
    instructions_updated_at: 15,
    root_thread_id: `${tag}_root`,
    push_mode: 'off',
    push_daily_limit: 10,
    push_revision: 0,
    onboarding_state: 'none',
    profile_revision: 0,
    autonomy_level: 'L2',
    autonomy_daily_budget: 3,
    autonomy_loop_window_hours: 6,
    autonomy_quota_floor_pct: 15,
    autonomy_quota_action: 'wait',
    autonomy_respect_quiet: 1,
    autonomy_revision: 0,
    summary: '',
    allowed_tell_threads_json: '["thr_ops"]',
    autonomy_egress_scope: 'allowlist_and_children',
    autonomy_daily_egress_limit: 20,
  });

  if (tableColumns(db, 'assistant_memory_blocks').size) {
    insertExisting(db, 'assistant_memory_blocks', {
      id: `${tag}_memory`, assistant_id: profileId, key: 'note/user', title: 'User note', body: 'remember this',
      source: 'user', pinned: 1, active: 1, created_at: 11, updated_at: 21, revision: 2,
    });
  }
  if (tableColumns(db, 'assistant_inbox_items').size) {
    insertExisting(db, 'assistant_inbox_items', {
      id: `${tag}_inbox`, assistant_id: profileId, source: 'watch', kind: 'event', dedupe_key: `${tag}_event`,
      title: 'Legacy event', evidence: 'evidence', source_ref_json: '{"kind":"test"}', recommendation: null,
      importance: 'normal', status: 'open', snoozed_until: null, work_thread_id: null,
      created_at: 12, updated_at: 22, last_seen_at: 22, revision: 1, work_outcome: null,
    });
  }
  if (tableColumns(db, 'assistant_work_launches').size) {
    insertExisting(db, 'assistant_work_launches', {
      request_id: `${tag}_launch`, assistant_id: profileId, inbox_item_id: `${tag}_inbox`, kind: 'work-thread',
      project_id: 'proj_legacy', request_hash: `${tag}_hash`, state: 'linked', thread_id: `${tag}_work`,
      created_at: 13, updated_at: 23, observe_state: 'linked', observe_revision: 0, report_count: 0,
      autonomy_level: 'L2', decision_id: `${tag}_decision`, claim_ticket: `${tag}_claim`,
    });
  }
  if (tableColumns(db, 'assistant_routines').size) {
    insertExisting(db, 'assistant_routines', {
      id: `${tag}_routine`, assistant_id: profileId, kind: 'watcher', project_id: 'proj_existing', automation_id: 'auto_existing',
      state: 'ready', revision: 2, desired_config_json: '{"schedule":{"kind":"cron","cron":"0 * * * *"}}',
      external_fingerprint: 'fingerprint', created_at: 14, updated_at: 24,
    });
  }
  if (tableColumns(db, 'assistant_decisions').size) {
    insertExisting(db, 'assistant_decisions', {
      id: `${tag}_decision`, epoch: 0, assistant_id: profileId, level: 'L2', action: 'launch', policy: 'manual',
      outcome: 'pending', reason: 'checkpoint decision', source_item_id: `${tag}_inbox`, thread_id: `${tag}_work`,
      dedupe_key: `${tag}_dedupe`, ticket: `${tag}_ticket`, claim_ticket: `${tag}_claim`, metadata_json: '{}',
      created_at: 15, updated_at: 25,
    });
  }
  if (tableColumns(db, 'assistant_approvals').size) {
    insertExisting(db, 'assistant_approvals', {
      id: `${tag}_approval`, decision_id: `${tag}_decision`, assistant_id: profileId, thread_id: `${tag}_work`,
      kind: 'launch', title: 'Launch approval', payload_json: '{"launch":true}', payload_hash: `${tag}_payload`,
      nonce: `${tag}_nonce`, status: 'pending', revision: 0, expires_at: 999, created_at: 16,
    });
  }
  return profileId;
}

function scalar(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

function assertHealthy(db, profileId, expectedBaseRoutines, version) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_profiles WHERE id=?', profileId).n, 1);
  const expectedRows = version !== 'v1' ? 1 : 0;
  const expectedAutonomyRows = version === 'v10' || version === 'v12' || version === 'v13' ? 1 : 0;
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_memory_blocks WHERE assistant_id=?', profileId).n, expectedRows);
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_inbox_items WHERE assistant_id=?', profileId).n, expectedRows);
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_work_launches WHERE assistant_id=?', profileId).n, expectedRows);
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_decisions WHERE assistant_id=?', profileId).n, expectedAutonomyRows);
  assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_approvals WHERE assistant_id=?', profileId).n, expectedAutonomyRows);
  if (version === 'v13') {
    assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_routines WHERE assistant_id=?', profileId).n, 1);
  } else {
    assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM assistant_routines WHERE assistant_id=?', profileId).n, expectedBaseRoutines + 1);
    const legacy = scalar(db,
      "SELECT project_id,automation_id,state,kind FROM assistant_routines WHERE assistant_id=? AND automation_id='auto_legacy'", profileId);
    assert.deepEqual({ ...legacy }, { project_id: 'proj_legacy', automation_id: 'auto_legacy', state: 'ready', kind: 'legacy' });
    const profile = scalar(db, 'SELECT watch_project_id,watch_automation_id,watch_revision FROM assistant_profiles WHERE id=?', profileId);
    assert.deepEqual({ ...profile }, { watch_project_id: null, watch_automation_id: null, watch_revision: 3 });
  }
  assert.equal(scalar(db, 'SELECT pending_stop_failures_json AS value FROM assistant_global_state WHERE id=1').value, '[]');
  assert.ok(tableColumns(db, 'assistant_pause_routines').has('resume_intent_json'));
  assert.ok(tableColumns(db, 'assistant_routine_seed_reservations').has('request_id'));
  assert.ok(tableColumns(db, 'assistant_routines').has('last_tick_kind'));
  assert.ok(tableColumns(db, 'assistant_global_state').has('pending_stop_failures_revision'));
  if (expectedAutonomyRows) {
    assert.equal(scalar(db, 'SELECT allowed_tell_threads_json AS value FROM assistant_profiles WHERE id=?', profileId).value, '["thr_ops"]');
  }
  if (expectedRows) {
    assert.equal(scalar(db, 'SELECT body AS value FROM assistant_memory_blocks WHERE id=?', `${version}_memory`).value, 'remember this');
    assert.equal(scalar(db, 'SELECT title AS value FROM assistant_inbox_items WHERE id=?', `${version}_inbox`).value, 'Legacy event');
    assert.equal(scalar(db, 'SELECT thread_id AS value FROM assistant_work_launches WHERE request_id=?', `${version}_launch`).value, `${version}_work`);
  }
  if (expectedAutonomyRows) {
    assert.equal(scalar(db, 'SELECT reason AS value FROM assistant_decisions WHERE id=?', `${version}_decision`).value, 'checkpoint decision');
    assert.equal(scalar(db, 'SELECT payload_json AS value FROM assistant_approvals WHERE id=?', `${version}_approval`).value, '{"launch":true}');
  }
}

test('all fifteen storage migration statements keep their pinned SHA-256 hashes', () => {
  assert.equal(storageMigrations.length, 15);
  assert.deepEqual(storageMigrations.map(sql => createHash('sha256').update(sql).digest('hex')), pinnedHashes);
});

for (const [version, appliedBeforeUpgrade, baseRoutines] of [
  ['v1', 3, 0],
  ['v5', 7, 1],
  ['v10', 11, 1],
  ['v12', 13, 1],
  ['v13', 14, 0],
]) {
  test(`${version} checkpoint migrates to v14 schema with integrity and representative data preserved`, t => {
    const directory = mkdtempDisposableSync(join(tmpdir(), `pals-${version}-`));
    t.after(() => directory.remove());
    const path = join(directory.path, 'checkpoint.db');
    let db = open(path);
    let profileId;
    try {
      migrate(db, storageMigrations.slice(0, appliedBeforeUpgrade));
      profileId = seedCheckpoint(db, version);
    } finally {
      db.close();
    }

    db = open(path);
    try {
      migrate(db, storageMigrations);
      migrate(db, storageMigrations);
      assertHealthy(db, profileId, baseRoutines, version);
      assert.equal(scalar(db, 'SELECT COUNT(*) AS n FROM _bb_migrations').n, storageMigrations.length);
    } finally {
      db.close();
    }
  });
}
