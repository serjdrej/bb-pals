import type { ReactNode } from 'react';
import type { AssistantUpdate, RoutineSeed, RpcData } from '../rpc.ts';
import { watchSchedule } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';

type Snapshot = RpcData<'blueprintGet'>;
type Diff = NonNullable<Snapshot['diff']>;
type Memory = AssistantUpdate['memoryOps'][number]['block'];
type Model = AssistantUpdate['profile']['preferences']['model'];

function Comparison({ label, before, after }: { label: string; before: ReactNode; after: ReactNode }) {
  return <div className="assistants-diff-row">
    <h5>{label}</h5>
    <div className="assistants-diff-pair">
      <div><span className="assistants-hint">Было</span><div>{before}</div></div>
      <div><span className="assistants-hint">Станет</span><div>{after}</div></div>
    </div>
  </div>;
}

function modelText(model: Model) {
  return model ? [model.providerId, model.model, model.reasoningLevel, model.serviceTier].filter(Boolean).join(' · ') : 'По умолчанию в BB';
}

function MemoryValue({ value }: { value: Memory | null }) {
  return value ? <>
    <strong>{value.title}</strong>
    <p>{value.body}</p>
    <small>{value.active ? 'Активен' : 'Неактивен'}{value.pinned ? ' · Закреплён' : ''}</small>
  </> : 'Новый блок';
}

function SeedValue({ value }: { value: RoutineSeed | null }) {
  if (!value) return 'Новая заготовка';
  const { trigger } = value;
  return <>
    <strong>{value.name}</strong>
    <p>{trigger ? watchSchedule(trigger) : 'Расписание при активации'}</p>
    {value.kind === 'ritual' ? <p>{value.prompt}</p> : value.watchConfig && <ul>
      {value.watchConfig.releases.map(repo => <li key={'release:' + repo}>Релизы {repo}</li>)}
      {value.watchConfig.pulls.map(({ repo, number }) => <li key={repo + ':' + number}>{repo} #{number}</li>)}
    </ul>}
  </>;
}

function pushText(push: Diff['push']['before']) {
  const mode = { off: 'Выключены', urgent_only: 'Только срочные', blocked_and_urgent: 'Срочные, блокеры и решения' }[push.mode];
  const time = (minutes: number) => [Math.floor(minutes / 60), minutes % 60].map(value => String(value).padStart(2, '0')).join(':');
  const quiet = push.quietHours ? time(push.quietHours.start) + '–' + time(push.quietHours.end) : 'Без тихих часов';
  return [mode, push.timezone ?? 'Часовой пояс не задан', quiet, 'Лимит ' + push.dailyLimit + ' в день'].join(' · ');
}

export function BlueprintDiff({ diff, budget, assistantId }: { diff: Diff; budget: Snapshot['memoryBudget']; assistantId: string }) {
  const { before, after } = diff.profile;
  return <section className="assistants-blueprint-card assistants-diff" aria-label="Предпросмотр изменений профиля">
    <h4>Предпросмотр изменений</h4>
    <Comparison label="Имя и аватар" before={<><AssistantAvatar profileId={assistantId} avatar={before.avatar} /> {before.name}</>}
      after={<><AssistantAvatar profileId={assistantId} avatar={after.avatar} /> {after.name}</>} />
    <Comparison label="Инструкции / SOP" before={before.instructions || 'Пусто'} after={after.instructions || 'Пусто'} />
    <Comparison label="Модель" before={modelText(before.preferences.model)} after={modelText(after.preferences.model)} />
    <Comparison label="Размещение"
      before={[before.preferences.projectId, before.preferences.hostId].filter(Boolean).join(' · ') || 'По умолчанию в BB'}
      after={[after.preferences.projectId, after.preferences.hostId].filter(Boolean).join(' · ') || 'По умолчанию в BB'} />
    <Comparison label="Push-уведомления" before={pushText(diff.push.before)} after={pushText(diff.push.after)} />
    {diff.memory.map(({ before, after }) => <Comparison label={'Память · ' + after.key} key={after.key}
      before={<MemoryValue value={before} />} after={<MemoryValue value={after} />} />)}
    {diff.seeds.map(({ before, after }, at) => <Comparison label={'Заготовка · ' + after.name} key={at}
      before={<SeedValue value={before} />} after={<SeedValue value={after} />} />)}
    {budget && <p className="assistants-hint">Бюджет памяти · {budget.usedPromptChars} / 3000 символов.
      Активных блоков за лимитом · {budget.omittedActiveCount}. В контексте · {budget.includedKeys.join(', ') || 'нет'}.</p>}
    <p>Сохраняемые блоки памяти · {diff.preservedMemory.join(', ') || 'нет'}</p>
    <p>Сохраняемые заготовки · {diff.preservedSeeds.map(({ seed }) => seed.name).join(', ') || 'нет'}</p>
    <p>Сохраняемые рутины · {diff.preservedRoutines.map(({ name, kind, routineId }) =>
      name ?? (kind === 'legacy' ? 'Подключённый наблюдатель' : routineId)).join(', ') || 'нет'}</p>
  </section>;
}
