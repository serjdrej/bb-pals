import { useLocale } from './LocaleContext.tsx';
import { VoiceInputGuardProvider, VoiceInputTextarea } from './VoiceInputTextarea.tsx';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import {
  assistantsRpc, routineSeed, routineSpec, routineTrigger, type AssistantProfile, type Result,
  type RoutineSeedView, type RoutineView, type RpcData, type WatchConfig, type WatchTrigger,
} from '../rpc.ts';
import { checkDepthLabel, lastOutcomeLabel, lastTickLabel, localDateTime, routineConflictReason, routineHealthLabel, routineInputs,
  routineStatusLabel, runOutcome, watchSchedule, watchTime } from '../ui-logic.ts';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useVisiblePolling } from '../use-visible-polling.ts';
import { AutomationLink, DryRunReport, RunTable } from './RoutineRunWidgets.tsx';
import { WatchTargetEditor, type WatchTargetEditorHandle } from './WatchTargets.tsx';
import { RoutineSeedFields, seedKindKeys, seedScheduleLabel } from './RoutineSeedFields.tsx';
import { TimezoneSelect, browserTimezone } from './TimezoneSelect.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const kinds = { ...seedKindKeys, legacy: 'legacyRoutine' } as const;
const runStatuses = { running: 'running', succeeded: 'completed', failed: 'error', skipped: 'skipped' } as const;
const presets = [
  ['0 9 * * *', 'dailyAtNine'], ['0 9 * * MON-FRI', 'weekdaysAtNine'],
  ['0 * * * *', 'hourly'],
] as const;
type Projects = { id: string; name: string }[];

