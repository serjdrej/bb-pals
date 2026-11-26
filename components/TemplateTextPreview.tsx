import type { TemplateContent } from '../rpc.ts';
import { minutesToTime } from '../ui-logic.ts';
import { seedKindLabel, seedScheduleLabel } from './RoutineSeedFields.tsx';

export const tierLabels = { light: 'Лёгкий', balanced: 'Сбалансированный', deep: 'Глубокий' };
export const pushLabels = { off: 'Выключены', urgent_only: 'Только срочные', blocked_and_urgent: 'Срочные, блокеры и решения' };

export function TemplateTextPreview({ template }: { template: TemplateContent }) {
  const { instructions, memory, routines, push, defaultModel, placement, recommendedTier } = template;
  return <section className="assistants-blueprint-card" aria-label="Содержимое шаблона">
    <h4>Инструкция</h4>
    <p className="assistants-note-body">{instructions || 'Пустая инструкция'}</p>
    {!!memory.length && <>
      <h4>Память</h4>
      <ul>{memory.map(block => <li key={block.key}><strong>{block.title}</strong> · {block.key}
        {block.pinned ? ' · закреплён' : ''}{block.active ? '' : ' · неактивен'}
        <p className="assistants-note-body">{block.body}</p></li>)}</ul>
    </>}
    <h4>Push-уведомления</h4>
    <p>{pushLabels[push.mode]} · {push.dailyLimit} в день · {push.timezone}
      {push.quietHours && ' · тихие часы ' + minutesToTime(push.quietHours.start) + '–' + minutesToTime(push.quietHours.end)}</p>
    <h4>Модель и размещение</h4>
    <p>{defaultModel ? [defaultModel.providerId, defaultModel.model, defaultModel.reasoningLevel, defaultModel.serviceTier]
      .filter(Boolean).join(' / ') : tierLabels[recommendedTier]}</p>
    {placement && <p>{[placement.projectId, placement.hostId].filter(Boolean).join(' / ')}</p>}
    {!!routines.length && <>
      <h4>Заготовки рутин</h4>
      <ul>{routines.map((seed, index) => <li key={index}><strong>{seed.name}</strong> · {seedKindLabel[seed.kind]} · {seedScheduleLabel(seed)}
        {seed.kind === 'ritual' ? <p className="assistants-note-body">{seed.prompt}</p> : seed.watchConfig &&
          <ul>{seed.watchConfig.releases.map(repo => <li key={repo}>{repo} · релизы</li>)}
            {seed.watchConfig.pulls.map(({ repo, number }) => <li key={repo + '#' + number}>{repo} #{number}</li>)}</ul>}
      </li>)}</ul>
    </>}
  </section>;
}
