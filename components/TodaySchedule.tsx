import { useLocale } from './LocaleContext.tsx';
import { formatClock } from '../i18n.ts';
import type { TodaySnapshot } from '../rpc.ts';
import { clusterScheduleMarkers, routineTime } from '../ui-logic.ts';
import { PanelLink } from './PanelUi.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const problems = {
  paused: 'paused', failed: 'error', waiting_root: 'waitingForRootChat',
  uncertain: 'needsReconciliation', unavailable: 'automationUnavailable',
} as const;
const hour = 3_600_000;

export function TodaySchedule({ data, pulse, onOpen, check, busy, error }: {
  data: TodaySnapshot; pulse: boolean; onOpen(path: string): void; check(): void; busy: boolean; error?: string;
}) {
  const { locale, t } = useLocale();
  const clock = (at: number) => formatClock(locale, at);
  const { upcomingRoutines: rows, routinesHealth: health, asOf } = data;
  const start = new Date(asOf);
  start.setMinutes(0, 0, 0);
  const left = start.getTime() - hour, span = 6 * hour;
  const marks = pulse ? rows.filter(row => row.nextRunAt !== null && row.nextRunAt >= asOf && row.nextRunAt <= left + span) : [];
  const marked = new Set(marks.map(row => row.routineId));
  const clusters = clusterScheduleMarkers(marks.filter(row => row.nextRunAt !== null) as (typeof rows[number] & { nextRunAt: number })[], left, span);
  const percent = (ms: number) => (100 * (ms - left) / span) + '%';
  const healthOf = (items: typeof marks) => items.some(row => row.problem === 'failed' || row.problem === 'uncertain' || row.problem === 'unavailable') ? 'error'
    : items.some(row => row.problem === 'paused') ? 'paused'
    : items.some(row => row.problem === 'waiting_root') ? 'muted' : 'healthy';
  function link(row: typeof rows[number]) {
    return <PanelLink subPath={row.assistantId + '/routines'} onNavigate={() => onOpen(row.assistantId + '/routines')}>
      {row.name}</PanelLink>;
  }
  return <section className="today-schedule">
    <header className="today-section-head"><h2>{pulse ? t('routineSchedule') : t('upcomingRuns')}</h2>
      <button type="button" className="today-health" onClick={check} disabled={busy} title={t('checkRoutines')} aria-label={t('checkRoutines')}>
        ↻ {busy ? t('checking') : t('healthyCount', { count: health.healthyCount })}{health.issues.length > 0 && t('issueCount', { count: health.issues.length })}
        {health.uncheckedCount > 0 && t('uncheckedCount', { count: health.uncheckedCount })}</button></header>
    {error && <p role="alert">{error}</p>}
    {marks.length > 0 && <div className="today-ruler" aria-label={t('upcomingTimeline')}>
      <div className="today-hours">{Array.from({ length: 7 }, (_, i) => <time key={i}>{clock(left + hour * i)}</time>)}</div>
      <div className="today-axis"><span className="today-now" style={{ left: percent(asOf) }} title={t('now')}>{clock(asOf)}</span>
        {clusters.map(cluster => <span className="today-marker" key={cluster.items.map(row => row.routineId).join(':')} style={{ left: cluster.position + '%' }}>
          {cluster.count > 1 ? <Popover><PopoverTrigger asChild><button type="button" aria-label={t('clusteredRuns', { count: cluster.count })}>
            <i data-health={healthOf(cluster.items)} /><b>×{cluster.count}</b>
          </button></PopoverTrigger><PopoverContent className="today-popover assistants-overlay-tokens" align="start">
            <ul>{cluster.items.map(row => <li key={row.routineId}><span className="today-run-health" data-health={healthOf([row])} aria-hidden="true" />
              {clock(row.nextRunAt!)} · {link(row)}{row.problem && ' · ' + t(problems[row.problem])}</li>)}</ul>
          </PopoverContent></Popover> : <>
            <i data-health={healthOf(cluster.items)} title={cluster.items.map(row => clock(row.nextRunAt!) + ' · ' + row.name).join('\n')} />
          </>}
        </span>)}</div>
      <div className="today-legend">{marks.map(row => <span key={row.routineId} data-health={healthOf([row])}>{clock(row.nextRunAt!)} · {link(row)}
        {row.problem && ' · ' + t(problems[row.problem])}</span>)}</div>
    </div>}
    {rows.filter(row => !marked.has(row.routineId)).map(row => <div className="today-run" key={row.routineId}>
      <time>{routineTime(row, asOf, locale)}</time><strong>{link(row)}</strong><small data-problem={!!row.problem}>{row.assistantName}{row.problem && ' · ' + t(problems[row.problem])}</small>
    </div>)}
    {!rows.length && <p className="assistants-hint">{t('noActiveRoutines')}</p>}
  </section>;
}
