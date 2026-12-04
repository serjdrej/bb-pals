import type { Database } from './assistant-storage.ts';
import type { ThreadRole, ThreadRoleInput } from './thread-roles.ts';

export const rootToolNames = [
  'bb_pals_inbox_upsert', 'bb_pals_propose_thread', 'bb_pals_memory_suggest',
  'bb_pals_self_status', 'bb_pals_inbox_list', 'bb_pals_work_result_get', 'bb_pals_memory_upsert_state',
] as const;
export const workToolNames = ['bb_pals_work_report'] as const;
export const architectToolNames = ['bb_pals_catalog_summary', 'bb_pals_blueprint_set'] as const;
export const autonomyToolNames = {
  launch: 'bb_pals_autonomy_launch', claim: 'bb_pals_diagnostic_claim', status: 'bb_pals_autonomy_status',
  approval: 'bb_pals_request_approval',
} as const;
export const toolNames = rootToolNames;

type Work = { requestId: string; assistantId: string };
export type Grant = { role: 'root'; assistantId: string } | ({ role: 'work' } & Work) |
  Extract<ThreadRole, { role: 'architect' }> | { role: 'none' };
type Thread = ThreadRoleInput['thread'];
type Metadata = ThreadRoleInput['pluginMetadata'];

export function workRoles(db: Database, pluginId: string, warn: (message: string) => void) {
  const linked = db.prepare(`SELECT request_id AS requestId, assistant_id AS assistantId, observe_state AS observeState
    FROM assistant_work_launches WHERE thread_id=? AND state='linked'`);
  const submitting = db.prepare(`SELECT l.request_id AS requestId,l.assistant_id AS assistantId FROM assistant_work_launches l
    LEFT JOIN assistant_decisions d ON d.id=l.decision_id
    WHERE l.request_id=? AND l.state='submitting' AND l.thread_id IS NULL AND l.kind=? AND l.assistant_id=? AND l.inbox_item_id IS ?
    AND (l.autonomy_level IS NULL OR (l.decision_id=? AND d.thread_id=? AND d.outcome='allowed'))`);
  const rootOwner = db.prepare('SELECT id FROM assistant_profiles WHERE root_thread_id=?');
  const interview = db.prepare('SELECT 1 FROM assistant_interviews WHERE thread_id=?');

  function confirmedWork(thread: Thread, metadata: Metadata, originPluginId: string | null): Work | null {
    if (metadata?.kind === 'assistant-architect' || interview.get(thread.id)) return null;
    if (thread.parentThreadId || thread.sourceThreadId || thread.deletedAt != null) return null;
    const row = linked.get(thread.id) as (Work & { observeState: string }) | undefined;
    if (row) return row.observeState === 'gone' ? null : { requestId: row.requestId, assistantId: row.assistantId };
    if (originPluginId !== pluginId || !metadata) return null;
    const { kind, requestId, sourceAssistantId, inboxItemId } = metadata;
    if ((kind !== 'work-thread' && kind !== 'launched-thread') || typeof requestId !== 'string' ||
      typeof sourceAssistantId !== 'string' || (inboxItemId != null && typeof inboxItemId !== 'string')) return null;
    return submitting.get(requestId, kind, sourceAssistantId, inboxItemId ?? null,
      typeof metadata.decisionId === 'string' ? metadata.decisionId : null, thread.id) as Work | undefined ?? null;
  }

  function grantFor(role: ThreadRole, thread: Thread, metadata: Metadata, originPluginId: string | null): Grant {
    if (role.role === 'architect') return linked.get(thread.id) || rootOwner.get(thread.id) ? { role: 'none' } : role;
    const root = role.role === 'root' || role.role === 'pending';
    const work = confirmedWork(thread, metadata, originPluginId);
    // roleOf gives known work precedence, so also check the persisted root binding for conflicts.
    if (work && (root || rootOwner.get(thread.id))) {
      warn('Conflicting assistant root and work bindings for ' + thread.id);
      return { role: 'none' };
    }
    if (root) return { role: 'root', assistantId: role.assistantId };
    return work ? { role: 'work', ...work } : { role: 'none' };
  }
  return { confirmedWork, grantFor };
}
