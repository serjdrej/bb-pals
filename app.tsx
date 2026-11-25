import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  definePluginApp, experimental_useRpcQuery, experimental_useSidebarThreads, ThreadChat, useBbNavigate, useRpc,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { AssistantAvatar } from './components/AssistantAvatar.tsx';
import { AssistantSidebar } from './components/AssistantSidebar.tsx';
import { FirstChat } from './components/FirstChat.tsx';
import { PanelIcon, PanelTooltip, StatusGlyph } from './components/PanelUi.tsx';
import { ProfileEditor } from './components/ProfileEditor.tsx';
import { WatchPanel } from './components/WatchPanel.tsx';
import { assistantsRpc, type AssistantProfile } from './rpc.ts';
import { assistantRoute, groupProfiles, profileStatus, resolveProfile, type WatchBadge } from './ui-logic.ts';
import { useVisiblePolling } from './use-visible-polling.ts';
import './panel.css';

const mobileQuery = '(width < 768px)';
const getMobile = () => window.matchMedia(mobileQuery).matches;
function subscribeToMobile(callback: () => void) {
  const media = window.matchMedia(mobileQuery);
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
}

function PanelHeader({ title, profile, status, onBack, onEdit, onWatch }: {
  title: string;
  profile?: AssistantProfile;
  status?: ReturnType<typeof profileStatus>;
  onBack?: () => void;
  onEdit?: () => void;
  onWatch?: () => void;
}) {
  return (
    <header className="assistants-main-head">
      {onBack && (
        <button type="button" className="assistants-button assistants-quiet assistants-back" onClick={onBack}>
          <PanelIcon name="back" />Назад
        </button>
      )}
      {profile && <AssistantAvatar profileId={profile.id} avatar={profile.avatar} />}
      <h2 className="truncate" tabIndex={-1} data-assistants-focus="heading">{title}</h2>
      {status && (
        <span className="assistants-head-status">
          <StatusGlyph status={status} />
          <span className="assistants-head-label truncate" aria-hidden="true">{status.label}</span>
          <span className="sr-only">{status.accessible}</span>
        </span>
      )}
      {onEdit && <div className="assistants-head-actions">
        {onWatch && <button type="button" className="assistants-button assistants-quiet assistants-head-watch"
          aria-label="Наблюдение" data-assistants-tip="Наблюдение" data-assistants-focus="header-watch" onClick={onWatch}>
          <PanelIcon name="aperture" /><span>Наблюдение</span>
        </button>}
        <button type="button" className="assistants-icon" aria-label="Настройки профиля"
          data-assistants-tip="Настройки профиля" data-assistants-focus="header-edit" onClick={onEdit}><PanelIcon name="settings" /></button>
      </div>}
    </header>
  );
}

const readStates = {
  loading: { title: 'Загрузка помощников…' },
  empty: { title: 'Создайте первого помощника', icon: 'aperture', copy: 'Задайте ему имя и инструкции. У помощника будет свой постоянный чат.', action: 'Новый помощник' },
  error: { title: 'Не удалось загрузить помощников', icon: 'alert', copy: 'Проверьте соединение и повторите запрос.', action: 'Повторить' },
  missing: { title: 'Не найдено', icon: 'chat', copy: 'Вернитесь к списку и выберите другой профиль.', action: 'К списку' },
} as const;

function ReadScreen({ state, error, fetching, onAction }: {
  state: keyof typeof readStates;
  error?: string;
  fetching: boolean;
  onAction(): void;
}) {
  const content = readStates[state];
  return (
    <div className="assistants-main-scroll" aria-busy={state === 'loading' || undefined}>
      <section className="assistants-landing assistants-read-state">
        <div className={'assistants-well ' + ('icon' in content ? 'assistants-optical' : 'assistants-mask')} aria-hidden="true">
          {'icon' in content && <PanelIcon name={content.icon} size={35} />}
        </div>
        <h2 className="assistants-page-title" role={state === 'error' ? 'alert' : state === 'loading' ? 'status' : undefined}>{content.title}</h2>
        {'copy' in content ? <p>{state === 'error' && error ? error : content.copy}</p> : (
          <div className="assistants-skeletons" aria-hidden="true"><span /><span /></div>
        )}
        {'action' in content && (
          <button type="button" className={'assistants-button' + (state === 'empty' ? ' assistants-primary' : '')}
            disabled={state === 'error' && fetching} onClick={onAction}>
            {state === 'empty' && <PanelIcon name="plus" />}{content.action}
          </button>
        )}
      </section>
    </div>
  );
}

