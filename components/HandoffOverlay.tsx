import { LocaleProvider, useCurrentLocale, useLocale } from './LocaleContext.tsx';
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import {
  experimental_useRpcKeyedQuery, experimental_useRpcQuery, useBbContext, useSidebarSplitLayout, type ExperimentalPanelController,
} from '@get-bb/plugin-sdk/app';
import { currentHandoffInitiator, overlayHandoff, newHandoffDraft, restoreHandoffFocus, stashHandoffDraft, takeHandoffDraft } from '../handoff-store.ts';
import { assistantsThreadTabRef } from '../handoff-target.ts';
import { assistantsRpc, type HandoffSource } from '../rpc.ts';
import { t } from '../i18n.ts';
import { handoffFocusedThread } from '../ui-logic.ts';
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
  const locale = useCurrentLocale();
  const { threadId } = useBbContext();
  const split = useSidebarSplitLayout();
  const focusThreadId = handoffFocusedThread(threadId, split);
  const focused = useRef(focusThreadId);
  useLayoutEffect(() => {
    focused.current = focusThreadId;
    return () => { focused.current = null; };
  }, [focusThreadId]);
  const query = experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'handoffMenuEligibility', keys: threadIds });
  return {
    allowed: (id: string) => !query.isLoading && !query.isFetching && !query.error && query.data?.[id] === true,
    focused, focusThreadId, label: t(locale, 'handoffToPal'),
  };
}

export function HandoffOverlay() {
  const { active } = useSyncExternalStore(overlayHandoff.subscribe, overlayHandoff.snapshot);
  return active ? <LocaleProvider><HandoffDialog /></LocaleProvider> : null;
}

function HandoffDialog() {
  const { locale, t } = useLocale();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  return <div className="assistants-handoff-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) restoreHandoffFocus(overlayHandoff.close());
    }}>
    <div lang={locale} className="assistants-panel assistants-handoff-overlay bg-background text-foreground" role="dialog" aria-modal="true"
      aria-label={t('handoffToPal')} onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          restoreHandoffFocus(overlayHandoff.close());
          return;
        }
        if (event.key !== 'Tab' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
        )].filter(node => node.tabIndex >= 0 && !node.closest('[inert]') && !node.matches(':disabled') && node.getClientRects().length);
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        if (edge && document.activeElement === edge) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}>
      <h2 className="assistants-page-title">{t('handoffToPal')}</h2>
      <HandoffComposer channel={overlayHandoff} profiles={list.data ?? []} loading={list.isLoading}
        listError={!!list.error} onRefresh={() => void list.refetch()}
        onClose={() => restoreHandoffFocus(overlayHandoff.close())} />
    </div>
  </div>;
}
