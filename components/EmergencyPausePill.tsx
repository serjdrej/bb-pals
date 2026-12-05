import { useEffect, useRef, useState } from 'react';
import { experimental_useRpcQuery, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData } from '../rpc.ts';
import { todayInputs } from '../ui-logic.ts';
import { usePauseConfirmRequests } from '../today-view-store.ts';
import { useLocale } from './LocaleContext.tsx';
import { PanelIcon } from './PanelUi.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function EmergencyPausePill() {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pauseGet', input: {} });
  const data = query.data?.ok ? query.data.data : undefined;
  const paused = data?.paused === true;
  const requests = usePauseConfirmRequests();
  const seenRequests = useRef(requests);
  const [open, setOpen] = useState(false);
  const [stopRunning, setStopRunning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (requests === seenRequests.current) return;
    seenRequests.current = requests;
    setStopRunning(true);
    setOpen(true);
  }, [requests]);

  async function setPaused(next: boolean) {
    if (!data || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('pauseSet', todayInputs.pause(data.revision, crypto.randomUUID(), next, next ? stopRunning : false));
      if (!result.ok) setError(rpcMessage(result));
      else {
        setOpen(false);
        await query.refetch();
      }
    } catch {
      setError(t('operationFailed'));
    } finally {
      setBusy(false);
    }
  }

  const label = paused ? t('emergencyPauseOn') : t('emergencyPause');
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="pals-header-pause" data-paused={paused} disabled={!data && !query.error}
        aria-label={label} title={paused ? t('manualChatsStillWork') : t('pauseDescription')}>
        <PanelIcon name={paused ? 'alert' : 'aperture'} size={14} /><span>{label}</span>
      </button>
    </PopoverTrigger>
    <PopoverContent className="pals-pause-popover assistants-overlay-tokens" align="end">
      {!data ? <p role="status">{t('loadingAutonomy')}</p> : <>
        <strong>{paused ? t('emergencyPauseOn') : t('emergencyPause')}</strong>
        <p>{paused ? t('manualChatsStillWork') : t('pauseDescription')}</p>
        {!paused && <label className="assistants-console-check">
          <input type="checkbox" checked={stopRunning} disabled={busy} onChange={event => setStopRunning(event.target.checked)} />
          {t('stopActiveThreads')}{` (${data.activeAutonomousCount})`}
        </label>}
        {error && <p role="alert" className="assistants-error">{error}</p>}
        <div className="assistants-actions">
          {paused ? <button type="button" className="assistants-button assistants-primary" disabled={busy} onClick={() => void setPaused(false)}>
            {t('liftPause')}
          </button> : <button type="button" className="assistants-button assistants-emergency-button" disabled={busy} onClick={() => void setPaused(true)}>
            {t('activateEmergencyPause')}
          </button>}
          {paused && <button type="button" className="assistants-button" disabled={busy} onClick={() => {
            setOpen(false);
            navigate.toPluginPanel('pals', { subPath: 'today' });
          }}>{t('today')}</button>}
        </div>
      </>}
    </PopoverContent>
  </Popover>;
}

export type PauseSnapshot = RpcData<'pauseGet'>;
