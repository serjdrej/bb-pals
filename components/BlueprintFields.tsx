import { useLocale } from './LocaleContext.tsx';
import { useRef, useState } from 'react';
import { previewMemory } from '../memory-context.ts';
import { maxMemoryBlocks, type AssistantBlueprint, type AssistantProfile, type Blueprint, type RoutineSpec, type RpcData } from '../rpc.ts';
import { pushModeKeys, localDateTime, minutesToTime, timeToMinutes, watchSchedule } from '../ui-logic.ts';
import { FirstChatPreferences, ProfileEditor } from './ProfileEditor.tsx';
import { WatchTargetEditor } from './WatchTargets.tsx';
import { RoutineSeedListFields } from './RoutineSeedFields.tsx';

type Projects = { id: string; name: string }[];
type Push = AssistantBlueprint['push'];
type Memory = AssistantBlueprint['memory'];
type MemoryBudget = NonNullable<RpcData<'blueprintGet'>['memoryBudget']>;

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function MemoryFields({ blocks, budget, onChange, onRemoveOperation }: {
  blocks: Memory; budget?: MemoryBudget; onChange(blocks: Memory): void; onRemoveOperation?(index: number): void;
}) {
  const { t } = useLocale();
  function edit(index: number, patch: Partial<Memory[number]>) {
    onChange(blocks.map((block, at) => at === index ? { ...block, ...patch } : block));
  }
  return <section className="assistants-blueprint-card">
    <h4>{onRemoveOperation ? t('proposedMemoryChanges') : t('starterMemory')}</h4>
    {budget && <><p className="assistants-hint">{t('blueprintMemoryBudget', { used: budget.usedPromptChars, omitted: budget.omittedActiveCount })}</p>
    <p className="assistants-hint">{t('includedMemoryKeys')} {budget.includedKeys.join(', ') || t('none')}</p></>}
    {blocks.map((block, index) => <fieldset className="assistants-blueprint-item" key={index}>
      <legend>{t('memoryBlockNumber', { number: index + 1 })}</legend>
      <div className="assistants-columns">
        <label className="assistants-field">{t('fieldKey')}
          <input className="assistants-control" value={block.key} maxLength={64} required
            onChange={event => edit(index, { key: event.target.value })} />
        </label>
        <label className="assistants-field">{t('fieldTitle')}
          <input className="assistants-control" value={block.title} maxLength={80} required
            onChange={event => edit(index, { title: event.target.value })} />
        </label>
      </div>
      <label className="assistants-field">{t('fieldContent')}
        <textarea className="assistants-control" value={block.body} maxLength={1000} required rows={3}
          onChange={event => edit(index, { body: event.target.value })} />
      </label>
      <div className="assistants-actions">
        <label className="assistants-routine-check"><input type="checkbox" checked={block.pinned}
          onChange={event => edit(index, { pinned: event.target.checked })} /> {t('pinned')}</label>
        <label className="assistants-routine-check"><input type="checkbox" checked={block.active}
          onChange={event => edit(index, { active: event.target.checked })} /> {t('blockActive')}</label>
        <button type="button" className="assistants-button assistants-quiet assistants-danger"
          onClick={() => onRemoveOperation ? onRemoveOperation(index) : onChange(blocks.filter((_, at) => at !== index))}>
          {onRemoveOperation ? t('removeChange') : t('deleteMemoryBlock') + (index + 1)}
        </button>
      </div>
    </fieldset>)}
    <button type="button" className="assistants-button" disabled={blocks.length >= maxMemoryBlocks}
      onClick={() => onChange([...blocks, { key: '', title: '', body: '', pinned: false, active: true }])}>{t('addMemoryBlock')}</button>
  </section>;
}

