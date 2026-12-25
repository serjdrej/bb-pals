import { formatClock, formatDate, formatDay, pluralKey, rpcFailureCodeText, t, type Locale, type MessageKey } from './i18n.ts';
import type { ExperimentalBadge, ExperimentalRpcQueryState, NewThreadRequest, PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { fitsCodePoints, handoffComment, handoffLimits } from './handoff-text.ts';
import { type AssistantBlueprint, type AssistantProfile, type AttentionCounts, type AttentionSummary, type InboxItem, type RoutineSpec,
  type Blueprint, type BlueprintApplyResult, type HandoffSource, type Result, type RoutineView, type RpcData, type RpcInput, type RunView, type TodaySnapshot,
  type WatchConfig, type WatchTarget, type WatchTrigger } from './rpc.ts';

import { assistantsRpc, ghPull, handoffExecution, httpsUrl, interviewLaunchSelection, modelRoute, profileId,
  type ApprovalFormPayload, type ApprovalParameters, type AutonomyPolicy, type InterviewLaunchSelection, type ModelRoute, type ModelSelection } from './rpc.ts';

export function autonomySaveInput(assistantId: string, expectedRevision: number, requestId: string,
  policy: AutonomyPolicy, confirm: boolean): RpcInput<'autonomySave'> {
  return { assistantId, expectedRevision, requestId, ...policy, ...(confirm ? { confirm: true } : {}) };
}

export function sessionApplyInput(assistantId: string, expectedDigest: string, requestId: string): RpcInput<'sessionApply'> {
  return { assistantId, expectedDigest, mode: 'clear', requestId, confirm: true };
}

export type SettingsDraftReset<C> = { edits: undefined; saved: undefined; conflict: C; error: '' };

// Discard and the conflict reload button share one reset: local edits, the last
// saved snapshot, the conflict flag and the error all clear together.
export function settingsDraftReset<C>(conflict: C): SettingsDraftReset<C> {
  return { edits: undefined, saved: undefined, conflict, error: '' };
}

// A locally saved snapshot only wins while it is strictly newer than the settings
// revision the server returned; an equal or older snapshot must never mask a refetch.
export function latestSettings<Saved, Current>(saved: Saved | undefined, current: Current,
  savedRevision: number | undefined, currentRevision: number): Saved | Current {
  return saved !== undefined && savedRevision !== undefined && savedRevision > currentRevision ? saved : current;
}

export function approvalTargetDetails({ kind, target, files }: ApprovalParameters, locale: Locale = 'ru') {
  const parts = [target?.repo, target?.prNumber === undefined ? null : '#' + target.prNumber, target?.ref,
    kind === 'pr_merge' ? target?.mergeMethod ?? 'squash' : kind === 'pr_ready' ? t(locale, 'withoutMerging') : null]
    .filter(Boolean);
  if (files?.length) {
    parts.push(files[0]);
    if (files.length > 1) parts.push(t(locale, 'moreFiles', { count: files.length - 1 }));
  }
  return parts.length ? parts.join(' · ') : t(locale, 'targetNotSpecified');
}

export function approvalFormSubmission({ approvalId, nonce, hash }: ApprovalFormPayload,
  choice: RpcInput<'approvalDecide'>['choice'], note: string) {
  const text = note.trim();
  return { approvalId, nonce, hash, choice, ...(text ? { note: text } : {}) };
}

export function routineTime(row: TodaySnapshot['upcomingRoutines'][number], asOf: number, locale: Locale = 'ru') {
  if (row.nextRunAt === null) return row.scheduleState === 'unscheduled' ? t(locale, 'unscheduled') : t(locale, 'scheduleTimeUnknown');
  const date = new Date(row.nextRunAt);
  const sameDay = date.toDateString() === new Date(asOf).toDateString();
  return formatDate(locale, row.nextRunAt, {
    ...(sameDay ? {} : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit',
  });
}

export function displayTimezone(locale: Locale = 'ru') {
  const iana = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    const short = new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
      timeZone: iana, timeZoneName: 'short', hour: '2-digit',
    }).formatToParts(Date.now()).find(part => part.type === 'timeZoneName')?.value;
    return short && short !== iana ? short + ' · ' + iana : iana;
  } catch {
    return iana;
  }
}

export function routineTimeLabel(row: TodaySnapshot['upcomingRoutines'][number], asOf: number, locale: Locale = 'ru') {
  if (row.nextRunAt === null) return routineTime(row, asOf, locale);
  return formatDay(locale, row.nextRunAt) + ' · ' + formatClock(locale, row.nextRunAt) + ' · ' + displayTimezone(locale);
}

export const todayInputs = {
  snapshot: (): RpcInput<'todayGet'> => ({ detail: true }),
  routines: (): RpcInput<'todayRefreshRoutines'> => ({ detail: true }),
  quotas: (): RpcInput<'quotaList'> => ({ refresh: true }),
  approval: (approvalId: string, expectedRevision: number, requestId: string,
    choice: RpcInput<'approvalDecide'>['choice'], note: string): RpcInput<'approvalDecide'> => {
    const text = note.trim();
    return { approvalId, expectedRevision, requestId, choice, ...(text ? { note: text } : {}) };
  },
  pause: (expectedRevision: number, requestId: string, paused: boolean, stopRunning = true): RpcInput<'pauseSet'> =>
    ({ expectedRevision, requestId, paused, ...(paused ? { stopRunning } : {}) }),
  resume: (epoch: number, requestId: string, routineIds: string[]): RpcInput<'pauseResumeRoutines'> =>
    ({ epoch, requestId, routineIds }),
  settings: (expectedRevision: number, requestId: string, maxParallel: number,
    decisionRetentionDays: number): RpcInput<'globalSettingsSave'> =>
    ({ expectedRevision, requestId, maxParallel, decisionRetentionDays }),
};

export function normalizeWatchTargetConfig(config: WatchConfig, allowV2 = true): WatchConfig {
  if (config.version !== 2) return config;
  if (!allowV2) return { version: 1, releases: config.releases, pulls: config.pulls };
  if (config.tags.length || config.branches.length || config.repoPulls.length) return config;
  return { version: 1, releases: config.releases, pulls: config.pulls };
}

export type DecisionFilters = Omit<RpcInput<'decisionList'>, 'cursor' | 'limit'>;
export function decisionListInput({ assistantId, action, policy, outcome, since, until }: DecisionFilters,
  cursor?: string): RpcInput<'decisionList'> {
  return {
    ...(assistantId ? { assistantId } : {}), ...(action ? { action } : {}), ...(policy ? { policy } : {}),
    ...(outcome ? { outcome } : {}), ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }),
    ...(cursor ? { cursor } : {}),
  };
}
export function decisionDetailInput(decisionId: string): RpcInput<'decisionGet'> {
  return { decisionId };
}

const decisionPolicyKeys = {
  global_pause: 'decisionPolicyGlobalPause', tripwire: 'decisionPolicyTripwire', worktree_guard: 'decisionPolicyWorktreeGuard',
  thread_tell: 'decisionPolicyThreadTell', thread_tell_child: 'decisionPolicyThreadTellChild', thread_tell_allowlist: 'decisionPolicyThreadTellAllowlist',
  egress_scope: 'decisionPolicyEgressScope', egress_budget: 'decisionPolicyEgressBudget', egress_loop: 'decisionPolicyEgressLoop',
  parallel_limit: 'decisionPolicyParallelLimit', action_approval: 'decisionPolicyActionApproval', daily_budget: 'decisionPolicyDailyBudget',
  quiet_hours: 'decisionPolicyQuietHours', quota_floor: 'decisionPolicyQuotaFloor', loop_guard: 'decisionPolicyLoopGuard',
  root_thread_deleted: 'decisionPolicyRootThreadDeleted', root_thread_detached: 'decisionPolicyRootThreadDetached', autonomy_launch: 'decisionPolicyAutonomyLaunch',
} as const satisfies Record<string, MessageKey>;

export function decisionPolicyLabel(policy: string, locale: Locale): string {
  const key = decisionPolicyKeys[policy as keyof typeof decisionPolicyKeys];
  return key ? t(locale, key) : policy;
}


