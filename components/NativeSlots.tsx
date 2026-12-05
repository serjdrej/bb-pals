import { LocaleSwitcher, useLocale } from './LocaleContext.tsx';
import { useMemo, useState, type FormEvent } from 'react';
import {
  experimental_DetailRow as DetailRow, experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcKeyedQuery, experimental_useRpcQuery,
  useBbNavigate, useRpc,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile, type RpcData } from '../rpc.ts';
import { workOutcomeLabel } from '../ui-logic.ts';
import { useAttentionSummary } from '../use-assistant-attention.ts';
import { PanelIcon } from './PanelUi.tsx';

type PalContext = {
  kind: 'work' | 'architect'; assistantId: string | null; assistantName: string;
  itemId: string | null; workOutcome: 'done' | 'blocked' | 'needs_decision' | 'needs_input' | 'failed' | 'settled' | null;
};
type Navigate = ReturnType<typeof useBbNavigate>;

function usePalContext(threadId: string) {
  const keys = useMemo(() => [threadId], [threadId]);
  const query = experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'threadPalContext', keys });
  return (query.data?.[threadId] ?? null) as PalContext | null;
}

export function usePalContextVisible({ threadId }: { threadId: string }) {
  return usePalContext(threadId) !== null;
}

function contextPath(row: PalContext) {
  if (row.kind === 'architect') return row.assistantId ? row.assistantId + '/adapt' : 'new';
  if (row.itemId) return 'inbox/item/' + encodeURIComponent(row.itemId);
  return row.assistantId ?? '';
}

function openContext(navigate: Navigate, row: PalContext) {
  const subPath = contextPath(row);
  if (subPath) navigate.toPluginPanel('pals', { subPath });
}

function contextText(row: PalContext, t: ReturnType<typeof useLocale>['t']) {
  return row.kind === 'work' ? t('palWorkThread', { name: row.assistantName }) : t('palArchitectInterview', { name: row.assistantName });
}

export function PalContextBanner({ threadId }: { threadId: string }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const row = usePalContext(threadId);
  if (!row) return null;
  const label = contextText(row, t);
  return <button type="button" className="assistants-native-link" title={label} onClick={() => openContext(navigate, row)}>
    <PanelIcon name="chat" size={12} /><span>{label}</span>
  </button>;
}

export function PalContextCardRow({ threadId }: { threadId: string }) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const row = usePalContext(threadId);
  if (!row) return null;
  const label = contextText(row, t);
  return <ThreadContextCardRow icon="Bot" label={label} title={label}
    trailing={row.kind === 'work' && row.workOutcome ? workOutcomeLabel(row.workOutcome, locale) : t('interview')}
    onClick={() => openContext(navigate, row)} />;
}

export function PalThreadInfoRow({ threadId }: { threadId: string }) {
  const { locale, t } = useLocale();
  const navigate = useBbNavigate();
  const row = usePalContext(threadId);
  if (!row) return null;
  const label = contextText(row, t);
  return <DetailRow label={t('pal')} icon="Bot">
    <button type="button" className="assistants-native-link" title={label} onClick={() => openContext(navigate, row)}>
      {row.assistantName}
      {row.kind === 'work' && row.workOutcome ? <small>{' · '}{workOutcomeLabel(row.workOutcome, locale)}</small> : null}
    </button>
  </DetailRow>;
}

export function usePalRowMetadataData({ threads }: { threads: readonly { id: string }[] }) {
  const keys = useMemo(() => threads.map(thread => thread.id), [threads]);
  return experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'threadPalContext', keys });
}

export function PalRowMetadata({ thread, data }: {
  thread: { id: string };
  data: ReturnType<typeof usePalRowMetadataData>;
}) {
  const row = data.data?.[thread.id] as PalContext | null | undefined;
  if (!row) return null;
  return <span className="assistants-thread-pal-badge" title={row.assistantName}>{row.assistantName}</span>;
}

