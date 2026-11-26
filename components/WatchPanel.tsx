import { useEffect, useId, useRef, useState } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import {
  assistantsRpc, type DryReport, type RpcFailure, type RunView, type WatchTarget, type WatchView,
} from '../rpc.ts';
import { automationUrl, awaitingRunHistory, runDuration, runOutcome, watchRuns, watchSchedule, watchTime } from '../ui-logic.ts';
import { useVisiblePolling } from '../use-visible-polling.ts';
import { PanelIcon } from './PanelUi.tsx';
import { WatchTargets } from './WatchTargets.tsx';

const matchLabels = {
  'target-thread': 'Чат указан получателем',
  'watch-env': 'Сценарий отправляет в этот чат',
  manual: 'Выбор вручную',
};

const problemLabels = {
  missing: 'Automation не найдена',
  invalid: 'Привязка или запись повреждена',
  unavailable: 'Automations недоступен',
  incompatible: 'Несовместимая версия Automations',
};

export function AutomationLink({ target }: { target: WatchTarget }) {
  return <a className="assistants-watch-link" href={automationUrl(target)}>Открыть в Automations</a>;
}

type ReadyWatch = Extract<WatchView, { state: 'ready' }>;
type DryDisplay =
  | { state: 'running'; pollError?: boolean }
  | { state: 'done'; report: Omit<DryReport, 'alerts'> & { alerts: (DryReport['alerts'][number] & { importance?: 'normal' | 'urgent' })[] } }
  | { state: 'failed'; message: string };
type DryState = { revision: number } & DryDisplay & ({ state: 'running'; jobId: string } | { state: 'done' | 'failed' });

function RunStatus({ run }: { run: RunView }) {
  return <span className="assistants-watch-outcome" data-tone={run.outcome}>
    <span className="assistants-watch-mark" aria-hidden="true">
      {run.outcome === 'error' ? '!' : <PanelIcon name="aperture" size={12} />}
    </span>
    {runOutcome(run)}
  </span>;
}

function RunHistory({ view, timezone }: { view: ReadyWatch; timezone: string }) {
  return (
    <section className="assistants-watch-section">
      <h3>Последние прогоны</h3>
      {view.historyState === 'unavailable' && <p className="assistants-hint" role="status">История прогонов недоступна.</p>}
      {view.runs.length === 0 ? (view.historyState === 'ready' && <p className="assistants-hint">История пока пуста.</p>) : (
        <RunTable runs={view.runs.slice(0, 10)} timezone={timezone} />
      )}
    </section>
  );
}

export function RunTable({ runs, timezone }: { runs: RunView[]; timezone: string }) {
  return <div className="assistants-watch-table">
    <table aria-label="Последние прогоны">
      <thead><tr><th scope="col">Время</th><th scope="col">Запуск</th><th scope="col">Исход</th><th scope="col">Длительность</th></tr></thead>
      <tbody>{runs.map(run => (
        <tr key={run.id}>
          <td>{watchTime(run.finishedAt ?? run.startedAt, timezone)}</td>
          <td>{run.trigger === 'manual' ? 'Вручную' : 'По расписанию'}</td>
          <td>{(run.outcome === 'error' || run.outcome === 'skipped') && run.summary ? (
            <details><summary aria-label={`${runOutcome(run)} · показать причину`}><RunStatus run={run} /></summary><p>{run.summary}</p></details>
          ) : <RunStatus run={run} />}</td>
          <td>{runDuration(run)}</td>
        </tr>
      ))}</tbody>
    </table>
  </div>;
}

export function DryRunReport({ dry, timezone, id }: { dry?: DryDisplay; timezone: string; id: string }) {
  if (!dry) return null;
  return (
    <section id={id} className="assistants-watch-section assistants-dry-report" aria-label="Отчёт тестового прогона" tabIndex={-1}>
      <h3>Отчёт тестового прогона</h3>
      {dry.state === 'running' && <p role="status" aria-busy="true">
        {dry.pollError ? 'Ожидаем отчёт. Связь прервалась, повторяем запрос.' : 'Тестовый прогон выполняется…'}
      </p>}
      {dry.state === 'failed' && <p className="assistants-error" role="alert">{dry.message}</p>}
      {dry.state === 'done' && (
        <>
          <p role="status">{dry.report.baseline === 'missing' ? 'Рабочий запуск создаст первый снимок' :
            dry.report.wouldNotify ? `Было бы отправлено: ${dry.report.alerts.length}` : 'Уведомлений не будет'}</p>
          <p className="assistants-hint">{watchTime(Date.parse(dry.report.checkedAt), timezone)}</p>
          {dry.report.alerts.length > 0 && <ul>{dry.report.alerts.map((alert, index) => (
            <li key={`${alert.kind}:${alert.url}:${index}`}>
              <a className="assistants-watch-link" href={alert.url} target="_blank" rel="noreferrer">{alert.text}</a>
              {alert.importance === 'urgent' && ' · Срочно'}
            </li>
          ))}</ul>}
        </>
      )}
    </section>
  );
}

