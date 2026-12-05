import { LocaleSwitcher, useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, experimental_VoiceInputTextarea as VoiceInputTextarea, UrlLink, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type AttentionSummary, type RpcData, type TodaySnapshot } from '../rpc.ts';
import { formatClock, formatDay, type MessageKey } from '../i18n.ts';
import { fullTime, prChip, todayChatAttention, todayInputs, workOutcomeLabel, workOutcomeTone, type profileStatus } from '../ui-logic.ts';
import { useInboxWakeup } from '../use-visible-polling.ts';
import { ActionApprovalCard, ActionApprovalTarget } from './ActionApprovalCard.tsx';
import { EmergencyPauseBar } from './EmergencyPauseBar.tsx';
import { TodayTeam } from './TodayTeam.tsx';
import { TodaySchedule } from './TodaySchedule.tsx';
import { PanelIcon, PanelLink } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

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

function ThreadButton({ id }: { id: string }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  return <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(id)}>
    {t('openThread')}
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
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(0, row.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [row.expiresAt]);
  const closed = decided || row.expiresAt <= Math.max(clock, Date.now());
  async function decide(choice: 'approve' | 'deny') {
    if (closed || row.expiresAt <= Date.now() || (choice === 'approve' && (blocked || !row.canApprove))) return;
    const result = await action.run(JSON.stringify([row.approvalId, row.revision, choice, note.trim()]),
      id => rpc.call('approvalDecide', todayInputs.approval(row.approvalId, row.revision, id, choice, note)));
    if (!result) return;
    setDecided(true);
    onDecision({ key: result.status === 'approved' ? 'approvedNotice' : 'deniedNotice', title: row.title });
  }
  return <li className="assistants-console-approval">
    <div className="today-decision-copy">
      <small>{t('approvalDeadline', { time: formatClock(locale, row.expiresAt) })}</small><h3>{row.title}</h3>
      <span>{row.assistantName}</span>
      <ActionApprovalTarget payload={row.payload} />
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

function GlobalSettings({ settings, refetch }: { settings: TodaySnapshot['budgetAndQuotas']; refetch(): Promise<void> }) {
  const { t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useTodayAction(refetch);
  const [confirmed, setConfirmed] = useState<RpcData<'globalSettingsSave'>>();
  const [draft, setDraft] = useState<{ maxParallel: string; retention: string; revision: number }>();
  const current = confirmed && confirmed.revision > settings.revision ? confirmed : settings;
  const values = draft ?? { maxParallel: String(current.maxParallel), retention: String(current.decisionRetentionDays), revision: current.revision };
  const conflict = draft !== undefined && values.revision !== current.revision;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || conflict) return;
    const maxParallel = Number(values.maxParallel), retention = Number(values.retention);
    const response = await action.run(JSON.stringify(values), id =>
      rpc.call('globalSettingsSave', todayInputs.settings(values.revision, id, maxParallel, retention)));
    if (response) {
      toast.success(t('settingsSaved'));
      setConfirmed(response);
      setDraft(undefined);
    }
  }

  return <Popover>
    <PopoverTrigger asChild><button type="button" className="assistants-console-settings assistants-console-settings-trigger" aria-label={t('settings')} title={t('globalSettings')}>
      <PanelIcon name="settings" /><span>{t('settings')}</span>
    </button></PopoverTrigger>
    <PopoverContent className="today-popover assistants-overlay-tokens" align="end">
      <LocaleSwitcher />
      <form onSubmit={event => void save(event)} className="assistants-console-fields">
        <label>{t('parallelLaunches')}<input className="assistants-control" type="number" min={1} max={10} required
          disabled={action.busy} value={values.maxParallel} onChange={e => setDraft({ ...values, maxParallel: e.target.value })} /></label>
        <label>{t('decisionRetention')}<input className="assistants-control" type="number" min={7} max={365} required
          disabled={action.busy} value={values.retention} onChange={e => setDraft({ ...values, retention: e.target.value })} /></label>
        <div className="assistants-console-actions">
          <button className="assistants-button" type="submit" disabled={action.busy || !draft || conflict}>{t('save')}</button>
          {conflict && <button className="assistants-button" type="button" onClick={() => setDraft(undefined)}>{t('loadCurrentValues')}</button>}
        </div>
      </form>
      {conflict && <p role="status">{t('globalSettingsConflict')}</p>}
      {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
      {confirmed && !draft && !action.busy && <p role="status">{t('settingsSaved')}</p>}
    </PopoverContent>
  </Popover>;
}

