import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { fitsCodePoints, handoffLimits } from './handoff-text.ts';
import { localePreferences, locales } from './i18n.ts';

export const profileId = z.string().regex(/^(?:asst_[a-f0-9-]{36}|thr_[a-zA-Z0-9_-]+)$/);
const model = z.object({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(500),
  reasoningLevel: z.string().max(64),
  serviceTier: z.string().max(64).optional(),
});

export const preferences = z.object({
  projectId: z.string().min(1).nullable(),
  hostId: z.string().min(1).nullable(),
  model: model.nullable(),
});

const avatarId = z.string().max(80).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const avatarAppearance = {
  v: z.literal(1),
  color: z.string().max(32).regex(/^(?:[a-z][a-z0-9_-]*|#[a-fA-F0-9]{6})$/),
};

const avatarVariants = [
  z.object({ ...avatarAppearance, kind: z.literal('preset'), presetId: avatarId }),
  z.object({ ...avatarAppearance, kind: z.literal('icon'), icon: avatarId }),
  z.object({ ...avatarAppearance, kind: z.literal('emoji'), emoji: z.string().trim().min(1).max(32) }),
  z.object({ ...avatarAppearance, kind: z.literal('initials') }),
] as const;
export const assistantAvatar = z.discriminatedUnion('kind', avatarVariants);
export type AssistantAvatar = z.infer<typeof assistantAvatar>;

const profileInput = z.object({
  id: profileId,
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(3500),
  preferences,
});

const profile = profileInput.extend({
  instructionsRevision: z.int().nonnegative(),
  instructionsUpdatedAt: z.int().nonnegative().nullable(),
  profileRevision: z.int().nonnegative(),
  templateId: z.string().nullable(),
  onboardingState: z.enum(['none', 'offered', 'closed']),
  rootStartPending: z.literal(true).optional(),
  rootUnavailable: z.literal(true).optional(),
  threadId: z.string().nullable(),
  rootProjectId: z.string().optional(),
  avatar: assistantAvatar.nullable(),
  archived: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
export type AssistantProfile = z.infer<typeof profile>;
export type AssistantPreferences = z.infer<typeof preferences>;

const composerRequest = z.object({
  projectId: z.string().min(1),
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string(),
  permissionMode: z.string(),
  serviceTier: z.string().optional(),
  sessionOptions: z.record(z.string(), z.unknown()).optional(),
  executionInputSources: z.record(z.string(), z.unknown()),
  environment: z.looseObject({ type: z.string().min(1) }),
  input: z.array(z.looseObject({ type: z.string().min(1) })).min(1),
  sendAt: z.number().int().nonnegative().optional(),
});

export const watchErrorCode = z.enum([
  'NOT_FOUND', 'NO_THREAD', 'UNBOUND', 'ALREADY_BOUND', 'CONFLICT', 'BUSY', 'UNAVAILABLE',
  'INCOMPATIBLE', 'FORBIDDEN', 'TARGET_CHANGED', 'UNSUPPORTED', 'INVALID_CONFIG',
  'INVALID_SNAPSHOT', 'GITHUB', 'TIMEOUT', 'EXPIRED', 'INTERNAL', 'LIMIT_REACHED', 'LAUNCH_UNCERTAIN',
  'INVALID_AUTOMATION', 'ROUTINE_UNCERTAIN', 'SELECTION_MISMATCH', 'INVALID_COMMENT',
]);
export type WatchErrorCode = z.infer<typeof watchErrorCode>;

const message = z.string().max(300);
const failure = { code: watchErrorCode, message };
export const rpcFailure = z.strictObject({ ok: z.literal(false), ...failure, retryable: z.boolean(), currentRevision: z.int().nonnegative().optional(),
  reason: z.string().max(64).optional() });
export type RpcFailure = z.infer<typeof rpcFailure>;
export type Result<T> = { ok: true; data: T } | RpcFailure;

export function resultSchema<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), data }),
    rpcFailure,
  ]);
}

const projectId = z.string().max(128).regex(/^proj_[A-Za-z0-9_-]+$/);
const automationId = z.string().max(128).regex(/^auto_[A-Za-z0-9_-]+$/);
const revision = z.int().nonnegative();
const ms = z.int().nonnegative();
const idInput = { id: profileId };
const positiveInt = z.int().positive();
const mode = z.enum(['script', 'agent']);
const uuid = z.uuid();
const validNewAssistantId = profileId.refine(value =>
  value.startsWith('asst_') && uuid.safeParse(value.slice('asst_'.length)).success);

export const watchTarget = z.strictObject({ projectId, automationId });
export type WatchTarget = z.infer<typeof watchTarget>;

export const watchCandidate = z.strictObject({
  target: watchTarget,
  name: z.string(),
  mode,
  enabled: z.boolean(),
  match: z.enum(['target-thread', 'watch-env', 'manual']),
  updatedAt: ms.optional(),
});
export type Candidate = z.infer<typeof watchCandidate>;

export const watchTrigger = z.discriminatedUnion('triggerType', [
  z.strictObject({ triggerType: z.literal('schedule'), cron: z.string(), timezone: z.string() }),
  z.strictObject({ triggerType: z.literal('once'), runAt: ms }),
]);
export type WatchTrigger = z.infer<typeof watchTrigger>;

export const runView = z.strictObject({
  id: z.string(),
  startedAt: ms,
  finishedAt: ms.nullable(),
  trigger: z.enum(['schedule', 'manual']),
  status: z.enum(['running', 'succeeded', 'failed', 'skipped']),
  outcome: z.enum(['running', 'quiet', 'events', 'error', 'skipped', 'success']),
  count: z.int().nullable(),
  exitCode: z.int().nullable(),
  summary: message.nullable(),
  errorDetail: z.string().max(240).nullable().optional(),
  runThreadId: z.string().min(1).max(128).nullable().optional(),
});
export type RunView = z.infer<typeof runView>;

// Keep these rules aligned with the standalone automation, which only imports Node modules.
export const githubRepo = z.string().regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\/[A-Za-z0-9._][A-Za-z0-9._-]*$/).refine(value => {
  const [owner, repo] = value.split('/');
  return !/[\r\n]/.test(value) && repo !== undefined && owner.length <= 39 && repo.length <= 100 && repo !== '.' && repo !== '..';
});

const unique = (keys: string[]) => new Set(keys).size === keys.length;
export const watchConfigV1 = z.strictObject({
  version: z.literal(1),
  releases: z.array(githubRepo).max(10),
  pulls: z.array(z.strictObject({ repo: githubRepo, number: positiveInt })).max(30),
}).refine(({ releases, pulls }) => releases.length + pulls.length > 0, 'At least one target is required')
  .refine(({ releases }) => unique(releases.map(repo => repo.toLowerCase())), 'Duplicate release target')
  .refine(({ pulls }) => unique(pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`)), 'Duplicate pull target');
const githubBranch = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/)
  .refine(value => !value.includes('..') && !value.includes('@{') && !value.endsWith('.') && !value.endsWith('.lock')
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')));
const watchConfigV2 = z.strictObject({
  version: z.literal(2),
  releases: z.array(githubRepo).max(10),
  tags: z.array(githubRepo).max(10),
  branches: z.array(z.strictObject({ repo: githubRepo, branch: githubBranch })).max(10),
  pulls: z.array(z.strictObject({ repo: githubRepo, number: positiveInt })).max(30),
  repoPulls: z.array(githubRepo).max(10),
}).refine(config => {
  const total = config.releases.length + config.tags.length + config.branches.length + config.pulls.length + config.repoPulls.length;
  return total > 0 && total <= 40;
}, 'Watch configuration requires 1-40 targets')
  .refine(({ releases }) => unique(releases.map(repo => repo.toLowerCase())), 'Duplicate release target')
  .refine(({ tags }) => unique(tags.map(repo => repo.toLowerCase())), 'Duplicate tag target')
  .refine(({ repoPulls }) => unique(repoPulls.map(repo => repo.toLowerCase())), 'Duplicate repository pull target')
  .refine(({ branches }) => unique(branches.map(({ repo, branch }) => repo.toLowerCase() + '@' + branch)), 'Duplicate branch target')
  .refine(({ pulls }) => unique(pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`)), 'Duplicate pull target');
export const watchConfig = z.discriminatedUnion('version', [watchConfigV1, watchConfigV2]);
export type WatchConfig = z.infer<typeof watchConfig>;
export function watchTargetCount(config: WatchConfig) {
  return config.releases.length + config.pulls.length +
    (config.version === 2 ? config.tags.length + config.branches.length + config.repoPulls.length : 0);
}

export const watchAlert = z.strictObject({
  kind: z.enum(['release', 'tag', 'branch_commits', 'pr_opened', 'merged', 'closed', 'changes_requested', 'ci_failed']),
  repo: githubRepo,
  number: positiveInt.optional(),
  branch: githubBranch.optional(),
  url: z.string(),
  text: z.string(),
}).refine(({ repo, url }) => githubSourceMatches(url, repo),
  { error: 'Expected an HTTPS GitHub URL for this repository', path: ['url'] });
export type WatchAlert = z.infer<typeof watchAlert>;

export const dryReport = z.strictObject({
  version: z.literal(1),
  mode: z.literal('dry-run'),
  ok: z.literal(true),
  checkedAt: z.iso.datetime(),
  baseline: z.enum(['existing', 'missing']),
  previousCheckedAt: z.iso.datetime().nullable(),
  targets: z.strictObject({
    releases: z.int().min(0).max(10), pulls: z.int().min(0).max(30),
    tags: z.int().min(0).max(10).optional(), branches: z.int().min(0).max(10).optional(),
    repoPulls: z.int().min(0).max(10).optional(),
  }),
  alerts: z.array(watchAlert),
  wouldNotify: z.boolean(),
}).refine(report => report.wouldNotify === (report.alerts.length > 0), {
  error: 'wouldNotify must match the presence of alerts', path: ['wouldNotify'],
});
export type DryReport = z.infer<typeof dryReport>;

const assistantTag = () => ['assistants'];
export const entityId = z.string().min(1).max(128);
export const tellThreadIdPattern = /^thr_[A-Za-z0-9_-]+$/;

