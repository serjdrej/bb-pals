import { useLocale } from './LocaleContext.tsx';
import { useEffect, useId, useRef, useState } from 'react';
import { experimental_useRpcQuery, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import {
  assistantsRpc, type DryReport, type RpcFailure, type RunView, type WatchTarget, type WatchView,
} from '../rpc.ts';
import { automationUrl, awaitingRunHistory, runDuration, runOutcome, watchRuns, watchSchedule, watchTime } from '../ui-logic.ts';
import { useVisiblePolling } from '../use-visible-polling.ts';
import { PanelIcon } from './PanelUi.tsx';
import { WatchTargets } from './WatchTargets.tsx';

const matchLabels = {
  'target-thread': 'automationDirectMatch',
  'watch-env': 'automationScriptMatch',
  manual: 'manualSelection',
} as const;

const problemLabels = {
  missing: 'automationNotFound',
  invalid: 'automationBindingInvalid',
  unavailable: 'automationsUnavailable',
  incompatible: 'automationsIncompatible',
} as const;

export function AutomationLink({ target }: { target: WatchTarget }) {
  const { t } = useLocale();
  return <a className="assistants-watch-link" href={automationUrl(target)}>{t('openInAutomations')}</a>;
}

type ReadyWatch = Extract<WatchView, { state: 'ready' }>;
type DryDisplay =
  | { state: 'running'; pollError?: boolean }
  | { state: 'done'; report: Omit<DryReport, 'alerts'> & { alerts: (DryReport['alerts'][number] & { importance?: 'normal' | 'urgent' })[] } }
  | { state: 'failed'; message: string };
type DryState = { revision: number } & DryDisplay & ({ state: 'running'; jobId: string } | { state: 'done' | 'failed' });

function RunStatus({ run }: { run: RunView }) {
  const { locale } = useLocale();
  return <span className="assistants-watch-outcome" data-tone={run.outcome}>
    <span className="assistants-watch-mark" aria-hidden="true">
      {run.outcome === 'error' ? '!' : <PanelIcon name="aperture" size={12} />}
    </span>
    {runOutcome(run, locale)}
  </span>;
}

function RunHistory({ view, timezone }: { view: ReadyWatch; timezone: string }) {
  const { t } = useLocale();
  return (
    <section className="assistants-watch-section">
      <h3>{t('recentRuns')}</h3>
      {view.historyState === 'unavailable' && <p className="assistants-hint" role="status">{t('runHistoryUnavailable')}</p>}
      {view.runs.length === 0 ? (view.historyState === 'ready' && <p className="assistants-hint">{t('runHistoryEmpty')}</p>) : (
        <RunTable runs={view.runs.slice(0, 10)} timezone={timezone} />
      )}
    </section>
  );
}

export function RunTable({ runs, timezone }: { runs: RunView[]; timezone: string }) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  return <div className="assistants-watch-table">
    <table aria-label={t('recentRuns')}>
      <thead><tr><th scope="col">{t('time')}</th><th scope="col">{t('launch')}</th><th scope="col">{t('outcome')}</th><th scope="col">{t('duration')}</th></tr></thead>
      <tbody>{runs.map(run => (
        <tr key={run.id}>
          <td>{watchTime(run.finishedAt ?? run.startedAt, timezone, locale)}</td>
          <td>{run.trigger === 'manual' ? t('manually') : t('onSchedule')}</td>
          <td>
            {(run.outcome === 'error' || run.outcome === 'skipped') && run.summary ? (
              <details><summary aria-label={t('runOutcomeShowReason', { outcome: runOutcome(run, locale) })}><RunStatus run={run} /></summary><p>{run.summary}</p></details>
            ) : <RunStatus run={run} />}
            {run.outcome === 'error' && run.errorDetail && <p className="assistants-hint">{run.errorDetail}</p>}
            {run.runThreadId && <button type="button" className="assistants-button assistants-quiet"
              onClick={() => navigate.toThread(run.runThreadId!)}>{t('openThread')}</button>}
          </td>
          <td>{runDuration(run, locale)}</td>
        </tr>
      ))}</tbody>
    </table>
  </div>;
}

