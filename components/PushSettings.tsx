import { useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { experimental_copyToClipboard, experimental_showErrorToast, experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData } from '../rpc.ts';
import type { Translate } from '../i18n.ts';
import { fullTime, latestSettings, minutesToTime, pushModeKeys, pushReachText, quietHoursSummary, settingsDraftReset, timeToMinutes } from '../ui-logic.ts';
import { TimezoneSelect, browserTimezone } from './TimezoneSelect.tsx';
import { SettingsList, SettingsListItem } from '@/components/ui/settings-section';

type Settings = RpcData<'pushSettingsGet'>;
type Delivery = Settings['recent'][number];

const channelNames = { mobile: 'pushChannelPhone', web: 'pushChannelWeb', desktop: 'pushChannelDesktop' } as const;
const reasons = { urgent: 'urgent', blocked: 'blocker', needs_decision: 'decisionNeeded', failed: 'workFailed' } as const;
const deliveryDetails = new Map(Object.entries({
  quiet_hours: 'pushDetailQuietHours', daily_limit: 'pushDetailDailyLimit', platform_notified: 'pushDetailPlatformNotified',
  archived: 'pushDetailArchived', changed: 'pushDetailChanged',
  plugin_disabled: 'pushDetailPluginDisabled', plugin_missing: 'pushDetailPluginMissing',
  interrupted: 'pushDetailInterrupted', error: 'pushDetailError',
} as const));

function deliveryText({ state, detail, channels }: Delivery, t: Translate) {
  const labels = { sending: 'pushSending', sent: 'sent', not_delivered: 'pushNotDelivered', suppressed: 'pushSuppressed', failed: 'error' } as const;
  const explanation = detail && deliveryDetails.get(detail);
  if (state === 'sent' && channels.length) return `${t(labels.sent)} (${channels.map(channel => t(channelNames[channel])).join(', ')})`;
  return explanation ? `${t(labels[state])}: ${t(explanation)}` : t(labels[state]);
}

function asDraft(settings: Settings) {
  return {
    revision: settings.revision, mode: settings.mode, timezone: settings.timezone ?? browserTimezone,
    quiet: settings.quietHours !== null, start: minutesToTime(settings.quietHours?.start ?? 22 * 60),
    end: minutesToTime(settings.quietHours?.end ?? 7 * 60), limit: String(settings.dailyLimit),
  };
}

type Draft = ReturnType<typeof asDraft>;

function DeliverySettings({ assistantId, settings, now, refetch, headingId, onDirtyChange, resetSignal }: {
  assistantId: string; settings: Settings; now: number; refetch(): Promise<void>; headingId: string;
  onDirtyChange?(dirty: boolean): void; resetSignal?: number;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const modeName = useId();
  const [edits, setEdits] = useState<Draft>();
  const [saved, setSaved] = useState<Draft>();
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const latest = latestSettings(saved, asDraft(settings), saved?.revision, settings.revision);
  const draft = edits ?? latest;
  const lastReset = useRef(resetSignal);
  function resetDraft() {
    const reset = settingsDraftReset(false);
    setEdits(reset.edits);
    setSaved(reset.saved);
    setConflict(reset.conflict);
    setError(reset.error);
    setNotice(reset.notice);
  }
  useEffect(() => {
    if (lastReset.current === resetSignal) return;
    lastReset.current = resetSignal;
    resetDraft();
  }, [resetSignal]);
  useEffect(() => {
    onDirtyChange?.(edits !== undefined);
  }, [edits !== undefined, onDirtyChange]);
  const start = timeToMinutes(draft.start);
  const end = timeToMinutes(draft.end);
  const quietHours = draft.quiet && start !== null && end !== null ? { start, end } : null;

  function edit(change: Partial<Draft>) {
    setEdits({ ...draft, ...change });
    setNotice('');
    if (!conflict) setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || conflict) return;
    setNotice('');
    setError('');
    const dailyLimit = Number(draft.limit);
    if (draft.quiet && (!quietHours || quietHours.start === quietHours.end)) {
      setError(t('quietHoursDistinct'));
      return;
    }
    if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) {
      setError(t('pushDailyLimitRange'));
      return;
    }
    pending.current = true;
    setBusy(true);
    try {
      const result = await rpc.call('pushSettingsSave', {
        assistantId, expectedRevision: draft.revision, mode: draft.mode, quietHours, timezone: draft.timezone, dailyLimit,
      });
      if (result.ok) {
        setSaved({ ...draft, revision: result.data.revision });
        setEdits(undefined);
        toast.success(t('pushSettingsSaved'));
        void refetch();
      } else if (result.code === 'CONFLICT') {
        setEdits(draft);
        setConflict(true);
        setError(t('pushSettingsConflict'));
        void refetch();
      } else setError(rpcMessage(result));
    } catch {
      setError(t('pushSettingsSaveFailed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <form className="assistants-push-form" aria-labelledby={headingId} aria-busy={busy || undefined}
    onSubmit={event => void save(event)} noValidate>
    <fieldset className="assistants-push-group" disabled={busy}>
      <legend>{t('mode')}</legend>
      <SettingsList label={t('mode')}>
        {(Object.keys(pushModeKeys) as (keyof typeof pushModeKeys)[]).map(mode => <SettingsListItem key={mode}
          title={t(pushModeKeys[mode])}
          control={<input type="radio" name={modeName} aria-label={t(pushModeKeys[mode])} checked={draft.mode === mode}
            onChange={() => edit({ mode })} />} />)}
      </SettingsList>
    </fieldset>
    <fieldset className="assistants-push-group" disabled={busy}>
      <legend>{t('quietHours')}</legend>
      <SettingsList label={t('quietHours')}>
        <SettingsListItem title={t('enableQuietHours')} description={quietHoursSummary(quietHours, draft.timezone, now, locale)}
          control={<input type="checkbox" aria-label={t('enableQuietHours')} checked={draft.quiet}
            onChange={event => edit({ quiet: event.target.checked })} />} />
        <SettingsListItem title={t('startTime')}
          control={<input className="assistants-control" aria-label={t('startTime')} type="time" step={300} value={draft.start}
            disabled={!draft.quiet} onChange={event => edit({ start: event.target.value })} />} />
        <SettingsListItem title={t('endTime')}
          control={<input className="assistants-control" aria-label={t('endTime')} type="time" step={300} value={draft.end}
            disabled={!draft.quiet} onChange={event => edit({ end: event.target.value })} />} />
        <SettingsListItem title={t('timezone')}
          control={<TimezoneSelect ariaLabel={t('timezone')} value={draft.timezone} preview={false} onChange={timezone => edit({ timezone })} />} />
      </SettingsList>
    </fieldset>
    <SettingsList label={t('dailyLimitPerDay')}>
      <SettingsListItem title={t('dailyLimitPerDay')} description={t('pushSentToday', { count: settings.sentToday })}
        control={<input className="assistants-control assistants-push-limit" aria-label={t('dailyLimitPerDay')} type="number" min={1}
          max={50} step={1} required value={draft.limit} disabled={busy} onChange={event => edit({ limit: event.target.value })} />} />
    </SettingsList>
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary" disabled={busy || conflict}>{t('save')}</button>
      {conflict && <button type="button" className="assistants-button" onClick={() => {
        resetDraft();
        void refetch();
      }}>{t('loadCurrentSettings')}</button>}
    </div>
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </form>;
}

function PushChannels({ status }: { status: RpcData<'pushStatus'> }) {
  const { locale, t } = useLocale();
  const [copy, setCopy] = useState('');
  const { mobile, web, desktop } = status.channels;
  const register = status.hints.includes('register_mobile');
  const channelState = (enabled: boolean) => enabled ? t('channelEnabled') : t('channelDisabled');
  const reach = pushReachText(status, locale);
  const registrationCommand = t('pushRegistrationCommand');

  async function copyCommand() {
    try {
      if (await experimental_copyToClipboard({ text: registrationCommand })) setCopy(t('commandCopied'));
      else {
        setCopy(t('copyCommandManually'));
        experimental_showErrorToast({ error: new Error(t('copyCommandManually')), fallbackMessage: t('copyCommandManually') });
      }
    } catch {
      setCopy(t('copyCommandManually'));
      experimental_showErrorToast({ error: new Error(t('copyCommandManually')), fallbackMessage: t('copyCommandManually') });
    }
  }

  return <>
    <SettingsList label={t('channels')}>
      <SettingsListItem title={t('phone')}
        description={t('pushDeviceCount', { count: mobile.devices ?? t('unknownCount'), state: channelState(mobile.enabled) })} />
      <SettingsListItem title={t('web')} meta={[channelState(web.enabled)]} />
      <SettingsListItem title={t('desktop')} meta={[channelState(desktop.enabled)]} />
      {register && <SettingsListItem title={t('copyCommand')}
        description={<>
          {(status.plugin === 'disabled' || status.plugin === 'missing') && <span className="block">{t('mobileDeviceUnregistered')}</span>}
          <code className="assistants-push-command">{registrationCommand}</code>
          {copy && <span className="block" role="status">{copy}</span>}
        </>}
        control={<button type="button" className="assistants-button" onClick={() => void copyCommand()}>{t('copyCommand')}</button>} />}
    </SettingsList>
    <p className="assistants-hint">{reach}</p>
    {(register || web.enabled || desktop.enabled) && <p className="assistants-hint">
      {t('pushOpenBb')}
    </p>}
  </>;
}

export function PushSettings({ assistantId, now, onDirtyChange, resetSignal }: {
  assistantId: string; now: number; onDirtyChange?(dirty: boolean): void; resetSignal?: number;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const headingId = useId();
  const settings = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pushSettingsGet', input: { assistantId } });
  const status = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pushStatus', input: {} });
  const data = settings.data?.ok ? settings.data.data : undefined;
  const settingsError = settings.data?.ok === false ? rpcMessage(settings.data) : settings.error ? t('pushSettingsLoadFailed') : '';
  const statusError = status.data?.ok === false ? rpcMessage(status.data) : status.error ? t('pushStatusLoadFailed') : '';
  const [testBusy, setTestBusy] = useState(false);
  const [testNotice, setTestNotice] = useState('');
  const [testError, setTestError] = useState('');
  const testing = useRef(false);

  async function sendTest() {
    if (testing.current) return;
    testing.current = true;
    setTestBusy(true);
    setTestNotice('');
    setTestError('');
    try {
      const result = await rpc.call('pushTest', { assistantId });
      if (!result.ok) {
        setTestError(result.code === 'LIMIT_REACHED' ? t('pushTestRateLimit') : rpcMessage(result));
      } else {
        const names = result.data.channels.map(channel => t(channelNames[channel]));
        setTestNotice(names.length ? t('pushTestDelivered', { channels: names.join(', ') }) : t('pushNoDelivery'));
        void settings.refetch();
      }
    } catch {
      setTestError(t('pushTestFailed'));
    } finally {
      testing.current = false;
      setTestBusy(false);
    }
  }

  return <section className="assistants-push-settings" aria-labelledby={headingId}>
    <h2 id={headingId} className="assistants-page-title">{t('phoneNotifications')}</h2>
    {data && <DeliverySettings assistantId={assistantId} settings={data} now={now} refetch={settings.refetch} headingId={headingId}
      onDirtyChange={onDirtyChange} resetSignal={resetSignal} />}
    {settingsError && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{settingsError}</p>
      <button className="assistants-button" type="button" disabled={settings.isFetching} onClick={() => void settings.refetch()}>{t('retry')}</button>
    </div>}
    {!data && !settingsError && <p role="status" className="assistants-hint">{t('loadingPushSettings')}</p>}
    <div className="assistants-item-inset assistants-push-group">
      <h3>{t('channels')}</h3>
      {status.data?.ok && <PushChannels status={status.data.data} />}
      {statusError && <div className="assistants-query-error">
        <p role="alert" className="assistants-error">{statusError}</p>
        <button className="assistants-button" type="button" disabled={status.isFetching} onClick={() => void status.refetch()}>{t('retry')}</button>
      </div>}
      {!status.data && !statusError && <p role="status" className="assistants-hint">{t('loadingPushChannels')}</p>}
      <button className="assistants-button" type="button" aria-disabled={testBusy || undefined} aria-busy={testBusy || undefined}
        onClick={() => void sendTest()}>{t('sendTestNotification')}</button>
      {testNotice && <p role="status" className="assistants-push-status">{testNotice}</p>}
      {testError && <p role="alert" className="assistants-error">{testError}</p>}
    </div>
    {data && <div className="assistants-item-inset assistants-push-group">
      <h3>{t('recentNotifications')}</h3>
      {data.recent.length ? <ul className="assistants-push-recent">
        {data.recent.slice(0, 5).map(delivery => <li key={`${delivery.itemId}:${delivery.itemRevision}`}>
          <span>{t(reasons[delivery.reason])} · {deliveryText(delivery, t)}</span>
          <time className="assistants-hint" dateTime={new Date(delivery.at).toISOString()}>{fullTime(delivery.at, locale)}</time>
        </li>)}
      </ul> : <p className="assistants-hint">{t('noNotificationsYet')}</p>}
    </div>}
  </section>;
}
