import { useCallback, useId, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import {
  assistantsRpc, routineSeed, routineSpec, routineTrigger, type AssistantProfile, type Result, type RoutineSpec,
  type RoutineSeedView, type RoutineView, type RpcData, type WatchConfig, type WatchTrigger,
} from '../rpc.ts';
import { localDateTime, routineInputs, routineStatusLabels, runOutcome, watchSchedule, watchTime } from '../ui-logic.ts';
import { useVisiblePolling } from '../use-visible-polling.ts';
import { AutomationLink, DryRunReport, RunTable, WatchPanel } from './WatchPanel.tsx';
import { WatchTargetEditor } from './WatchTargets.tsx';
import { RoutineSeedFields, seedKindLabel, seedScheduleLabel } from './RoutineSeedFields.tsx';

const kinds = { watcher: 'Наблюдатель', ritual: 'Ритуал', legacy: 'Унаследовано' };
const runStatuses = { running: 'Выполняется', succeeded: 'Завершён', failed: 'Ошибка', skipped: 'Пропущен' };
const presets = [
  ['0 9 * * *', 'Ежедневно в 09:00'], ['0 9 * * MON-FRI', 'По будням в 09:00'],
  ['0 * * * *', 'Каждый час'],
] as const;
type Projects = { id: string; name: string }[];

export function useRoutineAction(onChange: () => void) {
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
        setError(response.message);
        if (!['ROUTINE_UNCERTAIN', 'BUSY', 'CONFLICT', 'TARGET_CHANGED'].includes(response.code)) requests.current.delete(key);
      }
    } catch {
      setError('Не удалось подтвердить операцию. Повторите запрос.');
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
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const [timezone, setTimezone] = useState(original?.triggerType === 'schedule' ? original.timezone : zone);
  const [once, setOnce] = useState(original?.triggerType === 'once');
  const [date, setDate] = useState(localDateTime(original?.triggerType === 'once' ? original.runAt : undefined));
  const selectedProject = row?.projectId ?? (kind === 'ritual' && profile.rootProjectId ? profile.rootProjectId
    : project || suggestedProject || '');
  const [validation, setValidation] = useState('');

  function submit(event: FormEvent) {
    event.preventDefault();
    setValidation('');
    const unchangedOnce = original?.triggerType === 'once' && date === localDateTime(original.runAt);
    const trigger = routineTrigger.safeParse(once
      ? { triggerType: 'once', runAt: unchangedOnce ? original.runAt : new Date(date).getTime() }
      : { triggerType: 'schedule', cron, timezone: timezone.trim() });
    if (!trigger.success) {
      setValidation('Проверьте дату запуска или cron из пяти полей и часовой пояс IANA.');
      return;
    }
    const changed = JSON.stringify(trigger.data) !== JSON.stringify(original);
    if (changed && trigger.data.triggerType === 'once' && trigger.data.runAt <= Date.now()) {
      setValidation('Укажите будущую дату запуска.');
      return;
    }
    const common = { name, trigger: trigger.data };
    if (kind === 'legacy' && row) {
      const input = routineInputs.update(row, '', common, changed);
      if (!assistantsRpc.routineUpdate.input.shape.patch.safeParse(input.patch).success) {
        setValidation('Проверьте название рутины.');
        return;
      }
      void action.run(input, id => rpc.call('routineUpdate', { ...input, requestId: id }), onClose);
      return;
    }
    const spec = routineSpec.safeParse({ ...common, kind, projectId: selectedProject, enabled,
      ...(kind === 'watcher' ? { watchConfig: config } : { prompt }) });
    if (!spec.success) {
      setValidation(spec.error.issues.some(issue => issue.path[0] === 'watchConfig') ? 'Добавьте хотя бы одну корректную цель наблюдения.'
        : 'Проверьте название, проект и обязательные поля рутины.');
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

  const title = activation ? 'Активировать рутину' : row ? 'Редактирование рутины' : 'Новая рутина';
  return <form className="assistants-routine-form" onSubmit={submit} aria-label={title}>
    <fieldset disabled={action.busy}>
      {!row && !activation && <label className="assistants-field">Тип
        <select className="assistants-control" value={kind} onChange={event => setKind(event.target.value === 'ritual' ? 'ritual' : 'watcher')}>
          <option value="watcher">{kinds.watcher}</option><option value="ritual">{kinds.ritual}</option>
        </select>
      </label>}
      <label className="assistants-field">Название
        <input className="assistants-control" required maxLength={200} value={name} onChange={event => setName(event.target.value)} />
      </label>
      {!row && <label className="assistants-field">Проект
        <select className="assistants-control" required value={selectedProject} disabled={kind === 'ritual' && !!profile.rootProjectId}
          onChange={event => setProject(event.target.value)}>
          <option value="">Выберите проект</option>
          {selectedProject && !projects.some(item => item.id === selectedProject) &&
            <option value={selectedProject}>{selectedProject}</option>}
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      {kind === 'ritual' && !profile.threadId &&
        <p className="assistants-hint">Расписание появится после открытия первого чата и будет использовать его проект.</p>}
      {kind === 'ritual' && <label className="assistants-field">Промпт ритуала
        <textarea className="assistants-control" required rows={5} maxLength={3500} value={prompt}
          onChange={event => setPrompt(event.target.value)} />
      </label>}
      <label className="assistants-field">Расписание
        <select className="assistants-control" value={once ? 'once' : preset} onChange={event => {
          const value = event.target.value;
          setOnce(value === 'once');
          if (value === 'once') return;
          setPreset(value);
          if (value !== 'custom') setCron(value);
        }}>
          {presets.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          <option value="custom">Свой cron</option><option value="once">Один раз</option>
        </select>
      </label>
      {once ? <label className="assistants-field">Дата и время · {zone}
        <input className="assistants-control" type="datetime-local" required value={date} onChange={event => setDate(event.target.value)} />
      </label> : <div className="assistants-routine-schedule">
        {preset === 'custom' && <label className="assistants-field">Cron
          <input className="assistants-control" required maxLength={100} value={cron} onChange={event => setCron(event.target.value)} />
        </label>}
        <label className="assistants-field">Часовой пояс
          <input className="assistants-control" required maxLength={100} value={timezone} onChange={event => setTimezone(event.target.value)} />
        </label>
      </div>}
      {!row && <label className="assistants-routine-check">
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> Включить расписание
      </label>}
      {kind === 'watcher' && <div className="assistants-watch-section">
        <h4>Цели GitHub</h4>
        <WatchTargetEditor config={config} disabled={action.busy} onChange={setConfig} />
      </div>}
    </fieldset>
    {(validation || action.error) && <p role="alert" className="assistants-error">{validation || action.error}</p>}
    <div className="assistants-actions">
      <button className="assistants-button assistants-primary" disabled={action.busy} type="submit">
        {activation ? title : row ? 'Сохранить' : 'Создать рутину'}
      </button>
      <button className="assistants-button" type="button" disabled={action.busy} onClick={onClose}>Отмена</button>
    </div>
  </form>;
}

function RoutineHistory({ row, timezone }: { row: RoutineView; timezone: string }) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineHistory', input: routineInputs.history(row, cursor) });
  useVisiblePolling({ enabled: cursor === null, interval: 15_000, refreshKey: row.routineId, immediate: false, read: query.refetch });
  const page = query.data?.ok ? query.data.data : undefined;
  const error = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить историю.' : '';
  return <div className="assistants-watch-section">
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void query.refetch()}>Повторить</button>
    </div>}
    {!page && !error && <p role="status">Загрузка запусков…</p>}
    {page && (page.runs.length ? <RunTable runs={page.runs} timezone={timezone} /> : <p>Запусков пока нет.</p>)}
    <div className="assistants-actions">
      {cursors.length > 1 && <button type="button" className="assistants-button"
        onClick={() => setCursors(items => items.slice(0, -1))}>Назад</button>}
      {page?.nextCursor && <button type="button" className="assistants-button"
        onClick={() => setCursors(items => [...items, page.nextCursor])}>Следующая страница</button>}
    </div>
  </div>;
}

function RoutineCard({ row, profile, projects, onOpenRoot, onChange }: {
  row: RoutineView; profile: AssistantProfile; projects: Projects;
  onOpenRoot(): void; onChange(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [editing, setEditing] = useState<RoutineView>();
  const [history, setHistory] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [run, setRun] = useState<RpcData<'routineRunNow'>['run']>();
  const [dryId, setDryId] = useState<string>();
  const [dry, setDry] = useState<RpcData<'routineDryGet'>>();
  const [dryPollError, setDryPollError] = useState(false);
  const reportId = useId();
  const name = row.automation?.name ?? row.spec?.name ?? kinds[row.kind];
  const trigger: WatchTrigger | undefined = row.automation?.trigger ?? row.spec?.trigger;
  const timezone = trigger?.triggerType === 'schedule' ? trigger.timezone : 'UTC';
  const target = row.projectId && row.automationId ? { projectId: row.projectId, automationId: row.automationId } : null;
  const enabled = row.automation?.enabled ?? row.spec?.enabled;
  const has = (item: RoutineView['actions'][number]) => row.actions.includes(item);
  const state = row.health === 'ROUTINE_UNCERTAIN' ? routineStatusLabels.uncertain : row.health ? routineStatusLabels.failed
    : row.state === 'ready' && !enabled ? 'На паузе' : routineStatusLabels[row.state];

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

  return <article className="assistants-watch-section assistants-routine-card">
    <div className="assistants-routine-heading">
      <h3>{name}</h3><span className="assistants-hint">{kinds[row.kind]} · {state}</span>
    </div>
    <dl className="assistants-watch-meta">
      <div><dt>Расписание</dt><dd>{trigger ? watchSchedule(trigger) : 'Не привязано'}</dd></div>
      {row.projectId && <div><dt>Проект</dt><dd>{projects.find(p => p.id === row.projectId)?.name ?? row.projectId}</dd></div>}
      {row.automation?.nextRunAt != null && <div><dt>Следующий запуск</dt><dd>{watchTime(row.automation.nextRunAt, timezone)}</dd></div>}
      <div><dt>Последний исход</dt><dd>{row.automation?.lastRunStatus ? runStatuses[row.automation.lastRunStatus] : 'Пока нет запусков'}</dd></div>
    </dl>
    {row.health && <p className="assistants-hint">{row.health === 'INVALID_AUTOMATION' && row.state === 'waiting_root'
      ? 'Дата разового запуска истекла. Укажите новую дату.' : row.health}</p>}
    {row.state === 'waiting_root' && <p className="assistants-hint">{profile.threadId
      ? 'Ритуал ожидает параметры исполнения основного чата.' : 'Откройте первый чат, чтобы создать расписание ритуала.'}</p>}
    {run && <p role="status">Ручной запуск · {runOutcome(run)}</p>}
    {action.error && <p className="assistants-error" role="alert">{action.error}</p>}
    <div className="assistants-actions">
      {has('open_root') && <button type="button" className="assistants-button"
        onClick={onOpenRoot}>{profile.threadId ? 'Открыть чат' : 'Открыть первый чат'}</button>}
      {!profile.archived && has('update') && <button type="button" className="assistants-button" disabled={action.busy || !!editing}
        onClick={() => setEditing(row)}>Редактировать</button>}
      {has('set_enabled') && (!profile.archived || enabled) && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => void action.run(['enabled', row.revision, !enabled], id =>
          rpc.call('routineSetEnabled', routineInputs.setEnabled(row, id, !enabled)))}>{enabled ? 'На паузу' : 'Возобновить'}</button>}
      {!profile.archived && has('run') && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => void action.run(['run', row.revision], id => rpc.call('routineRunNow', routineInputs.runNow(row, id)),
          value => setRun(value.run))}>Запустить сейчас</button>}
      {!profile.archived && has('dry_run') && <button type="button" className="assistants-button"
        disabled={action.busy || dry?.state === 'running'} onClick={() => void action.run(['dry', row.revision],
          id => rpc.call('routineDryStart', routineInputs.dryStart(row, id)), value => {
            setDryId(value.jobId); setDryPollError(false); setDry({ state: 'running' });
          })}>Тестовый прогон</button>}
      {!profile.archived && has('retry') && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => void action.run(['retry', row.revision, row.pendingRequestId], id =>
          rpc.call('routineRetry', routineInputs.retry(row, id)))}>{row.pendingRequestId ? 'Сверить операцию' : 'Повторить настройку'}</button>}
      {has('detach') && target && <button type="button" className="assistants-button" disabled={action.busy}
        onClick={() => void action.run(['detach', row.revision], id => rpc.call('routineDetach', routineInputs.detach(row, id)))}>Отвязать</button>}
      {has('delete') && <button type="button" className="assistants-button assistants-danger" disabled={action.busy || confirm}
        onClick={() => setConfirm(true)}>Удалить</button>}
      {target && <AutomationLink target={target} />}
    </div>
    {confirm && <div className="assistants-confirm" role="group" aria-label="Подтверждение удаления рутины">
      <p>Удалить «{name}»{target ? ' и её Automation вместе с историей запусков' : ''}?</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button" disabled={action.busy} onClick={() => setConfirm(false)}>Отмена</button>
        <button type="button" className="assistants-button assistants-danger" disabled={action.busy}
          onClick={() => void action.run(['delete', row.revision], id => rpc.call('routineDelete', routineInputs.delete(row, id)),
            () => setConfirm(false))}>Удалить рутину</button>
      </div>
    </div>}
    {editing && !profile.archived && <RoutineForm profile={profile} projects={projects} personalProjectId={null} row={editing}
      onChange={onChange} onClose={() => setEditing(undefined)} />}
    <DryRunReport id={reportId} timezone={timezone}
      dry={dry?.state === 'running' ? { ...dry, pollError: dryPollError } : dry} />
    {target && <details open={history} onToggle={event => setHistory(event.currentTarget.open)}>
      <summary>История запусков</summary>
      {history && <RoutineHistory row={row} timezone={timezone} />}
    </details>}
    {row.legacyWatch && <details open={legacy} onToggle={event => setLegacy(event.currentTarget.open)}>
      <summary>Настройки прежнего bb Watch</summary>
      {legacy && <WatchPanel embedded id={profile.id} onBadgeChange={onChange} />}
    </details>}
  </article>;
}