function EfficiencyActivity() {
  const { t } = useLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'efficiencyGet', input: {} });
  const data = query.data?.ok ? query.data.data : undefined;
  if (!data) return null;
  const metric = (label: string, value: number, detail?: string) => <div key={label}>
    <b className="assistants-efficiency-value">{value}</b><small>{label}{detail ? ' · ' + detail : ''}</small>
  </div>;
  return <details className="today-efficiency">
    <summary>{t('activity7Days')} · {data.workOutcomes.done} {t('efficiencyCompleted').toLowerCase()} · {data.watchEvents} {t('efficiencyWatchEvents').toLowerCase()}</summary>
    <div className="today-efficiency-grid">
      {metric(t('efficiencyLaunches'), data.launches.allowed, `${data.launches.deferred} ↷ · ${data.launches.rejected} ×`)}
      {metric(t('efficiencyCompleted'), data.workOutcomes.done, `${data.workOutcomes.blocked} ${t('blocked').toLowerCase()} · ${data.workOutcomes.failed} ${t('failed').toLowerCase()}`)}
      {metric(t('efficiencyApprovals'), data.approvals.approved, `${data.approvals.denied} ${t('denied').toLowerCase()} · ${data.approvals.expired} ${t('expired').toLowerCase()}`)}
      {metric(t('efficiencyEgress'), data.egress.allowed, `${data.egress.rejected} ${t('rejected').toLowerCase()} · ${data.egress.loops} ${t('loop').toLowerCase()}`)}
      {metric(t('efficiencyWatchEvents'), data.watchEvents)}
    </div>
    {data.topPals.length > 0 && <div className="today-efficiency-pals"><strong>{t('efficiencyTopPals')}</strong>
      <ol>{data.topPals.map(row => <li key={row.assistantId}>{row.assistantName} · {row.launches}/{row.workDone}/{row.approvals}</li>)}</ol>
    </div>}
  </details>;
}

const viewKey = 'bb-pals.today.view';

