import { useLocale } from './LocaleContext.tsx';
import { forwardRef, useImperativeHandle, useState } from 'react';
import { watchConfig, type WatchConfig } from '../rpc.ts';
import { normalizeWatchTargetConfig } from '../ui-logic.ts';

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
        {parts.releases.length > 0 && repoList(t('releases'), 'releases', parts.releases)}
        {parts.tags.length > 0 && repoList(t('tags'), 'tags', parts.tags)}
        {parts.pulls.length > 0 && <div>
          <h4>{t('pullRequests')}</h4>
          {parts.pulls.length === 0 ? <p className="assistants-hint">{t('noTargets')}</p> :
            <ul>{parts.pulls.map(pull => <li key={`${pull.repo}#${pull.number}`}>
              <code>{pull.repo}#{pull.number}</code>
              {editable && <button type="button" className="assistants-button assistants-quiet"
                aria-label={t('removePrTarget', { repo: pull.repo, number: pull.number })} disabled={disabled}
                onClick={() => removePull(pull)}>{t('delete')}</button>}
            </li>)}</ul>}
        </div>}
        {parts.repoPulls.length > 0 && repoList(t('repositoryPullRequests'), 'repoPulls', parts.repoPulls)}
        {parts.branches.length > 0 && <div>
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
