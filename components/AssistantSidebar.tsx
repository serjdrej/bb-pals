import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { AssistantProfile, AttentionSummary } from '../rpc.ts';
import { fullTime, groupProfiles, profileGroups, profileStatus, relativeTime, watchBadge, type WatchBadge } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, StatusGlyph } from './PanelUi.tsx';

const widthKey = 'bb-assistants.v04.width';
const collapsedKey = 'bb-assistants.v04.collapsed';
const minWidth = 220;
const maxWidth = 360;
const clampWidth = (width: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(width)));

function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function persist(key: string, value: number | boolean) {
  try { localStorage.setItem(key, String(value)); } catch { /* keep the current panel state */ }
}

function initialWidth() {
  const value = stored(widthKey);
  const number = Number(value);
  return value && /^-?\d+$/.test(value) && Number.isFinite(number) ? clampWidth(number) : 264;
}

function ResizeHandle({ asideId, width, setWidth }: {
  asideId: string;
  width: number;
  setWidth(width: number): void;
}) {
  const drag = useRef<{ pointer: number; x: number; width: number; latest: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, width, latest: width };
    setDragging(true);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    gesture.latest = clampWidth(gesture.width + event.clientX - gesture.x);
    setWidth(gesture.latest);
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    if (event.type === 'pointerup') move(event);
    drag.current = null;
    setDragging(false);
    if (event.type === 'pointercancel') setWidth(gesture.width);
    else persist(widthKey, gesture.latest);
  }

  function resizeByKey(event: KeyboardEvent<HTMLDivElement>) {
    if (drag.current) return;
    const step = event.shiftKey ? 32 : 8;
    const sizes = { ArrowLeft: width - step, ArrowRight: width + step, Home: minWidth, End: maxWidth };
    const value = sizes[event.key as keyof typeof sizes];
    if (typeof value !== 'number') return;
    event.preventDefault();
    const next = clampWidth(value);
    setWidth(next);
    persist(widthKey, next);
  }

  return (
    <div className="assistants-splitter" role="separator" tabIndex={0} data-dragging={dragging}
      aria-label="Ширина списка помощников" aria-controls={asideId} aria-orientation="vertical"
      aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={resizeByKey} />
  );
}

function ProfileRow({ profile, selected, status, badge, attention, inboxSelected, now, size, onOpen, onEdit, onInbox }: {
  profile: AssistantProfile;
  selected: boolean;
  status: ReturnType<typeof profileStatus>;
  badge?: WatchBadge;
  attention?: AttentionSummary['byAssistant'][string];
  inboxSelected: boolean;
  now: number;
  size: number;
  onOpen(): void;
  onEdit(): void;
  onInbox(): void;
}) {
  const relative = relativeTime(profile.updatedAt, now);
  const full = fullTime(profile.updatedAt);
  const editLabel = 'Настройки ' + profile.name;
  const watch = watchBadge(badge);
  const watchText = watch ? ' · ' + watch.label : '';
  const chat = attention?.pendingRoots ? { tone: 'warning', label: 'Чат ожидает ответа' }
    : attention?.unreadRoots ? { tone: 'neutral', label: 'Непрочитанный чат' } : undefined;
  const chatText = chat ? ' · ' + chat.label : '';
  const inboxLabel = `Входящие помощника «${profile.name}»` + (attention ? ` · ${attention.open} открыто` : '');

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
          <span className="assistants-row-name truncate">{profile.name}</span>
          <span className="assistants-row-status">
            <span className="assistants-row-glyph"><StatusGlyph status={status} /></span>
            <span className="assistants-row-label truncate">{status.label}</span>
          </span>
        </span>
      </button>
      <button type="button" className="assistants-row-count"
        aria-label={inboxLabel} aria-current={inboxSelected ? 'page' : undefined} data-assistants-tip={inboxLabel}
        data-assistants-focus={'inbox:' + profile.id} data-urgent={!!attention?.urgent} onClick={onInbox}>
        {attention ? (attention.open > 99 ? '99+' : attention.open) : <PanelIcon name="inbox" size={12} />}
      </button>
      <time className="assistants-row-time" aria-hidden="true" dateTime={new Date(profile.updatedAt).toISOString()}>{relative}</time>
      <button type="button" className="assistants-icon assistants-row-edit" aria-label={editLabel}
        data-assistants-tip={editLabel} data-assistants-focus={'edit:' + profile.id} onClick={onEdit}>
        <PanelIcon name="settings" />
      </button>
    </div>
  );
}

