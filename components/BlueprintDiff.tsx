import { useLocale } from './LocaleContext.tsx';
import type { ReactNode } from 'react';
import type { AssistantUpdate, RoutineSeed, RpcData } from '../rpc.ts';
import type { Translate } from '../i18n.ts';
import { experimental_Diff as NativeDiff } from '@get-bb/plugin-sdk/app';
import { buildUnifiedDiff, minutesToTime, pushModeKeys, watchSchedule } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';

type Snapshot = RpcData<'blueprintGet'>;
type Diff = NonNullable<Snapshot['diff']>;
type Memory = AssistantUpdate['memoryOps'][number]['block'];
type Model = AssistantUpdate['profile']['preferences']['model'];

function Comparison({ label, before, after }: { label: string; before: ReactNode; after: ReactNode }) {
  const { t } = useLocale();
  return <div className="assistants-diff-row">
    <h5>{label}</h5>
    <div className="assistants-diff-pair">
      <div><span className="assistants-hint">{t('before')}</span><div>{before}</div></div>
      <div><span className="assistants-hint">{t('after')}</span><div>{after}</div></div>
    </div>
  </div>;
}


function textValue(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function TextDiff({ label, before, after, path }: { label: string; before: string; after: string; path: string }) {
  const { t } = useLocale();
  if (before === after) return <Comparison label={label} before={before || t('empty')} after={after || t('empty')} />;
  return <div className="assistants-diff-row">
    <h5>{label}</h5>
    <NativeDiff path={path} patch={buildUnifiedDiff(before, after, path)} overflow="scroll" />
  </div>;
}

function memoryText(value: Memory | null) {
  return value ? [value.title, value.body, value.active ? 'active' : 'inactive', value.pinned ? 'pinned' : ''].filter(Boolean).join('\n') : '';
}

function seedText(value: RoutineSeed | null, t: Translate) {
  if (!value) return '';
  const watch = value.kind === 'watcher' && value.watchConfig
    ? [...value.watchConfig.releases.map(repo => 'release ' + repo), ...value.watchConfig.pulls.map(({ repo, number }) => 'pull ' + repo + '#' + number)].join('\n')
    : '';
  return [value.name, value.kind === 'ritual' ? value.prompt : watch].filter(Boolean).join('\n') || t('empty');
}

function modelText(model: Model, t: Translate) {
  return model ? [model.providerId, model.model, model.reasoningLevel, model.serviceTier].filter(Boolean).join(' · ') : t('bbDefault');
}

function MemoryValue({ value }: { value: Memory | null }) {
  const { t } = useLocale();
  return value ? <>
    <strong>{value.title}</strong>
    <p>{value.body}</p>
    <small>{value.active ? t('blockActive') : t('inactive')}{value.pinned ? ' ' + t('pinnedSuffix') : ''}</small>
  </> : t('newMemoryBlock');
}

function SeedValue({ value }: { value: RoutineSeed | null }) {
  const { locale, t } = useLocale();
  if (!value) return t('newRoutineSeed');
  const { trigger } = value;
  return <>
    <strong>{value.name}</strong>
    <p>{trigger ? watchSchedule(trigger, locale) : t('scheduleOnActivation')}</p>
    {value.kind === 'ritual' ? <p>{value.prompt}</p> : value.watchConfig && <ul>
      {value.watchConfig.releases.map(repo => <li key={'release:' + repo}>{t('releasesForRepo', { repo })}</li>)}
      {value.watchConfig.pulls.map(({ repo, number }) => <li key={repo + ':' + number}>{repo} #{number}</li>)}
    </ul>}
  </>;
}

function pushText(push: Diff['push']['before'], t: Translate) {
  const quiet = push.quietHours
    ? minutesToTime(push.quietHours.start) + '–' + minutesToTime(push.quietHours.end) : t('noQuietHours');
  return [t(pushModeKeys[push.mode]), push.timezone ?? t('timezoneUnset'), quiet,
    t('pushDailyLimitSummary', { limit: push.dailyLimit })].join(' · ');
}

export function BlueprintDiff({ diff, budget, assistantId }: { diff: Diff; budget: Snapshot['memoryBudget']; assistantId: string }) {
  const { t } = useLocale();
  const { before, after } = diff.profile;
  return <section className="assistants-blueprint-card assistants-diff" aria-label={t('profileChangePreview')}>
    <h4>{t('changePreview')}</h4>
    <Comparison label={t('nameAndAvatar')} before={<><AssistantAvatar profileId={assistantId} avatar={before.avatar} /> {before.name}</>}
      after={<><AssistantAvatar profileId={assistantId} avatar={after.avatar} /> {after.name}</>} />
    <TextDiff label={t('instructions')} before={before.instructions} after={after.instructions} path={assistantId + '/instructions.md'} />
    <Comparison label={t('model')} before={modelText(before.preferences.model, t)} after={modelText(after.preferences.model, t)} />
    <Comparison label={t('placement')}
      before={[before.preferences.projectId, before.preferences.hostId].filter(Boolean).join(' · ') || t('bbDefault')}
      after={[after.preferences.projectId, after.preferences.hostId].filter(Boolean).join(' · ') || t('bbDefault')} />
    <Comparison label={t('pushNotifications')} before={pushText(diff.push.before, t)} after={pushText(diff.push.after, t)} />
    {diff.memory.map(({ before, after }) => <TextDiff label={t('blueprintMemoryLabel', { key: after.key })} key={after.key}
      before={memoryText(before)} after={memoryText(after)} path={assistantId + '/memory/' + after.key + '.md'} />)}
    {diff.seeds.map(({ before, after }, at) => <TextDiff label={t('blueprintSeedLabel', { name: after.name })} key={at}
      before={seedText(before, t)} after={seedText(after, t)} path={assistantId + '/routine-seeds/' + at + '.md'} />)}
    {budget && <p className="assistants-hint">{t('blueprintDiffBudget', { used: budget.usedPromptChars,
      omitted: budget.omittedActiveCount, keys: budget.includedKeys.join(', ') || t('none') })}</p>}
    <p>{t('preservedMemory', { names: diff.preservedMemory.join(', ') || t('none') })}</p>
    <p>{t('preservedSeeds', { names: diff.preservedSeeds.map(({ seed }) => seed.name).join(', ') || t('none') })}</p>
    <p>{t('preservedRoutines', { names: diff.preservedRoutines.map(({ name, kind, routineId }) =>
      name ?? (kind === 'legacy' ? t('linkedWatcher') : routineId)).join(', ') || t('none') })}</p>
  </section>;
}