export function PushFields({ value, onChange }: { value: Push; onChange(value: Push): void }) {
  const { t } = useLocale();
  const quiet = value.quietHours;
  return <section className="assistants-blueprint-card">
    <h4>{t('pushNotifications')}</h4>
    <label className="assistants-field">{t('mode')}
      <select className="assistants-control" value={value.mode}
        onChange={event => onChange({ ...value, mode: event.target.value as Push['mode'] })}>
        {Object.entries(pushModeKeys).map(([mode, label]) => <option key={mode} value={mode}>{t(label)}</option>)}
      </select>
    </label>
    <div className="assistants-columns">
      <label className="assistants-field">{t('pushTimezone')}
        <input className="assistants-control" value={value.timezone} required maxLength={64}
          onChange={event => onChange({ ...value, timezone: event.target.value })} />
      </label>
      <label className="assistants-field">{t('dailyLimit')}
        <input className="assistants-control" type="number" min={1} max={50} value={value.dailyLimit || ''} required
          onChange={event => onChange({ ...value, dailyLimit: Number(event.target.value) })} />
      </label>
    </div>
    <label className="assistants-routine-check"><input type="checkbox" checked={!!quiet}
      onChange={event => onChange({ ...value, quietHours: event.target.checked ? { start: 1320, end: 480 } : null })} />
      {t('quietHours')}</label>
    {quiet && <div className="assistants-columns">
      {([['start', t('quietHoursStart')], ['end', t('quietHoursEnd')]] as const).map(([key, label]) =>
        <label className="assistants-field" key={key}>{label}
          <input className="assistants-control" type="time" required value={quiet[key] < 0 ? '' : minutesToTime(quiet[key])}
            onChange={event => onChange({ ...value, quietHours: { ...quiet, [key]: timeToMinutes(event.target.value) ?? -1 } })} />
        </label>)}
    </div>}
  </section>;
}

function RoutineFields({ routine, projects, disabled, onChange }: {
  routine: RoutineSpec; projects: Projects; disabled: boolean; onChange(routine: RoutineSpec): void;
}) {
  const { t } = useLocale();
  const trigger = routine.trigger;
  return <div className="assistants-blueprint-fields">
    <p className="assistants-hint">{t('watcherVsRitualHint')}</p>
    <div className="assistants-columns">
      <label className="assistants-field">{t('routineKind')}
        <select className="assistants-control" value={routine.kind} onChange={event => {
          const { name, projectId, trigger, enabled } = routine;
          const common = { name, projectId, trigger, enabled };
          onChange(event.target.value === 'ritual' ? { ...common, kind: 'ritual', prompt: '' }
            : { ...common, kind: 'watcher', watchConfig: { version: 1, releases: [], pulls: [] } });
        }}>
          <option value="watcher">{t('watcher')}</option><option value="ritual">{t('ritual')}</option>
        </select>
      </label>
      <label className="assistants-field">{t('routineProject')}
        <select className="assistants-control" value={routine.projectId} required
          onChange={event => onChange({ ...routine, projectId: event.target.value })}>
          <option value="">{t('chooseProject')}</option>
          {routine.projectId && !projects.some(project => project.id === routine.projectId) &&
            <option value={routine.projectId}>{routine.projectId}</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
    </div>
    <label className="assistants-field">{t('routineName')}
      <input className="assistants-control" value={routine.name} required maxLength={200}
        onChange={event => onChange({ ...routine, name: event.target.value })} />
    </label>
    <label className="assistants-field">{t('schedule')}
      <select className="assistants-control" value={trigger.triggerType}
        onChange={event => onChange({ ...routine, trigger: event.target.value === 'once'
          ? { triggerType: 'once', runAt: 0 } : { triggerType: 'schedule', cron: '0 9 * * *', timezone } })}>
        <option value="schedule">{t('onSchedule')}</option><option value="once">{t('once')}</option>
      </select>
    </label>
    {trigger.triggerType === 'once' ? <label className="assistants-field">{t('dateAndTimeInZone', { timezone })}
      <input className="assistants-control" type="datetime-local" required value={localDateTime(trigger.runAt)}
        onChange={event => onChange({ ...routine, trigger: { ...trigger, runAt: new Date(event.target.value).getTime() || 0 } })} />
    </label> : <div className="assistants-columns">
      <label className="assistants-field">Cron
        <input className="assistants-control" value={trigger.cron} required maxLength={100}
          onChange={event => onChange({ ...routine, trigger: { ...trigger, cron: event.target.value } })} />
      </label>
      <label className="assistants-field">{t('routineTimezone')}
        <input className="assistants-control" value={trigger.timezone} required maxLength={100}
          onChange={event => onChange({ ...routine, trigger: { ...trigger, timezone: event.target.value } })} />
      </label>
    </div>}
    <label className="assistants-routine-check"><input type="checkbox" checked={routine.enabled}
      onChange={event => onChange({ ...routine, enabled: event.target.checked })} /> {t('enableSchedule')}</label>
    {routine.kind === 'ritual' ? <>
      <p className="assistants-hint">{t('ritualUsesFirstChatProject')}</p>
      <label className="assistants-field">{t('ritualPrompt')}
        <textarea className="assistants-control" value={routine.prompt} required rows={4} maxLength={3500}
          onChange={event => onChange({ ...routine, prompt: event.target.value })} />
      </label>
    </> : <div className="assistants-watch-section">
      <h4>{t('githubTargets')}</h4>
      <WatchTargetEditor config={routine.watchConfig} disabled={disabled}
        onChange={watchConfig => onChange({ ...routine, watchConfig })} />
    </div>}
  </div>;
}

function RoutineFieldsList({ routines, projects, defaultProject, disabled, onChange }: {
  routines: RoutineSpec[]; projects: Projects; defaultProject: string; disabled: boolean;
  onChange(routines: RoutineSpec[]): void;
}) {
  const { locale, t } = useLocale();
  const [keys, setKeys] = useState(() => routines.map((_, index) => index));
  const nextKey = useRef(keys.length);
  return <section className="assistants-blueprint-card">
    <h4>{t('blueprintRoutineCount', { count: routines.length })}</h4>
    {routines.map((routine, index) => <details className="assistants-blueprint-item" key={keys[index]} open>
      <summary>{routine.name || t('newRoutine')} · {routine.trigger.triggerType === 'once' && !routine.trigger.runAt
        ? t('dateAndTimeRequired') : watchSchedule(routine.trigger, locale)}</summary>
      <RoutineFields routine={routine} projects={projects} disabled={disabled}
        onChange={next => onChange(routines.map((item, at) => at === index ? next : item))} />
      <button type="button" className="assistants-button assistants-quiet assistants-danger" onClick={() => {
        setKeys(keys.filter((_, at) => at !== index));
        onChange(routines.filter((_, at) => at !== index));
      }}>{t('deleteRoutine')}</button>
    </details>)}
    <button type="button" className="assistants-button" disabled={routines.length >= 8}
      onClick={() => {
        setKeys([...keys, nextKey.current++]);
        onChange([...routines, { kind: 'ritual', name: '', projectId: defaultProject, enabled: true, prompt: '',
          trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone } }]);
      }}>{t('addRoutine')}</button>
  </section>;
}