export function useRoutineAction(onChange: () => void) {
  const { t, rpcMessage } = useLocale();
  const requests = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run<T>(signature: unknown, send: (id: string) => Promise<Result<T>>, success?: (value: T) => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    const key = JSON.stringify(signature);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    setBusy(true);
    setError('');
    try {
      const response = await send(requestId);
      if (response.ok) {
        requests.current.delete(key);
        success?.(response.data);
      } else {
        setError(rpcMessage(response));
        if (!['ROUTINE_UNCERTAIN', 'BUSY', 'CONFLICT', 'TARGET_CHANGED'].includes(response.code)) requests.current.delete(key);
      }
      return response;
    } catch {
      setError(t('operationUnconfirmed'));
    } finally {
      onChange();
      inFlight.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run };
}

function RoutineForm({ profile, projects, personalProjectId, row, activation, onClose, onChange }: {
  profile: AssistantProfile;
  projects: Projects;
  personalProjectId: string | null;
  row?: RoutineView;
  activation?: RoutineSeedView;
  onClose(): void;
  onChange(): void;
}) {
  const { t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const definition = row?.spec ?? activation?.seed;
  const original = definition?.trigger ?? row?.automation?.trigger;
  const [kind, setKind] = useState(row?.kind ?? activation?.seed.kind ?? 'watcher');
  const [name, setName] = useState(definition?.name ?? row?.automation?.name ?? '');
  const suggestedProject = profile.rootProjectId ?? profile.preferences.projectId ?? personalProjectId;
  const [project, setProject] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [prompt, setPrompt] = useState(definition?.kind === 'ritual' ? definition.prompt : '');
  const [config, setConfig] = useState<WatchConfig>(
    (definition?.kind === 'watcher' ? definition.watchConfig : undefined) ?? { version: 1, releases: [], pulls: [] });
  const [cron, setCron] = useState(original?.triggerType === 'schedule' ? original.cron : presets[0][0]);
  const [preset, setPreset] = useState(presets.some(([value]) => value === cron) ? cron : 'custom');
  const zone = browserTimezone;
  const [timezone, setTimezone] = useState(original?.triggerType === 'schedule' ? original.timezone : zone);
  const [once, setOnce] = useState(original?.triggerType === 'once');
  const [date, setDate] = useState(localDateTime(original?.triggerType === 'once' ? original.runAt : undefined));
  const selectedProject = row?.projectId ?? (kind === 'ritual' && profile.rootProjectId ? profile.rootProjectId
    : project || suggestedProject || '');
  const [validation, setValidation] = useState('');
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  const targetEditor = useRef<WatchTargetEditorHandle>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (voiceInputActive) return;
    setValidation('');
    const unchangedOnce = original?.triggerType === 'once' && date === localDateTime(original.runAt);
    const trigger = routineTrigger.safeParse(once
      ? { triggerType: 'once', runAt: unchangedOnce ? original.runAt : new Date(date).getTime() }
      : { triggerType: 'schedule', cron, timezone: timezone.trim() });
    if (!trigger.success) {
      setValidation(t('routineScheduleInvalid'));
      return;
    }
    const changed = JSON.stringify(trigger.data) !== JSON.stringify(original);
    if (changed && trigger.data.triggerType === 'once' && trigger.data.runAt <= Date.now()) {
      setValidation(t('futureRunDate'));
      return;
    }
    const common = { name, trigger: trigger.data };
    if (kind === 'legacy' && row) {
      const input = routineInputs.update(row, '', common, changed);
      if (!assistantsRpc.routineUpdate.input.shape.patch.safeParse(input.patch).success) {
        setValidation(t('routineNameInvalid'));
        return;
      }
      void action.run(input, id => rpc.call('routineUpdate', { ...input, requestId: id }), onClose);
      return;
    }
    let effectiveConfig = config;
    if (kind === 'watcher') {
      const committed = targetEditor.current?.commitPending();
      if (committed && !committed.ok) return;
      if (committed?.ok) effectiveConfig = committed.config;
    }
    const spec = routineSpec.safeParse({ ...common, kind, projectId: selectedProject, enabled,
      ...(kind === 'watcher' ? { watchConfig: effectiveConfig } : { prompt }) });
    if (!spec.success) {
      setValidation(spec.error.issues.some(issue => issue.path[0] === 'watchConfig') ? t('watchTargetRequired')
        : t('routineFieldsInvalid'));
      return;
    }
    if (activation) {
      const { assistantId, seedId, revision } = activation;
      const input = { assistantId, seedId, expectedRevision: revision, spec: spec.data };
      void action.run(input, requestId => rpc.call('routineSeedActivate', { ...input, requestId }), onClose);
    } else if (row) {
      const input = routineInputs.update(row, '', spec.data, changed);
      void action.run(input, id => rpc.call('routineUpdate', { ...input, requestId: id }), onClose);
    } else {
      void action.run(spec.data, id => rpc.call('routineCreate', routineInputs.create(profile.id, id, spec.data)), onClose);
    }
  }

  const title = activation ? t('activateRoutine') : row ? t('editRoutineHeading') : t('newRoutine');
  return <form className="assistants-routine-form" onSubmit={submit} aria-label={title}>
    <fieldset disabled={action.busy}>
      {!row && !activation && <label className="assistants-field">{t('type')}
        <select className="assistants-control" value={kind} onChange={event => setKind(event.target.value === 'ritual' ? 'ritual' : 'watcher')}>
          <option value="watcher">{t(kinds.watcher)}</option><option value="ritual">{t(kinds.ritual)}</option>
        </select>
      </label>}
      <label className="assistants-field">{t('name')}
        <input className="assistants-control" required maxLength={200} value={name} onChange={event => setName(event.target.value)} />
      </label>
      {!row && <label className="assistants-field">{t('project')}
        <select className="assistants-control" required value={selectedProject} disabled={kind === 'ritual' && !!profile.rootProjectId}
          onChange={event => setProject(event.target.value)}>
          <option value="">{t('chooseProject')}</option>
          {selectedProject && !projects.some(item => item.id === selectedProject) &&
            <option value={selectedProject}>{selectedProject}</option>}
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      {kind === 'ritual' && !profile.threadId &&
        <p className="assistants-hint">{t('ritualScheduleAfterFirstChat')}</p>}
      {kind === 'ritual' && <label className="assistants-field">{t('ritualPrompt')}
        <VoiceInputTextarea className="assistants-control" required rows={5} maxLength={3500} value={prompt}
          onValueChange={setPrompt} onVoiceInputActiveChange={setVoiceInputActive} />
      </label>}
      <label className="assistants-field">{t('schedule')}
        <select className="assistants-control" value={once ? 'once' : preset} onChange={event => {
          const value = event.target.value;
          setOnce(value === 'once');
          if (value === 'once') return;
          setPreset(value);
          if (value !== 'custom') setCron(value);
        }}>
          {presets.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
          <option value="custom">{t('customCron')}</option><option value="once">{t('once')}</option>
        </select>
      </label>
      {once ? <label className="assistants-field">{t('dateAndTimeInZone', { timezone: zone })}
        <input className="assistants-control" type="datetime-local" required value={date} onChange={event => setDate(event.target.value)} />
      </label> : <div className="assistants-routine-schedule">
        {preset === 'custom' && <label className="assistants-field">Cron
          <input className="assistants-control" required maxLength={100} value={cron} onChange={event => setCron(event.target.value)} />
        </label>}
        <label className="assistants-field">{t('timezone')}
          <TimezoneSelect value={timezone} onChange={setTimezone} />
        </label>
      </div>}
      {!row && <label className="assistants-routine-check">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> {t('enableSchedule')}
      </label>}
      {kind === 'watcher' && <div className="assistants-watch-section">
        <h4>{t('githubTargets')}</h4>
        <p className="assistants-hint">{t('watcherVsRitualHint')}</p>
        <WatchTargetEditor ref={targetEditor} config={config} disabled={action.busy} onChange={setConfig} />
      </div>}
    </fieldset>
    {(validation || action.error) && <p role="alert" className="assistants-error">{validation || action.error}</p>}
    <div className="assistants-actions">
      <button className="assistants-button assistants-primary" disabled={action.busy || voiceInputActive} type="submit">
        {activation ? title : row ? t('save') : t('createRoutine')}
      </button>
      <button className="assistants-button" type="button" disabled={action.busy} onClick={onClose}>{t('cancel')}</button>
    </div>
  </form>;
}

function RoutineHistory({ row, timezone }: { row: RoutineView; timezone: string }) {
  const { t, rpcMessage } = useLocale();
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineHistory', input: routineInputs.history(row, cursor) });
  useVisiblePolling({ enabled: cursor === null, interval: 15_000, refreshKey: row.routineId, immediate: false, read: query.refetch });
  const page = query.data?.ok ? query.data.data : undefined;
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('runHistoryLoadFailed') : '';
  return <div className="assistants-watch-section">
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void query.refetch()}>{t('retry')}</button>
    </div>}
    {!page && !error && <p role="status">{t('loadingRuns')}</p>}
    {page && (page.runs.length ? <RunTable runs={page.runs} timezone={timezone} /> : <p>{t('noRunsYetPeriod')}</p>)}
    <div className="assistants-actions">
      {cursors.length > 1 && <button type="button" className="assistants-button"
        onClick={() => setCursors(items => items.slice(0, -1))}>{t('back')}</button>}
      {page?.nextCursor && <button type="button" className="assistants-button"
        onClick={() => setCursors(items => [...items, page.nextCursor])}>{t('nextPage')}</button>}
    </div>
  </div>;
}

type ReconcileField = 'name' | 'trigger' | 'enabled' | 'prompt';
type ReconcileDraft = { action: 'accept_external' | 'restore_local' | 'detach_local' | 'sync'; field?: ReconcileField };

function fieldText(value: unknown, locale: Parameters<typeof watchSchedule>[1]) {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'object' && value && 'triggerType' in (value as WatchTrigger))
    return watchSchedule(value as WatchTrigger, locale);
  return String(value);
}