export function normalizeAllowedTellThreads(values: readonly string[]): string[] | null {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const id = value.trim();
    if (id.length > 128 || !tellThreadIdPattern.test(id)) return null;
    if (!seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return normalized;
}

export function parseAllowedTellThreadsJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    const parsed: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (id.length <= 128 && tellThreadIdPattern.test(id) && !seen.has(id) && parsed.length < 20) {
        seen.add(id);
        parsed.push(id);
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

export const handoffSourceTag = (threadId: string) => 'handoff-source:' + threadId;
const owner = { assistantId: profileId.max(128) };
const cursor = z.string().min(1).max(2048);
const autonomyLevel = z.enum(['L0', 'L1', 'L2', 'L3']);
export const egressScopeValues = ['allowlist_and_children', 'project', 'any'] as const;
const autonomyPolicy = z.strictObject({
  level: autonomyLevel, dailyBudget: z.int().min(1).max(20), loopWindowHours: z.int().min(1).max(72),
  quotaFloorPct: z.int().min(0).max(95), quotaAction: z.enum(['wait', 'reject']), respectQuiet: z.boolean(),
  allowedTellThreads: z.array(entityId).max(20),
  egressScope: z.enum(egressScopeValues).default('allowlist_and_children'),
  dailyEgressLimit: z.int().min(1).max(200).default(20),
});
export type AutonomyPolicy = z.infer<typeof autonomyPolicy>;
const autonomyState = autonomyPolicy.extend({
  autonomyRevision: revision, trippedAt: ms.nullable(), trippedReason: z.string().min(1).nullable(),
});
const autonomyMutation = { ...owner, expectedRevision: revision, requestId: uuid };
const globalFields = { maxParallel: z.int().min(1).max(10), decisionRetentionDays: z.int().min(7).max(365) };
const globalState = z.strictObject({
  ...globalFields, paused: z.boolean(), epoch: revision, pausedAt: ms.nullable(), revision, updatedAt: ms,
});
const pauseRoutine = z.strictObject({
  routineId: entityId, assistantId: entityId, wasEnabled: z.boolean(),
  pauseResult: z.enum(['pending', 'paused', 'already_paused', 'failed', 'missing']), resumedAt: ms.nullable(),
});
const pauseStopFailure = z.strictObject({
  threadId: entityId.nullable(), code: z.enum(['unavailable', 'failed', 'interrupted']),
});
const pauseState = globalState.pick({ paused: true, epoch: true, revision: true, pausedAt: true }).extend({
  activeAutonomousCount: revision, routines: z.array(pauseRoutine),
  activeCountUnavailable: z.boolean().optional(),
  pendingStopFailures: z.array(pauseStopFailure).optional(),
  stopFailuresRevision: revision.optional(),
});
const pauseSetResult = pauseState.extend({
  stoppedCount: revision, stopFailures: z.array(pauseStopFailure),
});
const detailFlag = { detail: z.literal(true).optional() };
const pauseResumeResult = z.strictObject({
  epoch: revision, items: z.array(z.strictObject({
    routineId: entityId,
    status: z.enum(['resumed', 'already_resumed', 'ineligible', 'changed', 'archived', 'missing', 'failed']),
  })).max(50),
});
const quotaSnapshot = z.strictObject({
  resourceId: entityId, pluginId: entityId, providerId: entityId, hostId: entityId.nullable(),
  status: z.enum(['ok', 'unknown', 'error', 'not_installed', 'unauthenticated', 'expired']),
  remainingPct: z.number().min(0).max(100).nullable(), resetsAt: ms.nullable(),
  observedAt: ms.nullable(), fetchedAt: ms,
});
const sessionDigest = z.string().regex(/^[a-f0-9]{64}$/);
const sessionMode = z.enum(['release', 'clear']);
const sessionStatus = z.strictObject({
  status: z.enum(['fresh', 'stale', 'applying', 'unknown']), desiredDigest: sessionDigest,
  confirmedDigest: sessionDigest.nullable(), preparedDigest: sessionDigest.nullable(),
  omittedActiveCount: revision, canRelease: z.boolean(), canClear: z.boolean(),
  blockedReason: z.string().optional(), presumedByIdleReaper: z.boolean(),
});
export const sessionTag = (assistantId: string) => 'session:' + assistantId;
const decisionAction = z.enum(['launch', 'approval', 'egress', 'pause', 'resume', 'tripwire', 'config_apply']);
const decisionOutcome = z.enum(['pending', 'allowed', 'deferred', 'rejected', 'approved', 'denied', 'stopped', 'expired']);
const decisionPolicy = z.string().min(1);
const decision = z.strictObject({
  id: entityId, epoch: revision, assistantId: entityId.nullable(), level: autonomyLevel.nullable(),
  action: decisionAction, policy: decisionPolicy, outcome: decisionOutcome, reason: z.string(),
  sourceItemId: entityId.nullable(), threadId: entityId.nullable(), dedupeKey: z.string().nullable(),
  deferredUntil: ms.nullable(), expiresAt: ms.nullable(), metadata: z.json(), createdAt: ms, updatedAt: ms,
});
export type DecisionView = z.infer<typeof decision>;
export const approvalKind = z.enum(['git_commit', 'git_push', 'pr_create', 'pr_ready', 'pr_merge', 'pr_comment', 'file_edit', 'command']);
const approvalStatus = z.enum(['pending', 'approved', 'denied', 'executing', 'executed', 'failed', 'uncertain', 'cancelled', 'expired']);
export const approvalParameters = z.strictObject({
  kind: approvalKind,
  title: z.string().trim().min(1).max(160),
  plan: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
  risk: z.string().trim().min(1).max(400),
  files: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
  diffExcerpt: z.string().max(16000).optional(),
  target: z.strictObject({
    repo: githubRepo.optional(), prNumber: positiveInt.optional(), ref: z.string().trim().min(1).max(256).optional(),
    headSha: z.string().regex(/^[0-9a-f]{7,40}$/).optional(), mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(),
  }).optional(),
  rollback: z.string().trim().min(1).max(500).optional(),
});
export type ApprovalParameters = z.infer<typeof approvalParameters>;
export const approvalRendererId = 'action-approval';
const approvalIdFields = { approvalId: uuid };
const approvalProof = { ...approvalIdFields, nonce: uuid, hash: z.string().length(64).regex(/^[0-9a-f]+$/) };
const approvalAnswer = { choice: z.enum(['approve', 'deny']), note: z.string().trim().max(1000).optional() };
export const approvalFormPayload = approvalParameters.extend({ ...approvalProof, expiresAt: ms });
export type ApprovalFormPayload = z.infer<typeof approvalFormPayload>;
export const approvalFormAnswer = z.strictObject({ ...approvalProof, ...approvalAnswer });
export const approvalExecution = z.strictObject({
  status: z.enum(['executed', 'failed', 'uncertain']), message: z.string().min(1).max(500),
});
export type ApprovalExecution = z.infer<typeof approvalExecution>;
const approvalSummary = z.strictObject({
  ...approvalIdFields, decisionId: uuid, assistantId: owner.assistantId, threadId: entityId, kind: approvalKind,
  title: approvalParameters.shape.title, status: approvalStatus, revision, createdAt: ms, expiresAt: ms,
  decidedAt: ms.nullable(), executedAt: ms.nullable(),
});
const approvalDetail = approvalSummary.extend({
  payload: approvalParameters, note: approvalAnswer.note.unwrap().nullable(),
  execution: approvalExecution.nullable(), canApprove: z.boolean(),
});
export const approvalTags = ['approvals', 'attention', 'decisions'];
export const autonomyTag = (assistantId: string) => 'autonomy:' + assistantId;
const inboxStatus = z.enum(['open', 'snoozed', 'resolved']);
export function githubSourceMatches(url: string, repo: string, path?: string) {
  if (!/^https:\/\//i.test(url) || /[\s\\\p{Cc}]/u.test(url)) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.hostname !== 'github.com' || parsed.port || parsed.username || parsed.password || parsed.search) return false;
  const encodedPath = parsed.pathname;
  const parts = encodedPath.split('/').slice(1);
  if (parts.length < 3 || `${parts[0]}/${parts[1]}`.toLowerCase() !== repo.toLowerCase()) return false;
  const rest = parts.slice(2);
  const exact = (expected: string) => path === undefined || path === expected;
  try {
    if (rest[0] === 'pull' && rest.length === 2 && /^[1-9]\d*$/.test(rest[1])) {
      const fragment = parsed.hash;
      if (fragment && !/^#(?:discussion_r|issuecomment-|pullrequestreview-)\d+$/.test(fragment)) return false;
      return path === undefined || (!fragment && exact('pull/' + rest[1]));
    }
    if (parsed.hash) return false;
    if (rest[0] === 'releases' && rest[1] === 'tag' && rest.length >= 3) {
      const tag = decodeURIComponent(rest.slice(2).join('/'));
      return tag !== '@' && !tag.endsWith('.') && !tag.includes('..') && !tag.includes('@{')
        && !/[\s\\~^:?*\[\p{Cc}]/u.test(tag) && !/%(?:25)*(?:2e|2f|5c)/i.test(tag)
        && tag.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
        && exact('releases/tag/' + tag);
    }
    if (rest[0] === 'tree' && rest.length >= 2) {
      const branch = decodeURIComponent(rest.slice(1).join('/'));
      return !!branch && !branch.includes('..') && !branch.includes('@{') && !branch.endsWith('.') && !branch.endsWith('.lock')
        && !/[\s\\~^:?*\[\p{Cc}]/u.test(branch) && !/%(?:25)*(?:2e|2f|5c)/i.test(branch)
        && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
        && exact('tree/' + branch);
    }
    if (rest[0] === 'compare' && rest.length === 2 && /^[0-9a-f]{7,40}\.\.\.[0-9a-f]{7,40}$/.test(rest[1]))
      return exact('compare/' + rest[1]);
    if (rest[0] === 'commit' && rest.length === 2 && /^[0-9a-f]{7,40}$/.test(rest[1]))
      return exact('commit/' + rest[1]);
  } catch { return false; }
  return false;
}

export const sourceRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat') }),
  z.strictObject({ kind: z.literal('github'), repo: githubRepo, url: z.string().max(2048) })
    .refine(({ repo, url }) => githubSourceMatches(url, repo)),
]);
export const workOutcome = z.enum(['done', 'blocked', 'needs_decision', 'needs_input', 'failed', 'settled']);
const inboxItem = z.strictObject({
  id: entityId, ...owner, source: z.enum(['watch', 'assistant', 'work']), kind: z.enum(['event', 'launch_proposal', 'work_result']),
  workOutcome: workOutcome.nullable(),
  dedupeKey: z.string().min(1).max(160), title: z.string().min(1).max(120), evidence: z.string().max(2000),
  sourceRef, recommendation: z.string().max(800).nullable(), importance: z.enum(['normal', 'urgent']),
  status: inboxStatus, snoozedUntil: ms.nullable(), workThreadId: entityId.nullable(),
  createdAt: ms, updatedAt: ms, lastSeenAt: ms, revision,
}).refine(item => (item.status === 'snoozed') === (item.snoozedUntil !== null))
  .refine(item => (item.kind === 'work_result') === (item.workOutcome !== null))
  .refine(item => (item.kind === 'work_result') === (item.source === 'work'))
  .refine(item => item.kind !== 'work_result' || item.workThreadId !== null);
export type InboxItem = z.infer<typeof inboxItem>;
const memoryContent = {
  key: z.string().trim().min(1).max(64), title: z.string().trim().min(1).max(80),
  body: z.string().min(1).max(1000), pinned: z.boolean(), active: z.boolean(),
};
const memoryFields = { ...owner, ...memoryContent };
export const maxMemoryBlocks = 32;
export const maxStateMemoryBlocks = 4;
export const maxStateMemoryChars = 600;
export const stateMemoryKeyPattern = /^state\/[a-z0-9][a-z0-9._-]{0,57}$/;
const memoryBlock = z.strictObject({
  ...memoryFields, id: entityId, source: z.enum(['user', 'assistant', 'assistant_state']), createdAt: ms, updatedAt: ms, revision,
});
export type MemoryBlock = z.infer<typeof memoryBlock>;
const branch = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('existing'), name: z.string().min(1).max(1024) }),
  z.strictObject({ kind: z.literal('new'), baseBranch: z.string().min(1).max(1024) }),
]);
const workspace = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('personal') }),
  z.strictObject({ type: z.literal('unmanaged'), path: z.string().max(32768).nullable(), branch: branch.optional() }),
  z.strictObject({ type: z.literal('managed-worktree'), baseBranch: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('named'), name: z.string().min(1).max(1024) }),
    z.strictObject({ kind: z.literal('default') }),
  ]) }),
]);
const environment = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('project-default') }),
  z.strictObject({ type: z.literal('reuse'), environmentId: entityId }),
  z.strictObject({ type: z.literal('host'), hostId: entityId.optional(), workspace }),
  z.strictObject({ type: z.literal('provider'), environmentProviderId: entityId, inputs: z.json().default(null),
    machine: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('existing'), hostId: entityId }),
      z.strictObject({ type: z.literal('new'), machineProviderId: entityId, inputs: z.json().default(null) }),
    ]).optional(),
  }),
]);
const visibility = z.literal('agent-only').optional();
const attachment = { path: z.string().min(1).max(32768), hostId: entityId.optional(), sourceProjectId: entityId.optional(), visibility };
const label = z.string().max(32768);
const mention = z.strictObject({
  start: z.int().nonnegative(), end: z.int().nonnegative(),
  resource: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('thread'), label, threadId: entityId, projectId: entityId.optional() }),
    z.strictObject({ kind: z.literal('project'), label, projectId: entityId }),
    z.strictObject({ kind: z.literal('section'), label, sectionId: entityId }),
    z.strictObject({ kind: z.literal('path'), label, path: attachment.path,
      entryKind: z.enum(['directory', 'file']), source: z.enum(['thread-storage', 'workspace']) }),
    z.strictObject({ kind: z.literal('command'), label, name: label, argumentHint: label.nullable(),
      origin: z.enum(['builtin', 'project', 'user']), source: z.enum(['command', 'skill']), trigger: z.enum(['/', '$']) }),
    z.strictObject({ kind: z.literal('plugin'), label, pluginId: entityId, itemId: label, icon: label.nullable().optional() }),
    z.strictObject({ kind: z.literal('attachment'), label, path: attachment.path }),
  ]),
});
const promptInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().max(2 ** 20), mentions: z.array(mention).default([]), visibility }),
  z.strictObject({ type: z.literal('image'), url: z.string().min(1).max(8 * 2 ** 20), visibility }),
  z.strictObject({ type: z.literal('localImage'), ...attachment }),
  z.strictObject({ type: z.literal('localFile'), ...attachment, mimeType: entityId.optional(),
    name: z.string().max(1024).optional(), sizeBytes: ms.optional() }),
]);
const inputSource = z.enum(['explicit', 'client-preference']).optional();
const workRequest = z.strictObject({
  projectId, providerId: entityId, model: z.string().min(1).max(500), reasoningLevel: z.string().max(128),
  permissionMode: z.enum(['auto', 'accept-edits', 'full']), serviceTier: z.string().max(128).optional(),
  sessionOptions: z.record(entityId, z.union([z.string().max(8192), z.boolean()])).optional(),
  executionInputSources: z.strictObject({ providerId: inputSource, model: inputSource, reasoningLevel: inputSource,
    serviceTier: inputSource, permissionMode: inputSource }),
  environment, input: z.array(promptInput).min(1), sendAt: ms.optional(),
});
export const interviewLaunchSelection = workRequest.pick({
  projectId: true, environment: true, providerId: true, model: true, reasoningLevel: true,
  serviceTier: true, permissionMode: true,
});
export type InterviewLaunchSelection = z.infer<typeof interviewLaunchSelection>;
const counts = { open: revision, urgent: revision };
const workPreferences = preferences.strict().extend({ model: model.strict().nullable() });
const handoffSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('thread'), threadId: entityId }),
  z.strictObject({ kind: z.literal('message'), threadId: entityId, seq: positiveInt, messageId: entityId,
    selectedText: z.string().min(1).max(handoffLimits.selectedText * 2)
      .refine(text => fitsCodePoints(text, handoffLimits.selectedText)).optional() }),
]);
export type HandoffSource = z.infer<typeof handoffSource>;
export const handoffExecution = workRequest.omit({ input: true, sendAt: true });
const handoffDestination = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('existing'), rootThreadId: entityId }),
  z.strictObject({ kind: z.literal('first'), preferences: workPreferences }),
]);
const handoffCard = {
  threadId: entityId, projectId: entityId, projectName: z.string(), title: z.string(),
  attachment: z.string(), truncated: z.boolean(),
};
const handoffPreview = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('thread'), ...handoffCard, hasOutput: z.boolean() }),
  z.strictObject({ kind: z.literal('message'), ...handoffCard, role: z.enum(['user', 'assistant']), seq: positiveInt }),
]);
const handoffTicket = { ticket: uuid };
const handoffConfirmation = { ...handoffTicket, requestId: uuid, comment: z.string().max(handoffLimits.bytes) };
const wake = { serverNow: ms, nextWakeAt: ms.nullable() };
const itemId = { itemId: entityId };
const editBlock = { blockId: entityId, expectedRevision: revision };
const workState = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['ready', 'submitting', 'uncertain', 'failed']) }),
  z.strictObject({ state: z.literal('linked'), threadId: entityId, resultItemId: entityId.nullable().optional(),
    availability: z.enum(['active', 'archived', 'deleted', 'unavailable']), canSpawnChild: z.boolean().optional() }),
]);
const observeState = z.enum(['linked', 'working', 'waiting', 'reported', 'settled_idle', 'failed', 'gone']);
export const prView = z.strictObject({
  number: positiveInt, title: z.string().max(300), state: z.enum(['draft', 'open', 'merged', 'closed']),
  url: z.string().max(2048), headRefName: z.string().max(256), checks: z.enum(['passing','failing','pending','no_checks','unknown']),
  review: z.enum(['approved','changes_requested','review_required','review_requested','none']), attention: z.string().max(32),
});
export const unsafeChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}]/u;
export const reportLine = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !unsafeChars.test(value) && !/[\r\n]/.test(value));
export const httpsUrl = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return /^https:\/\/[^/]/i.test(value) && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.hostname.includes('.') && !/^[\d.]+$/.test(url.hostname) && !unsafeChars.test(value) && !/[\s\\\p{Cc}]/u.test(value);
  } catch { return false; }
});
export const ghPull = httpsUrl.refine(value => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(value)
  && new URL(value).href === value);
