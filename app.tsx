import { LocaleProvider, LocaleSwitcher, useCurrentLocale, useLocale } from './components/LocaleContext.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  definePluginApp, experimental_THREAD_ACTION_GROUPS, experimental_THREAD_INFO_ROW_GROUPS, experimental_useRpcQuery,
  experimental_useSidebarThreads, ThreadChat, useBbNavigate, useRpc,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { AssistantAvatar } from './components/AssistantAvatar.tsx';
import { ActionApprovalRenderer } from './components/ActionApprovalCard.tsx';
import { AssistantBuilder } from './components/AssistantBuilder.tsx';
import { AssistantSidebar } from './components/AssistantSidebar.tsx';
import { AssistantsThreadTab, useAssistantsTabVisible } from './components/AssistantsThreadTab.tsx';
import { DecisionsPanel } from './components/DecisionsPanel.tsx';
import { FirstChat } from './components/FirstChat.tsx';
import { HandoffOverlay, openHandoff, useThreadHandoffData } from './components/HandoffOverlay.tsx';
import { InboxFilter, InboxItemScreen, InboxPanel } from './components/InboxPanel.tsx';
import { MemoryPanel } from './components/MemoryPanel.tsx';
import {
  PalContextBanner, PalContextCardRow, PalRowMetadata, PalThreadInfoRow, PalsHomepageSection, PalsSettingsSection,
  usePalContextVisible, usePalRowMetadataData,
} from './components/NativeSlots.tsx';
import { PanelIcon, PanelTip, StatusGlyph, TooltipProvider } from './components/PanelUi.tsx';
import { ProfileEditor } from './components/ProfileEditor.tsx';
import { RoutinesPanel } from './components/RoutinesPanel.tsx';
import { TemplateScreen, TemplatesGallery } from './components/TemplatesGallery.tsx';
import { TodayPanel } from './components/TodayPanel.tsx';
import { prepareTemplateInterview } from './panel-session.ts';
import { WorkLaunchPanel } from './components/WorkLaunchPanel.tsx';
import { assistantsThreadTabRef } from './handoff-target.ts';
import { approvalRendererId, assistantsRpc, type AssistantProfile, type InboxItem } from './rpc.ts';
import { aggregateRoutineBadges, assistantRoute, attentionBadge, automaticRailScope, groupProfiles, handoffMenuPanel, handoffMessageSource, inboxPath, profileStatus, resolveProfile, sessionApplyInput,
  sidebarViewport, templatePath, type TemplateAdaptationInput, type WatchBadge } from './ui-logic.ts';
import { useAttentionSummary, useInboxCounts } from './use-assistant-attention.ts';
import { useVisiblePolling } from './use-visible-polling.ts';
import { ru, t, type MessageKey } from './i18n.ts';
import './panel.css';

const profileSections = ['chat', 'routines', 'memory'] as const;
type ProfileSection = (typeof profileSections)[number];