const profileGroupKeys = [
  ['active', 'active'],
  ['draft', 'drafts'],
  ['archive', 'archive'],
] as const;

export function profileGroupLabels(locale: Locale = 'ru') {
  return profileGroupKeys.map(([group, key]) => [group, t(locale, key)] as const);
}

export const profileGroups = profileGroupLabels();

export function groupProfiles(profiles: readonly AssistantProfile[]) {
  const groups: Record<(typeof profileGroupKeys)[number][0], AssistantProfile[]> = {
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

export type AssistantsTabScreen = { kind: 'list' } | { kind: 'profile'; assistantId: string } |
  { kind: 'handoff'; assistantId: string | null };

export function setAssistantsTabScreen(screens: ReadonlyMap<string, AssistantsTabScreen>, sourceThreadId: string, screen: AssistantsTabScreen) {
  const next = new Map(screens);
  if (screen.kind === 'list') next.delete(sourceThreadId);
  else next.set(sourceThreadId, screen);
  return next;
}

export function assistantTabGroups(profiles: readonly AssistantProfile[]) {
  const { active, draft } = groupProfiles(profiles.filter(handoffRecipientAvailable));
  return { active, draft };
}

export function handoffRecipientAvailable(profile: AssistantProfile) {
  return !profile.archived && !profile.rootUnavailable && !profile.rootStartPending;
}

export function assistantTabRootId(tabVisible: boolean, screen: AssistantsTabScreen, profile?: AssistantProfile, composing = false) {
  return tabVisible && !composing && screen.kind === 'profile' && profile?.id === screen.assistantId &&
    handoffRecipientAvailable(profile) ? profile.threadId : null;
}

export function assistantTabFirstChatKey(sourceThreadId: string, assistantId: string) {
  return 'assistant-tab-first-chat:' + JSON.stringify([sourceThreadId, assistantId]);
}

export function handoffEligibilityInput(threadIds: readonly string[]): RpcInput<'handoffEligibility'> {
  return { threadIds: [...new Set(threadIds)] };
}

export function handoffMessageSource({ threadId, message, selectedText }: {
  threadId: string;
  message: { threadId: string; id: string; experimental_messageSeq: number };
  selectedText?: string;
}): { source: HandoffSource; selectionTooLong?: true } | null {
  const seq = message.experimental_messageSeq;
  if (threadId !== message.threadId || !message.id || !Number.isSafeInteger(seq) || seq <= 0) return null;
  const source = { kind: 'message' as const, threadId, seq, messageId: message.id };
  if (!selectedText) return { source };
  if (!fitsCodePoints(selectedText, handoffLimits.selectedText)) return { source, selectionTooLong: true };
  return { source: { ...source, selectedText } };
}

export function handoffFocusedThread(focusedThreadId: string | null,
  split: { panes: readonly { isFocused: boolean; threadId: string | null }[] } | null) {
  if (!split) return focusedThreadId;
  const focused = split.panes.filter(pane => pane.isFocused);
  return focused.length === 1 ? focused[0].threadId : null;
}

export function handoffMenuPanel<T>(panel: T, threadId: string, capturedFocus: string | null, currentFocus: string | null) {
  return capturedFocus === threadId && currentFocus === threadId ? panel : null;
}

export function handoffPrepareInput(assistantId: string, source: HandoffSource): RpcInput<'handoffPrepare'> {
  return { assistantId, source: omitUndefined(source) };
}

export function handoffSendInput(ticket: string, requestId: string, comment: string,
  execution?: Extract<RpcInput<'handoffSend'>, { kind: 'first' }>['execution']): RpcInput<'handoffSend'> {
  const confirmation = { ticket, requestId, comment };
  return execution ? { ...confirmation, kind: 'first', execution: omitUndefined(execution) } : { ...confirmation, kind: 'existing' };
}

export function firstHandoffSubmission(request: NewThreadRequest) {
  const { input, sendAt, ...selection } = request;
  const [message] = input;
  if (sendAt !== undefined || input.length !== 1 || message?.type !== 'text' ||
      message.mentions?.length || message.visibility) return null;
  const comment = handoffComment(message.text);
  if (!comment || !fitsCodePoints(comment, handoffLimits.comment)) return null;
  const execution = handoffExecution.safeParse(omitUndefined(selection));
  return execution.success ? { comment, execution: execution.data } : null;
}

type HandoffEligibilityQuery = Pick<ExperimentalRpcQueryState<Result<RpcData<'handoffEligibility'>>>,
  'data' | 'error' | 'isLoading' | 'isFetching'>;

export function handoffTabVisible(threadId: string, query: HandoffEligibilityQuery) {
  // Mounting the handoff composer can refetch this same query. Keep the fixed
  // tab registered while its last successful decision still allows the thread.
  return !query.error && query.data?.ok === true &&
    query.data.data.eligible.some(entry => entry.threadId === threadId && entry.allowed);
}

export function handoffSourceAllowed(threadId: string, query: HandoffEligibilityQuery) {
  return !query.isLoading && !query.isFetching && handoffTabVisible(threadId, query);
}

export function relativeTime(timestamp: number, now: number, locale: Locale = 'ru') {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return t(locale, 'justNow');
  if (minutes < 60) return t(locale, 'minutesAgo', { count: minutes });
  if (minutes < 24 * 60) return t(locale, 'hoursAgo', { count: Math.floor(minutes / 60) });
  if (minutes < 48 * 60) return t(locale, 'yesterday');
  return formatDate(locale, timestamp, { day: 'numeric', month: 'short' });
}

export function fullTime(timestamp: number, locale: Locale = 'ru') {
  return formatDate(locale, timestamp, { dateStyle: 'long', timeStyle: 'short' });
}

const runtimeLabels = new Map<string, MessageKey>(Object.entries({
  active: 'working',
  starting: 'starting',
  stopping: 'stopping',
  pending: 'pending',
  error: 'error',
  provisioning: 'provisioning',
  'waiting-for-host': 'waitingForHost',
  idle: 'chatOpen',
}));

const indicatorLabels = new Map<string, MessageKey>(Object.entries({
  'waiting-for-input': 'waitingForReply',
  'queued-failed': 'notSent',
  'unread-error': 'error',
  'queued-waiting': 'queued',
  'unread-success': 'done',
  workflow: 'workflowRunning',
  'background-agent': 'agentRunning',
  'background-command': 'commandRunning',
  'plan-mode': 'planning',
  draft: 'hasDraft',
  'working-draft': 'workingWithDraft',
}));

export function profileStatus(profile: AssistantProfile, thread?: PluginSidebarThread, locale: Locale = 'ru') {
  const open = t(locale, 'chatOpen');
  if (profile.archived) return { label: t(locale, 'archived'), accessible: t(locale, 'archived'), indicator: 'none', kind: 'archive' } as const;
  if (profile.threadId === null) return { label: t(locale, 'noChat'), accessible: t(locale, 'noChat'), indicator: 'none', kind: 'draft' } as const;
  if (!thread) return { label: open, accessible: open, indicator: 'none', kind: 'thread' } as const;
  return threadStatus(thread, locale);
}

function threadStatus(thread: PluginSidebarThread, locale: Locale) {
  const { indicator, indicatorLabel, runtimeStatus, status } = thread;
  const known = indicatorLabels.get(indicator);
  const runtime = indicator === 'runtime' || indicator === 'none';
  const key = known ?? (runtime ? runtimeLabels.get(runtimeStatus) : undefined);
  const label = key ? t(locale, key) : indicatorLabel || t(locale, runtimeLabels.get(status) ?? 'chatOpen');
  const accessible = locale === 'en' && key ? label : indicatorLabel || label;
  return { label, accessible, indicator: known || runtime ? indicator : 'none', kind: 'thread' } as const;
}

const inboxTabKeys = [
  ['open', 'needsAttentionTab'],
  ['snoozed', 'snoozedItems'],
  ['resolved', 'closedItems'],
] as const;

export function inboxTabLabels(locale: Locale = 'ru') {
  return inboxTabKeys.map(([status, key]) => [status, t(locale, key)] as const);
}

export const inboxTabs = inboxTabLabels();

const inboxKinds = ['event', 'launch_proposal', 'work_result'] as const;
export type InboxKindFilter = (typeof inboxKinds)[number];

export function inboxPath(status: InboxItem['status'], assistantId?: string, kind?: InboxKindFilter) {
  const base = assistantId ? assistantId + '/inbox' : 'inbox';
  const statusPath = status === 'open' ? (kind ? base + '/open' : base) : base + '/' + status;
  return kind ? statusPath + '/' + kind : statusPath;
}

function inboxKind(value: string | undefined): InboxKindFilter | undefined {
  return inboxKinds.find(kind => kind === value);
}

function inboxRoute(suffix: string | undefined, id?: string, kind?: string) {
  if (kind !== undefined && !inboxKind(kind)) return { kind: 'missing' } as const;
  if (suffix === 'open') {
    if (!kind) return { kind: 'missing' } as const;
    return id ? { kind: 'inbox', id, status: 'open', filter: kind } as const
      : { kind: 'inbox', status: 'open', filter: kind } as const;
  }
  if (suffix !== undefined && suffix !== 'snoozed' && suffix !== 'resolved') {
    return { kind: 'missing' } as const;
  }
  const status = suffix ?? 'open';
  const filter = inboxKind(kind);
  if (id) return filter ? { kind: 'inbox', id, status, filter } as const : { kind: 'inbox', id, status } as const;
  return filter ? { kind: 'inbox', status, filter } as const : { kind: 'inbox', status } as const;
}

export function routinePath(assistantId: string, routineId?: string) {
  return routineId ? assistantId + '/routines/' + routineId : assistantId + '/routines';
}

export function inboxFilterOf(route: ReturnType<typeof assistantRoute>): InboxKindFilter | undefined {
  if (route.kind !== 'inbox' || !('filter' in route)) return undefined;
  return inboxKind(route.filter);
}

export function assistantRoute(subPath: string) {
  if (!subPath) return { kind: 'root' } as const;
  const missing = { kind: 'missing' } as const;
  const [rawPath, rawQuery] = subPath.split('?');
  let queryKind: string | undefined;
  if (rawQuery) {
    const params = new URLSearchParams(rawQuery);
    queryKind = params.get('kind') ?? undefined;
    if ([...params.keys()].some(key => key !== 'kind')) return missing;
  }
  let segments: string[];
  try {
    segments = rawPath.split('/').map(decodeURIComponent);
  } catch {
    return missing;
  }
  if (segments.some(segment => !segment || /[/\u0000-\u001f\u007f]/.test(segment) || segment === '.' || segment === '..')) return missing;
  const [id, view, suffix, action] = segments;
  if (id === 'today') return segments.length === 1 ? { kind: 'today' } as const : missing;
  if (id === 'decisions') {
    if (segments.length === 1) return { kind: 'decisions' } as const;
    return segments.length === 2 && profileId.safeParse(view).success ? { kind: 'decisions', assistantId: view } as const : missing;
  }
  if (id === 'new') {
    if (segments.length === 1) return { kind: 'new' } as const;
    if (segments.length === 2 && (view === 'interview' || view === 'manual'))
      return { kind: 'new-builder', mode: view } as const;
    if (segments.length === 3 && (view === 'template' || view === 'adapt' || view === 'edit') &&
      assistantsRpc.templateGet.input.safeParse({ templateId: suffix }).success)
      return { kind: 'template', view, templateId: suffix } as const;
    return missing;
  }
  if (id === 'inbox') {
    if (segments.length <= 2) {
      const route = inboxRoute(view, undefined, queryKind);
      return route;
    }
    if (view === 'open' && segments.length === 3) return inboxRoute('open', undefined, suffix);
    if (view !== 'item' || suffix.length > 128) return missing;
    if (segments.length === 3) return { kind: 'item', itemId: suffix } as const;
    return segments.length === 4 && action === 'work' ? { kind: 'item-work', itemId: suffix } as const : missing;
  }
  if (!profileId.safeParse(id).success) return missing;
  if (view === 'inbox') {
    if (segments.length <= 3) return inboxRoute(suffix, id, segments.length === 3 ? queryKind : queryKind);
    if (segments.length === 4 && suffix === 'open') return inboxRoute('open', id, action);
    if (segments.length === 4 && (suffix === 'snoozed' || suffix === 'resolved')) return inboxRoute(suffix, id, action);
    return missing;
  }
  if (segments.length === 1) return { kind: 'profile', id, view: 'chat' } as const;
  if (segments.length === 2 && (view === 'watch' || view === 'routines' || view === 'edit' || view === 'memory' || view === 'work' || view === 'adapt')) {
    return { kind: 'profile', id, view: view === 'watch' ? 'routines' : view } as const;
  }
  if (segments.length === 3 && view === 'routines' && suffix && suffix.length <= 128)
    return { kind: 'profile', id, view: 'routines', routineId: suffix } as const;
  return missing;
}

export function sidebarViewport(width: number) {
  if (width < 768) return 'mobile';
  return width < 1280 ? 'narrow' : 'wide';
}

export function automaticRailScope(viewport: ReturnType<typeof sidebarViewport>,
  route: ReturnType<typeof assistantRoute>, subPath: string) {
  if (viewport === 'mobile') return undefined;
  const builder = route.kind === 'new' || route.kind === 'new-builder' ||
    (route.kind === 'template' && route.view === 'adapt') || (route.kind === 'profile' && route.view === 'adapt');
  return viewport === 'narrow' || builder ? `${viewport}:${subPath}` : undefined;
}

export type SidebarRail = { autoScope?: string; expanded: boolean; preferredCollapsed: boolean };

export function syncSidebarRail(rail: SidebarRail, autoScope: string | undefined): SidebarRail {
  return rail.autoScope === autoScope ? rail : { ...rail, autoScope, expanded: false };
}

export function toggleSidebarRail(rail: SidebarRail): SidebarRail {
  return rail.autoScope === undefined ? { ...rail, preferredCollapsed: !rail.preferredCollapsed }
    : { ...rail, expanded: !rail.expanded };
}

export const sidebarWidths = { min: 220, max: 360, initial: 264 } as const;

export function clampSidebarWidth(width: number) {
  return Math.min(sidebarWidths.max, Math.max(sidebarWidths.min, Math.round(width)));
}

export function sidebarDragWidth(startWidth: number, startX: number, clientX: number) {
  return clampSidebarWidth(startWidth + startX - clientX);
}

export function finishSidebarDrag(drag: { startWidth: number; startX: number; latestWidth: number },
  event: string, clientX: number) {
  if (event === 'pointercancel') return { width: drag.startWidth, save: false };
  const width = event === 'pointerup' ? sidebarDragWidth(drag.startWidth, drag.startX, clientX) : drag.latestWidth;
  return { width, save: true };
}

export function sidebarKeyWidth(width: number, key: string, shift: boolean) {
  const step = shift ? 32 : 8;
  switch (key) {
    case 'ArrowLeft': return clampSidebarWidth(width + step);
    case 'ArrowRight': return clampSidebarWidth(width - step);
    case 'Home': return sidebarWidths.min;
    case 'End': return sidebarWidths.max;
    default: return undefined;
  }
}

export function templatePath(templateId: string, view: 'template' | 'adapt' | 'edit' = 'template') {
  return 'new/' + view + '/' + templateId;
}

export function templatePreviewInput(templateId: string, expectedRevision: number, route: ModelRoute,
  timezone?: string): RpcInput<'templatePreview'> {
  return { templateId, expectedRevision, route, ...(timezone ? { timezone } : {}) };
}

export const templateExportSelection = (assistantId: string): RpcInput<'templateSavePreview'> => ({
  assistantId, selection: { instructions: true, avatar: true, push: true },
  memoryIds: [], routineIds: [], seedIds: [], includeTargets: false, modelMode: 'tier', includePlacement: false,
});

export type TemplateAdaptationInput = Omit<RpcInput<'templateCreateProfile'>, 'requestId'>;

export function workPrepareInput(assistantId: string, itemId?: string): RpcInput<'workPrepare'> {
  return { assistantId, ...(itemId === undefined ? {} : { itemId }) };
}

// The SDK may include absent optional values in nested composer and picker objects.
export function omitUndefined<T>(value: T): T {
  if (Array.isArray(value)) return Array.from(value, field => field === undefined ? null : omitUndefined(field)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .map(([key, field]) => [key, omitUndefined(field)])) as T;
}

export const rootStartInput = (id: string, request: NewThreadRequest) => ({ id, request: omitUndefined(request) });

export function launchSelection(value: Partial<InterviewLaunchSelection>): InterviewLaunchSelection | undefined {
  return interviewLaunchSelection.safeParse(omitUndefined({
    projectId: value.projectId, environment: value.environment, providerId: value.providerId, model: value.model,
    reasoningLevel: value.reasoningLevel, serviceTier: value.serviceTier, permissionMode: value.permissionMode,
  })).data;
}

export function launchModelRoute({ environment, projectId }: Pick<InterviewLaunchSelection, 'environment' | 'projectId'>) {
  if (environment.type === 'reuse')
    return modelRoute.safeParse({ kind: 'environment', environmentId: environment.environmentId }).data;
  const hostId = environment.type === 'host' ? environment.hostId
    : environment.type === 'provider' && environment.machine?.type === 'existing' ? environment.machine.hostId : undefined;
  return hostId ? modelRoute.safeParse({ kind: 'host', hostId, projectId }).data : undefined;
}

export const modelRouteKey = (route: ModelRoute | undefined) => route?.kind === 'host'
  ? JSON.stringify(['host', route.hostId, route.projectId ?? null])
  : route ? JSON.stringify(['environment', route.environmentId]) : '';

export function matchingModelCatalog(route: ModelRoute | undefined, data: RpcData<'modelCatalog'> | undefined) {
  return data && modelRouteKey(data.placement.route) === modelRouteKey(route) ? data : undefined;
}

export function interviewModelCatalogInput(route: ModelRoute, selection?: ModelSelection, refresh = false): RpcInput<'modelCatalog'> {
  return omitUndefined({
    route, tier: 'architect',
    ...(selection ? { providerId: selection.providerId, selectedModel: selection.model,
      reasoningLevel: selection.reasoningLevel, serviceTier: selection.serviceTier } : {}),
    ...(refresh ? { refresh: true as const } : {}),
  });
}

export function projectModelCatalogInput(route: ModelRoute, provider: string, value: ModelSelection | null, cursor?: string): RpcInput<'modelCatalog'> {
  return { route, tier: 'balanced', ...(provider ? { providerId: provider } : {}),
    ...(value && provider === value.providerId ? { selectedModel: value.model } : {}), ...(cursor ? { cursor } : {}) };
}

export function interviewComposerSeed(
  placement: Pick<InterviewLaunchSelection, 'projectId' | 'environment'>,
  model: ModelSelection | null | undefined, permissionMode?: NewThreadRequest['permissionMode'],
) {
  return omitUndefined({
    defaultProjectId: placement.projectId, defaultEnvironment: placement.environment,
    defaultProviderId: model?.providerId, defaultModel: model?.model, defaultReasoningLevel: model?.reasoningLevel,
    defaultServiceTier: model?.serviceTier, defaultPermissionMode: permissionMode,
  });
}

// BB exposes the embedded composer's prompt-draft storage key as its handle key.
export function isInterviewComposer(key: string, draftKey: string) {
  const prefix = 'bb.promptbox.contents-plugin-draft-' + encodeURIComponent(draftKey) + '-';
  return key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length));
}

