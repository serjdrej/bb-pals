export const storageMigrations = [
    `CREATE TABLE assistant_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      instructions TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `ALTER TABLE assistant_profiles ADD COLUMN avatar_json TEXT;
     ALTER TABLE assistant_profiles ADD COLUMN updated_at INTEGER;`,
    `ALTER TABLE assistant_profiles ADD COLUMN watch_project_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_automation_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN watch_revision INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX assistant_profiles_watch_target
  ON assistant_profiles(watch_project_id, watch_automation_id)
  WHERE watch_project_id IS NOT NULL AND watch_automation_id IS NOT NULL;`,
    `ALTER TABLE assistant_profiles ADD COLUMN instructions_revision INTEGER NOT NULL DEFAULT 0;
     ALTER TABLE assistant_profiles ADD COLUMN instructions_updated_at INTEGER;
     ALTER TABLE assistant_profiles ADD COLUMN root_thread_id TEXT;
     ALTER TABLE assistant_profiles ADD COLUMN root_start_nonce TEXT;
     CREATE UNIQUE INDEX assistant_profiles_root ON assistant_profiles(root_thread_id) WHERE root_thread_id IS NOT NULL;

     CREATE TABLE assistant_inbox_items (
       id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
       source TEXT NOT NULL CHECK(source IN ('watch','assistant')),
       kind TEXT NOT NULL CHECK(kind IN ('event','launch_proposal')),
       dedupe_key TEXT NOT NULL, title TEXT NOT NULL, evidence TEXT NOT NULL, source_ref_json TEXT NOT NULL,
       recommendation TEXT, importance TEXT NOT NULL CHECK(importance IN ('normal','urgent')),
       status TEXT NOT NULL CHECK(status IN ('open','snoozed','resolved')), snoozed_until INTEGER, work_thread_id TEXT,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
       revision INTEGER NOT NULL CHECK(revision >= 0),
       UNIQUE(assistant_id,source,dedupe_key), CHECK((status='snoozed')=(snoozed_until IS NOT NULL))
     );
     CREATE INDEX inbox_global ON assistant_inbox_items(status,importance,updated_at,id);
     CREATE INDEX inbox_profile ON assistant_inbox_items(assistant_id,status,importance,updated_at,id);
     CREATE INDEX inbox_wake ON assistant_inbox_items(snoozed_until) WHERE status='snoozed';
     CREATE UNIQUE INDEX inbox_thread ON assistant_inbox_items(work_thread_id) WHERE work_thread_id IS NOT NULL;

     CREATE TABLE assistant_memory_blocks (
       id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
       key TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('user','assistant')),
       pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), active INTEGER NOT NULL CHECK(active IN (0,1)),
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
       UNIQUE(assistant_id,key)
     );
     CREATE INDEX memory_profile ON assistant_memory_blocks(assistant_id,active,pinned,updated_at,id);

     CREATE TABLE assistant_work_launches (
       request_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
       inbox_item_id TEXT REFERENCES assistant_inbox_items(id) ON DELETE CASCADE,
       kind TEXT NOT NULL CHECK(kind IN ('work-thread','launched-thread')), project_id TEXT NOT NULL,
       request_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','submitting','linked','failed')),
       thread_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
     );
     CREATE UNIQUE INDEX launch_item ON assistant_work_launches(inbox_item_id)
       WHERE inbox_item_id IS NOT NULL AND state IN ('reserved','submitting','linked');
     CREATE UNIQUE INDEX launch_thread ON assistant_work_launches(thread_id) WHERE thread_id IS NOT NULL;

     CREATE TABLE assistant_watch_receipts (
       batch_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL,
       assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE, created_at INTEGER NOT NULL
     );`,
    `CREATE TABLE _m5_launches AS SELECT * FROM assistant_work_launches;
CREATE TABLE _m5_inbox AS SELECT * FROM assistant_inbox_items;
DROP TABLE assistant_work_launches;
DROP TABLE assistant_inbox_items;

