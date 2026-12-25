import { useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  experimental_useRpcQuery,
  experimental_useSidebarThreads, ThreadChat, useBbNavigate, useRpc,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { AssistantBuilder } from './AssistantBuilder.tsx';
import { DecisionsPanel } from './DecisionsPanel.tsx';
import { FirstChat } from './FirstChat.tsx';
import { InboxItemScreen, InboxPanel } from './InboxPanel.tsx';
import { MemoryPanel } from './MemoryPanel.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';
import { ProfileEditor } from './ProfileEditor.tsx';
import { RoutinesPanel } from './RoutinesPanel.tsx';
import { TemplateScreen, TemplatesGallery } from './TemplatesGallery.tsx';
import { TodayPanel } from './TodayPanel.tsx';
import { prepareTemplateInterview } from '../panel-session.ts';
import { assistantsRpc, type AssistantProfile } from '../rpc.ts';
import { WorkLaunchPanel } from './WorkLaunchPanel.tsx';

import { assistantRoute, compactPanel, groupProfiles, inboxFilterOf, inboxPath, profileBodyNav, profileStatus, resolveProfile, sessionApplyInput,
  sidebarViewport, templatePath, type TemplateAdaptationInput } from '../ui-logic.ts';
import { paneHeader, peekTodayReturn, rememberTodayReturn, usePanelWidth, setTodayView, takeTodayReturn, useTodayView } from '../today-view-store.ts';
import { useAttentionSummary, useInboxCounts } from '../use-assistant-attention.ts';
import { ru, type MessageKey } from '../i18n.ts';

function PanelHeader({ title, profile, status, onBack, alwaysBack, children }: {
  title: string;
  profile?: AssistantProfile;
  status?: ReturnType<typeof profileStatus>;
  onBack?: () => void;
  alwaysBack?: boolean;
  children?: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <header className="assistants-main-head">
      {onBack && (
        <button type="button" className="assistants-button assistants-quiet assistants-back" data-always={alwaysBack} onClick={onBack}>
          <PanelIcon name="back" />{t('back')}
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
      {children}
    </header>
  );
}

function ItemWork({ itemId }: { itemId: string }) {
  const { t, rpcMessage } = useLocale();
  const result = experimental_useRpcQuery({ contract: assistantsRpc, method: 'inboxGet', input: { itemId } });
  const owner = result.data?.ok ? result.data.data.assistantId : undefined;
  const [lastOwner, setLastOwner] = useState(owner);
  if (owner && owner !== lastOwner) setLastOwner(owner);
  if (lastOwner) return <WorkLaunchPanel assistantId={lastOwner} itemId={itemId} />;
  const error = result.data?.ok === false ? rpcMessage(result.data) : result.error ? t('itemLoadFailed') : undefined;
  return <div className="assistants-main-scroll">
    <section className="assistants-records">
      {error ? <div className="assistants-query-error">
        <p className="assistants-error" role="alert">{error}</p>
        <button type="button" className="assistants-button" disabled={result.isFetching}
          onClick={() => void result.refetch()}>{t('retry')}</button>
      </div> : <p role="status">{t('loadingItem')}</p>}
    </section>
  </div>;
}

const readStates = {
  loading: { title: 'loadingPals' },
  empty: { title: 'createFirstPal', icon: 'aperture', copy: 'firstPalDescription', action: 'newPal' },
  error: { title: 'palsLoadFailed', icon: 'alert', copy: 'checkConnection', action: 'retry' },
  missing: { title: 'notFound', icon: 'chat', copy: 'chooseAnotherProfile', action: 'backToList' },
} as const;

function ReadScreen({ state, fetching, onAction }: {
  state: keyof typeof readStates;
  fetching: boolean;
  onAction(): void;
}) {
  const { t } = useLocale();
  const content = readStates[state];
  return (
    <div className="assistants-main-scroll" aria-busy={state === 'loading' || undefined}>
      <section className="assistants-landing assistants-read-state">
        <div className={'assistants-well ' + ('icon' in content ? 'assistants-optical' : 'assistants-mask')} aria-hidden="true">
          {'icon' in content && <PanelIcon name={content.icon} size={35} />}
        </div>
        <h2 className="assistants-page-title" role={state === 'error' ? 'alert' : state === 'loading' ? 'status' : undefined}>{t(content.title)}</h2>
        {'copy' in content ? <p>{t(content.copy)}</p> : (
          <div className="assistants-skeletons" aria-hidden="true"><span /><span /></div>
        )}
        {'action' in content && (
          <button type="button" className={'assistants-button' + (state === 'empty' ? ' assistants-primary' : '')}
            disabled={state === 'error' && fetching} onClick={onAction}>
            {state === 'empty' && <PanelIcon name="plus" />}{t(content.action)}
          </button>
        )}
      </section>
    </div>
  );
}

const sessionBlockKeys = ['sessionWaitingForMessage', 'sessionWaitingForIdle', 'sessionWaitingForQueue', 'sessionWaitingForForms'] as const;

function SessionFreshnessBanner({ assistantId, onOpenMemory }: { assistantId: string; onOpenMemory(): void }) {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'sessionStatus', input: { assistantId } });
  const [confirmDigest, setConfirmDigest] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | { key: MessageKey }>();
  const submitting = useRef(false);
  const session = query.data?.ok ? query.data.data : undefined;
  const omittedMemory = session?.omittedActiveCount ?? 0;
  if (!session || (session.status !== 'stale' && session.status !== 'applying' && omittedMemory === 0) && !error) return null;
  const confirming = confirmDigest === session.desiredDigest;
  const blocked = sessionBlockKeys.find(key => ru[key] === session.blockedReason);

  async function apply() {
    if (!session || submitting.current || !session.canClear || !confirming) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const input = sessionApplyInput(assistantId, session.desiredDigest, crypto.randomUUID());
      const response = await rpc.call('sessionApply', input);
      if (!response.ok) setError({ message: rpcMessage(response) });
      setConfirmDigest(undefined);
      await query.refetch();
    } catch { setError({ key: 'sessionApplyFailed' }); }
    finally { submitting.current = false; setBusy(false); }
  }

  return <div className="assistants-session-banner" aria-live="polite">
    {omittedMemory > 0 && <span className="assistants-console-chip" data-tone="amber">{t('memoryOmittedFromSession', { count: omittedMemory })}
      <button type="button" className="assistants-button assistants-quiet" onClick={onOpenMemory}>{t('openMemory')}</button>
    </span>}
    {session.status === 'applying' && <span>{t('sessionApplying')}</span>}
    {session.status === 'stale' && <>
      <div className="assistants-session-actions">
        <span>{t('settingsUpdated')}</span>
        <button type="button" className="assistants-button" disabled={busy || !session.canClear} aria-expanded={confirming}
          onClick={() => setConfirmDigest(confirming ? undefined : session.desiredDigest)}>{t('applyFreshContext')}</button>
      </div>
      {session.blockedReason && <small>{blocked ? t(blocked) : session.blockedReason}</small>}
      {confirming && <div className="assistants-session-actions">
        <span>{t('freshContextDescription')}</span>
        <button type="button" className="assistants-button" disabled={busy}
          onClick={() => setConfirmDigest(undefined)}>{t('cancel')}</button>
        <button type="button" className="assistants-button" disabled={busy || !session.canClear}
          onClick={() => void apply()}>{t('confirmReset')}</button>
      </div>}
    </>}
    {error && <small role="alert">{'key' in error ? t(error.key) : error.message}</small>}
  </div>;
}

