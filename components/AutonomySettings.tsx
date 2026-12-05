import { useLocale } from './LocaleContext.tsx';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { experimental_searchPickerOptions, experimental_useRpcQuery, experimental_useSidebarThreads, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { autonomyRanks, effectiveLevel } from '../autonomy-policy.ts';
import { assistantsRpc, tellThreadIdPattern, type AutonomyPolicy, type RpcData } from '../rpc.ts';
import { autonomySaveInput } from '../ui-logic.ts';
import { formatClock } from '../i18n.ts';

type Settings = RpcData<'autonomyGet'>;
type Saved = RpcData<'autonomySave'>;

const levels = {
  L0: 'autonomyL0',
  L1: 'autonomyL1',
  L2: 'autonomyL2',
  L3: 'autonomyL3',
} as const satisfies Record<AutonomyPolicy['level'], string>;
const levelEntries = Object.entries(levels) as [keyof typeof levels, (typeof levels)[keyof typeof levels]][];
const environmentWarnings = {
  available: null,
  no_git_workspace: 'autonomyGitRequired',
  no_host: 'autonomyHostRequired',
  unavailable: 'autonomyAvailabilityFailed',
} as const;
const numericFields = [
  ['dailyBudget', 'dailyRuns', 1, 20],
  ['loopWindowHours', 'loopProtectionHours', 1, 72],
  ['quotaFloorPct', 'quotaFloor', 0, 95],
  ['dailyEgressLimit', 'dailyEgressLimit', 1, 200],
] as const;
const egressScopes = ['allowlist_and_children', 'project', 'any'] as const;
const egressScopeLabels = {
  allowlist_and_children: 'egressScopeAllowlistAndChildren',
  project: 'egressScopeProject',
  any: 'egressScopeAny',
} as const;

function asDraft(settings: Saved) {
  const { autonomyRevision, level, quotaAction, respectQuiet, allowedTellThreads, egressScope } = settings;
  return { autonomyRevision, level, quotaAction, respectQuiet, confirm: false, egressScope,
    allowedTellThreads: [...allowedTellThreads],
    dailyBudget: String(settings.dailyBudget), loopWindowHours: String(settings.loopWindowHours),
    quotaFloorPct: String(settings.quotaFloorPct), dailyEgressLimit: String(settings.dailyEgressLimit) };
}
type Draft = ReturnType<typeof asDraft>;

function AutonomyForm({ assistantId, settings, refetch, headingId, projectName }: {
  assistantId: string; settings: Settings; refetch(): Promise<void>; headingId: string; projectName: string | null;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const levelName = useId();
  const pending = useRef(false);
  const retry = useRef<{ key: string; requestId: string } | null>(null);
  const [saved, setSaved] = useState<Saved>();
  const [edits, setEdits] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [threadInput, setThreadInput] = useState('');
  const navigate = useBbNavigate();
  const sidebar = experimental_useSidebarThreads();
  const quotas = experimental_useRpcQuery({ contract: assistantsRpc, method: 'quotaList', input: { refresh: false } });
  const threadsById = useMemo(() => new Map(sidebar.threads.map(thread => [thread.id, thread])), [sidebar.threads]);
  const projectsById = useMemo(() => new Map(sidebar.projects.map(project => [project.id, project.name])), [sidebar.projects]);
  const threadOptions = experimental_searchPickerOptions({
    options: sidebar.threads,
    query: threadInput,
    getLabel: thread => thread.displayTitle,
    getAliases: thread => [thread.id, projectsById.get(thread.projectId) ?? thread.projectId],
  }).slice(0, 6);
  const quotaRows = quotas.data?.ok ? quotas.data.data.items : [];
  const visibleQuotas = useMemo(() => [...quotaRows]
    .sort((a, b) => (a.remainingPct ?? 101) - (b.remainingPct ?? 101)).slice(0, 4), [quotaRows]);
  const latest = saved && saved.autonomyRevision > settings.autonomyRevision ? saved : settings;
  const draft = edits ?? asDraft(latest);
  const elevated = autonomyRanks[draft.level] >= autonomyRanks.L2;
  const promotion = elevated && autonomyRanks[draft.level] > autonomyRanks[latest.level];
  const warningKey = environmentWarnings[settings.availability.status];
  const warning = warningKey && t(warningKey);
  const projectLabel = settings.availability.projectId
    ? projectName ? `${projectName} (${settings.availability.projectId})` : settings.availability.projectId
    : '—';

  function edit(change: Partial<Draft>) {
    setEdits({ ...draft, ...change });
    setNotice('');
    if (conflict === null) setError('');
  }

  async function apply(policy?: AutonomyPolicy) {
    if (pending.current || conflict !== null) return;
    const expectedRevision = draft.autonomyRevision;
    const confirm = promotion && draft.confirm;
    const key = JSON.stringify({ expectedRevision, policy, confirm });
    const requestId = retry.current?.key === key ? retry.current.requestId : crypto.randomUUID();
    retry.current = { key, requestId };
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = policy
        ? await rpc.call('autonomySave', autonomySaveInput(assistantId, expectedRevision, requestId, policy, confirm))
        : await rpc.call('autonomyResetTrip', { assistantId, expectedRevision, requestId });
      retry.current = null;
      if (!result.ok) {
        if (result.code === 'CONFLICT') {
          setConflict(result.currentRevision ?? expectedRevision);
          void refetch();
        }
        setError(rpcMessage(result));
        return;
      }
      setSaved(result.data);
      if (policy && threadInput.trim()) setThreadInput('');
      setEdits(!policy && edits ? { ...edits, autonomyRevision: result.data.autonomyRevision } : undefined);
      setNotice(policy ? t('autonomySettingsSaved') : t('autonomyTripReset'));
      void refetch();
    } catch {
      setError(t('resultUnconfirmedRetry'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function allowedThreadProblem(id: string, existing: string[]) {
    if (!tellThreadIdPattern.test(id) || id.length > 128) return 'allowedTargetThreadInvalid' as const;
    if (existing.includes(id)) return 'allowedTargetThreadDuplicate' as const;
    if (existing.length >= 20) return 'allowedTargetThreadsLimit' as const;
    return null;
  }

  function addAllowedThread(candidate = threadInput.trim()) {
    const id = candidate.trim();
    const problem = allowedThreadProblem(id, draft.allowedTellThreads);
    if (problem) {
      setError(t(problem));
      return false;
    }
    edit({ allowedTellThreads: [...draft.allowedTellThreads, id] });
    setThreadInput('');
    return true;
  }

  function removeAllowedThread(id: string) {
    edit({ allowedTellThreads: draft.allowedTellThreads.filter(item => item !== id) });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (promotion && (!draft.confirm || warning)) return;
    for (const [field, label, min, max] of numericFields) {
      const value = Number(draft[field]);
      if (draft[field].trim() === '' || !Number.isInteger(value) || value < min || value > max) {
        setError(t('wholeNumberRange', { label: t(label), min, max }));
        return;
      }
    }
    let allowedTellThreads = draft.allowedTellThreads;
    const pendingThread = threadInput.trim();
    if (pendingThread) {
      const problem = allowedThreadProblem(pendingThread, allowedTellThreads);
      if (problem) {
        setError(t(problem));
        return;
      }
      allowedTellThreads = [...allowedTellThreads, pendingThread];
    }
    void apply({ level: draft.level, dailyBudget: Number(draft.dailyBudget), loopWindowHours: Number(draft.loopWindowHours),
      quotaFloorPct: Number(draft.quotaFloorPct), quotaAction: draft.quotaAction, respectQuiet: draft.respectQuiet,
      allowedTellThreads, egressScope: draft.egressScope, dailyEgressLimit: Number(draft.dailyEgressLimit) });
  }

  return <form className="assistants-autonomy-form" aria-labelledby={headingId} aria-busy={busy} onSubmit={submit} noValidate>
    <p className="assistants-hint">{t('autonomyUsage', { level: effectiveLevel(latest.level, latest.trippedAt), used: settings.usedToday, budget: latest.dailyBudget })}</p>
    {latest.trippedAt !== null && <div className="assistants-item-inset assistants-autonomy-trip">
      <p><strong>{t('autonomyRestricted')}</strong> {latest.trippedReason}</p>
      <button type="button" className="assistants-button" disabled={busy || conflict !== null} onClick={() => void apply()}>
        {t('liftAutonomyRestriction')}
      </button>
    </div>}
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>{t('level')}</legend>
      {levelEntries.map(([level, description]) => <label className="assistants-snooze-option" key={level}>
        <input type="radio" name={levelName} checked={draft.level === level} onChange={() => edit({ level, confirm: false })} />
        <span><strong>{level}</strong> · {t(description)}</span>
      </label>)}
      {elevated && warning && <div className="assistants-query-error">
        {settings.availability.projectId && <p className="assistants-hint">
          {t('autonomyRootProject', { projectId: projectLabel })}
        </p>}
        <p className="assistants-hint" role="status">{warning}</p>
        <button type="button" className="assistants-button" onClick={() => void refetch()}>{t('checkAvailability')}</button>
      </div>}
      {promotion && <label className="assistants-snooze-option">
        <input type="checkbox" checked={draft.confirm} onChange={event => edit({ confirm: event.target.checked })} />
        {t(draft.level === 'L3' ? 'confirmAutoLaunchL3' : 'confirmAutoLaunchL2', { projectId: projectLabel })}
      </label>}
    </fieldset>
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>{t('allowedTargetThreads')}</legend>
      <p className="assistants-hint">{t('allowedTargetThreadsHint')}</p>
      <label className="assistants-field">{t('egressScope')}
        <select className="assistants-control" value={draft.egressScope}
          onChange={event => edit({ egressScope: event.target.value as typeof egressScopes[number] })}>
          {egressScopes.map(scope => <option key={scope} value={scope}>{t(egressScopeLabels[scope])}</option>)}
        </select>
      </label>
      <p className="assistants-hint">{t('egressScopeHint')}</p>
      <div className="assistants-autonomy-thread-add">
        <label className="assistants-field">{t('allowedTargetThreadInput')}
          <input className="assistants-control" value={threadInput} placeholder={t('threadPickerPlaceholder')} maxLength={128}
            onChange={event => setThreadInput(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (threadOptions[0] && !tellThreadIdPattern.test(threadInput.trim())) addAllowedThread(threadOptions[0].id);
              else addAllowedThread();
            }} />
        </label>
        <button type="button" className="assistants-button" disabled={!threadInput.trim()} onClick={() => addAllowedThread()}>
          {t('addAllowedThread')}
        </button>
      </div>
      {threadInput.trim() && <div className="assistants-thread-picker" role="listbox" aria-label={t('allowedTargetThreads')}>
        {threadOptions.map(thread => <button type="button" role="option" aria-selected="false" key={thread.id}
          onClick={() => addAllowedThread(thread.id)}>
          <span>{thread.displayTitle}</span>
          <small>{projectsById.get(thread.projectId) ?? thread.projectId} · <code>{thread.id}</code></small>
        </button>)}
        {threadOptions.length === 0 && <p className="assistants-hint">{t('threadPickerNoMatches')}</p>}
      </div>}
      {draft.allowedTellThreads.length > 0 && <ul className="assistants-autonomy-thread-list">
        {draft.allowedTellThreads.map(id => {
          const thread = threadsById.get(id);
          return <li key={id}>
            <span className="assistants-autonomy-thread-copy">
              <strong>{thread?.displayTitle ?? t('unknownThread')}</strong>
              <code>{id}</code>
            </span>
            <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(id, { split: true })}>
              {t('openThreadSplit')}
            </button>
            <button type="button" className="assistants-button" onClick={() => removeAllowedThread(id)}>
              {t('removeAllowedThread')}
            </button>
          </li>;
        })}
      </ul>}
    </fieldset>
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>{t('launchLimits')}</legend>
      <div className="assistants-autonomy-limits">
        {numericFields.map(([field, label, min, max]) => <label key={field} className="assistants-field">{t(label)}
          <input className="assistants-control" type="number" min={min} max={max} step={1} required value={draft[field]}
            onChange={event => edit({ [field]: event.target.value })} />
          {field === 'quotaFloorPct' && <span className="assistants-quota-summary">
            <strong>{t('quotaSnapshot')}</strong>
            {visibleQuotas.length === 0 && <small>{t('quotaUnavailable', { provider: '—' })}</small>}
            {visibleQuotas.map(row => {
              const provider = row.providerId + (row.hostId ? ' · ' + row.hostId : '');
              const low = row.remainingPct !== null && row.remainingPct <= Number(draft.quotaFloorPct || 0);
              return <small key={row.resourceId} data-low={low || undefined}>
                {row.remainingPct === null ? t('quotaUnavailable', { provider }) :
                  t('quotaRemaining', { provider, remaining: Math.round(row.remainingPct) })}
                {low && ' · ' + t('quotaLow')}
                {row.observedAt !== null && ' · ' + t('quotaObserved', { time: formatClock(locale, row.observedAt) })}
              </small>;
            })}
          </span>}
        </label>)}
        <label className="assistants-field">{t('lowQuotaAction')}
          <select className="assistants-control" value={draft.quotaAction} disabled={draft.quotaFloorPct === '0'}
            onChange={event => edit({ quotaAction: event.target.value === 'reject' ? 'reject' : 'wait' })}>
            <option value="wait">{t('deferLaunch')}</option><option value="reject">{t('rejectLaunch')}</option>
          </select>
        </label>
      </div>
      <label className="assistants-snooze-option">
        <input type="checkbox" checked={draft.respectQuiet} onChange={event => edit({ respectQuiet: event.target.checked })} />
        {t('respectQuietHours')}
      </label>
    </fieldset>
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary"
        disabled={busy || conflict !== null || (promotion && (!draft.confirm || Boolean(warning)))}>{t('save')}</button>
      {conflict !== null && <button type="button" className="assistants-button" onClick={() => {
        if (latest.autonomyRevision < conflict) { void refetch(); return; }
        setEdits(undefined);
        setConflict(null);
        setError('');
      }}>{latest.autonomyRevision < conflict ? t('refreshData') : t('loadCurrentSettings')}</button>}
    </div>
    {notice && <p role="status" className="assistants-hint">{notice}</p>}
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </form>;
}

export function AutonomySettings({ assistantId, now }: { assistantId: string; now: number }) {
  const { t, rpcMessage } = useLocale();
  const headingId = useId();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'autonomyGet', input: { assistantId } });
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
  const settings = query.data?.ok ? query.data.data : null;
  const refreshedDay = useRef<string | null>(null);
  const { refetch } = query;
  useEffect(() => {
    if (!settings) return;
    const format = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone });
    const day = format.format(now);
    if (day !== format.format(settings.localDayStartMs) && day !== refreshedDay.current) {
      refreshedDay.current = day;
      void refetch();
    }
  }, [now, settings, refetch]);
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('autonomyLoadFailed') : '';
  return <section className="assistants-autonomy-settings" aria-labelledby={headingId}>
    <h2 id={headingId} className="assistants-page-title">{t('autonomy')}</h2>
    {settings && <AutonomyForm assistantId={assistantId} settings={settings} refetch={refetch} headingId={headingId}
      projectName={catalog.data?.projects.find(project => project.id === settings.availability.projectId)?.name ?? null} />}
    {error && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void refetch()}>{t('retry')}</button>
    </div>}
    {!settings && !error && <p role="status" className="assistants-hint">{t('loadingAutonomy')}</p>}
  </section>;
}
