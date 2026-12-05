import { useLocale } from './LocaleContext.tsx';
import { UrlLink, useBbNavigate } from '@get-bb/plugin-sdk/app';
import { type DryReport, type RunView, type WatchTarget } from '../rpc.ts';
import { runDuration, runOutcome, watchTime } from '../ui-logic.ts';
import { PanelIcon } from './PanelUi.tsx';

export function AutomationLink({ target }: { target: WatchTarget }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  return <button type="button" className="assistants-watch-link" onClick={() =>
    navigate.toPluginPanel('automations', { subPath: encodeURIComponent(target.projectId) + '/' + encodeURIComponent(target.automationId) })
  }>{t('openInAutomations')}</button>;
}

type DryDisplay =
  | { state: 'running'; pollError?: boolean }
  | { state: 'done'; report: Omit<DryReport, 'alerts'> & { alerts: (DryReport['alerts'][number] & { importance?: 'normal' | 'urgent' })[] } }
  | { state: 'failed'; message: string };

function RunStatus({ run }: { run: RunView }) {
  const { locale } = useLocale();
  return <span className="assistants-watch-outcome" data-tone={run.outcome}>
    <span className="assistants-watch-mark" aria-hidden="true">
      {run.outcome === 'error' ? '!' : <PanelIcon name="aperture" size={12} />}
    </span>
    {runOutcome(run, locale)}
  </span>;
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
              <UrlLink className="assistants-watch-link" href={alert.url} target="_blank" rel="noreferrer">{alert.text}</UrlLink>
              {alert.importance === 'urgent' && ' ' + t('urgentSuffix')}
            </li>
          ))}</ul>}
        </>
      )}
    </section>
  );
}
