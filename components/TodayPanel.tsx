import { LocaleSwitcher, useLocale } from './LocaleContext.tsx';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { experimental_useRpcQuery, experimental_VoiceInputTextarea as VoiceInputTextarea, UrlLink, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type AttentionSummary, type EfficiencyDetail, type TodaySnapshot } from '../rpc.ts';
import { formatClock, formatDay, pluralKey, type MessageKey } from '../i18n.ts';
import { approvalOutcomeKey, fullTime, inboxOtherOpen, inboxPath, l1OnlyTeam, prChip, routinePath,
  todayChatAttention, todayInputs, workOutcomeLabel, workOutcomeTone, type profileStatus } from '../ui-logic.ts';
import { approvalObservation, capFinishedApprovals, dismissDecidedApproval, isKnownFinishedApproval, rememberApprovalObservation, rememberDecidedApproval, setTodayView, useDecidedApprovals, useDismissedApprovals, useTodayView } from '../today-view-store.ts';
import { useInboxCounts } from '../use-assistant-attention.ts';
import { useInboxWakeup } from '../use-visible-polling.ts';
import { ActionApprovalCard, ActionApprovalTarget } from './ActionApprovalCard.tsx';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { EmergencyPauseBar } from './EmergencyPauseBar.tsx';
import { TodayTeam } from './TodayTeam.tsx';
import { TodaySchedule } from './TodaySchedule.tsx';
import { PanelLink } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';

const RESULTS_LIMIT = 2;
const guardStates = {
  clean: 'clean', changed: 'hasChanges', tripped: 'tripwireTriggered', unknown: 'unknown',
} as const;
const routineProblemStates = {
  paused: 'paused', failed: 'error', waiting_root: 'awaitingFirstChat',
  uncertain: 'routineNeedsVerification', unavailable: 'routineUnavailable',
} as const satisfies Record<TodaySnapshot['routinesHealth']['issues'][number]['problem'], MessageKey>;

const pushStates = {
  not_sent: 'pushNotSent', sending: 'pushSending', sent: 'pushSent',
  not_delivered: 'pushNotDelivered', uncertain: 'pushUnconfirmed',
} as const;

function ThreadButton({ id, reply }: { id: string; reply?: boolean }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  return <button type="button" className={reply ? 'assistants-button assistants-primary' : 'assistants-button assistants-quiet'} onClick={() => navigate.toThread(id)}>
    {t(reply ? 'reply' : 'openThread')}
  </button>;
}

function TodayApproval({ row, blocked, refetch, onDecision }: {
  row: TodaySnapshot['approvals'][number]; blocked: boolean;
  refetch(): Promise<void>; onDecision(notice: { key: MessageKey; title: string }): void;
}) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const [note, setNote] = useState('');
  const [decided, setDecided] = useState(false);
  const action = useTodayAction(refetch);
  const submitting = useRef(false);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(0, row.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [row.expiresAt]);
  const closed = decided || row.expiresAt <= Math.max(clock, Date.now());
  async function decide(choice: 'approve' | 'deny') {
    if (submitting.current || closed || row.expiresAt <= Date.now() || (choice === 'approve' && (blocked || !row.canApprove))) return;
    submitting.current = true;
    rememberDecidedApproval(row.approvalId);
    const result = await action.run(JSON.stringify([row.approvalId, row.revision, choice, note.trim()]),
      id => rpc.call('approvalDecide', todayInputs.approval(row.approvalId, row.revision, id, choice, note)));
    submitting.current = false;
    if (!result) return;
    setDecided(true);
    onDecision({ key: result.status === 'approved' ? 'approvedNotice' : 'deniedNotice', title: row.title });
  }
  return <li className="assistants-console-approval">
    <div className="today-decision-copy">
      <small>{t('approvalDeadline', { time: formatClock(locale, row.expiresAt) })}</small><h3>{row.title}</h3>
      <span>{t('initiator')}: {row.assistantName}</span>
      <ActionApprovalTarget payload={row.payload} />
      <p>{t('expectedConsequence')}: {row.payload.plan[0]}</p>
      <p>{t('risk')}: {row.risk}</p>
      <details><summary>{t('planAndRisk')}</summary>
        <ActionApprovalCard payload={row.payload} expiresAt={row.expiresAt} showTarget={false}>
          <span>Push · {t(pushStates[row.pushState])}</span><ThreadButton id={row.threadId} />
          <label>{t('decisionNote')}
            <VoiceInputTextarea rows={2} maxLength={1000} value={note} disabled={action.busy || closed} onValueChange={setNote} />
          </label>
        </ActionApprovalCard>
      </details>
      {!closed && (blocked || !row.canApprove) && <small>{t('approvalUnavailable')}</small>}
      {action.error && <p role="alert">{action.error}</p>}
    </div>
    <div className="assistants-approval-actions">
      <button type="button" disabled={action.busy || closed || blocked || !row.canApprove}
        onClick={() => void decide('approve')}>{t('approve')}</button>
      <button type="button" disabled={action.busy || closed} onClick={() => void decide('deny')}>{t('deny')}</button>
    </div>
  </li>;
}

