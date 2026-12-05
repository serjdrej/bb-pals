import { useLocale } from './LocaleContext.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  experimental_useFixedTabTarget, experimental_useRpcQuery, experimental_useSidebarThreads, experimental_useTabVisible, ThreadChat, useBbNavigate,
  type ExperimentalThreadTabProps, type PluginSidebarThread,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type AttentionSummary } from '../rpc.ts';
import {
  assistantTabFirstChatKey, assistantTabGroups, assistantTabRootId, handoffRecipientAvailable,
  inboxBadge, profileStatus, rootAttention, setAssistantsTabScreen, type AssistantsTabScreen,
} from '../ui-logic.ts';
import { useAttentionSummary, useInboxCounts } from '../use-assistant-attention.ts';
import { assistantsThreadTabRef, validateHandoffTabTarget } from '../handoff-target.ts';
import { createHandoffChannel, newHandoffDraft, overlayHandoff, restoreHandoffFocus, takeHandoffDraft } from '../handoff-store.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { HandoffComposer } from './HandoffComposer.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';

const listScreen = { kind: 'list' } as const;

function TabProfileGroup({ title, profiles, threads, attention, onOpen }: {
  title: string;
  profiles: AssistantProfile[];
  threads: ReadonlyMap<string, PluginSidebarThread>;
  attention?: AttentionSummary;
  onOpen(assistantId: string): void;
}) {
  const { locale } = useLocale();
  if (!profiles.length) return null;
  return <section aria-label={title}>
    <h2 className="assistants-group">{title}</h2>
    {profiles.map(profile => {
      const status = profileStatus(profile, profile.threadId ? threads.get(profile.threadId) : undefined, locale);
      const indicator = rootAttention(attention?.byAssistant[profile.id], locale);
      const label = indicator ? `${profile.name} · ${status.accessible} · ${indicator.label}` : `${profile.name} · ${status.accessible}`;
      return <div className="assistants-row" key={profile.id}>
        <button type="button" className="assistants-row-button" aria-label={label} title={profile.name}
          onClick={() => onOpen(profile.id)}>
          <AssistantAvatar profileId={profile.id} avatar={profile.avatar} />
          <span className="assistants-row-copy">
            <span className="assistants-row-name truncate">{profile.name}</span>
            <span className="assistants-row-status"><StatusGlyph status={status} />{status.label}</span>
          </span>
          {indicator && <span className="assistants-chat-attention" data-tone={indicator.tone} aria-hidden="true" />}
        </button>
      </div>;
    })}
  </section>;
}

function DraftLaunchCard({ profile, projectNames }: { profile: AssistantProfile; projectNames: ReadonlyMap<string, string> }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const profileSummary = (profile as AssistantProfile & { summary?: string }).summary;
  const projectId = profile.preferences.projectId;
  const projectName = projectId ? projectNames.get(projectId) ?? projectId : undefined;
  const defaults = [projectName, profile.preferences.model?.model].filter(Boolean);
  return <article className="assistants-launch-card">
    <header>
      <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={44} />
      <div><h3>{profile.name}</h3><p className="assistants-launch-summary">{profileSummary || profile.instructions || t('firstPalDescription')}</p></div>
    </header>
    <dl>
      <dt>{t('workspaceDefaults')}</dt>
      <dd>{defaults.length ? defaults.join(' · ') : t('noWorkspaceDefaults')}</dd>
    </dl>
    <div className="assistants-actions">
      <button type="button" className="assistants-button assistants-primary"
        onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id })}>{t('configureStartInPals')}</button>
      <button type="button" className="assistants-button"
        onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id + '/adapt' })}>{t('adaptWithArchitect')}</button>
    </div>
  </article>;
}