export function PalsPanel({ subPath }: PluginNavPanelProps) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const inboxCounts = useInboxCounts();
  const attention = useAttentionSummary();
  const live = experimental_useSidebarThreads();
  const [viewport, setViewport] = useState<'mobile' | 'narrow' | 'wide'>('wide');
  const mobile = viewport === 'mobile';
  const [todayView] = useTodayView();
  const [now, setNow] = useState(Date.now);
  const [startedThreads, setStartedThreads] = useState<ReadonlyMap<string, string>>(() => new Map());
  const root = useRef<HTMLDivElement>(null);
  const width = usePanelWidth(root);
  const [paneKey, setPaneKey] = useState<object>(() => ({}));
  const bodyNav = profileBodyNav(width);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    setPaneKey(element.closest('[data-pane-id], [data-bb-pane-id]') ?? paneHeader(element) ?? element);
    const update = () => {
      setViewport(sidebarViewport(element.clientWidth));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const previous = useRef({ subPath, selectedId: undefined as string | undefined });
  const nextFocus = useRef<string[] | undefined>(undefined);
  const focusFrame = useRef<number | undefined>(undefined);
  const directoryOpener = useRef<{ id: string; focus: string } | undefined>(undefined);
  const editorOpener = useRef<{ path: string; focus: string } | undefined>(undefined);
  const itemOpener = useRef<{ itemId: string; path: string } | undefined>(undefined);
  const workOpener = useRef<{ id: string; path: string; focus: string } | undefined>(undefined);
  const inboxCursors = useRef(new Map<string, { cursors: readonly (string | undefined)[]; search: string }>());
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
  const [templateAdaptation, setTemplateAdaptation] = useState<TemplateAdaptationInput>();
  const explicit = (route.kind === 'profile' || route.kind === 'inbox') && route.id ? resolveProfile(profiles, route.id) : undefined;
  const selected = explicit;
  const selectedId = selected?.id;
  const openCount = selected && attention.data?.byAssistant[selected.id]?.open;
  const editing = route.kind === 'new-builder' || (route.kind === 'profile' && route.view === 'edit' && !!selected);
  const view = route.kind === 'profile' ? route.view : 'chat';
  useLayoutEffect(() => {
    if (bodyNav && selectedId) {
      root.current?.querySelector<HTMLElement>('.pals-body-sections [aria-current="page"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [bodyNav, subPath, selectedId, width]);
  const loading = !list.data && !list.error;
  // BB opens the panel root from the rail and More. Back still reaches the directory.
  const enteringPanel = useRef(!subPath);
  useEffect(() => {
    if (!enteringPanel.current) return;
    enteringPanel.current = false;
    if (!subPath) navigate.toPluginPanel('pals', { subPath: 'today', replace: true });
  }, [subPath, navigate]);
  const rootRoute = route.kind === 'root';

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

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
    const targets = nextFocus.current ?? (rootRoute
      ? [lastRoute.kind === 'today' ? 'today' : lastRoute.kind === 'inbox' ? last.selectedId ? 'inbox:' + last.selectedId : 'inbox'
        : last.selectedId ? 'row:' + last.selectedId : 'new']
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
  }, [subPath, selectedId, editing, rootRoute]);

  useLayoutEffect(() => () => {
    if (focusFrame.current !== undefined) window.cancelAnimationFrame(focusFrame.current);
  }, []);

  useLayoutEffect(() => {
    if (route.kind !== 'today' && route.kind !== 'root') return;
    const saved = peekTodayReturn(paneKey);
    const panel = root.current;
    if (!saved || !panel) return;
    setTodayView(saved.view);
    let attempts = 0;
    let cancelled = false;
    let restoreFrame: number | undefined;
    const findOrigin = (id: string) => root.current?.querySelector<HTMLElement>(`[data-today-origin="${CSS.escape(id)}"]`);
    const routineIdFromOrigin = (id: string) => {
      if (id.startsWith('cluster-item:')) return id.slice('cluster-item:'.length);
      if (id.startsWith('cluster-trigger:')) return id.slice('cluster-trigger:'.length).split(':').find(Boolean) ?? '';
      const split = id.indexOf(':');
      return split >= 0 ? id.slice(split + 1) : '';
    };
    const restore = () => {
      if (cancelled || peekTodayReturn(paneKey) !== saved) return;
      const active = document.activeElement;
      if (active && active !== document.body) {
        takeTodayReturn(paneKey);
        return;
      }
      const scroller = panel.querySelector<HTMLElement>('.today-scroll');
      const exact = findOrigin(saved.originId);
      if (exact) {
        if (scroller) scroller.scrollTop = saved.scrollTop;
        exact.focus({ preventScroll: true });
        if (document.activeElement === exact) {
          takeTodayReturn(paneKey);
          return;
        }
      }
      // Cached rows can mount before todayGet finishes. Only spend retries on a settled schedule.
      if (panel.querySelector('.today-onboarding, .assistants-console [role="alert"]')) {
        takeTodayReturn(paneKey);
        return;
      }
      if (!panel.querySelector('.today-schedule') || panel.querySelector('.today-shell[data-today-fetching="true"]')) {
        observer.observe(panel, { childList: true, subtree: true, attributeFilter: ['data-today-fetching'] });
        return;
      }
      if (attempts++ < 15) {
        restoreFrame = window.requestAnimationFrame(restore);
        focusFrame.current = restoreFrame;
        return;
      }
      takeTodayReturn(paneKey);
      if (scroller) scroller.scrollTop = saved.scrollTop;
      const routineId = routineIdFromOrigin(saved.originId);
      const origin = (saved.fallbackOrigin ? findOrigin(saved.fallbackOrigin) : undefined)
        ?? (routineId ? Array.from(root.current?.querySelectorAll<HTMLElement>('[data-today-origin^="cluster-trigger:"]') ?? [])
          .find(node => (node.dataset.todayOrigin ?? '').split(':').includes(routineId)) : undefined)
        ?? (routineId ? findOrigin('run:' + routineId) : undefined);
      if (origin) origin.focus({ preventScroll: true });
      else {
        const toggle = panel.querySelector<HTMLElement>('.today-schedule > button');
        (toggle ?? panel.querySelector<HTMLElement>('.today-schedule h2'))?.focus();
      }
    };
    const observer = new MutationObserver(() => {
      observer.disconnect();
      restore();
    });
    restore();
    return () => {
      observer.disconnect();
      cancelled = true;
      if (restoreFrame !== undefined) window.cancelAnimationFrame(restoreFrame);
    };
  }, [paneKey, route.kind, subPath]);

  function statusOf(profile: AssistantProfile) {
    return profileStatus(profile, profile.threadId ? byThread.get(profile.threadId) : undefined, locale);
  }

  function open(path = '', ...focus: string[]) {
    if (path.split('/').map(encodeURIComponent).join('/') === subPath) return;
    const fromToday = route.kind === 'today' || route.kind === 'root';
    if (fromToday && path.includes('/routines/')) {
      const scroller = root.current?.querySelector<HTMLElement>('.today-scroll');
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      rememberTodayReturn({
        view: todayView, scrollTop: scroller?.scrollTop ?? 0, originId: active?.dataset.todayOrigin || path,
        fallbackOrigin: active?.dataset.todayFallback,
      }, paneKey);
    }
    nextFocus.current = focus;
    navigate.toPluginPanel('pals', path ? { subPath: path } : undefined);
  }

  function openProfile(id: string) {
    directoryOpener.current = { id, focus: 'row:' + id };
    open(id, 'heading');
  }

  function openNew() {
    newReturn.current = route.kind === 'today' || route.kind === 'root' ? 'today' : selectedId;
    open('new', 'heading');
  }

  function backToList(id = selectedId) {
    const opener = directoryOpener.current;
    open('today', ...(id ? [opener && opener.id === id ? opener.focus : 'row:' + id, 'row:' + id] : ['new']));
  }

  function openInbox(id?: string) {
    if (id) directoryOpener.current = { id, focus: 'inbox:' + id };
    const path = inboxPath('open', id);
    inboxCursors.current.delete(path);
    open(path, 'heading');
  }

  function openItem(itemId: string) {
    if (route.kind === 'inbox') itemOpener.current = { itemId, path: inboxPath(route.status, selectedId, inboxFilterOf(route)) };
    else if (route.kind === 'today' || route.kind === 'decisions') itemOpener.current = { itemId, path: subPath };
    open('inbox/item/' + itemId, 'heading');
  }

  function openItemWork(itemId: string) {
    const itemPath = 'inbox/item/' + itemId;
    const path = route.kind === 'inbox' ? inboxPath(route.status, selectedId, inboxFilterOf(route)) : itemPath;
    workOpener.current = { id: itemId, path, focus: 'work:' + itemId };
    open(itemPath + '/work', 'heading');
  }

  function backFromWork(id: string, path: string, focus: string) {
    const opener = workOpener.current;
    if (opener?.id === id) open(opener.path, opener.focus, 'item:' + id);
    else open(path, focus);
  }

  function cancelEdit() {
    if (!selectedId) { open(newReturn.current ?? 'today', 'new'); return; }
    const opener = editorOpener.current;
    if (opener?.path === '') backToList(selectedId);
    else open(opener?.path ?? selectedId, opener?.focus ?? 'header-edit');
  }

  async function retry() {
    if (retrying.current || list.isFetching) return;
    retrying.current = true;
    try { await list.refetch(); } finally { retrying.current = false; }
  }

  let body;
  if (editing) {
    const editor = <ProfileEditor key={selectedId ?? 'new'} profile={selected} now={now}
        onCancel={cancelEdit}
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
          if (previous.current.subPath !== subPath) return;
          open('today', 'row:' + id);
          if (notice) toast.warning(notice);
        }}
        onRoutines={() => {
          if (selectedId) open(selectedId + '/routines', 'heading');
        }}
        onAdapt={selectedId ? () => open(selectedId + '/adapt', 'heading') : undefined}
        onDiscarded={async id => {
          const index = ordered.findIndex(profile => profile.id === id);
          const next = ordered[index + 1] ?? ordered[index - 1];
          await list.refetch();
          if (previous.current.subPath !== subPath) return;
          open('today', next ? 'row:' + next.id : 'new');
        }} />;
    body = <>
      {route.kind === 'new-builder' && <PanelHeader title={t('newPal')} onBack={() => open('new', 'heading')} />}
      {route.kind === 'new-builder'
        ? <AssistantBuilder key={route.mode} mobile={mobile} profiles={profiles} manualForm={editor} initialMode={route.mode}
          onOpen={path => {
            void list.refetch().then(() => {
              if (previous.current.subPath === subPath) open(path, 'heading');
            });
          }} />
        : editor}
    </>;
  } else if (route.kind === 'new') {
    body = <TemplatesGallery onOpen={path => open(path, 'heading')} />;
  } else if (route.kind === 'template') {
    const previewPath = templatePath(route.templateId);
    const back = () => open(route.view === 'adapt' ? previewPath : 'new', 'heading');
    const staged = templateAdaptation?.templateId === route.templateId ? templateAdaptation : undefined;
    const templateScreen = <TemplateScreen key={subPath} templateId={route.templateId} editing={route.view === 'edit'}
      staged={staged}
      onOpen={path => open(path, 'heading')} onCreated={id => {
        setTemplateAdaptation(undefined);
        void list.refetch().then(() => { if (previous.current.subPath === subPath) openProfile(id); });
      }}
      onAdapt={input => {
        prepareTemplateInterview(input.templateId);
        setTemplateAdaptation(input);
        if (route.view !== 'adapt') open(templatePath(input.templateId, 'adapt'), 'heading');
      }} />;
    body = <>
      <PanelHeader title={route.view === 'adapt' ? t('adaptTemplateTitle') : t('palTemplate')} onBack={back} />
      {route.view === 'adapt' ? <AssistantBuilder key={subPath} mobile={mobile} profiles={profiles}
        template={{ id: route.templateId, staged, prepare: templateScreen }} onOpen={path => {
          void list.refetch().then(() => {
            if (previous.current.subPath === subPath) { setTemplateAdaptation(undefined); open(path, 'heading'); }
          });
        }} /> : templateScreen}
    </>;
  } else if (route.kind === 'today' || route.kind === 'root') {
    body = <>
      <TodayPanel paneKey={paneKey} profiles={ordered} statusOf={statusOf} compact={compactPanel(width)}
        attentionStale={attention.stale} retryAttention={attention.refetch}
        attention={attention.data} onAssistantInbox={id => openInbox(id)}
        inboxStale={inboxCounts.error} retryInbox={inboxCounts.refetch}
        listLoading={loading} listError={!!list.error} retryList={retry} onNew={openNew} onOpen={path => {
        if (path.endsWith('/edit')) editorOpener.current = { path: 'today', focus: 'heading' };
        open(path, path.endsWith('/edit') ? 'editor-name' : 'heading');
      }} onItem={openItem} />
    </>;
  } else if (route.kind === 'decisions') {
    body = <DecisionsPanel key={subPath} profiles={ordered} assistantId={'assistantId' in route ? route.assistantId : undefined} onItem={openItem} />;
  } else if (route.kind === 'inbox' && (!route.id || selected)) {
    const path = inboxPath(route.status, selectedId, inboxFilterOf(route));
    body = <>
      <InboxPanel key={path} status={route.status} assistantId={selectedId} kind={inboxFilterOf(route)}
        initialCursors={inboxCursors.current.get(path)?.cursors}
        initialSearch={inboxCursors.current.get(path)?.search}
        onPage={(cursors, search) => inboxCursors.current.set(path, { cursors, search })}
        profiles={profiles} threads={byThread} now={now} onItem={openItem} onWork={openItemWork}
        countsError={inboxCounts.error} counts={inboxCounts.data} retryCounts={inboxCounts.refetch}
        onStatus={status => open(inboxPath(status, selectedId, inboxFilterOf(route)), 'inbox-tab:' + status)} />
    </>;
  } else if (route.kind === 'item' || route.kind === 'item-work') {
    const { itemId } = route;
    const itemPath = 'inbox/item/' + itemId;
    body = <>
      <PanelHeader title={route.kind === 'item' ? t('inboxItem') : t('workThread')} alwaysBack onBack={() => {
        if (route.kind === 'item-work') backFromWork(itemId, itemPath, 'work:' + itemId);
        else open(itemOpener.current?.itemId === itemId ? itemOpener.current.path : 'inbox', 'item:' + itemId);
      }} />
      {route.kind === 'item-work' ? <ItemWork key={itemId} itemId={itemId} /> :
        <InboxItemScreen key={itemId} itemId={itemId} profiles={profiles} threads={byThread} now={now}
          onItem={openItem} onWork={openItemWork} />}
    </>;
  } else if (selected) {
    const profile = selected;
    body = view === 'adapt' ? <>
      <PanelHeader title={t('adaptPal')} profile={profile} alwaysBack onBack={() => openProfile(profile.id)} />
      <AssistantBuilder key={subPath} mobile={mobile} profiles={profiles} target={profile}
        onOpen={path => void list.refetch().then(() => { if (previous.current.subPath === subPath) open(path, 'heading'); })} />
    </> : view === 'work' ? <>
      <PanelHeader title={t('workThread')} profile={selected} alwaysBack
        onBack={() => backFromWork(profile.id, profile.id, 'header-actions')} />
      <WorkLaunchPanel key={profile.id} assistantId={profile.id} />
    </> : <>
      {view === 'routines' ? <RoutinesPanel key={profile.id + ':' + ('routineId' in route ? route.routineId ?? '' : '')} profile={profile}
        routineId={'routineId' in route ? route.routineId : undefined}
        onBackToList={() => open(profile.id + '/routines', 'heading')}
        onOpenRoot={() => open(profile.id, 'heading')} /> :
        view === 'memory' ? <MemoryPanel key={selected.id} assistantId={selected.id} sopChars={selected.instructions.length} /> : selected.threadId ? (
        <>
          {!selected.archived && <SessionFreshnessBanner key={'session:' + selected.threadId} assistantId={selected.id} onOpenMemory={() => open(profile.id + '/memory', 'heading')} />}
          <ThreadChat key={selected.threadId} threadId={selected.threadId} variant="full" className="min-h-0 flex-1" />
        </>
      ) : (
        <FirstChat key={selected.id} profile={selected} onAdapt={() => open(profile.id + '/adapt', 'heading')} onStarted={async threadId => {
          await list.refetch();
          // The successful start supplies the link even if the follow-up list read fails.
          setStartedThreads(current => new Map(current).set(selected.id, threadId));
        }} />
      )}
    </>;
  } else {
    const state = route.kind === 'missing' ? 'missing' : loading ? 'loading' : !list.data ? 'error' : rootRoute ? 'empty' : 'missing';
    body = <>
      <PanelHeader title="Pals" onBack={!rootRoute ? () => backToList() : undefined} />
      <ReadScreen state={state} fetching={list.isFetching}
        onAction={state === 'error' ? retry : state === 'missing' ? () => backToList() : openNew} />
    </>;
  }

  return (
    <div ref={root} lang={locale} className="assistants-panel bg-background text-foreground" data-root-route={rootRoute} data-container-width={viewport}>
      {bodyNav && selected && <nav className="pals-body-sections" aria-label={t('profileSections')}>
        {[
          { key: 'chat', label: t('chat'), path: selected.id, current: route.kind !== 'inbox' && (view === 'chat' || view === 'work' || view === 'adapt') },
          { key: 'inbox', label: t('inbox') + (openCount ? ' (' + openCount + ')' : ''), path: inboxPath('open', selected.id), current: route.kind === 'inbox' },
          { key: 'routines', label: t('routines'), path: selected.id + '/routines', current: view === 'routines' },
          { key: 'memory', label: t('memory'), path: selected.id + '/memory', current: view === 'memory' },
          { key: 'settings', label: t('settings'), path: selected.id + '/edit', current: editing },
        ].map(section => <button type="button" key={section.key} aria-current={section.current ? 'page' : undefined}
          onFocus={event => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
          onClick={() => open(section.path, 'heading')}>{section.label}</button>)}
      </nav>}
      <main className="assistants-main" aria-label={t('workspace')}>{body}</main>

    </div>
  );
}
