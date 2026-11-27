import { useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useBbNavigate } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type DecisionView } from '../rpc.ts';
import { decisionDetailInput, decisionListInput, fullTime, type DecisionFilters } from '../ui-logic.ts';
import { PanelLink } from './PanelUi.tsx';

const actions = {
  launch: 'Запуск', approval: 'Одобрение', egress: 'Исходящее сообщение', pause: 'Стоп-кран',
  resume: 'Снятие паузы', tripwire: 'Растяжка', config_apply: 'Настройки',
} satisfies Record<DecisionView['action'], string>;
const outcomes = {
  pending: 'Ожидает', allowed: 'Разрешено', deferred: 'Отложено', rejected: 'Отклонено правилом',
  approved: 'Одобрено', denied: 'Отклонено пользователем', stopped: 'Остановлено', expired: 'Истекло',
} satisfies Record<DecisionView['outcome'], string>;
const outcomeTones: Partial<Record<DecisionView['outcome'], string>> = {
  allowed: 'jade', approved: 'jade', pending: 'amber', deferred: 'amber', rejected: 'coral', stopped: 'coral',
};

function DecisionDetails({ decisionId, onItem }: { decisionId: string; onItem(id: string): void }) {
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'decisionGet', input: decisionDetailInput(decisionId) });
  if (query.error || query.data?.ok === false) return <div className="assistants-console-line" role="alert">
    <p>{query.data?.ok === false ? query.data.message : 'Не удалось загрузить детали.'}</p>
    <button type="button" className="assistants-button" onClick={() => void query.refetch()}>Повторить</button>
  </div>;
  if (!query.data?.ok) return <p role="status">Загрузка деталей…</p>;
  const { epoch, threadId, sourceItemId, updatedAt, expiresAt, deferredUntil, metadata } = query.data.data;
  return <div className="assistants-decision-details">
    <dl>
      <dt>Эпоха автономности</dt><dd>{epoch}</dd>
      <dt>Обновлено</dt><dd>{fullTime(updatedAt)}</dd>
      {expiresAt !== null && <><dt>Срок действия</dt><dd>{fullTime(expiresAt)}</dd></>}
      {deferredUntil !== null && <><dt>Отложено до</dt><dd>{fullTime(deferredUntil)}</dd></>}
    </dl>
    <div className="assistants-console-actions">
      {threadId && <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(threadId)}>
        Открыть тред
      </button>}
      {sourceItemId && <PanelLink className="assistants-console-link" subPath={'inbox/item/' + sourceItemId}
        onNavigate={() => onItem(sourceItemId)}>Открыть карточку</PanelLink>}
    </div>
    {metadata !== null && JSON.stringify(metadata) !== '{}' && <>
      <strong>Метаданные решения</strong>
      <pre>{JSON.stringify(metadata, null, 2)}</pre>
    </>}
  </div>;
}

function DecisionRow({ row, name, onItem }: { row: DecisionView; name: string; onItem(id: string): void }) {
  const [expanded, setExpanded] = useState(false);
  return <li className="assistants-console-card">
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span className="assistants-console-line">
          <strong>{actions[row.action]} · {name}{row.level ? ` · ${row.level}` : ''}</strong>
          <time className="assistants-hint" dateTime={new Date(row.createdAt).toISOString()}>{fullTime(row.createdAt)}</time>
        </span>
        <span className="assistants-console-actions">
          <code>{row.policy}</code>
          <span className="assistants-console-chip" data-tone={outcomeTones[row.outcome]}>{outcomes[row.outcome]}</span>
        </span>
        <span className="assistants-decision-reason">{row.reason}</span>
      </summary>
      {expanded && <DecisionDetails decisionId={row.id} onItem={onItem} />}
    </details>
  </li>;
}

function dateBound(date: string, inclusiveEnd = false) {
  if (!date) return undefined;
  const start = new Date(date + 'T00:00:00');
  if (inclusiveEnd) start.setDate(start.getDate() + 1);
  return start.getTime() - Number(inclusiveEnd);
}