export function DryRunReport({ dry, timezone, id }: { dry?: DryDisplay; timezone: string; id: string }) {
  const { locale, t } = useLocale();
  if (!dry) return null;
  return (
    <section id={id} className="assistants-watch-section assistants-dry-report" aria-label={t('dryRunReport')} tabIndex={-1}>
      <h3>{t('dryRunReport')}</h3>
      {dry.state === 'running' && <p role="status" aria-busy="true">
        {dry.pollError ? t('dryRunReconnecting') : t('dryRunInProgress')}
      </p>}
      {dry.state === 'failed' && <p className="assistants-error" role="alert">{dry.message}</p>}
      {dry.state === 'done' && (
        <>
          <p role="status">{dry.report.baseline === 'missing' ? t('liveRunCreatesSnapshot') :
            dry.report.wouldNotify ? t('dryRunWouldSend', { count: dry.report.alerts.length }) : t('dryRunWouldNotSend')}</p>
          <p className="assistants-hint">{watchTime(Date.parse(dry.report.checkedAt), timezone, locale)}</p>
          {dry.report.alerts.length > 0 && <ul>{dry.report.alerts.map((alert, index) => (
            <li key={`${alert.kind}:${alert.url}:${index}`}>
              <a className="assistants-watch-link" href={alert.url} target="_blank" rel="noreferrer">{alert.text}</a>
              {alert.importance === 'urgent' && ' ' + t('urgentSuffix')}
            </li>
          ))}</ul>}
        </>
      )}
    </section>
  );
}