const artifactLabel = reportLine(120);
export const artifactView = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('url'), label: artifactLabel, url: httpsUrl }),
  z.strictObject({ kind: z.literal('pull_request'), label: artifactLabel.optional(),
    url: ghPull }),
  z.strictObject({ kind: z.literal('commit'), label: artifactLabel.optional(), sha: z.string().regex(/^[0-9a-f]{7,40}$/) }),
  z.strictObject({ kind: z.literal('file'), label: artifactLabel.optional(),
    path: reportLine(512).refine(value => !/^(?:[\\/]|[A-Za-z]:)/.test(value) && !value.split(/[\\/]/).includes('..')) }),
]);
const candidateIndex = z.int().min(0).max(4);
const reportView = z.strictObject({
  id: entityId, seq: positiveInt, status: z.enum(['done','blocked','needs_decision']), summary: z.string().max(2000),
  artifacts: z.array(artifactView).max(10), followups: z.array(z.string().max(300)).max(8),
  memoryCandidates: z.array(z.strictObject({ index: candidateIndex, key: z.string().max(64), title: z.string().max(80),
    body: z.string().max(1000), accepted: z.strictObject({ blockId: entityId, at: ms }).nullable() })).max(5),
  createdAt: ms,
});
const pushMode = z.enum(['off','urgent_only','blocked_and_urgent']);
const minute = z.int().min(0).max(1439);
const quietHours = z.strictObject({ start: minute, end: minute });
const dailyLimit = z.int().min(1).max(50);
const channels = z.array(z.enum(['web','desktop','mobile']));
const channelSettings = z.strictObject({ enabled: z.boolean() });
const timezone = z.string().min(1).max(64).refine(value => {
  if (/^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
const pushFields = { mode: pushMode, quietHours: quietHours.refine(q => q.start !== q.end).nullable(), timezone, dailyLimit };
const catalogOption = z.object({ id: z.string(), name: z.string() });

const cron = z.string().trim().min(1).max(100).refine(value => {
  const fields = value.toUpperCase().split(/\s+/);
  if (fields.length !== 5) return false;
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const names = [
    [], [], [], 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' '),
    'SUN MON TUE WED THU FRI SAT'.split(' '),
  ];
  return fields.every((field, index) => {
    const [min, max] = bounds[index];
    const number = (part: string) => /^\d+$/.test(part) ? Number(part) : names[index].indexOf(part) + 1 - Number(index === 4);
    const valid = (part: string) => number(part) >= min && number(part) <= max && (/^\d+$/.test(part) || names[index].includes(part));
    return field.split(',').every(part => {
      if ((index === 2 && /^(?:L|[1-9]\d?W)$/.test(part)) ||
          (index === 4 && /^(?:[0-7]|[A-Z]{3})(?:L|#[1-5])$/.test(part)))
        return part === 'L' || valid(part.replace(/(?:W|L|#[1-5])$/, ''));
      const match = /^(\*|\?|[A-Z]{3}|\d+)(?:-([A-Z]{3}|\d+))?(?:\/(\d+))?$/.exec(part);
      if (!match) return false;
      const [, start, end, step] = match;
      if (step && (Number(step) < 1 || Number(step) > max)) return false;
      return start === '*' || start === '?' ? !end : valid(start) && (!end || valid(end) && number(start) <= number(end));
    });
  });
}, 'Invalid five-field cron expression');
export const routineTrigger = z.discriminatedUnion('triggerType', [
  z.strictObject({ triggerType: z.literal('schedule'), cron, timezone: z.string().min(1).max(100).refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return !/^[+-]/.test(value); } catch { return false; }
  }) }),
  z.strictObject({ triggerType: z.literal('once'), runAt: positiveInt }),
]);
const routineName = reportLine(200);
const ritualPrompt = z.string().trim().min(1).max(3500).refine(value => !unsafeChars.test(value));
const routineSpecBase = { projectId, name: routineName, trigger: routineTrigger, enabled: z.boolean() };
export const routineSpec = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('watcher'), ...routineSpecBase, watchConfig }),
  z.strictObject({ kind: z.literal('ritual'), ...routineSpecBase, prompt: ritualPrompt }),
]);
export type RoutineSpec = z.infer<typeof routineSpec>;
const seedFields = { name: routineName, trigger: routineTrigger.nullable() };
export const routineSeed = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('watcher'), ...seedFields, watchConfig: watchConfig.optional() }),
  z.strictObject({ kind: z.literal('ritual'), ...seedFields, prompt: ritualPrompt }),
]);
export type RoutineSeed = z.infer<typeof routineSeed>;
const seedKey = { ...owner, seedId: uuid };
const seedCas = { ...seedKey, expectedRevision: positiveInt };
const seedView = z.strictObject({ ...seedKey, revision: positiveInt, seed: routineSeed });
export type RoutineSeedView = z.infer<typeof seedView>;
export const routineId = z.string().regex(/^routine_[a-f0-9]{32}$/);
const routineKey = { ...owner, routineId };
const routineCas = { ...routineKey, expectedRevision: revision, requestId: uuid };
const routinePatch = z.strictObject({
  name: routineName.optional(), trigger: routineTrigger.optional(), watchConfig: watchConfig.optional(),
  prompt: ritualPrompt.optional(),
}).refine(patch => Object.values(patch).some(value => value !== undefined));
export const routineView = z.strictObject({
  ...routineKey, projectId: projectId.nullable(), automationId: automationId.nullable(),
  kind: z.enum(['watcher', 'ritual', 'legacy']), revision,
  state: z.enum(['draft', 'pending', 'waiting_root', 'ready', 'uncertain', 'failed', 'detached', 'deleted']),
  spec: routineSpec.nullable(),
  automation: z.strictObject({ name: z.string(), enabled: z.boolean(), trigger: watchTrigger,
    nextRunAt: ms.nullable(), lastRunStatus: runView.shape.status.nullable(), lastError: z.string().max(240).nullable() }).nullable(),
  health: watchErrorCode.nullable(),
  legacyWatch: z.literal(true).optional(),
  actions: z.array(z.enum(['open_root', 'update', 'set_enabled', 'run', 'dry_run', 'detach', 'delete', 'retry', 'sync'])),
  pendingRequestId: uuid.nullable(),
  check: z.strictObject({
    routineId: entityId, hasSchedule: z.boolean().nullable(), localEnabled: z.boolean().nullable(),
    externalEnabled: z.boolean().nullable(),
    configAligned: z.enum(['healthy', 'conflict', 'unchecked', 'unavailable']),
    checkedAt: ms.nullable(), checkDepth: z.enum(['none', 'summary', 'full']),
    lastOutcome: z.enum(['running', 'succeeded', 'failed', 'skipped', 'cancelled']).nullable(),
    lastTick: z.enum(['quiet', 'changed', 'stale']).nullable(),
    externalVersion: z.string().nullable(), changedFields: z.array(z.string()),
    executionDrift: z.boolean().nullable(), externalPrompt: z.string().optional(),
  }).optional(),
});
export type RoutineView = z.infer<typeof routineView>;
const attentionCounts = z.strictObject({
  ...counts, unreadRoots: revision, pendingRoots: revision, pendingApprovals: revision, tripped: revision, total: revision,
  suggestedMemory: revision, routineSeeds: revision,
  tone: z.enum(['neutral', 'warning', 'critical']),
});
export type AttentionCounts = z.infer<typeof attentionCounts>;
const attentionSummary = attentionCounts.extend({
  byAssistant: z.record(owner.assistantId, attentionCounts), paused: z.boolean(), ...wake,
});
export type AttentionSummary = z.infer<typeof attentionSummary>;
const routineResult = resultSchema(routineView);
const routineTags = ({ assistantId }: { assistantId: string }) => ['routines', assistantId];
const routineDryState = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('running') }),
  z.strictObject({ state: z.literal('failed'), ...failure }),
  z.strictObject({ state: z.literal('done'), report: dryReport.safeExtend({
    alerts: z.array(watchAlert.safeExtend({ importance: z.enum(['normal', 'urgent']) })),
  }) }),
]);