function RoutineConflict({ row, profile, onChange }: { row: RoutineView; profile: AssistantProfile; onChange(): void }) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [draft, setDraft] = useState<ReconcileDraft>();
  const [expanded, setExpanded] = useState(false);
  const check = row.check;
  const spec = row.spec;
  const automation = row.automation;
  const recipientUnconfirmed = row.health === 'UNBOUND' || row.health === 'NO_THREAD' || !profile.threadId;
  const promptVisible = row.kind === 'ritual' && check?.externalPrompt !== undefined && !recipientUnconfirmed;
  const fields: { field: ReconcileField; saved: string; active: string }[] = [
    { field: 'name', saved: spec?.name ?? '—', active: automation?.name ?? '—' },
    { field: 'trigger', saved: spec?.trigger ? watchSchedule(spec.trigger, locale) : '—',
      active: automation?.trigger ? watchSchedule(automation.trigger, locale) : '—' },
    { field: 'enabled', saved: spec ? String(spec.enabled) : '—', active: check?.externalEnabled == null ? '—' : String(check.externalEnabled) },
    ...(promptVisible ? [{ field: 'prompt' as const, saved: spec?.kind === 'ritual' ? spec.prompt : '—', active: check!.externalPrompt! }] : []),
  ];
  const changed = new Set(check?.changedFields ?? []);
  const version = check?.externalVersion;
  const conflict = check?.configAligned === 'conflict' || row.health === 'CONFLICT';
  const reason = routineConflictReason(row.health);

  async function confirmDraft() {
    if (!draft || !version || action.busy) return;
    const reconcileAction = draft.action;
    const field = draft.field;
    if (reconcileAction === 'sync') {
      const synced = await action.run(['sync', row.revision, version], id => rpc.call('routineSyncExecution', routineInputs.syncExecution(row, id)),
        () => setDraft(undefined));
      if (synced && !synced.ok && synced.code === 'CONFLICT') setDraft(undefined);
      return;
    }
    const response = await action.run(['reconcile', reconcileAction, field, row.revision, version], id =>
      rpc.call('routineReconcile', routineInputs.reconcile(row, id, reconcileAction, version, field)),
      () => setDraft(undefined));
    if (response && !response.ok && response.code === 'CONFLICT') setDraft(undefined);
  }

  if (!check && !conflict && !reason) return null;
  return <section className="assistants-routine-diff" aria-label={t('savedInPals')}>
    {check && <p className="assistants-hint">
      {check.checkedAt != null ? t('checkedAtLabel', { time: watchTime(check.checkedAt, 'UTC', locale) }) : t('noData')}
      {' · '}{checkDepthLabel(check.checkDepth, locale)}
      {check.configAligned === 'conflict' ? ' · ' + t('bindingMismatch') : ''}
    </p>}
    {reason && <p role="alert">{t(reason)}</p>}
    {check?.configAligned === 'conflict' && changed.size === 0 && <p>{t('bindingMismatch')}</p>}
    {check?.executionDrift === true && <p>{t('executionDriftSeparate')}</p>}
    {fields.map(item => {
      const long = item.field === 'prompt' && (item.saved.length > 240 || item.active.length > 240);
      const saved = long && !expanded ? item.saved.slice(0, 240) : item.saved;
      const active = long && !expanded ? item.active.slice(0, 240) : item.active;
      return <div className="assistants-routine-diff-field" key={item.field} data-changed={changed.has(item.field)}>
        <strong>{item.field === 'name' ? t('name') : item.field === 'trigger' ? t('schedule') : item.field === 'enabled' ? t('active') : t('prompt')}</strong>
        <span>{changed.has(item.field) ? t('fieldChanged') : t('fieldUnchanged')}</span>
        <p><small>{t('savedInPals')}</small> {saved}</p>
        <p><small>{t('activeInAutomations')}</small> {active}</p>
        {conflict && version && changed.has(item.field) && !profile.archived && <>
          <button type="button" className="assistants-button" disabled={action.busy}
            onClick={() => setDraft({ action: 'accept_external', field: item.field })}>{t('useAutomationsValue')}</button>
          <button type="button" className="assistants-button" disabled={action.busy || (item.field === 'prompt' && !promptVisible)}
            onClick={() => setDraft({ action: 'restore_local', field: item.field })}>{t('restorePalsValue')}</button>
        </>}
        {long && <button type="button" className="assistants-button assistants-quiet" onClick={() => setExpanded(open => !open)}>
          {expanded ? t('hideFullText') : t('showFullText')}</button>}
      </div>;
    })}
    <div className="assistants-actions">
      {row.actions.includes('sync') && version && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => setDraft({ action: 'sync' })}>{t('syncExecutionSettings')}</button>}
      {conflict && version && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => setDraft({ action: 'detach_local' })}>{t('unlinkFromPals')}</button>}
    </div>
    {check && <p>{t('latestOutcome')}: {lastOutcomeLabel(check.lastOutcome, locale)} · {lastTickLabel(check.lastTick, locale)}</p>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
    <Dialog open={!!draft} onOpenChange={open => { if (!open && !action.busy) setDraft(undefined); }}>
      <DialogContent className="assistants-overlay-tokens">
        <DialogTitle>{draft?.action === 'accept_external' ? t('useAutomationsValue')
          : draft?.action === 'restore_local' ? t('restorePalsValue')
          : draft?.action === 'sync' ? t('syncExecutionSettings') : t('unlinkFromPals')}</DialogTitle>
        {draft?.action === 'accept_external' && <p>{t('confirmAcceptExternal')}</p>}
        {draft?.action === 'restore_local' && <p>{t('confirmRestoreLocal')}
          {draft.field === 'enabled' && spec?.enabled === true ? ' ' + t('restoreEnableWarning') : ''}</p>}
        {draft?.action === 'sync' && <p>{t('confirmSyncExecution')}</p>}
        {draft?.action === 'detach_local' && <p>{t('confirmUnlink')}</p>}
        {draft?.field && <>
          <p>{t('savedInPals')}: {fieldText(draft.field === 'name' ? spec?.name : draft.field === 'trigger' ? spec?.trigger
            : draft.field === 'enabled' ? spec?.enabled : spec?.kind === 'ritual' ? spec.prompt : undefined, locale)}</p>
          <p>{t('activeInAutomations')}: {fieldText(draft.field === 'name' ? automation?.name : draft.field === 'trigger' ? automation?.trigger
            : draft.field === 'enabled' ? check?.externalEnabled : check?.externalPrompt, locale)}</p>
        </>}
        <div className="assistants-actions">
          <button type="button" className="assistants-button assistants-quiet" disabled={action.busy} onClick={() => setDraft(undefined)}>{t('cancel')}</button>
          <button type="button" className="assistants-button assistants-primary" disabled={action.busy || !version}
            onClick={() => void confirmDraft()}>{t('confirm')}</button>
        </div>
      </DialogContent>
    </Dialog>
  </section>;
}

