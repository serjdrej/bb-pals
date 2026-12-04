import { useLocale } from './LocaleContext.tsx';
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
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
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const bound = { id, expectedRevision: revision };
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'watchConfigGet', input: bound });
  const [latest, setLatest] = useState<ConfigRead>();
  const [draft, setDraft] = useState<{ config: WatchConfig; etag: string }>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const targetEditor = useRef<WatchTargetEditorHandle>(null);
  const data = latest ?? (query.data?.ok ? query.data.data : undefined);
  const config = (draft ?? data)?.config;
  const editable = canWrite && !!data?.editable;
  const disabled = busy || saving;
  const readError = latest ? '' : query.error ? t('watchTargetsLoadFailed') : (query.data?.ok === false ? rpcMessage(query.data) : '');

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
    if (!data) return;
    const committed = targetEditor.current?.commitPending();
    if (committed && !committed.ok) return;
    const base = draft ?? { config: data.config, etag: data.etag };
    const next = committed?.ok ? { config: committed.config, etag: base.etag } : base;
    if (!draft && (!committed?.ok || committed.config === config)) return;
    if (!watchConfig.safeParse(next.config).success) {
      setError(t('keepWatchTarget'));
      return;
    }
    void update(async () => {
      const result = await rpc.call('watchConfigSave', { ...bound, config: next.config, expectedEtag: next.etag });
      if (!result.ok) {
        setError(rpcMessage(result));
        setConflict(result.code === 'CONFLICT');
        if (result.code === 'CONFLICT' || result.code === 'TARGET_CHANGED') onRefresh();
        return;
      }
      setLatest({ ...data, ...result.data, source: 'file' });
      setDraft(undefined);
      onRefresh();
      void query.refetch();
    }, t('watchTargetsSaveUnconfirmed'));
  }

  function reload() {
    void update(async () => {
      const result = await rpc.call('watchConfigGet', bound);
      if (!result.ok) {
        setError(rpcMessage(result));
        return;
      }
      setLatest(result.data);
      setDraft(undefined);
      setConflict(false);
    }, t('watchTargetsReloadFailed'));
  }

  return (
    <section className="assistants-watch-section" aria-label={t('watchTargets')}>
      <h3>{t('watchTargets')}</h3>
      {!config && !readError && <p role="status">{t('loadingTargetList')}</p>}
      {readError && <div className="assistants-actions">
        <p className="assistants-error" role="alert">{readError}</p>
        <button type="button" className="assistants-button" disabled={query.isFetching || disabled}
          onClick={() => void query.refetch()}>{t('retry')}</button>
      </div>}
      {config && <WatchTargetEditor ref={targetEditor} config={config} editable={editable} disabled={disabled} onChange={edit} />}
      {!editable && reason && <p className="assistants-hint">{reason}</p>}
      {canWrite && data && !data.editable && !reason && <p className="assistants-hint">{t('watchTargetsEditingUnavailable')}</p>}
      {editable && config && (
        <div className="assistants-actions">
          <button type="button" className="assistants-button assistants-primary"
            disabled={disabled || conflict} onClick={save}>{t('saveTargetList')}</button>
          {draft && !conflict && <button type="button" className="assistants-button assistants-quiet" disabled={disabled}
            onClick={() => { setDraft(undefined); setError(''); }}>{t('discardEdits')}</button>}
          {conflict && <button type="button" className="assistants-button" disabled={disabled || query.isFetching}
            onClick={reload}>{t('reloadTargetListDiscardEdits')}</button>}
        </div>
      )}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </section>
  );
}

export type WatchTargetEditorHandle = {
  commitPending(): { ok: true; config: WatchConfig } | { ok: false };
};

export const WatchTargetEditor = forwardRef<WatchTargetEditorHandle, {
  config: WatchConfig;
  editable?: boolean;
  disabled: boolean;
  onChange(config: WatchConfig): void;
}>(function WatchTargetEditor({ config, editable = true, disabled, onChange }, ref) {
  const { t } = useLocale();
  const [repo, setRepo] = useState('');
  const [number, setNumber] = useState('');
  const [kind, setKind] = useState<'release' | 'pull'>('release');
  const [error, setError] = useState('');

  function edit(next: WatchConfig) {
    setError('');
    onChange(next);
  }

  function keyAdd(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    add();
  }

  function pendingConfig() {
    const target = repo.trim();
    const next = kind === 'release'
      ? { ...config, releases: [...config.releases, target] }
      : { ...config, pulls: [...config.pulls, { repo: target, number: Number(number) }] };
    return { target, next };
  }

  function commitPending() {
    const { target, next } = pendingConfig();
    const hasPending = !!target || (kind === 'pull' && !!number.trim());
    if (!hasPending) return { ok: true as const, config };
    if (!watchConfig.safeParse(next).success) {
      setError(t('watchTargetInvalid'));
      return { ok: false as const };
    }
    edit(next);
    setRepo('');
    setNumber('');
    return { ok: true as const, config: next };
  }

  useImperativeHandle(ref, () => ({ commitPending }), [config, repo, number, kind]);

  function add() {
    commitPending();
  }

  return (
    <>
        <div className="assistants-watch-targets">
          <div>
            <h4>{t('releases')}</h4>
            {config.releases.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
              <ul>{config.releases.map(repo => (
                <li key={repo}>
                  <code>{repo}</code>
                  {editable && <button type="button" className="assistants-button assistants-quiet"
                    aria-label={t('removeReleaseTarget', { repo })} disabled={disabled}
                    onClick={() => edit({ ...config, releases: config.releases.filter(item => item !== repo) })}>{t('delete')}</button>}
                </li>
              ))}</ul>}
          </div>
          <div>
            <h4>{t('pullRequests')}</h4>
            {config.pulls.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
              <ul>{config.pulls.map(pull => (
                <li key={`${pull.repo}#${pull.number}`}>
                  <code>{pull.repo}#{pull.number}</code>
                  {editable && <button type="button" className="assistants-button assistants-quiet"
                    aria-label={t('removePrTarget', { repo: pull.repo, number: pull.number })} disabled={disabled}
                    onClick={() => edit({ ...config, pulls: config.pulls.filter(item => item !== pull) })}>{t('delete')}</button>}
                </li>
              ))}</ul>}
          </div>
        </div>
      {editable && (
          <fieldset className="assistants-target-editor" disabled={disabled}>
            <label className="assistants-field">{t('targetType')}
              <select className="assistants-control" value={kind} onChange={event => setKind(event.target.value === 'pull' ? 'pull' : 'release')}>
                <option value="release">{t('releases')}</option><option value="pull">{t('pullRequest')}</option>
              </select>
            </label>
            <label className="assistants-field">{t('repository')}
              <input className="assistants-control" placeholder="owner/repo" maxLength={140} value={repo}
                onChange={event => setRepo(event.target.value)} onKeyDown={keyAdd} />
            </label>
            {kind === 'pull' && <label className="assistants-field">{t('prNumber')}
              <input className="assistants-control" type="number" min={1} step={1} value={number}
                onChange={event => setNumber(event.target.value)} onKeyDown={keyAdd} />
            </label>}
            <button type="button" className="assistants-button" disabled={!repo.trim() || (kind === 'pull' && !number)}
              onClick={add}>{t('addTarget')}</button>
          </fieldset>
      )}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </>
  );
});
