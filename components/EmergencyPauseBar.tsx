import { useId, useState } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type TodaySnapshot } from '../rpc.ts';
import { fullTime, todayInputs } from '../ui-logic.ts';
import { PanelIcon } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';

const resumeStates: Record<RpcData<'pauseResumeRoutines'>['items'][number]['status'], string> = {
  resumed: 'Возобновлена', already_resumed: 'Уже возобновлена', ineligible: 'Не готова к возобновлению',
  changed: 'Привязка или расписание изменились', archived: 'Помощник в архиве',
  missing: 'Рутина недоступна', failed: 'Не удалось возобновить',
};
const pauseStates = {
  pending: 'Пауза применяется', paused: 'Готова к возобновлению', already_paused: 'Была на паузе',
  failed: 'Не удалось приостановить', missing: 'Рутина недоступна',
};

export function EmergencyPauseBar({ snapshot, refetch }: {
  snapshot: TodaySnapshot['pause']; refetch(): Promise<void>;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const confirmId = useId();
  const { epoch, revision, paused, pausedAt, unresumedCount, routines } = snapshot;
  const [confirming, setConfirming] = useState(false);
  const live = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pauseGet', input: {}, enabled: confirming && !paused });
  const [stopRunning, setStopRunning] = useState(true);
  const [selection, setSelection] = useState<{ epoch: number; ids: string[] }>({ epoch, ids: [] });
  const [pauseResult, setPauseResult] = useState<RpcData<'pauseSet'>>();
  const [resumed, setResumed] = useState<RpcData<'pauseResumeRoutines'>>();
  const action = useTodayAction(refetch);
  const pending = routines.filter(row => row.wasEnabled && row.resumedAt === null || row.pauseResult === 'failed' || row.pauseResult === 'missing');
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
    const result = await action.run(JSON.stringify([epoch, selected]),
      id => rpc.call('pauseResumeRoutines', todayInputs.resume(epoch, id, selected)));
    if (result) {
      setResumed(result);
      setSelection({ epoch, ids: [] });
    }
  }

  const failed = routines.filter(row => row.pauseResult === 'failed').length;

  return <section className="assistants-emergency" data-paused={paused} aria-label="Стоп-кран" aria-busy={action.busy}>
    <div className="assistants-console-line">
      <div>
        <strong className="assistants-emergency-status"><PanelIcon name={paused ? 'alert' : 'aperture'} />
          {paused ? 'Стоп-кран включён' : 'Автономность активна'}</strong>
        {paused && <p className="assistants-hint">Ручные чаты с помощниками продолжают работать.</p>}
      </div>
      {paused ? <button className="assistants-button" type="button" disabled={action.busy}
        onClick={() => void setPause(false)}>Снять паузу</button>
        : <button className="assistants-button assistants-emergency-button" type="button" disabled={action.busy}
          aria-expanded={confirming} aria-controls={confirmId} onClick={() => {
            setStopRunning(true);
            setConfirming(true);
          }}>Стоп-кран</button>}
    </div>
    {paused && pausedAt !== null && <p className="assistants-hint">
      Пауза с <time dateTime={new Date(pausedAt).toISOString()}>{fullTime(pausedAt)}</time>
      {' · Не возобновлено рутин: '}{unresumedCount}
    </p>}
    {paused && failed > 0 && <div className="assistants-console-line">
      <p role="status">Не удалось приостановить следующие рутины ({failed}).</p>
      <button className="assistants-button" type="button" disabled={action.busy}
        onClick={() => void setPause(true)}>Повторить остановку</button>
    </div>}
    <div id={confirmId} hidden={!confirming || paused}>
      <p>Автономные запуски и одобрения будут остановлены, управляемые рутины встанут на паузу.</p>
      <label className="assistants-console-check">
        <input type="checkbox" checked={stopRunning} disabled={action.busy} onChange={e => setStopRunning(e.target.checked)} />
        Остановить идущие автономные треды{live.data?.ok && ` (${live.data.data.activeAutonomousCount})`}
      </label>
      <div className="assistants-console-actions">
        <button type="button" className="assistants-button assistants-emergency-button" disabled={action.busy}
          onClick={() => void setPause(true)}>Включить стоп-кран</button>
        <button type="button" className="assistants-button assistants-quiet" disabled={action.busy}
          onClick={() => setConfirming(false)}>Отмена</button>
      </div>
    </div>
    {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
    {pauseResult && pauseResult.epoch === epoch && pauseResult.paused === paused && <p role="status">
      {paused ? `Остановлено тредов: ${pauseResult.stoppedCount}.` : 'Пауза снята. Рутина возобновится после вашего выбора.'}
      {!!pauseResult.stopFailures.length && ` Не удалось подтвердить остановку: ${pauseResult.stopFailures.length}.`}
    </p>}
    {pending.length > 0 && <details className="assistants-emergency-routines">
      <summary>Рутины после паузы ({unresumedCount})</summary>
      {paused && <p className="assistants-hint">Чтобы возобновить выбранные рутины, сначала снимите общую паузу.</p>}
      <ul className="assistants-console-list">
        {pending.map(row => <li key={row.routineId}>
          <label className="assistants-console-check">
            {eligible.has(row.routineId) && <input type="checkbox" checked={selected.includes(row.routineId)}
              disabled={action.busy || (!selected.includes(row.routineId) && selected.length >= 50)} onChange={e => {
                setSelection({ epoch, ids: e.target.checked ? [...selected, row.routineId] : selected.filter(id => id !== row.routineId) });
              }} />}
            <span>{names.get(row.routineId)} <small>{pauseStates[row.pauseResult]}</small></span>
          </label>
        </li>)}
      </ul>
      <button type="button" className="assistants-button" disabled={paused || action.busy || selected.length === 0}
        onClick={() => void resume()}>Возобновить выбранные{selected.length ? ` (${selected.length})` : ''}</button>
    </details>}
    {resumed?.epoch === epoch && <ul className="assistants-console-list assistants-emergency-routines" aria-live="polite">
      {resumed.items.map(row => <li key={row.routineId}>{names.get(row.routineId) ?? row.routineId} · {resumeStates[row.status]}</li>)}
    </ul>}
  </section>;
}