function AssistantChoice({ assistantId, profiles, onChange }: {
  assistantId: string; profiles: AssistantProfile[]; onChange(assistantId: string): void;
}) {
  const { t } = useLocale();
  const options = profiles.filter(profile => !profile.archived);
  return <label className="assistants-field">{t('pal')}
    <select className="assistants-control" value={assistantId} required onChange={event => onChange(event.target.value)}>
      <option value="">{t('choosePal')}</option>
      {assistantId && !options.some(({ id }) => id === assistantId) && <option value={assistantId}>{assistantId}</option>}
      {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}

export function BlueprintFields({ blueprint, interviewId, profiles, projects, personalProjectId, savedBudget, disabled, template, onChange }: {
  blueprint: Blueprint; interviewId: string; profiles: AssistantProfile[]; projects: Projects; personalProjectId: string | null;
  savedBudget: MemoryBudget | null; disabled: boolean; template: boolean; onChange(blueprint: Blueprint): void;
}) {
  const { locale, t } = useLocale();
  const profileBlueprint = blueprint.outcome === 'new_assistant' || blueprint.outcome === 'update_assistant' ? blueprint : null;
  return <fieldset className="assistants-blueprint-fields" disabled={disabled}>
    <label className="assistants-field">{t('rationale')}
      <textarea className="assistants-control" value={blueprint.rationale} required maxLength={800} rows={3}
        onChange={event => onChange({ ...blueprint, rationale: event.target.value })} />
    </label>
    {profileBlueprint && <section className="assistants-blueprint-card">
      <h4>{t('palProfile')}</h4>
      <ProfileEditor imported={{ id: 'blueprint-' + interviewId, value: profileBlueprint.profile, disabled, preferences: false,
        onChange: patch => onChange({ ...profileBlueprint, profile: { ...profileBlueprint.profile, ...patch } }) }} />
      <FirstChatPreferences value={profileBlueprint.profile.preferences} disabled={disabled}
        onChange={update => {
          const { profile } = profileBlueprint;
          onChange({ ...profileBlueprint, profile: { ...profile,
            preferences: typeof update === 'function' ? update(profile.preferences) : update } });
        }}
        modelRationale={{ value: profileBlueprint.modelRationale ?? '', onChange: value => {
          const { modelRationale: _old, ...draft } = profileBlueprint;
          onChange(value.trim() ? { ...draft, modelRationale: value } : draft);
        } }} />
    </section>}
    {blueprint.outcome === 'new_assistant' && <>
      <MemoryFields blocks={blueprint.memory} budget={savedBudget ?? previewMemory(blueprint, locale)}
        onChange={memory => onChange({ ...blueprint, memory })} />
      <PushFields value={blueprint.push} onChange={push => onChange({ ...blueprint, push })} />
      {!template && <RoutineFieldsList routines={blueprint.routines} projects={projects} disabled={disabled}
        defaultProject={blueprint.profile.preferences.projectId ?? personalProjectId ?? ''}
        onChange={routines => onChange({ ...blueprint, routines })} />}
      <RoutineSeedListFields seeds={blueprint.routineSeeds ?? []} disabled={disabled}
        onChange={routineSeeds => onChange({ ...blueprint, routineSeeds })} />
    </>}
    {blueprint.outcome === 'update_assistant' && <>
      <MemoryFields blocks={blueprint.memoryOps.map(op => op.block)} budget={savedBudget ?? undefined}
        onChange={blocks => onChange({ ...blueprint, memoryOps: blocks.map((block, at) => ({
          block, expectedRevision: blueprint.memoryOps[at]?.block.key === block.key ? blueprint.memoryOps[at].expectedRevision : null,
        })) })}
        onRemoveOperation={index => onChange({ ...blueprint, memoryOps: blueprint.memoryOps.filter((_, at) => at !== index) })} />
      <PushFields value={blueprint.push} onChange={push => onChange({ ...blueprint, push })} />
      <RoutineSeedListFields seeds={blueprint.seedOps.map(op => op.seed)} disabled={disabled}
        onChange={seeds => onChange({ ...blueprint, seedOps: seeds.map((seed, at) =>
          ({ ...(blueprint.seedOps[at] ?? { seedId: null, expectedRevision: null }), seed })) })}
        onRemoveOperation={index => onChange({ ...blueprint, seedOps: blueprint.seedOps.filter((_, at) => at !== index) })} />
    </>}
    {blueprint.outcome === 'add_routine' && <>
      <AssistantChoice assistantId={blueprint.assistantId} profiles={profiles}
        onChange={assistantId => onChange({ ...blueprint, assistantId })} />
      <RoutineFields routine={blueprint.routine} projects={projects} disabled={disabled}
        onChange={routine => onChange({ ...blueprint, routine })} />
    </>}
    {blueprint.outcome === 'one_off' && <>
      <label className="assistants-field">{t('sendDestination')}
        <select className="assistants-control" value={blueprint.destination} onChange={event => {
          const { version, outcome, rationale, initialPrompt, preferences } = blueprint;
          const common = { version, outcome, rationale, initialPrompt, preferences };
          onChange(event.target.value === 'work' ? { ...common, destination: 'work', assistantId: '' }
            : { ...common, destination: 'bb' });
        }}>
          <option value="bb">{t('regularBbThread')}</option><option value="work">{t('palWorkThread')}</option>
        </select>
      </label>
      {blueprint.destination === 'work' && <AssistantChoice assistantId={blueprint.assistantId} profiles={profiles}
        onChange={assistantId => onChange({ ...blueprint, assistantId })} />}
      <label className="assistants-field">{t('prompt')}
        <textarea className="assistants-control" maxLength={32768} rows={6} required value={blueprint.initialPrompt}
          onChange={event => onChange({ ...blueprint, initialPrompt: event.target.value })} />
      </label>
      <FirstChatPreferences value={blueprint.preferences} disabled={disabled}
        onChange={update => onChange({ ...blueprint, preferences: typeof update === 'function' ? update(blueprint.preferences) : update })} />
    </>}
  </fieldset>;
}