CREATE TABLE assistant_inbox_items (
  id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('watch','assistant','work')),
  kind TEXT NOT NULL CHECK(kind IN ('event','launch_proposal','work_result')),
  dedupe_key TEXT NOT NULL, title TEXT NOT NULL, evidence TEXT NOT NULL, source_ref_json TEXT NOT NULL,
  recommendation TEXT, importance TEXT NOT NULL CHECK(importance IN ('normal','urgent')),
  status TEXT NOT NULL CHECK(status IN ('open','snoozed','resolved')), snoozed_until INTEGER, work_thread_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 0),
  work_outcome TEXT CHECK(work_outcome IN ('done','blocked','needs_decision','needs_input','failed','settled')),
  UNIQUE(assistant_id,source,dedupe_key), CHECK((status='snoozed')=(snoozed_until IS NOT NULL)),
  CHECK((kind='work_result')=(source='work')), CHECK((kind='work_result')=(work_outcome IS NOT NULL)),
  CHECK(kind<>'work_result' OR work_thread_id IS NOT NULL)
);
INSERT INTO assistant_inbox_items (id,assistant_id,source,kind,dedupe_key,title,evidence,source_ref_json,recommendation,
  importance,status,snoozed_until,work_thread_id,created_at,updated_at,last_seen_at,revision)
  SELECT id,assistant_id,source,kind,dedupe_key,title,evidence,source_ref_json,recommendation,
  importance,status,snoozed_until,work_thread_id,created_at,updated_at,last_seen_at,revision FROM _m5_inbox;
CREATE INDEX inbox_global ON assistant_inbox_items(status,importance,updated_at,id);
CREATE INDEX inbox_profile ON assistant_inbox_items(assistant_id,status,importance,updated_at,id);
CREATE INDEX inbox_wake ON assistant_inbox_items(snoozed_until) WHERE status='snoozed';
CREATE UNIQUE INDEX inbox_thread ON assistant_inbox_items(work_thread_id) WHERE work_thread_id IS NOT NULL AND kind<>'work_result';
CREATE UNIQUE INDEX inbox_work_result ON assistant_inbox_items(work_thread_id) WHERE kind='work_result';

CREATE TABLE assistant_work_launches (
  request_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  inbox_item_id TEXT REFERENCES assistant_inbox_items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('work-thread','launched-thread')), project_id TEXT NOT NULL,
  request_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','submitting','linked','failed')),
  thread_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  observe_state TEXT CHECK(observe_state IN ('linked','working','waiting','reported','settled_idle','failed','gone')),
  observe_revision INTEGER NOT NULL DEFAULT 0 CHECK(observe_revision >= 0),
  last_signal TEXT CHECK(last_signal IN ('thread.active','thread.idle','thread.failed','interaction.pending','turn.failed','reconcile','report')),
  signal_at INTEGER, idle_due_at INTEGER, settled_at INTEGER,
  report_count INTEGER NOT NULL DEFAULT 0 CHECK(report_count >= 0),
  result_item_id TEXT REFERENCES assistant_inbox_items(id) ON DELETE SET NULL,
  environment_id TEXT, failure_text TEXT, pr_json TEXT, pr_checked_at INTEGER,
  CHECK((state='linked')=(observe_state IS NOT NULL)),
  CHECK(idle_due_at IS NULL OR observe_state IN ('linked','working','waiting'))
);
INSERT INTO assistant_work_launches (request_id,assistant_id,inbox_item_id,kind,project_id,request_hash,state,thread_id,
  created_at,updated_at,observe_state)
  SELECT request_id,assistant_id,inbox_item_id,kind,project_id,request_hash,state,thread_id,created_at,updated_at,
  CASE WHEN state='linked' THEN 'linked' END FROM _m5_launches;
CREATE UNIQUE INDEX launch_item ON assistant_work_launches(inbox_item_id)
  WHERE inbox_item_id IS NOT NULL AND state IN ('reserved','submitting','linked');
CREATE UNIQUE INDEX launch_thread ON assistant_work_launches(thread_id) WHERE thread_id IS NOT NULL;
CREATE UNIQUE INDEX launch_result ON assistant_work_launches(result_item_id) WHERE result_item_id IS NOT NULL;
CREATE INDEX launch_observe ON assistant_work_launches(observe_state, idle_due_at) WHERE observe_state IS NOT NULL;
DROP TABLE _m5_inbox;
DROP TABLE _m5_launches;