const interviewKey = { interviewId: uuid };
const interviewCas = { ...interviewKey, expectedRevision: revision };
const interviewState = z.enum(['starting', 'open', 'archived', 'uncertain', 'failed']);
const interviewView = z.strictObject({ ...interviewKey, threadId: entityId.optional(), state: interviewState, revision,
  mode: z.enum(['create', 'template', 'target']), targetAssistantId: profileId.optional(),
  sourceTemplateId: z.string().max(80).optional(), sourceTemplateRevision: positiveInt.optional() });
const blueprintBase = { version: z.literal(1), rationale: z.string().trim().min(1).max(800) };
const newProfile = profileInput.omit({ id: true }).strict().extend({
  preferences: workPreferences,
  avatar: z.discriminatedUnion('kind', [avatarVariants[0].strict(), avatarVariants[1].strict(),
    avatarVariants[2].strict(), avatarVariants[3].strict()]).nullable(),
});
const oneOffFields = { outcome: z.literal('one_off'), initialPrompt: z.string().trim().min(1).max(32768), preferences: workPreferences };
const toBb = { destination: z.literal('bb') };
const toWork = { destination: z.literal('work'), ...owner };
const templateMemory = z.array(z.strictObject(memoryContent)).max(maxMemoryBlocks)
  .refine(blocks => unique(blocks.map(b => b.key)), 'Duplicate memory key');
const templatePush = z.strictObject(pushFields);
const assistantFields = { profile: newProfile, push: templatePush, modelRationale: z.string().trim().min(1).max(240).optional() };
const newAssistantBlueprint = z.strictObject({ ...blueprintBase, ...assistantFields, outcome: z.literal('new_assistant'),
  memory: templateMemory, routines: z.array(routineSpec).max(8), routineSeeds: z.array(routineSeed).max(8).optional() });
const memoryOp = z.strictObject({ block: z.strictObject(memoryContent), expectedRevision: revision.nullable() });
const seedOp = z.strictObject({ seed: routineSeed, seedId: uuid.nullable(), expectedRevision: positiveInt.nullable() })
  .refine(op => (op.seedId === null) === (op.expectedRevision === null));
const updateAssistantBlueprint = z.strictObject({ ...blueprintBase, ...assistantFields, outcome: z.literal('update_assistant'),
  memoryOps: z.array(memoryOp).max(maxMemoryBlocks).refine(ops => unique(ops.map(op => op.block.key))),
  seedOps: z.array(seedOp).max(8).refine(ops => unique(ops.flatMap(op => op.seedId === null ? [] : [op.seedId]))) });
export const blueprintSchema = z.discriminatedUnion('outcome', [
  newAssistantBlueprint,
  updateAssistantBlueprint,
  z.strictObject({ ...blueprintBase, outcome: z.literal('add_routine'), ...owner, routine: routineSpec }),
  z.discriminatedUnion('destination', [
    z.strictObject({ ...blueprintBase, ...oneOffFields, ...toBb }),
    z.strictObject({ ...blueprintBase, ...oneOffFields, ...toWork }),
  ]),
]);
export type Blueprint = z.infer<typeof blueprintSchema>;
export type AssistantBlueprint = Extract<Blueprint, { outcome: 'new_assistant' }>;
export type AssistantUpdate = Extract<Blueprint, { outcome: 'update_assistant' }>;
export const blueprintSet = z.strictObject({ expectedRevision: revision, blueprint: blueprintSchema });
const appliedRoutine = z.strictObject({ routineId, name: routineName, kind: z.enum(['watcher', 'ritual']),
  status: routineView.shape.state, message: message.optional() });