function PanelHeader({ title, profile, status, onBack, alwaysBack, onEdit, section, onSection, onWork, children }: {
  title: string;
  profile?: AssistantProfile;
  status?: ReturnType<typeof profileStatus>;
  onBack?: () => void;
  alwaysBack?: boolean;
  onEdit?: () => void;
  section?: ProfileSection;
  onSection?: (section: ProfileSection) => void;
  onWork?: () => void;
  children?: ReactNode;
}) {
  const { t } = useLocale();
  const actions = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const currentSection = section && t(section);
  function closeActions() {
    if (actions.current) actions.current.open = false;
    trigger.current?.focus();
  }
  return (
    <header className="assistants-main-head">
      {onBack && (
        <button type="button" className="assistants-button assistants-quiet assistants-back" data-always={alwaysBack} onClick={onBack}>
          <PanelIcon name="back" />{t('back')}
        </button>
      )}
      {profile && <AssistantAvatar profileId={profile.id} avatar={profile.avatar} />}
      <h2 className="truncate" tabIndex={-1} data-assistants-focus="heading">{title}</h2>
      {onSection && <nav className="assistants-section-tabs assistants-profile-tabs" aria-label={t('profileSections')}>
        {profileSections.map(key => (
          <button type="button" key={key} className="assistants-button assistants-quiet"
            aria-current={key === section ? 'page' : undefined} data-assistants-focus={'section:' + key}
            onClick={() => onSection(key)}>{t(key)}</button>
        ))}
      </nav>}
      {status && (
        <span className="assistants-head-status">
          <StatusGlyph status={status} />
          <span className="assistants-head-label truncate" aria-hidden="true">{status.label}</span>
          <span className="sr-only">{status.accessible}</span>
        </span>
      )}
      {children}
      {onEdit && <div className="assistants-head-actions">
        <details className="assistants-head-menu" ref={actions} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key === 'Escape' && event.currentTarget.open) {
            event.preventDefault();
            event.stopPropagation();
            closeActions();
          }
        }}>
          <summary className="assistants-button assistants-quiet" ref={trigger}
            data-assistants-focus="header-actions" aria-label={t('profileActions') + (currentSection ? ' · ' + currentSection : '')}>
            <span className="assistants-current-section">{currentSection}</span><PanelIcon name="more" />
          </summary>
          <div className="assistants-head-menu-options">
            {onSection && <nav className="assistants-compact-sections" aria-label={t('profileSections')}>
              {profileSections.map(key => (
                <button type="button" key={key} className="assistants-button assistants-quiet"
                  aria-current={section === key ? 'page' : undefined}
                  onClick={() => { closeActions(); onSection(key); }}>{t(key)}</button>
              ))}
            </nav>}
            {onWork && <button type="button" className="assistants-button assistants-quiet"
              onClick={() => { closeActions(); onWork(); }}>{t('openWorkThread')}</button>}
          </div>
        </details>
        <PanelTip label={t('profileSettings')}><button type="button" className="assistants-icon" aria-label={t('profileSettings')}
          data-assistants-focus="header-edit" onClick={onEdit}><PanelIcon name="gear" /></button></PanelTip>
      </div>}
    </header>
  );
}