function relevantPals(profiles: readonly AssistantProfile[], projectId: string | null) {
  const active = profiles.filter(profile => !profile.archived && profile.threadId);
  if (!projectId) return active;
  return active.filter(profile => profile.preferences.projectId === projectId || profile.rootProjectId === projectId);
}

export function PalsHomepageSection({ projectId }: { projectId: string | null }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const attention = useAttentionSummary();
  const profiles = relevantPals(list.data ?? [], projectId).slice(0, 4);
  if (!profiles.length) return null;
  return <div className="assistants-home-strip">
    {profiles.map(profile => {
      const counts = attention.data?.byAssistant[profile.id];
      return <div className="assistants-home-pal" key={profile.id}>
        <button type="button" className="assistants-native-link" title={t('openPalChat')}
          onClick={() => profile.threadId && navigate.toThread(profile.threadId)}>
          <PanelIcon name="chat" size={13} /><span>{profile.name}</span>
        </button>
        <span className="assistants-home-badges">
          {!!counts?.urgent && <span className="assistants-home-badge" data-tone="critical">{t('urgentCount', { count: counts.urgent })}</span>}
          {!!counts?.pendingApprovals && <span className="assistants-home-badge" data-tone="critical">{t('l3ApprovalCount', { count: counts.pendingApprovals })}</span>}
        </span>
      </div>;
    })}
    <button type="button" className="assistants-button assistants-quiet assistants-home-today"
      onClick={() => navigate.toPluginPanel('pals', { subPath: 'today' })}>{t('today')}</button>
  </div>;
}

type GlobalSettings = RpcData<'globalSettingsGet'>;

export function PalsSettingsSection() {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'globalSettingsGet', input: {} });
  const current = query.data?.ok ? query.data.data : undefined;
  const [draft, setDraft] = useState<{ maxParallel: string; decisionRetentionDays: string }>();
  const [savedRevision, setSavedRevision] = useState<number>();
  const [error, setError] = useState<string>();
  const values = draft ?? {
    maxParallel: String(current?.maxParallel ?? ''), decisionRetentionDays: String(current?.decisionRetentionDays ?? ''),
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || !draft) return;
    const input = {
      expectedRevision: current.revision, requestId: crypto.randomUUID(),
      maxParallel: Number(values.maxParallel), decisionRetentionDays: Number(values.decisionRetentionDays),
    };
    setError(undefined);
    const response = await rpc.call('globalSettingsSave', input).catch(() => null);
    if (response?.ok) {
      setSavedRevision(response.data.revision);
      setDraft(undefined);
      await query.refetch();
    } else if (response) setError(rpcMessage(response));
    else setError(t('rpcUnavailable'));
  }

  return <div className="assistants-settings-section">
    <LocaleSwitcher />
    {query.data?.ok === false && <p role="alert" className="assistants-error">{rpcMessage(query.data)}</p>}
    {!current && !query.data && <p role="status">{t('loadingAutonomy')}</p>}
    {current && <form className="assistants-settings-grid" onSubmit={event => void save(event)}>
      <label>{t('parallelLaunches')}
        <input className="assistants-control" type="number" min={1} max={10} required value={values.maxParallel}
          onChange={event => setDraft({ ...values, maxParallel: event.target.value })} />
      </label>
      <label>{t('decisionRetention')}
        <input className="assistants-control" type="number" min={7} max={365} required value={values.decisionRetentionDays}
          onChange={event => setDraft({ ...values, decisionRetentionDays: event.target.value })} />
      </label>
      <div className="assistants-settings-actions">
        <button className="assistants-button" type="submit" disabled={!draft}>{t('save')}</button>
        <button className="assistants-button assistants-quiet" type="button"
          onClick={() => navigate.toPluginPanel('pals', { subPath: 'today' })}>{t('today')}</button>
      </div>
      <p role="status" className="assistants-hint">
        {current.paused ? t('emergencyPauseOn') : t('autonomyActive')}
        {savedRevision === current.revision && !draft ? ' · ' + t('settingsSaved') : ''}
      </p>
      {error && <p role="alert" className="assistants-error">{error}</p>}
    </form>}
  </div>;
}

