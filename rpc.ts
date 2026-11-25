import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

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
  instructionsRevision: z.int().nonnegative(),
  instructionsUpdatedAt: z.int().nonnegative().nullable(),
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
  'INVALID_SNAPSHOT', 'GITHUB', 'TIMEOUT', 'EXPIRED', 'INTERNAL', 'LIMIT_REACHED', 'LAUNCH_UNCERTAIN',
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
      inboxDelivery: z.boolean(),
    }),
    capabilityReason: message.nullable(),
    inboxDeliveryReason: message.nullable(),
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
const entityId = z.string().min(1).max(128);
const owner = { assistantId: profileId.max(128) };
const cursor = z.string().min(1).max(2048);
const inboxStatus = z.enum(['open', 'snoozed', 'resolved']);
export const sourceRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat') }),
  z.strictObject({ kind: z.literal('github'), repo: githubRepo, url: z.string().max(2048) })
    .refine(({ repo, url }) => {
      const match = /^https:\/\/github\.com(?::443)?\/([^/]+\/[^/]+)\/(?:pull\/[1-9]\d*(?:#(?:discussion_r|issuecomment-|pullrequestreview-)\d+)?|releases\/tag\/([\w./%+-]+))$/.exec(url);
      if (!match || match[1].toLowerCase() !== repo.toLowerCase() || /[\s\\\p{Cc}]/u.test(url)) return false;
      if (!match[2]) return true;
      try {
        const tag = decodeURIComponent(match[2]);
        return !/[\\?#%\p{Cc}]/u.test(tag) && tag.split('/').every(part => part && part !== '.' && part !== '..');
      } catch { return false; }
    }),
]);
const inboxItem = z.strictObject({
  id: entityId, ...owner, source: z.enum(['watch', 'assistant']), kind: z.enum(['event', 'launch_proposal']),
  dedupeKey: z.string().min(1).max(160), title: z.string().min(1).max(120), evidence: z.string().max(2000),
  sourceRef, recommendation: z.string().max(800).nullable(), importance: z.enum(['normal', 'urgent']),
  status: inboxStatus, snoozedUntil: ms.nullable(), workThreadId: entityId.nullable(),
  createdAt: ms, updatedAt: ms, lastSeenAt: ms, revision,
}).refine(item => (item.status === 'snoozed') === (item.snoozedUntil !== null));
export type InboxItem = z.infer<typeof inboxItem>;
const memoryFields = {
  ...owner, key: z.string().trim().min(1).max(64), title: z.string().trim().min(1).max(80),
  body: z.string().min(1).max(1000), pinned: z.boolean(), active: z.boolean(),
};
const memoryBlock = z.strictObject({
  ...memoryFields, id: entityId, source: z.enum(['user', 'assistant']), createdAt: ms, updatedAt: ms, revision,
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
const counts = { open: revision, urgent: revision };
const workPreferences = z.strictObject({ projectId: entityId.nullable(), hostId: entityId.nullable(), model: model.strict().nullable() });
const wake = { serverNow: ms, nextWakeAt: ms.nullable() };
const itemId = { itemId: entityId };
const editBlock = { blockId: entityId, expectedRevision: revision };
const workState = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['ready', 'submitting', 'uncertain', 'failed']) }),
  z.strictObject({ state: z.literal('linked'), threadId: entityId,
    availability: z.enum(['active', 'archived', 'deleted', 'unavailable']), canSpawnChild: z.boolean().optional() }),
]);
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
  save: { input: profileInput.extend({ avatar: assistantAvatar.nullable().optional(), expectedInstructionsRevision: revision.optional() }), output: z.object({ id: profileId }) },
  discardDraft: { input: z.object({ id: profileId }), output: z.object({ discarded: z.boolean() }) },
  start: {
    input: z.object({ id: profileId, request: composerRequest }),
    output: z.object({ threadId: z.string() }),
  },
  inboxList: {
    tags: () => ['inbox'],
    input: z.strictObject({ assistantId: owner.assistantId.optional(), status: inboxStatus, cursor: cursor.optional(), limit: positiveInt.max(100).default(30) }),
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

export type RpcInput<K extends keyof typeof assistantsRpc> = z.output<(typeof assistantsRpc)[K]["input"]>;
