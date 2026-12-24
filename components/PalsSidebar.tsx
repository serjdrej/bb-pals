import { useMemo, useState } from 'react';
import {
  experimental_useCommandShortcut, experimental_useRpcQuery, experimental_useSidebarThreads, useBbNavigate,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type AttentionCounts } from '../rpc.ts';
import { assistantRoute, groupProfiles, inboxPath, profileStatus, rootAttention, sidebarPauseState } from '../ui-logic.ts';
import { useAttentionSummary, useInboxCounts } from '../use-assistant-attention.ts';
import { requestPauseConfirm } from '../today-view-store.ts';
import { useLocale } from './LocaleContext.tsx';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';

function workspaceActive(route: ReturnType<typeof assistantRoute>, item: 'today' | 'inbox' | 'decisions' | 'templates') {
  if (item === 'today') return route.kind === 'today' || route.kind === 'root';
  if (item === 'inbox') return route.kind === 'inbox' && !route.id;
  if (item === 'decisions') return route.kind === 'decisions';
  return route.kind === 'new' || route.kind === 'new-builder' || route.kind === 'template';
}

function matches(profile: AssistantProfile, filter: string) {
  const needle = filter.trim().toLowerCase();
  return !needle || profile.name.toLowerCase().includes(needle) || profile.instructions.toLowerCase().includes(needle);
}

function PalRow({ profile, status, attention, selected, onOpen }: {
  profile: AssistantProfile;
  status: ReturnType<typeof profileStatus>;
  attention?: AttentionCounts;
  selected: boolean;
  onOpen(id: string): void;
}) {
  const { t } = useLocale();
  const waiting = rootAttention(attention);
  return <div className="pals-sidebar-row" data-selected={selected}>
    <button type="button" className="pals-sidebar-row-button" aria-current={selected ? 'page' : undefined}
      aria-label={profile.name + ' · ' + status.accessible} onClick={() => onOpen(profile.id)}>
      <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={24} />
      <span className="pals-sidebar-row-copy">
        <span className="pals-sidebar-row-name truncate">{profile.name}</span>
        <span className="pals-sidebar-row-status"><StatusGlyph status={status} /><span className="truncate">{status.label}</span></span>
      </span>
      {!!attention?.urgent && <span className="pals-sidebar-count" data-tone="critical" aria-label={t('urgentCount', { count: attention.urgent })}>{attention.urgent}</span>}
      {!attention?.urgent && !!attention?.open && <span className="pals-sidebar-count" aria-label={t('openCountSuffix', { count: attention.open })}>{attention.open}</span>}
      {waiting && <span className="pals-sidebar-waiting" data-tone={waiting.tone} title={t('waitingOnYou')} aria-label={t('waitingOnYou')} />}
    </button>
  </div>;
}

function SidebarGroup({ title, profiles, filter, selectedId, statusOf, attention, onOpen }: {
  title?: string;
  profiles: AssistantProfile[];
  filter: string;
  selectedId?: string;
  statusOf(profile: AssistantProfile): ReturnType<typeof profileStatus>;
  attention?: ReturnType<typeof useAttentionSummary>['data'];
  onOpen(id: string): void;
}) {
  const rows = profiles.filter(profile => matches(profile, filter));
  if (!rows.length) return null;
  return <section className="pals-sidebar-group" aria-label={title || undefined}>
    {title && <h2>{title}<span>{rows.length}</span></h2>}
    {rows.map(profile => <PalRow key={profile.id} profile={profile} status={statusOf(profile)}
      attention={attention?.byAssistant[profile.id]} selected={profile.id === selectedId} onOpen={onOpen} />)}
  </section>;
}

