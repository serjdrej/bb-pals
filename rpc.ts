import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const profileId = z.string().regex(/^(?:asst_[a-f0-9-]{36}|thr_[a-zA-Z0-9_-]+)$/);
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

export const assistantAvatar = z.discriminatedUnion('kind', [
  z.object({ ...avatarAppearance, kind: z.literal('preset'), presetId: avatarId }),
  z.object({ ...avatarAppearance, kind: z.literal('icon'), icon: avatarId }),
  z.object({ ...avatarAppearance, kind: z.literal('emoji'), emoji: z.string().trim().min(1).max(32) }),
  z.object({ ...avatarAppearance, kind: z.literal('initials') }),
]);
export type AssistantAvatar = z.infer<typeof assistantAvatar>;

const profileInput = z.object({
  id: profileId,
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(3500),
  preferences,
});

const profile = profileInput.extend({
  threadId: z.string().nullable(),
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
  'INVALID_SNAPSHOT', 'GITHUB', 'TIMEOUT', 'EXPIRED', 'INTERNAL',
]);
export type WatchErrorCode = z.infer<typeof watchErrorCode>;

const message = z.string().max(300);
const failure = { code: watchErrorCode, message };
export const rpcFailure = z.strictObject({ ok: z.literal(false), ...failure, retryable: z.boolean() });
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
const boundInput = { ...idInput, expectedRevision: revision };
const etag = z.union([z.literal('default'), z.string().length(64).regex(/^[a-f0-9]+$/)]);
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
});
export type RunView = z.infer<typeof runView>;

const watchBase = { ...idInput, revision, target: watchTarget.nullable() };
export const watchView = z.discriminatedUnion('state', [
  z.strictObject({ ...watchBase, state: z.literal('unbound'), hasThread: z.boolean() }),
  z.strictObject({
    ...watchBase,
    state: z.enum(['missing', 'invalid', 'unavailable', 'incompatible']),
    message,
  }),
  z.strictObject({
    ...watchBase,
    state: z.literal('ready'),
    name: z.string(),
    enabled: z.boolean(),
    mode,
    trigger: watchTrigger,
    host: z.strictObject({ id: z.string().nullable(), label: z.string() }),
    nextRunAt: ms.nullable(),
    runs: z.array(runView),
    lastCompleted: runView.nullable(),
    historyState: z.enum(['ready', 'unavailable']),
    capabilities: z.strictObject({
      control: z.boolean(), dryRun: z.boolean(), configRead: z.boolean(), configWrite: z.boolean(),
    }),
    capabilityReason: message.nullable(),
  }),
]);
export type WatchView = z.infer<typeof watchView>;

// Keep these rules aligned with the standalone automation, which only imports Node modules.
const githubRepo = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9._][a-z0-9._-]*(?![\s\S])/i).refine(value => {
  const [owner, repo] = value.split('/');
  return repo !== undefined && owner.length <= 39 && repo.length <= 100 && repo !== '.' && repo !== '..';
});

