import type { HandoffTabTarget } from './handoff-target.ts';
import type { HandoffSource, RpcData, RpcInput } from './rpc.ts';

type DraftOrigin = { initiator: HTMLElement | null; assistantId?: string };
export type HandoffDraft = DraftOrigin &
  ({ id: string; source: HandoffSource; selectionTooLong?: true } | { id: string; source: null });
type HandoffOutcome = RpcData<'handoffSend'> | { delivery: 'uncertain'; message: string };
type ActiveDraft = {
  draft: HandoffDraft;
  comment: string;
  sending: boolean;
  execution?: Extract<RpcInput<'handoffSend'>, { kind: 'first' }>['execution'];
  outcome?: HandoffOutcome;
};
type ChannelState = { active: ActiveDraft | null; incoming: HandoffDraft | null };

export function createHandoffChannel() {
  let state: ChannelState = { active: null, incoming: null };
  const listeners = new Set<() => void>();
  function publish(next: ChannelState) {
    state = next;
    for (const listener of listeners) listener();
  }
  function activate(draft: HandoffDraft) {
    publish({ active: { draft, comment: '', sending: false }, incoming: null });
  }
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    open(draft: HandoffDraft) {
      if (state.active && (state.active.sending || (state.active.draft.source && !state.active.outcome)))
        publish({ ...state, incoming: draft });
      else activate(draft);
    },
    keep() { publish({ ...state, incoming: null }); },
    replace() {
      if (state.incoming && !state.active?.sending) activate(state.incoming);
    },
    update(id: string, patch: Partial<Omit<ActiveDraft, 'draft'>>) {
      if (state.active?.draft.id === id) publish({ ...state, active: { ...state.active, ...patch } });
    },
    edit(draft: HandoffDraft) {
      if (state.active?.draft.id === draft.id && !state.active.sending)
        publish({ ...state, active: { ...state.active, draft, execution: undefined } });
    },
    close() {
      if (state.active?.sending) return undefined;
      const initiator = state.active?.draft.initiator;
      publish({ active: null, incoming: null });
      return initiator;
    },
  };
}

export type HandoffChannel = ReturnType<typeof createHandoffChannel>;
export const overlayHandoff = createHandoffChannel();

export function currentHandoffInitiator() {
  const node = document.activeElement;
  return node instanceof HTMLElement && node !== document.body ? node : null;
}

export function newHandoffDraft(source: HandoffSource, options: DraftOrigin & { selectionTooLong?: true }): HandoffDraft {
  return { id: crypto.randomUUID(), source, ...options };
}

const pending = new Map<string, { draft: HandoffDraft; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
const pendingLifetime = 60_000;

function removePending(id: string) {
  clearTimeout(pending.get(id)?.timer);
  pending.delete(id);
}

export function stashHandoffDraft(draft: HandoffDraft): HandoffTabTarget {
  if (!draft.source) throw new Error('Нужен источник передачи.');
  for (const [id, entry] of pending) if (entry.expiresAt <= Date.now()) removePending(id);
  if (pending.size >= 128) removePending(pending.keys().next().value!);
  const { id } = draft;
  const timer = setTimeout(() => pending.delete(id), pendingLifetime);
  if (typeof timer === 'object') timer.unref();
  pending.set(id, { draft, timer, expiresAt: Date.now() + pendingLifetime });
  return { v: 1, draftId: id, sourceThreadId: draft.source.threadId };
}

export function takeHandoffDraft(target: HandoffTabTarget): HandoffDraft | undefined {
  const entry = pending.get(target.draftId);
  if (entry?.draft.source?.threadId !== target.sourceThreadId) return undefined;
  removePending(target.draftId);
  return entry.expiresAt > Date.now() ? entry.draft : undefined;
}

export function restoreHandoffFocus(initiator: HTMLElement | null | undefined, fallback?: () => HTMLElement | null) {
  requestAnimationFrame(() => {
    if (initiator?.isConnected && initiator.getClientRects().length) initiator.focus({ preventScroll: true });
    else fallback?.()?.focus({ preventScroll: true });
  });
}
