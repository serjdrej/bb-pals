import { useLocale } from './LocaleContext.tsx';
import { pluralKey } from '../i18n.ts';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { AssistantProfile, AttentionSummary } from '../rpc.ts';
import { clampSidebarWidth, finishSidebarDrag, fullTime, groupProfiles, profileGroupLabels, profileStatus, relativeTime, rootAttention,
  sidebarDragWidth, sidebarKeyWidth, sidebarWidths, syncSidebarRail, toggleSidebarRail, watchBadge,
  type SidebarRail, type WatchBadge } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';

const widthKey = 'bb-pals.v04.width';
const collapsedKey = 'bb-pals.v04.collapsed';

function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function persist(key: string, value: number | boolean) {
  try { localStorage.setItem(key, String(value)); } catch { /* keep the current panel state */ }
}

function initialWidth() {
  const value = stored(widthKey);
  const number = Number(value);
  return value && /^-?\d+$/.test(value) && Number.isFinite(number) ? clampSidebarWidth(number) : sidebarWidths.initial;
}

function ResizeHandle({ asideId, disabled, width, setWidth }: {
  asideId: string;
  disabled: boolean;
  width: number;
  setWidth(width: number): void;
}) {
  const { t } = useLocale();
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; startX: number; startWidth: number; latestWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const gesture = drag.current;
    if (!disabled || !gesture) return;
    drag.current = null;
    setDragging(false);
    setWidth(gesture.startWidth);
    if (handle.current?.hasPointerCapture(gesture.pointer)) handle.current.releasePointerCapture(gesture.pointer);
  }, [disabled, setWidth]);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, startX: event.clientX, startWidth: width, latestWidth: width };
    setDragging(true);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    gesture.latestWidth = sidebarDragWidth(gesture.startWidth, gesture.startX, event.clientX);
    setWidth(gesture.latestWidth);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    const result = finishSidebarDrag(gesture, event.type, event.clientX);
    setWidth(result.width);
    if (result.save) persist(widthKey, result.width);
  }

  function resizeByKey(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || drag.current) return;
    const next = sidebarKeyWidth(width, event.key, event.shiftKey);
    if (next === undefined) return;
    event.preventDefault();
    setWidth(next);
    persist(widthKey, next);
  }

  return (
    <div ref={handle} className="assistants-splitter" role="separator" tabIndex={disabled ? -1 : 0} data-dragging={dragging}
      data-assistants-focus="sidebar-resize"
      aria-label={t('palListWidth')} aria-controls={asideId} aria-orientation="vertical"
      aria-valuemin={sidebarWidths.min} aria-valuemax={sidebarWidths.max} aria-valuenow={width}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={resizeByKey} />
  );
}