export const blueprintApplyResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('new_assistant'), ...owner, routines: z.array(appliedRoutine).max(8) }),
  z.strictObject({ outcome: z.literal('update_assistant'), ...owner, profileRevision: revision,
    changedMemoryKeys: z.array(memoryContent.key).max(maxMemoryBlocks), seedIds: z.array(uuid).max(8) }),
  z.strictObject({ outcome: z.literal('add_routine'), ...owner, routine: appliedRoutine }),
  z.discriminatedUnion('destination', [
    z.strictObject({ ...oneOffFields, ...toBb }),
    z.strictObject({ ...oneOffFields, ...toWork }),
  ]),
]);
export type BlueprintApplyResult = z.infer<typeof blueprintApplyResult>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const targetRevisions = { profileRevision: revision, instructionsRevision: revision, pushRevision: revision };
const memoryPair = z.strictObject({ before: memoryOp.shape.block.nullable(), after: memoryOp.shape.block, currentRevision: revision.nullable() });
const seedPair = z.strictObject({ before: routineSeed.nullable(), after: routineSeed, currentRevision: positiveInt.nullable() });
const storedPush = templatePush.extend({ timezone: templatePush.shape.timezone.nullable() });
const targetDiff = z.strictObject({
  profile: z.strictObject({ before: newProfile, after: newProfile }),
  push: z.strictObject({ before: storedPush, after: templatePush }),
  memory: z.array(memoryPair), seeds: z.array(seedPair), preservedMemory: z.array(memoryContent.key),
  preservedSeeds: z.array(seedView.pick({ seedId: true, seed: true })),
  preservedRoutines: z.array(z.strictObject({ routineId, kind: routineView.shape.kind, name: routineName.nullable() })),
  operationConflict: z.boolean(),
});
const blueprintView = z.strictObject({ ...interviewKey, revision, blueprint: blueprintSchema.nullable(), applied: z.boolean(),
  applyResult: blueprintApplyResult.nullable(), memoryBudget: z.strictObject({ includedKeys: z.array(memoryContent.key),
    usedPromptChars: revision, omittedActiveCount: revision }).nullable(),
  diff: targetDiff.optional(), stale: z.boolean().optional(), baseDigest: digest.optional(), currentDigest: digest.optional(),
  profileRevision: revision.optional(), instructionsRevision: revision.optional(), pushRevision: revision.optional(),
  currentRootId: entityId.nullable().optional() });
const interviewTags = ({ interviewId }: { interviewId: string }) => ['interviews', 'interview:' + interviewId];
const blueprintTags = ({ interviewId }: { interviewId: string }) => ['blueprint', interviewId];
export const catalogId = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const architectCursor = z.string().max(160).regex(/^[a-f0-9]{64}\.[a-f0-9]{64}\.[1-9][0-9]*$|^[a-f0-9]{64}\.[1-9][0-9]*$/);
export const architectCatalogInput = z.strictObject({ after: profileId.optional(),
  target: z.strictObject({ projectId, repo: githubRepo, number: positiveInt.optional() }).optional(),
  providerId: catalogId.optional(), modelAfter: architectCursor.optional(), targetAfter: architectCursor.optional() });
export const catalogModelId = z.string().max(500).regex(/^@?[A-Za-z0-9][A-Za-z0-9_.+-]*(?:\/@?[A-Za-z0-9][A-Za-z0-9_.+-]*)*(?::[A-Za-z0-9_.+-]+)?$/);
export const modelEffort = z.string().max(64).regex(/^(?:[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*)?$/);
export const modelRoute = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host'), hostId: catalogId, projectId: catalogId.optional() }),
  z.strictObject({ kind: z.literal('environment'), environmentId: catalogId }),
]);
const modelTier = z.enum(['light', 'balanced', 'deep']);
const recommendationTier = z.enum([...modelTier.options, 'architect']);
const modelSelection = z.strictObject({ providerId: catalogId, model: catalogModelId, reasoningLevel: modelEffort,
  serviceTier: catalogId.optional() });
const catalogEntry = z.strictObject({ providerId: catalogId, model: catalogModelId, tier: modelTier,
  confidence: z.enum(['family', 'fallback']), isDefault: z.boolean(), selectedOnly: z.boolean(),
  reasoningDiscovery: z.enum(['known', 'unknown']), reasoningLevels: z.array(modelEffort).max(32),
  serviceTiers: z.array(catalogId).max(32) });
const modelProvider = z.strictObject({ id: catalogId, scope: z.enum(['host', 'workspace']),
  status: z.enum(['ready', 'workspace_required', 'empty', 'missing_executable', 'auth_required', 'provider_unavailable', 'timeout', 'failed']) });
const modelReason = z.strictObject({ code: z.enum(['manual', 'manual_unavailable', 'project_provider', 'global_provider',
  'provider_order', 'fallback_provider', 'no_match']), message });
const catalogPlacement = z.strictObject({ route: modelRoute, hostId: catalogId, hostName: z.string().max(128),
  projectId: catalogId.nullable(), projectName: z.string().max(128).nullable() });
const modelCatalogInput = z.strictObject({ route: modelRoute, tier: recommendationTier,
  providerId: catalogId.optional(), selectedModel: catalogModelId.optional(), reasoningLevel: modelEffort.optional(),
  serviceTier: catalogId.optional(), cursor: z.string().max(80).regex(/^[a-f0-9]{64}\.[1-9][0-9]*$/).optional(),
  refresh: z.literal(true).optional() }).refine(input =>
  (input.selectedModel === undefined || input.providerId !== undefined) &&
  (input.reasoningLevel === undefined || input.selectedModel !== undefined) &&
  (input.serviceTier === undefined || input.reasoningLevel !== undefined) &&
  (!input.refresh || (input.reasoningLevel !== undefined && input.cursor === undefined)) && z.json().safeParse(input).success);
const modelCatalogOutput = z.strictObject({ placement: catalogPlacement, providers: z.array(modelProvider).max(128),
  selectedEntry: catalogEntry.nullable(),
  models: z.array(catalogEntry).max(25), shortlist: z.array(catalogEntry).max(8),
  recommendation: modelSelection.nullable(), reason: modelReason, manualReason: modelReason.nullable(),
  automaticRecommendation: modelSelection.nullable(), automaticReason: modelReason,
  nextCursor: z.string().max(80).nullable() });
export type ModelRoute = z.infer<typeof modelRoute>;
export type ModelPlacement = z.infer<typeof catalogPlacement>;
export type ModelCatalogEntry = z.infer<typeof catalogEntry>;
export type ModelProvider = z.infer<typeof modelProvider>;
export type ModelSelection = z.infer<typeof modelSelection>;
export type ModelRecommendationTier = z.infer<typeof recommendationTier>;
export type ModelReason = z.infer<typeof modelReason>;

const builtinTemplateId = z.string().max(80).regex(/^builtin:[a-z0-9]+(?:-[a-z0-9]+)*$/);
const userTemplateId = z.string().regex(/^user:[a-fA-F0-9-]{36}$/)
  .refine(id => uuid.safeParse(id.slice(5)).success);
const templateId = z.union([builtinTemplateId, userTemplateId]);
const templateSource = z.enum(['builtin', 'user']);
const templateMetadata = {
  name: newProfile.shape.name, description: z.string().trim().max(400), category: z.string().trim().max(40),
};
const templateFields = {
  version: z.literal(1), ...templateMetadata, instructions: newProfile.shape.instructions,
  avatar: newProfile.shape.avatar, recommendedTier: modelTier, memory: templateMemory, push: templatePush,
  routines: z.array(routineSeed).max(8),
};
export const templateContent = z.strictObject({ ...templateFields, defaultModel: modelSelection.optional(),
  placement: z.strictObject({ projectId: catalogId.optional(), hostId: catalogId.optional() }).optional() });
export const assistantTemplate = z.discriminatedUnion('source', [
  z.strictObject({ ...templateFields, id: builtinTemplateId, source: z.literal('builtin'), revision: positiveInt }),
  templateContent.extend({ id: userTemplateId, source: z.literal('user'), revision: positiveInt }),
]);
export type AssistantTemplate = z.infer<typeof assistantTemplate>;
export type TemplateContent = z.infer<typeof templateContent>;
export const portableTemplateFile = z.strictObject({
  format: z.literal('bb-pals-template'),
  version: z.literal(1),
  exportedAt: z.string().datetime(),
  template: templateContent,
});
export type PortableTemplateFile = z.infer<typeof portableTemplateFile>;
const templateCard = z.strictObject({ ...templateMetadata, templateId, source: templateSource, revision: positiveInt,
  avatar: newProfile.shape.avatar, recommendedTier: modelTier, memoryCount: revision, seedCount: revision });
const templateKey = { templateId };
const templateCas = { ...templateKey, expectedRevision: positiveInt };
const templateRoute = { ...templateCas, route: modelRoute, timezone: timezone.optional() };
export const templateDraft = newAssistantBlueprint.extend({ routines: z.array(routineSpec).max(0) });
const interviewTemplate = z.strictObject({ ...templateCas, draft: templateDraft });
const interviewScope = z.union([z.strictObject({ targetAssistantId: profileId }), z.strictObject(templateKey)]);
const interviewRequestFields = { requestId: uuid, request: workRequest.refine(request =>
  request.input.some(item => item.type === 'text' && item.text.trim().length > 0)) };
const templateExport = {
  ...owner, selection: z.strictObject({ instructions: z.boolean(), avatar: z.boolean(), push: z.boolean() }),
  memoryIds: z.array(entityId).max(maxMemoryBlocks).refine(unique),
  routineIds: z.array(routineId).max(8).refine(unique), seedIds: z.array(uuid).max(8).refine(unique),
  includeTargets: z.boolean(), modelMode: z.enum(['tier', 'exact']), includePlacement: z.boolean(),
};
const sourceRevision = z.strictObject({ id: entityId, revision });
const sourceRevisions = z.strictObject({
  profile: revision, instructions: revision, push: revision, memory: z.array(sourceRevision).max(maxMemoryBlocks),
  routines: z.array(sourceRevision).max(8), seeds: z.array(sourceRevision).max(8),
});
const exportOption = z.strictObject({ id: entityId, name: z.string(), kind: routineView.shape.kind,
  unavailableReason: message.nullable() });
