import { LocaleSwitcher, useCurrentLocale, useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useMemo, useState, type FormEvent } from 'react';
import {
  experimental_DetailRow as DetailRow, experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcKeyedQuery, experimental_useRpcQuery,
  useBbNavigate, useRpc,
} from '@get-bb/plugin-sdk/app';
import { t } from '../i18n.ts';
import { assistantsRpc, type AssistantProfile } from '../rpc.ts';
import { groupProfiles, templatePath, todayInputs, workOutcomeLabel } from '../ui-logic.ts';
import { useAttentionSummary } from '../use-assistant-attention.ts';
import { PanelIcon } from './PanelUi.tsx';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { Icon } from '@/components/ui/icon';
import { SettingsList, SettingsListItem } from '@/components/ui/settings-section';
import { useTodayAction } from './use-today-action.ts';

type PalContext = {
  kind: 'work' | 'architect'; assistantId: string | null; assistantName: string;
  itemId: string | null; workOutcome: 'done' | 'blocked' | 'needs_decision' | 'needs_input' | 'failed' | 'settled' | null;
  templateId: string | null;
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
  if (row.kind === 'architect')
    return row.assistantId ? row.assistantId + '/adapt' : row.templateId ? templatePath(row.templateId, 'adapt') : 'new/interview';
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
    trailing={row.kind === 'architect' ? t('interview') : row.workOutcome ? workOutcomeLabel(row.workOutcome, locale) : undefined}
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
  const locale = useCurrentLocale();
  const row = data.data?.[thread.id] as PalContext | null | undefined;
  if (!row) return null;
  const label = row.assistantName + ' · ' + t(locale, row.kind === 'work' ? 'palRoleWork' : 'palRoleArchitect');
  return <span className="assistants-thread-pal-badge" title={label}><Icon name="Bot" style={{ width: 11, height: 11 }} aria-hidden />{row.assistantName}</span>;
}

function relevantPals(profiles: readonly AssistantProfile[], projectId: string | null) {
  const active = groupProfiles(profiles).active;
  if (!projectId) return active;
  return active.filter(profile => profile.preferences.projectId === projectId || profile.rootProjectId === projectId);
}

export function PalsHomepageSection({ projectId }: { projectId: string | null }) {
  const { t } = useLocale();
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const relevant = relevantPals(list.data ?? [], projectId);
  const attention = useAttentionSummary(relevant.length > 0);
  const profiles = relevant.slice(0, 4);
  if (!profiles.length) return null;
  return <div className="assistants-home-strip">
    {profiles.map(profile => {
      const counts = attention.data?.byAssistant[profile.id];
      return <div className="assistants-home-pal" key={profile.id}>
        <button type="button" className="assistants-native-link" title={t('openPalChat')}
          onClick={() => navigate.toPluginPanel('pals', { subPath: profile.id })}>
          <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={20} /><span>{profile.name}</span>
        </button>
        <span className="assistants-home-badges">
          {!!counts?.urgent && <span className="assistants-home-badge" data-tone="critical">{t('urgentCount', { count: counts.urgent })}</span>}
          {!!counts?.pendingApprovals && <span className="assistants-home-badge" data-tone="critical">{t('l3ApprovalCount', { count: counts.pendingApprovals })}</span>}
          {!!counts?.pendingRoots && <span className="assistants-home-badge" data-tone="warning">{t('waitingForReplyCount', { count: counts.pendingRoots })}</span>}
          {!!counts?.unreadRoots && <span className="assistants-home-badge">{t('unreadChatCount', { count: counts.unreadRoots })}</span>}
        </span>
      </div>;
    })}
    <button type="button" className="assistants-button assistants-quiet assistants-home-today"
      onClick={() => navigate.toPluginPanel('pals', { subPath: 'today' })}>{t('today')}</button>
  </div>;
}

export function PalsSettingsSection() {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'globalSettingsGet', input: {} });
  const action = useTodayAction(query.refetch);
  const loaded = query.data?.ok ? query.data.data : undefined;
  const [confirmed, setConfirmed] = useState<NonNullable<typeof loaded>>();
  const current = confirmed && (!loaded || confirmed.revision > loaded.revision) ? confirmed : loaded;
  const [draft, setDraft] = useState<{ maxParallel: string; decisionRetentionDays: string; revision: number }>();
  const values = draft ?? {
    maxParallel: String(current?.maxParallel ?? ''), decisionRetentionDays: String(current?.decisionRetentionDays ?? ''),
    revision: current?.revision ?? 0,
  };
  const conflict = draft !== undefined && current !== undefined && values.revision !== current.revision;
  const loadError = query.error ? t('rpcUnavailable') : query.data?.ok === false ? rpcMessage(query.data) : '';

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || !draft || conflict) return;
    const maxParallel = Number(values.maxParallel), decisionRetentionDays = Number(values.decisionRetentionDays);
    const response = await action.run(JSON.stringify(values), id =>
      rpc.call('globalSettingsSave', todayInputs.settings(values.revision, id, maxParallel, decisionRetentionDays)));
    if (response) {
      toast.success(t('settingsSaved'));
      setConfirmed(response);
      setDraft(undefined);
    }
  }

  return <div className="assistants-settings-section">
    <LocaleSwitcher />
    {!current && (loadError ? <div role="alert" className="assistants-error">
      <p>{loadError}</p>
      <button type="button" className="assistants-button" onClick={() => void query.refetch()}>{t('retry')}</button>
    </div> : <p role="status">{t('loadingAutonomy')}</p>)}
    {current && <form className="assistants-settings-grid" onSubmit={event => void save(event)}>
      <SettingsList label={t('globalSettings')}>
        <SettingsListItem title={t('parallelLaunches')}
          control={<input className="assistants-control" aria-label={t('parallelLaunches')} type="number" min={1} max={10} required disabled={action.busy}
            value={values.maxParallel} onChange={event => setDraft({ ...values, maxParallel: event.target.value })} />} />
        <SettingsListItem title={t('decisionRetention')}
          control={<input className="assistants-control" aria-label={t('decisionRetention')} type="number" min={7} max={365} required disabled={action.busy}
            value={values.decisionRetentionDays} onChange={event => setDraft({ ...values, decisionRetentionDays: event.target.value })} />} />
        <SettingsListItem title={current.paused ? t('emergencyPauseOn') : t('autonomyActive')}
          description={conflict ? t('globalSettingsConflict') : undefined} error={action.error || undefined}
          control={<div className="assistants-settings-actions">
            <button className="assistants-button" type="submit" disabled={action.busy || !draft || conflict}>{t('save')}</button>
            {conflict && <button className="assistants-button" type="button" onClick={() => setDraft(undefined)}>{t('loadCurrentValues')}</button>}
            <button className="assistants-button assistants-quiet" type="button"
              onClick={() => navigate.toPluginPanel('pals', { subPath: 'today' })}>{t('today')}</button>
          </div>} />
      </SettingsList>
    </form>}
  </div>;
}
