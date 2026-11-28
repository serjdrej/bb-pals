import type { ExperimentalBadge, ExperimentalRpcQueryState, NewThreadRequest, PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { fitsCodePoints, handoffComment, handoffLimits } from './handoff-text.ts';
import { type AssistantAvatar, type AssistantBlueprint, type AssistantProfile, type AttentionCounts, type InboxItem, type RoutineSpec,
  type Blueprint, type BlueprintApplyResult, type HandoffSource, type Result, type RoutineView, type RpcData, type RpcInput, type RunView, type TodaySnapshot,
  type WatchTarget, type WatchTrigger, type WatchView } from './rpc.ts';

import { assistantsRpc, ghPull, handoffExecution, httpsUrl, interviewLaunchSelection, modelRoute, profileId,
  type ApprovalFormPayload, type ApprovalParameters, type AutonomyPolicy, type InterviewLaunchSelection, type ModelRoute, type ModelSelection } from './rpc.ts';

export function autonomySaveInput(assistantId: string, expectedRevision: number, requestId: string,
  policy: AutonomyPolicy, confirm: boolean): RpcInput<'autonomySave'> {
  return { assistantId, expectedRevision, requestId, ...policy, ...(confirm ? { confirm: true } : {}) };
}

export function sessionApplyInput(assistantId: string, expectedDigest: string, requestId: string): RpcInput<'sessionApply'> {
  return { assistantId, expectedDigest, mode: 'clear', requestId, confirm: true };
}

export function approvalTargetDetails({ kind, target }: ApprovalParameters) {
  return [target?.repo, target?.prNumber === undefined ? null : '#' + target.prNumber, target?.ref, target?.headSha,
    kind === 'pr_merge' ? target?.mergeMethod ?? 'squash' : kind === 'pr_ready' ? 'без слияния' : null]
    .filter(Boolean).join(' · ');
}

export function approvalFormSubmission({ approvalId, nonce, hash }: ApprovalFormPayload,
  choice: RpcInput<'approvalDecide'>['choice'], note: string) {
  const text = note.trim();
  return { approvalId, nonce, hash, choice, ...(text ? { note: text } : {}) };
}

export function routineTime(row: TodaySnapshot['upcomingRoutines'][number], asOf: number) {
  if (row.nextRunAt === null) return row.scheduleState === 'unscheduled' ? 'Без расписания' : 'Время уточняется';
  const date = new Date(row.nextRunAt);
  const sameDay = date.toDateString() === new Date(asOf).toDateString();
  return date.toLocaleString('ru-RU', {
    ...(sameDay ? {} : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit',
  });
}

export const todayInputs = {
  snapshot: (): RpcInput<'todayGet'> => ({}),
  routines: (): RpcInput<'todayRefreshRoutines'> => ({}),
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
  return threadStatus(thread);
}

function threadStatus(thread: PluginSidebarThread) {
  const { indicator, indicatorLabel, runtimeStatus, status } = thread;
  const known = indicatorLabels.get(indicator);
  const runtime = indicator === 'runtime' || indicator === 'none';
  const label = known ?? (runtime ? runtimeLabels.get(runtimeStatus) : undefined)
    ?? (indicatorLabel || runtimeLabels.get(status)) ?? 'Чат открыт';
  return { label, accessible: indicatorLabel || label, indicator: known || runtime ? indicator : 'none', kind: 'thread' } as const;
}

export const inboxTabs = [
  ['open', 'Требует внимания'],
  ['snoozed', 'Отложенные'],
  ['resolved', 'Закрытые'],
] as const;

export function inboxPath(status: InboxItem['status'], assistantId?: string) {
  const base = assistantId ? assistantId + '/inbox' : 'inbox';
  return status === 'open' ? base : base + '/' + status;
}

function inboxRoute(suffix: string | undefined, id?: string) {
  if (suffix !== undefined && suffix !== 'snoozed' && suffix !== 'resolved') {
    return { kind: 'missing' } as const;
  }
  const status = suffix ?? 'open';
  return id ? { kind: 'inbox', id, status } as const : { kind: 'inbox', status } as const;
}

export function assistantRoute(subPath: string) {
  if (!subPath) return { kind: 'root' } as const;
  const missing = { kind: 'missing' } as const;
  let segments: string[];
  try {
    segments = subPath.split('/').map(decodeURIComponent);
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
    if (segments.length <= 2) return inboxRoute(view);
    if (view !== 'item' || suffix.length > 128) return missing;
    if (segments.length === 3) return { kind: 'item', itemId: suffix } as const;
    return segments.length === 4 && action === 'work' ? { kind: 'item-work', itemId: suffix } as const : missing;
  }
  if (!profileId.safeParse(id).success) return missing;
  if (view === 'inbox') return segments.length <= 3 ? inboxRoute(suffix, id) : missing;
  if (segments.length === 1) return { kind: 'profile', id, view: 'chat' } as const;
  if (segments.length === 2 && (view === 'watch' || view === 'routines' || view === 'edit' || view === 'memory' || view === 'work' || view === 'adapt')) {
    return { kind: 'profile', id, view: view === 'watch' ? 'routines' : view } as const;
  }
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

export const routineStatusLabels = {
  draft: 'Черновик', pending: 'Настраивается', waiting_root: 'Ожидает первый чат', ready: 'Готова',
  uncertain: 'Требует сверки', failed: 'Ошибка', detached: 'Отвязана', deleted: 'Удалена',
} satisfies Record<RoutineView['state'], string>;

export function localDateTime(at?: number) {
  if (!at || !Number.isFinite(new Date(at).getTime())) return '';
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export type WorkAvailability = 'active' | 'archived' | 'deleted' | 'unavailable';

export function workThreadStatus(thread?: PluginSidebarThread, availability?: WorkAvailability) {
  if (availability === 'archived') return { label: 'Тред в архиве' };
  if (availability === 'deleted') return { label: 'Тред удалён' };
  if (thread) return threadStatus(thread);
  return { label: availability === 'unavailable' ? 'Тред недоступен' : 'Статус уточняется' };
}

type WorkOutcome = NonNullable<InboxItem['workOutcome']>;
const workOutcomes = {
  done: ['Готово', 'jade'],
  needs_decision: ['Нужно решение', 'amber'],
  needs_input: ['Ждёт ответа', 'amber-ring'],
  blocked: ['Блокер', 'coral'],
  failed: ['Сбой', 'coral-struck'],
  settled: ['Ход завершён без отчёта', 'muted'],
} as const satisfies Record<WorkOutcome, readonly [string, string]>;

export function workOutcomeLabel(outcome: WorkOutcome) {
  return workOutcomes[outcome][0];
}

export function workOutcomeTone(outcome: WorkOutcome) {
  return workOutcomes[outcome][1];
}

const prAttention = new Map(Object.entries({
  checks_failed: 'Проверки завершились с ошибкой', checks_pending: 'Проверки выполняются',
  changes_requested: 'Запрошены изменения', review_requested: 'Запрошено ревью',
  conflicts: 'Есть конфликты слияния', blocked: 'Слияние заблокировано', draft: 'Черновик',
  queued: 'В очереди на слияние', ready_to_merge: 'Готов к слиянию', merged: 'Слит', closed: 'Закрыт',
}));

export function prChip(pr: RpcData<'workResultGet'>['pr']) {
  if (pr?.outcome !== 'available') return null;
  const { number, state, checks, url, attention } = pr.pullRequest;
  if (!ghPull.safeParse(url).success) return null;
  const checksLabel = {
    passing: '✓ checks', failing: '✕ checks', pending: '… checks', no_checks: 'нет проверок', unknown: 'статус проверок неизвестен',
  }[checks];
  return { label: `#${number} · ${state} · ${checksLabel}`, url, attention: prAttention.get(attention) };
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

export function quietHoursSummary(q: RpcInput<'pushSettingsSave'>['quietHours'], tz: string, now: number) {
  try {
    const time = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(now);
    const minutes = timeToMinutes(time);
    const active = q && minutes !== null && (q.start <= q.end
      ? minutes >= q.start && minutes < q.end : minutes >= q.start || minutes < q.end);
    return `сейчас ${time} по этой зоне${active ? ' · тихие часы действуют' : ''}`;
  } catch {
    return 'Время для этой зоны недоступно';
  }
}

export function pushReachText(status: RpcData<'pushStatus'>) {
  if (status.plugin === 'disabled') return 'Плагин push-notifications выключен';
  if (status.plugin === 'missing') return 'Плагин push-notifications не установлен';
  if (status.hints.includes('register_mobile')) return 'На телефон уведомления не придут: устройство не зарегистрировано';
  if (status.hints.includes('mobile_disabled')) return 'Мобильный канал выключен';
  if (status.reach === 'mobile') return 'Мобильный канал доступен';
  if (status.channels.mobile.enabled && status.channels.mobile.devices === null) return 'Доступность мобильного канала неизвестна';
  if (status.reach === 'open_clients_only') return 'Доставка доступна в открытых клиентах bb';
  return status.plugin === 'unavailable' ? 'Доступность каналов неизвестна' : 'Нет доступных каналов доставки';
}

export function snoozeOptions(now: number) {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { label: 'На 2 часа', until: now + 2 * 60 * 60_000 },
    { label: 'Завтра, 09:00', until: tomorrow.getTime() },
  ].map(option => ({ ...option, localTime: fullTime(option.until) }));
}

export function inboxBadge(counts?: { open: number; urgent: number }, readFailed = false): ExperimentalBadge | null {
  if (readFailed || !counts?.open) return null;
  return { count: counts.open, tone: counts.urgent ? 'warning' : 'neutral', label: `Требуют внимания: ${counts.open}` };
}

export function attentionBadge(data?: AttentionCounts, stale = false): ExperimentalBadge | null {
  if (!data?.total) return null;
  const { total, tone, open, pendingRoots, unreadRoots, pendingApprovals, tripped } = data;
  const label = [`Входящие: ${open}`, `Ожидают ответа: ${pendingRoots}`, `Непрочитанные чаты: ${unreadRoots}`,
    pendingApprovals ? `Одобрения L3: ${pendingApprovals}` : '', tripped ? `Растяжки: ${tripped}` : ''].filter(Boolean).join(' · ');
  return { count: total, tone, label: stale ? label + ' · Данные устарели' : label };
}

export function rootAttention(data?: Pick<AttentionCounts, 'pendingRoots' | 'unreadRoots'>) {
  if (data?.pendingRoots) return { tone: 'warning', label: 'Чат ожидает ответа' };
  if (data?.unreadRoots) return { tone: 'neutral', label: 'Непрочитанный чат' };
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
  list: (assistantId: string): RpcInput<'routineList'> => ({ assistantId }),
  create: (assistantId: string, requestId: string, spec: RoutineSpec): RpcInput<'routineCreate'> => ({ assistantId, requestId, spec }),
  attach: (assistantId: string, requestId: string, target: WatchTarget): RpcInput<'routineAttach'> => ({ assistantId, requestId, target }),
  update: (row: RoutineView, requestId: string, spec: Parameters<typeof routinePatchInput>[0], includeTrigger: boolean): RpcInput<'routineUpdate'> =>
    ({ ...routineCas(row, requestId), patch: routinePatchInput(spec, includeTrigger) }),
  setEnabled: (row: RoutineView, requestId: string, enabled: boolean): RpcInput<'routineSetEnabled'> =>
    ({ ...routineCas(row, requestId), enabled }),
  runNow: routineCas,
  history: routineHistoryInput,
  dryStart: routineCas,
  dryGet: (row: RoutineView, jobId: string): RpcInput<'routineDryGet'> => ({ ...routineKey(row), jobId }),
  detach: routineCas,
  delete: (row: RoutineView, requestId: string): RpcInput<'routineDelete'> => ({ ...routineCas(row, requestId), confirm: true }),
  retry: (row: RoutineView, requestId: string): RpcInput<'routineRetry'> => ({ ...routineKey(row), requestId: row.pendingRequestId ?? requestId }),
  candidates: (id: string, projectId: string): RpcInput<'watchCandidates'> => ({ id, ...(projectId ? { projectId } : {}) }),
};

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
