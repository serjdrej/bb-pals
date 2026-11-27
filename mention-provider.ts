import type { PluginMentionItem, PluginMentionProviderRegistration, PluginMentionSearchContext } from '@get-bb/plugin-sdk';
import type { Database } from './assistant-storage.ts';
import { effectiveLevel, type AutonomyLevel } from './autonomy-policy.ts';
import type { memoryService } from './memory-service.ts';

export const mentionProfileMigration = `ALTER TABLE assistant_profiles ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE assistant_profiles ADD COLUMN archived_at INTEGER;`;

type MentionProfile = {
  id: string;
  name: string;
  summary: string;
  instructions: string;
  root_thread_id: string | null;
  autonomy_level: AutonomyLevel;
  autonomy_tripped_at: number | null;
};

function matchRank(profile: MentionProfile, query: string) {
  if (!query) return profile.root_thread_id ? 0 : 1;
  const name = profile.name.toLocaleLowerCase();
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  if (profile.summary.toLocaleLowerCase().includes(query)) return 2;
  if (profile.instructions.toLocaleLowerCase().includes(query)) return 3;
  return -1;
}

export function mentionProvider(db: Database, readContext: ReturnType<typeof memoryService>['context']): PluginMentionProviderRegistration {
  const searchProfiles = db.prepare(`SELECT id, name, summary, instructions, root_thread_id, autonomy_level, autonomy_tripped_at
    FROM assistant_profiles WHERE archived_at IS NULL ORDER BY updated_at DESC, name ASC, id ASC`);
  const resolveProfile = db.prepare(`SELECT name, summary, autonomy_level, autonomy_tripped_at
    FROM assistant_profiles WHERE id=? AND archived_at IS NULL`);
  const countOpen = db.prepare(`SELECT count(*) AS total FROM assistant_inbox_items WHERE assistant_id=? AND status='open'`);
  const listOpen = db.prepare(`SELECT kind, title FROM assistant_inbox_items WHERE assistant_id=? AND status='open'
    ORDER BY updated_at DESC, id ASC LIMIT 5`);

  return {
    id: 'pals',
    label: 'Pals',
    triggers: ['@'],
    search(ctx: PluginMentionSearchContext): PluginMentionItem[] {
      try {
        const query = ctx.query.trim().toLocaleLowerCase();
        return (searchProfiles.all() as MentionProfile[])
          .filter(row => !ctx.threadId || row.root_thread_id !== ctx.threadId)
          .map(row => ({ row, rank: matchRank(row, query) }))
          .filter(({ rank }) => rank >= 0)
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 12)
          .map(({ row }) => {
            const level = effectiveLevel(row.autonomy_level, row.autonomy_tripped_at);
            const subtitle = `${level} · ${row.summary.trim() || 'Pal'}`;
            return { id: row.id, title: row.name,
              subtitle: subtitle.length <= 80 ? subtitle : subtitle.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…' };
          });
      } catch {
        return [];
      }
    },
    resolve(itemId: string) {
      const row = resolveProfile.get(itemId) as Pick<MentionProfile, 'name' | 'summary' | 'autonomy_level' | 'autonomy_tripped_at'> | undefined;
      if (!row) throw new Error('Помощник не найден или находится в архиве.');
      const { instructions } = readContext(itemId);
      const summary = row.summary.trim();
      const lines = [
        `[Pal «${row.name}» (bb-pals)]`,
        `Уровень автономности: ${effectiveLevel(row.autonomy_level, row.autonomy_tripped_at)}`,
        ...(summary ? [`Описание: ${summary}`] : []),
        'Инструкции (SOP) и активная память:',
        instructions,
      ];
      const { total } = countOpen.get(itemId) as { total: number };
      if (total) {
        const items = listOpen.all(itemId) as { kind: string; title: string }[];
        lines.push(`Открытые карточки во «Входящих» (${total}):`, ...items.map(({ title }) => `- ${title}`));
      }
      return { context: lines.join('\n') };
    },
  };
}
