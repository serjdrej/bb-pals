import { createHash, randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { routineSeed, type RoutineSeed, type RoutineSeedView, type RoutineSpec, type RoutineView } from './rpc.ts';
import { WatchFault } from './automations-adapter.ts';

export type Database = ReturnType<BbPluginApi['storage']['database']>;
export type Transaction = <T>(action: () => T) => T;
export type Invalidate = (tags: string[]) => void;

export function immediateTransaction(db: Database): Transaction {
  return action => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
}

export function hashDto(value: unknown) {
  const canonical = JSON.stringify(value, (_key, field) => field && typeof field === 'object' && !Array.isArray(field)
    ? Object.fromEntries(Object.keys(field).sort().map(key => [key, field[key]])) : field);
  return createHash('sha256').update(canonical).digest('hex');
}

export function readTemplateReceipt<T>(db: Database, requestId: string, hash: string): T | undefined {
  const row = db.prepare('SELECT request_hash,result_json FROM assistant_template_receipts WHERE request_id=?')
    .get(requestId) as { request_hash: string; result_json: string } | undefined;
  if (!row) return undefined;
  if (row.request_hash !== hash) throw new WatchFault('CONFLICT');
  return JSON.parse(row.result_json) as T;
}

export function writeTemplateReceipt(db: Database, requestId: string, hash: string, result: object, now: number) {
  db.prepare('INSERT INTO assistant_template_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
    .run(requestId, hash, JSON.stringify(result), now);
}

export function readAutonomyReceipt<T>(db: Database, requestId: string, hash: string): T | undefined {
  const row = db.prepare('SELECT request_hash,result_json FROM assistant_autonomy_receipts WHERE request_id=?')
    .get(requestId) as { request_hash: string; result_json: string } | undefined;
  if (!row) return undefined;
  if (row.request_hash !== hash) throw new WatchFault('CONFLICT', 'Ключ запроса уже использован для другой операции.');
  return JSON.parse(row.result_json) as T;
}

export function writeAutonomyReceipt(db: Database, requestId: string, hash: string, result: object, now: number) {
  db.prepare('INSERT INTO assistant_autonomy_receipts(request_id,request_hash,result_json,created_at) VALUES (?,?,?,?)')
    .run(requestId, hash, JSON.stringify(result), now);
}

type StoredSeed = { id: string; assistant_id: string; revision: number; definition_json: string };

export function seedView(row: StoredSeed): RoutineSeedView {
  return { seedId: row.id, assistantId: row.assistant_id, revision: row.revision,
    seed: routineSeed.parse(JSON.parse(row.definition_json)) };
}

export function insertRoutineSeed(db: Database, assistantId: string, seed: RoutineSeed, now: number) {
  const seedId = randomUUID();
  db.prepare(`INSERT INTO assistant_routine_seeds(id,assistant_id,definition_json,revision,created_at,updated_at)
    VALUES (?,?,?,1,?,?)`).run(seedId, assistantId, JSON.stringify(seed), now, now);
  return seedId;
}

export function listRoutineSeeds(db: Database, assistantId: string) {
  return (db.prepare('SELECT * FROM assistant_routine_seeds WHERE assistant_id=? ORDER BY created_at,id')
    .all(assistantId) as StoredSeed[]).map(seedView);
}

export function readRoutineSeed(db: Database, assistantId: string, seedId: string) {
  const row = db.prepare('SELECT * FROM assistant_routine_seeds WHERE assistant_id=? AND id=?')
    .get(assistantId, seedId) as StoredSeed | undefined;
  return row && seedView(row);
}

export interface StoredProfile {
  id: string;
  name: string;
  instructions: string;
  instructions_revision: number;
  instructions_updated_at: number | null;
  preferences_json: string;
  root_thread_id: string | null;
  root_start_nonce: string | null;
  profile_revision: number;
  template_id: string | null;
  onboarding_state: 'none' | 'offered' | 'closed';
}

export interface StoredRoutine {
  id: string;
  assistant_id: string;
  kind: RoutineView['kind'];
  project_id: string;
  automation_id: string | null;
  state: RoutineView['state'];
  revision: number;
  desired_config_json: string | null;
  external_fingerprint: string | null;
  last_tick_kind?: 'quiet' | 'changed' | 'stale' | null;
}

export function readRoutine(db: Database, id: string) {
  return db.prepare('SELECT * FROM assistant_routines WHERE id=?').get(id) as StoredRoutine | undefined;
}

// A caller may reserve several routines in the same transaction as a profile
// and blueprint. This performs only the local writes.
export function insertRoutine(db: Database, row: {
  id: string; assistantId: string; projectId: string; kind: StoredRoutine['kind']; spec?: RoutineSpec;
  state?: 'draft' | 'pending';
}, now: number) {
  db.prepare(`INSERT INTO assistant_routines(id,assistant_id,kind,project_id,state,desired_config_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.id, row.assistantId, row.kind, row.projectId, row.state ?? 'pending',
      row.spec ? JSON.stringify(row.spec) : null, now, now);
  if (row.kind === 'watcher') {
    db.prepare('INSERT INTO assistant_watcher_state(routine_id,created_at,updated_at) VALUES (?,?,?)')
      .run(row.id, now, now);
  }
}

export function insertRoutineOperation(db: Database, row: {
  requestId: string; routineId: string; action: string; inputHash: string; intent: object;
}, now: number) {
  db.prepare(`INSERT INTO assistant_routine_ops(request_id,routine_id,action,input_hash,intent_json,state,created_at,updated_at)
    VALUES (?,?,?,?,?,'pending',?,?)`)
    .run(row.requestId, row.routineId, row.action, row.inputHash, JSON.stringify(row.intent), now, now);
}

export function panelPath(pluginId: string, subPath: string) {
  return '/plugins/' + encodeURIComponent(pluginId) + '/pals/' + subPath;
}
