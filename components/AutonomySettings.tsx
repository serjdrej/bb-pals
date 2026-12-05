import { useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { experimental_ProviderIcon as ProviderIcon, experimental_searchPickerOptions, experimental_useProviders, experimental_useRpcQuery, experimental_useSidebarThreads, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { autonomyRanks, effectiveLevel } from '../autonomy-policy.ts';
import { assistantsRpc, tellThreadIdPattern, type AutonomyPolicy, type RpcData } from '../rpc.ts';
import { autonomySaveInput, latestSettings, settingsDraftReset } from '../ui-logic.ts';
import { formatClock } from '../i18n.ts';
import { SettingsList, SettingsListItem } from '@/components/ui/settings-section';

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

function AutonomyForm({ assistantId, settings, refetch, headingId, projectName, hosts, onDirtyChange, resetSignal }: {
  assistantId: string; settings: Settings; refetch(): Promise<void>; headingId: string; projectName: string | null;
  hosts: { id: string; name: string }[]; onDirtyChange?(dirty: boolean): void; resetSignal?: number;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const levelName = useId();
  const pickerId = useId();
  const pending = useRef(false);
  const retry = useRef<{ key: string; requestId: string } | null>(null);
  const [saved, setSaved] = useState<Saved>();
  const [edits, setEdits] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [threadInput, setThreadInput] = useState('');
  const [activeThreadOption, setActiveThreadOption] = useState(0);
  const navigate = useBbNavigate();
  const sidebar = experimental_useSidebarThreads();
  const providerCatalog = experimental_useProviders();
  const quotas = experimental_useRpcQuery({ contract: assistantsRpc, method: 'quotaList', input: { refresh: false } });
  const threadsById = useMemo(() => new Map(sidebar.threads.map(thread => [thread.id, thread])), [sidebar.threads]);
  const projectsById = useMemo(() => new Map(sidebar.projects.map(project => [project.id, project.name])), [sidebar.projects]);
  const hostsById = useMemo(() => new Map(hosts.map(host => [host.id, host.name])), [hosts]);
  const providersById = useMemo(() => new Map(providerCatalog.providers.map(provider => [provider.id, provider])), [providerCatalog.providers]);
  const latest = latestSettings(saved, settings, saved?.autonomyRevision, settings.autonomyRevision);
  const draft = edits ?? asDraft(latest);
  const pickerThreads = sidebar.threads.filter(thread => !thread.isHidden && !draft.allowedTellThreads.includes(thread.id));
  const threadOptions = experimental_searchPickerOptions({
    options: pickerThreads,
    query: threadInput,
    getLabel: thread => thread.displayTitle,
    getAliases: thread => [thread.id, projectsById.get(thread.projectId) ?? thread.projectId],
  }).slice(0, 6);
  const activeOption = Math.min(activeThreadOption, Math.max(threadOptions.length - 1, 0));
  const pickerOpen = threadInput.trim().length > 0;
  const quotaRows = quotas.data?.ok ? quotas.data.data.items : [];
  const visibleQuotas = useMemo(() => [...quotaRows]
    .sort((a, b) => {
      const host = settings.availability.hostId;
      const hostOrder = (a.hostId === host ? 0 : 1) - (b.hostId === host ? 0 : 1);
      return hostOrder || (a.remainingPct ?? 101) - (b.remainingPct ?? 101);
    }).slice(0, 4), [quotaRows, settings.availability.hostId]);
  const dirty = edits !== undefined || threadInput.trim() !== '';
  const lastReset = useRef(resetSignal);
  function resetDraft() {
    const reset = settingsDraftReset(null);
    setEdits(reset.edits);
    setSaved(reset.saved);
    setConflict(reset.conflict);
    retry.current = null;
    setThreadInput('');
    setError(reset.error);
    setNotice(reset.notice);
  }
  useEffect(() => {
    if (lastReset.current === resetSignal) return;
    lastReset.current = resetSignal;
    resetDraft();
  }, [resetSignal]);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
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
      toast.success(policy ? t('autonomySettingsSaved') : t('autonomyTripReset'));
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

  function addPickerThread(index: number) {
    const query = threadInput.trim();
    const option = threadOptions[index] ?? threadOptions[0];
    if (option && !tellThreadIdPattern.test(query)) return addAllowedThread(option.id);
    return addAllowedThread();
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
      <SettingsList label={t('level')}>
        {levelEntries.map(([level, description]) => {
          const copy = `${level} · ${t(description)}`;
          return <SettingsListItem key={level} title={<strong>{level}</strong>} description={t(description)}
            control={<input type="radio" name={levelName} aria-label={copy} checked={draft.level === level}
              onChange={() => edit({ level, confirm: false })} />} />;
        })}
        {elevated && warning && <SettingsListItem title={warning}
          description={settings.availability.projectId ? t('autonomyRootProject', { projectId: projectLabel }) : undefined}
          control={<button type="button" className="assistants-button" onClick={() => void refetch()}>{t('checkAvailability')}</button>} />}
        {promotion && <SettingsListItem title={t(draft.level === 'L3' ? 'confirmAutoLaunchL3' : 'confirmAutoLaunchL2', { projectId: projectLabel })}
          control={<input type="checkbox" aria-label={t(draft.level === 'L3' ? 'confirmAutoLaunchL3' : 'confirmAutoLaunchL2', { projectId: projectLabel })}
            checked={draft.confirm} onChange={event => edit({ confirm: event.target.checked })} />} />}
      </SettingsList>
    </fieldset>
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>{t('allowedTargetThreads')}</legend>
      <p className="assistants-hint">{t('allowedTargetThreadsHint')}</p>
      <SettingsList label={t('allowedTargetThreads')}>
        <SettingsListItem title={t('egressScope')} description={t('egressScopeHint')}
          control={<select className="assistants-control" aria-label={t('egressScope')} value={draft.egressScope}
            onChange={event => edit({ egressScope: event.target.value as typeof egressScopes[number] })}>
            {egressScopes.map(scope => <option key={scope} value={scope}>{t(egressScopeLabels[scope])}</option>)}
          </select>} />
        <SettingsListItem title={t('allowedTargetThreadInput')}
          control={<div className="assistants-autonomy-thread-add">
            <input className="assistants-control" aria-label={t('allowedTargetThreadInput')} value={threadInput}
              placeholder={t('threadPickerPlaceholder')} maxLength={128}
              role="combobox" aria-autocomplete="list" aria-expanded={pickerOpen} aria-controls={pickerId}
              aria-activedescendant={pickerOpen && threadOptions.length ? pickerId + '-option-' + activeOption : undefined}
              onChange={event => {
                setThreadInput(event.target.value);
                setActiveThreadOption(0);
              }}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setThreadInput('');
                  return;
                }
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  if (!threadOptions.length) return;
                  event.preventDefault();
                  setActiveThreadOption(current => (current + (event.key === 'ArrowDown' ? 1 : threadOptions.length - 1)) % threadOptions.length);
                  return;
                }
                if (event.key !== 'Enter') return;
                event.preventDefault();
                addPickerThread(activeOption);
              }} />
            <button type="button" className="assistants-button" disabled={!threadInput.trim()} onClick={() => addPickerThread(0)}>
              {t('addAllowedThread')}
            </button>
          </div>} />
      </SettingsList>
      {pickerOpen && <div className="assistants-thread-picker" role="listbox" id={pickerId} aria-label={t('allowedTargetThreads')}>
        {threadOptions.map((thread, index) => <button type="button" role="option" aria-selected={index === activeOption}
          id={pickerId + '-option-' + index} key={thread.id} onMouseEnter={() => setActiveThreadOption(index)}
          onClick={() => addAllowedThread(thread.id)}>
          <span>{thread.displayTitle}</span>
          <small>{projectsById.get(thread.projectId) ?? thread.projectId} · <code>{thread.id}</code></small>
        </button>)}
        {threadOptions.length === 0 && <p className="assistants-hint">{t('threadPickerNoMatches')}</p>}
      </div>}
      {draft.allowedTellThreads.length > 0 && <SettingsList label={t('allowedTargetThreads')}>
        {draft.allowedTellThreads.map(id => {
          const thread = threadsById.get(id);
          return <SettingsListItem key={id} title={thread?.displayTitle ?? t('unknownThread')} description={<code>{id}</code>}
            control={<div className="assistants-actions">
              <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(id, { split: true })}>
                {t('openThreadSplit')}
              </button>
              <button type="button" className="assistants-button" onClick={() => removeAllowedThread(id)}>
                {t('removeAllowedThread')}
              </button>
            </div>} />;
        })}
      </SettingsList>}
    </fieldset>
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>{t('launchLimits')}</legend>
      <SettingsList label={t('launchLimits')}>
        {numericFields.map(([field, label, min, max]) => <SettingsListItem key={field} title={t(label)}
          control={<input className="assistants-control" aria-label={t(label)} type="number" min={min} max={max} step={1} required value={draft[field]}
            onChange={event => edit({ [field]: event.target.value })} />} />)}
        <SettingsListItem title={t('lowQuotaAction')}
          control={<select className="assistants-control" aria-label={t('lowQuotaAction')} value={draft.quotaAction} disabled={draft.quotaFloorPct === '0'}
            onChange={event => edit({ quotaAction: event.target.value === 'reject' ? 'reject' : 'wait' })}>
            <option value="wait">{t('deferLaunch')}</option><option value="reject">{t('rejectLaunch')}</option>
          </select>} />
        <SettingsListItem title={t('respectQuietHours')}
          control={<input type="checkbox" aria-label={t('respectQuietHours')} checked={draft.respectQuiet}
            onChange={event => edit({ respectQuiet: event.target.checked })} />} />
      </SettingsList>
      <SettingsList label={t('quotaSnapshot')} title={t('quotaSnapshot')}>
        {visibleQuotas.length === 0 && <SettingsListItem title={t('quotaUnavailable', { provider: '—' })} />}
        {visibleQuotas.map(row => {
          const hostName = row.hostId ? hostsById.get(row.hostId) ?? row.hostId : '';
          const providerInfo = providersById.get(row.providerId);
          const providerName = providerInfo?.displayName ?? row.providerId;
          const provider = providerName + (hostName ? ' · ' + hostName : '');
          const low = row.remainingPct !== null && row.remainingPct <= Number(draft.quotaFloorPct || 0);
          return <SettingsListItem key={row.resourceId} title={provider}
            leading={<ProviderIcon providerKind="agent" provider={providerInfo ?? { id: row.providerId }} fallback="Bot" className="size-4" aria-hidden />}
            meta={[low && t('quotaLow'), row.observedAt !== null && t('quotaObserved', { time: formatClock(locale, row.observedAt) })]}
            description={row.remainingPct === null ? t('quotaUnavailable', { provider }) :
              t('quotaRemaining', { provider, remaining: Math.round(row.remainingPct) })} />;
        })}
      </SettingsList>
    </fieldset>
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary"
        disabled={busy || conflict !== null || (promotion && (!draft.confirm || Boolean(warning)))}>{t('save')}</button>
      {conflict !== null && <button type="button" className="assistants-button" onClick={() => {
        resetDraft();
        void refetch();
      }}>{t('loadCurrentSettings')}</button>}
    </div>
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </form>;
}

export function AutonomySettings({ assistantId, now, onDirtyChange, resetSignal }: {
  assistantId: string; now: number; onDirtyChange?(dirty: boolean): void; resetSignal?: number;
}) {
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
      projectName={catalog.data?.projects.find(project => project.id === settings.availability.projectId)?.name ?? null}
      hosts={catalog.data?.hosts ?? []} onDirtyChange={onDirtyChange} resetSignal={resetSignal} />}
    {error && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void refetch()}>{t('retry')}</button>
    </div>}
    {!settings && !error && <p role="status" className="assistants-hint">{t('loadingAutonomy')}</p>}
  </section>;
}
