import { useLocale } from './LocaleContext.tsx';
import { useSyncExternalStore } from 'react';
import { experimental_useRpcQuery } from '@get-bb/plugin-sdk/app';
import { overlayHandoff, restoreHandoffFocus } from '../handoff-store.ts';
import { assistantsRpc } from '../rpc.ts';
import { HandoffComposer } from './HandoffComposer.tsx';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

export function HandoffOverlay() {
  const { active } = useSyncExternalStore(overlayHandoff.subscribe, overlayHandoff.snapshot);
  return active ? <HandoffDialog /> : null;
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