function RoutineCard({ row, profile, projects, onOpenRoot, onChange, selected }: {
  row: RoutineView; profile: AssistantProfile; projects: Projects;
  onOpenRoot(): void; onChange(): void; selected?: boolean;
}) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [editing, setEditing] = useState<RoutineView>();
  const [history, setHistory] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [run, setRun] = useState<RpcData<'routineRunNow'>['run']>();
  const [dryId, setDryId] = useState<string>();
  const [dry, setDry] = useState<RpcData<'routineDryGet'>>();
  const [dryPollError, setDryPollError] = useState(false);
  const reportId = useId();
  const name = row.automation?.name ?? row.spec?.name ?? t(kinds[row.kind]);
  const trigger: WatchTrigger | undefined = row.automation?.trigger ?? row.spec?.trigger;
  const timezone = trigger?.triggerType === 'schedule' ? trigger.timezone : browserTimezone;
  const target = row.projectId && row.automationId ? { projectId: row.projectId, automationId: row.automationId } : null;
  const enabled = row.automation?.enabled ?? row.spec?.enabled;
  const has = (item: RoutineView['actions'][number]) => row.actions.includes(item);
  const state = row.health === 'ROUTINE_UNCERTAIN' ? routineStatusLabel('uncertain', locale) : row.health ? routineStatusLabel('failed', locale)
    : row.state === 'ready' && !enabled ? t('paused') : routineStatusLabel(row.state, locale);

  useVisiblePolling({
    enabled: !!dryId && dry?.state === 'running', interval: 1000, refreshKey: dryId ?? '',
    async read(signal) {
      if (!dryId) return;
      try {
        const response = await rpc.call('routineDryGet', routineInputs.dryGet(row, dryId));
        if (signal.aborted) return;
        setDryPollError(false);
        setDry(response.ok ? response.data : { ...response, state: 'failed' });
      } catch {
        if (!signal.aborted) setDryPollError(true);
      }
    },
  });

  const detail = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineGet',
    input: routineInputs.get(profile.id, row.routineId), enabled: selected === true });
  const live = detail.data?.ok && detail.data.data.routineId === row.routineId ? detail.data.data : row;
  const card = useRef<HTMLElement>(null);
  const refreshCard = () => { onChange(); void detail.refetch(); };
  useEffect(() => {
    if (selected) card.current?.focus();
  }, [selected, row.routineId]);

  return <article ref={card} tabIndex={selected ? -1 : undefined} data-routine-id={row.routineId}
    className="assistants-watch-section assistants-routine-card" data-selected={selected || undefined}>
    <div className="assistants-routine-heading">
      <h3><span className="assistants-status-dot" data-tone={row.health || row.state === 'failed' || row.state === 'uncertain' ? 'error' : !enabled ? 'paused' : row.state === 'ready' ? 'ready' : 'muted'} aria-hidden="true" />{profile.name} · {name}</h3><span className="assistants-hint">{t(kinds[row.kind])} · {state}</span>
    </div>
    <RoutineConflict row={live} profile={profile} onChange={refreshCard} />
    <dl className="assistants-watch-meta">
      <div><dt>{t('schedule')}</dt><dd>{trigger ? watchSchedule(trigger, locale) : t('unlinked')}</dd></div>
      {row.projectId && <div><dt>{t('project')}</dt><dd>{projects.find(p => p.id === row.projectId)?.name ?? row.projectId}</dd></div>}
      {row.automation?.nextRunAt != null && <div><dt>{t('nextRun')}</dt><dd>{watchTime(row.automation.nextRunAt, timezone, locale)}</dd></div>}
      <div><dt>{t('latestOutcome')}</dt><dd>{row.automation?.lastRunStatus ? t(runStatuses[row.automation.lastRunStatus]) : t('noRunsYet')}</dd></div>
    </dl>
    {row.health && <p className="assistants-hint">{row.health === 'INVALID_AUTOMATION' && row.state === 'waiting_root'
      ? t('oneOffRunDateExpired') : routineHealthLabel(row.health, locale)}</p>}
    {row.state === 'waiting_root' && <p className="assistants-hint">{profile.threadId
      ? t('ritualWaitingForSettings') : t('openChatForRitualSchedule')}</p>}
    {run && <p role="status">{t('manualRunOutcome', { outcome: runOutcome(run, locale) })}</p>}
    {action.error && <p className="assistants-error" role="alert">{action.error}</p>}
    <div className="assistants-actions">
      {!profile.archived && has('run') && <button type="button" className="assistants-button assistants-primary" disabled={action.busy}
        onClick={() => void action.run(['run', row.revision], id => rpc.call('routineRunNow', routineInputs.runNow(row, id)),
          value => setRun(value.run))}>{t('runNow')}</button>}
      {has('set_enabled') && (!profile.archived || enabled) && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => void action.run(['enabled', row.revision, !enabled], id =>
          rpc.call('routineSetEnabled', routineInputs.setEnabled(row, id, !enabled)))}>{enabled ? t('pauseAction') : t('resumeAction')}</button>}
      {!profile.archived && has('retry') && (row.health === 'ROUTINE_UNCERTAIN' || row.state === 'failed' || row.state === 'uncertain') &&
        <button type="button" className="assistants-button" disabled={action.busy}
          onClick={() => void action.run(['retry', row.revision, row.pendingRequestId], id =>
            rpc.call('routineRetry', routineInputs.retry(row, id)))}>{row.pendingRequestId ? t('verifyOperation') : t('retrySetup')}</button>}
      <Popover>
        <PopoverTrigger asChild><button type="button" className="assistants-button assistants-quiet" aria-label={t('moreActions')}>…</button></PopoverTrigger>
        <PopoverContent className="assistants-routine-menu assistants-overlay-tokens" mobileTitle={t('moreActions')}>
          {has('open_root') && <button type="button" className="assistants-button assistants-quiet" onClick={onOpenRoot}>
            {profile.threadId ? t('openChat') : t('openFirstChat')}</button>}
          {!profile.archived && has('update') && <button type="button" className="assistants-button assistants-quiet" disabled={action.busy || !!editing}
            onClick={() => setEditing(row)}>{t('editAction')}</button>}
          {!profile.archived && has('dry_run') && <button type="button" className="assistants-button assistants-quiet"
            disabled={action.busy || dry?.state === 'running'} onClick={() => void action.run(['dry', row.revision],
              id => rpc.call('routineDryStart', routineInputs.dryStart(row, id)), value => {
                setDryId(value.jobId); setDryPollError(false); setDry({ state: 'running' });
              })}>{t('dryRun')}</button>}
          {!profile.archived && has('retry') && !(row.health === 'ROUTINE_UNCERTAIN' || row.state === 'failed' || row.state === 'uncertain') &&
            <button type="button" className="assistants-button assistants-quiet" disabled={action.busy}
              onClick={() => void action.run(['retry', row.revision, row.pendingRequestId], id =>
                rpc.call('routineRetry', routineInputs.retry(row, id)))}>{row.pendingRequestId ? t('verifyOperation') : t('retrySetup')}</button>}
          {!profile.archived && has('sync') && <button type="button" className="assistants-button assistants-quiet" disabled={action.busy}
            onClick={() => void action.run(['sync', row.revision], id =>
              rpc.call('routineSyncExecution', routineInputs.syncExecution(row, id)))}>{t('syncExecution')}</button>}
          {has('detach') && target && row.health !== 'CONFLICT' && live.check?.configAligned !== 'conflict' &&
            <button type="button" className="assistants-button assistants-quiet" disabled={action.busy}
            onClick={() => void action.run(['detach', row.revision], id => rpc.call('routineDetach', routineInputs.detach(row, id)))}>{t('unlink')}</button>}
          {target && <AutomationLink target={target} />}
          {has('delete') && <button type="button" className="assistants-button assistants-quiet assistants-danger" disabled={action.busy || confirm}
            onClick={() => setConfirm(true)}>{t('delete')}</button>}
        </PopoverContent>
      </Popover>
    </div>
    {confirm && <div className="assistants-confirm" role="group" aria-label={t('routineDeletion')}>
      <p>{target ? t('deleteRoutineWithAutomation', { name }) : t('deleteRoutineNamed', { name })}</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button" disabled={action.busy} onClick={() => setConfirm(false)}>{t('cancel')}</button>
        <button type="button" className="assistants-button assistants-danger" disabled={action.busy}
          onClick={() => void action.run(['delete', row.revision], id => rpc.call('routineDelete', routineInputs.delete(row, id)),
            () => setConfirm(false))}>{t('deleteRoutine')}</button>
      </div>
    </div>}
    {editing && !profile.archived && <RoutineForm profile={profile} projects={projects} personalProjectId={null} row={editing}
      onChange={onChange} onClose={() => setEditing(undefined)} />}
    <DryRunReport id={reportId} timezone={timezone}
      dry={dry?.state === 'running' ? { ...dry, pollError: dryPollError } : dry} />
    {target && <details open={history} onToggle={event => setHistory(event.currentTarget.open)}>
      <summary>{t('runHistory')}</summary>
      {history && <RoutineHistory row={row} timezone={timezone} />}
    </details>}
  </article>;
}