export function WatchPanel({ id, onBadgeChange, embedded = false }: { id: string; onBadgeChange(): void; embedded?: boolean }) {
  const rpc = useRpc<typeof assistantsRpc>();
  const dryReportId = useId();
  const [view, setView] = useState<WatchView>();
  const [projectId, setProjectId] = useState('');
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [mutating, setMutating] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [runAck, setRunAck] = useState<{ revision: number; run: RunView }>();
  const [dry, setDry] = useState<DryState>();
  const working = useRef(false);
  const runRequest = useRef<{ revision: number; requestId: string }>(undefined);
  const dryRequest = useRef<{ revision: number; requestId: string }>(undefined);
  const ready = view?.state === 'ready' ? view : undefined;
  const searching = view?.state === 'unbound' && view.hasThread;
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {}, enabled: !!view && (searching || !!view.target) });
  const candidates = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'watchCandidates', input: { id, ...(projectId ? { projectId } : {}) }, enabled: searching,
  });
  const projectName = (id: string) => catalog.data?.projects.find(project => project.id === id)?.name ?? id;
  const found = candidates.data?.ok ? candidates.data.data : undefined;
  const candidateError = candidates.error ? 'Не удалось загрузить подходящие Automation.' : (candidates.data?.ok === false ? candidates.data.message : '');
  const { lastCompleted, running } = ready ? watchRuns(ready) : { lastCompleted: null, running: undefined };
  const activeRun = running ?? (ready && runAck?.revision === ready.revision ? runAck.run : undefined);
  const currentDry = ready && dry?.revision === ready.revision ? dry : undefined;
  const dryJobId = currentDry?.state === 'running' ? currentDry.jobId : undefined;
  const revision = view?.revision;
  const badgesKey = ready ? `${ready.revision}:${ready.enabled}:${lastCompleted?.outcome === 'error'}` : view?.state;

  useEffect(() => {
    if (badgesKey !== undefined) onBadgeChange();
  }, [badgesKey, onBadgeChange]);

  function refresh() {
    setRefreshKey(key => key + 1);
  }

  useVisiblePolling({
    enabled: !mutating,
    interval: activeRun || dryJobId ? 2000 : 30_000,
    refreshKey,
    read: async signal => {
      try {
        const result = await rpc.call('watchGet', { id });
        if (signal.aborted) return;
        if (!result.ok) {
          setReadError(result.message);
          return;
        }
        const next = result.data;
        setView(next);
        setReadError('');
        setRunAck(ack => ack && awaitingRunHistory(next, ack) ? ack : undefined);
      } catch {
        if (!signal.aborted) setReadError('Не удалось загрузить наблюдение.');
      }
    },
  });

  useVisiblePolling({
    enabled: dryJobId !== undefined,
    interval: 2000,
    refreshKey: dryJobId ?? '',
    read: async signal => {
      if (!dryJobId || revision === undefined) return;
      try {
        const result = await rpc.call('watchDryRunResult', { id, expectedRevision: revision, jobId: dryJobId });
        if (signal.aborted) return;
        if (!result.ok) {
          if (result.code === 'CONFLICT' || result.code === 'TARGET_CHANGED') refresh();
          setDry({ revision, state: 'failed', message: result.message });
        } else if (result.data.state === 'running') {
          setDry({ revision, state: 'running', jobId: dryJobId });
        } else {
          setDry({ revision, ...result.data });
        }
      } catch {
        if (!signal.aborted) setDry({ revision, state: 'running', jobId: dryJobId, pollError: true });
      }
    },
  });

  async function mutate(operation: () => Promise<RpcFailure | void>, dryOnly = false) {
    if (working.current) return;
    working.current = true;
    setMutating(true);
    if (!dryOnly) setActionError('');
    try {
      const issue = await operation();
      if (issue && !dryOnly) setActionError(issue.message);
    } catch {
      if (dryOnly && revision !== undefined) setDry({ revision, state: 'failed', message: 'Не удалось запустить тест. Повторите запрос.' });
      else setActionError('Не удалось подтвердить действие. Повторите запрос.');
    } finally {
      working.current = false;
      setMutating(false);
      refresh();
      if (!dryOnly) onBadgeChange();
    }
  }

  function bind(target: WatchTarget | null) {
    if (revision === undefined) return;
    void mutate(async () => {
      const result = await rpc.call('watchSetBinding', { id, expectedRevision: revision, target });
      if (!result.ok) return result;
      setDry(undefined);
      setRunAck(undefined);
      setProjectId('');
    });
  }

  function toggle(view: ReadyWatch) {
    void mutate(async () => {
      const result = await rpc.call('watchSetEnabled', {
        id, expectedRevision: view.revision, enabled: !view.enabled, expectedEnabled: view.enabled,
      });
      if (!result.ok) return result;
    });
  }

  function startRun(view: ReadyWatch) {
    void mutate(async () => {
      if (runRequest.current?.revision !== view.revision) {
        runRequest.current = { revision: view.revision, requestId: crypto.randomUUID() };
      }
      const result = await rpc.call('watchRunNow', {
        id, expectedRevision: view.revision, requestId: runRequest.current.requestId,
      });
      if (!result.ok) {
        return result;
      }
      runRequest.current = undefined;
      if (result.data.run.status === 'running') setRunAck({ revision: view.revision, run: result.data.run });
    });
  }

  function startDryRun(view: ReadyWatch) {
    void mutate(async () => {
      setDry(undefined);
      if (dryRequest.current?.revision !== view.revision) {
        dryRequest.current = { revision: view.revision, requestId: crypto.randomUUID() };
      }
      const result = await rpc.call('watchDryRun', {
        id, expectedRevision: view.revision, requestId: dryRequest.current.requestId,
      });
      if (result.ok || !result.retryable) dryRequest.current = undefined;
      setDry(result.ok ? { revision: view.revision, state: 'running', jobId: result.data.jobId } :
        { revision: view.revision, state: 'failed', message: result.message });
    }, true);
  }

  const timezone = ready?.trigger.triggerType === 'schedule' ? ready.trigger.timezone : 'UTC';
  const unbind = <button type="button" className="assistants-button" disabled={mutating} onClick={() => bind(null)}>Отвязать</button>;

  return (
    <div className={embedded ? undefined : 'assistants-main-scroll'}>
      <div className="assistants-watch" aria-busy={!view && !readError || undefined}>
        {readError && <div className="assistants-actions">
          <p className="assistants-error" role="alert">{readError}</p>
          <button type="button" className="assistants-button" onClick={refresh}>Повторить</button>
        </div>}
        {!view && !readError && <>
          <p role="status">Загрузка наблюдения…</p>
          <div className="assistants-skeletons" aria-hidden="true"><span /><span /></div>
        </>}
        {actionError && <p className="assistants-error" role="alert">{actionError}</p>}
        {view?.state === 'unbound' && !view.hasThread && (
          <section className="assistants-watch-section">
            <h3>У помощника пока нет чата</h3>
            <p>Отправьте первое сообщение, чтобы привязать наблюдение.</p>
          </section>
        )}
        {searching && (
          <section className="assistants-watch-section">
            <h3>Наблюдение не привязано</h3>
            <label className="assistants-field">Проект Automation
              <select className="assistants-control" value={projectId} disabled={mutating}
                onChange={event => { setProjectId(event.target.value); setActionError(''); }}>
                <option value="">Подходящие для этого чата</option>
                {catalog.data?.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
            {catalog.error && <div className="assistants-actions">
              <p className="assistants-error" role="alert">Не удалось загрузить проекты.</p>
              <button type="button" className="assistants-button" onClick={() => void catalog.refetch()}>Повторить загрузку проектов</button>
            </div>}
            {!found && !candidateError && <p role="status">Поиск Automation…</p>}
            {candidateError && <div className="assistants-actions">
              <p className="assistants-error" role="alert">{candidateError}</p>
              <button type="button" className="assistants-button" onClick={() => void candidates.refetch()}>Повторить поиск</button>
            </div>}
            {found?.partial && <p className="assistants-hint">Часть результатов поиска недоступна.</p>}
            {found?.items.length === 0 && <p>{projectId ? 'В проекте нет подходящих Automation.' : 'Совпадений нет. Выберите проект для ручного поиска.'}</p>}
            {found && <ul className="assistants-watch-candidates">{found.items.map(({ target, name, enabled, match, updatedAt }) => (
              <li key={automationUrl(target)}>
                <div><strong>{name}</strong>
                  <p className="assistants-hint">{projectName(target.projectId)} · {matchLabels[match]} · {enabled ? 'Активно' : 'На паузе'}</p>
                  <p className="assistants-hint">{updatedAt === undefined ? 'Время недоступно' : `Обновлено ${watchTime(updatedAt)}`}</p>
                </div>
                <button type="button" className="assistants-button" aria-label={`Привязать ${name}`} disabled={mutating || candidates.isFetching}
                  onClick={() => bind(target)}>Привязать</button>
              </li>
            ))}</ul>}
          </section>
        )}
        {view && view.state !== 'ready' && view.state !== 'unbound' && (
          <section className="assistants-watch-section">
            <h3>{problemLabels[view.state]}</h3>
            <p>{view.message}</p>
            {view.target && <p className="assistants-hint">{projectName(view.target.projectId)} · {view.target.automationId}</p>}
            <div className="assistants-actions">
              <button type="button" className="assistants-button" disabled={mutating} onClick={refresh}>Повторить</button>
              {unbind}
              {view.target && <AutomationLink target={view.target} />}
            </div>
          </section>
        )}
        {ready && (
          <>
            <section className="assistants-watch-identity assistants-optical">
              <div className="assistants-watch-mark" aria-hidden="true"><PanelIcon name="aperture" size={20} /></div>
              <div>
                <h3 className="assistants-page-title">{ready.name}</h3>
                <p className="assistants-hint">{ready.target && projectName(ready.target.projectId)}</p>
                <p className="assistants-watch-state" data-tone={ready.enabled ? undefined : 'paused'}>
                  {!ready.enabled && <span aria-hidden="true">Ⅱ </span>}{ready.enabled ? 'Расписание активно' : 'Расписание на паузе'}
                </p>
              </div>
              {ready.target && <AutomationLink target={ready.target} />}
            </section>
            <dl className="assistants-watch-meta">
              <div><dt>Расписание</dt><dd>{watchSchedule(ready.trigger)}</dd></div>
              <div><dt>Машина исполнения</dt><dd>{ready.host.label}</dd></div>
              <div><dt>Следующий запуск</dt><dd>{ready.nextRunAt === null ? 'Не назначен' : watchTime(ready.nextRunAt, timezone)}</dd></div>
            </dl>
            <section className="assistants-watch-section">
              <h3>Последняя проверка</h3>
              <div className="assistants-watch-result" aria-live="polite">
                {lastCompleted ? <>
                  <RunStatus run={lastCompleted} />
                  <p className="assistants-hint">{watchTime(lastCompleted.finishedAt ?? lastCompleted.startedAt, timezone)}</p>
                  {lastCompleted.outcome === 'error' && lastCompleted.summary && <p>{lastCompleted.summary}</p>}
                </> : <p>{ready.historyState === 'unavailable' ? 'Последний исход недоступен' : 'Проверок ещё не было'}</p>}
                {activeRun && <div className="assistants-actions"><RunStatus run={activeRun} />
                  <span className="assistants-hint">{watchTime(activeRun.startedAt, timezone)}</span></div>}
              </div>
              <div className="assistants-actions">
                <button type="button" className="assistants-button" disabled={mutating || !ready.capabilities.control}
                  onClick={() => toggle(ready)}>{ready.enabled ? 'Пауза' : 'Возобновить'}</button>
                <button type="button" className="assistants-button assistants-primary" disabled={mutating || !!activeRun || !ready.capabilities.control}
                  onClick={() => startRun(ready)}>Запустить сейчас</button>
                <button type="button" className="assistants-button" disabled={mutating || !!dryJobId || !ready.capabilities.dryRun}
                  aria-controls={currentDry ? dryReportId : undefined} onClick={() => startDryRun(ready)}>Тестовый прогон</button>
                {currentDry && <button type="button" className="assistants-button assistants-quiet" onClick={() => {
                  const report = document.getElementById(dryReportId);
                  report?.focus();
                }}>К отчёту</button>}
              </div>
              {!ready.enabled && <p className="assistants-hint">Это разовая проверка. Расписание останется на паузе.</p>}
              {!ready.capabilities.configRead && ready.capabilityReason && <p className="assistants-hint">{ready.capabilityReason}</p>}
              {!ready.capabilities.inboxDelivery && ready.inboxDeliveryReason && <p className="assistants-hint">{ready.inboxDeliveryReason}</p>}
            </section>
            <RunHistory view={ready} timezone={timezone} />
            {ready.capabilities.configRead && (
              <WatchTargets key={ready.revision} id={id} revision={ready.revision} canWrite={ready.capabilities.configWrite}
                reason={ready.capabilityReason} busy={mutating} onRefresh={refresh} />
            )}
            <DryRunReport dry={currentDry} timezone={timezone} id={dryReportId} />
            <div className="assistants-watch-binding">{unbind}</div>
          </>
        )}
      </div>
    </div>
  );
}
