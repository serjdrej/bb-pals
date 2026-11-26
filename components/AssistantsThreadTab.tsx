import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  experimental_useRpcQuery, experimental_useSidebarThreads, experimental_useTabVisible, ThreadChat, useBbNavigate,
  type ExperimentalThreadTabProps, type PluginSidebarThread,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type AttentionSummary } from '../rpc.ts';
import {
  assistantTabFirstChatKey, assistantTabGroups, assistantTabRootId, handoffEligibilityInput, handoffSourceAllowed,
  inboxBadge, profileStatus, rootAttention, setAssistantsTabScreen, type AssistantsTabScreen,
} from '../ui-logic.ts';
import { useAttentionSummary, useInboxCounts } from '../use-assistant-attention.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { FirstChat } from './FirstChat.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';

const listScreen = { kind: 'list' } as const;

export function useAssistantsTabVisible({ threadId }: ExperimentalThreadTabProps) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'handoffEligibility',
    input: handoffEligibilityInput([threadId]) });
  return handoffSourceAllowed(threadId, query);
}

function TabProfileGroup({ title, profiles, threads, attention, onOpen }: {
  title: string;
  profiles: AssistantProfile[];
  threads: ReadonlyMap<string, PluginSidebarThread>;
  attention?: AttentionSummary;
  onOpen(assistantId: string): void;
}) {
  if (!profiles.length) return null;
  return <section aria-label={title}>
    <h2 className="assistants-group">{title}</h2>
    {profiles.map(profile => {
      const status = profileStatus(profile, profile.threadId ? threads.get(profile.threadId) : undefined);
      const indicator = rootAttention(attention?.byAssistant[profile.id]);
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

export function AssistantsThreadTab({ threadId }: ExperimentalThreadTabProps) {
  const tabVisible = experimental_useTabVisible();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {}, enabled: tabVisible });
  const inbox = useInboxCounts(tabVisible);
  const attention = useAttentionSummary(tabVisible);
  const { threads } = experimental_useSidebarThreads();
  const byThread = useMemo(() => new Map(threads.map(thread => [thread.id, thread])), [threads]);
  const groups = useMemo(() => assistantTabGroups(list.data ?? []), [list.data]);
  const [screens, setScreens] = useState<ReadonlyMap<string, AssistantsTabScreen>>(() => new Map());
  const screen = screens.get(threadId) ?? listScreen;
  const profile = screen.kind === 'list' ? undefined : list.data?.find(profile =>
    profile.id === screen.assistantId && !profile.archived && !profile.rootUnavailable);
  const rootId = assistantTabRootId(tabVisible, screen, profile);
  const showHandoff = screen.kind === 'handoff';
  const showList = !showHandoff && !profile;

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
  useLayoutEffect(() => {
    if (!tabVisible || focusRequestedFor.current !== threadId) return;
    focusRequestedFor.current = null;
    focusTarget.current?.focus({ preventScroll: true });
  }, [screen, tabVisible, threadId]);

  function open(next: AssistantsTabScreen) {
    focusRequestedFor.current = threadId;
    setScreens(current => setAssistantsTabScreen(current, threadId, next));
  }

  const counts = inboxBadge(inbox.data ?? attention.data);
  const failed = !!list.error || inbox.error || attention.stale;
  const stale = (list.error && list.data) || (inbox.error && inbox.data) || (attention.stale && attention.data);
  const fetching = list.isFetching || inbox.isFetching || attention.isFetching;
  const firstChatKey = profile && assistantTabFirstChatKey(threadId, profile.id);
  return <section key={threadId} className="assistants-panel assistants-thread-tab bg-background text-foreground" aria-label="Помощники">
    <header className="assistants-thread-head">
      {showList ? (
        <button type="button" ref={focusTarget} className="assistants-button assistants-side-inbox"
          onClick={() => navigate.toPluginPanel('assistants', { subPath: 'inbox' })}>
          <PanelIcon name="inbox" /><span className="assistants-inbox-label">Входящие</span>
          {counts && <span className="assistants-inbox-count" data-urgent={counts.tone === 'warning'} aria-label={counts.label}>
            {Math.min(counts.count ?? 0, 99)}{(counts.count ?? 0) > 99 && '+'}
          </span>}
        </button>
      ) : <div className="assistants-thread-heading">
        <button type="button" ref={focusTarget} className="assistants-button assistants-quiet"
          onClick={() => open(showHandoff && profile ? { kind: 'profile', assistantId: profile.id } : listScreen)}>
          <PanelIcon name="back" />{showHandoff && profile ? 'К чату' : 'К списку'}
        </button>
        {profile && <>
          <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={24} />
          <h2 className="truncate" title={profile.name}>{profile.name}</h2>
        </>}
      </div>}
      {!showHandoff && <div className="assistants-thread-actions">
        {profile && <button type="button" className="assistants-button assistants-quiet"
          onClick={() => navigate.toPluginPanel('assistants', { subPath: profile.id })}>
          <PanelIcon name="external" />Открыть полностью
        </button>}
        <button type="button" className="assistants-button"
          onClick={() => open({ kind: 'handoff', assistantId: profile?.id ?? null })}>Передать контекст этого треда</button>
      </div>}
    </header>
    {failed && <div className="assistants-thread-feedback assistants-query-error" role="status">
      <p className="assistants-hint">{stale ? 'Данные могут быть устаревшими.' : 'Не удалось обновить данные вкладки.'}</p>
      <button type="button" className="assistants-button" disabled={fetching} onClick={() => void refresh()}>Повторить</button>
    </div>}
    {showHandoff ? (
      <div className="assistants-thread-content assistants-main-scroll">
        <p className="assistants-hint">Передача контекста пока недоступна.</p>
      </div>
    ) : showList ? (
      <div className="assistants-thread-content assistants-main-scroll">
        <TabProfileGroup title="Активные" profiles={groups.active} threads={byThread} attention={attention.data}
          onOpen={assistantId => open({ kind: 'profile', assistantId })} />
        <TabProfileGroup title="Начать первый чат" profiles={groups.draft} threads={byThread}
          onOpen={assistantId => open({ kind: 'profile', assistantId })} />
        {!list.data && !list.error && <p className="assistants-hint" role="status">Загрузка помощников…</p>}
        {list.data && !groups.active.length && !groups.draft.length && <p className="assistants-hint">Нет доступных помощников.</p>}
      </div>
    ) : rootId ? (
      <ThreadChat key={rootId} threadId={rootId} variant="compact" layout="contained" permissionPolicy="inherit" className="min-h-0 flex-1" />
    ) : tabVisible && profile && !profile.threadId ? (
      <FirstChat key={firstChatKey} draftKey={firstChatKey}
        profile={profile} onAdapt={() => navigate.toPluginPanel('assistants', { subPath: profile.id + '/adapt' })}
        onStarted={() => list.refetch()} />
    ) : null}
  </section>;
}
