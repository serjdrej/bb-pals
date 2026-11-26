import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  experimental_useRpcQuery, useBbContext, useRpc, useSidebarSplitLayout, type ExperimentalPanelController,
} from '@get-bb/plugin-sdk/app';
import { currentHandoffInitiator, overlayHandoff, newHandoffDraft, restoreHandoffFocus, stashHandoffDraft, takeHandoffDraft } from '../handoff-store.ts';
import { assistantsThreadTabRef } from '../handoff-target.ts';
import { assistantsRpc, type HandoffSource } from '../rpc.ts';
import { handoffEligibilityInput, handoffFocusedThread, handoffSourceAllowed } from '../ui-logic.ts';
import { HandoffComposer } from './HandoffComposer.tsx';

export function openHandoff(source: HandoffSource, panel: ExperimentalPanelController | null,
  selectionTooLong?: true) {
  const draft = newHandoffDraft(source, {
    initiator: currentHandoffInitiator(), ...(selectionTooLong && { selectionTooLong }),
  });
  if (panel) {
    const target = stashHandoffDraft(draft);
    if (panel.openTab({ tab: assistantsThreadTabRef, target })) return;
    takeHandoffDraft(target);
  }
  overlayHandoff.open(draft);
}

export function useThreadHandoffData({ threadIds }: { threadIds: readonly string[] }) {
  const { threadId } = useBbContext();
  const split = useSidebarSplitLayout();
  const focused = useRef<string | null>(null);
  useLayoutEffect(() => { focused.current = handoffFocusedThread(threadId, split); }, [threadId, split]);
  const key = JSON.stringify(threadIds);
  const batches = useMemo(() => {
    const ids = handoffEligibilityInput(JSON.parse(key) as string[]).threadIds;
    const rest: string[][] = [];
    for (let i = 200; i < ids.length; i += 200) rest.push(ids.slice(i, i + 200));
    return { first: ids.slice(0, 200), rest };
  }, [key]);
  const query = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'handoffEligibility', input: handoffEligibilityInput(batches.first),
    enabled: !!batches.first.length,
  });
  const rpc = useRpc<typeof assistantsRpc>();
  const latestRpc = useRef(rpc);
  useLayoutEffect(() => { latestRpc.current = rpc; }, [rpc]);
  const [extra, setExtra] = useState<{ key: string; allowed: Set<string> }>();
  useEffect(() => {
    if (!batches.rest.length) return;
    let cancelled = false;
    void Promise.allSettled(batches.rest.map(ids => latestRpc.current.call('handoffEligibility', handoffEligibilityInput(ids))))
      .then(results => {
        if (cancelled) return;
        const allowed = new Set<string>();
        for (const result of results) if (result.status === 'fulfilled' && result.value.ok)
          for (const entry of result.value.data.eligible) if (entry.allowed) allowed.add(entry.threadId);
        setExtra({ key, allowed });
      });
    return () => { cancelled = true; };
  }, [batches.rest, key, query.data]);
  return {
    allowed: (id: string) => batches.first.includes(id) ? handoffSourceAllowed(id, query) :
      extra?.key === key && extra.allowed.has(id),
    focused,
  };
}

export function HandoffOverlay() {
  const { active } = useSyncExternalStore(overlayHandoff.subscribe, overlayHandoff.snapshot);
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {}, enabled: !!active });
  if (!active) return null;
  return <div className="assistants-handoff-backdrop">
    <div className="assistants-panel assistants-handoff-overlay bg-background text-foreground" role="dialog" aria-modal="true"
      aria-label="Передать помощнику" onKeyDown={event => {
        if (event.key !== 'Tab' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
        )].filter(node => node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length);
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        if (edge && document.activeElement === edge) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}>
      <h2 className="assistants-page-title">Передать помощнику</h2>
      <HandoffComposer channel={overlayHandoff} profiles={list.data ?? []} loading={list.isLoading}
        listError={!!list.error} onRefresh={() => void list.refetch()}
        onClose={() => restoreHandoffFocus(overlayHandoff.close())} />
    </div>
  </div>;
}
