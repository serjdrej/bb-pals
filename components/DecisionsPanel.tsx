import { useLocale } from './LocaleContext.tsx';
import { useState, type FormEvent } from 'react';
import { experimental_copyToClipboard, experimental_useRpcQuery, useBbNavigate } from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import { assistantsRpc, type AssistantProfile, type DecisionView } from '../rpc.ts';
import type { MessageKey } from '../i18n.ts';
import { decisionDetailInput, decisionListInput, decisionPolicyLabel, fullTime, type DecisionFilters } from '../ui-logic.ts';
import { PanelLink } from './PanelUi.tsx';
import { AssistantAvatar } from './AssistantAvatar.tsx';

const actions = {
  launch: 'launch', approval: 'approval', egress: 'outboundMessage', pause: 'emergencyPause',
  resume: 'pauseLift', tripwire: 'tripwire', config_apply: 'settings',
} satisfies Record<DecisionView['action'], MessageKey>;
const outcomes = {
  pending: 'pending', allowed: 'allowed', deferred: 'deferred', rejected: 'rejectedByPolicy',
  approved: 'approved', denied: 'deniedByUser', stopped: 'stopped', expired: 'expired',
} satisfies Record<DecisionView['outcome'], MessageKey>;
const outcomeTones: Partial<Record<DecisionView['outcome'], string>> = {
  allowed: 'jade', approved: 'jade', pending: 'amber', deferred: 'amber', rejected: 'coral', stopped: 'coral',
};

function DecisionDetails({ decisionId, onItem }: { decisionId: string; onItem(id: string): void }) {
  const { locale, t, rpcMessage } = useLocale();
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'decisionGet', input: decisionDetailInput(decisionId) });
  if (query.error || query.data?.ok === false) return <div className="assistants-console-line" role="alert">
    <p>{query.data?.ok === false ? rpcMessage(query.data) : t('decisionDetailFailed')}</p>
    <button type="button" className="assistants-button" onClick={() => void query.refetch()}>{t('retry')}</button>
  </div>;
  if (!query.data?.ok) return <p role="status">{t('loadingDecisionDetails')}</p>;
  const { epoch, threadId, sourceItemId, updatedAt, expiresAt, deferredUntil, metadata, policy } = query.data.data;
  return <div className="assistants-decision-details">
    <dl>
      <dt>{t('autonomyEpoch')}</dt><dd>{epoch}</dd>
      <dt>{t('policy')}</dt><dd><code>{policy}</code></dd>
      <dt>{t('updated')}</dt><dd>{fullTime(updatedAt, locale)}</dd>
      {expiresAt !== null && <><dt>{t('expiration')}</dt><dd>{fullTime(expiresAt, locale)}</dd></>}
      {deferredUntil !== null && <><dt>{t('deferredUntil')}</dt><dd>{fullTime(deferredUntil, locale)}</dd></>}
    </dl>
    <div className="assistants-console-actions">
      {threadId && <button type="button" className="assistants-button assistants-quiet" onClick={() => navigate.toThread(threadId)}>
        {t('openThread')}
      </button>}
      {sourceItemId && <PanelLink className="assistants-console-link" subPath={'inbox/item/' + sourceItemId}
        onNavigate={() => onItem(sourceItemId)}>{t('openItem')}</PanelLink>}
    </div>
    {metadata !== null && JSON.stringify(metadata) !== '{}' && <>
      <strong>{t('decisionMetadata')}</strong>
      <button type="button" className="assistants-copy" onClick={() => {
        void experimental_copyToClipboard({ text: JSON.stringify(metadata, null, 2) }).then(copied => copied ? toast.success(t('copied')) : toast.error(t('copyFailed')));
      }}>{t('copyJson')}</button>
      <pre>{JSON.stringify(metadata, null, 2)}</pre>
    </>}
  </div>;
}

