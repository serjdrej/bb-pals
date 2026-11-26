import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { RoutineSpec, RoutineView } from './rpc.ts';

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
  return '/plugins/' + encodeURIComponent(pluginId) + '/assistants/' + subPath;
}
