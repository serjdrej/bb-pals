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
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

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
  const close = () => restoreHandoffFocus(overlayHandoff.close());
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent lang={locale} className="assistants-handoff-overlay assistants-overlay-tokens bg-background text-foreground max-w-2xl max-h-[85vh] overflow-y-auto pr-11"
      aria-label={t('handoffToPal')} aria-describedby={undefined}>
      <DialogTitle className="assistants-page-title">{t('handoffToPal')}</DialogTitle>
      <HandoffComposer channel={overlayHandoff} profiles={list.data ?? []} loading={list.isLoading}
        listError={!!list.error} onRefresh={() => void list.refetch()}
        onClose={close} />
    </DialogContent>
  </Dialog>;
}