export function sameExecution(a: ModelSelection, b: ModelSelection | undefined | null) {
  return !!b && a.providerId === b.providerId && a.model === b.model &&
    a.reasoningLevel === b.reasoningLevel && (a.serviceTier ?? 'default') === (b.serviceTier ?? 'default');
}

export function workStartInput(owner: RpcInput<'workPrepare'>,
  { requestId, itemRevision }: Pick<RpcData<'workPrepare'>, 'requestId' | 'itemRevision'>,
  request: RpcInput<'workStart'>['request']): RpcInput<'workStart'> {
  return {
    ...workPrepareInput(owner.assistantId, owner.itemId), requestId, request: omitUndefined(request),
    ...(itemRevision === undefined ? {} : { expectedItemRevision: itemRevision }),
  };
}

export const builderInputs = {
  interviewActive: (scope?: RpcInput<'interviewActive'>['scope']): RpcInput<'interviewActive'> =>
    scope ? { scope } : {},
  interviewStart: (requestId: string, request: NewThreadRequest, adaptation?: { targetAssistantId: string } | TemplateAdaptationInput):
  RpcInput<'interviewStart'> => ({
    requestId, request: omitUndefined(request),
    ...(adaptation && ('targetAssistantId' in adaptation ? adaptation : {
      templateId: adaptation.templateId, expectedRevision: adaptation.expectedRevision, draft: omitUndefined(adaptation.draft),
    })),
  }),
  interviewGet: (interviewId: string): RpcInput<'interviewGet'> => ({ interviewId }),
  interviewArchive: ({ interviewId, revision }: RpcData<'interviewGet'>): RpcInput<'interviewArchive'> =>
    ({ interviewId, expectedRevision: revision }),
  blueprintGet: (interviewId: string): RpcInput<'blueprintGet'> => ({ interviewId }),
  blueprintEdit: (interviewId: string, expectedRevision: number, blueprint: Blueprint): RpcInput<'blueprintEdit'> =>
    ({ interviewId, expectedRevision, blueprint: omitUndefined(blueprint) }),
  blueprintApply: (interviewId: string, expectedRevision: number, requestId: string,
    target?: Pick<RpcData<'blueprintGet'>, 'baseDigest' | 'profileRevision' | 'instructionsRevision' | 'pushRevision' | 'currentRootId'>):
    RpcInput<'blueprintApply'> => ({
    interviewId, expectedRevision, requestId, ...omitUndefined({
      baseDigest: target?.baseDigest, expectedProfileRevision: target?.profileRevision,
      expectedInstructionsRevision: target?.instructionsRevision, expectedPushRevision: target?.pushRevision,
      confirmedRootId: target?.currentRootId,
    }),
  }),
  blueprintRebase: ({ interviewId, revision, currentDigest, diff, blueprint }: RpcData<'blueprintGet'>): RpcInput<'blueprintRebase'> | undefined => {
    if (!currentDigest || !diff || blueprint?.outcome !== 'update_assistant') return undefined;
    return { interviewId, expectedRevision: revision, currentDigest, blueprint: omitUndefined({ ...blueprint,
      memoryOps: blueprint.memoryOps.map((op, at) => ({ ...op, expectedRevision: diff.memory[at].currentRevision })),
      seedOps: blueprint.seedOps.map((op, at) => {
        const expectedRevision = diff.seeds[at].currentRevision;
        return { ...op, expectedRevision, seedId: expectedRevision === null ? null : op.seedId };
      }),
    }) };
  },
};

