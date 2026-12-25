import { useLocale } from './LocaleContext.tsx';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { experimental_useRpcQuery, UrlLink, useBbNavigate, useRpc, type PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type InboxItem, type RpcData, type RpcInput } from '../rpc.ts';
import { bulkCloseEnabled, confirmCloseScopeText, freezeBulkItems, fullTime, inboxTabLabels, relativeTime, snoozeOptions, workOutcomeLabel,
  workThreadStatus, type InboxKindFilter } from '../ui-logic.ts';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useInboxWakeup, useVisiblePolling } from '../use-visible-polling.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { PanelIcon, PanelLink } from './PanelUi.tsx';
import { WorkOutcome, WorkPrChip, WorkResultDetails } from './WorkResult.tsx';

type Status = InboxItem['status'];
type Threads = ReadonlyMap<string, PluginSidebarThread>;
type CardListProps = {
  profiles: readonly AssistantProfile[];
  threads: Threads;
  now: number;
  onItem(itemId: string): void;
  onWork(itemId: string): void;
};

function LinkedWork({ itemId, threadId, thread, onResult }: {
  itemId: string;
  threadId: string;
  thread?: PluginSidebarThread;
  onResult?(itemId: string): void;
}) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const enabled = !thread || !!onResult;
  const read = experimental_useRpcQuery({ contract: assistantsRpc, method: 'workGet', input: { itemId }, enabled });
  useInboxWakeup(read.refetch, undefined, enabled);
  const linked = read.data?.ok && read.data.data.state === 'linked' && read.data.data.threadId === threadId
    ? read.data.data : undefined;
  const availability = thread ? undefined : linked?.availability;
  const status = workThreadStatus(thread, availability, locale);
  const resultItemId = linked?.resultItemId;
  return (
    <>
      <button type="button" className="assistants-button assistants-primary" disabled={availability === 'deleted'}
        onClick={() => navigate.toThread(threadId)}>{t('openWorkThread')}</button>
      <span role="status" className="assistants-hint">{status.label}</span>
      {onResult && resultItemId && <PanelLink className="assistants-watch-link assistants-result-link"
        subPath={'inbox/item/' + resultItemId} onNavigate={() => onResult(resultItemId)}>{t('workResultArrow')}</PanelLink>}
      {!thread && (availability === 'unavailable' || read.error || read.data?.ok === false) &&
        <button type="button" className="assistants-button assistants-quiet" disabled={read.isFetching}
          onClick={() => void read.refetch()}>{t('checkStatus')}</button>}
    </>
  );
}

function WorkResultPreview({ itemId }: { itemId: string }) {
  const read = experimental_useRpcQuery({ contract: assistantsRpc, method: 'workResultGet', input: { itemId } });
  return read.data?.ok ? <WorkPrChip pr={read.data.data.pr} /> : null;
}