CREATE TABLE assistant_work_reports (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES assistant_work_launches(request_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK(seq >= 1),
  status TEXT NOT NULL CHECK(status IN ('done','blocked','needs_decision')),
  summary TEXT NOT NULL, artifacts_json TEXT NOT NULL, followups_json TEXT NOT NULL, memory_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(request_id,seq)
);
CREATE TABLE assistant_memory_accepts (
  report_id TEXT NOT NULL REFERENCES assistant_work_reports(id) ON DELETE CASCADE,
  candidate_index INTEGER NOT NULL CHECK(candidate_index BETWEEN 0 AND 4),
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  block_id TEXT NOT NULL, accepted_at INTEGER NOT NULL,
  PRIMARY KEY(report_id,candidate_index)
);
CREATE TABLE assistant_push_deliveries (
  item_id TEXT NOT NULL REFERENCES assistant_inbox_items(id) ON DELETE CASCADE,
  item_revision INTEGER NOT NULL CHECK(item_revision >= 0),
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK(reason IN ('urgent','blocked','needs_decision','failed')),
  state TEXT NOT NULL CHECK(state IN ('sending','sent','not_delivered','suppressed','failed')),
  detail TEXT, channels_json TEXT NOT NULL DEFAULT '[]', local_day TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(item_id,item_revision)
);
CREATE INDEX push_daily ON assistant_push_deliveries(assistant_id,local_day,state);

ALTER TABLE assistant_profiles ADD COLUMN push_mode TEXT NOT NULL DEFAULT 'off' CHECK(push_mode IN ('off','urgent_only','blocked_and_urgent'));
ALTER TABLE assistant_profiles ADD COLUMN push_quiet_start INTEGER CHECK(push_quiet_start BETWEEN 0 AND 1439);
ALTER TABLE assistant_profiles ADD COLUMN push_quiet_end INTEGER CHECK(push_quiet_end BETWEEN 0 AND 1439);
ALTER TABLE assistant_profiles ADD COLUMN push_timezone TEXT;
ALTER TABLE assistant_profiles ADD COLUMN push_daily_limit INTEGER NOT NULL DEFAULT 10 CHECK(push_daily_limit BETWEEN 1 AND 50);
ALTER TABLE assistant_profiles ADD COLUMN push_revision INTEGER NOT NULL DEFAULT 0 CHECK(push_revision >= 0);
`,
    `CREATE TABLE assistant_routines (
  id TEXT PRIMARY KEY NOT NULL,
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('watcher','ritual','legacy')),
  project_id TEXT NOT NULL, automation_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('draft','pending','waiting_root','ready','uncertain','failed','detached','deleted')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  desired_config_json TEXT, external_fingerprint TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK(state NOT IN ('detached','deleted') OR automation_id IS NULL)
);
CREATE UNIQUE INDEX routine_automation ON assistant_routines(project_id,automation_id) WHERE automation_id IS NOT NULL;
CREATE INDEX routine_owner ON assistant_routines(assistant_id,state,id);

