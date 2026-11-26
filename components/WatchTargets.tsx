import { useRef, useState } from 'react';
import { experimental_useRpcQuery, useRpc, type PluginRpcResult } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, watchConfig, type WatchConfig } from '../rpc.ts';

type ConfigRead = Extract<PluginRpcResult<typeof assistantsRpc.watchConfigGet>, { ok: true }>['data'];

export function WatchTargets({ id, revision, canWrite, reason, busy, onRefresh }: {
  id: string;
  revision: number;
  canWrite: boolean;
  reason: string | null;
  busy: boolean;
  onRefresh(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const bound = { id, expectedRevision: revision };
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'watchConfigGet', input: bound });
  const [latest, setLatest] = useState<ConfigRead>();
  const [draft, setDraft] = useState<{ config: WatchConfig; etag: string }>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const data = latest ?? (query.data?.ok ? query.data.data : undefined);
  const config = (draft ?? data)?.config;
  const editable = canWrite && !!data?.editable;
  const disabled = busy || saving;
  const readError = latest ? '' : query.error ? 'Не удалось загрузить цели наблюдения.' : (query.data?.ok === false ? query.data.message : '');

  function edit(next: WatchConfig) {
    if (!data) return;
    setDraft({ config: next, etag: draft?.etag ?? data.etag });
    setError('');
  }

  async function update(operation: () => Promise<void>, fallback: string) {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await operation();
    } catch {
      setError(fallback);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function save() {
    if (!draft || !data) return;
    if (!watchConfig.safeParse(draft.config).success) {
      setError('Оставьте хотя бы одну цель наблюдения.');
      return;
    }
    void update(async () => {
      const result = await rpc.call('watchConfigSave', { ...bound, config: draft.config, expectedEtag: draft.etag });
      if (!result.ok) {
        setError(result.message);
        setConflict(result.code === 'CONFLICT');
        if (result.code === 'CONFLICT' || result.code === 'TARGET_CHANGED') onRefresh();
        return;
      }
      setLatest({ ...data, ...result.data, source: 'file' });
      setDraft(undefined);
      onRefresh();
      void query.refetch();
    }, 'Не удалось подтвердить сохранение списка. Повторите запрос.');
  }

  function reload() {
    void update(async () => {
      const result = await rpc.call('watchConfigGet', bound);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setLatest(result.data);
      setDraft(undefined);
      setConflict(false);
    }, 'Не удалось перечитать список. Ваши правки сохранены в форме.');
  }

  return (
    <section className="assistants-watch-section" aria-label="Цели наблюдения">
      <h3>Цели наблюдения</h3>
      {!config && !readError && <p role="status">Загрузка списка…</p>}
      {readError && <div className="assistants-actions">
        <p className="assistants-error" role="alert">{readError}</p>
        <button type="button" className="assistants-button" disabled={query.isFetching || disabled}
          onClick={() => void query.refetch()}>Повторить</button>
      </div>}
      {config && <WatchTargetEditor config={config} editable={editable} disabled={disabled} onChange={edit} />}
      {!editable && reason && <p className="assistants-hint">{reason}</p>}
      {canWrite && data && !data.editable && !reason && <p className="assistants-hint">Редактирование списка недоступно.</p>}
      {editable && config && (
        <div className="assistants-actions">
          <button type="button" className="assistants-button assistants-primary"
            disabled={disabled || !draft || conflict} onClick={save}>Сохранить список</button>
          {draft && !conflict && <button type="button" className="assistants-button assistants-quiet" disabled={disabled}
            onClick={() => { setDraft(undefined); setError(''); }}>Отменить правки</button>}
          {conflict && <button type="button" className="assistants-button" disabled={disabled || query.isFetching}
            onClick={reload}>Загрузить текущий список и сбросить правки</button>}
        </div>
      )}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </section>
  );
}

export function WatchTargetEditor({ config, editable = true, disabled, onChange }: {
  config: WatchConfig;
  editable?: boolean;
  disabled: boolean;
  onChange(config: WatchConfig): void;
}) {
  const [repo, setRepo] = useState('');
  const [number, setNumber] = useState('');
  const [kind, setKind] = useState<'release' | 'pull'>('release');
  const [error, setError] = useState('');

  function edit(next: WatchConfig) {
    setError('');
    onChange(next);
  }

  function add() {
    const target = repo.trim();
    const next = kind === 'release'
      ? { ...config, releases: [...config.releases, target] }
      : { ...config, pulls: [...config.pulls, { repo: target, number: Number(number) }] };
    if (!watchConfig.safeParse(next).success) {
      setError('Укажите репозиторий в формате owner/repo и номер PR для цели этого типа. Проверьте повторы и лимиты списка.');
      return;
    }
    edit(next);
    setRepo('');
    setNumber('');
  }

  return (
    <>
        <div className="assistants-watch-targets">
          <div>
            <h4>Релизы</h4>
            {config.releases.length === 0 ? <p className="assistants-hint">Нет целей</p> :
              <ul>{config.releases.map(repo => (
                <li key={repo}>
                  <code>{repo}</code>
                  {editable && <button type="button" className="assistants-button assistants-quiet"
                    aria-label={`Удалить релизы ${repo}`} disabled={disabled}
                    onClick={() => edit({ ...config, releases: config.releases.filter(item => item !== repo) })}>Удалить</button>}
                </li>
              ))}</ul>}
          </div>
          <div>
            <h4>Pull requests</h4>
            {config.pulls.length === 0 ? <p className="assistants-hint">Нет целей</p> :
              <ul>{config.pulls.map(pull => (
                <li key={`${pull.repo}#${pull.number}`}>
                  <code>{pull.repo}#{pull.number}</code>
                  {editable && <button type="button" className="assistants-button assistants-quiet"
                    aria-label={`Удалить PR ${pull.repo}#${pull.number}`} disabled={disabled}
                    onClick={() => edit({ ...config, pulls: config.pulls.filter(item => item !== pull) })}>Удалить</button>}
                </li>
              ))}</ul>}
          </div>
        </div>
      {editable && (
          <fieldset className="assistants-target-editor" disabled={disabled}>
            <label className="assistants-field">Тип цели
              <select className="assistants-control" value={kind} onChange={event => setKind(event.target.value === 'pull' ? 'pull' : 'release')}>
                <option value="release">Релизы</option><option value="pull">Pull request</option>
              </select>
            </label>
            <label className="assistants-field">Репозиторий
              <input className="assistants-control" placeholder="owner/repo" maxLength={140} value={repo}
                onChange={event => setRepo(event.target.value)} />
            </label>
            {kind === 'pull' && <label className="assistants-field">Номер PR
              <input className="assistants-control" type="number" min={1} step={1} value={number}
                onChange={event => setNumber(event.target.value)} />
            </label>}
            <button type="button" className="assistants-button" disabled={!repo.trim() || (kind === 'pull' && !number)}
              onClick={add}>Добавить цель</button>
          </fieldset>
      )}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </>
  );
}