function InboxCard({ item, profile, thread, now, detail, workDetails, showEvidence = true, onItem, onWork, onChanged }: {
  item: InboxItem;
  profile?: AssistantProfile;
  thread?: PluginSidebarThread;
  now: number;
  detail?: boolean;
  workDetails?: ReactNode;
  showEvidence?: boolean;
  onItem(id: string): void;
  onWork(id: string): void;
  onChanged(changed: boolean): Promise<void>;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const id = useId();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const workResult = item.kind === 'work_result';
  const sourceThread = !workResult && item.sourceRef.kind === 'chat' ? profile?.threadId : null;
  const sourceUrl = !workResult && item.sourceRef.kind === 'github' ? item.sourceRef.url :
    sourceThread && navigate.experimental_threadHref(sourceThread);
  const stateAction = item.status === 'snoozed' ? 'unsnooze' : item.status === 'resolved' ? 'reopen' : 'resolve';
  const stateLabel = { resolve: t('closeNotification'), unsnooze: t('returnNow'), reopen: t('reopen') }[stateAction];

  async function change(action: RpcInput<'inboxSetState'>['action'], until?: number) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const current = { itemId: item.id, expectedRevision: item.revision };
    try {
      const result = await rpc.call('inboxSetState', action === 'snooze' ? { ...current, action, until: until! } : { ...current, action });
      if (!result.ok) {
        if (result.code === 'CONFLICT') {
          await onChanged(false);
          setError(t('itemChanged'));
        } else setError(rpcMessage(result));
        return;
      }
      if (detail) heading.current?.focus();
      await onChanged(true);
    } catch {
      setError(t('itemStateChangeFailed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <article className="assistants-item assistants-inbox-card" aria-labelledby={id} aria-busy={busy || undefined}>
      <div className="assistants-item-meta">
        <AssistantAvatar profileId={item.assistantId} avatar={profile?.avatar ?? null} size={24} />
        <span className="assistants-item-owner">{profile?.name ?? t('pal')}</span>
        <span>{workResult ? t('workThread') : item.source === 'watch' ? t('watch') : t('pal')}</span>
        {workResult && item.workOutcome && <WorkOutcome outcome={item.workOutcome} />}
        <time title={fullTime(item.createdAt, locale)} dateTime={new Date(item.createdAt).toISOString()}>{relativeTime(item.createdAt, now, locale)}</time>
        {item.importance === 'urgent' && <span className="assistants-urgent">{t('urgent')}</span>}
      </div>
      <h3 id={id} ref={heading} tabIndex={detail ? -1 : undefined}>
        {detail ? item.title :
          <button type="button" className="assistants-item-title" data-assistants-focus={'item:' + item.id}
            onClick={() => onItem(item.id)}>{item.title}</button>}
      </h3>
      {showEvidence && item.evidence && <p className={workResult && detail ? 'assistants-note-body' : 'assistants-evidence'}>{item.evidence}</p>}
      {item.recommendation && <p className="assistants-recommendation">{item.recommendation}</p>}
      {item.kind === 'event' && <>
        <p className="assistants-hint">{item.source === 'watch' ? t('watch') : t('pal')}
          {item.sourceRef.kind === 'github' ? ' · ' + item.sourceRef.repo : ''}</p>
        {item.workThreadId || item.workOutcome
          ? <p>{item.workOutcome ? workOutcomeLabel(item.workOutcome, locale) : t('openWorkThread')}</p>
          : <p role="status">{t('outcomeUnconfirmed')}</p>}
      </>}
      {workResult && !detail && <WorkResultPreview itemId={item.id} />}
      {item.snoozedUntil !== null && <p className="assistants-hint">{t('deferredUntil')} {fullTime(item.snoozedUntil, locale)}</p>}
      {detail && item.status === 'resolved' && <p className="assistants-hint">{t('itemClosed')}</p>}
      <div className="assistants-actions assistants-item-actions">
        {item.workThreadId ? <LinkedWork itemId={item.id} threadId={item.workThreadId} thread={thread}
          onResult={workResult ? undefined : onItem} /> :
          <button type="button" className="assistants-button assistants-primary"
            data-assistants-focus={'work:' + item.id} onClick={() => onWork(item.id)}>
            {item.kind === 'event' ? t('handleInWorkThread') : t('reviewAndLaunch')}
          </button>}
        {sourceUrl && (sourceThread ? <a className="assistants-watch-link" href={sourceUrl}
          onClick={event => {
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              navigate.toThread(sourceThread);
            }
          }}>{t('openSource')}</a> :
          <UrlLink className="assistants-watch-link" href={sourceUrl} target="_blank" rel="noreferrer">{t('openSource')}</UrlLink>)}
        {item.status === 'open' && snoozeOptions(now, locale).map(option => (
          <button key={option.until} type="button" className="assistants-button assistants-quiet" disabled={busy}
            title={option.localTime} onClick={() => void change('snooze', option.until)}>{option.label}</button>
        ))}
        <button type="button" className="assistants-button assistants-quiet" disabled={busy}
          onClick={() => void change(stateAction)}>{stateLabel}</button>
      </div>
      {error && <p className="assistants-error" role="alert">{error}</p>}
      {workDetails}
    </article>
  );
}

function InboxReadState({ error, fetching, retry }: {
  error?: string;
  fetching: boolean;
  retry(): Promise<void>;
}) {
  const { t } = useLocale();
  return error ? <div className="assistants-query-error">
    <p className="assistants-error" role="alert">{error}</p>
    <button type="button" className="assistants-button" disabled={fetching}
      onClick={() => void retry()}>{t('retry')}</button>
  </div> : <p role="status">{t('loadingInbox')}</p>;
}

export function InboxPanel({ status, assistantId, kind, onStatus, profiles, threads, now, onItem, onWork, countsError, counts, retryCounts,
  initialCursors, initialSearch, onPage }: CardListProps & {
  status: Status;
  assistantId?: string;
  kind?: InboxKindFilter;
  onStatus(status: Status): void;
  countsError: boolean;
  counts?: RpcData<'inboxCounts'>;
  retryCounts(): Promise<void>;
  initialCursors?: readonly (string | undefined)[];
  initialSearch?: string;
  onPage(cursors: readonly (string | undefined)[], search: string): void;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>(initialCursors ?? [undefined]);
  const activeTab = useRef<HTMLButtonElement>(null);
  const cursor = cursors.at(-1);
  // The host validates query input as JSON before looking it up in the cache.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState(initialSearch ?? '');
  const trimmedSearch = searchQuery.trim();
  const scopeKey = `${status}:${assistantId ?? ''}:${kind ?? ''}:${trimmedSearch}:${cursors.length}`;
  const result = experimental_useRpcQuery({ contract: assistantsRpc, method: 'inboxList', input: {
    status,
    ...(assistantId === undefined ? {} : { assistantId }),
    ...(kind === undefined ? {} : { kind }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(trimmedSearch ? { search: trimmedSearch } : {}),
  } });
  const page = result.data?.ok ? result.data.data : undefined;
  const error = result.data?.ok === false ? rpcMessage(result.data) : result.error ? t('inboxLoadFailed') : undefined;
  useInboxWakeup(result.refetch, page);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkSubmitting = useRef(false);
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const [bulkItems, setBulkItems] = useState<{ itemId: string; expectedRevision: number }[] | null>(null);
  const [bulkScope, setBulkScope] = useState('');
  const visibleItems = page?.items ?? [];
  const pageNonUrgent = freezeBulkItems(visibleItems);
  const canBulk = bulkCloseEnabled({ status, search: trimmedSearch, countsError, counts, page, nonUrgentCount: pageNonUrgent.length });
  const rpcBulk = useRpc<typeof assistantsRpc>();
  const bulkTrigger = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const pendingReturnFocus = useRef(false);
  const [bulkStatus, setBulkStatus] = useState('');

  const filtersReady = useRef(false);
  useEffect(() => {
    if (!filtersReady.current) {
      filtersReady.current = true;
      return;
    }
    setCursors([undefined]);
    setConfirmingBulk(false);
    setBulkItems(null);
    setBulkScope('');
    onPage([undefined], trimmedSearch);
  }, [status, assistantId, kind]);

  function updateSearch(next: string) {
    setSearchQuery(next);
    setCursors([undefined]);
    setConfirmingBulk(false);
    setBulkItems(null);
    setBulkScope('');
    onPage([undefined], next.trim());
  }

  async function closeNonUrgent() {
    if (bulkSubmitting.current || !bulkItems?.length || bulkBusy || !confirmingBulk || bulkScope !== scopeKey) return;
    if (countsError || counts === undefined) {
      setBulkStatus(t('bulkCloseUnavailableCounts'));
      return;
    }
    bulkSubmitting.current = true;
    setBulkBusy(true);
    try {
      const resultBulk = await rpcBulk.call('inboxBulkResolve', {
        ...(assistantId === undefined ? {} : { assistantId }), includeUrgent: false, items: bulkItems,
      });
      if (resultBulk.ok) {
        setBulkStatus(t('closedNonUrgent', { count: resultBulk.data.resolvedCount }));
        setConfirmingBulk(false);
        setBulkItems(null);
        await Promise.all([result.refetch(), retryCounts()]);
        listHeading.current?.focus();
      } else {
        if (resultBulk.code === 'SELECTION_MISMATCH') {
          setBulkStatus(t('listChangedNothingClosed'));
          pendingReturnFocus.current = true;
          setConfirmingBulk(false);
          setBulkItems(null);
          await result.refetch();
        } else setBulkStatus(rpcMessage(resultBulk));
      }
    } catch {
      setBulkStatus(t('bulkCloseUnconfirmed'));
      await result.refetch();
    } finally {
      bulkSubmitting.current = false;
      setBulkBusy(false);
    }
  }

  function restoreBulkFocus() {
    const trigger = bulkTrigger.current;
    if (trigger?.isConnected) {
      if (trigger.disabled) {
        trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
          if (bulkTrigger.current?.isConnected && !bulkTrigger.current.disabled) bulkTrigger.current.focus();
          else listHeading.current?.focus();
        });
        return;
      }
      trigger.focus();
      if (trigger.ownerDocument.activeElement !== trigger) {
        trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
          if (bulkTrigger.current?.isConnected && !bulkTrigger.current.disabled) bulkTrigger.current.focus();
          else listHeading.current?.focus();
        });
      }
      return;
    }
    listHeading.current?.focus();
  }

  useEffect(() => {
    if (!pendingReturnFocus.current || confirmingBulk || bulkBusy) return;
    pendingReturnFocus.current = false;
    const trigger = bulkTrigger.current;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus();
    else listHeading.current?.focus();
  }, [confirmingBulk, bulkBusy, canBulk]);

  function goToPage(next: readonly (string | undefined)[]) {
    activeTab.current?.focus();
    setConfirmingBulk(false);
    setBulkItems(null);
    setCursors(next);
    onPage(next, trimmedSearch);
  }

  return (
    <div className="assistants-main-scroll">
      <section className="assistants-records" aria-label={t('inbox')}>
        <nav className="assistants-section-tabs" aria-label={t('itemStatuses')}>
          {inboxTabLabels(locale).map(([value, label]) => (
            <button key={value} ref={status === value ? activeTab : undefined} className="assistants-button assistants-quiet"
              type="button" aria-current={status === value ? 'page' : undefined} data-assistants-focus={'inbox-tab:' + value}
              onClick={() => onStatus(value)}>{label}</button>
          ))}
        </nav>
        <h2 tabIndex={-1} ref={listHeading}>{t('inbox')}</h2>
        {kind && <p className="assistants-hint">{kind === 'event' ? t('inboxKindEvent') : kind === 'launch_proposal' ? t('inboxKindLaunch') : t('inboxKindWork')}</p>}
        <div className="assistants-inbox-toolbar">
          <input ref={searchInputRef} className="assistants-control" type="search" value={searchQuery} placeholder={t('searchInbox')}
            maxLength={200} aria-label={t('searchInbox')} onChange={event => {
              updateSearch(event.target.value.slice(0, 200));
            }} />
          {canBulk && <button type="button" className="assistants-button" ref={bulkTrigger}
            disabled={bulkBusy || confirmingBulk} onClick={() => { setBulkItems(pageNonUrgent); setConfirmingBulk(true); setBulkScope(scopeKey); setBulkStatus(''); }}>{t('closeNonUrgentOnPage')}</button>}
          {countsError && <p role="alert">{t('bulkCloseUnavailableCounts')}
            <button type="button" className="assistants-button" onClick={() => void retryCounts()}>{t('retry')}</button></p>}
        </div>
        <Dialog open={confirmingBulk} onOpenChange={open => { if (!open && !bulkBusy) { pendingReturnFocus.current = true; setConfirmingBulk(false); } }}>
          <DialogContent className="assistants-overlay-tokens" onOpenAutoFocus={event => {
            event.preventDefault();
            cancelButton.current?.focus();
          }} onCloseAutoFocus={event => {
            event.preventDefault();
            restoreBulkFocus();
          }}>
            <DialogTitle>{t('closeNonUrgentOnPage')}</DialogTitle>
            <DialogDescription>{confirmCloseScopeText(locale, bulkItems?.length ?? 0,
              assistantId ? (profiles.find(profile => profile.id === assistantId)?.name ?? t('pal')) : t('allPals'),
              assistantId === undefined)}</DialogDescription>
            {bulkStatus && confirmingBulk && <p role="alert">{bulkStatus}</p>}
            <div className="assistants-actions">
              <button type="button" className="assistants-button assistants-quiet" ref={cancelButton} disabled={bulkBusy}
                onClick={() => setConfirmingBulk(false)}>{t('cancel')}</button>
              <button type="button" className="assistants-button assistants-danger" disabled={bulkBusy || !bulkItems?.length || countsError || counts === undefined}
                onClick={() => void closeNonUrgent()}>{t('confirm')}</button>
            </div>
          </DialogContent>
        </Dialog>
        {bulkStatus && !confirmingBulk && <p role="status">{bulkStatus}</p>}
        {countsError && !error && <InboxReadState error={t('inboxCountsRefreshFailed')}
          fetching={false} retry={retryCounts} />}
        {(!page || error) && <InboxReadState error={error} fetching={result.isFetching} retry={result.refetch} />}
        {visibleItems.length === 0 && page && <p className="assistants-empty"><PanelIcon name="inbox" size={22} />
          {trimmedSearch ? <>
            <span role="status">{t('emptyInboxSearch', { query: trimmedSearch })}</span>
            <button type="button" className="assistants-button" onClick={() => {
              searchInputRef.current?.focus();
              updateSearch('');
            }}>{t('clearSearch')}</button>
          </> : status === 'open' ? t('noOpenItems') :
            status === 'snoozed' ? t('noSnoozedItems') : t('noClosedItems')}</p>}
        {visibleItems.map(item => (
          <InboxCard key={item.id} item={item} profile={profiles.find(profile => profile.id === item.assistantId)}
            thread={item.workThreadId ? threads.get(item.workThreadId) : undefined}
            now={now} onItem={onItem} onWork={onWork}
            onChanged={async changed => {
              if (changed) activeTab.current?.focus();
              await result.refetch();
            }} />
        ))}
        {(cursors.length > 1 || page?.nextCursor) && <div className="assistants-actions" role="group" aria-label={t('inboxPages')}>
          <button type="button" className="assistants-button" disabled={cursors.length < 2 || result.isFetching}
            onClick={() => goToPage(cursors.slice(0, -1))}>{t('previous')}</button>
          <button type="button" className="assistants-button" disabled={!page?.nextCursor || result.isFetching}
            onClick={() => { if (page?.nextCursor) goToPage([...cursors, page.nextCursor]); }}>{t('next')}</button>
        </div>}
      </section>
    </div>
  );
}