function AttachRoutine({ profile, projects, routines, onChange, onClose }: {
  profile: AssistantProfile; projects: Projects; routines: RoutineView[];
  onChange(): void; onClose(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const [project, setProject] = useState('');
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'watchCandidates',
    input: routineInputs.candidates(profile.id, project) });
  const action = useRoutineAction(onChange);
  const found = query.data?.ok ? query.data.data : undefined;
  const candidates = found?.items.filter(({ target }) =>
    !routines.some(row => row.projectId === target.projectId && row.automationId === target.automationId));
  const error = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить Automation.' : '';
  return <section className="assistants-watch-section assistants-routine-card">
    <h3>Привязать Automation</h3>
    <label className="assistants-field">Проект Automation
      <select className="assistants-control" value={project} disabled={action.busy} onChange={event => setProject(event.target.value)}>
        <option value="">Подходящие для этого чата</option>
        {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {query.isLoading && <p role="status">Поиск Automation…</p>}
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button className="assistants-button" type="button" onClick={() => void query.refetch()}>Повторить поиск</button>
    </div>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
    {found?.partial && <p className="assistants-hint">Доступна часть результатов.</p>}
    {candidates && !candidates.length && <p>Подходящие Automation не найдены.</p>}
    <ul className="assistants-watch-candidates">{candidates?.map(({ target, name, enabled }) =>
      <li key={target.projectId + '/' + target.automationId}>
        <span>{name} · {enabled ? 'Включена' : 'На паузе'}</span>
        <button type="button" className="assistants-button" disabled={action.busy}
          onClick={() => void action.run(target, id => rpc.call('routineAttach', routineInputs.attach(profile.id, id, target)), onClose)}>
          Привязать
        </button>
      </li>)}</ul>
    <button type="button" className="assistants-button" disabled={action.busy} onClick={onClose}>Отмена</button>
  </section>;
}

function EditSeed({ row, onClose, onChange }: {
  row: RoutineSeedView; onClose(): void; onChange(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [seed, setSeed] = useState(row.seed);
  const [error, setError] = useState('');
  function save(event: FormEvent) {
    event.preventDefault();
    const parsed = routineSeed.safeParse(seed);
    if (!parsed.success) { setError('Проверьте название, расписание и содержимое заготовки.'); return; }
    setError('');
    const input = { assistantId: row.assistantId, seedId: row.seedId, expectedRevision: row.revision, seed: parsed.data };
    void action.run(input, () => rpc.call('routineSeedEdit', input), onClose);
  }
  return <form className="assistants-routine-form" aria-label="Редактирование заготовки" onSubmit={save}>
    <fieldset disabled={action.busy}><RoutineSeedFields seed={seed} disabled={action.busy} onChange={setSeed} /></fieldset>
    {(error || action.error) && <p role="alert" className="assistants-error">{error || action.error}</p>}
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary" disabled={action.busy}>Сохранить заготовку</button>
      <button type="button" className="assistants-button" disabled={action.busy} onClick={onClose}>Отмена</button>
    </div>
  </form>;
}

function SeedCard({ row, disabled, onChange, onOpen }: {
  row: RoutineSeedView; disabled: boolean; onChange(): void; onOpen(mode: 'edit' | 'activate'): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onChange);
  const [confirming, setConfirming] = useState(false);
  const input = { assistantId: row.assistantId, seedId: row.seedId, expectedRevision: row.revision };
  return <article className="assistants-watch-section assistants-routine-card">
    <h4>{row.seed.name}</h4>
    <p className="assistants-hint">{seedKindLabel[row.seed.kind]} · {seedScheduleLabel(row.seed)}</p>
    {!disabled && <div className="assistants-actions">
      <button type="button" className="assistants-button assistants-primary" onClick={() => onOpen('activate')}>Активировать рутину</button>
      <button type="button" className="assistants-button" onClick={() => onOpen('edit')}>Редактировать</button>
      <button type="button" className="assistants-button assistants-quiet assistants-danger"
        disabled={action.busy} onClick={() => setConfirming(true)}>Удалить</button>
    </div>}
    {!disabled && confirming && <div className="assistants-confirm">
      <p>Удалить заготовку «{row.seed.name}»?</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-danger" disabled={action.busy}
          onClick={() => void action.run(input, () => rpc.call('routineSeedDelete', input),
            () => setConfirming(false))}>Удалить заготовку</button>
        <button type="button" className="assistants-button" disabled={action.busy} onClick={() => setConfirming(false)}>Отмена</button>
      </div>
    </div>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
  </article>;
}

function RoutineSeedsPanel({ profile, projects, personalProjectId, onChange }: {
  profile: AssistantProfile; projects: Projects; personalProjectId: string | null; onChange(): void;
}) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineSeedList',
    input: { assistantId: profile.id } });
  const [form, setForm] = useState<{ row: RoutineSeedView; mode: 'edit' | 'activate' }>();
  const rows = query.data?.ok ? query.data.data : [];
  const error = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить заготовки.' : '';
  const refresh = () => { void query.refetch(); onChange(); };
  if (!rows.length && !form && !error) return null;
  return <section className="assistants-template-section">
    <h3>Заготовки из шаблона</h3>
    {error && <div className="assistants-actions">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" onClick={refresh}>Повторить</button>
    </div>}
    {rows.filter(row => row.seedId !== form?.row.seedId).map(row => <SeedCard key={row.seedId} row={row}
      disabled={profile.archived || !!form} onChange={refresh} onOpen={mode => setForm({ row, mode })} />)}
    {!profile.archived && form && (form.mode === 'edit'
      ? <EditSeed key={form.row.seedId} row={form.row} onChange={refresh} onClose={() => setForm(undefined)} />
      : <RoutineForm key={form.row.seedId} profile={profile} projects={projects} personalProjectId={personalProjectId}
        activation={form.row} onChange={refresh} onClose={() => setForm(undefined)} />)}
  </section>;
}

export function RoutinesPanel({ profile, onOpenRoot, onBadgeChange }: {
  profile: AssistantProfile; onOpenRoot(): void; onBadgeChange(): void;
}) {
  const [form, setForm] = useState<'create' | 'attach'>();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'routineList', input: routineInputs.list(profile.id) });
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {}, enabled: !profile.archived });
  const routines = list.data?.ok ? list.data.data : undefined;
  const projects = catalog.data?.projects ?? [];
  const refresh = useCallback(() => { void list.refetch(); onBadgeChange(); }, [list.refetch, onBadgeChange]);
  useVisiblePolling({ enabled: true, interval: 15_000, refreshKey: profile.id, immediate: false, read: list.refetch });
  const error = list.data?.ok === false ? list.data.message : list.error ? 'Не удалось загрузить рутины.' : '';
  return <div className="assistants-main-scroll">
    <div className="assistants-watch assistants-routines">
      {!profile.archived && <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-primary" disabled={!!form} onClick={() => setForm('create')}>Новая рутина</button>
        <button type="button" className="assistants-button" disabled={!profile.threadId || !!form || !routines}
          onClick={() => setForm('attach')}>Привязать Automation</button>
      </div>}
      {!profile.archived && !profile.threadId && <p className="assistants-hint">Чтобы привязать существующую Automation, откройте первый чат.</p>}
      {catalog.error && <div className="assistants-actions">
        <p role="alert" className="assistants-error">Не удалось загрузить проекты.</p>
        <button type="button" className="assistants-button" onClick={() => void catalog.refetch()}>Повторить загрузку</button>
      </div>}
      {!profile.archived && form === 'create' && <RoutineForm profile={profile} projects={projects}
        personalProjectId={catalog.data?.personalProjectId ?? null} onClose={() => setForm(undefined)} onChange={refresh} />}
      {!profile.archived && form === 'attach' && <AttachRoutine profile={profile} projects={projects} routines={routines ?? []}
        onClose={() => setForm(undefined)} onChange={refresh} />}
      <RoutineSeedsPanel profile={profile} projects={projects} personalProjectId={catalog.data?.personalProjectId ?? null}
        onChange={refresh} />
      {error && <div className="assistants-actions">
        <p role="alert" className="assistants-error">{error}</p>
        <button type="button" className="assistants-button" disabled={list.isFetching} onClick={refresh}>Повторить</button>
      </div>}
      {!routines && !error && <p role="status">Загрузка рутин…</p>}
      {!form && routines?.length === 0 && <p className="assistants-hint">У помощника пока нет рутин.</p>}
      {routines?.map(row => <RoutineCard key={row.routineId} row={row} profile={profile} projects={projects}
        onOpenRoot={onOpenRoot} onChange={refresh} />)}
    </div>
  </div>;
}