export type BuilderDraft = { blueprint: Blueprint; revision: number };

export function manualBlueprint(draft: BuilderDraft | undefined) {
  if (draft?.blueprint.outcome !== 'new_assistant') return undefined;
  return { revision: draft.revision, blueprint: draft.blueprint };
}

export function editBlueprintProfile(blueprint: AssistantBlueprint, profile: AssistantBlueprint['profile']): AssistantBlueprint {
  return { ...blueprint, profile };
}

export function blueprintConflict(draft: BuilderDraft | undefined, serverRevision: number, rejectedRevision?: number) {
  if (!draft) return undefined;
  const revision = Math.max(serverRevision, rejectedRevision ?? 0);
  return revision > draft.revision ? revision : undefined;
}

export function blueprintResultRoute(result: Exclude<BlueprintApplyResult, { outcome: 'one_off' }>) {
  return result.outcome === 'new_assistant' || (result.outcome === 'update_assistant' && result.seedIds.length === 0)
    ? result.assistantId : result.assistantId + '/routines';
}

export function oneOffDestination(result: Extract<BlueprintApplyResult, { outcome: 'one_off' }>, interviewId: string) {
  return { initialPrompt: result.initialPrompt, preferences: result.preferences, draftKey: 'assistant-one-off-' + interviewId };
}

