import { useState } from 'react';
import { experimental_useRpcQuery } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type ModelCatalogEntry, type ModelRoute, type ModelSelection } from '../rpc.ts';
import { matchingModelCatalog, projectModelCatalogInput } from '../ui-logic.ts';

// BB's native host picker cannot address a workspace catalog by checkout.
export function ProjectModelPicker({ route, value, disabled, onChange }: {
  route: Extract<ModelRoute, { kind: 'host' }>; value: ModelSelection | null; disabled: boolean;
  onChange(value: ModelSelection): void;
}) {
  const [provider, setProvider] = useState(value?.providerId ?? '');
  const [pages, setPages] = useState<string[]>([]);
  const input = projectModelCatalogInput(route, provider, value, pages.at(-1));
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'modelCatalog', input });
  const data = matchingModelCatalog(route, query.data?.ok ? query.data.data : undefined);
  const selected = data?.selectedEntry;
  const error = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить модели проекта.' : '';

  function choose(entry: ModelCatalogEntry) {
    const levels = entry.reasoningLevels;
    onChange({ providerId: entry.providerId, model: entry.model, reasoningLevel: levels.includes('medium') ? 'medium' : levels[0] ?? '' });
    setProvider(entry.providerId);
    setPages([]);
  }

  return <fieldset className="assistants-field" disabled={disabled}>
    {value && <p className="assistants-hint">{value.providerId} / {value.model} · {value.reasoningLevel || 'режим по умолчанию'}</p>}
    <label>Провайдер
      <select className="assistants-control" value={provider} onChange={event => { setProvider(event.target.value); setPages([]); }}>
        <option value="">Все провайдеры</option>
        {data?.providers.map(item => <option key={item.id} value={item.id} disabled={item.status !== 'ready'}>{item.id}</option>)}
      </select>
    </label>
    <label>Модель проекта
      <select className="assistants-control" value="" onChange={event => {
        const entry = data?.models[Number(event.target.value)];
        if (entry) choose(entry);
      }}>
        <option value="">Выберите модель</option>
        {data?.models.map((entry, index) => <option key={entry.providerId + '/' + entry.model} value={index}>
          {entry.providerId} / {entry.model}
        </option>)}
      </select>
    </label>
    <div className="assistants-actions">
      {!!pages.length && <button type="button" className="assistants-button" onClick={() => setPages(pages.slice(0, -1))}>Назад</button>}
      {data?.nextCursor && <button type="button" className="assistants-button" onClick={() => setPages([...pages, data.nextCursor!])}>Ещё модели</button>}
    </div>
    {value && selected && <>
      {!!selected.reasoningLevels.length && <label>Режим рассуждения
        <select className="assistants-control" value={value.reasoningLevel} onChange={event => onChange({ ...value, reasoningLevel: event.target.value })}>
          {!selected.reasoningLevels.includes(value.reasoningLevel) && <option value={value.reasoningLevel}>Выберите режим</option>}
          {selected.reasoningLevels.map(level => <option key={level}>{level}</option>)}
        </select>
      </label>}
      {!!selected.serviceTiers.length && <label>Уровень обслуживания
        <select className="assistants-control" value={value.serviceTier ?? ''} onChange={event => {
          const { serviceTier: _old, ...model } = value;
          onChange(event.target.value ? { ...model, serviceTier: event.target.value } : model);
        }}>
          <option value="">По умолчанию</option>
          {selected.serviceTiers.map(tier => <option key={tier}>{tier}</option>)}
        </select>
      </label>}
    </>}
    {error && <div role="alert">{error} <button type="button" onClick={() => {
      if (pages.length) setPages([]); else void query.refetch();
    }}>Обновить</button></div>}
  </fieldset>;
}
