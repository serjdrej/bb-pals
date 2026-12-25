import { useEffect, useState } from 'react';
import { experimental_useRpcQuery, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData } from '../rpc.ts';
import { pauseAckInput, stopFailureLabel, todayInputs } from '../ui-logic.ts';
import { consumePauseConfirm, usePendingPauseConfirm } from '../today-view-store.ts';
import { compactPanel } from '../ui-logic.ts';
import { useLocale } from './LocaleContext.tsx';
import { PanelIcon } from './PanelUi.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function EmergencyPausePill({ width = 320 }: { width?: number } = {}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pauseGet', input: { detail: true } });
  const data = query.data?.ok ? query.data.data : undefined;
  const failed = query.data?.ok === false || !!query.error;
  const paused = data?.paused === true;
  const pendingConfirm = usePendingPauseConfirm();
  const [open, setOpen] = useState(false);
  const [stopRunning, setStopRunning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pendingFailures = data?.pendingStopFailures ?? [];
  const countUnavailable = data?.activeCountUnavailable === true;
  const compact = compactPanel(width);

  useEffect(() => {
    if (pendingConfirm === null || !consumePauseConfirm(pendingConfirm)) return;
    setStopRunning(true);
    setOpen(true);
  }, [pendingConfirm]);

  async function setPaused(next: boolean) {
    if (!data || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('pauseSet', todayInputs.pause(data.revision, crypto.randomUUID(), next, next ? stopRunning : false));
      if (!result.ok) setError(rpcMessage(result));
      else {
        if (!(result.data.stopFailures?.length > 0)) setOpen(false);
        await query.refetch();
      }
    } catch {
      setError(t('operationFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function retryStop() {
    if (!data || busy || !data.paused) return;
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('pauseSet', todayInputs.pause(data.revision, crypto.randomUUID(), true, true));
      if (!result.ok) setError(rpcMessage(result));
      else {
        if (!(result.data.stopFailures?.length > 0)) setOpen(false);
        await query.refetch();
      }
    } catch {
      setError(t('operationFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function ackFailures() {
    if (!data || busy) return;
    const input = pauseAckInput(data);
    if (!input) {
      setError(t('refreshStopFailures'));
      await query.refetch();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await rpc.call('pauseAckStopFailures', input);
      if (!result.ok) {
        setError(rpcMessage(result));
        if (result.code === 'CONFLICT') await query.refetch();
      } else await query.refetch();
    } catch {
      setError(t('operationFailed'));
    } finally {
      setBusy(false);
    }
  }

  const tinyError = failed && width <= 240;
  const tinyPause = paused && width <= 205 && pendingFailures.length > 0;
  const label = failed ? t(width < 340 ? 'unknown' : 'pauseStatusUnknown') : paused ? (compact ? t('paused') : t('emergencyPauseOn')) : t('stop');
  const aria = [
    failed ? t('pauseStatusUnknown') : paused ? t('emergencyPauseOn') : t('emergencyPause'),
    pendingFailures.length > 0 ? t('pausePendingFailures', { count: pendingFailures.length }) : '',
  ].filter(Boolean).join(' · ');
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="pals-header-pause" data-paused={paused} disabled={!data && !failed}
        data-tiny-error={tinyError} aria-label={aria} title={failed || tinyPause ? aria : paused ? t('manualChatsStillWork') : t('pauseDescription')}>
        <PanelIcon name={paused || pendingFailures.length > 0 ? 'alert' : 'aperture'} size={14} /><span>{tinyError ? '?' : tinyPause ? '⏸︎' : label}</span>
        {pendingFailures.length > 0 && <span className="assistants-hint">{pendingFailures.length}</span>}
      </button>
    </PopoverTrigger>
    <PopoverContent className="pals-pause-popover assistants-overlay-tokens" align="end" aria-label={t('emergencyPause')} mobileTitle={t('emergencyPause')}>
      {!data && !failed ? <p role="status">{t('loadingAutonomy')}</p> : !data ? <>
        <p role="alert" className="assistants-error">{t('pauseLoadFailed')}</p>
        <button type="button" className="assistants-button" disabled={query.isFetching}
          onClick={() => void query.refetch()}>{t('retry')}</button>
      </> : <>
        {failed && <p role="alert" className="assistants-error">{t('pauseSnapshotStale')}
          <button type="button" className="assistants-button" disabled={query.isFetching}
            onClick={() => void query.refetch()}>{t('retry')}</button></p>}
        <strong>{paused ? t('emergencyPauseOn') : t('emergencyPause')}</strong>
        <p>{paused ? t('manualChatsStillWork') : t('pauseDescription')}</p>
        {countUnavailable && <p role="status">{t('activeCountUnavailable')}</p>}
        {!paused && <label className="assistants-console-check">
          <input type="checkbox" checked={stopRunning} disabled={busy} onChange={event => setStopRunning(event.target.checked)} />
          {t('stopActiveThreads')}{countUnavailable ? ` · ${t('stopAttemptHint')}` : ` (${data.activeAutonomousCount})`}
        </label>}
        {paused && <p>{t('newLaunchesPaused')}</p>}
        {pendingFailures.length > 0 && <>
          <p role="status">{t('unconfirmedThreadStops')} · {pendingFailures.length}</p>
          <ul className="assistants-console-list">
            {pendingFailures.map((failure, index) => <li key={(failure.threadId ?? 'none') + ':' + index}>{stopFailureLabel(failure, locale)}</li>)}
          </ul>
          <div className="assistants-actions">
            {paused && <button type="button" className="assistants-button" disabled={busy} onClick={() => void retryStop()}>{t('retryStop')}</button>}
            <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={() => void ackFailures()}>{t('ackStopFailures')}</button>
          </div>
        </>}
        {data.routines.some(row => row.wasEnabled && row.resumedAt === null) && paused && <p>{t('pausedRoutinesWaiting')}</p>}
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
