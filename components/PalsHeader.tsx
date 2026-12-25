import { useRef, useState } from 'react';
import { experimental_useCommandShortcut, experimental_useRpcQuery, experimental_useSidebarThreads, useBbNavigate, type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile } from '../rpc.ts';
import { assistantRoute, compactPanel, inboxFilterOf, inboxPath, profileBodyNav, profileStatus, todayInputs } from '../ui-logic.ts';
import { useAttentionSummary } from '../use-assistant-attention.ts';
import { setTodayView, usePanelWidth, useTodayView } from '../today-view-store.ts';
import { useLocale } from './LocaleContext.tsx';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { EmergencyPausePill } from './EmergencyPausePill.tsx';
import { InboxFilter } from './InboxFilter.tsx';
import { PanelIcon, PanelLink, StatusGlyph } from './PanelUi.tsx';
import { GlobalSettings } from './GlobalSettingsPopover.tsx';
import { ImportTemplateDialog } from './ImportTemplateDialog.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

function routeProfile(route: ReturnType<typeof assistantRoute>) {
  return route.kind === 'profile' ? route.id : route.kind === 'inbox' ? route.id : undefined;
}

function simpleTitle(route: ReturnType<typeof assistantRoute>, t: ReturnType<typeof useLocale>['t']) {
  if (route.kind === 'today' || route.kind === 'root') return t('today');
  if (route.kind === 'decisions') return t('decisionJournal');
  if (route.kind === 'new' || route.kind === 'template') return t('templates');
  if (route.kind === 'new-builder') return t('newPal');
  if (route.kind === 'inbox' && !route.id) return t('inbox');
  if (route.kind === 'item' || route.kind === 'item-work') return route.kind === 'item' ? t('inboxItem') : t('workThread');
  return '';
}

export function PalsHeaderTitle({ subPath }: PluginNavPanelProps) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const anchor = useRef<HTMLDivElement>(null);
  const width = usePanelWidth(anchor);
  const compact = profileBodyNav(width);
  const route = assistantRoute(subPath);
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const attention = useAttentionSummary();
  const profileId = routeProfile(route);
  const profile = profileId ? list.data?.find(row => row.id === profileId) : undefined;
  if (!profile) {
    const title = simpleTitle(route, t);
    const current = title || t('today');
    return <nav ref={anchor} className="pals-header-crumbs" aria-label="Pals">
      {width < 340 ? <>
        {route.kind !== 'today' && route.kind !== 'root' &&
          <PanelLink subPath="today" className="pals-header-back" aria-label={t('backToToday')} title={t('today')}>
            <PanelIcon name="back" size={14} />
          </PanelLink>}
        <strong className="pals-header-current" aria-current="page">{current}</strong>
      </> : <>
        <PanelLink subPath="today" className="pals-header-crumb">Pals</PanelLink>
        <span aria-hidden="true">›</span><strong>{current}</strong>
      </>}
    </nav>;
  }

  const view = route.kind === 'profile' ? route.view : route.kind === 'inbox' ? 'inbox' : 'chat';
  const counts = attention.data?.byAssistant[profile.id];
  const sections = [
    { key: 'chat', label: t('chat'), path: profile.id, current: view === 'chat' || view === 'work' || view === 'adapt' },
    { key: 'inbox', label: t('inbox') + (counts?.open ? ` (${counts.open})` : ''), path: inboxPath('open', profile.id), current: view === 'inbox' },
    { key: 'routines', label: t('routines'), path: profile.id + '/routines', current: view === 'routines' },
    { key: 'memory', label: t('memory'), path: profile.id + '/memory', current: view === 'memory' },
    { key: 'settings', label: t('settings'), path: profile.id + '/edit', current: view === 'edit' },
  ];
  return <div ref={anchor} className="pals-header-profile" data-compact={compactPanel(width)} lang={locale}>
    <button type="button" className="pals-header-identity" onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id })}>
      {width >= 340 && <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={20} />}
      <strong className="truncate">{profile.name}</strong>
    </button>
    {!compact && <nav className="pals-header-sections" aria-label={t('profileSections')}>
      {sections.map(section => <button type="button" key={section.key} aria-current={section.current ? 'page' : undefined}
        onClick={() => navigate.toPluginPanel('pals', { subPath: section.path })}>{section.label}</button>)}
    </nav>}
  </div>;
}