function ApprovalFollowUp({ approvalId, dismissed, onDismiss }: { approvalId: string; dismissed: boolean; onDismiss(): void }) {
  const { t } = useLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalGet', input: { approvalId } });
  const data = query.data?.ok ? query.data.data : undefined;
  const finished = !!data && ['executed', 'failed', 'uncertain', 'denied', 'expired', 'cancelled'].includes(data.status);
  useEffect(() => {
    if (data) rememberApprovalObservation(approvalId, data.status, data.revision);
    if (finished) capFinishedApprovals([approvalId]);
  }, [approvalId, data, finished]);
  if (dismissed && finished) return null;
  if (!data) return query.error || query.data?.ok === false
    ? <li><p role="alert">{t('approvalReadFailed')}</p></li> : <li><p role="status">{t('loadingToday')}</p></li>;
  return <li className="assistants-console-approval" data-approval-id={data.approvalId}>
    <p role="status">{t(approvalOutcomeKey(data.status))}</p>
    <strong>{data.title}</strong>
    {data.execution && <p>{data.execution.message}</p>}
    <ThreadButton id={data.threadId} />
    {finished && <button type="button" className="assistants-button assistants-quiet"
      data-dismiss-follow-up="" onClick={onDismiss}>{t('dismissNotice')}</button>}
  </li>;
}

