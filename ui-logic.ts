import type { PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import type { AssistantAvatar, AssistantProfile, RunView, WatchTarget, WatchTrigger, WatchView } from './rpc.ts';

export const profileGroups = [
  ['active', 'Активные'],
  ['draft', 'Черновики'],
  ['archive', 'Архив'],
] as const;

export function groupProfiles(profiles: readonly AssistantProfile[]) {
  const groups: Record<(typeof profileGroups)[number][0], AssistantProfile[]> = {
    active: [], draft: [], archive: [],
  };
  for (const profile of profiles) {
    groups[profile.archived ? 'archive' : profile.threadId ? 'active' : 'draft'].push(profile);
  }
  for (const group of Object.values(groups)) {
    group.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : Number(a.id > b.id)));
  }
  return groups;
}

const shortDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short' });
const fullDate = new Intl.DateTimeFormat('ru', { dateStyle: 'long', timeStyle: 'short' });

export function relativeTime(timestamp: number, now: number) {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return 'сейчас';
  if (minutes < 60) return `${minutes} мин`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} ч`;
  if (minutes < 48 * 60) return 'вчера';
  return shortDate.format(timestamp);
}

export function fullTime(timestamp: number) {
  return fullDate.format(timestamp);
}

const runtimeLabels = new Map<string, string>(Object.entries({
  active: 'В работе',
  starting: 'Запускается',
  stopping: 'Останавливается',
  pending: 'Ожидает',
  error: 'Ошибка',
  provisioning: 'Подготовка',
  'waiting-for-host': 'Ждёт машину',
  idle: 'Чат открыт',
}));

const indicatorLabels = new Map<string, string>(Object.entries({
  'waiting-for-input': 'Ждёт ответа',
  'queued-failed': 'Не отправлено',
  'unread-error': 'Ошибка',
  'queued-waiting': 'В очереди',
  'unread-success': 'Готово',
  workflow: 'Выполняет процесс',
  'background-agent': 'Работает агент',
  'background-command': 'Выполняет команду',
  'plan-mode': 'Планирует',
  draft: 'Есть черновик',
  'working-draft': 'В работе · есть черновик',
}));

export function profileStatus(profile: AssistantProfile, thread?: PluginSidebarThread) {
  const open = 'Чат открыт';
  if (profile.archived) return { label: 'В архиве', accessible: 'В архиве', indicator: 'none', kind: 'archive' } as const;
  if (profile.threadId === null) return { label: 'Без чата', accessible: 'Без чата', indicator: 'none', kind: 'draft' } as const;
  if (!thread) return { label: open, accessible: open, indicator: 'none', kind: 'thread' } as const;

  const { indicator, indicatorLabel, runtimeStatus, status } = thread;
  const known = indicatorLabels.get(indicator);
  const runtime = indicator === 'runtime' || indicator === 'none';
  const label = known ?? (runtime ? runtimeLabels.get(runtimeStatus) : undefined)
    ?? (indicatorLabel || runtimeLabels.get(status)) ?? open;
  return { label, accessible: indicatorLabel || label, indicator: known || runtime ? indicator : 'none', kind: 'thread' } as const;
}

export function assistantRoute(subPath: string) {
  if (!subPath) return { kind: 'root' } as const;
  const [segment, view, ...extra] = subPath.split('/');
  if (!segment || extra.length || (view !== undefined && view !== 'edit' && view !== 'watch')) {
    return { kind: 'missing' } as const;
  }
  if (subPath === 'new') return { kind: 'new' } as const;
  try {
    return { kind: 'profile', id: decodeURIComponent(segment), view: view ?? 'chat' } as const;
  } catch {
    return { kind: 'missing' } as const;
  }
}

export function resolveProfile(profiles: readonly AssistantProfile[], id: string) {
  return profiles.find(profile => profile.id === id) ?? profiles.find(profile => profile.threadId === id);
}

export function watchTime(timestamp: number, timezone = 'UTC') {
  if (!Number.isFinite(new Date(timestamp).getTime())) return 'Время недоступно';
  function format(zone: string) {
    return new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'medium', timeZone: zone })
      .format(timestamp) + ' · ' + zone;
  }
  try { return format(timezone); } catch { return format('UTC'); }
}

export function watchSchedule(trigger: WatchTrigger) {
  if (trigger.triggerType === 'once') return watchTime(trigger.runAt);
  const { cron, timezone } = trigger;
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(cron.trim());
  if (!daily || Number(daily[1]) >= 60 || Number(daily[2]) >= 24) return `${cron} · ${timezone}`;
  return `Ежедневно в ${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')} · ${timezone}`;
}