function ProfileRow({ profile, selected, status, badge, attention, inboxSelected, now, size, onOpen, onOpenPath, onEdit, onInbox }: {
  profile: AssistantProfile;
  selected: boolean;
  status: ReturnType<typeof profileStatus>;
  badge?: WatchBadge;
  attention?: AttentionSummary['byAssistant'][string];
  inboxSelected: boolean;
  now: number;
  size: number;
  onOpen(): void;
  onOpenPath(path: string): void;
  onEdit(): void;
  onInbox(): void;
}) {
  const { locale, t } = useLocale();
  const relative = relativeTime(profile.updatedAt, now, locale);
  const full = fullTime(profile.updatedAt, locale);
  const editLabel = t('palSettingsFor', { name: profile.name });
  const watch = watchBadge(badge, locale);
  const watchText = watch ? ' · ' + watch.label : '';
  const chat = rootAttention(attention, locale);
  const chatText = chat ? ' · ' + chat.label : '';
  const inboxLabel = t('palInbox', { name: profile.name }) + (attention ? t('openCountSuffix', { count: attention.open }) : '');

  return (
    <div className="assistants-row" data-selected={selected}>
      <button type="button" className="assistants-row-button" aria-current={selected && !inboxSelected ? 'page' : undefined}
        aria-label={`${profile.name} · ${status.accessible}${chatText}${watchText} · ${relative}`} aria-description={full}
        data-assistants-tip={`${profile.name} · ${status.label}${chatText}${watchText} · ${relative} (${full})`}
        data-assistants-focus={'row:' + profile.id} onClick={onOpen}>
        <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={size} />
        {watch && <span className="assistants-watch-badge" data-tone={watch.tone} aria-hidden="true">{watch.glyph}</span>}
        {chat && <span className="assistants-chat-attention" data-tone={chat.tone} aria-hidden="true" />}
        <span className="assistants-row-copy">
          <span className="assistants-row-name">{profile.name}</span>
          <span className="assistants-row-status">
            <span className="assistants-row-glyph"><StatusGlyph status={status} /></span>
            <span className="assistants-row-label truncate">{status.label}</span>
            <time className="assistants-row-time" aria-hidden="true" dateTime={new Date(profile.updatedAt).toISOString()}>{relative}</time>
          </span>
        </span>
      </button>
      {attention && (attention.suggestedMemory > 0 || attention.routineSeeds > 0) && <span className="assistants-row-indicators">
        {attention.suggestedMemory > 0 && <button type="button" className="assistants-neutral-chip"
          aria-label={t('memorySuggestionsCount', { count: attention.suggestedMemory })}
          data-assistants-tip={t('memorySuggestionsCount', { count: attention.suggestedMemory })}
          onClick={() => onOpenPath(profile.id + '/memory')}><PanelIcon name="draft" size={11} />{attention.suggestedMemory}</button>}
        {attention.routineSeeds > 0 && <button type="button" className="assistants-neutral-chip"
          aria-label={t(pluralKey(locale, attention.routineSeeds, { one: 'routineSeedsCountOne', few: 'routineSeedsCountFew', many: 'routineSeedsCountMany' }), { count: attention.routineSeeds })}
          data-assistants-tip={t(pluralKey(locale, attention.routineSeeds, { one: 'routineSeedsCountOne', few: 'routineSeedsCountFew', many: 'routineSeedsCountMany' }), { count: attention.routineSeeds })}
          onClick={() => onOpenPath(profile.id + '/routines')}><PanelIcon name="reset" size={11} />{attention.routineSeeds}</button>}
      </span>}
      {attention && (attention.open > 0 || attention.urgent > 0) && <button type="button" className="assistants-row-count"
        aria-label={inboxLabel} aria-current={inboxSelected ? 'page' : undefined} data-assistants-tip={inboxLabel}
        data-assistants-focus={'inbox:' + profile.id} data-urgent={!!attention?.urgent} onClick={onInbox}>
        {attention.open > 99 ? '99+' : attention.open || '!'}
      </button>}
      <button type="button" className="assistants-icon assistants-row-edit" aria-label={editLabel}
        data-assistants-tip={editLabel} data-assistants-focus={'edit:' + profile.id} onClick={onEdit}>
        <PanelIcon name="settings" />
      </button>
    </div>
  );
}