function EfficiencyActivity({ hideL3 }: { hideL3: boolean }) {
  const { t } = useLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'efficiencyGet', input: { detail: true } });
  const data = query.data?.ok ? query.data.data as EfficiencyDetail : undefined;
  if (!data) return null;
  const metric = (label: string, value: number, detail?: string) => <div key={label}>
    <b className="assistants-efficiency-value">{value}</b><small>{label}{detail ? ' · ' + detail : ''}</small>
  </div>;
  return <details className="today-efficiency">
    <summary>{t('activity7Days')} · {data.workOutcomes.done} {t('efficiencyCompleted').toLowerCase()} · {data.watchEvents} {t('efficiencyWatchEvents').toLowerCase()}</summary>
    <p className="assistants-hint">{t('efficiencyPeriod', { days: data.windowDays })} · {t('efficiencyLaunchBasis')}</p>
    <p className="assistants-hint">{t('efficiencyWorkBasis')}</p>
    {!hideL3 && <p className="assistants-hint">{t('efficiencyApprovalBasis')}</p>}
    {'retentionDays' in data && <p className="assistants-hint">{t('efficiencyRetention', { days: data.retentionDays })}
      {data.windowTruncated ? ' · ' + t('efficiencyTruncated') : ''}</p>}
    <div className="today-efficiency-grid">
      {metric(t('efficiencyLaunches'), data.launches.allowed, `${data.launches.deferred} ↷ · ${data.launches.rejected} ×`)}
      {metric(t('efficiencyCompleted'), data.workOutcomes.done, `${data.workOutcomes.blocked} ${t('blocked').toLowerCase()} · ${data.workOutcomes.failed} ${t('failed').toLowerCase()}`)}
      {metric(t('efficiencyNeedsInput'), data.workOutcomes.needs_input ?? 0)}
      {metric(t('efficiencyNeedsDecision'), data.workOutcomes.needs_decision ?? 0)}
      {!hideL3 && metric(t('efficiencyApprovals'), data.approvals.approved, `${data.approvals.denied} ${t('denied').toLowerCase()} · ${data.approvals.expired} ${t('expired').toLowerCase()}`)}
      {metric(t('efficiencyEgress'), data.egress.allowed, `${data.egress.rejected} ${t('rejected').toLowerCase()} · ${data.egress.loops} ${t('loop').toLowerCase()}`)}
      {metric(t('efficiencyWatchEvents'), data.watchEvents)}
    </div>
    {!hideL3 && 'approvalOutcomes' in data && <div className="today-efficiency-grid">
      <strong>{t('efficiencyApprovalOutcomes')}</strong>
      {metric(t('efficiencyExecuted'), data.approvalOutcomes.executed)}
      {metric(t('efficiencyFailed'), data.approvalOutcomes.failed)}
      {metric(t('efficiencyUncertain'), data.approvalOutcomes.uncertain)}
      {metric(t('efficiencyAwaiting'), data.approvalOutcomes.awaiting)}
    </div>}
    {data.topPals.length > 0 && <div className="today-efficiency-pals"><strong>{t('efficiencyTopPals')}</strong>
      <ol>{data.topPals.map(row => <li key={row.assistantId}>{row.assistantName} · {row.launches}/{row.workDone}/{row.approvals} · {t('efficiencyTopPalsUnits')}</li>)}</ol>
    </div>}
  </details>;
}

