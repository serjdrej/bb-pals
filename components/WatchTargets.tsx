import { useLocale } from './LocaleContext.tsx';
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import { experimental_useRpcQuery, useRpc, type PluginRpcResult } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, watchConfig, type WatchConfig } from '../rpc.ts';
import { normalizeWatchTargetConfig } from '../ui-logic.ts';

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
    const legacyConfig = !watchConfig.safeParse(next.config).success || next.config.version !== 1 ? null : next.config;
    if (!legacyConfig) {
      setError(t('keepWatchTarget'));
      return;
    }
    void update(async () => {
      const result = await rpc.call('watchConfigSave', { ...bound, config: legacyConfig, expectedEtag: next.etag });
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
      {config && <WatchTargetEditor ref={targetEditor} config={config} editable={editable} disabled={disabled} allowV2={false} onChange={edit} />}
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

type TargetKind = 'release' | 'tag' | 'pull' | 'repoPull' | 'branch';

function asV2(config: WatchConfig): Extract<WatchConfig, { version: 2 }> {
  return config.version === 2 ? config : { ...config, version: 2, tags: [], branches: [], repoPulls: [] };
}

function targetParts(config: WatchConfig) {
  const v2 = config.version === 2 ? config : null;
  return {
    releases: config.releases,
    pulls: config.pulls,
    tags: v2?.tags ?? [],
    repoPulls: v2?.repoPulls ?? [],
    branches: v2?.branches ?? [],
  };
}

export const WatchTargetEditor = forwardRef<WatchTargetEditorHandle, {
  config: WatchConfig;
  editable?: boolean;
  disabled: boolean;
  allowV2?: boolean;
  onChange(config: WatchConfig): void;
}>(function WatchTargetEditor({ config, editable = true, disabled, allowV2 = true, onChange }, ref) {
  const { t } = useLocale();
  const [repo, setRepo] = useState('');
  const [number, setNumber] = useState('');
  const [branch, setBranch] = useState('');
  const [kind, setKind] = useState<TargetKind>('release');
  const [error, setError] = useState('');
  const parts = targetParts(config);

  function edit(next: WatchConfig) {
    setError('');
    onChange(normalizeWatchTargetConfig(next, allowV2));
  }

  function keyAdd(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    add();
  }

  function pendingConfig() {
    const target = repo.trim();
    const base = kind === 'release' || kind === 'pull' || !allowV2 ? normalizeWatchTargetConfig(config, allowV2) : asV2(config);
    let next: WatchConfig;
    if (kind === 'release') next = { ...base, releases: [...base.releases, target] };
    else if (kind === 'pull') next = { ...base, pulls: [...base.pulls, { repo: target, number: Number(number) }] };
    else {
      const v2 = asV2(base);
      if (kind === 'tag') next = { ...v2, tags: [...v2.tags, target] };
      else if (kind === 'repoPull') next = { ...v2, repoPulls: [...v2.repoPulls, target] };
      else next = { ...v2, branches: [...v2.branches, { repo: target, branch: branch.trim() }] };
    }
    return { target, next };
  }

  function commitPending() {
    const { target, next } = pendingConfig();
    const hasPending = !!target || (kind === 'pull' && !!number.trim()) || (kind === 'branch' && !!branch.trim());
    if (!hasPending) return { ok: true as const, config };
    if (!watchConfig.safeParse(next).success) {
      setError(t('watchTargetInvalid'));
      return { ok: false as const };
    }
    edit(next);
    setRepo('');
    setNumber('');
    setBranch('');
    return { ok: true as const, config: normalizeWatchTargetConfig(next, allowV2) };
  }

  useImperativeHandle(ref, () => ({ commitPending }), [allowV2, config, repo, number, branch, kind]);

  function add() {
    commitPending();
  }

  function removeRepo(field: 'releases' | 'tags' | 'repoPulls', value: string) {
    if (config.version === 1 && field !== 'releases') return;
    const values = field === 'releases' ? config.releases : config.version === 2 ? config[field] : [];
    edit({ ...config, [field]: values.filter(item => item !== value) } as WatchConfig);
  }
  function removePull(value: { repo: string; number: number }) {
    edit({ ...config, pulls: config.pulls.filter(item => item.repo !== value.repo || item.number !== value.number) });
  }
  function removeBranch(value: { repo: string; branch: string }) {
    if (config.version !== 2) return;
    edit({ ...config, branches: config.branches.filter(item => item.repo !== value.repo || item.branch !== value.branch) });
  }
  function repoList(title: string, field: 'releases' | 'tags' | 'repoPulls', values: string[]) {
    return <div>
      <h4>{title}</h4>
      {values.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
        <ul>{values.map(value => <li key={value}>
          <code>{value}</code>
          {editable && <button type="button" className="assistants-button assistants-quiet"
            aria-label={t(field === 'releases' ? 'removeReleaseTarget' : 'removeWatchTarget', { repo: value, target: value })} disabled={disabled}
            onClick={() => removeRepo(field, value)}>{t('delete')}</button>}
        </li>)}</ul>}
    </div>;
  }

  return (
    <>
      <div className="assistants-watch-targets">
        {repoList(t('releases'), 'releases', parts.releases)}
        {(allowV2 || parts.tags.length > 0) && repoList(t('tags'), 'tags', parts.tags)}
        <div>
          <h4>{t('pullRequests')}</h4>
          {parts.pulls.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
            <ul>{parts.pulls.map(pull => <li key={`${pull.repo}#${pull.number}`}>
              <code>{pull.repo}#{pull.number}</code>
              {editable && <button type="button" className="assistants-button assistants-quiet"
                aria-label={t('removePrTarget', { repo: pull.repo, number: pull.number })} disabled={disabled}
                onClick={() => removePull(pull)}>{t('delete')}</button>}
            </li>)}</ul>}
        </div>
        {(allowV2 || parts.repoPulls.length > 0) && repoList(t('repositoryPullRequests'), 'repoPulls', parts.repoPulls)}
        {(allowV2 || parts.branches.length > 0) && <div>
          <h4>{t('branchCommits')}</h4>
          {parts.branches.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
            <ul>{parts.branches.map(value => <li key={`${value.repo}@${value.branch}`}>
              <code>{value.repo}@{value.branch}</code>
              {editable && <button type="button" className="assistants-button assistants-quiet"
                aria-label={t('removeWatchTarget', { target: `${value.repo}@${value.branch}` })} disabled={disabled}
                onClick={() => removeBranch(value)}>{t('delete')}</button>}
            </li>)}</ul>}
        </div>}
      </div>
      {editable && (
        <fieldset className="assistants-target-editor" disabled={disabled}>
          <label className="assistants-field">{t('targetType')}
            <select className="assistants-control" value={kind} onChange={event => setKind(event.target.value as TargetKind)}>
              <option value="release">{t('releases')}</option>
              {allowV2 && <option value="tag">{t('tags')}</option>}
              <option value="pull">{t('pullRequest')}</option>
              {allowV2 && <option value="repoPull">{t('repositoryPullRequests')}</option>}
              {allowV2 && <option value="branch">{t('branchCommits')}</option>}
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
          {kind === 'branch' && <label className="assistants-field">{t('branchName')}
            <input className="assistants-control" placeholder="main" maxLength={128} value={branch}
              onChange={event => setBranch(event.target.value)} onKeyDown={keyAdd} />
          </label>}
          <button type="button" className="assistants-button"
            disabled={!repo.trim() || (kind === 'pull' && !number) || (kind === 'branch' && !branch.trim())}
            onClick={add}>{t('addTarget')}</button>
        </fieldset>
      )}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </>
  );
});