function Assistants({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof assistantsRpc>();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const live = experimental_useSidebarThreads();
  const mobile = useSyncExternalStore(subscribeToMobile, getMobile, () => false);
  const [now, setNow] = useState(Date.now);
  const [rootSelection, setRootSelection] = useState<string>();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState('');
  const [badges, setBadges] = useState<ReadonlyMap<string, WatchBadge>>(() => new Map());
  const [badgeRefresh, setBadgeRefresh] = useState(0);
  const [startedThreads, setStartedThreads] = useState<ReadonlyMap<string, string>>(() => new Map());
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef({ subPath, selectedId: undefined as string | undefined });
  const nextFocus = useRef<string[] | undefined>(undefined);
  const focusFrame = useRef<number | undefined>(undefined);
  const directoryOpener = useRef<{ id: string; focus: string } | undefined>(undefined);
  const editorOpener = useRef('header-edit');
  const newReturn = useRef<string | undefined>(undefined);
  const retrying = useRef(false);

  const byThread = useMemo(() => new Map(live.threads.map(thread => [thread.id, thread])), [live.threads]);
  const profiles = useMemo(() => (list.data ?? []).map(profile => {
    const started = startedThreads.get(profile.id);
    return started && !profile.threadId ? { ...profile, threadId: started } : profile;
  }), [list.data, startedThreads]);
  const groups = useMemo(() => groupProfiles(profiles), [profiles]);
  const ordered = useMemo(() => [...groups.active, ...groups.draft, ...groups.archive], [groups]);
  const route = assistantRoute(subPath);
  const explicit = route.kind === 'profile' ? resolveProfile(profiles, route.id) : undefined;
  const selected = route.kind === 'root'
    ? profiles.find(profile => profile.id === rootSelection) ?? ordered[0]
    : explicit;
  const selectedId = selected?.id;
  const editing = route.kind === 'new' || (route.kind === 'profile' && route.view === 'edit' && !!selected);
  const watching = route.kind === 'profile' && route.view === 'watch' && !!selected;
  const loading = !list.data && !list.error;
  const rootRoute = route.kind === 'root';
  const watchBadgeIds = mobile && !rootRoute ? [] :
    [...groups.active, ...groups.draft, ...(archiveOpen ? groups.archive : [])].map(profile => profile.id).sort();
  const refreshBadges = useCallback(() => setBadgeRefresh(key => key + 1), []);

  useVisiblePolling({
    enabled: watchBadgeIds.length > 0,
    interval: 30_000,
    refreshKey: badgeRefresh + ':' + watchBadgeIds.join(','),
    read: async signal => {
      const batches = [];
      for (let index = 0; index < watchBadgeIds.length; index += 100) batches.push(watchBadgeIds.slice(index, index + 100));
      const results = await Promise.allSettled(batches.map(ids => rpc.call('watchBadges', { ids })));
      if (signal.aborted) return;
      setBadges(new Map(results.flatMap(result => result.status === 'fulfilled' && result.value.ok
        ? result.value.data.items.map(badge => [badge.id, badge] as const) : [])));
    },
  });

  useLayoutEffect(() => {
    if (selected?.archived) setArchiveOpen(true);
  }, [selectedId, selected?.archived, subPath]);

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    if (rootRoute && !mobile && selectedId) setRootSelection(selectedId);
  }, [rootRoute, mobile, selectedId]);

  useEffect(() => {
    if (!list.data || !startedThreads.size) return;
    const unresolved = new Map(list.data.flatMap(({ id, threadId }) => {
      const started = startedThreads.get(id);
      return started && !threadId ? [[id, started] as const] : [];
    }));
    if (unresolved.size !== startedThreads.size) setStartedThreads(unresolved);
  }, [list.data, startedThreads]);

  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { subPath, selectedId };
    if (last.subPath === subPath) return;
    const lastRoute = assistantRoute(last.subPath);
    const returningFromWatch = lastRoute.kind === 'profile' && lastRoute.view === 'watch' &&
      last.selectedId === selectedId && !editing && !watching && !(mobile && rootRoute);
    const targets = nextFocus.current ?? (returningFromWatch ? ['header-watch'] : rootRoute
      ? [last.selectedId ? 'row:' + last.selectedId : 'new']
      : [editing ? 'editor-name' : 'heading']);
    nextFocus.current = undefined;
    if (focusFrame.current !== undefined) window.cancelAnimationFrame(focusFrame.current);
    focusFrame.current = window.requestAnimationFrame(() => {
      focusFrame.current = undefined;
      const nodes = Array.from(root.current?.querySelectorAll<HTMLElement>('[data-assistants-focus]') ?? []);
      for (const target of [...targets, 'heading', 'new']) {
        const node = nodes.find(item => item.dataset.assistantsFocus === target && item.getClientRects().length > 0);
        if (node) {
          node.focus({ preventScroll: target === 'heading' });
          break;
        }
      }
    });
  }, [subPath, selectedId, editing, watching, rootRoute, mobile]);

  useLayoutEffect(() => () => {
    if (focusFrame.current !== undefined) window.cancelAnimationFrame(focusFrame.current);
  }, []);

  function statusOf(profile: AssistantProfile) {
    return profileStatus(profile, profile.threadId ? byThread.get(profile.threadId) : undefined);
  }

  function open(path = '', ...focus: string[]) {
    if (path === subPath) return;
    setArchiveNotice('');
    nextFocus.current = focus;
    navigate.toPluginPanel('assistants', path ? { subPath: path } : undefined);
  }

  function openProfile(id: string) {
    directoryOpener.current = { id, focus: 'row:' + id };
    open(id, 'heading');
  }

  function editProfile(id: string, opener: string) {
    editorOpener.current = opener;
    if (opener !== 'header-edit') directoryOpener.current = { id, focus: opener };
    open(id + '/edit', 'editor-name');
  }

  function openNew() {
    newReturn.current = mobile && rootRoute ? undefined : selectedId;
    open('new', 'editor-name');
  }

  function backToList(id = selectedId) {
    if (id) setRootSelection(id);
    const opener = directoryOpener.current;
    open('', ...(id ? [opener?.id === id ? opener.focus : 'row:' + id, 'row:' + id] : ['new']));
  }

  async function retry() {
    if (retrying.current || list.isFetching) return;
    retrying.current = true;
    try { await list.refetch(); } finally { retrying.current = false; }
  }

  let body;
  if (editing) {
    body = <>
      <PanelHeader title="Профиль" onBack={() => backToList()} />
      <ProfileEditor key={selectedId ?? 'new'} profile={selected}
        onCancel={() => {
          if (selectedId) open(selectedId, editorOpener.current, 'header-edit');
          else open(newReturn.current, 'new');
        }}
        onSaved={async id => {
          await list.refetch();
          if (previous.current.subPath === subPath) open(id, 'heading');
        }}
        onRefresh={list.refetch}
        onCloned={async id => {
          await list.refetch();
          if (previous.current.subPath === subPath) open(id + '/edit', 'editor-name');
        }}
        onArchived={async (id, notice) => {
          await list.refetch();
          refreshBadges();
          if (previous.current.subPath !== subPath) return;
          setRootSelection(id);
          open('', 'row:' + id);
          setArchiveNotice(notice ?? '');
        }}
        onWatch={() => {
          if (selectedId) open(selectedId + '/watch', 'heading');
        }}
        onDiscarded={async id => {
          const index = ordered.findIndex(profile => profile.id === id);
          const next = ordered[index + 1] ?? ordered[index - 1];
          await list.refetch();
          if (previous.current.subPath !== subPath) return;
          setRootSelection(next?.id);
          open('', next ? 'row:' + next.id : 'new');
        }} />
    </>;
  } else if (watching && selected) {
    body = <>
      <PanelHeader title="Наблюдение" profile={selected} onBack={() => open(selected.id, 'header-watch')} />
      <WatchPanel key={selected.id} id={selected.id} onBadgeChange={refreshBadges} />
    </>;
  } else if (selected) {
    body = <>
      <PanelHeader title={selected.threadId ? selected.name : 'Первый чат'} profile={selected} status={statusOf(selected)}
        onBack={() => backToList()} onEdit={() => editProfile(selected.id, 'header-edit')}
        onWatch={() => open(selected.id + '/watch', 'heading')} />
      {selected.threadId ? (
        <ThreadChat key={selected.threadId} threadId={selected.threadId} variant="full" className="min-h-0 flex-1" />
      ) : (
        <FirstChat key={selected.id} profile={selected} onStarted={async threadId => {
          await list.refetch();
          // The successful start supplies the link even if the follow-up list read fails.
          setStartedThreads(current => new Map(current).set(selected.id, threadId));
        }} />
      )}
    </>;
  } else {
    const state = loading ? 'loading' : !list.data ? 'error' : rootRoute ? 'empty' : 'missing';
    body = <>
      <PanelHeader title="Помощники" onBack={!rootRoute ? () => backToList() : undefined} />
      <ReadScreen state={state} error={list.error?.message} fetching={list.isFetching}
        onAction={state === 'error' ? retry : state === 'missing' ? () => backToList() : openNew} />
    </>;
  }

  return (
    <div ref={root} className="assistants-panel bg-background text-foreground" data-root-route={rootRoute}>
      <AssistantSidebar groups={groups} mobile={mobile} selected={mobile && rootRoute && rootSelection !== selectedId ? undefined : selected}
        archiveOpen={archiveOpen} onArchiveToggle={() => setArchiveOpen(open => !open)} notice={archiveNotice}
        badges={badges} statusOf={statusOf} now={now} onOpen={openProfile}
        onEdit={id => editProfile(id, 'edit:' + id)} onNew={openNew} onRetry={retry}
        loading={loading} fetching={list.isFetching}
        empty={!!list.data && profiles.length === 0} error={list.error?.message} />
      <main className="assistants-main" aria-label="Рабочая область">{mobile && rootRoute ? null : body}</main>
      <PanelTooltip root={root} />
    </div>
  );
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: 'assistants', path: 'assistants', title: 'Помощники', icon: 'Bot', component: Assistants });
});