function TodayActions() {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const [view] = useTodayView();
  const viewShortcut = experimental_useCommandShortcut('toggle-view');
  const newShortcut = experimental_useCommandShortcut('new-pal');
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'todayGet', input: todayInputs.snapshot() });
  const settings = query.data?.ok ? query.data.data.budgetAndQuotas : undefined;
  return <>
    <div className="pals-header-view-switch" role="group" aria-label={t('todayView')}
      title={viewShortcut ? t('todayView') + ' · ' + viewShortcut.label : t('todayView')}>
      {(['studio', 'pulse'] as const).map(mode => <button type="button" key={mode} aria-pressed={view === mode}
        onClick={() => setTodayView(mode)}>{mode === 'studio' ? t('studio') : t('pulse')}</button>)}
    </div>
    {settings && <GlobalSettings settings={settings} refetch={query.refetch} />}
    <button type="button" className="assistants-button pals-header-new" onClick={() => navigate.toPluginPanel('pals', { subPath: 'new' })}
      aria-label={t('newPal')} aria-keyshortcuts={newShortcut?.ariaKeyshortcuts} title={newShortcut ? t('newPal') + ' · ' + newShortcut.label : t('newPal')}>
      <PanelIcon name="plus" size={14} /><span>{t('newPal')}</span>{newShortcut && <kbd>{newShortcut.label}</kbd>}
    </button>
  </>;
}

function PalActions({ profile, hideWork }: { profile: AssistantProfile; hideWork?: boolean }) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const { threads } = experimental_useSidebarThreads();
  const thread = profile.threadId ? threads.find(row => row.id === profile.threadId) : undefined;
  const status = profileStatus(profile, thread, locale);
  return <>
    <span className="pals-header-status" title={status.accessible}><StatusGlyph status={status} /><span>{status.label}</span></span>
    {!hideWork && <button type="button" className="assistants-button" onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id + '/work' })}>
      <PanelIcon name="external" size={14} />{t('openWorkThread')}
    </button>}
  </>;
}

function CompactMore({ subPath }: { subPath: string }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const route = assistantRoute(subPath);
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'todayGet', input: todayInputs.snapshot() });
  const settings = query.data?.ok ? query.data.data.budgetAndQuotas : undefined;
  const profileId = routeProfile(route);
  const profile = profileId ? list.data?.find(row => row.id === profileId) : undefined;
  const [open, setOpen] = useState(false);
  function go(path: string) {
    setOpen(false);
    navigate.toPluginPanel('pals', { subPath: path });
  }
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="assistants-button pals-header-more" aria-label={t('more')}>{t('more')}</button>
    </PopoverTrigger>
    <PopoverContent className="pals-header-more-menu assistants-overlay-tokens" align="end" aria-label={t('more')} mobileTitle={t('more')}>
      {settings && <GlobalSettings settings={settings} refetch={query.refetch} />}
      <button type="button" className="assistants-button" onClick={() => go('new')}>{t('newPal')}</button>
      {route.kind === 'new' && <ImportTemplateDialog />}
      {profile && <button type="button" className="assistants-button" onClick={() => go(profile.id + '/work')}>
        {t('openWorkThread')}</button>}
      {route.kind === 'inbox' && <InboxFilter profiles={list.data ?? []} assistantId={profile?.id}
        onFilter={id => go(inboxPath(route.status, id, inboxFilterOf(route)))} />}
    </PopoverContent>
  </Popover>;
}

export function PalsHeaderContent({ subPath }: PluginNavPanelProps) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const anchor = useRef<HTMLDivElement>(null);
  const width = usePanelWidth(anchor);
  const compact = compactPanel(width);
  const route = assistantRoute(subPath);
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const profileId = routeProfile(route);
  const profile = profileId ? list.data?.find(row => row.id === profileId) : undefined;
  const inbox = route.kind === 'inbox';
  const moveFilter = inbox && width < (profileId ? 960 : 840);
  const moveWork = !!profile && !inbox && width < 840;
  const more = compact || moveFilter || moveWork;
  return <div ref={anchor} className="pals-header-content" data-compact={compact}
    data-medium={width <= 1080} data-narrow={width < 340}>
    {!compact && (route.kind === 'today' || route.kind === 'root') && <TodayActions />}
    {!compact && profile && <PalActions profile={profile} hideWork={inbox || moveWork} />}
    {inbox && !moveFilter && <InboxFilter profiles={list.data ?? []} assistantId={profileId}
      onFilter={id => navigate.toPluginPanel('pals', { subPath: inboxPath(route.status, id, inboxFilterOf(route)) })} />}
    {!compact && route.kind === 'new' && <div className="pals-header-import" aria-label={t('importTemplate')}><ImportTemplateDialog /></div>}
    <EmergencyPausePill width={width} />
    {more && <CompactMore subPath={subPath} />}
  </div>;
}