const templateSaveView = z.strictObject({ template: templateContent, sourceRevisions,
  secretFields: z.array(z.string()), options: z.strictObject({
    memory: z.array(z.strictObject({ id: entityId, name: z.string() })).max(maxMemoryBlocks),
    routines: z.array(exportOption), seeds: z.array(exportOption),
  }) });
const templateTags = () => ['templates'];
const deleted = resultSchema(z.strictObject({ deleted: z.literal(true) }));
const templateWritten = resultSchema(z.strictObject({ templateId: userTemplateId, revision: positiveInt }));
const jsonInput = <T extends z.ZodType>(schema: T) => schema.refine(input => z.json().safeParse(input).success);

const guardState = z.enum(['clean', 'changed', 'tripped', 'unknown']);
const workPr = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('available'), pullRequest: prView }), z.strictObject({ outcome: z.literal('absent') }),
  z.strictObject({ outcome: z.literal('unavailable'), lastKnown: prView.optional(), lastCheckedAt: ms.nullable().optional() }),
]);
const todayOwner = { ...owner, assistantName: z.string() };
export const approvalPushState = z.enum(['not_sent', 'sending', 'sent', 'not_delivered', 'uncertain']);
const routineProblem = z.enum(['paused', 'failed', 'waiting_root', 'uncertain', 'unavailable']);
const routineCheck = routineView.shape.check.unwrap();
const todayRoutinesHealth = z.strictObject({
  healthyCount: revision, uncheckedCount: revision, checkedAt: ms.nullable(),
  issues: z.array(z.strictObject({ ...todayOwner, routineId: entityId, name: z.string(),
    problem: routineProblem,
  })),
  checks: z.array(routineCheck).optional(),
});
const todaySnapshot = z.strictObject({
  asOf: ms,
  pause: pauseState.extend({
    unresumedCount: revision,
    routines: z.array(pauseRoutine.extend({ assistantName: z.string(), name: z.string() })),
  }),
  approvals: z.array(approvalSummary.pick({
    approvalId: true, threadId: true, kind: true, title: true, expiresAt: true, revision: true,
  }).extend({ ...todayOwner, risk: approvalParameters.shape.risk, payload: approvalParameters,
    canApprove: z.boolean(), pushState: approvalPushState,
  })),
  urgent: z.strictObject({
    items: z.array(z.strictObject({ ...todayOwner, itemId: entityId, title: inboxItem.shape.title, evidence: inboxItem.shape.evidence })),
    trips: z.array(z.strictObject({ ...todayOwner, trippedAt: ms, reason: z.string().nullable() })),
  }),
  activeWork: z.array(z.strictObject({ ...todayOwner, requestId: uuid, threadId: entityId.nullable(),
    itemId: entityId.nullable(), title: z.string(), level: z.enum(['L2', 'L3']).nullable(),
    status: z.enum(['starting', 'working', 'waiting_input', 'waiting_approval', 'uncertain']),
  })),
  recentResults: z.array(z.strictObject({ ...todayOwner, itemId: entityId, threadId: entityId, title: z.string(),
    at: ms, workOutcome, guardState: guardState.nullable(), pr: workPr.nullable(),
  })),
  team: z.array(z.strictObject({ ...owner, effectiveLevel: autonomyLevel, tripped: z.boolean() })),
  upcomingRoutines: z.array(z.strictObject({ ...todayOwner, routineId: entityId, name: z.string(),
    nextRunAt: ms.nullable(), scheduleState: z.enum(['scheduled', 'unscheduled', 'unknown']), problem: routineProblem.nullable(),
  })),
  routinesHealth: todayRoutinesHealth,
  budgetAndQuotas: z.strictObject({
    activeSlots: revision, ...globalFields, revision,
    budgets: z.array(z.strictObject({ ...todayOwner, level: z.enum(['L2', 'L3']), dailyBudget: revision,
      usedToday: revision, localDayStartMs: ms, timezone: z.string(),
    })),
    quotas: z.array(quotaSnapshot.extend({ ageMs: ms.nullable() })),
  }),
});
export type TodaySnapshot = z.infer<typeof todaySnapshot>;
export type GuardState = z.infer<typeof guardState>;

const efficiencyCounts = <K extends readonly string[]>(keys: K) => z.strictObject(
  Object.fromEntries(keys.map(key => [key, revision])) as { [P in K[number]]: typeof revision }
);
export const efficiencySummary = z.strictObject({
  windowDays: z.int().min(1).max(30), since: ms, until: ms,
  launches: efficiencyCounts(['allowed', 'deferred', 'rejected'] as const),
  workOutcomes: efficiencyCounts(['done', 'blocked', 'failed', 'settled'] as const),
  approvals: efficiencyCounts(['approved', 'denied', 'expired'] as const),
  egress: efficiencyCounts(['allowed', 'rejected', 'loops'] as const),
  watchEvents: revision,
  topPals: z.array(z.strictObject({ ...owner, assistantName: z.string(),
    launches: revision, workDone: revision, approvals: revision })).max(5),
});
export const efficiencyDetail = efficiencySummary.extend({
  retentionDays: z.int().min(7).max(365),
  windowTruncated: z.boolean(),
  approvalOutcomes: efficiencyCounts(['executed', 'failed', 'uncertain', 'awaiting'] as const),
  workOutcomes: efficiencyCounts(['done', 'blocked', 'failed', 'settled', 'needs_input', 'needs_decision'] as const),
});
export type EfficiencySummary = z.infer<typeof efficiencySummary>;
export type EfficiencyDetail = z.infer<typeof efficiencyDetail>;

export const localeState = z.strictObject({
  preference: z.enum(localePreferences),
  resolved: z.enum(locales),
}).refine(({ preference, resolved }) => preference === 'auto' || preference === resolved);