export function PalsSidebar({ subPath }: PluginNavPanelProps) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const inbox = useInboxCounts();
  const attention = useAttentionSummary();
  const pause = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pauseGet', input: { detail: true } });
  const { threads } = experimental_useSidebarThreads();
  const [filter, setFilter] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);
  const shortcut = experimental_useCommandShortcut('new-pal');
  const route = assistantRoute(subPath);
  const profiles = list.data ?? [];
  const groups = useMemo(() => groupProfiles(profiles), [profiles]);
  const byThread = useMemo(() => new Map(threads.map(thread => [thread.id, thread])), [threads]);
  const selectedId = (route.kind === 'profile' || route.kind === 'inbox') && 'id' in route ? route.id : undefined;
  const pauseView = sidebarPauseState(pause);
  const pauseLabel = pauseView.kind === 'checking' ? t('pauseChecking')
    : pauseView.kind === 'unknown' ? t('pauseStatusUnknown')
    : pauseView.paused ? t('emergencyPauseOn') : t('autonomyActive');

  function statusOf(profile: AssistantProfile) {
    return profileStatus(profile, profile.threadId ? byThread.get(profile.threadId) : undefined, locale);
  }
  function open(path: string) {
    navigate.toPluginPanel('pals', path ? { subPath: path } : undefined);
  }
  function openPal(id: string) {
    open(id);
  }

  const visibleCount = groups.active.length + groups.draft.length + groups.archive.length;
  const archiveMatches = groups.archive.some(profile => matches(profile, filter));
  const showArchive = archiveOpen || (!!filter.trim() && archiveMatches);
  const noMatches = filter.trim() && !groups.active.concat(groups.draft, groups.archive).some(profile => matches(profile, filter));
  return <div className="pals-sidebar bg-background text-foreground" lang={locale}>
    <nav className="pals-sidebar-workspace" aria-label={t('workspace')}>
      <button type="button" aria-current={workspaceActive(route, 'today') ? 'page' : undefined} onClick={() => open('today')}>
        <PanelIcon name="aperture" /><span>{t('today')}</span>
      </button>
      <button type="button" aria-current={workspaceActive(route, 'inbox') ? 'page' : undefined} onClick={() => open(inboxPath('open'))}>
        <PanelIcon name="inbox" /><span>{t('inbox')}</span>
        {!!inbox.data?.open && <span className="pals-sidebar-count" data-tone={inbox.data.urgent ? 'critical' : undefined}>{inbox.data.open}</span>}
        {!!inbox.data?.urgent && <span className="pals-sidebar-urgent" aria-label={t('urgentCount', { count: inbox.data.urgent })} />}
      </button>
      <button type="button" aria-current={workspaceActive(route, 'decisions') ? 'page' : undefined} onClick={() => open('decisions')}>
        <PanelIcon name="draft" /><span>{t('decisionJournal')}</span>
      </button>
      <button type="button" aria-current={workspaceActive(route, 'templates') ? 'page' : undefined} onClick={() => open('new')}>
        <PanelIcon name="shuffle" /><span>{t('templates')}</span>
      </button>
    </nav>
    {visibleCount > 6 && <div className="pals-sidebar-filter">
      <input type="search" value={filter} placeholder={t('searchPals')} aria-label={t('searchPals')}
        onChange={event => setFilter(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape' && filter) {
            event.preventDefault();
            event.stopPropagation();
            setFilter('');
          }
        }} />
    </div>}
    <div className="pals-sidebar-directory">
      <SidebarGroup title={t('active')} profiles={groups.active} filter={filter} selectedId={selectedId}
        statusOf={statusOf} attention={attention.data} onOpen={openPal} />
      <SidebarGroup title={t('drafts')} profiles={groups.draft} filter={filter} selectedId={selectedId}
        statusOf={statusOf} attention={attention.data} onOpen={openPal} />
      {groups.archive.length > 0 && <section className="pals-sidebar-group pals-sidebar-archive">
        <button type="button" className="pals-sidebar-archive-toggle" aria-expanded={showArchive} onClick={() => setArchiveOpen(open => !open)}>
          <PanelIcon name="archive" size={14} /><span>{t('archiveWithCount', { count: groups.archive.length })}</span>
        </button>
        {showArchive && <SidebarGroup profiles={groups.archive} filter={filter} selectedId={selectedId}
          statusOf={statusOf} attention={attention.data} onOpen={openPal} />}
      </section>}
      {noMatches && <p className="pals-sidebar-empty">{t('noMatchingPals')}</p>}
      {!list.data && !list.error && <p className="pals-sidebar-empty" role="status">{t('loadingPals')}</p>}
      {!!list.error && <p className="pals-sidebar-empty" role="alert">{t('palsLoadFailed')}</p>}
    </div>
    <footer className="pals-sidebar-footer">
      <button type="button" className="pals-sidebar-new" onClick={() => open('new')} aria-keyshortcuts={shortcut?.ariaKeyshortcuts}>
        <PanelIcon name="plus" /><span>{t('newPal')}</span>{shortcut && <kbd>{shortcut.label}</kbd>}
      </button>
      <div className="pals-sidebar-autonomy-wrap">
        <button type="button" className="pals-sidebar-autonomy" data-paused={pauseView.paused} data-state={pauseView.kind} onClick={() => {
          requestPauseConfirm();
          open('today');
        }}>
          {(pauseView.kind === 'active' || pauseView.kind === 'paused') &&
            <span className="pals-sidebar-autonomy-dot" aria-hidden="true" />}
          <span>{pauseLabel}</span>
          {pauseView.pending > 0 && <span className="pals-sidebar-count" data-tone="critical"
            aria-label={t('pausePendingFailures', { count: pauseView.pending })}>{pauseView.pending}</span>}
        </button>
        {pauseView.kind === 'unknown' && <button type="button" className="assistants-button assistants-quiet"
          disabled={pause.isFetching} onClick={() => void pause.refetch()}>{t('retry')}</button>}
      </div>
    </footer>
  </div>;
}
