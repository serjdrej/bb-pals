import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { autonomyRanks, effectiveLevel } from '../autonomy-policy.ts';
import { assistantsRpc, type AutonomyPolicy, type RpcData } from '../rpc.ts';
import { autonomySaveInput } from '../ui-logic.ts';

type Settings = RpcData<'autonomyGet'>;
type Saved = RpcData<'autonomySave'>;

const levels = {
  L0: 'Наблюдает и сохраняет находки.',
  L1: 'Предлагает задачи. Рабочий тред запускаете вы.',
  L2: 'Сам запускает диагностику и ревью в отдельном рабочем дереве.',
  L3: 'Запускает диагностику и запрашивает одобрение на действия.',
} satisfies Record<AutonomyPolicy['level'], string>;
const levelEntries = Object.entries(levels) as [keyof typeof levels, string][];
const environmentWarnings = {
  available: '',
  no_git_workspace: 'Для L2 и L3 нужен Git-проект с доступным checkout.',
  no_host: 'Для L2 и L3 нужна подключённая машина с checkout этого проекта.',
  unavailable: 'Не удалось проверить проект и машину для L2 и L3.',
};
const numericFields = [
  ['dailyBudget', 'Запусков в день', 1, 20],
  ['loopWindowHours', 'Окно защиты от повторов, ч', 1, 72],
  ['quotaFloorPct', 'Минимум квоты, % (0 выключает проверку)', 0, 95],
] as const;

function asDraft(settings: Saved) {
  const { autonomyRevision, level, quotaAction, respectQuiet } = settings;
  return { autonomyRevision, level, quotaAction, respectQuiet, confirm: false,
    dailyBudget: String(settings.dailyBudget), loopWindowHours: String(settings.loopWindowHours),
    quotaFloorPct: String(settings.quotaFloorPct) };
}
type Draft = ReturnType<typeof asDraft>;

function AutonomyForm({ assistantId, settings, refetch, headingId }: {
  assistantId: string; settings: Settings; refetch(): Promise<void>; headingId: string;
}) {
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
  const latest = saved && saved.autonomyRevision > settings.autonomyRevision ? saved : settings;
  const draft = edits ?? asDraft(latest);
  const elevated = autonomyRanks[draft.level] >= autonomyRanks.L2;
  const promotion = elevated && autonomyRanks[draft.level] > autonomyRanks[latest.level];
  const warning = environmentWarnings[settings.availability.status];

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
        setError(result.message);
        return;
      }
      setSaved(result.data);
      setEdits(!policy && edits ? { ...edits, autonomyRevision: result.data.autonomyRevision } : undefined);
      setNotice(policy ? 'Настройки автономности сохранены.' : 'Ограничение снято.');
      void refetch();
    } catch {
      setError('Не удалось подтвердить результат. Повторите запрос.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (promotion && (!draft.confirm || warning)) return;
    for (const [field, label, min, max] of numericFields) {
      const value = Number(draft[field]);
      if (draft[field].trim() === '' || !Number.isInteger(value) || value < min || value > max) {
        setError(`«${label}» — укажите целое число от ${min} до ${max}.`);
        return;
      }
    }
    void apply({ level: draft.level, dailyBudget: Number(draft.dailyBudget), loopWindowHours: Number(draft.loopWindowHours),
      quotaFloorPct: Number(draft.quotaFloorPct), quotaAction: draft.quotaAction, respectQuiet: draft.respectQuiet });
  }

  return <form className="assistants-autonomy-form" aria-labelledby={headingId} aria-busy={busy} onSubmit={submit} noValidate>
    <p className="assistants-hint">Действующий уровень {effectiveLevel(latest.level, latest.trippedAt)} · Запуски сегодня {settings.usedToday} / {latest.dailyBudget}</p>
    {latest.trippedAt !== null && <div className="assistants-item-inset assistants-autonomy-trip">
      <p><strong>Автономность ограничена.</strong> {latest.trippedReason}</p>
      <button type="button" className="assistants-button" disabled={busy || conflict !== null} onClick={() => void apply()}>
        Снять ограничение
      </button>
    </div>}
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>Уровень</legend>
      {levelEntries.map(([level, description]) => <label className="assistants-snooze-option" key={level}>
        <input type="radio" name={levelName} checked={draft.level === level} onChange={() => edit({ level, confirm: false })} />
        <span><strong>{level}</strong> · {description}</span>
      </label>)}
      {elevated && warning && <div className="assistants-query-error">
        <p className="assistants-hint" role="status">{warning}</p>
        <button type="button" className="assistants-button" onClick={() => void refetch()}>Проверить доступность</button>
      </div>}
      {promotion && <label className="assistants-snooze-option">
        <input type="checkbox" checked={draft.confirm} onChange={event => edit({ confirm: event.target.checked })} />
        Подтверждаю, что помощник сможет сам запускать рабочие треды в этом проекте.
      </label>}
    </fieldset>
    <fieldset className="assistants-autonomy-group" disabled={busy}>
      <legend>Лимиты запуска</legend>
      <div className="assistants-autonomy-limits">
        {numericFields.map(([field, label, min, max]) => <label key={field} className="assistants-field">{label}
          <input className="assistants-control" type="number" min={min} max={max} step={1} required value={draft[field]}
            onChange={event => edit({ [field]: event.target.value })} />
        </label>)}
        <label className="assistants-field">При низкой квоте
          <select className="assistants-control" value={draft.quotaAction} disabled={draft.quotaFloorPct === '0'}
            onChange={event => edit({ quotaAction: event.target.value === 'reject' ? 'reject' : 'wait' })}>
            <option value="wait">Отложить запуск</option><option value="reject">Отклонить запуск</option>
          </select>
        </label>
      </div>
      <label className="assistants-snooze-option">
        <input type="checkbox" checked={draft.respectQuiet} onChange={event => edit({ respectQuiet: event.target.checked })} />
        Учитывать тихие часы из настроек уведомлений
      </label>
    </fieldset>
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary"
        disabled={busy || conflict !== null || (promotion && (!draft.confirm || Boolean(warning)))}>Сохранить</button>
      {conflict !== null && <button type="button" className="assistants-button" onClick={() => {
        if (latest.autonomyRevision < conflict) { void refetch(); return; }
        setEdits(undefined);
        setConflict(null);
        setError('');
      }}>{latest.autonomyRevision < conflict ? 'Обновить данные' : 'Загрузить текущие настройки'}</button>}
    </div>
    {notice && <p role="status" className="assistants-hint">{notice}</p>}
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </form>;
}

export function AutonomySettings({ assistantId, now }: { assistantId: string; now: number }) {
  const headingId = useId();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'autonomyGet', input: { assistantId } });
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
  const error = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить настройки автономности.' : '';
  return <section className="assistants-autonomy-settings" aria-labelledby={headingId}>
    <h2 id={headingId} className="assistants-page-title">Автономность</h2>
    {settings && <AutonomyForm assistantId={assistantId} settings={settings} refetch={refetch} headingId={headingId} />}
    {error && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{error}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void refetch()}>Повторить</button>
    </div>}
    {!settings && !error && <p role="status" className="assistants-hint">Загрузка настроек автономности…</p>}
  </section>;
}