export function DecisionsPanel({ profiles, assistantId, onItem }: {
  profiles: readonly AssistantProfile[]; assistantId?: string; onItem(id: string): void;
}) {
  const [filters, setFilters] = useState<DecisionFilters>(() => assistantId ? { assistantId } : {});
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [filterError, setFilterError] = useState('');
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'decisionList',
    input: decisionListInput(filters, cursors.at(-1)) });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.error || query.data?.ok === false;
  const nextCursor = data?.nextCursor;

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const input = decisionListInput({
      assistantId: String(data.get('assistant') ?? ''),
      action: String(data.get('action') ?? '') as DecisionView['action'],
      outcome: String(data.get('outcome') ?? '') as DecisionView['outcome'],
      policy: String(data.get('policy') ?? '').trim(),
      since: dateBound(String(data.get('since') ?? '')), until: dateBound(String(data.get('until') ?? ''), true),
    });
    const parsed = assistantsRpc.decisionList.input.safeParse(input);
    if (!parsed.success) return setFilterError('Проверьте даты и правило. Начальная дата должна быть раньше конечной или совпадать с ней.');
    setFilterError('');
    setFilters(parsed.data);
    setCursors([undefined]);
  }

  const names = new Map(profiles.map(profile => [profile.id, profile.name]));
  return <div className="assistants-main-scroll assistants-console">
    <form className="assistants-console-card assistants-console-fields" aria-label="Фильтры журнала"
      onSubmit={apply} onReset={() => {
        setFilters(assistantId ? { assistantId } : {});
        setCursors([undefined]);
        setFilterError('');
      }}>
      <label>Помощник<select className="assistants-control" name="assistant" defaultValue={assistantId ?? ''}>
        <option value="">Все</option>
        {assistantId && !names.has(assistantId) && <option value={assistantId}>{assistantId}</option>}
        {profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>Действие<select className="assistants-control" name="action">
        <option value="">Все</option>
        {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Исход<select className="assistants-control" name="outcome">
        <option value="">Все</option>
        {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Правило<input className="assistants-control" name="policy" maxLength={128} placeholder="Например, daily_budget" /></label>
      <label>Дата с<input className="assistants-control" name="since" type="date" /></label>
      <label>Дата по<input className="assistants-control" name="until" type="date" /></label>
      <div className="assistants-console-actions">
        <button type="submit" className="assistants-button">Применить</button>
        <button type="reset" className="assistants-button assistants-quiet">Сбросить</button>
      </div>
      {filterError && <p role="alert" className="assistants-console-error">{filterError}</p>}
    </form>
    {error && <div className="assistants-console-line" role="alert">
      <p>{query.data?.ok === false ? query.data.message : 'Не удалось загрузить журнал.'}</p>
      <button type="button" className="assistants-button" onClick={() => void query.refetch()}>Повторить</button>
    </div>}
    {!error && !data && <p role="status">Загрузка журнала…</p>}
    {!error && data && (data.items.length ? <ol className="assistants-console-list assistants-decisions-list" aria-busy={query.isFetching}>
      {data.items.map(row => <DecisionRow key={row.id} row={row}
        name={row.assistantId === null ? 'Все помощники' : names.get(row.assistantId) ?? row.assistantId} onItem={onItem} />)}
    </ol> : <p className="assistants-hint">Решений с такими фильтрами нет.</p>)}
    {(cursors.length > 1 || nextCursor) && <nav className="assistants-console-actions" aria-label="Страницы журнала">
      <button type="button" className="assistants-button" disabled={cursors.length <= 1 || query.isFetching}
        onClick={() => setCursors(current => current.slice(0, -1))}>Предыдущая</button>
      <span>Страница {cursors.length}</span>
      <button type="button" className="assistants-button" disabled={!nextCursor || query.isFetching}
        onClick={() => {
          if (nextCursor) setCursors(current => current.at(-1) === nextCursor ? current : [...current, nextCursor]);
        }}>Следующая</button>
    </nav>}
  </div>;
}