function AttachRoutine({ profile, projects, routines, onChange, onClose }: {
  profile: AssistantProfile; projects: Projects; routines: RoutineView[];
  onChange(): void; onClose(): void;
}) {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const [project, setProject] = useState('');
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineCandidates',
    input: routineInputs.candidates(profile.id, project) });
  const action = useRoutineAction(onChange);
  const found = query.data?.ok ? query.data.data : undefined;
  const candidates = found?.items.filter(({ target }) =>
    !routines.some(row => row.projectId === target.projectId && row.automationId === target.automationId));
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('automationsLoadFailed') : '';
  return <section className="assistants-watch-section assistants-routine-card">
    <h3>{t('linkAutomation')}</h3>
    <label className="assistants-field">{t('automationProject')}
      <select className="assistants-control" value={project} disabled={action.busy} onChange={event => setProject(event.target.value)}>
        <option value="">{t('automationsMatchingChat')}</option>
        {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {query.isLoading && <p role="status">{t('searchingAutomations')}</p>}
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button className="assistants-button" type="button" onClick={() => void query.refetch()}>{t('retrySearch')}</button>
    </div>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
    {found?.partial && <p className="assistants-hint">{t('partialResults')}</p>}
    {candidates && !candidates.length && <p>{t('noMatchingAutomations')}</p>}
    <ul className="assistants-watch-candidates">{candidates?.map(({ target, name, enabled }) =>
      <li key={target.projectId + '/' + target.automationId}>
        <span>{name} · {enabled ? t('automationEnabled') : t('paused')}</span>
        <button type="button" className="assistants-button" disabled={action.busy}
          onClick={() => void action.run(target, id => rpc.call('routineAttach', routineInputs.attach(profile.id, id, target)), onClose)}>
          {t('link')}
        </button>
      </li>)}</ul>
    <button type="button" className="assistants-button" disabled={action.busy} onClick={onClose}>{t('cancel')}</button>
  </section>;
}

