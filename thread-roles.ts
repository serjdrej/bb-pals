/** Only local bindings and the host's origin are trusted. Metadata is a claim. */
export interface InterviewClaim {
  interview_id: string;
  project_id: string;
  nonce: string;
  thread_id: string | null;
  state: 'starting' | 'open' | 'archived' | 'uncertain' | 'failed';
}

export interface ThreadRoleInput {
  thread: { id: string; parentThreadId: string | null; sourceThreadId: string | null;
    lifecycleOwnerThreadId?: string | null; deletedAt?: number | null; archivedAt?: number | null; projectId?: string;
    visibility?: string; originKind?: string | null };
  pluginMetadata: Readonly<Record<string, unknown>> | null;
  pluginOrigin: boolean;
  knownWork: boolean;
  boundAssistantId?: string;
  pendingNonce?: string | null;
  historical?: boolean;
  imported?: boolean;
  interview?: InterviewClaim;
}

export type ThreadRole =
  | { role: 'foreign' | 'unavailable' | 'work' }
  | { role: 'root' | 'legacy'; assistantId: string }
  | { role: 'pending'; assistantId: string; nonce: string }
  | { role: 'architect'; interviewId: string; pending: boolean };

export function matchesArchitectThread(thread: ThreadRoleInput['thread'], metadata: ThreadRoleInput['pluginMetadata'],
  pluginOrigin: boolean, claim: InterviewClaim) {
  return pluginOrigin && thread.originKind !== 'fork' && (thread.visibility === undefined || thread.visibility === 'hidden') &&
    thread.projectId === claim.project_id && thread.parentThreadId == null &&
    thread.sourceThreadId == null && thread.lifecycleOwnerThreadId == null && thread.deletedAt == null &&
    metadata?.kind === 'assistant-architect' && metadata.interviewId === claim.interview_id && metadata.nonce === claim.nonce;
}

export function classifyThreadRole(input: ThreadRoleInput): ThreadRole {
  const { thread, pluginMetadata: metadata } = input;
  if (metadata?.kind === 'assistant-architect' || input.interview) {
    const claim = input.interview;
    if (!claim || input.knownWork || input.boundAssistantId || thread.archivedAt != null ||
      !matchesArchitectThread(thread, metadata, input.pluginOrigin, claim)) return { role: 'foreign' };
    const pending = claim.state === 'starting' && claim.thread_id === null;
    if (pending || (claim.state === 'open' && claim.thread_id === thread.id))
      return { role: 'architect', interviewId: claim.interview_id, pending };
    return { role: 'foreign' };
  }
  if (input.knownWork || metadata?.kind === 'work-thread' || metadata?.kind === 'launched-thread')
    return { role: 'work' };
  if (thread.parentThreadId || thread.sourceThreadId || thread.deletedAt != null) return { role: 'foreign' };
  if (!metadata) return { role: 'unavailable' };
  const { kind, assistantId, startNonce } = metadata;
  if (kind != null && kind !== '' && kind !== 'assistant-root') return { role: 'foreign' };
  if (input.boundAssistantId) return { role: 'root', assistantId: input.boundAssistantId };
  if (kind === 'assistant-root') {
    if (input.pluginOrigin && typeof assistantId === 'string' && input.pendingNonce && startNonce === input.pendingNonce)
      return { role: 'pending', assistantId, nonce: input.pendingNonce };
    return { role: 'foreign' };
  }
  if (assistantId !== undefined) {
    if (input.historical && input.pluginOrigin && typeof assistantId === 'string' && assistantId.startsWith('asst_'))
      return { role: 'legacy', assistantId };
  } else if (input.imported || (input.historical && input.pluginOrigin)) {
    return { role: 'legacy', assistantId: thread.id };
  }
  return { role: 'foreign' };
}