export function TodayPanel({ paneKey, profiles, statusOf, attention, attentionStale, retryAttention, compact, inboxStale, retryInbox, listLoading, listError, retryList,
  onNew, onAssistantInbox, onOpen, onItem }: {
  paneKey?: object;
  profiles: AssistantProfile[]; statusOf(profile: AssistantProfile): ReturnType<typeof profileStatus>;
  attention?: AttentionSummary; attentionStale: boolean; retryAttention(): void; compact: boolean;
  inboxStale: boolean; retryInbox(): void; listLoading: boolean; listError: boolean; retryList(): void;
  onNew(): void; onAssistantInbox(id: string): void; onOpen(path: string): void; onItem(id: string): void;
}) {
  const { locale, t } = useLocale();
  const shell = useRef<HTMLDivElement>(null);
  const pendingDismiss = useRef<number | null>(null);
  useLayoutEffect(() => {
    const index = pendingDismiss.current;
    const container = shell.current;
    if (index === null || !container) return;
    pendingDismiss.current = null;
    const buttons = container.querySelectorAll<HTMLButtonElement>('[data-dismiss-follow-up]');
    const target = buttons[index] ?? buttons[buttons.length - 1]
      ?? container.querySelector<HTMLElement>('.today-completed-followups summary')
      ?? container.querySelector<HTMLElement>('.today-priority h2')
      ?? container.querySelector<HTMLElement>('.today-team h2, .today-schedule h2');
    target?.focus();
  });
  const [allResults, setAllResults] = useState(false);
  const [view] = useTodayView();
  const pulse = view === 'pulse';
  const repliesId = 'today-waiting-replies-' + useId();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'todayGet', input: todayInputs.snapshot() });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.error || query.data?.ok === false;
  const rpc = useRpc<typeof assistantsRpc>();
  const routines = useTodayAction(query.refetch);
  const inbox = useInboxCounts();
  const decided = useDecidedApprovals();
  const dismissed = useDismissedApprovals();
  const listed = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalList', input: { limit: 20 } });
  const listedApproved = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalList', input: { status: 'approved', limit: 20 } });
  const listedExecuting = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalList', input: { status: 'executing', limit: 20 } });
  const [notice, setNotice] = useState<{ key: MessageKey; title: string }>();
  const [healthOverride, setHealthOverride] = useState<TodaySnapshot['routinesHealth']>();
  const lastConfirmedCheck = useRef<number | null>(null);
  useInboxWakeup(query.refetch, undefined, true, 60_000);

  const routineFreshnessMs = 5 * 60_000;
  const lastRoutineRefresh = useRef(-Infinity);
  async function check() {
    lastRoutineRefresh.current = Date.now();
    const result = await routines.run('routines', () => rpc.call('todayRefreshRoutines', todayInputs.routines()));
    if (result) {
      setHealthOverride(current => {
        if (current && (result.checkedAt ?? -1) < (current.checkedAt ?? -1)) return current;
        return result;
      });
      if (result.checkedAt != null) lastConfirmedCheck.current = Math.max(lastConfirmedCheck.current ?? 0, result.checkedAt);
      await query.refetch();
    }
  }
  const dataCheckedAt = data?.routinesHealth.checkedAt;
  const overrideCheckedAt = healthOverride?.checkedAt;
  const useOverride = !!healthOverride && (overrideCheckedAt ?? -1) > (dataCheckedAt ?? -1);
  const checkedAt = useOverride ? overrideCheckedAt : dataCheckedAt;
  useEffect(() => {
    if (dataCheckedAt != null) lastConfirmedCheck.current = Math.max(lastConfirmedCheck.current ?? 0, dataCheckedAt);
    if (healthOverride && (dataCheckedAt ?? -1) >= (healthOverride.checkedAt ?? -1)) setHealthOverride(undefined);
  }, [dataCheckedAt, healthOverride]);
  useInboxWakeup(async () => {
    const now = Date.now();
    if (now - Math.max(checkedAt ?? -Infinity, lastRoutineRefresh.current) >= routineFreshnessMs) await check();
  }, { serverNow: data?.asOf ?? 0, nextWakeAt: checkedAt == null ? 0 : checkedAt + routineFreshnessMs },
    checkedAt !== undefined, 60_000);

  if (!data) return <div className="assistants-main-scroll assistants-console">
    {error ? <div role="alert">
      <p>{t('todayLoadFailed')}</p>
      <button type="button" className="assistants-button" onClick={() => void query.refetch()}>{t('retry')}</button>
    </div> : <p role="status">{t('loadingToday')}</p>}
  </div>;

  const snapshot = useOverride ? {
    ...data,
    routinesHealth: healthOverride,
    upcomingRoutines: data.upcomingRoutines.map(row => {
      const check = healthOverride.checks?.find(item => item.routineId === row.routineId);
      if (!check) return row;
      if (check.changedFields?.includes('trigger')) return { ...row, nextRunAt: null, scheduleState: 'unknown' as const };
      if (check.externalEnabled !== false && check.hasSchedule !== false) return row;
      return { ...row, nextRunAt: null, scheduleState: check.hasSchedule === false ? 'unscheduled' as const : row.scheduleState };
    }),
  } : data;
  const { asOf, pause, approvals, urgent, activeWork, recentResults, routinesHealth, budgetAndQuotas } = snapshot;
  function itemLink(itemId: string, label: string) {
    return <PanelLink className="assistants-console-link" subPath={'inbox/item/' + itemId} onNavigate={() => onItem(itemId)}>{label}</PanelLink>;
  }

  const firstRun = !listLoading && !listError && profiles.length === 0;
  const waitingWork = activeWork.filter(row => row.status === 'waiting_input');
  const runningJobs = activeWork.filter(row => row.status !== 'waiting_approval' && row.status !== 'waiting_input');
  const hasRunning = runningJobs.length > 0;
  const hideL3 = l1OnlyTeam((budgetAndQuotas.budgets ?? []).map(row => row.level), approvals);
  const priorityCount = approvals.length + urgent.trips.length + urgent.items.length + routinesHealth.issues.length;
  const seenThreads = new Set([...approvals, ...waitingWork].map(row => row.threadId));
  const chatAttention = todayChatAttention(profiles, attention).flatMap(group => group.profiles.flatMap(profile => {
    if (profile.threadId && seenThreads.has(profile.threadId)) return [];
    if (profile.threadId) seenThreads.add(profile.threadId);
    return [{ profile, tone: group.tone }];
  }));
  const pauseNeedsAttention = pause.paused || pause.unresumedCount > 0
    || (pause.pendingStopFailures?.length ?? 0) > 0
    || pause.routines.some(routine => routine.pauseResult === 'failed' || routine.pauseResult === 'missing');
  const counts = inbox.data;
  const listedIds = [
    ...(listed.data?.ok ? listed.data.data.items.map(row => row.approvalId) : []),
    ...(listedApproved.data?.ok ? listedApproved.data.data.items.map(row => row.approvalId) : []),
    ...(listedExecuting.data?.ok ? listedExecuting.data.data.items.map(row => row.approvalId) : []),
  ];
  const pendingFollowUps = [...new Set([...decided, ...listedIds])]
    .filter(id => !approvals.some(row => row.approvalId === id));
  const followUpList = new Map<string, { status: string; revision: number }>();
  const finishedStatus = (status: string | undefined) => !!status && ['executed', 'failed', 'uncertain', 'denied', 'expired', 'cancelled'].includes(status);
  const unfinishedStatus = (status: string | undefined) => status === 'approved' || status === 'executing';
  for (const query of [listed, listedApproved, listedExecuting]) {
    if (!query.data?.ok) continue;
    for (const item of query.data.data.items) {
      const next = { status: item.status, revision: item.revision ?? 0 };
      const prev = followUpList.get(item.approvalId);
      if (!prev || next.revision > prev.revision || (next.revision === prev.revision && finishedStatus(next.status) && !finishedStatus(prev.status))) {
        followUpList.set(item.approvalId, next);
      }
    }
  }
  const finishedFollowUp = (id: string) => {
    const list = followUpList.get(id);
    const detail = approvalObservation(id);
    if (detail && finishedStatus(detail.status) && detail.revision >= (list?.revision ?? -1)) return true;
    if (list && finishedStatus(list.status) && (!detail || list.revision > detail.revision || finishedStatus(detail.status))) return true;
    if (list && unfinishedStatus(list.status) && (!detail || detail.revision < list.revision || unfinishedStatus(detail.status))) return false;
    if (detail && unfinishedStatus(detail.status)) return false;
    if (!list && isKnownFinishedApproval(id)) return true;
    return false;
  };
  const visibleFollowUps = pendingFollowUps.filter(id => !(dismissed.includes(id) && finishedFollowUp(id)));
  const completed = visibleFollowUps.filter(finishedFollowUp);
  const unfinished = visibleFollowUps.filter(id => !finishedFollowUp(id));
  const replyCount = waitingWork.length + chatAttention.length;
  const followUps = (ids: string[]) => <ul className="assistants-console-list">
    {ids.map(id => <ApprovalFollowUp key={id} approvalId={id} dismissed={dismissed.includes(id)}
      onDismiss={() => {
        pendingDismiss.current = completed.indexOf(id);
        dismissDecidedApproval(id);
      }} />)}
  </ul>;
  const hasAttention = priorityCount > 0 || visibleFollowUps.length > 0 || waitingWork.length > 0 || chatAttention.length > 0;
  const showCalm = !firstRun && !hasAttention && !hasRunning && !pulse && !error && !pauseNeedsAttention
    && !listError && !listLoading && !inboxStale && !attentionStale && !!attention
    && routinesHealth.checks !== undefined && !routines.error;
  const inboxLink = counts && counts.open > 0 && <PanelLink subPath={inboxPath('open')} onNavigate={() => onOpen(inboxPath('open'))}>
    {t('allOpenInbox')} ({counts.open})
  </PanelLink>;
  const schedule = !firstRun && <TodaySchedule paneKey={paneKey} data={snapshot} pulse={pulse} onOpen={onOpen} check={check} busy={routines.busy}
    firstPal={profiles.find(p => !p.archived)?.id} error={routines.error} staleCheckedAt={lastConfirmedCheck.current} />;
  const results = !firstRun && recentResults.length > 0 && <section className="today-results">
    <header className="today-section-head"><h2>{t('recentResults')}</h2>
      <PanelLink subPath={inboxPath('open', undefined, 'event')} onNavigate={() => onOpen(inboxPath('open', undefined, 'event'))}>
        {t('watchEvents')}</PanelLink>
    </header>
    <ul className="assistants-console-list">
      {(allResults ? recentResults : recentResults.slice(0, RESULTS_LIMIT)).map(row => {
        const pr = prChip(row.pr, locale);
        const owner = profiles.find(profile => profile.id === row.assistantId);
        return <li key={row.itemId}>
          <small><time dateTime={new Date(row.at).toISOString()}>{formatClock(locale, row.at)}</time>
            <span className="today-results-owner" title={row.assistantName}>
              <AssistantAvatar profileId={row.assistantId} avatar={owner?.avatar ?? null} size={20} /><span className="truncate">{row.assistantName}</span>
            </span></small>
          {itemLink(row.itemId, row.title)}
          <div className="assistants-console-actions">
            <span className="assistants-console-chip" data-tone={workOutcomeTone(row.workOutcome)}>{workOutcomeLabel(row.workOutcome, locale)}</span>
            {row.guardState && <span className="assistants-console-chip"
              data-tone={row.guardState === 'tripped' ? 'coral' : row.guardState === 'changed' ? 'amber' : undefined}>
              Git · {t(guardStates[row.guardState])}
            </span>}
            {pr && <UrlLink className="assistants-console-chip assistants-console-link" href={pr.url} target="_blank"
              rel="noreferrer" title={pr.attention}>PR {pr.label}</UrlLink>}
          </div>
        </li>;
      })}
    </ul>
    {recentResults.length > RESULTS_LIMIT && <button type="button" className="assistants-button assistants-quiet"
      aria-expanded={allResults} onClick={() => setAllResults(!allResults)}>
      {allResults ? t('showLess') : t(pluralKey(locale, recentResults.length, {
        one: 'allResultsOne', few: 'allResultsFew', many: 'allResultsMany',
      }), { count: recentResults.length })}
    </button>}
  </section>;
  const team = <section className="today-team">
    {!firstRun && <header className="today-section-head"><h2 tabIndex={-1}>{pulse ? t('pals') : t('myPals')}</h2></header>}
    {listLoading && <p role="status">{t('loadingPals')}</p>}
    {listError && <p role="alert">{t('listRefreshFailed')} <button type="button" onClick={retryList}>{t('retry')}</button></p>}
    {firstRun && <section className="today-onboarding" data-first-run="true" aria-label={t('createFirstPal')}>
      <h3>{t('createFirstPal')}</h3>
      <p>{t('firstPalDescription')}</p>
      <LocaleSwitcher />
      <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-primary" onClick={onNew}>{t('firstPalQuickTemplates')}</button>
        <button type="button" className="assistants-button" onClick={() => onOpen('new/interview')}>{t('buildThroughInterview')}</button>
        <button type="button" className="assistants-button" onClick={() => onOpen('new/manual')}>{t('blankManual')}</button>
      </div>
      <small className="assistants-hint">{t('setupHint')}</small>
    </section>}
    {!firstRun && !listLoading && !listError && !profiles.some(p => !p.archived) && <p>{t('noActivePals')}</p>}
    {!firstRun && <TodayTeam profiles={profiles} statusOf={statusOf} attention={attention} onOpen={onOpen}
      onAssistantInbox={onAssistantInbox} data={snapshot} pulse={pulse} />}
  </section>;
  return <div className="assistants-main-scroll today-scroll">
    <div ref={shell} className="today-shell" data-today-fetching={query.isFetching ? 'true' : 'false'} data-view={view} data-paused={pause.paused}>
      <div className="today-top-row">
        <div className="today-date"><time dateTime={new Date(asOf).toISOString()}>{formatDay(locale, asOf)}</time></div>
        {compact && <div className="pals-header-view-switch pals-body-view-switch" role="group" aria-label={t('todayView')}>
          {(['studio', 'pulse'] as const).map(mode => <button type="button" key={mode} aria-pressed={view === mode}
            onClick={() => setTodayView(mode)}>{mode === 'studio' ? t('studio') : t('pulse')}</button>)}
        </div>}
      </div>
      {pauseNeedsAttention && <EmergencyPauseBar snapshot={pause} refetch={query.refetch} />}
      <div className="today-body">
        {error && <p role="alert">{t('staleSnapshot')} <button type="button" onClick={() => void query.refetch()}>{t('retry')}</button></p>}
        {attentionStale && <p role="alert">{t('attentionRefreshFailed')} <button type="button" onClick={retryAttention}>{t('retry')}</button></p>}
        {inboxStale && <p role="alert">{t('inboxCountRefreshFailed')} <button type="button" onClick={retryInbox}>{t('retry')}</button></p>}
        {notice && <p role="status" className="assistants-console-notice">{t(notice.key, { title: notice.title })}</p>}
        {!firstRun && pulse && <div className="today-numbers">{[
          ...(!hideL3 ? [[t('l3Approvals'), approvals.length] as const] : []),
          [t('working'), runningJobs.length], [t('results24hShort'), recentResults.length],
          [t('healthyRoutines'), routinesHealth.healthyCount],
        ].map(([label, n]) => <div key={label}><b data-empty={label === t('l3Approvals') && n === 0}>{String(n).padStart(2, '0')}</b><small>{label}</small></div>)}</div>}
        {!firstRun && hasAttention && <section className="today-priority" aria-label={t('needsAttention')}>
          <h2 tabIndex={-1}>{t('needsAttention')}</h2>
          {approvals.length >= 2 && replyCount > 0 && <a className="today-jump" href={'#' + repliesId}
            onClick={event => {
              event.preventDefault();
              const replies = document.getElementById(repliesId);
              replies?.scrollIntoView({ block: 'nearest' });
              replies?.querySelector<HTMLElement>('a,button')?.focus({ preventScroll: true });
            }}>{t('waitingReplies', { count: replyCount })}</a>}
          {approvals.length > 0 && <ul className="assistants-console-list">
            {approvals.map(row => <TodayApproval key={row.approvalId} row={row} blocked={pause.paused || !!error}
              refetch={query.refetch} onDecision={setNotice} />)}
          </ul>}
          {unfinished.length > 0 && followUps(unfinished)}
          {replyCount > 0 && <ul id={repliesId} className="assistants-console-list today-replies">
            {chatAttention.map(({ profile, tone }) => <li key={profile.id}>
              <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={26} />
              <div><strong>{profile.name}</strong><small>{t(tone === 'warning' ? 'todayChatWaiting' : 'unreadReplyReason')}</small></div>
              <PanelLink className="assistants-button assistants-primary" subPath={profile.id} onNavigate={() => onOpen(profile.id)}>
                {t('reply')}
              </PanelLink>
            </li>)}
            {waitingWork.map(row => <li key={row.requestId}>
              <AssistantAvatar profileId={row.assistantId} avatar={profiles.find(p => p.id === row.assistantId)?.avatar ?? null} size={26} />
              <div><strong>{row.assistantName}</strong><small>{t('workReply')} · {row.title}</small></div>
              {row.threadId ? <ThreadButton id={row.threadId} reply /> :
                <PanelLink className="assistants-button" subPath={row.assistantId} onNavigate={() => onOpen(row.assistantId)}>{t('openChat')}</PanelLink>}
            </li>)}
          </ul>}
          {counts && counts.open > 0 && <p className="today-inbox-breakdown">
            <PanelLink subPath={inboxPath('open')} onNavigate={() => onOpen(inboxPath('open'))}>{t('allOpenInbox')}</PanelLink>
            {' · '}{t('urgentInbox')}: {counts.urgent} · {t('otherOpenInbox')}: {inboxOtherOpen(counts)}
          </p>}
          {urgent.trips.length > 0 && <ul className="assistants-console-list">
            {urgent.trips.map(row => <li className="assistants-console-trip" key={row.assistantId}>
              <strong>{t('palTripwire', { name: row.assistantName })}</strong>
              {row.reason && <p>{row.reason}</p>}
              <time className="assistants-hint" dateTime={new Date(row.trippedAt).toISOString()}>{fullTime(row.trippedAt, locale)}</time>
              <PanelLink className="assistants-console-link" subPath={row.assistantId + '/edit'}
                onNavigate={() => onOpen(row.assistantId + '/edit')}>{t('tripwireSettings')}</PanelLink>
            </li>)}
          </ul>}
          {urgent.items.length > 0 && <ul className="assistants-console-list">
            {urgent.items.map(row => <li key={row.itemId}>
              <small>{row.assistantName}</small>
              {itemLink(row.itemId, row.title)}
              <p className="assistants-console-excerpt">{row.evidence}</p>
            </li>)}
          </ul>}
          {routinesHealth.issues.length > 0 && <ul className="assistants-console-list">
            {routinesHealth.issues.map(row => {
              const path = routinePath(row.assistantId, row.routineId);
              return <li className="today-issue" key={row.routineId}>
                <small>{row.assistantName}</small>
                <PanelLink className="assistants-console-link" subPath={path} data-today-origin={'issues:' + row.routineId}
                  onNavigate={() => onOpen(path)}>{row.name}</PanelLink>
                <p><span className="assistants-console-chip" data-tone={row.problem === 'paused' ? 'amber' : 'coral'}>
                  {routinesHealth.checks?.find(check => check.routineId === row.routineId)?.configAligned === 'conflict'
                    ? t('configConflict') : t(routineProblemStates[row.problem])}
                </span></p>
              </li>;
            })}
          </ul>}
          {completed.length > 0 && (completed.length > 1 && (priorityCount + replyCount + unfinished.length > 0)
            ? <details className="today-completed-followups">
                <summary>{t('completedDecisions', { count: completed.length })}</summary>
                {followUps(completed)}
              </details>
            : followUps(completed))}
        </section>}
        {showCalm && <div className="today-clear">
          <strong>{t('allClear')}</strong><span>{t('nothingActive')}</span>
          {inboxLink}
        </div>}
        {!firstRun && !hasAttention && !showCalm && inboxLink}
        {!firstRun && hasRunning && <section className="today-progress">
          <h2>{t('inProgress')}</h2>
          <ul className="assistants-console-list">{runningJobs.map(row => {
            const owner = profiles.find(profile => profile.id === row.assistantId);
            return <li key={row.requestId}>
              <AssistantAvatar profileId={row.assistantId} avatar={owner?.avatar ?? null} size={26} />
              <div><strong>{row.title}</strong>
                <small>{row.assistantName}{row.level && ' · ' + row.level} · {t(row.status === 'starting' ? 'starting' :
                  row.status === 'uncertain' ? 'startUnconfirmed' : 'working')}</small>
              </div>
              {row.threadId && <ThreadButton id={row.threadId} />}
            </li>;
          })}</ul>
        </section>}
        {pulse && schedule}
        {team}
        {pulse ? results : !firstRun && <div className="today-lower" data-results={!!results}>
          {schedule}
          {results}
        </div>}
        {!firstRun && <EfficiencyActivity hideL3={hideL3} />}
        <footer><span>{t('snapshotAt', { time: formatClock(locale, asOf) })}</span><span>· {t('slots', { active: budgetAndQuotas.activeSlots, max: budgetAndQuotas.maxParallel })}</span>
          {budgetAndQuotas.quotas.some(row => row.remainingPct !== null && row.remainingPct <= 25) && <span data-tone="amber">{
            t('quotaSnapshot') + ': ' + budgetAndQuotas.quotas.filter(row => row.remainingPct !== null && row.remainingPct <= 25)
              .map(row => row.providerId + ' ' + Math.round(row.remainingPct!) + '%').join(', ')
          }</span>}
        </footer>
      </div>
    </div>
  </div>;
}
