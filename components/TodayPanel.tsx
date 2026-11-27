import { useState, type FormEvent, type ReactNode } from 'react';
import { experimental_useRpcQuery, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type TodaySnapshot } from '../rpc.ts';
import { fullTime, prChip, todayInputs, workOutcomeLabel, workOutcomeTone } from '../ui-logic.ts';
import { useInboxWakeup } from '../use-visible-polling.ts';
import { ActionApprovalCard } from './ActionApprovalCard.tsx';
import { EmergencyPauseBar } from './EmergencyPauseBar.tsx';
import { PanelLink } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';

const workStates = {
  starting: 'Запускается', working: 'В работе', waiting_input: 'Ждёт ответа',
  waiting_approval: 'Ждёт одобрения', uncertain: 'Запуск не подтверждён',
};
const guardStates = {
  clean: 'Чисто', changed: 'Есть изменения', tripped: 'Сработала растяжка', unknown: 'Неизвестно',
};
const routineProblems = {
  paused: 'На паузе', failed: 'Ошибка', waiting_root: 'Ждёт корневой чат',
  uncertain: 'Нужна сверка', unavailable: 'Автоматизация недоступна',
};
const quotaStatuses = {
  ok: 'Доступна', unknown: 'Нет свежих данных', error: 'Ошибка провайдера',
  not_installed: 'Провайдер не установлен', unauthenticated: 'Нужен вход', expired: 'Доступ истёк',
};
const pushStates = {
  not_sent: 'Не отправлен', sending: 'Отправляется', sent: 'Доставлен',
  not_delivered: 'Не доставлен', uncertain: 'Доставка не подтверждена',
};

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return <section className="assistants-console-card" aria-label={title}>
    <header className="assistants-console-line"><h3>{title}</h3>{actions}</header>
    {children}
  </section>;
}

function ThreadButton({ id }: { id: string }) {
  const navigate = useBbNavigate();
  return <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(id)}>
    Открыть тред
  </button>;
}