function DecisionRow({ row, name, avatar, onItem }: { row: DecisionView; name: string; avatar: AssistantProfile['avatar'] | null; onItem(id: string): void }) {
  const { locale, t } = useLocale();
  const [expanded, setExpanded] = useState(false);
  return <li className="assistants-console-card">
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span className="assistants-console-line">
          {row.assistantId && <AssistantAvatar profileId={row.assistantId} avatar={avatar} size={20} />}
          <strong>{t(actions[row.action])} · {name}{row.level ? ` · ${row.level}` : ''}</strong>
          <time className="assistants-hint" dateTime={new Date(row.createdAt).toISOString()}>{fullTime(row.createdAt, locale)}</time>
        </span>
        <span className="assistants-console-actions">
          <code title={row.policy}>{decisionPolicyLabel(row.policy, locale)}</code>
          <span className="assistants-console-chip" data-tone={outcomeTones[row.outcome]}>{t(outcomes[row.outcome])}</span>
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
  const { t, rpcMessage } = useLocale();
  const [filters, setFilters] = useState<DecisionFilters>(() => assistantId ? { assistantId } : {});
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [filterError, setFilterError] = useState(false);
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'decisionList',
    input: decisionListInput(filters, cursors.at(-1)) });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.error || query.data?.ok === false;
  const nextCursor = data?.nextCursor;

  function updateReactive(patch: Partial<DecisionFilters>) {
    setFilterError(false);
    setFilters(current => ({ ...current, ...patch }));
    setCursors([undefined]);
  }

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
    if (!parsed.success) return setFilterError(true);
    setFilterError(false);
    setFilters(parsed.data);
    setCursors([undefined]);
  }

  const profilesById = new Map(profiles.map(profile => [profile.id, profile]));
  const names = new Map(profiles.map(profile => [profile.id, profile.name]));
  return <div className="assistants-main-scroll assistants-console">
    <form className="assistants-console-card assistants-console-fields" aria-label={t('decisionFilters')}
      onSubmit={apply} onReset={() => {
        setFilters(assistantId ? { assistantId } : {});
        setCursors([undefined]);
        setFilterError(false);
      }}>
      <label>{t('pal')}<select className="assistants-control" name="assistant" value={filters.assistantId ?? ''} onChange={event => updateReactive({ assistantId: event.target.value || undefined })}>
        <option value="">{t('all')}</option>
        {assistantId && !names.has(assistantId) && <option value={assistantId}>{assistantId}</option>}
        {profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>{t('action')}<select className="assistants-control" name="action" value={filters.action ?? ''} onChange={event => updateReactive({ action: (event.target.value || undefined) as DecisionView['action'] | undefined })}>
        <option value="">{t('all')}</option>
        {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
      </select></label>
      <label>{t('outcome')}<select className="assistants-control" name="outcome" value={filters.outcome ?? ''} onChange={event => updateReactive({ outcome: (event.target.value || undefined) as DecisionView['outcome'] | undefined })}>
        <option value="">{t('all')}</option>
        {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
      </select></label>
      <details className="assistants-decision-more">
        <summary>{t('moreFilters')}</summary>
        <label>{t('policy')}<input className="assistants-control" name="policy" maxLength={128} placeholder={t('policyExample')} /></label>
        <label>{t('fromDate')}<input className="assistants-control" name="since" type="date" /></label>
        <label>{t('toDate')}<input className="assistants-control" name="until" type="date" /></label>
        <div className="assistants-console-actions">
          <button type="submit" className="assistants-button">{t('apply')}</button>
          <button type="reset" className="assistants-button assistants-quiet">{t('reset')}</button>
        </div>
      </details>
      {filterError && <p role="alert" className="assistants-console-error">{t('decisionFilterInvalid')}</p>}
    </form>
    {error && <div className="assistants-console-line" role="alert">
      <p>{query.data?.ok === false ? rpcMessage(query.data) : t('journalLoadFailed')}</p>
      <button type="button" className="assistants-button" onClick={() => void query.refetch()}>{t('retry')}</button>
    </div>}
    {!error && !data && <p role="status">{t('loadingJournal')}</p>}
    {!error && data && (data.items.length ? <ol className="assistants-console-list assistants-decisions-list" aria-busy={query.isFetching}>
      {data.items.map(row => <DecisionRow key={row.id} row={row}
        name={row.assistantId === null ? t('allPals') : names.get(row.assistantId) ?? row.assistantId}
        avatar={row.assistantId ? profilesById.get(row.assistantId)?.avatar ?? null : null} onItem={onItem} />)}
    </ol> : <p className="assistants-hint">{t('noMatchingDecisions')}</p>)}
    {(cursors.length > 1 || nextCursor) && <nav className="assistants-console-actions" aria-label={t('journalPages')}>
      <button type="button" className="assistants-button" disabled={cursors.length <= 1 || query.isFetching}
        onClick={() => setCursors(current => current.slice(0, -1))}>{t('previous')}</button>
      <span>{t('page', { number: cursors.length })}</span>
      <button type="button" className="assistants-button" disabled={!nextCursor || query.isFetching}
        onClick={() => {
          if (nextCursor) setCursors(current => current.at(-1) === nextCursor ? current : [...current, nextCursor]);
        }}>{t('next')}</button>
    </nav>}
  </div>;
}