export const assistantsRpc = defineRpcContract({
  localeGet: { input: jsonInput(z.strictObject({})), output: localeState },
  localeSet: { input: jsonInput(localeState), output: localeState },
  templateList: { tags: templateTags, input: jsonInput(z.strictObject({ source: templateSource.optional(),
    cursor: z.string().max(80).regex(/^[a-f0-9]{64}\.[1-9][0-9]*$/).optional() })),
    output: resultSchema(z.strictObject({ items: z.array(templateCard).max(25), nextCursor: cursor.nullable() })) },
  templateGet: { tags: templateTags, input: jsonInput(z.strictObject(templateKey)), output: resultSchema(assistantTemplate) },
  templatePreview: { input: jsonInput(z.strictObject(templateRoute)), output: resultSchema(z.strictObject({
    draft: templateDraft, recommendation: modelSelection.nullable(), placement: catalogPlacement,
    warnings: z.array(message), seeds: z.array(routineSeed).max(8), requiresModelChoice: z.boolean(),
  })) },
  templateCreateProfile: { input: jsonInput(z.strictObject({ ...templateRoute, requestId: uuid, draft: templateDraft })),
    output: resultSchema(z.strictObject(owner)) },
  templateSavePreview: { input: jsonInput(z.strictObject(templateExport)), output: resultSchema(templateSaveView) },
  templateCreate: { input: jsonInput(z.union([
    z.strictObject({ requestId: uuid, template: templateContent }),
    z.strictObject({ requestId: uuid, template: templateContent, ...templateExport, sourceRevisions }),
  ])), output: templateWritten },
  templateUpdate: { input: jsonInput(z.strictObject({ ...templateCas, requestId: uuid, template: templateContent })),
    output: templateWritten },
  templateDelete: { input: jsonInput(z.strictObject({ ...templateCas, requestId: uuid })), output: deleted },
  templateExport: { input: jsonInput(z.strictObject(templateKey)),
    output: resultSchema(z.strictObject({ filename: z.string().min(1).max(160), payload: portableTemplateFile })) },
  templateImport: { input: jsonInput(z.strictObject({ payload: z.unknown(), requestId: uuid })),
    output: resultSchema(z.strictObject({ templateId: entityId, revision, name: z.string().min(1).max(120) })) },
  onboardingDismiss: { input: jsonInput(z.strictObject(owner)), output: resultSchema(z.strictObject({
    onboardingState: profile.shape.onboardingState,
  })) },
  routineSeedList: { tags: routineTags, input: jsonInput(z.strictObject(owner)), output: resultSchema(z.array(seedView).max(8)) },
  routineSeedEdit: { input: jsonInput(z.strictObject({ ...seedCas, seed: routineSeed })), output: resultSchema(seedView) },
  routineSeedDelete: { input: jsonInput(z.strictObject(seedCas)), output: deleted },
  routineSeedActivate: { input: jsonInput(z.strictObject({ ...seedCas, requestId: uuid, spec: routineSpec })), output: routineResult },
  modelCatalog: { input: modelCatalogInput, output: resultSchema(modelCatalogOutput) },
  interviewStart: { input: jsonInput(z.strictObject({
    ...interviewRequestFields, ...interviewTemplate.partial().shape, targetAssistantId: profileId.optional(),
  }).refine(({ templateId, expectedRevision, draft, targetAssistantId }) =>
    templateId === undefined ? expectedRevision === undefined && draft === undefined
      : targetAssistantId === undefined && expectedRevision !== undefined && draft !== undefined)),
    output: resultSchema(interviewView) },
  interviewGet: { input: z.strictObject(interviewKey), tags: interviewTags, output: resultSchema(interviewView) },
  interviewActive: { input: jsonInput(z.strictObject({ scope: interviewScope.optional() })), tags: () => ['interviews'], output: resultSchema(interviewView.nullable()) },
  interviewArchive: { input: z.strictObject(interviewCas), output: resultSchema(interviewView) },
  blueprintGet: { input: z.strictObject(interviewKey), tags: blueprintTags, output: resultSchema(blueprintView) },
  blueprintEdit: { input: jsonInput(blueprintSet.extend(interviewKey)), output: resultSchema(blueprintView) },
  blueprintRebase: { input: jsonInput(z.strictObject({ ...interviewCas, currentDigest: digest, blueprint: updateAssistantBlueprint })),
    output: resultSchema(blueprintView) },
  blueprintApply: { input: jsonInput(z.strictObject({ ...interviewCas, requestId: uuid, baseDigest: digest.optional(),
    expectedProfileRevision: targetRevisions.profileRevision.optional(),
    expectedInstructionsRevision: targetRevisions.instructionsRevision.optional(),
    expectedPushRevision: targetRevisions.pushRevision.optional(), confirmedRootId: entityId.nullable().optional() })),
    output: resultSchema(blueprintApplyResult) },
  attentionSummary: { tags: () => ['attention', 'pause', 'approvals'], input: z.strictObject({}), output: resultSchema(attentionSummary) },
  handoffEligibility: {
    input: z.strictObject({ threadIds: z.array(entityId).min(1).max(200) }),
    tags: ({ threadIds }) => [...new Set(threadIds)].map(handoffSourceTag),
    output: resultSchema(z.strictObject({ eligible: z.array(z.strictObject({ threadId: entityId, allowed: z.boolean() })).max(200) })),
  },
  handoffMenuEligibility: {
    input: z.strictObject({ keys: z.array(entityId) }),
    keyTags: (id: string) => [handoffSourceTag(id)],
    output: z.record(entityId, z.boolean()),
  },
  threadPalContext: {
    input: z.strictObject({ keys: z.array(entityId) }),
    keyTags: () => ['inbox', 'interviews', 'assistants'],
    output: z.record(z.string(), z.strictObject({
      kind: z.enum(['work', 'architect']), assistantId: profileId.nullable(), assistantName: z.string(),
      itemId: entityId.nullable(), workOutcome: workOutcome.nullable(), templateId: z.string().max(80).nullable(),
    }).nullable()),
  },
  handoffPreview: {
    input: z.strictObject({ source: handoffSource }),
    tags: ({ source }) => [handoffSourceTag(source.threadId)],
    output: resultSchema(handoffPreview),
  },
  handoffPrepare: {
    input: z.strictObject({ ...owner, source: handoffSource }),
    output: resultSchema(z.strictObject({ ...handoffTicket, expiresAt: ms, destination: handoffDestination, preview: handoffPreview })),
  },
  handoffSend: {
    input: z.discriminatedUnion('kind', [
      z.strictObject({ ...handoffConfirmation, kind: z.literal('existing') }),
      z.strictObject({ ...handoffConfirmation, kind: z.literal('first'), execution: handoffExecution }),
    ]),
    output: resultSchema(z.discriminatedUnion('delivery', [
      z.strictObject({ delivery: z.literal('sent'), threadId: entityId, messageSequence: positiveInt.nullable() }),
      z.strictObject({ delivery: z.literal('queued'), threadId: entityId, queuedMessageId: entityId }),
      z.strictObject({ delivery: z.literal('started'), threadId: entityId }),
    ])),
  },
  routineList: { tags: routineTags, input: z.strictObject({ ...owner, ...detailFlag }), output: resultSchema(z.array(routineView)) },
  routineGet: { tags: routineTags, input: z.strictObject({ ...routineKey, ...detailFlag }), output: routineResult },
  routineCreate: { input: z.strictObject({ ...owner, requestId: uuid, spec: routineSpec }), output: routineResult },
  routineAttach: { input: z.strictObject({ ...owner, requestId: uuid, target: watchTarget }), output: routineResult },
  routineUpdate: { input: z.strictObject({ ...routineCas, patch: routinePatch }), output: routineResult },
  routineSetEnabled: { input: z.strictObject({ ...routineCas, enabled: z.boolean() }), output: routineResult },
  routineRunNow: { input: z.strictObject(routineCas), output: resultSchema(z.strictObject({ run: runView })) },
  routineHistory: { tags: routineTags, input: z.strictObject({ ...routineKey, cursor: cursor.optional() }),
    output: resultSchema(z.strictObject({ runs: z.array(runView), nextCursor: cursor.nullable() })) },
  routineDryStart: { input: z.strictObject(routineCas), output: resultSchema(z.strictObject({ jobId: uuid })) },
  routineDryGet: { input: z.strictObject({ ...routineKey, jobId: uuid }), output: resultSchema(routineDryState) },
  routineDetach: { input: z.strictObject(routineCas), output: routineResult },
  routineDelete: { input: z.strictObject({ ...routineCas, confirm: z.literal(true) }), output: routineResult },
  routineRetry: { input: z.strictObject({ ...routineKey, requestId: uuid }), output: routineResult },
  routineSyncExecution: { input: z.strictObject(routineCas), output: routineResult },
  routineReconcile: { input: z.strictObject({
    ...routineCas, expectedExternalVersion: z.string().min(1).max(128),
    action: z.enum(['accept_external', 'restore_local', 'detach_local']),
    field: z.enum(['trigger', 'prompt', 'name', 'enabled']).optional(),
    confirm: z.literal(true),
  }).refine(input => input.action === 'detach_local' ? input.field === undefined : input.field !== undefined),
    output: routineResult },
  list: { input: z.object({}), output: z.array(profile), tags: assistantTag },
  catalog: {
    input: z.object({ withModelPlacement: z.literal(true).optional() }),
    output: z.object({
      projects: z.array(catalogOption),
      hosts: z.array(catalogOption),
      personalProjectId: z.string().nullable(),
      placement: z.strictObject({ primaryHostId: catalogId.nullable(),
        hosts: z.array(z.strictObject({ id: catalogId, name: z.string().max(128) })),
        projects: z.array(z.strictObject({ id: catalogId, name: z.string().max(128), hostIds: z.array(catalogId) })),
      }).optional(),
    }),
  },
  save: { input: profileInput.extend({ avatar: assistantAvatar.nullable().optional(), expectedInstructionsRevision: revision.optional(),
    expectedProfileRevision: revision.optional(), mode: z.enum(['create', 'update']).optional() }), output: z.object({ id: profileId }) },
  discardDraft: { input: z.object({ id: profileId }), output: z.object({ discarded: z.boolean() }) },
  start: {
    input: z.object({ id: profileId, request: composerRequest }),
    output: z.object({ threadId: z.string() }),
  },
  inboxList: {
    tags: () => ['inbox'],
    input: z.strictObject({ assistantId: owner.assistantId.optional(), status: inboxStatus, kind: inboxItem.shape.kind.optional(),
      cursor: cursor.optional(), limit: positiveInt.max(100).default(30), search: z.string().trim().max(200).optional() }),
    output: resultSchema(z.strictObject({ items: z.array(inboxItem).max(100), nextCursor: cursor.nullable(), ...wake })),
  },
  inboxGet: { tags: () => ['inbox'], input: z.strictObject(itemId), output: resultSchema(inboxItem) },
  inboxCounts: {
    tags: () => ['inbox-counts'],
    input: z.strictObject({ assistantIds: z.array(owner.assistantId).max(100).optional() }),
    output: resultSchema(z.strictObject({ ...counts, byAssistant: z.record(owner.assistantId, z.strictObject(counts)), ...wake })),
  },
  inboxSetState: {
    input: z.discriminatedUnion('action', [
      z.strictObject({ ...itemId, expectedRevision: revision, action: z.enum(['resolve', 'reopen', 'unsnooze']) }),
      z.strictObject({ ...itemId, expectedRevision: revision, action: z.literal('snooze'), until: ms }),
    ]).refine(input => {
      const now = Date.now();
      return input.action !== 'snooze' || (input.until > now && input.until <= now + 90 * 86400000);
    }),
    output: resultSchema(inboxItem),
  },
  inboxBulkResolve: {
    input: z.union([
      z.strictObject({ assistantId: owner.assistantId.optional(), includeUrgent: z.literal(false).optional(),
        items: z.array(z.strictObject({ itemId: entityId, expectedRevision: revision })).min(1).max(200)
          .refine(items => new Set(items.map(item => item.itemId)).size === items.length) }),
      z.strictObject({ assistantId: owner.assistantId.optional(), includeUrgent: z.literal(false).optional(),
        limit: z.int().min(1).max(200).optional() }),
    ]),
    output: resultSchema(z.strictObject({ resolvedCount: revision })),
  },
  workPrepare: {
    input: z.strictObject({ ...owner, itemId: entityId.optional() }),
    output: resultSchema(z.strictObject({ requestId: uuid, itemRevision: revision.optional(), initialPrompt: z.string().max(32768),
      title: z.string().max(120), preferences: workPreferences, existingThreadId: entityId.optional() })),
  },
  workStart: {
    input: z.strictObject({ ...owner, requestId: uuid, itemId: entityId.optional(), expectedItemRevision: revision.optional(), request: workRequest })
      .refine(input => (input.itemId === undefined) === (input.expectedItemRevision === undefined)),
    output: resultSchema(z.strictObject({ threadId: entityId, reused: z.boolean(), canSpawnChild: z.boolean(), visibility: z.enum(['hidden', 'visible']) })),
  },
  workGet: {
    tags: () => ['inbox'],
    input: z.union([z.strictObject({ requestId: uuid }), z.strictObject(itemId)]),
    output: resultSchema(workState),
  },
  workRecover: {
    tags: () => ['inbox'],
    input: z.union([
      z.strictObject({ requestId: uuid, confirm: z.boolean().optional() }),
      z.strictObject({ ...itemId, confirm: z.boolean().optional() }),
    ]),
    output: resultSchema(workState),
  },
  workResultGet: {
    tags: ({ itemId }) => ['inbox', 'work:' + itemId], input: z.strictObject(itemId),
    output: resultSchema(z.strictObject({ item: inboxItem,
      launch: z.strictObject({ requestId: uuid, threadId: entityId, observeState, lastSignal: z.string().nullable(),
        signalAt: ms.nullable(), settledAt: ms.nullable(), reportCount: revision, failureText: z.string().max(500).nullable() }),
      report: reportView.nullable(), lastOutput: z.string().max(1200).nullable(),
      guardState: guardState.nullable(), guardSummary: z.string().max(500).nullable(),
      pr: workPr.nullable(), prCheckedAt: ms.nullable(),
    })),
  },
  workMemoryAccept: {
    input: z.strictObject({ ...itemId, expectedItemRevision: revision, reportId: entityId, candidateIndex }),
    output: resultSchema(z.strictObject({ blockId: entityId, alreadyAccepted: z.boolean() })),
  },
  pushSettingsGet: {
    tags: ({ assistantId }) => ['push', assistantId], input: z.strictObject(owner),
    output: resultSchema(z.strictObject({ mode: pushMode, quietHours: quietHours.nullable(), timezone: z.string().max(64).nullable(),
      dailyLimit, revision, sentToday: revision, recent: z.array(z.strictObject({
        ...itemId, itemRevision: revision, reason: z.enum(['urgent','blocked','needs_decision','failed']),
        state: z.enum(['sending','sent','not_delivered','suppressed','failed']), detail: z.string().max(64).nullable(), channels, at: ms,
      })).max(10),
    })),
  },
  pushSettingsSave: {
    input: z.strictObject({ ...owner, expectedRevision: revision, ...pushFields }),
    output: resultSchema(z.strictObject({ revision })),
  },
  pushStatus: {
    tags: () => ['push-status'], input: z.strictObject({}),
    output: resultSchema(z.strictObject({ plugin: z.enum(['ready','disabled','missing','unavailable']),
      channels: z.strictObject({ mobile: channelSettings.extend({ devices: revision.nullable() }), web: channelSettings, desktop: channelSettings }),
      reach: z.enum(['mobile','open_clients_only','none']), hints: z.array(z.enum(['register_mobile','enable_plugin','mobile_disabled','clients_only'])),
    })),
  },
  pushTest: { input: z.strictObject(owner), output: resultSchema(z.strictObject({ channels })) },
  autonomyGet: {
    tags: ({ assistantId }) => [autonomyTag(assistantId), 'assistants', 'push', 'decisions'], input: z.strictObject(owner),
    output: resultSchema(autonomyState.extend({
      effectiveLevel: autonomyLevel, usedToday: revision, localDayStartMs: ms, timezone: z.string(),
      availability: z.strictObject({ projectId: entityId.nullable(), hostId: entityId.nullable(),
        status: z.enum(['available', 'no_git_workspace', 'no_host', 'unavailable']) }),
    })),
  },
  autonomySave: {
    input: autonomyPolicy.extend({ ...autonomyMutation, confirm: z.boolean().optional() }),
    output: resultSchema(autonomyState),
  },
  autonomyResetTrip: { input: z.strictObject(autonomyMutation), output: resultSchema(autonomyState) },
  globalSettingsGet: { tags: () => ['autonomy-global'], input: z.strictObject({}), output: resultSchema(globalState) },
  globalSettingsSave: {
    input: z.strictObject({ ...globalFields, expectedRevision: revision, requestId: uuid }), output: resultSchema(globalState),
  },
  pauseGet: { tags: () => ['pause'], input: z.strictObject(detailFlag), output: resultSchema(pauseState) },
  pauseAckStopFailures: {
    input: z.strictObject({ epoch: revision, expectedRevision: revision,
      expectedStopFailuresRevision: revision }),
    output: resultSchema(z.strictObject({ acknowledged: z.literal(true) })),
  },
  todayGet: {
    tags: () => ['today', 'pause', 'approvals', 'inbox', 'inbox-counts', 'decisions', 'quotas', 'routines',
      'autonomy-global', 'assistants', 'push'],
    input: z.strictObject(detailFlag), output: resultSchema(todaySnapshot),
  },
  todayRefreshRoutines: { input: z.strictObject(detailFlag), output: resultSchema(todayRoutinesHealth) },
  efficiencyGet: { tags: () => ['today', 'decisions', 'inbox', 'approvals'],
    input: z.strictObject({ days: z.int().min(1).max(30).optional(), ...detailFlag }),
    output: resultSchema(z.union([efficiencyDetail, efficiencySummary])) },
  pauseSet: {
    input: z.strictObject({ expectedRevision: revision, requestId: uuid, paused: z.boolean(), stopRunning: z.boolean().optional() }),
    output: resultSchema(pauseSetResult),
  },
  pauseResumeRoutines: {
    input: z.strictObject({ epoch: revision, requestId: uuid,
      routineIds: z.array(entityId).min(1).max(50).refine(ids => new Set(ids).size === ids.length) }),
    output: resultSchema(pauseResumeResult),
  },
  quotaList: {
    tags: () => ['quotas'], input: z.strictObject({ refresh: z.boolean().optional() }),
    output: resultSchema(z.strictObject({ items: z.array(quotaSnapshot) })),
  },
  sessionStatus: {
    tags: ({ assistantId }) => ['session', assistantId, sessionTag(assistantId), 'approvals'], input: z.strictObject(owner),
    output: resultSchema(sessionStatus),
  },
  sessionApply: {
    input: z.strictObject({ ...owner, expectedDigest: sessionDigest, mode: sessionMode,
      confirm: z.boolean().optional(), requestId: uuid }),
    output: resultSchema(z.strictObject({ status: z.literal('applying'), mode: sessionMode })),
  },
  decisionList: {
    tags: () => ['decisions'],
    input: z.strictObject({ assistantId: owner.assistantId.optional(), action: decisionAction.optional(),
      policy: decisionPolicy.max(128).optional(), outcome: decisionOutcome.optional(), since: ms.optional(), until: ms.optional(),
      cursor: cursor.optional(), limit: z.int().min(1).max(100).optional(),
    }).refine(input => input.since === undefined || input.until === undefined || input.since <= input.until),
    output: resultSchema(z.strictObject({ items: z.array(decision).max(100), nextCursor: cursor.nullable() })),
  },
  decisionGet: { tags: () => ['decisions'], input: z.strictObject({ decisionId: entityId }), output: resultSchema(decision) },
  approvalList: {
    tags: () => ['approvals'],
    input: z.strictObject({ assistantId: owner.assistantId.optional(), status: approvalStatus.optional(),
      cursor: cursor.optional(), limit: positiveInt.max(100).optional() }),
    output: resultSchema(z.strictObject({ items: z.array(approvalSummary).max(100), nextCursor: cursor.nullable() })),
  },
  approvalGet: { tags: () => ['approvals'], input: z.strictObject(approvalIdFields), output: resultSchema(approvalDetail) },
  approvalDecide: {
    input: z.strictObject({ ...approvalIdFields, expectedRevision: revision, requestId: uuid, ...approvalAnswer }),
    output: resultSchema(z.strictObject({ ...approvalIdFields, status: z.enum(['approved', 'denied']), revision })),
  },
  memoryList: {
    tags: ({ assistantId }) => ['memory', assistantId],
    input: z.strictObject(owner),
    output: resultSchema(z.strictObject({ blocks: z.array(memoryBlock).max(32), maxBlocks: revision, usedPromptChars: revision,
      includedIds: z.array(entityId).max(32), omittedActiveCount: revision })),
  },
  memoryPut: {
    input: z.union([z.strictObject(memoryFields), z.strictObject({ ...memoryFields, ...editBlock })]),
    output: resultSchema(memoryBlock),
  },
  memoryDelete: { input: z.strictObject({ ...owner, ...editBlock }), output: resultSchema(z.strictObject({ deleted: z.literal(true) })) },
  sopSave: {
    input: z.strictObject({ ...owner, text: z.string().max(3500), expectedRevision: revision }),
    output: resultSchema(z.strictObject({ instructions: z.string().max(3500), revision, updatedAt: ms.nullable() })),
  },
  routineCandidates: {
    input: z.strictObject({ ...idInput, projectId: projectId.optional() }),
    output: resultSchema(z.strictObject({ items: z.array(watchCandidate), partial: z.boolean() })),
  },
  routineBadges: {
    input: z.strictObject({
      ids: z.array(profileId).max(100).refine(unique, 'Duplicate profile ID'),
    }),
    output: resultSchema(z.strictObject({
      items: z.array(z.strictObject({
        assistantId: profileId, routineId,
        enabled: z.boolean(), paused: z.boolean(), missing: z.boolean(), unavailable: z.boolean(),
        conflict: z.boolean(), attention: z.boolean(),
      })),
    })),
  },
  cloneProfile: {
    input: z.strictObject({ ...idInput, draftId: z.string().regex(/^asst_/).pipe(validNewAssistantId) }),
    output: resultSchema(z.strictObject(idInput)),
  },
  archivePreview: {
    input: z.strictObject(idInput),
    output: resultSchema(z.strictObject({
      threadId: z.string(),
      archived: z.boolean(),
      visibleDependentCount: z.int().nullable(),
      routines: z.array(z.strictObject({
        routineId, name: z.string(), state: z.enum(['enabled', 'paused', 'unbound', 'error']),
      })).optional(),
    })),
  },
  setArchived: {
    input: z.strictObject({ ...idInput, expectedThreadId: z.string(), archived: z.boolean(), confirmCascade: z.boolean() }),
    output: resultSchema(z.strictObject({ ...idInput, archived: z.boolean(), affectedThreadIds: z.array(z.string()),
      routineFailures: z.array(z.strictObject({ routineId, code: watchErrorCode })).optional() })),
  },
  detachDeletedRoot: {
    input: z.strictObject({ ...idInput, expectedRootId: entityId.optional() }),
    output: resultSchema(z.strictObject({ ...idInput, detached: z.literal(true) })),
  },
  deleteProfile: {
    input: z.strictObject({ ...idInput, expectedProfileRevision: revision.optional(), confirm: z.literal(true) }),
    output: resultSchema(z.strictObject({ ...idInput, deleted: z.literal(true) })),
  },
});

export type RpcInput<K extends keyof typeof assistantsRpc> = z.output<(typeof assistantsRpc)[K]["input"]>;
export type RpcData<K extends keyof typeof assistantsRpc> = Extract<z.output<(typeof assistantsRpc)[K]['output']>, { ok: true }>['data'];
