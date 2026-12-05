import { useLocale } from './LocaleContext.tsx';
import { t, type Locale } from '../i18n.ts';
import { experimental_VoiceInputTextarea as VoiceInputTextarea } from '@get-bb/plugin-sdk/app';
import { watchTargetCount, type RoutineSeed, type WatchConfig } from '../rpc.ts';
import { localDateTime, watchSchedule } from '../ui-logic.ts';
import { WatchTargetEditor } from './WatchTargets.tsx';
import { TimezoneSelect, browserTimezone } from './TimezoneSelect.tsx';

export const seedKindKeys = { watcher: 'watcher', ritual: 'ritual' } as const;
export const seedScheduleLabel = (seed: RoutineSeed, locale: Locale) =>
  seed.trigger ? watchSchedule(seed.trigger, locale) : t(locale, 'seedScheduleUnset');

export function RoutineSeedFields({ seed, disabled, onChange }: {
  seed: RoutineSeed; disabled: boolean; onChange(seed: RoutineSeed): void;
}) {
  const { t } = useLocale();
  const { trigger } = seed;
  const zone = browserTimezone;
  const emptyTargets: WatchConfig = { version: 1, releases: [], pulls: [] };
  return <>
    <p className="assistants-hint">{t('watcherVsRitualHint')}</p>
    <label className="assistants-field">{t('seedName')}
      <input className="assistants-control" value={seed.name} required maxLength={200}
        onChange={event => onChange({ ...seed, name: event.target.value })} />
    </label>
    {seed.kind === 'ritual' && <label className="assistants-field">{t('ritualPrompt')}
      <VoiceInputTextarea className="assistants-control" required maxLength={3500} rows={4} value={seed.prompt}
        onValueChange={prompt => onChange({ ...seed, prompt })} />
    </label>}
    <label className="assistants-field">{t('schedule')}
      <select className="assistants-control" value={trigger?.triggerType ?? ''} onChange={event => {
        const type = event.target.value;
        onChange({ ...seed, trigger: type === 'schedule' ? { triggerType: 'schedule', cron: '0 9 * * *', timezone: zone }
          : type === 'once' ? { triggerType: 'once', runAt: Date.now() + 60 * 60_000 } : null });
      }}>
        <option value="">{t('setOnActivation')}</option>
        <option value="schedule">{t('byCron')}</option>
        <option value="once">{t('once')}</option>
      </select>
    </label>
    {trigger?.triggerType === 'schedule' && <div className="assistants-columns">
      <label className="assistants-field">Cron
        <input className="assistants-control" required maxLength={100} value={trigger.cron}
          onChange={event => onChange({ ...seed, trigger: { ...trigger, cron: event.target.value } })} />
      </label>
      <label className="assistants-field">{t('timezone')}
        <TimezoneSelect value={trigger.timezone} onChange={timezone => onChange({ ...seed, trigger: { ...trigger, timezone } })} />
      </label>
    </div>}
    {trigger?.triggerType === 'once' && <label className="assistants-field">{t('dateAndTimeInZone', { timezone: zone })}
      <input className="assistants-control" type="datetime-local" required
        value={trigger.runAt ? localDateTime(trigger.runAt) : ''}
        onChange={event => onChange({ ...seed, trigger: { ...trigger, runAt: new Date(event.target.value).getTime() || 0 } })} />
    </label>}
    {seed.kind === 'watcher' && <div className="assistants-watch-section">
      <h4>{t('githubTargets')}</h4>
      <WatchTargetEditor config={seed.watchConfig ?? emptyTargets} disabled={disabled} onChange={watchConfig => {
        const { watchConfig: _previous, ...watcher } = seed;
        onChange(watchTargetCount(watchConfig) ? { ...watcher, watchConfig } : watcher);
      }} />
    </div>}
  </>;
}

export function RoutineSeedListFields({ seeds, disabled, onChange, onRemoveOperation }: {
  seeds: RoutineSeed[]; disabled: boolean; onChange(seeds: RoutineSeed[]): void; onRemoveOperation?(index: number): void;
}) {
  const { locale, t } = useLocale();
  return <section className="assistants-blueprint-card">
    <h4>{t('routineSeeds')}</h4>
    {seeds.map((seed, index) => <details className="assistants-template-seed" key={index}>
      <summary>{seed.name || t('newRoutineSeed')} · {t(seedKindKeys[seed.kind])} · {seedScheduleLabel(seed, locale)}</summary>
      <RoutineSeedFields seed={seed} disabled={disabled}
        onChange={next => onChange(seeds.map((value, at) => at === index ? next : value))} />
      <button type="button" className="assistants-button assistants-quiet assistants-danger"
        onClick={() => onRemoveOperation ? onRemoveOperation(index) : onChange(seeds.filter((_, at) => at !== index))}>
        {onRemoveOperation ? t('removeChange') : t('removeRoutineSeed')}
      </button>
    </details>)}
    <div className="assistants-actions">
      <button type="button" className="assistants-button" disabled={seeds.length >= 8}
        onClick={() => onChange([...seeds, { kind: 'watcher', name: '', trigger: null }])}>{t('addWatcher')}</button>
      <button type="button" className="assistants-button" disabled={seeds.length >= 8}
        onClick={() => onChange([...seeds, { kind: 'ritual', name: '', trigger: null, prompt: '' }])}>{t('addRitual')}</button>
    </div>
  </section>;
}