export function runDuration({ startedAt, finishedAt }: Pick<RunView, 'startedAt' | 'finishedAt'>) {
  if (finishedAt === null || finishedAt < startedAt) return '—';
  const milliseconds = finishedAt - startedAt;
  if (milliseconds < 1000) return `${milliseconds} мс`;
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин ${seconds % 60} с`;
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

const runLabels = {
  running: 'Выполняется', quiet: 'Тихо', events: 'Найдены события',
  error: 'Ошибка', skipped: 'Пропущен', success: 'Завершён',
} satisfies Record<RunView['outcome'], string>;

export function runOutcome({ outcome, count }: Pick<RunView, 'outcome' | 'count'>) {
  return outcome === 'events' && count !== null ? `${runLabels.events} · ${count}` : runLabels[outcome];
}

export function watchRuns(view: Pick<Extract<WatchView, { state: 'ready' }>, 'runs' | 'lastCompleted'>) {
  return { lastCompleted: view.lastCompleted, running: view.runs.find(run => run.status === 'running') };
}

export type WatchBadge = { paused: boolean; failed: boolean; stale: boolean };

export function awaitingRunHistory(view: WatchView, ack: { revision: number; run: RunView }) {
  if (view.state !== 'ready' || view.revision !== ack.revision) return false;
  return ![...view.runs, view.lastCompleted].some(run => run &&
    (run.id === ack.run.id ? run.status !== 'running' : run.startedAt > ack.run.startedAt));
}

export function watchBadge(badge?: WatchBadge) {
  if (!badge || badge.stale || (!badge.paused && !badge.failed)) return undefined;
  return {
    tone: badge.failed ? 'error' : 'paused',
    glyph: badge.failed ? '!' : 'Ⅱ',
    label: [badge.failed && 'Ошибка наблюдения', badge.paused && 'Наблюдение на паузе'].filter(Boolean).join(' · '),
  } as const;
}

export function automationUrl({ projectId, automationId }: WatchTarget) {
  return `/plugins/automations/automations/${encodeURIComponent(projectId)}/${encodeURIComponent(automationId)}`;
}

export const profilePresets = [
  {
    label: 'Пустой', name: '', instructions: '',
    avatar: { v: 1, kind: 'preset', presetId: 'lenses-v1-orbit', color: 'slate' },
  },
  {
    label: 'Наблюдатель релизов и PR', name: 'Наблюдатель релизов и PR',
    instructions: 'Своди изменения отслеживаемых релизов и pull request. Укажи событие, ссылку и что требует внимания. При автоматическом уведомлении опирайся на переданные факты.',
    avatar: { v: 1, kind: 'preset', presetId: 'lenses-v1-watch', color: 'amber' },
  },
  {
    label: 'Ревьюер PR', name: 'Ревьюер PR',
    instructions: 'Проверяй предложенные изменения на ошибки, регрессии и пробелы в тестах. Для каждого замечания укажи файл, условие воспроизведения и последствия. Отдельно перечисли непроверенное.',
    avatar: { v: 1, kind: 'preset', presetId: 'lenses-v1-prism', color: 'iris' },
  },
  {
    label: 'Хранитель документации', name: 'Хранитель документации',
    instructions: 'Сверяй документацию с поведением проекта. Указывай устаревшие места и источники, предлагай минимальные точные правки и сохраняй терминологию автора.',
    avatar: { v: 1, kind: 'preset', presetId: 'lenses-v1-folio', color: 'jade' },
  },
] as const satisfies readonly { label: string; name: string; instructions: string; avatar: AssistantAvatar }[];