const unique = (keys: string[]) => new Set(keys).size === keys.length;
export const watchConfig = z.strictObject({
  version: z.literal(1),
  releases: z.array(githubRepo).max(10),
  pulls: z.array(z.strictObject({ repo: githubRepo, number: positiveInt })).max(30),
}).refine(({ releases, pulls }) => releases.length + pulls.length > 0, 'At least one target is required')
  .refine(({ releases }) => unique(releases.map(repo => repo.toLowerCase())), 'Duplicate release target')
  .refine(({ pulls }) => unique(pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`)), 'Duplicate pull target');
export type WatchConfig = z.infer<typeof watchConfig>;

export const watchAlert = z.strictObject({
  kind: z.enum(['release', 'merged', 'closed', 'changes_requested', 'ci_failed']),
  repo: githubRepo,
  number: positiveInt.optional(),
  url: z.string(),
  text: z.string(),
}).refine(({ repo, url }) => {
  if (!/^https:\/\//i.test(url) || /[\s\\\p{Cc}]/u.test(url)) return false;
  try {
    const parsed = new URL(url);
    const [, owner, name] = parsed.pathname.split('/');
    return parsed.hostname === 'github.com' && !parsed.port && !parsed.username && !parsed.password
      && `${owner}/${name}`.toLowerCase() === repo.toLowerCase();
  } catch {
    return false;
  }
}, { error: 'Expected an HTTPS GitHub URL for this repository', path: ['url'] });
export type WatchAlert = z.infer<typeof watchAlert>;

export const dryReport = z.strictObject({
  version: z.literal(1),
  mode: z.literal('dry-run'),
  ok: z.literal(true),
  checkedAt: z.iso.datetime(),
  baseline: z.enum(['existing', 'missing']),
  previousCheckedAt: z.iso.datetime().nullable(),
  targets: z.strictObject({ releases: z.int().min(0).max(10), pulls: z.int().min(0).max(30) }),
  alerts: z.array(watchAlert),
  wouldNotify: z.boolean(),
}).refine(report => report.wouldNotify === (report.alerts.length > 0), {
  error: 'wouldNotify must match the presence of alerts', path: ['wouldNotify'],
});
export type DryReport = z.infer<typeof dryReport>;

export const dryRunState = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('running') }),
  z.strictObject({ state: z.literal('done'), report: dryReport }),
  z.strictObject({ state: z.literal('failed'), ...failure }),
]);
export type DryRunState = z.infer<typeof dryRunState>;

const assistantTag = () => ['assistants'];
const catalogOption = z.object({ id: z.string(), name: z.string() });
export const assistantsRpc = defineRpcContract({
  list: { input: z.object({}), output: z.array(profile), tags: assistantTag },
  catalog: {
    input: z.object({}),
    output: z.object({
      projects: z.array(catalogOption),
      hosts: z.array(catalogOption),
      personalProjectId: z.string().nullable(),
    }),
  },
  save: { input: profileInput.extend({ avatar: assistantAvatar.nullable().optional() }), output: z.object({ id: profileId }) },
  discardDraft: { input: z.object({ id: profileId }), output: z.object({ discarded: z.boolean() }) },
  start: {
    input: z.object({ id: profileId, request: composerRequest }),
    output: z.object({ threadId: z.string() }),
  },
  watchGet: {
    input: z.strictObject(idInput),
    output: resultSchema(watchView),
  },
  watchCandidates: {
    input: z.strictObject({ ...idInput, projectId: projectId.optional() }),
    output: resultSchema(z.strictObject({ items: z.array(watchCandidate), partial: z.boolean() })),
  },
  watchSetBinding: {
    input: z.strictObject({ ...boundInput, target: watchTarget.nullable() }),
    output: resultSchema(z.strictObject({ target: watchTarget.nullable(), revision })),
  },
  watchBadges: {
    input: z.strictObject({
      ids: z.array(profileId).max(100).refine(unique, 'Duplicate profile ID'),
    }),
    output: resultSchema(z.strictObject({
      items: z.array(z.strictObject({ ...idInput, paused: z.boolean(), failed: z.boolean(), stale: z.boolean() })),
    })),
  },
  watchSetEnabled: {
    input: z.strictObject({ ...boundInput, enabled: z.boolean(), expectedEnabled: z.boolean() }),
    output: resultSchema(z.strictObject({ enabled: z.boolean(), nextRunAt: ms.nullable() })),
  },
  watchRunNow: {
    input: z.strictObject({ ...boundInput, requestId: uuid }),
    output: resultSchema(z.strictObject({ run: runView })),
  },
  watchDryRun: {
    input: z.strictObject({ ...boundInput, requestId: uuid }),
    output: resultSchema(z.strictObject({ jobId: uuid })),
  },
  watchDryRunResult: {
    input: z.strictObject({ ...boundInput, jobId: uuid }),
    output: resultSchema(dryRunState),
  },
  watchConfigGet: {
    input: z.strictObject(boundInput),
    output: resultSchema(z.strictObject({
      config: watchConfig, etag, source: z.enum(['default', 'file']), editable: z.boolean(),
    })),
  },
  watchConfigSave: {
    input: z.strictObject({ ...boundInput, config: watchConfig, expectedEtag: etag }),
    output: resultSchema(z.strictObject({ config: watchConfig, etag })),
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
      watch: z.enum(['enabled', 'paused', 'unbound', 'unknown']),
    })),
  },
  setArchived: {
    input: z.strictObject({ ...idInput, expectedThreadId: z.string(), archived: z.boolean(), confirmCascade: z.boolean() }),
    output: resultSchema(z.strictObject({ ...idInput, archived: z.boolean(), affectedThreadIds: z.array(z.string()) })),
  },
});