export function WatchPanel({ id, onBadgeChange, embedded = false }: { id: string; onBadgeChange(): void; embedded?: boolean }) {
  const { locale, t, rpcMessage } = useLocale();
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
  const candidateError = candidates.error ? t('matchingAutomationsLoadFailed') : (candidates.data?.ok === false ? rpcMessage(candidates.data) : '');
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
          setReadError(rpcMessage(result));
          return;
        }
        const next = result.data;
        setView(next);
        setReadError('');
        setRunAck(ack => ack && awaitingRunHistory(next, ack) ? ack : undefined);
      } catch {
        if (!signal.aborted) setReadError(t('watchLoadFailed'));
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
          setDry({ revision, state: 'failed', message: rpcMessage(result) });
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
      if (issue && !dryOnly) setActionError(rpcMessage(issue));
    } catch {
      if (dryOnly && revision !== undefined) setDry({ revision, state: 'failed', message: t('dryRunStartFailed') });
      else setActionError(t('watchActionUnconfirmed'));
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
        { revision: view.revision, state: 'failed', message: rpcMessage(result) });
    }, true);
  }

  const timezone = ready?.trigger.triggerType === 'schedule' ? ready.trigger.timezone : 'UTC';
  const unbind = <button type="button" className="assistants-button" disabled={mutating} onClick={() => bind(null)}>{t('unlink')}</button>;

  return (
    <div className={embedded ? undefined : 'assistants-main-scroll'}>
      <div className="assistants-watch" aria-busy={!view && !readError || undefined}>
        {readError && <div className="assistants-actions">
          <p className="assistants-error" role="alert">{readError}</p>
          <button type="button" className="assistants-button" onClick={refresh}>{t('retry')}</button>
        </div>}
        {!view && !readError && <>
          <p role="status">{t('loadingWatch')}</p>
          <div className="assistants-skeletons" aria-hidden="true"><span /><span /></div>
        </>}
        {actionError && <p className="assistants-error" role="alert">{actionError}</p>}
        {view?.state === 'unbound' && !view.hasThread && (
          <section className="assistants-watch-section">
            <h3>{t('noPalChat')}</h3>
            <p>{t('sendFirstMessageToLinkWatch')}</p>
          </section>
        )}
        {searching && (
          <section className="assistants-watch-section">
            <h3>{t('watchNotLinked')}</h3>
            <label className="assistants-field">{t('automationProject')}
              <select className="assistants-control" value={projectId} disabled={mutating}
                onChange={event => { setProjectId(event.target.value); setActionError(''); }}>
                <option value="">{t('automationsMatchingChat')}</option>
                {catalog.data?.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
            {catalog.error && <div className="assistants-actions">
              <p className="assistants-error" role="alert">{t('projectsLoadFailed')}</p>
              <button type="button" className="assistants-button" onClick={() => void catalog.refetch()}>{t('retryLoadProjects')}</button>
            </div>}
            {!found && !candidateError && <p role="status">{t('searchingAutomations')}</p>}
            {candidateError && <div className="assistants-actions">
              <p className="assistants-error" role="alert">{candidateError}</p>
              <button type="button" className="assistants-button" onClick={() => void candidates.refetch()}>{t('retrySearch')}</button>
            </div>}
            {found?.partial && <p className="assistants-hint">{t('searchResultsUnavailable')}</p>}
            {found?.items.length === 0 && <p>{projectId ? t('noProjectAutomationMatches') : t('chooseProjectToSearch')}</p>}
            {found && <ul className="assistants-watch-candidates">{found.items.map(({ target, name, enabled, match, updatedAt }) => (
              <li key={automationUrl(target)}>
                <div><strong>{name}</strong>
                  <p className="assistants-hint">{projectName(target.projectId)} · {t(matchLabels[match])} · {enabled ? t('activeState') : t('paused')}</p>
                  <p className="assistants-hint">{updatedAt === undefined ? t('timeUnavailable') : t('automationUpdatedAt', { time: watchTime(updatedAt, 'UTC', locale) })}</p>
                </div>
                <button type="button" className="assistants-button" aria-label={t('linkAutomationNamed', { name })} disabled={mutating || candidates.isFetching}
                  onClick={() => bind(target)}>{t('link')}</button>
              </li>
            ))}</ul>}
          </section>
        )}
        {view && view.state !== 'ready' && view.state !== 'unbound' && (
          <section className="assistants-watch-section">
            <h3>{t(problemLabels[view.state])}</h3>
            <p>{view.message}</p>
            {view.target && <p className="assistants-hint">{projectName(view.target.projectId)} · {view.target.automationId}</p>}
            <div className="assistants-actions">
              <button type="button" className="assistants-button" disabled={mutating} onClick={refresh}>{t('retry')}</button>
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
                  {!ready.enabled && <span aria-hidden="true">Ⅱ </span>}{ready.enabled ? t('scheduleActiveLabel') : t('schedulePausedLabel')}
                </p>
              </div>
              {ready.target && <AutomationLink target={ready.target} />}
            </section>
            <dl className="assistants-watch-meta">
              <div><dt>{t('schedule')}</dt><dd>{watchSchedule(ready.trigger, locale)}</dd></div>
              <div><dt>{t('executionHost')}</dt><dd>{ready.host.label}</dd></div>
              <div><dt>{t('nextRun')}</dt><dd>{ready.nextRunAt === null ? t('unassigned') : watchTime(ready.nextRunAt, timezone, locale)}</dd></div>
            </dl>
            <section className="assistants-watch-section">
              <h3>{t('lastCheck')}</h3>
              <div className="assistants-watch-result" aria-live="polite">
                {lastCompleted ? <>
                  <RunStatus run={lastCompleted} />
                  <p className="assistants-hint">{watchTime(lastCompleted.finishedAt ?? lastCompleted.startedAt, timezone, locale)}</p>
                  {lastCompleted.outcome === 'error' && lastCompleted.summary && <p>{lastCompleted.summary}</p>}
                </> : <p>{ready.historyState === 'unavailable' ? t('latestOutcomeUnavailable') : t('noChecksYet')}</p>}
                {activeRun && <div className="assistants-actions"><RunStatus run={activeRun} />
                  <span className="assistants-hint">{watchTime(activeRun.startedAt, timezone, locale)}</span></div>}
              </div>
              <div className="assistants-actions">
                <button type="button" className="assistants-button" disabled={mutating || !ready.capabilities.control}
                  onClick={() => toggle(ready)}>{ready.enabled ? t('pauseSchedule') : t('resumeAction')}</button>
                <button type="button" className="assistants-button assistants-primary" disabled={mutating || !!activeRun || !ready.capabilities.control}
                  onClick={() => startRun(ready)}>{t('runNow')}</button>
                <button type="button" className="assistants-button" disabled={mutating || !!dryJobId || !ready.capabilities.dryRun}
                  aria-controls={currentDry ? dryReportId : undefined} onClick={() => startDryRun(ready)}>{t('dryRun')}</button>
                {currentDry && <button type="button" className="assistants-button assistants-quiet" onClick={() => {
                  const report = document.getElementById(dryReportId);
                  report?.focus();
                }}>{t('goToReport')}</button>}
              </div>
              {!ready.enabled && <p className="assistants-hint">{t('oneOffCheckKeepsPaused')}</p>}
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
