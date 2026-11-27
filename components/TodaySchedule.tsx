import type { TodaySnapshot } from '../rpc.ts';
import { routineTime } from '../ui-logic.ts';
import { PanelLink } from './PanelUi.tsx';

const problems = {
  paused: 'На паузе', failed: 'Ошибка', waiting_root: 'Ждёт корневой чат',
  uncertain: 'Нужна сверка', unavailable: 'Автоматизация недоступна',
};
const hour = 3_600_000;
const clock = (ms: number) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

export function TodaySchedule({ data, pulse, onOpen, check, busy, error }: {
  data: TodaySnapshot; pulse: boolean; onOpen(path: string): void; check(): void; busy: boolean; error: string;
}) {
  const { upcomingRoutines: rows, routinesHealth: health, asOf } = data;
  const start = new Date(asOf);
  start.setMinutes(0, 0, 0);
  const left = start.getTime() - hour, span = 6 * hour;
  const marks = pulse ? rows.filter(row => row.nextRunAt !== null && row.nextRunAt >= asOf && row.nextRunAt <= left + span) : [];
  const marked = new Set(marks.map(row => row.routineId));
  const percent = (ms: number) => (100 * (ms - left) / span) + '%';
  function link(row: typeof rows[number]) {
    return <PanelLink subPath={row.assistantId + '/routines'} onNavigate={() => onOpen(row.assistantId + '/routines')}>
      {row.name}</PanelLink>;
  }
  return <section className="today-schedule">
    <header className="today-section-head"><h2>{pulse ? 'Расписание рутин' : 'Ближайшие запуски'}</h2>
      <button className="today-health" onClick={check} disabled={busy} title="Проверить рутины" aria-label="Проверить рутины">
        ↻ {busy ? 'Проверка…' : `В порядке · ${health.healthyCount}`}{health.issues.length > 0 && ` · Проблемы: ${health.issues.length}`}
        {health.uncheckedCount > 0 && ` · Ожидают: ${health.uncheckedCount}`}</button></header>
    {error && <p role="alert">{error}</p>}
    {marks.length > 0 && <div className="today-ruler" aria-label="Шкала ближайших запусков">
      <div className="today-hours">{Array.from({ length: 7 }, (_, i) => <time key={i}>{clock(left + hour * i)}</time>)}</div>
      <div className="today-axis"><span className="today-now" style={{ left: percent(asOf) }} title="Сейчас">{clock(asOf)}</span>
        {marks.map(row => <i key={row.routineId} style={{ left: percent(row.nextRunAt!) }} title={clock(row.nextRunAt!) + ' · ' + row.name} />)}</div>
      <div className="today-legend">{marks.map(row => <span key={row.routineId}>{clock(row.nextRunAt!)} · {link(row)}
        {row.problem && ' · ' + problems[row.problem]}</span>)}</div>
    </div>}
    {rows.filter(row => !marked.has(row.routineId)).map(row => <div className="today-run" key={row.routineId}>
      <time>{routineTime(row, asOf)}</time><strong>{link(row)}</strong><small data-problem={!!row.problem}>{row.assistantName}{row.problem && ' · ' + problems[row.problem]}</small>
    </div>)}
    {!rows.length && <p className="assistants-hint">Пока нет активных рутин.</p>}
  </section>;
}
