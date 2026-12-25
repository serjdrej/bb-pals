import { useLocale } from './LocaleContext.tsx';
import type { AssistantProfile } from '../rpc.ts';

export function InboxFilter({ profiles, assistantId, onFilter }: {
  profiles: readonly AssistantProfile[];
  assistantId?: string;
  onFilter(id?: string): void;
}) {
  const { t } = useLocale();
  return (
    <span className="pals-inbox-filter-wrap">
      <select className="assistants-control assistants-inbox-filter" aria-label={t('filterByPal')} data-assistants-focus="inbox-filter"
        value={assistantId ?? ''} onChange={event => onFilter(event.target.value || undefined)}>
        <option value="">{t('allPals')}</option>
        {profiles.map(profile => (
          <option key={profile.id} value={profile.id}>{profile.name}{profile.archived ? t('archivedSuffix') : ''}</option>
        ))}
      </select>
    </span>
  );
}
