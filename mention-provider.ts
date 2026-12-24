import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import type { PluginMentionItem, PluginMentionProviderRegistration, PluginMentionSearchContext } from '@get-bb/plugin-sdk';
import type { Database } from './assistant-storage.ts';
import { effectiveLevel, type AutonomyLevel } from './autonomy-policy.ts';
import type { memoryService } from './memory-service.ts';
import { effectiveOpenSql } from './inbox-status.ts';

type MentionProfile = {
  id: string;
  name: string;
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
  if (profile.instructions.toLocaleLowerCase().includes(query)) return 2;
  return -1;
}

export function mentionProvider(db: Database, readContext: ReturnType<typeof memoryService>['context'],
  getLocale = defaultServerLocale, isUnverified: (assistantId: string) => boolean = () => false): PluginMentionProviderRegistration {
  const text = serverTranslator(getLocale);
  const searchProfiles = db.prepare(`SELECT id, name, instructions, root_thread_id, autonomy_level, autonomy_tripped_at
    FROM assistant_profiles WHERE archived_at IS NULL OR archived_at=0 ORDER BY updated_at DESC, name ASC, id ASC`);
  const resolveProfile = db.prepare(`SELECT name, autonomy_level, autonomy_tripped_at
    FROM assistant_profiles WHERE id=? AND (archived_at IS NULL OR archived_at=0)`);
  const countOpen = db.prepare(`SELECT count(*) AS total FROM assistant_inbox_items i
    WHERE i.assistant_id=? AND ${effectiveOpenSql('i')}`);
  const listOpen = db.prepare(`SELECT title FROM assistant_inbox_items i WHERE i.assistant_id=? AND ${effectiveOpenSql('i')}
    ORDER BY i.updated_at DESC, i.id ASC LIMIT 5`);

  return {
    id: 'pals',
    label: 'Pals',
    triggers: ['@'],
    search(ctx: PluginMentionSearchContext): PluginMentionItem[] {
      try {
        const query = ctx.query.trim().toLocaleLowerCase();
        return (searchProfiles.all() as MentionProfile[])
          .filter(row => !isUnverified(row.id) && (!ctx.threadId || row.root_thread_id !== ctx.threadId))
          .map(row => ({ row, rank: matchRank(row, query) }))
          .filter(({ rank }) => rank >= 0)
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 12)
          .map(({ row }) => {
            const level = effectiveLevel(row.autonomy_level, row.autonomy_tripped_at);
            return { id: row.id, title: row.name, subtitle: `${level} · Pal` };
          });
      } catch {
        return [];
      }
    },
    resolve(itemId: string) {
      if (isUnverified(itemId)) throw new Error(text('Исходный чат недоступен.'));
      const row = resolveProfile.get(itemId) as Pick<MentionProfile, 'name' | 'autonomy_level' | 'autonomy_tripped_at'> | undefined;
      if (!row) throw new Error(text('Помощник не найден или находится в архиве.'));
      const { instructions } = readContext(itemId, getLocale());
      const lines = [
        `[Pal «${row.name}» (bb-pals)]`,
        text('Уровень автономности: {level}', { level: effectiveLevel(row.autonomy_level, row.autonomy_tripped_at) }),
        text('Инструкции (SOP) и активная память:'),
        instructions,
      ];
      const now = Date.now();
      const { total } = countOpen.get(itemId, now) as { total: number };
      if (total) {
        const items = listOpen.all(itemId, now) as { title: string }[];
        lines.push(text('Открытые карточки во «Входящих» ({count}):', { count: total }), ...items.map(({ title }) => `- ${title}`));
      }
      return { context: lines.join('\n') };
    },
  };
}