CREATE TABLE assistant_watcher_state (
  routine_id TEXT PRIMARY KEY NOT NULL REFERENCES assistant_routines(id) ON DELETE CASCADE,
  snapshot_json TEXT, snapshot_revision INTEGER NOT NULL DEFAULT 0 CHECK(snapshot_revision >= 0),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE assistant_routine_ops (
  request_id TEXT PRIMARY KEY NOT NULL,
  routine_id TEXT NOT NULL REFERENCES assistant_routines(id) ON DELETE CASCADE,
  action TEXT NOT NULL, input_hash TEXT NOT NULL, intent_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','uncertain','done')),
  result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK((state='done')=(result_json IS NOT NULL))
);
CREATE UNIQUE INDEX routine_pending_op ON assistant_routine_ops(routine_id) WHERE state IN ('pending','uncertain');

CREATE TABLE assistant_watch_push_queue (
  item_id TEXT NOT NULL REFERENCES assistant_inbox_items(id) ON DELETE CASCADE,
  item_revision INTEGER NOT NULL CHECK(item_revision >= 0),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(item_id,item_revision)
);
CREATE TABLE assistant_interviews (
  interview_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
  project_id TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, thread_id TEXT UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('starting','open','archived','uncertain','failed')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK(state <> 'open' OR thread_id IS NOT NULL)
);
CREATE TABLE assistant_blueprints (
  interview_id TEXT PRIMARY KEY NOT NULL REFERENCES assistant_interviews(interview_id) ON DELETE CASCADE,
  blueprint_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  apply_request_id TEXT UNIQUE, apply_hash TEXT, apply_result_json TEXT, applied_at INTEGER,
  CHECK((apply_request_id IS NULL)=(apply_hash IS NULL) AND
        (apply_request_id IS NULL)=(apply_result_json IS NULL) AND
        (apply_request_id IS NULL)=(applied_at IS NULL))
);

INSERT INTO assistant_routines (id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
SELECT 'routine_' || lower(hex(randomblob(16))), id, 'legacy',
       coalesce(watch_project_id,''), CASE WHEN watch_project_id IS NOT NULL THEN watch_automation_id END,
       CASE WHEN watch_project_id IS NOT NULL AND watch_automation_id IS NOT NULL THEN 'ready' ELSE 'failed' END,
       watch_revision, created_at, coalesce(updated_at,created_at)
FROM assistant_profiles WHERE watch_project_id IS NOT NULL OR watch_automation_id IS NOT NULL;
`,
    `CREATE TABLE assistant_templates (
  id TEXT PRIMARY KEY NOT NULL CHECK(substr(id,1,5)='user:' AND length(id)>5),
  definition_json TEXT NOT NULL CHECK(length(CAST(definition_json AS BLOB))<=262144 AND
    CASE WHEN json_valid(definition_json) THEN json_type(definition_json)='object' ELSE 0 END),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX assistant_templates_updated ON assistant_templates(updated_at DESC,id);

ALTER TABLE assistant_profiles ADD COLUMN template_id TEXT;
ALTER TABLE assistant_profiles ADD COLUMN onboarding_state TEXT NOT NULL DEFAULT 'none'
  CHECK(onboarding_state IN ('none','offered','closed') AND (onboarding_state='none' OR template_id IS NOT NULL));
ALTER TABLE assistant_profiles ADD COLUMN profile_revision INTEGER NOT NULL DEFAULT 0
  CHECK(typeof(profile_revision)='integer' AND profile_revision>=0);
CREATE TRIGGER profile_edit_revision AFTER UPDATE OF name,instructions,avatar_json,preferences_json ON assistant_profiles
WHEN OLD.name IS NOT NEW.name OR OLD.instructions IS NOT NEW.instructions OR
  OLD.avatar_json IS NOT NEW.avatar_json OR OLD.preferences_json IS NOT NEW.preferences_json
BEGIN
  UPDATE assistant_profiles SET profile_revision=OLD.profile_revision+1 WHERE id=NEW.id;
END;

ALTER TABLE assistant_interviews ADD COLUMN target_assistant_id TEXT REFERENCES assistant_profiles(id) ON DELETE CASCADE;
ALTER TABLE assistant_interviews ADD COLUMN base_digest TEXT CHECK((base_digest IS NULL)=(target_assistant_id IS NULL));
ALTER TABLE assistant_interviews ADD COLUMN source_template_id TEXT;
ALTER TABLE assistant_interviews ADD COLUMN source_template_revision INTEGER CHECK(
  (source_template_id IS NULL)=(source_template_revision IS NULL) AND
  (source_template_revision IS NULL OR (typeof(source_template_revision)='integer' AND source_template_revision>=1)));
CREATE INDEX assistant_interviews_target ON assistant_interviews(target_assistant_id,updated_at DESC)
  WHERE target_assistant_id IS NOT NULL;

CREATE TABLE assistant_routine_seeds (
  id TEXT PRIMARY KEY NOT NULL,
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  definition_json TEXT NOT NULL CHECK(CASE WHEN json_valid(definition_json) THEN json_type(definition_json)='object' ELSE 0 END),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX assistant_routine_seeds_owner ON assistant_routine_seeds(assistant_id,created_at,id);

CREATE TABLE assistant_template_receipts (
  request_id TEXT PRIMARY KEY NOT NULL, request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(CASE WHEN json_valid(result_json) THEN json_type(result_json)='object' ELSE 0 END),
  created_at INTEGER NOT NULL
);
`,
  `ALTER TABLE assistant_profiles ADD COLUMN autonomy_level TEXT NOT NULL DEFAULT 'L1'
  CHECK(autonomy_level IN ('L0','L1','L2','L3'));
ALTER TABLE assistant_profiles ADD COLUMN autonomy_daily_budget INTEGER NOT NULL DEFAULT 3
  CHECK(typeof(autonomy_daily_budget)='integer' AND autonomy_daily_budget BETWEEN 1 AND 20);
ALTER TABLE assistant_profiles ADD COLUMN autonomy_loop_window_hours INTEGER NOT NULL DEFAULT 6
  CHECK(typeof(autonomy_loop_window_hours)='integer' AND autonomy_loop_window_hours BETWEEN 1 AND 72);
ALTER TABLE assistant_profiles ADD COLUMN autonomy_quota_floor_pct INTEGER NOT NULL DEFAULT 15
  CHECK(typeof(autonomy_quota_floor_pct)='integer' AND autonomy_quota_floor_pct BETWEEN 0 AND 95);
ALTER TABLE assistant_profiles ADD COLUMN autonomy_quota_action TEXT NOT NULL DEFAULT 'wait'
  CHECK(autonomy_quota_action IN ('wait','reject'));
ALTER TABLE assistant_profiles ADD COLUMN autonomy_respect_quiet INTEGER NOT NULL DEFAULT 1
  CHECK(autonomy_respect_quiet IN (0,1));
ALTER TABLE assistant_profiles ADD COLUMN autonomy_tripped_at INTEGER
  CHECK(autonomy_tripped_at IS NULL OR (typeof(autonomy_tripped_at)='integer' AND autonomy_tripped_at>=0));
ALTER TABLE assistant_profiles ADD COLUMN autonomy_tripped_reason TEXT
  CHECK(autonomy_tripped_reason IS NULL OR length(trim(autonomy_tripped_reason))>0);
ALTER TABLE assistant_profiles ADD COLUMN autonomy_revision INTEGER NOT NULL DEFAULT 0
  CHECK(typeof(autonomy_revision)='integer' AND autonomy_revision>=0);

CREATE TRIGGER assistant_autonomy_trip_insert BEFORE INSERT ON assistant_profiles
WHEN (NEW.autonomy_tripped_at IS NULL)<>(NEW.autonomy_tripped_reason IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'autonomy trip timestamp and reason must be set together');
END;
CREATE TRIGGER assistant_autonomy_trip_update BEFORE UPDATE OF autonomy_tripped_at,autonomy_tripped_reason ON assistant_profiles
WHEN (NEW.autonomy_tripped_at IS NULL)<>(NEW.autonomy_tripped_reason IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'autonomy trip timestamp and reason must be set together');
END;

ALTER TABLE assistant_work_launches ADD COLUMN autonomy_level TEXT CHECK(autonomy_level IN ('L2','L3'));
ALTER TABLE assistant_work_launches ADD COLUMN decision_id TEXT;
ALTER TABLE assistant_work_launches ADD COLUMN claim_ticket TEXT;
ALTER TABLE assistant_work_launches ADD COLUMN claim_claimed_at INTEGER;
ALTER TABLE assistant_work_launches ADD COLUMN baseline_head_sha TEXT;
ALTER TABLE assistant_work_launches ADD COLUMN guard_state TEXT
  CHECK(guard_state IN ('pending','clean','changed','tripped','unknown'));
ALTER TABLE assistant_work_launches ADD COLUMN guard_json TEXT;
ALTER TABLE assistant_work_launches ADD COLUMN guard_checked_at INTEGER;
CREATE UNIQUE INDEX idx_launch_claim_ticket ON assistant_work_launches(claim_ticket) WHERE claim_ticket IS NOT NULL;
CREATE INDEX idx_launch_autonomy ON assistant_work_launches(assistant_id,autonomy_level,state);

CREATE TABLE assistant_global_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  epoch INTEGER NOT NULL DEFAULT 0 CHECK(typeof(epoch)='integer' AND epoch>=0),
  max_parallel INTEGER NOT NULL DEFAULT 2 CHECK(typeof(max_parallel)='integer' AND max_parallel BETWEEN 1 AND 10),
  decision_retention_days INTEGER NOT NULL DEFAULT 30
    CHECK(typeof(decision_retention_days)='integer' AND decision_retention_days BETWEEN 7 AND 365),
  paused_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(typeof(revision)='integer' AND revision>=0),
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO assistant_global_state(id) VALUES (1);

CREATE TABLE assistant_pause_routines (
  epoch INTEGER NOT NULL,
  routine_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  was_enabled INTEGER NOT NULL CHECK(was_enabled IN (0,1)),
  pause_result TEXT NOT NULL,
  resumed_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(epoch,routine_id)
);

CREATE TABLE assistant_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  epoch INTEGER NOT NULL,
  assistant_id TEXT,
  level TEXT CHECK(level IN ('L0','L1','L2','L3')),
  action TEXT NOT NULL CHECK(action IN ('launch','approval','egress','pause','resume','tripwire','config_apply')),
  policy TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('pending','allowed','deferred','rejected','approved','denied','stopped','expired')),
  reason TEXT NOT NULL,
  source_item_id TEXT,
  thread_id TEXT,
  dedupe_key TEXT,
  ticket TEXT UNIQUE,
  claim_ticket TEXT UNIQUE,
  deferred_until INTEGER,
  expires_at INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json) AND length(CAST(metadata_json AS BLOB))<=8192),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_decisions_created ON assistant_decisions(created_at DESC,id);
CREATE INDEX idx_decisions_assistant ON assistant_decisions(assistant_id,created_at DESC,id);
CREATE INDEX idx_decisions_deferred ON assistant_decisions(outcome,deferred_until);
CREATE INDEX idx_decisions_dedupe ON assistant_decisions(assistant_id,dedupe_key,created_at DESC);
CREATE INDEX idx_decisions_thread ON assistant_decisions(thread_id);

CREATE TABLE assistant_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  decision_id TEXT NOT NULL REFERENCES assistant_decisions(id) ON DELETE CASCADE,
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(CAST(payload_json AS BLOB))<=65536),
  payload_hash TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','denied','executing','executed','failed','uncertain','cancelled','expired')),
  note TEXT,
  exec_result_json TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  executed_at INTEGER,
  UNIQUE(thread_id,payload_hash)
);
CREATE UNIQUE INDEX idx_approvals_pending_thread ON assistant_approvals(thread_id) WHERE status='pending';
CREATE INDEX idx_approvals_decision ON assistant_approvals(decision_id);

