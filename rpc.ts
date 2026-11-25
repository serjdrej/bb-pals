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

const profileInput = z.object({
  id: profileId,
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(3500),
  preferences,
});

const profile = profileInput.extend({ threadId: z.string().nullable() });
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
  save: { input: profileInput, output: z.object({ id: profileId }) },
  discardDraft: { input: z.object({ id: profileId }), output: z.object({ discarded: z.boolean() }) },
  start: {
    input: z.object({ id: profileId, request: composerRequest }),
    output: z.object({ threadId: z.string() }),
  },
});