function EditSeed({ row, onClose, onChange }: {
  row: RoutineSeedView; onClose(): void; onChange(): void;
}) {
  const { t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [seed, setSeed] = useState(row.seed);
  const [error, setError] = useState('');
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  function save(event: FormEvent) {
    event.preventDefault();
    if (voiceInputActive) return;
    const parsed = routineSeed.safeParse(seed);
    if (!parsed.success) { setError(t('routineSeedInvalid')); return; }
    setError('');
    const input = { assistantId: row.assistantId, seedId: row.seedId, expectedRevision: row.revision, seed: parsed.data };
    void action.run(input, () => rpc.call('routineSeedEdit', input), onClose);
  }
  return <form className="assistants-routine-form" aria-label={t('editRoutineSeed')} onSubmit={save}>
    <VoiceInputGuardProvider onActiveChange={setVoiceInputActive}>
    <fieldset disabled={action.busy}><RoutineSeedFields seed={seed} disabled={action.busy} onChange={setSeed} /></fieldset>
    {(error || action.error) && <p role="alert" className="assistants-error">{error || action.error}</p>}
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary" disabled={action.busy || voiceInputActive}>{t('saveRoutineSeed')}</button>
      <button type="button" className="assistants-button" disabled={action.busy} onClick={onClose}>{t('cancel')}</button>
    </div>
    </VoiceInputGuardProvider>
  </form>;
}

function SeedCard({ row, disabled, onChange, onOpen }: {
  row: RoutineSeedView; disabled: boolean; onChange(): void; onOpen(mode: 'edit' | 'activate'): void;
}) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [confirming, setConfirming] = useState(false);
  const input = { assistantId: row.assistantId, seedId: row.seedId, expectedRevision: row.revision };
  return <article className="assistants-watch-section assistants-routine-card">
    <h4>{row.seed.name}</h4>
    <p className="assistants-hint">{t(seedKindKeys[row.seed.kind])} · {seedScheduleLabel(row.seed, locale)}</p>
    {!disabled && <div className="assistants-actions">
      <button type="button" className="assistants-button assistants-primary" onClick={() => onOpen('activate')}>{t('activateRoutine')}</button>
      <button type="button" className="assistants-button" onClick={() => onOpen('edit')}>{t('editAction')}</button>
      <button type="button" className="assistants-button assistants-quiet assistants-danger"
        disabled={action.busy} onClick={() => setConfirming(true)}>{t('delete')}</button>
    </div>}
    {!disabled && confirming && <div className="assistants-confirm">
      <p>{t('confirmDeleteSeed', { name: row.seed.name })}</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-danger" disabled={action.busy}
          onClick={() => void action.run(input, () => rpc.call('routineSeedDelete', input),
            () => setConfirming(false))}>{t('deleteRoutineSeed')}</button>
        <button type="button" className="assistants-button" disabled={action.busy} onClick={() => setConfirming(false)}>{t('cancel')}</button>
      </div>
    </div>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
  </article>;
}

function RoutineSeedsPanel({ profile, projects, personalProjectId, onChange }: {
  profile: AssistantProfile; projects: Projects; personalProjectId: string | null; onChange(): void;
}) {
  const { t, rpcMessage } = useLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineSeedList',
    input: { assistantId: profile.id } });
  const [form, setForm] = useState<{ row: RoutineSeedView; mode: 'edit' | 'activate' }>();
  const rows = query.data?.ok ? query.data.data : [];
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('routineSeedsLoadFailed') : '';
  const refresh = () => { void query.refetch(); onChange(); };
  if (!rows.length && !form && !error) return null;
  return <section className="assistants-template-section">
    <h3>{t('templateRoutineSeeds')}</h3>
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" onClick={refresh}>{t('retry')}</button>
    </div>}
    {rows.filter(row => row.seedId !== form?.row.seedId).map(row => <SeedCard key={row.seedId} row={row}
      disabled={profile.archived || !!form} onChange={refresh} onOpen={mode => setForm({ row, mode })} />)}
    {!profile.archived && form && (form.mode === 'edit'
      ? <EditSeed key={form.row.seedId} row={form.row} onChange={refresh} onClose={() => setForm(undefined)} />
      : <RoutineForm key={form.row.seedId} profile={profile} projects={projects} personalProjectId={personalProjectId}
        activation={form.row} onChange={refresh} onClose={() => setForm(undefined)} />)}
  </section>;
}