export function oneOffSpawnInput(request: NewThreadRequest) {
  return { ...omitUndefined(request), visibility: 'visible' as const, pluginMetadata: { kind: 'assistant-one-off' } };
}

type CreatedAssistant = Extract<BlueprintApplyResult, { outcome: 'new_assistant' }>;
export type AppliedRoutine = CreatedAssistant['routines'][number];

export function appliedRoutineState(summary: AppliedRoutine, live: RoutineView | undefined, hasRoot: boolean) {
  const status = live?.state ?? summary.status;
  return {
    status,
    openRoot: status === 'waiting_root' && !hasRoot,
    retry: !!live?.actions.includes('retry') &&
      (['pending', 'failed', 'uncertain'].includes(status) || (status === 'waiting_root' && hasRoot)),
    message: (status === summary.status ? summary.message : undefined) ?? live?.health,
  };
}

const routineStatusKeys = {
  draft: 'draft', pending: 'settingUpRoutine', waiting_root: 'awaitingFirstChat', ready: 'routineReady',
  uncertain: 'routineNeedsVerification', failed: 'error', detached: 'detached', deleted: 'deleted',
} satisfies Record<RoutineView['state'], MessageKey>;

export function routineStatusLabel(status: RoutineView['state'], locale: Locale = 'ru') {
  return t(locale, routineStatusKeys[status]);
}

export function routineHealthLabel(health: NonNullable<RoutineView['health']>, locale: Locale = 'ru') {
  return rpcFailureCodeText(locale, health);
}

export const pushModeKeys = {
  off: 'pushOff', urgent_only: 'pushUrgentOnly', blocked_and_urgent: 'pushBlockedAndUrgent',
} as const satisfies Record<RpcInput<'pushSettingsSave'>['mode'], MessageKey>;

