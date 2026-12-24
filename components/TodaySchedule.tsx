import { useLocale } from './LocaleContext.tsx';
import { useEffect, useRef, useState } from 'react';
import { formatClock, formatDay } from '../i18n.ts';
import type { TodaySnapshot } from '../rpc.ts';
import { aggregateCheckDepth, clusterScheduleMarkers, displayTimezone, lastOutcomeLabel, lastTickLabel, routinePath, routineTimeLabel,
  scheduleAxisInsetPct, scheduleMarkerPosition, schedulePauseKind, uniqueHealthCounts } from '../ui-logic.ts';
import { PanelLink } from './PanelUi.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const problems = {
  paused: 'paused', failed: 'error', waiting_root: 'waitingForRootChat',
  uncertain: 'needsReconciliation', unavailable: 'automationUnavailable',
} as const;
const hour = 3_600_000;

export function TodaySchedule({ data, pulse, onOpen, check, busy, error, staleCheckedAt }: {
  data: TodaySnapshot; pulse: boolean; onOpen(path: string): void; check(): void; busy: boolean; error?: string;
  staleCheckedAt?: number | null;
}) {
  const { locale, t } = useLocale();
  const clock = (at: number) => formatClock(locale, at);
  const { upcomingRoutines: rows, routinesHealth: health, asOf, pause } = data;
  const start = new Date(asOf);
  start.setMinutes(0, 0, 0);
  const left = start.getTime() - hour, span = 6 * hour;
  const marks = pulse ? rows.filter(row => row.nextRunAt !== null && row.nextRunAt >= asOf && row.nextRunAt <= left + span) : [];
  const axisRef = useRef<HTMLDivElement>(null);
  const [axisWidth, setAxisWidth] = useState(320);
  useEffect(() => {
    const node = axisRef.current;
    if (!node) return;
    const update = () => setAxisWidth(node.clientWidth || 320);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [pulse, marks.length]);
  const clusters = clusterScheduleMarkers(marks.filter(row => row.nextRunAt !== null) as (typeof rows[number] & { nextRunAt: number })[], left, span, axisWidth);
  const insetPct = scheduleAxisInsetPct(axisWidth);
  const percent = (ms: number) => scheduleMarkerPosition(ms, left, span, axisWidth) + '%';
  const healthOf = (items: typeof marks) => items.some(row => row.problem === 'failed' || row.problem === 'uncertain' || row.problem === 'unavailable') ? 'error'
    : items.some(row => row.problem === 'paused') ? 'paused'
    : items.some(row => row.problem === 'waiting_root') ? 'muted' : 'healthy';
  const checks = health.checks;
  const counts = uniqueHealthCounts(checks, pause.paused);
  const checkById = new Map((checks ?? []).map(row => [row.routineId, row]));
  const checkedAt = error && staleCheckedAt != null ? staleCheckedAt : health.checkedAt;
  function pathOf(row: typeof rows[number]) {
    return routinePath(row.assistantId, row.routineId);
  }
  function timeText(row: typeof rows[number]) {
    if (row.nextRunAt !== null) return routineTimeLabel(row, asOf, locale);
    const item = checkById.get(row.routineId);
    const pauseKind = schedulePauseKind(item, pause.paused);
    if (pauseKind === 'global') return t('globalPause');
    if (pauseKind === 'local') return t('localPause');
    if (pauseKind === 'external') return t('externalPause');
    if (item?.hasSchedule === false || row.scheduleState === 'unscheduled') return t('noSchedule');
    return routineTimeLabel(row, asOf, locale);
  }
  function statusText(row: typeof rows[number]) {
    const item = checkById.get(row.routineId);
    const pauseKind = schedulePauseKind(item, pause.paused);
    const parts: string[] = [];
    if (item?.configAligned === 'conflict') parts.push(t('configConflict'));
    if (row.nextRunAt !== null) {
      if (pauseKind === 'global') parts.push(t('globalPause'));
      else if (pauseKind === 'local') parts.push(t('localPause'));
      else if (pauseKind === 'external') parts.push(t('externalPause'));
    }
    if (!parts.length && row.problem) parts.push(t(problems[row.problem]));
    return parts.join(' · ');
  }
  function outcomeText(row: typeof rows[number]) {
    const item = checkById.get(row.routineId);
    return item ? t('latestOutcome') + ': ' + lastOutcomeLabel(item.lastOutcome, locale) + ' · ' + lastTickLabel(item.lastTick, locale) : '';
  }
  function runTime(row: typeof rows[number]) {
    return row.nextRunAt !== null ? formatDay(locale, row.nextRunAt) + ' ' + clock(row.nextRunAt) + ' · ' + displayTimezone(locale) : timeText(row);
  }
  function fullLabel(row: typeof rows[number]) {
    return [runTime(row), row.assistantName, row.name, statusText(row), outcomeText(row)].filter(Boolean).join(' · ');
  }
  function link(row: typeof rows[number], origin: string, fallback?: string) {
    const path = pathOf(row);
    return <PanelLink subPath={path} data-today-origin={origin} data-today-fallback={fallback} onNavigate={() => onOpen(path)}>{row.name}</PanelLink>;
  }
  return <section className="today-schedule">
    <header className="today-section-head"><h2>{pulse ? t('routineSchedule') : t('upcomingRuns')}</h2>
      <button type="button" className="today-health" onClick={check} disabled={busy} title={t('checkNow')} aria-label={t('checkNow')}>
        ↻ {busy ? t('checking') : t('checkNow')} · {t('healthyCount', { count: health.healthyCount })}</button></header>
    <p className="assistants-hint">
      {checkedAt != null ? t('checkedAtLabel', { time: clock(checkedAt) }) : t('noData')}
      {' · '}{aggregateCheckDepth(checks, locale)}
      {' · '}{t('snapshotAsOf', { time: clock(asOf) })}
      {' · '}{displayTimezone(locale)}
      {error && staleCheckedAt != null ? ' · ' + t('staleCheck') : ''}
    </p>
    {counts ? <p className="assistants-hint">
      {t('conflictCount', { count: counts.conflict })} · {t('pausedCount', { count: counts.paused })}
      {' · '}{t('uncheckedHealthCount', { count: counts.unchecked })} · {t('unavailableHealthCount', { count: counts.unavailable })}
      {counts.overlap ? ' · ' + t('healthOverlap') : ''}
    </p> : <p className="assistants-hint">{t('healthUnknown')}</p>}
    {error && <p role="alert">{error}</p>}
    {marks.length > 0 && <div className="today-ruler" aria-label={t('upcomingTimeline')}>
      <div className="today-hours" style={{ paddingInline: insetPct + '%' }}>{Array.from({ length: 7 }, (_, i) => <time key={i}>{clock(left + hour * i)}</time>)}</div>
      <div className="today-axis" ref={axisRef}><span className="today-now" style={{ left: percent(asOf) }} title={t('now')}>{clock(asOf)}</span>
        {clusters.map(cluster => {
          const ids = cluster.items.map(row => row.routineId).join(':');
          const triggerOrigin = 'cluster-trigger:' + ids;
          return <span className="today-marker" key={ids} style={{ left: cluster.position + '%' }}>
          {cluster.count > 1 ? <Popover><PopoverTrigger asChild><button type="button" data-today-origin={triggerOrigin}
            aria-label={t('clusteredRuns', { count: cluster.count })} title={cluster.items.map(fullLabel).join('\n')}>
            <i data-health={healthOf(cluster.items)} /><b>×{cluster.count}</b>
          </button></PopoverTrigger><PopoverContent className="today-popover assistants-overlay-tokens" align="start" mobileTitle={t('upcomingRuns')}>
            <ul>{cluster.items.map(row => <li key={row.routineId}><span className="today-run-health" data-health={healthOf([row])} aria-hidden="true" />
              {runTime(row)}{' · '}{row.assistantName}{' · '}{link(row, 'cluster-item:' + row.routineId, triggerOrigin)}
              {statusText(row) ? ' · ' + statusText(row) : ''}
              {outcomeText(row) ? ' · ' + outcomeText(row) : ''}</li>)}</ul>
          </PopoverContent></Popover> : <PanelLink subPath={pathOf(cluster.items[0])} data-today-origin={'cluster:' + cluster.items[0].routineId}
            aria-label={fullLabel(cluster.items[0])} title={fullLabel(cluster.items[0])}
            onNavigate={() => onOpen(pathOf(cluster.items[0]))}>
            <i data-health={healthOf(cluster.items)} />
          </PanelLink>}
        </span>;
        })}</div>
      <div className="today-legend">{marks.map(row => <span key={row.routineId} data-health={healthOf([row])}>
        {row.nextRunAt !== null && <time dateTime={new Date(row.nextRunAt).toISOString()}>{formatDay(locale, row.nextRunAt)} · {clock(row.nextRunAt)} · {displayTimezone(locale)}</time>}
        {' · '}{row.assistantName} · {link(row, 'legend:' + row.routineId)}
        {statusText(row) ? ' · ' + statusText(row) : ''}
        {outcomeText(row) ? ' · ' + outcomeText(row) : ''}
      </span>)}</div>
    </div>}
    {rows.map(row => {
      return <div className="today-run" key={row.routineId}>
        {row.nextRunAt !== null
          ? <time dateTime={new Date(row.nextRunAt).toISOString()}>{timeText(row)}</time>
          : <time>{timeText(row)}</time>}
        <strong>{link(row, 'run:' + row.routineId)}</strong>
        <small data-problem={!!row.problem || checkById.get(row.routineId)?.configAligned === 'conflict'}>
          {row.assistantName}{statusText(row) ? ' · ' + statusText(row) : ''}
        </small>
        {outcomeText(row) && <small>{outcomeText(row)}</small>}
      </div>;
    })}
    {!rows.length && <p className="assistants-hint">{t('noActiveRoutines')}</p>}
  </section>;
}