export function AssistantSidebar({ groups, mobile, selected, archiveOpen, onArchiveToggle, notice, badges, statusOf, now, onOpen, onEdit, onNew, onRetry,
  loading, empty, error, fetching, inbox, attention, attentionStale, inboxSelected, assistantInboxId, onInbox }: {
  groups: ReturnType<typeof groupProfiles>;
  mobile: boolean;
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
  inboxSelected: boolean;
  assistantInboxId?: string;
  onInbox(id?: string): void;
}) {
  const id = useId();
  const [width, setWidth] = useState(initialWidth);
  const [collapsed, setCollapsed] = useState(() => stored(collapsedKey) === 'true');
  const directory = useRef<HTMLElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const selectedId = selected?.id;
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || previous.isConnected || document.activeElement !== document.body) return;
    const buttons = Array.from(directory.current?.querySelectorAll<HTMLButtonElement>('[data-assistants-focus]') ?? []);
    buttons.find(button => button.dataset.assistantsFocus === previous.dataset.assistantsFocus)?.focus();
  }, [groups, inbox]);
  const toggleLabel = collapsed ? 'Развернуть список' : 'Свернуть список';
  const inboxLabel = inbox ? `Входящие · ${inbox.open} открыто` : 'Входящие';

  return (
    <aside id={id} className="assistants-sidebar bg-card border-border" aria-label="Список помощников"
      data-collapsed={collapsed} style={{ width }}>
      <header className="assistants-side-head">
        <span className="assistants-side-mark text-muted-foreground"><PanelIcon name="aperture" size={20} /></span>
        <h1 className="assistants-side-title">Помощники</h1>
        <button type="button" className="assistants-icon assistants-collapse" aria-label={toggleLabel}
          data-assistants-tip={toggleLabel} onClick={event => {
            setCollapsed(!collapsed);
            persist(collapsedKey, !collapsed);
            event.currentTarget.focus({ preventScroll: true });
          }}>⇄</button>
      </header>
      <nav ref={directory} className="assistants-side-body" aria-label="Профили помощников" aria-busy={loading || undefined}
        onFocusCapture={event => {
          focused.current = event.target instanceof HTMLElement && event.target.dataset.assistantsFocus ? event.target : null;
        }}
        onBlurCapture={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
        }}>
        <button type="button" className="assistants-button assistants-side-inbox" aria-current={inboxSelected ? 'page' : undefined}
          aria-label={inboxLabel} data-assistants-tip={inboxLabel} data-assistants-focus="inbox" onClick={() => onInbox()}>
          <PanelIcon name="inbox" size={18} /><span className="assistants-inbox-label">Входящие</span>
          {inbox && <span className="assistants-inbox-count" data-urgent={inbox.urgent > 0} data-empty={inbox.open === 0}
            aria-hidden="true">{inbox.open > 99 ? '99+' : inbox.open}</span>}
        </button>
        {profileGroups.map(([key, label]) => {
          const profiles = groups[key];
          if (profiles.length === 0) return null;
          const groupId = `${id}-${key}`;
          const count = <span className="assistants-group-count">{profiles.length}</span>;
          return (
            <section key={key} aria-label={label}>
              {key === 'archive' ? (
                <button type="button" className="assistants-group assistants-archive" aria-expanded={archiveOpen}
                  aria-controls={groupId} aria-label={`Архив, ${profiles.length}`} data-assistants-tip="Архив"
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
                    status={statusOf(profile)} badge={badges.get(profile.id)} now={now} size={collapsed && !mobile ? 34 : 28}
                    attention={profile.archived ? undefined : attention?.byAssistant[profile.id]} inboxSelected={assistantInboxId === profile.id}
                    onInbox={() => onInbox(profile.id)}
                    onOpen={() => onOpen(profile.id)} onEdit={() => onEdit(profile.id)} />
                ))}
              </div>
            </section>
          );
        })}
        {loading && <p className="assistants-sidebar-message" role="status">Загрузка помощников…</p>}
        {attentionStale && attention && <p className="assistants-sidebar-message" role="status">Данные о внимании устарели.</p>}
        {empty && <p className="assistants-sidebar-message">Пока нет профилей</p>}
        {notice && <p className="assistants-sidebar-message" role="status">{notice}</p>}
        {error && (
          <div className="assistants-sidebar-error">
            <p role="alert">Не удалось загрузить список.</p>
            <button type="button" className="assistants-button" disabled={fetching} onClick={onRetry}
              aria-label="Повторить загрузку списка" data-assistants-tip="Повторить загрузку списка">
              <PanelIcon name="reset" /><span>Повторить</span>
            </button>
          </div>
        )}
      </nav>
      <div className="assistants-side-foot">
        <button type="button" className="assistants-button" aria-label="Новый помощник" data-assistants-tip="Новый помощник"
          data-assistants-focus="new" onClick={onNew}>
          <PanelIcon name="plus" /><span>Новый помощник</span>
        </button>
      </div>
      <ResizeHandle asideId={id} width={width} setWidth={setWidth} />
    </aside>
  );
}