export function localDateTime(at?: number) {
  if (!at || !Number.isFinite(new Date(at).getTime())) return '';
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export type WorkAvailability = 'active' | 'archived' | 'deleted' | 'unavailable';

export function workThreadStatus(thread?: PluginSidebarThread, availability?: WorkAvailability, locale: Locale = 'ru') {
  if (availability === 'archived') return { label: t(locale, 'threadArchived') };
  if (availability === 'deleted') return { label: t(locale, 'threadDeleted') };
  if (thread) return threadStatus(thread, locale);
  return { label: availability === 'unavailable' ? t(locale, 'threadUnavailable') : t(locale, 'statusUnconfirmed') };
}

type WorkOutcome = NonNullable<InboxItem['workOutcome']>;
const workOutcomes = {
  done: ['done', 'jade'],
  needs_decision: ['decisionNeeded', 'amber'],
  needs_input: ['waitingForReply', 'amber-ring'],
  blocked: ['blocker', 'coral'],
  failed: ['workFailed', 'coral-struck'],
  settled: ['turnEndedWithoutReport', 'muted'],
} as const satisfies Record<WorkOutcome, readonly [string, string]>;

export function workOutcomeLabel(outcome: WorkOutcome, locale: Locale = 'ru') {
  return t(locale, workOutcomes[outcome][0]);
}

export function workOutcomeTone(outcome: WorkOutcome) {
  return workOutcomes[outcome][1];
}

const prAttention = new Map<string, MessageKey>(Object.entries({
  checks_failed: 'checksFailed', checks_pending: 'checksRunning',
  changes_requested: 'changesRequested', review_requested: 'reviewRequested',
  conflicts: 'mergeConflicts', blocked: 'mergeBlocked', draft: 'draft',
  queued: 'queuedToMerge', ready_to_merge: 'readyToMerge', merged: 'merged', closed: 'prClosed',
}));

export function prChip(pr: RpcData<'workResultGet'>['pr'], locale: Locale = 'ru') {
  if (pr?.outcome !== 'available') return null;
  const { number, state, checks, url, attention } = pr.pullRequest;
  if (!ghPull.safeParse(url).success) return null;
  const checksLabel = {
    passing: '✓ checks', failing: '✕ checks', pending: '… checks', no_checks: t(locale, 'noChecks'), unknown: t(locale, 'checksUnknown'),
  }[checks];
  const attentionKey = prAttention.get(attention);
  return { label: `#${number} · ${state} · ${checksLabel}`, url, attention: attentionKey && t(locale, attentionKey) };
}

export function hostOf(url: string) {
  return httpsUrl.safeParse(url).success ? new URL(url).hostname : null;
}

export function minutesToTime(minutes: number) {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes >= 24 * 60) return '';
  const hour = Math.floor(minutes / 60);
  return `${String(hour).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export function timeToMinutes(time: string) {
  const parts = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  return parts ? Number(parts[1]) * 60 + Number(parts[2]) : null;
}

export function quietHoursSummary(q: RpcInput<'pushSettingsSave'>['quietHours'], tz: string, now: number, locale: Locale = 'ru') {
  try {
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(now);
    const minutes = timeToMinutes(time);
    const active = q && minutes !== null && (q.start <= q.end
      ? minutes >= q.start && minutes < q.end : minutes >= q.start || minutes < q.end);
    return t(locale, 'zoneTime', { time, suffix: active ? t(locale, 'quietHoursActive') : '' });
  } catch {
    return t(locale, 'zoneTimeUnavailable');
  }
}

export function pushReachText(status: RpcData<'pushStatus'>, locale: Locale = 'ru') {
  if (status.plugin === 'disabled') return t(locale, 'pushDisabled');
  if (status.plugin === 'missing') return t(locale, 'pushMissing');
  if (status.hints.includes('register_mobile')) return t(locale, 'mobileDeviceUnregistered');
  if (status.hints.includes('mobile_disabled')) return t(locale, 'mobileDisabled');
  if (status.reach === 'mobile') return t(locale, 'mobileAvailable');
  if (status.channels.mobile.enabled && status.channels.mobile.devices === null) return t(locale, 'mobileUnknown');
  if (status.reach === 'open_clients_only') return t(locale, 'openClientsOnly');
  return status.plugin === 'unavailable' ? t(locale, 'channelsUnknown') : t(locale, 'noChannels');
}

export function snoozeOptions(now: number, locale: Locale = 'ru') {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { label: t(locale, 'snoozeTwoHours'), until: now + 2 * 60 * 60_000 },
    { label: t(locale, 'snoozeTomorrow'), until: tomorrow.getTime() },
  ].map(option => ({ ...option, localTime: fullTime(option.until, locale) }));
}

export function inboxBadge(counts?: { open: number; urgent: number }, readFailed = false, locale: Locale = 'ru'): ExperimentalBadge | null {
  if (readFailed || !counts?.open) return null;
  return { count: counts.open, tone: counts.urgent ? 'warning' : 'neutral', label: t(locale, 'needsAttentionCount', { count: counts.open }) };
}

export function attentionBadge(data?: AttentionCounts, stale = false, locale: Locale = 'ru'): ExperimentalBadge | null {
  if (!data?.total) return null;
  const { total, tone, open, pendingRoots, unreadRoots, pendingApprovals, tripped } = data;
  const label = [t(locale, 'inboxCount', { count: open }), t(locale, 'waitingForReplyCount', { count: pendingRoots }), t(locale, 'unreadChatCount', { count: unreadRoots }),
    pendingApprovals ? t(locale, 'l3ApprovalCount', { count: pendingApprovals }) : '', tripped ? t(locale, 'tripwireCount', { count: tripped }) : ''].filter(Boolean).join(' · ');
  return { count: total, tone, label: stale ? label + t(locale, 'staleDataSuffix') : label };
}

export function rootAttention(data?: Pick<AttentionCounts, 'pendingRoots' | 'unreadRoots'>, locale: Locale = 'ru') {
  if (data?.pendingRoots) return { tone: 'warning', label: t(locale, 'chatWaitingForReply') };
  if (data?.unreadRoots) return { tone: 'neutral', label: t(locale, 'unreadChat') };
}

export function todayChatAttention(profiles: AssistantProfile[], attention?: AttentionSummary) {
  if (!attention?.pendingRoots && !attention?.unreadRoots) return [];
  const active = profiles.filter(p => !p.archived);
  return ([
    { count: 'pendingRoots', tone: 'warning', label: 'todayWaitingForReply' },
    { count: 'unreadRoots', tone: 'unread', label: 'todayUnreadChats' },
  ] as const).filter(group => attention[group.count] > 0).map(group => ({
    tone: group.tone,
    label: group.label,
    profiles: active.filter(p => (attention.byAssistant[p.id]?.[group.count] ?? 0) > 0),
  }));
}

function routineKey({ assistantId, routineId }: RoutineView): RpcInput<'routineGet'> {
  return { assistantId, routineId };
}

function routineCas(row: RoutineView, requestId: string): RpcInput<'routineRunNow'> {
  return { ...routineKey(row), expectedRevision: row.revision, requestId };
}

function routineHistoryInput(row: RoutineView, cursor: string | null): RpcInput<'routineHistory'> {
  return { ...routineKey(row), ...(cursor === null ? {} : { cursor }) };
}

function routinePatchInput(spec: RoutineSpec | Pick<RoutineSpec, 'name' | 'trigger'>, includeTrigger: boolean): RpcInput<'routineUpdate'>['patch'] {
  const { name, trigger } = spec;
  return { name, ...(includeTrigger ? { trigger } : {}),
    ...('kind' in spec ? (spec.kind === 'watcher' ? { watchConfig: spec.watchConfig } : { prompt: spec.prompt }) : {}) };
}

export const routineInputs = {
  list: (assistantId: string): RpcInput<'routineList'> => ({ assistantId, detail: true }),
  create: (assistantId: string, requestId: string, spec: RoutineSpec): RpcInput<'routineCreate'> => ({ assistantId, requestId, spec }),
  attach: (assistantId: string, requestId: string, target: WatchTarget): RpcInput<'routineAttach'> => ({ assistantId, requestId, target }),
  update: (row: RoutineView, requestId: string, spec: Parameters<typeof routinePatchInput>[0], includeTrigger: boolean): RpcInput<'routineUpdate'> =>
    ({ ...routineCas(row, requestId), patch: routinePatchInput(spec, includeTrigger) }),
  syncExecution: routineCas,
  setEnabled: (row: RoutineView, requestId: string, enabled: boolean): RpcInput<'routineSetEnabled'> =>
    ({ ...routineCas(row, requestId), enabled }),
  runNow: routineCas,
  history: routineHistoryInput,
  dryStart: routineCas,
  dryGet: (row: RoutineView, jobId: string): RpcInput<'routineDryGet'> => ({ ...routineKey(row), jobId }),
  detach: routineCas,
  get: (assistantId: string, routineId: string): RpcInput<'routineGet'> => ({ assistantId, routineId, detail: true }),
  reconcile: (row: RoutineView, requestId: string, action: RpcInput<'routineReconcile'>['action'],
    expectedExternalVersion: string, field?: RpcInput<'routineReconcile'>['field']): RpcInput<'routineReconcile'> =>
    ({ ...routineCas(row, requestId), expectedExternalVersion, action, confirm: true, ...(field ? { field } : {}) }),
  delete: (row: RoutineView, requestId: string): RpcInput<'routineDelete'> => ({ ...routineCas(row, requestId), confirm: true }),
  retry: (row: RoutineView, requestId: string): RpcInput<'routineRetry'> => ({ ...routineKey(row), requestId: row.pendingRequestId ?? requestId }),
  candidates: (id: string, projectId: string): RpcInput<'routineCandidates'> => ({ id, ...(projectId ? { projectId } : {}) }),
};

export function resolveProfile(profiles: readonly AssistantProfile[], id: string) {
  return profiles.find(profile => profile.id === id) ?? profiles.find(profile => profile.threadId === id);
}

export function watchTime(timestamp: number, timezone = 'UTC', locale: Locale = 'ru') {
  if (!Number.isFinite(new Date(timestamp).getTime())) return t(locale, 'timeUnavailable');
  function format(zone: string) {
    return formatDate(locale, timestamp, { dateStyle: 'medium', timeStyle: 'medium', timeZone: zone }) + ' · ' + zone;
  }
  try { return format(timezone); } catch { return format('UTC'); }
}

const cronDayNames = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
const cronDayKeys = ['weekdaySunday', 'weekdayMonday', 'weekdayTuesday', 'weekdayWednesday', 'weekdayThursday', 'weekdayFriday', 'weekdaySaturday'] as const;

function cronTime(minute: string, hour: string) {
  const m = Number(minute), h = Number(hour);
  if (!Number.isInteger(m) || !Number.isInteger(h) || m >= 60 || h >= 24) return null;
  return { hour: String(h).padStart(2, '0'), minute: String(m).padStart(2, '0') };
}

function cronWeekday(value: string) {
  const upper = value.toUpperCase();
  const named = cronDayNames.indexOf(upper as typeof cronDayNames[number]);
  if (named >= 0) return named;
  if (!/^\d$/.test(value)) return null;
  const day = Number(value);
  return day >= 0 && day <= 7 ? day % 7 : null;
}

export function watchSchedule(trigger: WatchTrigger, locale: Locale = 'ru',
  localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') {
  if (trigger.triggerType === 'once') return watchTime(trigger.runAt, localTimezone, locale);
  const { cron, timezone } = trigger;
  const source = cron.trim();
  const hourly = /^(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(source);
  if (hourly && Number(hourly[1]) < 60)
    return t(locale, 'hourlySchedule', { minute: hourly[1].padStart(2, '0'), timezone });
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(source);
  const time = daily && cronTime(daily[1], daily[2]);
  if (daily && time) return t(locale, 'dailySchedule', { ...time, timezone });
  const weekdays = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(?:MON-FRI|1-5)$/i.exec(source);
  const weekdayTime = weekdays && cronTime(weekdays[1], weekdays[2]);
  if (weekdays && weekdayTime) return t(locale, 'weekdaysSchedule', { ...weekdayTime, timezone });
  const weekly = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\w{1,3})$/i.exec(source);
  const weeklyTime = weekly && cronTime(weekly[1], weekly[2]);
  const day = weekly && cronWeekday(weekly[3]);
  if (weekly && weeklyTime && day !== null)
    return t(locale, 'weeklySchedule', { weekday: t(locale, cronDayKeys[day]), ...weeklyTime, timezone });
  return `${cron} · ${timezone}`;
}

type DiffLine = { type: 'context' | 'remove' | 'add'; text: string };

function diffLines(value: string) {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

const maxDiffTableCells = 1_000_000;

function diffOperations(before: string, after: string): DiffLine[] {
  const a = diffLines(before), b = diffLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const beforeMiddle = a.slice(prefix, a.length - suffix);
  const afterMiddle = b.slice(prefix, b.length - suffix);
  const contextBefore = a.slice(0, prefix).map(text => ({ type: 'context', text }) as const);
  const contextAfter = a.slice(a.length - suffix).map(text => ({ type: 'context', text }) as const);
  if ((beforeMiddle.length + 1) * (afterMiddle.length + 1) > maxDiffTableCells) {
    return [
      ...contextBefore,
      ...beforeMiddle.map(text => ({ type: 'remove', text }) as const),
      ...afterMiddle.map(text => ({ type: 'add', text }) as const),
      ...contextAfter,
    ];
  }
  const width = afterMiddle.length + 1;
  const dp = Array.from({ length: beforeMiddle.length + 1 }, () => new Uint32Array(width));
  for (let i = beforeMiddle.length - 1; i >= 0; i--) {
    for (let j = afterMiddle.length - 1; j >= 0; j--) {
      dp[i][j] = beforeMiddle[i] === afterMiddle[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const middle: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < beforeMiddle.length && j < afterMiddle.length) {
    if (beforeMiddle[i] === afterMiddle[j]) { middle.push({ type: 'context', text: beforeMiddle[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { middle.push({ type: 'remove', text: beforeMiddle[i] }); i++; }
    else { middle.push({ type: 'add', text: afterMiddle[j] }); j++; }
  }
  while (i < beforeMiddle.length) middle.push({ type: 'remove', text: beforeMiddle[i++] });
  while (j < afterMiddle.length) middle.push({ type: 'add', text: afterMiddle[j++] });
  return [...contextBefore, ...middle, ...contextAfter];
}

function diffRange(start: number, count: number) {
  return count === 1 ? String(start) : `${start},${count}`;
}

/** Build a single-file unified patch with three lines of context for text previews. */
export function buildUnifiedDiff(before: string, after: string, path: string, context = 3) {
  if (before === after) return '';
  const operations = diffOperations(before, after);
  const changes = operations.flatMap((operation, index) => operation.type === 'context' ? [] : [index]);
  if (!changes.length) return '';
  const groups: [number, number][] = [];
  for (const index of changes) {
    const last = groups.at(-1);
    if (last && index - last[1] <= context * 2 + 1) last[1] = index;
    else groups.push([index, index]);
  }
  const positions: { before: number; after: number }[] = [];
  let beforeLine = 1, afterLine = 1;
  operations.forEach((operation, index) => {
    positions[index] = { before: beforeLine, after: afterLine };
    if (operation.type !== 'add') beforeLine++;
    if (operation.type !== 'remove') afterLine++;
  });
  positions[operations.length] = { before: beforeLine, after: afterLine };
  const hunks = groups.map(([firstChange, lastChange]) => {
    const start = Math.max(0, firstChange - context);
    const end = Math.min(operations.length, lastChange + context + 1);
    const lines = operations.slice(start, end);
    const oldCount = lines.filter(line => line.type !== 'add').length;
    const newCount = lines.filter(line => line.type !== 'remove').length;
    const oldStart = oldCount ? positions[start].before : positions[end].before - 1;
    const newStart = newCount ? positions[start].after : positions[end].after - 1;
    return `@@ -${diffRange(oldStart, oldCount)} +${diffRange(newStart, newCount)} @@\n` +
      lines.map(line => (line.type === 'context' ? ' ' : line.type === 'remove' ? '-' : '+') + line.text).join('\n');
  });
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunks.join('\n')}\n`;
}

