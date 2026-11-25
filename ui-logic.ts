import type { PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import type { AssistantProfile } from './rpc.ts';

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
  const [segment, mode, ...extra] = subPath.split('/');
  if (!segment || extra.length || (mode !== undefined && mode !== 'edit')) return { kind: 'missing' } as const;
  if (segment === 'new' && mode === undefined) return { kind: 'new' } as const;
  try {
    return { kind: 'profile', id: decodeURIComponent(segment), edit: mode === 'edit' } as const;
  } catch {
    return { kind: 'missing' } as const;
  }
}
