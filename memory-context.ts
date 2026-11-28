import { t, type Locale } from './i18n.ts';
import type { AssistantBlueprint } from './rpc.ts';

type Seed = AssistantBlueprint['memory'][number];

// The caller supplies the same SQLite order for both the editor and configure.
export function buildInstructions(profile: Pick<AssistantBlueprint['profile'], 'name' | 'instructions'>, blocks: (Seed & { id: string })[], locale: Locale = 'ru') {
  const base = [t(locale, 'memoryPalIdentity', { name: JSON.stringify(profile.name.slice(0, 80)) }), profile.instructions.slice(0, 3500)].filter(Boolean).join('\n\n');
  const includedIds: string[] = [];
  let memory = '', omittedActiveCount = 0;
  for (const block of blocks) {
    if (!block.active) continue;
    const { key, title, body } = block;
    const entry = (memory ? '\n' : '\n\n' + t(locale, 'memoryForReference') + '\n') + JSON.stringify({ key, title, body });
    if (memory.length + entry.length > 3000 || base.length + memory.length + entry.length > 8192) {
      omittedActiveCount++;
      continue;
    }
    memory += entry;
    includedIds.push(block.id);
  }
  return { instructions: base + memory, includedIds, usedPromptChars: memory.length, omittedActiveCount };
}

export function previewMemory(blueprint: Pick<AssistantBlueprint, 'profile' | 'memory'>) {
  const blocks = blueprint.memory.map(block => ({ ...block, id: block.key })).sort((a, b) => +b.pinned - +a.pinned);
  const { includedIds, usedPromptChars, omittedActiveCount } = buildInstructions(blueprint.profile, blocks);
  return { includedKeys: includedIds, usedPromptChars, omittedActiveCount };
}