function TodayApproval({ row, blocked, refetch, onDecision }: {
  row: TodaySnapshot['approvals'][number]; blocked: boolean;
  refetch(): Promise<void>; onDecision(message: string): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const [note, setNote] = useState('');
  const [decided, setDecided] = useState(false);
  const action = useTodayAction(refetch);
  const closed = decided || row.expiresAt <= Date.now();
  async function decide(choice: 'approve' | 'deny') {
    if (closed || (choice === 'approve' && (blocked || !row.canApprove))) return;
    const result = await action.run(JSON.stringify([row.approvalId, row.revision, choice, note.trim()]),
      id => rpc.call('approvalDecide', todayInputs.approval(row.approvalId, row.revision, id, choice, note)));
    if (!result) return;
    setDecided(true);
    onDecision(result.status === 'approved' ? `Одобрено · ${row.title}` : `Отклонено · ${row.title}`);
  }
  return <li className="assistants-console-approval">
    <div className="assistants-console-line">
      <span>{row.assistantName} · Push — {pushStates[row.pushState]}</span>
      <ThreadButton id={row.threadId} />
    </div>
    <ActionApprovalCard payload={row.payload} expiresAt={row.expiresAt}>
      <label>Заметка к решению
        <textarea rows={2} maxLength={1000} value={note} disabled={action.busy || closed} onChange={e => setNote(e.target.value)} />
      </label>
      {!closed && (blocked || !row.canApprove) && <small>Сейчас одобрение недоступно.</small>}
      {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
      <div className="assistants-approval-actions">
        <button type="button" disabled={action.busy || closed || blocked || !row.canApprove}
          onClick={() => void decide('approve')}>Одобрить</button>
        <button type="button" disabled={action.busy || closed} onClick={() => void decide('deny')}>Отклонить</button>
      </div>
    </ActionApprovalCard>
  </li>;
}

function GlobalSettings({ settings, refetch }: { settings: TodaySnapshot['budgetAndQuotas']; refetch(): Promise<void> }) {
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
      setConfirmed(response);
      setDraft(undefined);
    }
  }

  return <details className="assistants-console-settings">
    <summary>Глобальные настройки</summary>
    <form onSubmit={event => void save(event)} className="assistants-console-fields">
      <label>Параллельных запусков<input className="assistants-control" type="number" min={1} max={10} required
        disabled={action.busy} value={values.maxParallel} onChange={e => setDraft({ ...values, maxParallel: e.target.value })} /></label>
      <label>Хранить решения, дней<input className="assistants-control" type="number" min={7} max={365} required
        disabled={action.busy} value={values.retention} onChange={e => setDraft({ ...values, retention: e.target.value })} /></label>
      <div className="assistants-console-actions">
        <button className="assistants-button" type="submit" disabled={action.busy || !draft || conflict}>Сохранить</button>
        {conflict && <button className="assistants-button" type="button" onClick={() => setDraft(undefined)}>Загрузить текущие</button>}
      </div>
    </form>
    {conflict && <p role="status">Общие настройки обновились. Загрузите текущие значения перед сохранением.</p>}
    {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
    {confirmed && !draft && !action.busy && <p role="status">Настройки сохранены.</p>}
  </details>;
}

function QuotaAge({ ageMs }: { ageMs: number | null }) {
  if (ageMs === null) return <>Время измерения неизвестно</>;
  const minutes = Math.floor(ageMs / 60_000);
  return <>Снимок {minutes < 1 ? 'меньше минуты назад' : minutes < 60 ? `${minutes} мин назад` : `${Math.floor(minutes / 60)} ч назад`}</>;
}

export function TodayPanel({ onOpen, onItem }: { onOpen(path: string): void; onItem(id: string): void }) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'todayGet', input: todayInputs.snapshot() });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.error || query.data?.ok === false;
  const rpc = useRpc<typeof assistantsRpc>();
  const quotas = useTodayAction(query.refetch);
  const routines = useTodayAction(query.refetch);
  const [notice, setNotice] = useState('');
  useInboxWakeup(query.refetch, undefined, true, 60_000);

  if (!data) return <div className="assistants-main-scroll assistants-console">
    {error ? <div role="alert">
      <p>Не удалось загрузить пульт.</p>
      <button type="button" className="assistants-button" onClick={() => void query.refetch()}>Повторить</button>
    </div> : <p role="status">Загрузка пульта…</p>}
  </div>;

  const { asOf, pause, approvals, urgent, activeWork, recentResults, routinesHealth, budgetAndQuotas } = data;
  function itemLink(itemId: string, label: string) {
    return <PanelLink className="assistants-console-link" subPath={'inbox/item/' + itemId} onNavigate={() => onItem(itemId)}>{label}</PanelLink>;
  }

  return <>
    <EmergencyPauseBar snapshot={pause} refetch={query.refetch} />
    <div className="assistants-main-scroll assistants-console">
      <div className="assistants-console-line assistants-console-header">
        <p className="assistants-hint">Снимок на <time dateTime={new Date(asOf).toISOString()}>{fullTime(asOf)}</time></p>
        <PanelLink className="assistants-button" subPath="decisions" onNavigate={() => onOpen('decisions')}>Журнал решений →</PanelLink>
      </div>
      {error && <div role="alert" className="assistants-console-line">
        <p>Снимок устарел. Не удалось обновить данные.</p>
        <button type="button" className="assistants-button" onClick={() => void query.refetch()}>Повторить</button>
      </div>}
      {notice && <p role="status" className="assistants-console-notice">{notice}</p>}
      <div className="assistants-today-grid">
        <Section title="Ждёт одобрения (L3)">
          {approvals.length ? <ul className="assistants-console-list">
            {approvals.map(row => <TodayApproval key={row.approvalId} row={row} blocked={pause.paused || !!error}
              refetch={query.refetch} onDecision={setNotice} />)}
          </ul> : <p className="assistants-hint">Нет ожидающих одобрений.</p>}
        </Section>
        <Section title="Срочное и ограничения">
          {urgent.trips.length > 0 && <ul className="assistants-console-list">
            {urgent.trips.map(row => <li className="assistants-console-trip" key={row.assistantId}>
              <strong>Растяжка · {row.assistantName}</strong>
              {row.reason && <p>{row.reason}</p>}
              <time className="assistants-hint" dateTime={new Date(row.trippedAt).toISOString()}>{fullTime(row.trippedAt)}</time>
              <PanelLink className="assistants-console-link" subPath={row.assistantId + '/edit'}
                onNavigate={() => onOpen(row.assistantId + '/edit')}>Настройки и снятие ограничения →</PanelLink>
            </li>)}
          </ul>}
          {urgent.items.length > 0 && <ul className="assistants-console-list">
            {urgent.items.map(row => <li key={row.itemId}>
              <small>{row.assistantName}</small>
              {itemLink(row.itemId, row.title)}
              <p className="assistants-console-excerpt">{row.evidence}</p>
            </li>)}
          </ul>}
          {!urgent.items.length && !urgent.trips.length && <p className="assistants-hint">Срочных карточек и ограничений нет.</p>}
        </Section>
        <Section title="Идёт работа">
          {activeWork.length ? <ul className="assistants-console-list">
            {activeWork.map(row => <li key={row.requestId}>
              <small>{row.assistantName}</small>
              <strong>{row.title}</strong>
              <div className="assistants-console-actions">
                <span className="assistants-console-chip">{row.level ? 'Автономный ' + row.level : 'Ручной'}</span>
                <span className="assistants-console-chip" data-tone={row.status === 'uncertain' ? 'amber' : undefined}>{workStates[row.status]}</span>
                {row.threadId ? <ThreadButton id={row.threadId} /> : row.itemId ? itemLink(row.itemId, 'Открыть карточку') : null}
              </div>
            </li>)}
          </ul> : <p className="assistants-hint">Активных рабочих тредов нет.</p>}
        </Section>
        <Section title="Итоги за 24 часа">
          {recentResults.length ? <ul className="assistants-console-list">
            {recentResults.map(row => {
              const pr = prChip(row.pr);
              return <li key={row.itemId}>
                <small>{row.assistantName} · <time dateTime={new Date(row.at).toISOString()}>{fullTime(row.at)}</time></small>
                {itemLink(row.itemId, row.title)}
                <div className="assistants-console-actions">
                  <span className="assistants-console-chip" data-tone={workOutcomeTone(row.workOutcome)}>{workOutcomeLabel(row.workOutcome)}</span>
                  {row.guardState && <span className="assistants-console-chip"
                    data-tone={row.guardState === 'tripped' ? 'coral' : row.guardState === 'changed' ? 'amber' : undefined}>
                    Git · {guardStates[row.guardState]}
                  </span>}
                  {pr && <a className="assistants-console-chip assistants-console-link" href={pr.url} target="_blank"
                    rel="noreferrer" title={pr.attention}>PR {pr.label}</a>}
                </div>
              </li>;
            })}
          </ul> : <p className="assistants-hint">За последние 24 часа нет результатов.</p>}
        </Section>
        <Section title="Здоровье рутин" actions={<button className="assistants-button" type="button" disabled={routines.busy}
          onClick={() => void routines.run('routines', () => rpc.call('todayRefreshRoutines', todayInputs.routines()))}>
          {routines.busy ? 'Проверка…' : 'Проверить рутины'}
        </button>}>
          <p className="assistants-hint">Здоровых: {routinesHealth.healthyCount} · С проблемами: {routinesHealth.issues.length}
            {routinesHealth.uncheckedCount > 0 && ` · Ждут проверки: ${routinesHealth.uncheckedCount}`}
          </p>
          {routinesHealth.checkedAt !== null && <p className="assistants-hint">Проверено {fullTime(routinesHealth.checkedAt)}</p>}
          {routines.error && <p role="alert" className="assistants-console-error">{routines.error}</p>}
          {routinesHealth.issues.length > 0 && <ul className="assistants-console-list">
            {routinesHealth.issues.map(row => <li key={row.routineId}>
              <small>{row.assistantName}</small>
              <PanelLink className="assistants-console-link" subPath={row.assistantId + '/routines'}
                onNavigate={() => onOpen(row.assistantId + '/routines')}>{row.name}</PanelLink>
              <span className="assistants-console-chip" data-tone="amber">{routineProblems[row.problem]}</span>
            </li>)}
          </ul>}
        </Section>
        <Section title="Бюджет и квоты" actions={<button className="assistants-button" type="button" disabled={quotas.busy}
          onClick={() => void quotas.run('quotas', () => rpc.call('quotaList', todayInputs.quotas()))}>
          {quotas.busy ? 'Обновление…' : 'Обновить квоты'}
        </button>}>
          <p>Занято слотов: <strong>{budgetAndQuotas.activeSlots} / {budgetAndQuotas.maxParallel}</strong></p>
          {budgetAndQuotas.budgets.length > 0 && <ul className="assistants-console-list" aria-label="Расход по профилям">
            {budgetAndQuotas.budgets.map(row => <li key={row.assistantId}>
              <strong>{row.assistantName} · {row.level} · {row.usedToday} / {row.dailyBudget}</strong>
              <small>День с {new Date(row.localDayStartMs).toLocaleString('ru-RU', {
                timeZone: row.timezone, dateStyle: 'short', timeStyle: 'short',
              })} ({row.timezone})</small>
            </li>)}
          </ul>}
          {quotas.error && <p role="alert" className="assistants-console-error">{quotas.error}</p>}
          {budgetAndQuotas.quotas.length ? <ul className="assistants-console-list" aria-label="Квоты провайдеров">
            {budgetAndQuotas.quotas.map(row => <li key={row.resourceId}>
              <strong>{row.providerId}{row.hostId && ` · ${row.hostId}`}</strong>
              <span>{row.remainingPct === null ? quotaStatuses[row.status] : `Остаток ${Math.round(row.remainingPct)} %`}
                {row.resetsAt !== null && ` · Сброс ${fullTime(row.resetsAt)}`}</span>
              <small><QuotaAge ageMs={row.ageMs} /></small>
            </li>)}
          </ul> : <p className="assistants-hint">Нет снимков квот провайдеров.</p>}
          <GlobalSettings settings={budgetAndQuotas} refetch={query.refetch} />
        </Section>
      </div>
    </div>
  </>;
}
