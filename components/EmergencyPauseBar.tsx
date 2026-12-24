import { useLocale } from './LocaleContext.tsx';
import { useId, useState } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type TodaySnapshot } from '../rpc.ts';
import { pluralKey, type MessageKey } from '../i18n.ts';
import { chunkIds, fullTime, pauseAckInput, stopFailureLabel, todayInputs } from '../ui-logic.ts';
import { PanelIcon } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';

const resumeStates: Record<RpcData<'pauseResumeRoutines'>['items'][number]['status'], MessageKey> = {
  resumed: 'resumed', already_resumed: 'alreadyResumed', ineligible: 'ineligibleToResume',
  changed: 'bindingOrScheduleChanged', archived: 'palArchived',
  missing: 'routineUnavailable', failed: 'resumeFailed',
};
const pauseStates = {
  pending: 'applyingPause', paused: 'readyToResume', already_paused: 'alreadyPaused',
  failed: 'pauseFailed', missing: 'routineUnavailable',
} as const;

export function EmergencyPauseBar({ snapshot, refetch }: {
  snapshot: TodaySnapshot['pause']; refetch(): Promise<void>;
}) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const confirmId = useId();
  const { epoch, revision, paused, pausedAt, unresumedCount, routines } = snapshot;
  const [confirming, setConfirming] = useState(false);
  const live = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pauseGet', input: { detail: true }, enabled: confirming && !paused });
  const liveResult = live.data;
  const liveOk = liveResult?.ok === true;
  const liveFailed = confirming && !paused && (liveResult?.ok === false || !!live.error);
  const liveChecking = confirming && !paused && !liveOk && !liveFailed;
  const [stopRunning, setStopRunning] = useState(true);
  const [selection, setSelection] = useState<{ epoch: number; ids: string[] }>({ epoch, ids: [] });
  const [pauseResult, setPauseResult] = useState<RpcData<'pauseSet'>>();
  const [resumed, setResumed] = useState<RpcData<'pauseResumeRoutines'>>();
  const [partialResume, setPartialResume] = useState<{ done: number; total: number }>();
  const action = useTodayAction(refetch);
  const pending = routines.filter(row => row.wasEnabled && row.resumedAt === null || row.pauseResult === 'failed' || row.pauseResult === 'missing');
  const liveSnapshot = liveResult?.ok === true ? liveResult.data : undefined;
  const pendingFailures = (liveSnapshot?.pendingStopFailures ?? snapshot.pendingStopFailures) ?? [];
  const countUnavailable = liveOk ? liveSnapshot?.activeCountUnavailable === true : snapshot.activeCountUnavailable === true;
  const eligible = new Set(pending.filter(row => row.wasEnabled && row.pauseResult === 'paused').map(row => row.routineId));
  const selected = selection.epoch === epoch ? selection.ids.filter(id => eligible.has(id)) : [];
  const names = new Map(routines.map(row => [row.routineId, `${row.assistantName} · ${row.name}`]));

  async function setPause(next: boolean) {
    const stopThreads = next && !paused && stopRunning;
    const result = await action.run(`pause:${revision}:${next}:${stopThreads}`,
      id => rpc.call('pauseSet', todayInputs.pause(revision, id, next, stopThreads)));
    if (result) {
      setPauseResult(result);
      setConfirming(false);
    }
  }

  async function resume() {
    if (paused || selected.length === 0) return;
    const requested = selected;
    const result = await action.run(JSON.stringify([epoch, requested]), async id => {
      const batches = chunkIds(requested, 50);
      const items: RpcData<'pauseResumeRoutines'>['items'] = [];
      const completed = new Set<string>();
      for (const [index, batch] of batches.entries()) {
        const suffix = index.toString(16).padStart(4, '0').slice(-4);
        const requestId = id.slice(0, -4) + suffix;
        const result = await rpc.call('pauseResumeRoutines', todayInputs.resume(epoch, requestId, batch));
        if (!result.ok) {
          if (items.length) {
            setResumed({ epoch, items: [...items] });
            setPartialResume({ done: items.filter(item => item.status === 'resumed' || item.status === 'already_resumed').length, total: requested.length });
            setSelection({ epoch, ids: requested.filter(routineId => !completed.has(routineId)) });
          }
          return result;
        }
        items.push(...result.data.items);
        for (const routineId of batch) completed.add(routineId);
        setResumed({ epoch, items: [...items] });
      }
      setPartialResume(undefined);
      return { ok: true as const, data: { epoch, items } };
    });
    if (result) {
      setResumed(result);
      setPartialResume(undefined);
      setSelection({ epoch, ids: [] });
    }
  }

  const failed = routines.filter(row => row.pauseResult === 'failed').length;

  return <section className="assistants-emergency" data-paused={paused} aria-label={t('emergencyPause')} aria-busy={action.busy}>
    <div className="assistants-console-line">
      <div>
        <strong className="assistants-emergency-status"><PanelIcon name={paused ? 'alert' : 'aperture'} />
          {paused ? t('emergencyPauseOn') : t('autonomyActive')}</strong>
        {paused && <p className="assistants-hint">{t('manualChatsStillWork')}</p>}
      </div>
      {paused ? <button className="assistants-button" type="button" disabled={action.busy}
        onClick={() => void setPause(false)}>{t('liftPause')}</button>
        : <button className="assistants-button assistants-emergency-button" type="button" disabled={action.busy}
          aria-expanded={confirming} aria-controls={confirmId} onClick={() => {
            setStopRunning(true);
            setConfirming(true);
          }}>{t('emergencyPause')}</button>}
    </div>
    {paused && pausedAt !== null && <p className="assistants-hint">
      {t('pausedSince')} <time dateTime={new Date(pausedAt).toISOString()}>{fullTime(pausedAt, locale)}</time>
      {' · '}{t(pluralKey(locale, unresumedCount, { one: 'unresumedCountOne', few: 'unresumedCountFew', many: 'unresumedCountMany' }), { count: unresumedCount })}
    </p>}
    {paused && <p role="status">{t('newLaunchesPaused')}</p>}
    {liveChecking && <p role="status">{t('activeCountChecking')}</p>}
    {!liveChecking && (liveFailed || countUnavailable) && <p role="status">{t('activeCountUnavailable')}</p>}
    {pendingFailures.length > 0 && <div className="assistants-console-line">
      <p role="status">{t('unconfirmedThreadStops')} · {pendingFailures.length}</p>
      <ul className="assistants-console-list">
        {pendingFailures.map((failure, index) => <li key={(failure.threadId ?? 'none') + ':' + index}>{stopFailureLabel(failure, locale)}</li>)}
      </ul>
      {paused && <button className="assistants-button" type="button" disabled={action.busy}
        onClick={() => void action.run(`pause-retry:${revision}`,
          id => rpc.call('pauseSet', todayInputs.pause(revision, id, true, true)))}>{t('retryStop')}</button>}
      <button className="assistants-button assistants-quiet" type="button" disabled={action.busy}
        onClick={() => {
          const input = pauseAckInput(liveSnapshot ?? snapshot);
          if (!input) {
            void refetch();
            return;
          }
          void action.run(`pause-ack:${revision}:${input.expectedStopFailuresRevision}`,
            async () => {
              const result = await rpc.call('pauseAckStopFailures', input);
              if (!result.ok && result.code === 'CONFLICT') {
                await refetch();
                await live.refetch();
              }
              return result;
            });
        }}>{t('ackStopFailures')}</button>
    </div>}
    {pendingFailures.length > 0 && snapshot.stopFailuresRevision === undefined &&
      <p role="alert">{t('refreshStopFailures')} <button type="button" className="assistants-button" onClick={() => void refetch()}>{t('retry')}</button></p>}
    {paused && unresumedCount > 0 && <p>{t('pausedRoutinesWaiting')}</p>}
    {paused && failed > 0 && <div className="assistants-console-line">
      <p role="status">{t('pauseRoutinesFailed', { count: failed })}</p>
      <button className="assistants-button" type="button" disabled={action.busy}
        onClick={() => void setPause(true)}>{t('retryPause')}</button>
    </div>}
    <div id={confirmId} hidden={!confirming || paused}>
      <p>{t('pauseDescription')}</p>
      <label className="assistants-console-check">
        <input type="checkbox" checked={stopRunning} disabled={action.busy} onChange={e => setStopRunning(e.target.checked)} />
        {t('stopActiveThreads')}{liveChecking ? ` · ${t('activeCountChecking')}`
          : liveFailed || (liveOk && liveSnapshot?.activeCountUnavailable) ? ` · ${t('stopAttemptHint')}`
          : liveSnapshot ? ` (${liveSnapshot.activeAutonomousCount})` : ''}
      </label>
      <div className="assistants-console-actions">
        <button type="button" className="assistants-button assistants-emergency-button" disabled={action.busy}
          onClick={() => void setPause(true)}>{t('activateEmergencyPause')}</button>
        <button type="button" className="assistants-button assistants-quiet" disabled={action.busy}
          onClick={() => setConfirming(false)}>{t('cancel')}</button>
      </div>
    </div>
    {partialResume && <p role="status" className="assistants-hint">{t('resumePartialProgress', partialResume)}</p>}
    {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
    {pauseResult && pauseResult.epoch === epoch && pauseResult.paused === paused && <p role="status">
      {paused ? t('threadsStopped', { count: pauseResult.stoppedCount }) : t('pauseLifted')}
      {!!pauseResult.stopFailures.length && t(pluralKey(locale, pauseResult.stopFailures.length, { one: 'stopUnconfirmedOne', few: 'stopUnconfirmedFew', many: 'stopUnconfirmedMany' }), { count: pauseResult.stopFailures.length })}
    </p>}
    {pending.length > 0 && <details className="assistants-emergency-routines">
      <summary>{t(pluralKey(locale, unresumedCount, { one: 'routinesAfterPauseOne', few: 'routinesAfterPauseFew', many: 'routinesAfterPauseMany' }), { count: unresumedCount })}</summary>
      {paused && <p className="assistants-hint">{t('liftPauseBeforeResuming')}</p>}
      <ul className="assistants-console-list">
        {pending.map(row => <li key={row.routineId}>
          <label className="assistants-console-check">
            {eligible.has(row.routineId) && <input type="checkbox" checked={selected.includes(row.routineId)}
              disabled={action.busy} onChange={e => {
                setSelection({ epoch, ids: e.target.checked ? [...selected, row.routineId] : selected.filter(id => id !== row.routineId) });
              }} />}
            <span>{names.get(row.routineId)} <small>{t(pauseStates[row.pauseResult])}</small></span>
          </label>
        </li>)}
      </ul>
      <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-quiet" disabled={action.busy || eligible.size === 0}
          onClick={() => setSelection({ epoch, ids: [...eligible] })}>{t('selectAllEligible')}</button>
        <button type="button" className="assistants-button assistants-quiet" disabled={action.busy || selected.length === 0}
          onClick={() => setSelection({ epoch, ids: [] })}>{t('clearSelection')}</button>
      </div>
      <button type="button" className="assistants-button" disabled={paused || action.busy || selected.length === 0}
        onClick={() => void resume()}>{t('resumeSelected')}{selected.length ? ` (${selected.length})` : ''}</button>
    </details>}
    {resumed?.epoch === epoch && <ul className="assistants-console-list assistants-emergency-routines" aria-live="polite">
      {resumed.items.map(row => <li key={row.routineId}>{names.get(row.routineId) ?? row.routineId} · {t(resumeStates[row.status])}</li>)}
    </ul>}
  </section>;
}