/** Normalize the short, possibly headerless approval excerpt into a displayable one-file patch. */
export function approvalDiffPatch(excerpt: string, path: string) {
  const text = excerpt.replace(/\r\n?/g, '\n').trimEnd();
  if (!text.trim()) return '';
  if (/^diff --git /m.test(text) || /^@@ /m.test(text)) return text + '\n';
  const sourceRows = text.split('\n');
  const headerless = sourceRows[0]?.startsWith('--- ') && sourceRows[1]?.startsWith('+++ ') ? sourceRows.slice(2) : sourceRows;
  const rows = headerless.map(line => /^[ +\-]/.test(line) ? line : ' ' + line);
  if (!rows.some(line => line.slice(1).trim())) return '';
  const oldCount = rows.filter(line => line[0] !== '+').length;
  const newCount = rows.filter(line => line[0] !== '-').length;
  return `--- a/${path}\n+++ b/${path}\n@@ -${diffRange(oldCount ? 1 : 0, oldCount)} +${diffRange(newCount ? 1 : 0, newCount)} @@\n${rows.join('\n')}\n`;
}

export function runDuration({ startedAt, finishedAt }: Pick<RunView, 'startedAt' | 'finishedAt'>, locale: Locale = 'ru') {
  if (finishedAt === null || finishedAt < startedAt) return '—';
  const milliseconds = finishedAt - startedAt;
  if (milliseconds < 1000) return t(locale, 'durationMilliseconds', { count: milliseconds });
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return t(locale, 'durationSeconds', { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t(locale, 'durationMinutes', { minutes, seconds: seconds % 60 });
  return t(locale, 'durationHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

const runLabels = {
  running: 'running', quiet: 'quiet', events: 'eventsFound',
  error: 'error', skipped: 'skipped', success: 'completed',
} satisfies Record<RunView['outcome'], MessageKey>;

export function runOutcome({ outcome, count }: Pick<RunView, 'outcome' | 'count'>, locale: Locale = 'ru') {
  const label = t(locale, runLabels[outcome]);
  return outcome === 'events' && count !== null ? `${label} · ${count}` : label;
}

export type WatchBadge = { paused: boolean; failed: boolean; stale: boolean };
export type RoutineBadgeItem = RpcData<'routineBadges'>['items'][number];

export function aggregateRoutineBadges(items: readonly RoutineBadgeItem[]) {
  const badges = new Map<string, WatchBadge>();
  for (const item of items) {
    const badge = badges.get(item.assistantId) ?? { paused: false, failed: false, stale: false };
    badge.paused ||= item.paused;
    badge.failed ||= item.attention;
    badges.set(item.assistantId, badge);
  }
  return badges;
}

export function watchBadge(badge?: WatchBadge, locale: Locale = 'ru') {
  if (!badge || badge.stale || (!badge.paused && !badge.failed)) return undefined;
  return {
    tone: badge.failed ? 'error' : 'paused',
    glyph: badge.failed ? '!' : 'Ⅱ',
    label: [badge.failed && t(locale, 'watchError'), badge.paused && t(locale, 'watchPaused')].filter(Boolean).join(' · '),
  } as const;
}

export function automationUrl(projectId: string, automationId: string) {
  return `/plugins/automations/automations/${encodeURIComponent(projectId)}/${encodeURIComponent(automationId)}`;
}

export function shortSha(value: string | null | undefined) {
  return value && /^[0-9a-f]{7,40}$/i.test(value) ? value.slice(0, 7).toLowerCase() : value ?? '';
}

export function chunkIds<T>(ids: readonly T[], size = 50) {
  if (!Number.isInteger(size) || size < 1) throw new Error('Chunk size must be a positive integer');
  const chunks: T[][] = [];
  for (let index = 0; index < ids.length; index += size) chunks.push(ids.slice(index, index + size));
  return chunks;
}

type ScheduleMarkerBase = { nextRunAt: number };
export type ScheduleMarkerCluster<T extends ScheduleMarkerBase> = {
  at: number; position: number; count: number; items: T[];
};

export function compactPanel(width: number) {
  return width > 0 && width <= 540;
}

export function profileBodyNav(width: number) {
  return width > 0 && width <= 1080;
}

export type SidebarPauseKind = 'checking' | 'unknown' | 'active' | 'paused';

export function sidebarPauseState(query: {
  data?: Result<RpcData<'pauseGet'>> | undefined;
  error?: unknown;
}): { kind: SidebarPauseKind; pending: number; paused: boolean } {
  if (!query.data && !query.error) return { kind: 'checking', pending: 0, paused: false };
  if (query.error || !query.data || query.data.ok !== true) {
    const pending = query.data?.ok === true ? (query.data.data.pendingStopFailures?.length ?? 0) : 0;
    return { kind: 'unknown', pending, paused: false };
  }
  const pending = query.data.data.pendingStopFailures?.length ?? 0;
  return { kind: query.data.data.paused ? 'paused' : 'active', pending, paused: query.data.data.paused };
}

export function pauseAckInput(snapshot: Pick<RpcData<'pauseGet'>, 'epoch' | 'revision' | 'stopFailuresRevision'>) {
  if (snapshot.stopFailuresRevision === undefined) return undefined;
  return { epoch: snapshot.epoch, expectedRevision: snapshot.revision, expectedStopFailuresRevision: snapshot.stopFailuresRevision };
}

type HealthCheck = NonNullable<TodaySnapshot['routinesHealth']['checks']>[number];

export function uniqueHealthCounts(checks: readonly HealthCheck[] | undefined, globallyPaused = false) {
  if (!checks) return undefined;
  const conflict = new Set<string>(), paused = new Set<string>(), unchecked = new Set<string>(), unavailable = new Set<string>();
  for (const check of checks) {
    if (check.configAligned === 'conflict') conflict.add(check.routineId);
    if (check.configAligned === 'unchecked') unchecked.add(check.routineId);
    if (check.configAligned === 'unavailable') unavailable.add(check.routineId);
    if (globallyPaused || check.localEnabled === false || check.externalEnabled === false) paused.add(check.routineId);
  }
  const overlap = [...conflict].some(id => paused.has(id));
  return { conflict: conflict.size, paused: paused.size, unchecked: unchecked.size, unavailable: unavailable.size, overlap };
}

export function schedulePauseKind(check: HealthCheck | undefined, globallyPaused: boolean) {
  if (globallyPaused) return 'global' as const;
  if (check?.localEnabled === false) return 'local' as const;
  if (check?.externalEnabled === false) return 'external' as const;
  return undefined;
}

export function lastTickLabel(tick: HealthCheck['lastTick'], locale: Locale = 'ru') {
  if (tick === 'quiet') return t(locale, 'noChanges');
  if (tick === 'stale') return t(locale, 'staleData');
  if (tick === 'changed') return t(locale, 'tickChanged');
  if (tick === null || tick === undefined) return t(locale, 'noData');
  return t(locale, 'noData');
}

export function lastOutcomeLabel(outcome: HealthCheck['lastOutcome'], locale: Locale = 'ru') {
  if (outcome === 'running') return t(locale, 'running');
  if (outcome === 'succeeded') return t(locale, 'completed');
  if (outcome === 'failed') return t(locale, 'error');
  if (outcome === 'skipped') return t(locale, 'skipped');
  if (outcome === 'cancelled') return t(locale, 'cancelled');
  return t(locale, 'noData');
}

export function checkDepthLabel(depth: HealthCheck['checkDepth'] | undefined, locale: Locale = 'ru') {
  if (depth === 'none') return t(locale, 'checkDepthNone');
  if (depth === 'summary') return t(locale, 'checkDepthSummary');
  if (depth === 'full') return t(locale, 'checkDepthFull');
  return t(locale, 'noData');
}

export function aggregateCheckDepth(checks: readonly Pick<HealthCheck, 'checkDepth'>[] | undefined, locale: Locale = 'ru') {
  if (!checks?.length) return t(locale, 'noData');
  const full = checks.filter(row => row.checkDepth === 'full').length;
  if (full === checks.length) return t(locale, 'checkDepthFull');
  if (checks.every(row => row.checkDepth === 'none')) return t(locale, 'checkDepthNone');
  if (checks.every(row => row.checkDepth === 'summary')) return t(locale, 'checkDepthSummary');
  return t(locale, 'checkDepthPartial', { checked: full, total: checks.length });
}

export function l1OnlyTeam(levels: readonly ('L0' | 'L1' | 'L2' | 'L3')[], approvals: readonly unknown[]) {
  return approvals.length === 0 && !levels.some(level => level === 'L2' || level === 'L3');
}

export function confirmCloseScopeText(locale: Locale, count: number, scope: string, allPals = false) {
  return t(locale, pluralKey(locale, count, allPals
    ? { one: 'confirmCloseScopeAllOne', few: 'confirmCloseScopeAllFew', many: 'confirmCloseScopeAllMany' }
    : { one: 'confirmCloseScopePalOne', few: 'confirmCloseScopePalFew', many: 'confirmCloseScopePalMany' }), { count, scope });
}

export function stopFailureLabel(failure: { threadId: string | null; code: 'unavailable' | 'failed' | 'interrupted' }, locale: Locale = 'ru') {
  const thread = failure.threadId ?? t(locale, 'threadListUnavailable');
  const reason = failure.code === 'interrupted' ? t(locale, 'stopInterrupted')
    : failure.code === 'unavailable' ? t(locale, 'stopUnavailableReason') : t(locale, 'stopFailedReason');
  return thread + ' · ' + reason;
}

export function inboxOtherOpen(counts: { open: number; urgent: number }) {
  return Math.max(0, counts.open - counts.urgent);
}

export function bulkCloseEnabled(input: {
  status: InboxItem['status']; search: string; countsError: boolean; counts?: { open: number };
  page?: { items: readonly InboxItem[] }; nonUrgentCount: number;
}) {
  return input.status === 'open' && input.search.trim() === '' && !input.countsError && input.counts !== undefined
    && input.page !== undefined && input.nonUrgentCount > 0;
}

export function freezeBulkItems(items: readonly InboxItem[]) {
  const seen = new Set<string>();
  const frozen: { itemId: string; expectedRevision: number }[] = [];
  for (const item of items) {
    if (item.status !== 'open' || item.importance === 'urgent' || seen.has(item.id)) continue;
    seen.add(item.id);
    frozen.push({ itemId: item.id, expectedRevision: item.revision });
    if (frozen.length === 200) break;
  }
  return frozen;
}

export function approvalOutcomeKey(status: string): MessageKey {
  if (status === 'approved') return 'approvedAwaiting';
  if (status === 'executing') return 'executingApproval';
  if (status === 'executed') return 'executedApproval';
  if (status === 'failed') return 'executionFailed';
  if (status === 'uncertain') return 'outcomeUnconfirmed';
  if (status === 'denied') return 'deniedApproval';
  if (status === 'expired') return 'expiredApproval';
  if (status === 'cancelled') return 'cancelledApproval';
  return 'approval';
}

export function routineConflictReason(code: string | null | undefined): MessageKey | undefined {
  if (code === 'TARGET_CHANGED') return 'routineReasonTargetChanged';
  if (code === 'INVALID_AUTOMATION') return 'routineReasonInvalid';
  if (code === 'UNBOUND') return 'routineReasonUnbound';
  if (code === 'NO_THREAD') return 'routineReasonNoThread';
  if (code === 'UNAVAILABLE') return 'routineReasonUnavailable';
  if (code === 'ROUTINE_UNCERTAIN') return 'routineReasonUncertain';
  if (code === 'CONFLICT') return 'routineReasonConflict';
  return undefined;
}

export function routineFailureGuidance(code: string | null | undefined): MessageKey | undefined {
  return routineConflictReason(code);
}

export function scheduleAxisInsetPct(axisWidth = 320) {
  return Math.min(20, (22 / Math.max(axisWidth, 160)) * 100);
}

export function scheduleMarkerPosition(nextRunAt: number, left: number, span: number, axisWidth = 320) {
  const insetPct = scheduleAxisInsetPct(axisWidth);
  const ratio = Math.max(0, Math.min(1, span === 0 ? 0 : (nextRunAt - left) / span));
  return insetPct + ratio * (100 - 2 * insetPct);
}

function clusterCentroid<T extends ScheduleMarkerBase>(items: readonly T[], left: number, span: number, axisWidth: number) {
  return items.reduce((sum, item) => sum + scheduleMarkerPosition(item.nextRunAt, left, span, axisWidth), 0) / items.length;
}

function clusterPass<T extends ScheduleMarkerBase>(rows: readonly T[], left: number, span: number, thresholdPercent: number,
  axisWidth: number): ScheduleMarkerCluster<T>[] {
  const sorted = [...rows].sort((a, b) => a.nextRunAt - b.nextRunAt);
  const clusters: ScheduleMarkerCluster<T>[] = [];
  for (const row of sorted) {
    const position = scheduleMarkerPosition(row.nextRunAt, left, span, axisWidth);
    const last = clusters[clusters.length - 1];
    if (last && position - last.position < thresholdPercent) {
      last.items.push(row);
      last.count = last.items.length;
      last.at = last.items[0].nextRunAt;
      last.position = clusterCentroid(last.items, left, span, axisWidth);
    } else {
      clusters.push({ at: row.nextRunAt, position, count: 1, items: [row] });
    }
  }
  return clusters;
}

/** Cluster timeline markers by axis pixel width and a minimum hit-target spacing. */
export function clusterScheduleMarkers<T extends ScheduleMarkerBase>(rows: readonly T[], left: number, span: number,
  axisWidth = 320, minSpacingPx = 44): ScheduleMarkerCluster<T>[] {
  const thresholdPercent = Math.max(4, (minSpacingPx / Math.max(axisWidth, 160)) * 100);
  let clusters = clusterPass(rows, left, span, thresholdPercent, axisWidth);
  let merged = true;
  while (merged) {
    merged = false;
    const next: ScheduleMarkerCluster<T>[] = [];
    for (const cluster of clusters) {
      const last = next[next.length - 1];
      if (last && cluster.position - last.position < thresholdPercent) {
        last.items.push(...cluster.items);
        last.count = last.items.length;
        last.at = last.items[0].nextRunAt;
        last.position = clusterCentroid(last.items, left, span, axisWidth);
        merged = true;
      } else next.push({ ...cluster, items: [...cluster.items] });
    }
    clusters = next;
  }
  return clusters;
}