export function AssistantsThreadTab({ threadId }: ExperimentalThreadTabProps) {
  const { locale, t } = useLocale();
  const tabVisible = experimental_useTabVisible();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {}, enabled: tabVisible });
  const inbox = useInboxCounts(tabVisible);
  const attention = useAttentionSummary(tabVisible);
  const { threads, projects } = experimental_useSidebarThreads();
  const byThread = useMemo(() => new Map(threads.map(thread => [thread.id, thread])), [threads]);
  const projectNames = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const groups = useMemo(() => assistantTabGroups(list.data ?? []), [list.data]);
  const [filter, setFilter] = useState('');
  const visibleGroups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return groups;
    const match = (profile: AssistantProfile) => profile.name.toLowerCase().includes(needle) || profile.instructions.toLowerCase().includes(needle);
    return { active: groups.active.filter(match), draft: groups.draft.filter(match) };
  }, [filter, groups]);
  const [screens, setScreens] = useState<ReadonlyMap<string, AssistantsTabScreen>>(() => new Map());
  const screen = screens.get(threadId) ?? listScreen;
  const profile = screen.kind === 'list' ? undefined : list.data?.find(profile =>
    profile.id === screen.assistantId && handoffRecipientAvailable(profile));
  const channels = useRef(new Map<string, ReturnType<typeof createHandoffChannel>>());
  const channel = useMemo(() => {
    const draftChannel = channels.current.get(threadId) ?? createHandoffChannel();
    channels.current.set(threadId, draftChannel);
    return draftChannel;
  }, [threadId]);
  const { active } = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const targetState = experimental_useFixedTabTarget(assistantsThreadTabRef);
  const applied = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!tabVisible || !targetState) return;
    const { target } = targetState;
    // BB 0.50.1 restarts the sequence after clear(). The draft ID identifies
    // the request across effect replays and consecutive opens.
    if (validateHandoffTabTarget(target) && applied.current !== target.draftId) {
      applied.current = target.draftId;
      const draft = takeHandoffDraft(target);
      if (target.sourceThreadId === threadId) channel.open(draft ?? { id: target.draftId, source: null, initiator: null });
      else if (draft) overlayHandoff.open(draft);
    }
    targetState.clear();
  }, [channel, tabVisible, targetState, threadId]);
  const rootId = assistantTabRootId(tabVisible, screen, profile, !!active || !!targetState);
  const showList = !profile;

  const previouslyVisible = useRef<boolean | undefined>(undefined);
  const refresh = useCallback(async () => {
    await Promise.all([list.refetch(), inbox.refetch(), attention.refetch()]);
  }, [list.refetch, inbox.refetch, attention.refetch]);
  useEffect(() => {
    const reopening = previouslyVisible.current === false && tabVisible;
    previouslyVisible.current = tabVisible;
    if (reopening) void refresh();
  }, [tabVisible, refresh]);

  useEffect(() => {
    if (screen.kind === 'profile' && list.data && !list.error && !profile)
      setScreens(current => setAssistantsTabScreen(current, threadId, listScreen));
  }, [list.data, list.error, profile, screen, threadId]);

  const focusRequestedFor = useRef<string | null>(null);
  const focusTarget = useRef<HTMLButtonElement>(null);
  const handoffButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!tabVisible || focusRequestedFor.current !== threadId) return;
    focusRequestedFor.current = null;
    focusTarget.current?.focus({ preventScroll: true });
  }, [screen, tabVisible, threadId]);

  function open(next: AssistantsTabScreen) {
    focusRequestedFor.current = threadId;
    setScreens(current => setAssistantsTabScreen(current, threadId, next));
  }

  const counts = inboxBadge(inbox.data ?? attention.data, false, locale);
  const failed = !!list.error || inbox.error || attention.stale;
  const stale = (list.error && list.data) || (inbox.error && inbox.data) || (attention.stale && attention.data);
  const fetching = list.isFetching || inbox.isFetching || attention.isFetching;
  const firstChatKey = profile && assistantTabFirstChatKey(threadId, profile.id);
  return <section key={threadId} lang={locale} className="assistants-panel assistants-thread-tab bg-background text-foreground" aria-label={t('pals')}>
    <header className="assistants-thread-head">
      {active ? <h2 className="assistants-page-title">{t('handoffToPal')}</h2> : showList ? (
        <button type="button" ref={focusTarget} className="assistants-button assistants-side-inbox"
          onClick={() => navigate.toPluginPanel('pals', { subPath: 'inbox' })}>
          <PanelIcon name="inbox" /><span className="assistants-inbox-label">{t('inbox')}</span>
          {counts && <span className="assistants-inbox-count" data-urgent={counts.tone === 'warning'} aria-label={counts.label}>
            {Math.min(counts.count ?? 0, 99)}{(counts.count ?? 0) > 99 && '+'}
          </span>}
        </button>
      ) : <div className="assistants-thread-heading">
        <button type="button" ref={focusTarget} className="assistants-button assistants-quiet"
          onClick={() => open(listScreen)}>
          <PanelIcon name="back" />{t('backToList')}
        </button>
        {profile && <>
          <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={24} />
          <h2 className="truncate" title={profile.name}>{profile.name}</h2>
        </>}
      </div>}
      {!active && <div className="assistants-thread-actions">
        {profile && <button type="button" className="assistants-button assistants-quiet"
          onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id })}>
          <PanelIcon name="external" />{t('openFullView')}
        </button>}
        <button ref={handoffButton} type="button" className="assistants-button" onClick={event => {
          channel.open(newHandoffDraft({ kind: 'thread', threadId }, {
            initiator: event.currentTarget, ...(profile && { assistantId: profile.id }),
          }));
        }}>{t('handoffThreadContext')}</button>
      </div>}
    </header>
    {failed && <div className="assistants-thread-feedback assistants-query-error" role="status">
      <p className="assistants-hint">{stale ? t('staleDataWarning') : t('tabRefreshFailed')}</p>
      <button type="button" className="assistants-button" disabled={fetching} onClick={() => void refresh()}>{t('retry')}</button>
    </div>}
    {active ? (
      <div className="assistants-thread-content assistants-main-scroll">
        <HandoffComposer channel={channel} profiles={list.data ?? []} loading={list.isLoading}
          listError={false} onRefresh={() => void list.refetch()} visible={tabVisible}
          onClose={() => restoreHandoffFocus(channel.close(), () => handoffButton.current)} />
      </div>
    ) : showList ? (
      <div className="assistants-thread-content assistants-main-scroll">
        {groups.active.length + groups.draft.length > 6 && <input type="search" className="assistants-control assistants-tab-filter"
          value={filter} placeholder={t('searchPals')} aria-label={t('searchPals')}
          onChange={event => setFilter(event.target.value)} onKeyDown={event => {
            if (event.key === 'Escape' && filter) {
              event.preventDefault();
              event.stopPropagation();
              setFilter('');
            }
          }} />}
        <TabProfileGroup title={t('active')} profiles={visibleGroups.active} threads={byThread} attention={attention.data}
          onOpen={assistantId => open({ kind: 'profile', assistantId })} />
        <TabProfileGroup title={t('startFirstChat')} profiles={visibleGroups.draft} threads={byThread}
          onOpen={assistantId => open({ kind: 'profile', assistantId })} />
        {!list.data && !list.error && <p className="assistants-hint" role="status">{t('loadingPals')}</p>}
        {list.data && !visibleGroups.active.length && !visibleGroups.draft.length && <p className="assistants-hint">{filter ? t('noMatchingPals') : t('noAvailablePals')}</p>}
      </div>
    ) : rootId ? (
      <ThreadChat key={rootId} threadId={rootId} variant="compact" layout="contained" permissionPolicy="inherit" className="min-h-0 flex-1" />
    ) : tabVisible && profile && !profile.threadId ? (
      <div className="assistants-thread-content assistants-main-scroll">
        <DraftLaunchCard key={firstChatKey} profile={profile} projectNames={projectNames} />
      </div>
    ) : null}
  </section>;
}
