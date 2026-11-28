import { useLocale } from './LocaleContext.tsx';
import type { TemplateContent } from '../rpc.ts';
import { minutesToTime, pushModeKeys } from '../ui-logic.ts';
import { seedKindKeys, seedScheduleLabel } from './RoutineSeedFields.tsx';

export const tierLabels = { light: 'tierLight', balanced: 'tierBalanced', deep: 'tierDeep' } as const;

export function TemplateTextPreview({ template }: { template: TemplateContent }) {
  const { locale, t } = useLocale();
  const { instructions, memory, routines, push, defaultModel, placement, recommendedTier } = template;
  return <section className="assistants-blueprint-card" aria-label={t('templateContents')}>
    <h4>{t('instruction')}</h4>
    <p className="assistants-note-body">{instructions || t('emptyInstructions')}</p>
    {!!memory.length && <>
      <h4>{t('memory')}</h4>
      <ul>{memory.map(block => <li key={block.key}><strong>{block.title}</strong> · {block.key}
        {block.pinned ? ' ' + t('pinnedLowerSuffix') : ''}{block.active ? '' : ' ' + t('inactiveLowerSuffix')}
        <p className="assistants-note-body">{block.body}</p></li>)}</ul>
    </>}
    <h4>{t('pushNotifications')}</h4>
    <p>{t('templatePushSummary', { mode: t(pushModeKeys[push.mode]), limit: push.dailyLimit, timezone: push.timezone ?? t('timezoneUnset') })}
      {push.quietHours && ' ' + t('quietHoursLowerSuffix', { start: minutesToTime(push.quietHours.start), end: minutesToTime(push.quietHours.end) })}</p>
    <h4>{t('modelAndPlacement')}</h4>
    <p>{defaultModel ? [defaultModel.providerId, defaultModel.model, defaultModel.reasoningLevel, defaultModel.serviceTier]
      .filter(Boolean).join(' / ') : t(tierLabels[recommendedTier])}</p>
    {placement && <p>{[placement.projectId, placement.hostId].filter(Boolean).join(' / ')}</p>}
    {!!routines.length && <>
      <h4>{t('routineSeeds')}</h4>
      <ul>{routines.map((seed, index) => <li key={index}><strong>{seed.name}</strong> · {t(seedKindKeys[seed.kind])} · {seedScheduleLabel(seed, locale)}
        {seed.kind === 'ritual' ? <p className="assistants-note-body">{seed.prompt}</p> : seed.watchConfig &&
          <ul>{seed.watchConfig.releases.map(repo => <li key={repo}>{t('templateRepoReleases', { repo })}</li>)}
            {seed.watchConfig.pulls.map(({ repo, number }) => <li key={repo + '#' + number}>{repo} #{number}</li>)}</ul>}
      </li>)}</ul>
    </>}
  </section>;
}
