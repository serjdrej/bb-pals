import { useLocale } from './LocaleContext.tsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatClock, formatDate, formatDay, pluralKey } from '../i18n.ts';
import type { TodaySnapshot } from '../rpc.ts';
import { aggregateCheckDepth, clusterScheduleMarkers, displayTimezone, lastOutcomeLabel, lastTickLabel, routinePath, routineTime,
  scheduleAxisInsetPct, scheduleMarkerPosition, schedulePauseKind, uniqueHealthCounts } from '../ui-logic.ts';
import { peekTodayReturn } from '../today-view-store.ts';
import { PanelLink } from './PanelUi.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const problems = {
  paused: 'paused', failed: 'error', waiting_root: 'waitingForRootChat',
  uncertain: 'needsReconciliation', unavailable: 'automationUnavailable',
} as const;
const SHOW_LIMIT = 3;
const hour = 3_600_000;

export function TodaySchedule({ paneKey, data, pulse, onOpen, check, busy, error, staleCheckedAt, firstPal }: {
  paneKey?: object; data: TodaySnapshot; pulse: boolean; onOpen(path: string): void; check(): void; busy: boolean; error?: string;
  firstPal?: string; staleCheckedAt?: number | null;
}) {
  const { locale, t } = useLocale();
  const clock = (at: number) => formatClock(locale, at);
  const { upcomingRoutines: rows, routinesHealth: health, asOf, pause } = data;
  const origin = peekTodayReturn(paneKey)?.originId;
  const revealOrigin = !!origin && /^(run|cluster|cluster-item|cluster-trigger):/.test(origin)
    && rows.slice(SHOW_LIMIT).some(row => origin.split(':').includes(row.routineId));
  const [expanded, setExpanded] = useState(revealOrigin);
  useLayoutEffect(() => {
    if (revealOrigin) setExpanded(true);
  }, [origin, revealOrigin]);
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
    if (row.nextRunAt !== null) return routineTime(row, asOf, locale);
    const item = checkById.get(row.routineId);
    const pauseKind = schedulePauseKind(item, pause.paused);
    if (pauseKind === 'global') return t('globalPause');
    if (pauseKind === 'local') return t('localPause');
    if (pauseKind === 'external') return t('externalPause');
    if (item?.hasSchedule === false || row.scheduleState === 'unscheduled') return t('noSchedule');
    return routineTime(row, asOf, locale);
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
    const pauseAlreadyShown = row.nextRunAt === null && !!pauseKind && row.problem === 'paused';
    if (!parts.length && row.problem && !pauseAlreadyShown) parts.push(t(problems[row.problem]));
    return parts.join(' · ');
  }
  function outcomeText(row: typeof rows[number]) {
    const item = checkById.get(row.routineId);
    if (!item) return '';
    return [
      item.lastOutcome && item.lastOutcome !== 'succeeded' && lastOutcomeLabel(item.lastOutcome, locale),
      item.lastTick && item.lastTick !== 'quiet' && lastTickLabel(item.lastTick, locale),
    ].filter(Boolean).join(' · ');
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
  const counters = counts && [
    counts.conflict && t('conflictCount', { count: counts.conflict }),
    counts.paused && t('pausedCount', { count: counts.paused }),
    counts.unchecked && t('uncheckedHealthCount', { count: counts.unchecked }),
    counts.unavailable && t('unavailableHealthCount', { count: counts.unavailable }),
    counts.overlap && t('healthOverlap'),
  ].filter(Boolean).join(' · ');
  const ticks = axisWidth < 420 ? [0, 2, 4, 6] : [0, 1, 2, 3, 4, 5, 6];
  return <section className="today-schedule">
    <header className="today-section-head"><h2 tabIndex={-1}>{pulse ? t('routineSchedule') : t('upcomingRuns')}</h2>
      <button type="button" className="today-health" onClick={check} disabled={busy} title={t('checkNow')} aria-label={t('checkNow')}>
        ↻ {busy ? t('checking') : t('checkNow')}</button></header>
    <p className="assistants-hint" title={aggregateCheckDepth(checks, locale) + ' · ' + t('snapshotAsOf', { time: clock(asOf) })}>
      {t('today')} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {error && staleCheckedAt != null ? t('staleCheck')
        : checkedAt != null ? t('checkedAtLabel', { time: clock(checkedAt) }) : t('uncheckedSchedule')}
    </p>
    {!counts ? <p className="assistants-hint" role="status">{t('healthUnknown')}</p>
      : counters && <p className="assistants-hint">{counters}</p>}
    {error && <p role="alert">{error}</p>}
    {marks.length > 0 && <div className="today-ruler" aria-label={t('upcomingTimeline')}>
      <div className="today-hours" style={{ paddingInline: insetPct + '%' }}>
        {ticks.map(i => <time key={i}>{formatDate(locale, left + hour * i, {
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        })}</time>)}
      </div>
      <div className="today-axis" ref={axisRef}><span className="today-now" style={{ left: percent(asOf) }} title={t('now')}>{clock(asOf)}</span>
        {clusters.map(cluster => {
          const ids = cluster.items.map(row => row.routineId).join(':');
          const triggerOrigin = 'cluster-trigger:' + ids;
          const description = cluster.items.map(fullLabel).join('\n');
          return <span className="today-marker" key={ids} style={{ left: cluster.position + '%' }}>
          {cluster.count > 1 ? <Popover><PopoverTrigger asChild><button type="button" data-today-origin={triggerOrigin}
            aria-label={t('clusteredRuns', { count: cluster.count }) + ' · ' + description} title={description}>
            <i data-health={healthOf(cluster.items)} /><b>×{cluster.count}</b>
          </button></PopoverTrigger><PopoverContent className="today-popover assistants-overlay-tokens" align="start" aria-label={t('upcomingRuns')} mobileTitle={t('upcomingRuns')}>
            <ul>{cluster.items.map(row => <li key={row.routineId}><span className="today-run-health" data-health={healthOf([row])} aria-hidden="true" />
              {runTime(row)}{' · '}{row.assistantName}{' · '}{link(row, 'cluster-item:' + row.routineId, triggerOrigin)}
              {statusText(row) ? ' · ' + statusText(row) : ''}
              {outcomeText(row) ? ' · ' + outcomeText(row) : ''}</li>)}</ul>
          </PopoverContent></Popover> : <PanelLink subPath={pathOf(cluster.items[0])} data-today-origin={'cluster:' + cluster.items[0].routineId}
            aria-label={description} title={description}
            onNavigate={() => onOpen(pathOf(cluster.items[0]))}>
            <i data-health={healthOf(cluster.items)} />
          </PanelLink>}
        </span>;
        })}</div>
    </div>}
    {(pulse || expanded ? rows : rows.slice(0, SHOW_LIMIT)).map(row => {
      const timestamp = runTime(row);
      const status = statusText(row);
      const outcome = outcomeText(row);
      return <div className="today-run" key={row.routineId}>
        {row.nextRunAt !== null
          ? <time title={timestamp} aria-label={timestamp} dateTime={new Date(row.nextRunAt).toISOString()}>{timeText(row)}</time>
          : <time>{timeText(row)}</time>}
        <strong>{link(row, 'run:' + row.routineId)}</strong>
        <small data-problem={!!row.problem || checkById.get(row.routineId)?.configAligned === 'conflict'}>
          {row.assistantName} {status && <span className="assistants-console-chip">{status}</span>}
        </small>
        {outcome && <small>{outcome}</small>}
      </div>;
    })}
    {!pulse && rows.length > SHOW_LIMIT && <button type="button" className="assistants-button assistants-quiet"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('showLess') : t(pluralKey(locale, rows.length, {
        one: 'allRunsOne', few: 'allRunsFew', many: 'allRunsMany',
      }), { count: rows.length })}
    </button>}
    {!rows.length && <p className="assistants-hint">{firstPal
      ? <PanelLink className="assistants-console-link" subPath={firstPal + '/routines'} onNavigate={() => onOpen(firstPal + '/routines')}>
          {t('setupSchedule')}
        </PanelLink> : t('setupSchedule')}</p>}
  </section>;
}