function useAssistantsBadge() {
  const { data, stale } = useAttentionSummary();
  return attentionBadge(data, stale, useCurrentLocale());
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

function Assistants({ subPath }: PluginNavPanelProps) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof assistantsRpc>();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const inboxCounts = useInboxCounts();
  const attention = useAttentionSummary();
  const live = experimental_useSidebarThreads();
  const [viewport, setViewport] = useState<'mobile' | 'narrow' | 'wide'>('wide');
  const mobile = viewport === 'mobile';
  const [now, setNow] = useState(Date.now);
  const [rootSelection, setRootSelection] = useState<string>();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState('');
  const [badges, setBadges] = useState<ReadonlyMap<string, WatchBadge>>(() => new Map());
  const [badgeRefresh, setBadgeRefresh] = useState(0);
  const [startedThreads, setStartedThreads] = useState<ReadonlyMap<string, string>>(() => new Map());
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const update = () => setViewport(sidebarViewport(element.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const mainHadFocus = useRef(false);
  const focusMainHeading = useCallback(() => {
    root.current?.querySelector<HTMLElement>('[data-assistants-focus="heading"]')?.focus({ preventScroll: true });
  }, []);
  const previous = useRef({ subPath, selectedId: undefined as string | undefined });
  const nextFocus = useRef<string[] | undefined>(undefined);
  const focusFrame = useRef<number | undefined>(undefined);
  const directoryOpener = useRef<{ id: string; focus: string } | undefined>(undefined);
  const editorOpener = useRef<{ path: string; focus: string } | undefined>(undefined);
  const itemOpener = useRef<{ itemId: string; path: string } | undefined>(undefined);
  const workOpener = useRef<{ id: string; path: string; focus: string } | undefined>(undefined);
  const inboxCursors = useRef(new Map<string, readonly (string | undefined)[]>());
  const newReturn = useRef<string | undefined>(undefined);
  const retrying = useRef(false);
  const [editorCancelSignal, setEditorCancelSignal] = useState(0);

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
  const selected = route.kind === 'root'
    ? profiles.find(profile => profile.id === rootSelection) ?? ordered[0]
    : explicit;
  const selectedId = selected?.id;
  const editing = route.kind === 'new-builder' || (route.kind === 'profile' && route.view === 'edit' && !!selected);
  const view = route.kind === 'profile' ? route.view : 'chat';
  const loading = !list.data && !list.error;
  // BB opens the panel root from the rail and More. Back still reaches the directory.
  const enteringPanel = useRef(!subPath);
  useEffect(() => {
    if (!enteringPanel.current) return;
    enteringPanel.current = false;
    if (!subPath) navigate.toPluginPanel('pals', { subPath: 'today', replace: true });
  }, [subPath, navigate]);
  const rootRoute = route.kind === 'root';
  const showMain = !mobile || !rootRoute;
  useLayoutEffect(() => {
    if (showMain || !mainHadFocus.current) return;
    mainHadFocus.current = false;
    if (document.activeElement === document.body) {
      root.current?.querySelector<HTMLElement>('[data-assistants-focus="sidebar-heading"]')?.focus({ preventScroll: true });
    }
  }, [showMain]);
  const watchBadgeIds = route.kind === 'today' || (mobile && !rootRoute) ? [] :
    [...groups.active, ...groups.draft, ...(archiveOpen ? groups.archive : [])].map(profile => profile.id).sort();
  const refreshBadges = useCallback(() => setBadgeRefresh(key => key + 1), []);

  useVisiblePolling({
    enabled: watchBadgeIds.length > 0,
    interval: 30_000,
    refreshKey: badgeRefresh + ':' + watchBadgeIds.join(','),
    read: async signal => {
      const batches = [];
      for (let index = 0; index < watchBadgeIds.length; index += 100) batches.push(watchBadgeIds.slice(index, index + 100));
      const results = await Promise.allSettled(batches.map(ids => rpc.call('routineBadges', { ids })));
      if (signal.aborted) return;
      const items = results.flatMap(result =>
        result.status === 'fulfilled' && result.value.ok ? result.value.data.items : []);
      setBadges(aggregateRoutineBadges(items));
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

  function statusOf(profile: AssistantProfile) {
    return profileStatus(profile, profile.threadId ? byThread.get(profile.threadId) : undefined, locale);
  }

  function open(path = '', ...focus: string[]) {
    if (path.split('/').map(encodeURIComponent).join('/') === subPath) return;
    setArchiveNotice('');
    nextFocus.current = focus;
    navigate.toPluginPanel('pals', path ? { subPath: path } : undefined);
  }

  function openProfile(id: string) {
    directoryOpener.current = { id, focus: 'row:' + id };
    open(id, 'heading');
  }

  function editProfile(id: string, opener: string) {
    editorOpener.current = { path: opener === 'header-edit' && view !== 'chat' ? id + '/' + view :
      opener === 'header-edit' ? id : '', focus: opener };
    if (opener !== 'header-edit') directoryOpener.current = { id, focus: opener };
    open(id + '/edit', 'editor-name');
  }

  function openNew() {
    newReturn.current = route.kind === 'today' ? 'today' : mobile && rootRoute ? undefined : selectedId;
    open('new', 'heading');
  }

  function backToList(id = selectedId) {
    if (id) setRootSelection(id);
    const opener = directoryOpener.current;
    open('', ...(id ? [opener?.id === id ? opener.focus : 'row:' + id, 'row:' + id] : ['new']));
  }

  function openInbox(id?: string) {
    if (id) directoryOpener.current = { id, focus: 'inbox:' + id };
    const path = inboxPath('open', id);
    inboxCursors.current.delete(path);
    open(path, 'heading');
  }

  function openItem(itemId: string) {
    if (route.kind === 'inbox') itemOpener.current = { itemId, path: inboxPath(route.status, selectedId) };
    else if (route.kind === 'today' || route.kind === 'decisions') itemOpener.current = { itemId, path: subPath };
    open('inbox/item/' + itemId, 'heading');
  }

  function openItemWork(itemId: string) {
    const itemPath = 'inbox/item/' + itemId;
    const path = route.kind === 'inbox' ? inboxPath(route.status, selectedId) : itemPath;
    workOpener.current = { id: itemId, path, focus: 'work:' + itemId };
    open(itemPath + '/work', 'heading');
  }

  function backFromWork(id: string, path: string, focus: string) {
    const opener = workOpener.current;
    if (opener?.id === id) open(opener.path, opener.focus, 'item:' + id);
    else open(path, focus);
  }

  function cancelEdit() {
    if (!selectedId) { open(newReturn.current, 'new'); return; }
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
        cancelSignal={editorCancelSignal}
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
          refreshBadges();
          if (previous.current.subPath !== subPath) return;
          setRootSelection(id);
          open('', 'row:' + id);
          setArchiveNotice(notice ?? '');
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
          setRootSelection(next?.id);
          open('', next ? 'row:' + next.id : 'new');
        }} />;
    body = <>
      <PanelHeader title={route.kind === 'new-builder' ? t('newPal') : t('profileSettings')}
        onBack={route.kind === 'new-builder' ? () => open('new', 'heading') : () => setEditorCancelSignal(signal => signal + 1)}>
        <LocaleSwitcher />
      </PanelHeader>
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
    body = <>
      <PanelHeader title={t('newPal')} onBack={cancelEdit} />
      <TemplatesGallery onOpen={path => open(path, 'heading')} />
    </>;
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
  } else if (route.kind === 'today') {
    body = <>
      <TodayPanel profiles={ordered} statusOf={statusOf} inboxCount={inboxCounts.data?.open}
        attention={attention.data} onAssistantInbox={id => openInbox(id)}
        inboxStale={inboxCounts.error} retryInbox={inboxCounts.refetch}
        listLoading={loading} listError={!!list.error} retryList={retry} onNew={openNew} onInbox={() => openInbox()} onOpen={path => {
        if (path.endsWith('/edit')) editorOpener.current = { path: 'today', focus: 'heading' };
        open(path, path.endsWith('/edit') ? 'editor-name' : 'heading');
      }} onItem={openItem} />
    </>;
  } else if (route.kind === 'decisions') {
    body = <>
      <PanelHeader title={t('decisionJournal')} alwaysBack onBack={() => open('today', 'heading')}><LocaleSwitcher /></PanelHeader>
      <DecisionsPanel key={subPath} profiles={ordered} assistantId={'assistantId' in route ? route.assistantId : undefined} onItem={openItem} />
    </>;
  } else if (route.kind === 'inbox' && (!route.id || selected)) {
    const path = inboxPath(route.status, selectedId);
    body = <>
      <PanelHeader title={t('inbox')} onBack={() => selected ? backToList() : open('', 'inbox')}>
        <InboxFilter profiles={ordered} assistantId={selectedId}
          onFilter={id => open(inboxPath(route.status, id), 'inbox-filter')} />
      </PanelHeader>
      <InboxPanel key={path} status={route.status} assistantId={selectedId}
        initialCursors={inboxCursors.current.get(path)} onPage={cursors => inboxCursors.current.set(path, cursors)}
        profiles={profiles} threads={byThread} now={now} onItem={openItem} onWork={openItemWork}
        countsError={inboxCounts.error} counts={inboxCounts.data} retryCounts={inboxCounts.refetch}
        onStatus={status => open(inboxPath(status, selectedId), 'inbox-tab:' + status)} />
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
    const section = view === 'routines' || view === 'memory' ? view : 'chat';
    body = view === 'adapt' ? <>
      <PanelHeader title={t('adaptPal')} profile={profile} alwaysBack onBack={() => openProfile(profile.id)} />
      <AssistantBuilder key={subPath} mobile={mobile} profiles={profiles} target={profile}
        onOpen={path => void list.refetch().then(() => { if (previous.current.subPath === subPath) open(path, 'heading'); })} />
    </> : view === 'work' ? <>
      <PanelHeader title={t('workThread')} profile={selected} alwaysBack
        onBack={() => backFromWork(profile.id, profile.id, 'header-actions')} />
      <WorkLaunchPanel key={profile.id} assistantId={profile.id} />
    </> : <>
      <PanelHeader title={selected.name} profile={selected} status={section === 'chat' ? statusOf(selected) : undefined}
        onBack={() => backToList()} onEdit={() => editProfile(profile.id, 'header-edit')} section={section}
        onSection={next => open(next === 'chat' ? profile.id : profile.id + '/' + next, 'section:' + next, 'header-actions')}
        onWork={() => {
          workOpener.current = { id: profile.id, path: section === 'chat' ? profile.id : profile.id + '/' + section, focus: 'header-actions' };
          open(profile.id + '/work', 'heading');
        }} />
      {view === 'routines' ? <RoutinesPanel key={profile.id} profile={profile} onBadgeChange={refreshBadges}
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
    <TooltipProvider delayDuration={300}>
    <div ref={root} lang={locale} className="assistants-panel bg-background text-foreground" data-root-route={rootRoute} data-container-width={viewport}>
      <main className="assistants-main" aria-label={t('workspace')} onFocusCapture={() => { mainHadFocus.current = true; }}
        onBlurCapture={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) mainHadFocus.current = false;
        }}>{showMain ? body : null}</main>
      {route.kind !== 'today' && <AssistantSidebar groups={groups} mobile={mobile} autoScope={automaticRailScope(viewport, route, subPath)}
        onFocusMainHeading={focusMainHeading} selected={mobile && rootRoute && rootSelection !== selectedId ? undefined : selected}
        archiveOpen={archiveOpen} onArchiveToggle={() => setArchiveOpen(open => !open)} notice={archiveNotice}
        badges={badges} statusOf={statusOf} now={now} onOpen={openProfile}
        onEdit={id => editProfile(id, 'edit:' + id)} onNew={openNew} onRetry={retry}
        loading={loading} fetching={list.isFetching}
        empty={!!list.data && profiles.length === 0} error={!!list.error}
        inbox={inboxCounts.data} attention={attention.data} attentionStale={attention.stale}
        onToday={() => open('today', 'heading')}
        inboxSelected={route.kind === 'inbox' && !route.id}
        assistantInboxId={route.kind === 'inbox' ? selectedId : undefined} onInbox={openInbox}
        onOpenPath={(id, section) => open(id + '/' + section, 'section:' + section)} />}
    </div>
    </TooltipProvider>
  );
}

export default definePluginApp(app => {
  app.slots.homepageSection({ id: 'pals-home', title: 'Pals',
    component: props => <LocaleProvider><PalsHomepageSection {...props} /></LocaleProvider> });
  app.slots.settingsSection({ id: 'pals-settings', title: 'Pals', description: 'Shared autonomy limits and quick access to the Pals operations view.',
    component: props => <LocaleProvider><PalsSettingsSection {...props} /></LocaleProvider> });
  app.slots.experimental_threadContextItem({
    id: 'pal-context', title: 'Pal', group: experimental_THREAD_INFO_ROW_GROUPS.thread, order: 20,
    banner: {
      useVisible: usePalContextVisible,
      summary: props => <LocaleProvider><PalContextBanner {...props} /></LocaleProvider>,
    },
    card: { row: props => <LocaleProvider><PalContextCardRow {...props} /></LocaleProvider> },
  });
  app.slots.experimental_threadInfoRow({
    id: 'pal-owner', group: experimental_THREAD_INFO_ROW_GROUPS.thread, order: 20,
    component: props => <LocaleProvider><PalThreadInfoRow {...props} /></LocaleProvider>,
  });
  app.slots.experimental_threadRowMetadata({
    id: 'pal-badge', order: 20, useData: usePalRowMetadataData,
    component: PalRowMetadata,
  });
  app.slots.pendingInteraction({ id: approvalRendererId, component: props => <LocaleProvider><ActionApprovalRenderer {...props} /></LocaleProvider> });
  app.slots.navPanel({ id: 'pals', path: 'pals', title: 'Pals', icon: 'Bot', component: props => <LocaleProvider><Assistants {...props} /></LocaleProvider>,
    experimental_useBadge: useAssistantsBadge });
  app.slots.experimental_tab({ ...assistantsThreadTabRef, title: 'Pals', icon: 'Bot', layout: 'flush',
    component: props => <LocaleProvider><AssistantsThreadTab {...props} /></LocaleProvider>, useVisible: useAssistantsTabVisible });
  app.slots.experimental_appOverlay({ id: 'handoff', component: HandoffOverlay });
  app.slots.messageAction({
    id: 'handoff-message', title: t('en', 'handoffToPal'), icon: 'Bot',
    run(ctx) {
      const draft = handoffMessageSource(ctx);
      if (draft) openHandoff(draft.source, ctx.panel, draft.selectionTooLong);
    },
  });
  app.slots.experimental_threadAction({
    id: 'handoff-thread', title: t('en', 'handoffToPal'), icon: 'Bot',
    group: experimental_THREAD_ACTION_GROUPS.open, placement: 'menu', useData: useThreadHandoffData,
    item(ctx) {
      const { thread, data } = ctx;
      if (!data?.allowed(thread.id)) return null;
      const capturedFocus = data.focusThreadId;
      return { label: data.label, icon: 'Bot', run() {
        openHandoff({ kind: 'thread', threadId: thread.id },
          handoffMenuPanel(ctx.panel, thread.id, capturedFocus, data.focused.current));
      } };
    },
  });
});