export function InboxItemScreen({ itemId, profiles, threads, now, onItem, onWork }: CardListProps & { itemId: string }) {
  const { t, rpcMessage } = useLocale();
  const result = experimental_useRpcQuery({ contract: assistantsRpc, method: 'inboxGet', input: { itemId } });
  const inboxItem = result.data?.ok ? result.data.data : undefined;
  const error = result.data?.ok === false ? (result.data.code === 'NOT_FOUND' ? t('itemNotFound') : rpcMessage(result.data)) :
    result.error ? t('itemLoadFailed') : undefined;
  const isResult = inboxItem?.kind === 'work_result';
  const work = experimental_useRpcQuery({ contract: assistantsRpc, method: 'workResultGet', input: { itemId }, enabled: isResult });
  useVisiblePolling({ enabled: isResult, interval: 15_000, refreshKey: itemId, read: work.refetch, immediate: false });
  const view = isResult && work.data?.ok ? work.data.data : undefined;
  const workError = work.data?.ok === false ? rpcMessage(work.data) : work.error ? t('resultLoadFailed') : undefined;
  const item = view && inboxItem && view.item.revision >= inboxItem.revision ? view.item : inboxItem;
  const profile = item && profiles.find(profile => profile.id === item.assistantId);
  const outcome = item?.workOutcome;
  const detailText = outcome === 'settled' ? view?.lastOutput : outcome === 'failed' ? view?.launch.failureText :
    view?.report?.status === outcome ? view?.report?.summary : undefined;
  const workDetails = isResult && <>
    {workError && <InboxReadState error={workError} fetching={work.isFetching} retry={work.refetch} />}
    {!view && !workError && <p role="status" className="assistants-hint">{t('loadingWorkResult')}</p>}
    {view && <>
      <WorkPrChip pr={view.pr} />
      <WorkResultDetails view={view} name={profile?.name ?? t('pal')} refetch={work.refetch} />
    </>}
  </>;
  return (
    <div className="assistants-main-scroll">
      <section className="assistants-records" aria-label={t('inboxItem')}>
        {(!item || error) && <InboxReadState error={error} fetching={result.isFetching} retry={result.refetch} />}
        {item && <InboxCard item={item} profile={profile}
          thread={item.workThreadId ? threads.get(item.workThreadId) : undefined}
          now={now} detail workDetails={workDetails} showEvidence={!detailText}
          onItem={onItem} onWork={onWork} onChanged={async () => {
            await Promise.all([result.refetch(), isResult && work.refetch()]);
          }} />}
      </section>
    </div>
  );
}
