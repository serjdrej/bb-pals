import { type RoutineSeed, type WatchConfig } from '../rpc.ts';
import { localDateTime, watchSchedule } from '../ui-logic.ts';
import { WatchTargetEditor } from './WatchTargets.tsx';

export const seedKindLabel = { watcher: 'Наблюдатель', ritual: 'Ритуал' };
export const seedScheduleLabel = (seed: RoutineSeed) =>
  seed.trigger ? watchSchedule(seed.trigger) : 'Расписание ещё не задано';

export function RoutineSeedFields({ seed, disabled, onChange }: {
  seed: RoutineSeed; disabled: boolean; onChange(seed: RoutineSeed): void;
}) {
  const { trigger } = seed;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const emptyTargets: WatchConfig = { version: 1, releases: [], pulls: [] };
  return <>
    <label className="assistants-field">Название заготовки
      <input className="assistants-control" value={seed.name} required maxLength={200}
        onChange={event => onChange({ ...seed, name: event.target.value })} />
    </label>
    {seed.kind === 'ritual' && <label className="assistants-field">Промпт ритуала
      <textarea className="assistants-control" required maxLength={3500} rows={4} value={seed.prompt}
        onChange={event => onChange({ ...seed, prompt: event.target.value })} />
    </label>}
    <label className="assistants-field">Расписание
      <select className="assistants-control" value={trigger?.triggerType ?? ''} onChange={event => {
        const type = event.target.value;
        onChange({ ...seed, trigger: type === 'schedule' ? { triggerType: 'schedule', cron: '0 9 * * *', timezone: zone }
          : type === 'once' ? { triggerType: 'once', runAt: Date.now() + 60 * 60_000 } : null });
      }}>
        <option value="">Задать при активации</option>
        <option value="schedule">По cron</option>
        <option value="once">Один раз</option>
      </select>
    </label>
    {trigger?.triggerType === 'schedule' && <div className="assistants-columns">
      <label className="assistants-field">Cron
        <input className="assistants-control" required maxLength={100} value={trigger.cron}
          onChange={event => onChange({ ...seed, trigger: { ...trigger, cron: event.target.value } })} />
      </label>
      <label className="assistants-field">Часовой пояс
        <input className="assistants-control" required maxLength={100} value={trigger.timezone}
          onChange={event => onChange({ ...seed, trigger: { ...trigger, timezone: event.target.value } })} />
      </label>
    </div>}
    {trigger?.triggerType === 'once' && <label className="assistants-field">Дата и время · {zone}
      <input className="assistants-control" type="datetime-local" required
        value={trigger.runAt ? localDateTime(trigger.runAt) : ''}
        onChange={event => onChange({ ...seed, trigger: { ...trigger, runAt: new Date(event.target.value).getTime() || 0 } })} />
    </label>}
    {seed.kind === 'watcher' && <div className="assistants-watch-section">
      <h4>Цели GitHub</h4>
      <WatchTargetEditor config={seed.watchConfig ?? emptyTargets} disabled={disabled} onChange={watchConfig => {
        const { watchConfig: _previous, ...watcher } = seed;
        onChange(watchConfig.releases.length || watchConfig.pulls.length ? { ...watcher, watchConfig } : watcher);
      }} />
    </div>}
  </>;
}

export function RoutineSeedListFields({ seeds, disabled, onChange, onRemoveOperation }: {
  seeds: RoutineSeed[]; disabled: boolean; onChange(seeds: RoutineSeed[]): void; onRemoveOperation?(index: number): void;
}) {
  return <section className="assistants-blueprint-card">
    <h4>Заготовки рутин</h4>
    {seeds.map((seed, index) => <details className="assistants-template-seed" key={index}>
      <summary>{seed.name || 'Новая заготовка'} · {seedKindLabel[seed.kind]} · {seedScheduleLabel(seed)}</summary>
      <RoutineSeedFields seed={seed} disabled={disabled}
        onChange={next => onChange(seeds.map((value, at) => at === index ? next : value))} />
      <button type="button" className="assistants-button assistants-quiet assistants-danger"
        onClick={() => onRemoveOperation ? onRemoveOperation(index) : onChange(seeds.filter((_, at) => at !== index))}>
        {onRemoveOperation ? 'Убрать изменение' : 'Убрать заготовку'}
      </button>
    </details>)}
    <div className="assistants-actions">
      <button type="button" className="assistants-button" disabled={seeds.length >= 8}
        onClick={() => onChange([...seeds, { kind: 'watcher', name: '', trigger: null }])}>Добавить наблюдателя</button>
      <button type="button" className="assistants-button" disabled={seeds.length >= 8}
        onClick={() => onChange([...seeds, { kind: 'ritual', name: '', trigger: null, prompt: '' }])}>Добавить ритуал</button>
    </div>
  </section>;
}
