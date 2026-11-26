import type { ExperimentalTabTargetReference } from '@get-bb/plugin-sdk/app';

export type HandoffTabTarget = { v: 1; draftId: string; sourceThreadId: string };

export function validateHandoffTabTarget(value: unknown): value is HandoffTabTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (Object.keys(value).length !== 3 || !Object.hasOwn(value, 'v') ||
    !Object.hasOwn(value, 'draftId') || !Object.hasOwn(value, 'sourceThreadId')) return false;
  const { v, draftId, sourceThreadId } = value as Partial<HandoffTabTarget>;
  return v === 1 && typeof draftId === 'string' && draftId.trim().length > 0 &&
    typeof sourceThreadId === 'string' && sourceThreadId.trim().length > 0;
}

export const assistantsThreadTabRef = {
  id: 'assistants',
  context: { kind: 'thread' },
  availability: 'fixed',
  experimental_target: { validate: validateHandoffTabTarget },
} satisfies ExperimentalTabTargetReference<HandoffTabTarget>;