export function AssistantSidebar({ groups, mobile, autoScope, onFocusMainHeading, selected, archiveOpen, onArchiveToggle, notice, badges, statusOf, now, onOpen, onEdit, onNew, onRetry,
  loading, empty, error, fetching, inbox, attention, attentionStale, onToday, inboxSelected, assistantInboxId, onInbox, onOpenPath }: {
  groups: ReturnType<typeof groupProfiles>;
  mobile: boolean;
  autoScope?: string;
  onFocusMainHeading(): void;
  selected?: AssistantProfile;
  archiveOpen: boolean;
  onArchiveToggle(): void;
  notice: string;
  badges: ReadonlyMap<string, WatchBadge>;
  statusOf(profile: AssistantProfile): ReturnType<typeof profileStatus>;
  now: number;
  onOpen(id: string): void;
  onEdit(id: string): void;
  onNew(): void;
  onRetry(): void;
  loading: boolean;
  empty: boolean;
  error: boolean;
  fetching: boolean;
  inbox?: { open: number; urgent: number };
  attention?: AttentionSummary;
  attentionStale: boolean;
  onToday(): void;
  inboxSelected: boolean;
  assistantInboxId?: string;
  onInbox(id?: string): void;
  onOpenPath(id: string, section: 'memory' | 'routines'): void;
}) {
  const { locale, t } = useLocale();
  const id = useId();
  const [width, setWidth] = useState(initialWidth);
  const [rail, setRail] = useState<SidebarRail>(() => ({ autoScope, expanded: false, preferredCollapsed: stored(collapsedKey) === 'true' }));
  const currentRail = syncSidebarRail(rail, autoScope);
  if (currentRail !== rail) setRail(currentRail);
  const collapsed = !mobile && (autoScope === undefined ? currentRail.preferredCollapsed : !currentRail.expanded);
  const sidebar = useRef<HTMLElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const selectedId = selected?.id;
  useLayoutEffect(() => {
    const previous = focused.current;
    const active = document.activeElement;
    if (!previous || (active !== previous && active !== document.body) ||
      (previous.isConnected && previous.getClientRects().length > 0)) return;
    const visible = Array.from(sidebar.current?.querySelectorAll<HTMLElement>('[data-assistants-focus]') ?? [])
      .filter(node => node.getClientRects().length > 0);
    const same = visible.find(node => node.dataset.assistantsFocus === previous.dataset.assistantsFocus);
    const fallback = visible.find(node => node.dataset.assistantsFocus === (mobile ? 'sidebar-heading' : 'sidebar-toggle'));
    if (same) same.focus();
    else if (fallback) fallback.focus({ preventScroll: true });
    else onFocusMainHeading();
  }, [groups, inbox, archiveOpen, collapsed, mobile, onFocusMainHeading]);
  const toggleLabel = collapsed ? t('expandPalList') : t('collapsePalList');
  const inboxLabel = inbox ? t('inboxOpenCount', { count: inbox.open }) : t('inbox');
  const urgent = attention?.urgent ?? inbox?.urgent ?? 0;
  const approvals = attention?.pendingApprovals ?? 0, tripped = attention?.tripped ?? 0;
  const todayCount = urgent + approvals + tripped;
  const todayLabel = [t('today'), attention?.paused && t('emergencyPauseOn'), approvals > 0 && t('l3ApprovalCount', { count: approvals }),
    urgent > 0 && t('urgentCount', { count: urgent }), tripped > 0 && t('tripwireCount', { count: tripped })].filter(Boolean).join(' · ');

  return (
    <aside ref={sidebar} id={id} className="assistants-sidebar bg-card border-border" aria-label={t('palList')}
      data-collapsed={collapsed} style={{ width }} onFocusCapture={event => {
        focused.current = event.target instanceof HTMLElement ? event.target : null;
      }} onBlurCapture={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
      }}>
      <ResizeHandle asideId={id} disabled={collapsed || mobile} width={width} setWidth={setWidth} />
      <header className="assistants-side-head">
        <span className="assistants-side-mark text-muted-foreground"><PanelIcon name="aperture" size={20} /></span>
        <h1 className="assistants-side-title" tabIndex={-1} data-assistants-focus="sidebar-heading">Pals</h1>
        <button type="button" className="assistants-icon assistants-collapse" aria-label={toggleLabel} aria-expanded={!collapsed}
          data-assistants-focus="sidebar-toggle"
          data-assistants-tip={toggleLabel} onClick={event => {
            if (mobile) return;
            const next = toggleSidebarRail(currentRail);
            setRail(next);
            if (next.preferredCollapsed !== currentRail.preferredCollapsed) persist(collapsedKey, next.preferredCollapsed);
            event.currentTarget.focus({ preventScroll: true });
          }}>⇄</button>
      </header>
      <nav className="assistants-side-body" aria-label={t('palProfiles')} aria-busy={loading || undefined}>
        <button type="button" className="assistants-button assistants-side-inbox"
          aria-label={todayLabel} data-assistants-tip={todayLabel} data-assistants-focus="today" onClick={onToday}>
          <PanelIcon name="aperture" size={18} /><span className="assistants-inbox-label">{t('today')}</span>
          {attention?.paused ? <span className="assistants-inbox-count" data-urgent="true" aria-hidden="true">Ⅱ</span>
            : todayCount > 0 && <span className="assistants-inbox-count" data-urgent={urgent + approvals > 0}
              aria-hidden="true">{todayCount > 99 ? '99+' : todayCount}</span>}
        </button>
        <button type="button" className="assistants-button assistants-side-inbox" aria-current={inboxSelected ? 'page' : undefined}
          aria-label={inboxLabel} data-assistants-tip={inboxLabel} data-assistants-focus="inbox" onClick={() => onInbox()}>
          <PanelIcon name="inbox" size={18} /><span className="assistants-inbox-label">{t('inbox')}</span>
          {inbox && (inbox.open > 0 || inbox.urgent > 0) && <span className="assistants-inbox-count" data-urgent={inbox.urgent > 0}
            aria-hidden="true">{inbox.open > 99 ? '99+' : inbox.open}</span>}
        </button>
        {profileGroupLabels(locale).map(([key, label]) => {
          const profiles = groups[key];
          if (profiles.length === 0) return null;
          const groupId = `${id}-${key}`;
          const count = <span className="assistants-group-count">{profiles.length}</span>;
          return (
            <section key={key} aria-label={label}>
              {key === 'archive' ? (
                <button type="button" className="assistants-group assistants-archive" aria-expanded={archiveOpen}
                  aria-controls={groupId} aria-label={t('archiveCount', { count: profiles.length })} data-assistants-tip={t('archive')}
                  data-assistants-focus="sidebar-archive"
                  onClick={onArchiveToggle}>
                  <span className="assistants-archive-arrow"><PanelIcon name="chevron" size={13} /></span>
                  <span className="assistants-archive-icon"><PanelIcon name="archive" /></span>
                  <span className="assistants-group-label">{label}</span>{count}
                </button>
              ) : (
                <h2 className="assistants-group"><span className="assistants-group-label">{label}</span>{count}</h2>
              )}
              <div id={groupId} hidden={key === 'archive' && !archiveOpen}>
                {profiles.map(profile => (
                  <ProfileRow key={profile.id} profile={profile} selected={profile.id === selectedId}
                    status={statusOf(profile)} badge={badges.get(profile.id)} now={now} size={collapsed ? 34 : 28}
                    attention={profile.archived ? undefined : attention?.byAssistant[profile.id]} inboxSelected={assistantInboxId === profile.id}
                    onInbox={() => onInbox(profile.id)} onOpenPath={path => onOpenPath(profile.id, path.endsWith('/memory') ? 'memory' : 'routines')}
                    onOpen={() => onOpen(profile.id)} onEdit={() => onEdit(profile.id)} />
                ))}
              </div>
            </section>
          );
        })}
        {loading && <p className="assistants-sidebar-message" role="status">{t('loadingPals')}</p>}
        {attentionStale && attention && <p className="assistants-sidebar-message" role="status">{t('staleAttention')}</p>}
        {empty && <p className="assistants-sidebar-message">{t('noProfiles')}</p>}
        {notice && <p className="assistants-sidebar-message" role="status">{notice}</p>}
        {error && (
          <div className="assistants-sidebar-error">
            <p role="alert">{t('listLoadFailed')}</p>
            <button type="button" className="assistants-button" disabled={fetching} onClick={onRetry}
              aria-label={t('retryList')} data-assistants-tip={t('retryList')}>
              <PanelIcon name="reset" /><span>{t('retry')}</span>
            </button>
          </div>
        )}
      </nav>
      <div className="assistants-side-foot">
        <button type="button" className="assistants-button" aria-label={t('newPal')} data-assistants-tip={t('newPal')}
          data-assistants-focus="new" onClick={onNew}>
          <PanelIcon name="plus" /><span>{t('newPal')}</span>
        </button>
      </div>
    </aside>
  );
}