export function RoutinesPanel({ profile, routineId, onOpenRoot, onBackToList }: {
  profile: AssistantProfile; routineId?: string; onOpenRoot(): void; onBackToList?(): void;
}) {
  const { t, rpcMessage } = useLocale();
  const [form, setForm] = useState<'create' | 'attach'>();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineList', input: routineInputs.list(profile.id) });
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {}, enabled: !profile.archived });
  const routines = list.data?.ok ? list.data.data : undefined;
  const projects = catalog.data?.projects ?? [];
  const refresh = useCallback(() => { void list.refetch(); }, [list.refetch]);
  useVisiblePolling({ enabled: true, interval: 15_000, refreshKey: profile.id, immediate: false, read: list.refetch });
  const error = list.data?.ok === false ? rpcMessage(list.data) : list.error ? t('routinesLoadFailed') : '';
  return <div className="assistants-main-scroll">
    <div className="assistants-watch assistants-routines">
      <p className="assistants-hint">{t('watcherVsRitualHint')}</p>
      {!profile.archived && <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-primary" disabled={!!form} onClick={() => setForm('create')}>{t('newRoutine')}</button>
        <button type="button" className="assistants-button" disabled={!profile.threadId || !!form || !routines}
          onClick={() => setForm('attach')}>{t('linkAutomation')}</button>
      </div>}
      {!profile.archived && !profile.threadId && <p className="assistants-hint">{t('openChatToLinkAutomation')}</p>}
      {catalog.error && <div className="assistants-actions">
        <p role="alert" className="assistants-error">{t('projectsLoadFailed')}</p>
        <button type="button" className="assistants-button" onClick={() => void catalog.refetch()}>{t('retryLoad')}</button>
      </div>}
      {!profile.archived && form === 'create' && <RoutineForm profile={profile} projects={projects}
        personalProjectId={catalog.data?.personalProjectId ?? null} onClose={() => setForm(undefined)} onChange={refresh} />}
      {!profile.archived && form === 'attach' && <AttachRoutine profile={profile} projects={projects} routines={routines ?? []}
        onClose={() => setForm(undefined)} onChange={refresh} />}
      <RoutineSeedsPanel profile={profile} projects={projects} personalProjectId={catalog.data?.personalProjectId ?? null}
        onChange={refresh} />
      {error && <div className="assistants-actions">
        <p role="alert" className="assistants-error">{error}</p>
        <button type="button" className="assistants-button" disabled={list.isFetching} onClick={refresh}>{t('retry')}</button>
      </div>}
      {!routines && !error && <p role="status">{t('loadingRoutines')}</p>}
      {!form && routines?.length === 0 && <p className="assistants-hint">{t('noPalRoutines')}</p>}
      {routineId && routines && !routines.some(row => row.routineId === routineId) && <div role="alert">
        <p>{t('routineUnavailable')}</p>
        <button type="button" className="assistants-button" onClick={onBackToList}>{t('routineBackToList')}</button>
      </div>}
      {routines?.filter(row => !routineId || row.routineId === routineId)
        .map(row => <RoutineCard key={row.routineId} row={row} profile={profile} projects={projects}
        onOpenRoot={onOpenRoot} onChange={refresh} selected={routineId === row.routineId} />)}
    </div>
  </div>;
}