export function TodayPanel({ profiles, statusOf, attention, inboxCount, inboxStale, retryInbox, listLoading, listError, retryList,
  onNew, onInbox, onAssistantInbox, onOpen, onItem }: {
  profiles: AssistantProfile[]; statusOf(profile: AssistantProfile): ReturnType<typeof profileStatus>;
  attention?: AttentionSummary; inboxCount?: number;
  inboxStale: boolean; retryInbox(): void; listLoading: boolean; listError: boolean; retryList(): void;
  onNew(): void; onInbox(): void; onAssistantInbox(id: string): void; onOpen(path: string): void; onItem(id: string): void;
}) {
  const { locale, t } = useLocale();
  const [view, setView] = useState<'studio' | 'pulse'>(() => {
    try { return localStorage.getItem(viewKey) === 'pulse' ? 'pulse' : 'studio'; } catch { return 'studio'; }
  });
  const pulse = view === 'pulse';
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'todayGet', input: todayInputs.snapshot() });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.error || query.data?.ok === false;
  const rpc = useRpc<typeof assistantsRpc>();
  const routines = useTodayAction(query.refetch);
  const [notice, setNotice] = useState<{ key: MessageKey; title: string }>();
  useInboxWakeup(query.refetch, undefined, true, 60_000);

  const routineFreshnessMs = 5 * 60_000;
  const lastRoutineRefresh = useRef(-Infinity);
  async function check() {
    lastRoutineRefresh.current = Date.now();
    await routines.run('routines', () => rpc.call('todayRefreshRoutines', todayInputs.routines()));
  }
  const checkedAt = data?.routinesHealth.checkedAt;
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

  const { asOf, pause, approvals, urgent, activeWork, recentResults, routinesHealth, budgetAndQuotas } = data;
  function itemLink(itemId: string, label: string) {
    return <PanelLink className="assistants-console-link" subPath={'inbox/item/' + itemId} onNavigate={() => onItem(itemId)}>{label}</PanelLink>;
  }

  const firstRun = !listLoading && !listError && profiles.length === 0;
  const jobs = activeWork.filter(row => row.status !== 'waiting_approval');
  const priorityCount = approvals.length + urgent.trips.length + urgent.items.length + routinesHealth.issues.length;
  const chatAttention = todayChatAttention(profiles, attention);
  const newPal = <button type="button" className="assistants-button" onClick={onNew}><PanelIcon name="plus" />{t('newPal')}</button>;
  return <div className="assistants-main-scroll today-scroll">
    <div className="today-shell" data-view={view} data-paused={pause.paused}>
      <header className="today-title"><time dateTime={new Date(asOf).toISOString()}>
        {formatDay(locale, asOf)}</time>
        <h1 tabIndex={-1} data-assistants-focus="heading">{t('today')}</h1></header>
      {!firstRun && <nav aria-label={t('workspace')} className="today-nav">
        {pulse && <><small>{t('workspaceHeading')}</small><span aria-current="page"><PanelIcon name="aperture" />{t('today')}</span></>}
        <button type="button" onClick={onInbox} aria-label={t('inbox')} title={t('inbox')}><PanelIcon name="inbox" /><span>{t('inbox')}</span>{!!inboxCount && inboxCount > 0 && <b>{inboxCount}</b>}</button>
        <PanelLink subPath="decisions" aria-label={t('decisionJournal')} title={t('decisionJournal')} onNavigate={() => onOpen('decisions')}><PanelIcon name="draft" /><span>{t('decisionJournal')}</span></PanelLink>
      </nav>}
      {!firstRun && <div className="today-views"><div role="group" aria-label={t('todayView')}>
        {(['studio', 'pulse'] as const).map(v => <button type="button" key={v} aria-pressed={v === view} onClick={() => {
          setView(v);
          try { localStorage.setItem(viewKey, v); } catch { /* Panel-local preference still works. */ }
        }}>{v === 'studio' ? t('studio') : t('pulse')}</button>)}</div>{pulse && newPal}</div>}
      {!firstRun && <EmergencyPauseBar snapshot={pause} refetch={query.refetch} />}
      {!firstRun && <GlobalSettings settings={budgetAndQuotas} refetch={query.refetch} />}
      <div className="today-body">
        {!firstRun && <EfficiencyActivity />}
        {error && <p role="alert">{t('staleSnapshot')} <button type="button" onClick={() => void query.refetch()}>{t('retry')}</button></p>}
        {inboxStale && <p role="alert">{t('inboxCountRefreshFailed')} <button type="button" onClick={retryInbox}>{t('retry')}</button></p>}
        {notice && <p role="status" className="assistants-console-notice">{t(notice.key, { title: notice.title })}</p>}
        {!firstRun && pulse && <div className="today-numbers">{[
          [t('l3Approvals'), approvals.length], [t('working'), jobs.length], [t('results24hShort'), recentResults.length],
          [t('healthyRoutines'), routinesHealth.healthyCount],
        ].map(([label, n]) => <div key={label}><b data-empty={label === t('l3Approvals') && n === 0}>{String(n).padStart(2, '0')}</b><small>{label}</small></div>)}</div>}
        {!firstRun && (priorityCount > 0 ? <section className="today-priority" aria-label={t('needsAttention')}>
          {approvals.length > 0 && <ul className="assistants-console-list">
            {approvals.map(row => <TodayApproval key={row.approvalId} row={row} blocked={pause.paused || !!error}
              refetch={query.refetch} onDecision={setNotice} />)}
          </ul>}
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
            {routinesHealth.issues.map(row => <li key={row.routineId}>
              <small>{row.assistantName}</small>
              <PanelLink className="assistants-console-link" subPath={row.assistantId + '/routines'}
                onNavigate={() => onOpen(row.assistantId + '/routines')}>{row.name}</PanelLink>
              <p><span className="assistants-console-chip" data-tone={row.problem === 'paused' ? 'amber' : 'coral'}>
                {t(routineProblemStates[row.problem])}
              </span></p>
            </li>)}
          </ul>}
        </section> : !error && !jobs.length && chatAttention.length > 0 ? <div className="today-clear" data-attention={chatAttention[0].tone}>
          {chatAttention.map(group => <div key={group.tone} className="today-chat-group" data-attention={group.tone}>
            <strong>{t(group.label)}</strong>
            {group.profiles.map(p => <PanelLink key={p.id} subPath={p.id} onNavigate={() => onOpen(p.id)}>{p.name}</PanelLink>)}
          </div>)}
        </div> : !error && !pause.paused && (jobs.length > 0 || attention) && <div className="today-clear">
          <strong>{jobs.length ? t('workingCount', { count: jobs.length }) : t('allClear')}</strong>
          <span>{jobs.length ? t('noUrgentOrApprovals') : t('nothingActive')}</span>
        </div>)}
        <section className="today-team">
          {!firstRun && <header className="today-section-head"><h2>{pulse ? t('pals') : t('myPals')}</h2>{!pulse && newPal}</header>}
          {listLoading && <p role="status">{t('loadingPals')}</p>}
          {listError && <p role="alert">{t('listRefreshFailed')} <button type="button" onClick={retryList}>{t('retry')}</button></p>}
          {firstRun && <section className="today-onboarding" data-first-run="true" aria-label={t('createFirstPal')}>
            <h3>{t('createFirstPal')}</h3>
            <p>{t('firstPalDescription')}</p>
            <LocaleSwitcher />
            <div className="assistants-actions">
              <button type="button" className="assistants-button assistants-primary" onClick={() => onOpen('new/manual')}>{t('blankManual')}</button>
              <button type="button" className="assistants-button" onClick={() => onOpen('new/interview')}>{t('buildThroughInterview')}</button>
              <button type="button" className="assistants-button" onClick={onNew}>{t('firstPalQuickTemplates')}</button>
            </div>
          </section>}
          {!firstRun && !listLoading && !listError && !profiles.some(p => !p.archived) && <p>{t('noActivePals')}</p>}
          {!firstRun && <TodayTeam profiles={profiles} statusOf={statusOf} attention={attention} onOpen={onOpen}
            onAssistantInbox={onAssistantInbox} data={data} pulse={pulse} />}
        </section>
        {!firstRun && <div className="today-lower" data-results={recentResults.length > 0}>
          <TodaySchedule data={data} pulse={pulse} onOpen={onOpen} check={check} busy={routines.busy} error={routines.error} />
          {recentResults.length > 0 && <section className="today-results"><h2>{pulse ? t('results24h') : t('result24h')}</h2>
          <ul className="assistants-console-list">
            {recentResults.map(row => {
              const pr = prChip(row.pr, locale);
              return <li key={row.itemId}>
                <small title={row.assistantName}><time dateTime={new Date(row.at).toISOString()}>{formatClock(locale, row.at)}</time></small>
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
          </section>}
        </div>}
        <footer><span>{t('snapshotAt', { time: formatClock(locale, asOf) })}</span><span>{t('slots', { active: budgetAndQuotas.activeSlots, max: budgetAndQuotas.maxParallel })}</span>
          {budgetAndQuotas.quotas.some(row => row.remainingPct !== null && row.remainingPct <= 25) && <span data-tone="amber">{
            t('quotaSnapshot') + ': ' + budgetAndQuotas.quotas.filter(row => row.remainingPct !== null && row.remainingPct <= 25)
              .map(row => row.providerId + ' ' + Math.round(row.remainingPct!) + '%').join(', ')
          }</span>}
        </footer>
      </div>
    </div>
  </div>;
}