CREATE TABLE assistant_quota_snapshots (
  resource_id TEXT PRIMARY KEY NOT NULL,
  plugin_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  host_id TEXT,
  account_key TEXT,
  status TEXT NOT NULL,
  remaining_pct REAL,
  resets_at INTEGER,
  observed_at INTEGER,
  raw_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

CREATE TABLE assistant_root_sessions (
  assistant_id TEXT PRIMARY KEY NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  root_thread_id TEXT NOT NULL,
  prepared_digest TEXT,
  confirmed_digest TEXT,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK(status IN ('fresh','stale','applying','unknown')),
  last_applied_mode TEXT,
  pending_apply_at INTEGER,
  last_active_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE assistant_autonomy_receipts (
  request_id TEXT PRIMARY KEY NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`,
`ALTER TABLE assistant_pause_routines ADD COLUMN binding_digest TEXT;
ALTER TABLE assistant_pause_routines ADD COLUMN paused_fingerprint TEXT;
ALTER TABLE assistant_root_sessions ADD COLUMN desired_digest TEXT;
ALTER TABLE assistant_root_sessions ADD COLUMN prepared_at INTEGER;
ALTER TABLE assistant_root_sessions ADD COLUMN confirmed_by TEXT;
ALTER TABLE assistant_root_sessions ADD COLUMN idle_since INTEGER;`,
`ALTER TABLE assistant_profiles ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE assistant_profiles ADD COLUMN archived_at INTEGER;`,
`ALTER TABLE assistant_profiles ADD COLUMN allowed_tell_threads_json TEXT NOT NULL DEFAULT '[]'
  CHECK(CASE WHEN json_valid(allowed_tell_threads_json) THEN json_type(allowed_tell_threads_json)='array' ELSE 0 END);`,
`CREATE TABLE _m11_memory AS SELECT * FROM assistant_memory_blocks;
DROP TABLE assistant_memory_blocks;

CREATE TABLE assistant_memory_blocks (
  id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  key TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('user','assistant','assistant_state')),
  pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), active INTEGER NOT NULL CHECK(active IN (0,1)),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
  UNIQUE(assistant_id,key)
);
INSERT INTO assistant_memory_blocks (id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision)
  SELECT id,assistant_id,key,title,body,source,pinned,active,created_at,updated_at,revision FROM _m11_memory;
CREATE INDEX memory_profile ON assistant_memory_blocks(assistant_id,active,pinned,updated_at,id);
DROP TABLE _m11_memory;`,
`ALTER TABLE assistant_profiles ADD COLUMN autonomy_egress_scope TEXT NOT NULL DEFAULT 'allowlist_and_children'
  CHECK(autonomy_egress_scope IN ('allowlist_and_children','project','any'));
ALTER TABLE assistant_profiles ADD COLUMN autonomy_daily_egress_limit INTEGER NOT NULL DEFAULT 20
  CHECK(typeof(autonomy_daily_egress_limit)='integer' AND autonomy_daily_egress_limit BETWEEN 1 AND 200);
ALTER TABLE assistant_root_sessions ADD COLUMN content_digest TEXT;
CREATE INDEX IF NOT EXISTS idx_routine_ops_updated ON assistant_routine_ops(updated_at);
CREATE INDEX IF NOT EXISTS idx_autonomy_receipts_created ON assistant_autonomy_receipts(created_at);
CREATE INDEX IF NOT EXISTS idx_template_receipts_created ON assistant_template_receipts(created_at);
CREATE INDEX IF NOT EXISTS idx_watch_receipts_created ON assistant_watch_receipts(created_at);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_created ON assistant_push_deliveries(created_at);`,
`INSERT INTO assistant_routines (id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
SELECT 'routine_' || lower(hex(randomblob(16))), p.id, 'legacy', p.watch_project_id, p.watch_automation_id,
  'ready', 0, coalesce(p.updated_at,p.created_at), coalesce(p.updated_at,p.created_at)
FROM assistant_profiles p
WHERE p.watch_project_id IS NOT NULL AND p.watch_automation_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM assistant_routines r
    WHERE r.project_id=p.watch_project_id AND r.automation_id=p.watch_automation_id
  );

UPDATE assistant_profiles SET watch_project_id=NULL,watch_automation_id=NULL;`,
`ALTER TABLE assistant_global_state ADD COLUMN pending_stop_failures_epoch INTEGER NOT NULL DEFAULT 0
  CHECK(typeof(pending_stop_failures_epoch)='integer' AND pending_stop_failures_epoch>=0);
ALTER TABLE assistant_global_state ADD COLUMN pending_stop_failures_json TEXT NOT NULL DEFAULT '[]'
  CHECK(json_valid(pending_stop_failures_json) AND json_type(pending_stop_failures_json)='array');
ALTER TABLE assistant_pause_routines ADD COLUMN resume_intent_json TEXT
  CHECK(resume_intent_json IS NULL OR (json_valid(resume_intent_json) AND json_type(resume_intent_json)='object'));
CREATE TABLE assistant_routine_seed_reservations (
  assistant_id TEXT NOT NULL REFERENCES assistant_profiles(id) ON DELETE CASCADE,
  seed_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=1),
  request_id TEXT NOT NULL UNIQUE,
  routine_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (assistant_id, seed_id, revision)
);
ALTER TABLE assistant_routines ADD COLUMN last_tick_kind TEXT
  CHECK(last_tick_kind IS NULL OR last_tick_kind IN ('quiet','changed','stale'));
ALTER TABLE assistant_routines ADD COLUMN last_tick_at INTEGER
  CHECK(last_tick_at IS NULL OR (typeof(last_tick_at)='integer' AND last_tick_at>=0));
ALTER TABLE assistant_global_state ADD COLUMN pending_stop_failures_revision INTEGER NOT NULL DEFAULT 0
  CHECK(typeof(pending_stop_failures_revision)='integer' AND pending_stop_failures_revision>=0);
UPDATE assistant_profiles SET archived_at=NULL WHERE archived_at=0;`,
];
