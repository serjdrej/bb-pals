import { useId, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type RpcInput } from '../rpc.ts';
import { fullTime, minutesToTime, pushReachText, quietHoursSummary, timeToMinutes } from '../ui-logic.ts';

type Settings = RpcData<'pushSettingsGet'>;
type SaveInput = RpcInput<'pushSettingsSave'>;
type Delivery = Settings['recent'][number];

const modes = {
  off: 'Выключены', urgent_only: 'Только срочные', blocked_and_urgent: 'Срочные, блокеры и решения',
} satisfies Record<SaveInput['mode'], string>;
const channelNames = { mobile: 'телефон', web: 'веб', desktop: 'десктоп' };
const reasons = { urgent: 'Срочно', blocked: 'Блокер', needs_decision: 'Нужно решение', failed: 'Сбой' };
const deliveryDetails = new Map(Object.entries({
  quiet_hours: 'тихие часы', daily_limit: 'лимит', platform_notified: 'BB уже уведомил',
  archived: 'профиль в архиве', changed: 'карточка или настройки изменились',
  plugin_disabled: 'плагин выключен', plugin_missing: 'плагин не установлен',
  interrupted: 'отправка прервана', error: 'сбой отправки',
}));

function deliveryText({ state, detail, channels }: Delivery) {
  const labels = { sending: 'Отправляется', sent: 'Отправлено', not_delivered: 'Не доставлено', suppressed: 'Подавлено', failed: 'Ошибка' };
  const explanation = detail && deliveryDetails.get(detail);
  if (state === 'sent' && channels.length) return `${labels.sent} (${channels.map(channel => channelNames[channel]).join(', ')})`;
  return explanation ? `${labels[state]}: ${explanation}` : labels[state];
}

const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const timezones = [...new Set(['UTC', browserTimezone, ...Intl.supportedValuesOf('timeZone')])].sort();

function asDraft(settings: Settings) {
  return {
    revision: settings.revision, mode: settings.mode, timezone: settings.timezone ?? browserTimezone,
    quiet: settings.quietHours !== null, start: minutesToTime(settings.quietHours?.start ?? 22 * 60),
    end: minutesToTime(settings.quietHours?.end ?? 7 * 60), limit: String(settings.dailyLimit),
  };
}

type Draft = ReturnType<typeof asDraft>;

function DeliverySettings({ assistantId, settings, now, refetch, headingId }: {
  assistantId: string; settings: Settings; now: number; refetch(): Promise<void>; headingId: string;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const modeName = useId();
  const [edits, setEdits] = useState<Draft>();
  const [saved, setSaved] = useState<Draft>();
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const latest = saved && saved.revision > settings.revision ? saved : asDraft(settings);
  const draft = edits ?? latest;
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
      setError('Укажите разное время начала и окончания тихих часов.');
      return;
    }
    if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) {
      setError('Укажите целый дневной лимит от 1 до 50.');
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
        setNotice('Настройки уведомлений сохранены.');
        void refetch();
      } else if (result.code === 'CONFLICT') {
        setEdits(draft);
        setConflict(true);
        setError('Настройки уведомлений изменились. Загрузите текущие настройки перед новым сохранением.');
        void refetch();
      } else setError(result.message);
    } catch {
      setError('Не удалось сохранить настройки уведомлений. Повторите запрос.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <form className="assistants-push-form" aria-labelledby={headingId} aria-busy={busy || undefined}
    onSubmit={event => void save(event)} noValidate>
    <fieldset className="assistants-push-group" disabled={busy}>
      <legend>Режим</legend>
      {(Object.keys(modes) as SaveInput['mode'][]).map(mode => <label key={mode} className="assistants-snooze-option">
        <input type="radio" name={modeName} checked={draft.mode === mode} onChange={() => edit({ mode })} />
        {modes[mode]}
      </label>)}
    </fieldset>
    <fieldset className="assistants-push-group" disabled={busy}>
      <legend>Тихие часы</legend>
      <label className="assistants-snooze-option">
        <input type="checkbox" checked={draft.quiet} onChange={event => edit({ quiet: event.target.checked })} />
        Включить тихие часы
      </label>
      <div className="assistants-push-times">
        <label className="assistants-field">Начало
          <input className="assistants-control" type="time" step={300} value={draft.start} disabled={!draft.quiet}
            onChange={event => edit({ start: event.target.value })} />
        </label>
        <label className="assistants-field">Конец
          <input className="assistants-control" type="time" step={300} value={draft.end} disabled={!draft.quiet}
            onChange={event => edit({ end: event.target.value })} />
        </label>
      </div>
      <label className="assistants-field">Часовой пояс
        <select className="assistants-control" value={draft.timezone} onChange={event => edit({ timezone: event.target.value })}>
          {!timezones.includes(draft.timezone) && <option value={draft.timezone}>{draft.timezone}</option>}
          {timezones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
        </select>
      </label>
      <p className="assistants-hint">{quietHoursSummary(quietHours, draft.timezone, now)}</p>
    </fieldset>
    <label className="assistants-field">Лимит в день
      <input className="assistants-control assistants-push-limit" type="number" min={1} max={50} step={1} required
        value={draft.limit} disabled={busy} onChange={event => edit({ limit: event.target.value })} />
    </label>
    <p className="assistants-hint">отправлено сегодня: {settings.sentToday}</p>
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary" disabled={busy || conflict}>Сохранить</button>
      {conflict && <button type="button" className="assistants-button" onClick={() => {
        if (latest.revision <= draft.revision) { void refetch(); return; }
        setEdits(undefined);
        setConflict(false);
        setError('');
      }}>{latest.revision > draft.revision ? 'Загрузить текущие настройки' : 'Обновить данные'}</button>}
    </div>
    <p role="status" className="assistants-push-status">{notice}</p>
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </form>;
}

const registrationCommand = 'bb push-notifications add --token <expo-push-token> --platform ios|android --label <имя>';

function PushChannels({ status }: { status: RpcData<'pushStatus'> }) {
  const [copy, setCopy] = useState('');
  const { mobile, web, desktop } = status.channels;
  const register = status.hints.includes('register_mobile');
  const channelState = (enabled: boolean) => enabled ? 'включён' : 'выключен';
  const reach = pushReachText(status);

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(registrationCommand);
      setCopy('Команда скопирована.');
    } catch {
      setCopy('Скопируйте команду из текста выше.');
    }
  }

  return <>
    <dl className="assistants-push-channels">
      <dt>Телефон</dt><dd>устройств: {mobile.devices ?? 'неизвестно'} · {channelState(mobile.enabled)}</dd>
      <dt>Веб</dt><dd>{channelState(web.enabled)}</dd>
      <dt>Десктоп</dt><dd>{channelState(desktop.enabled)}</dd>
    </dl>
    <p className="assistants-hint">{reach}</p>
    {register && <>
      {(status.plugin === 'disabled' || status.plugin === 'missing') && <p className="assistants-hint">
        На телефон уведомления не придут: устройство не зарегистрировано
      </p>}
      <code className="assistants-push-command">{registrationCommand}</code>
      <button type="button" className="assistants-button" onClick={() => void copyCommand()}>Копировать команду</button>
      <p role="status" className="assistants-push-status">{copy}</p>
    </>}
    {(register || web.enabled || desktop.enabled) && <p className="assistants-hint">
      Веб и десктоп показывают уведомления, только пока bb открыт
    </p>}
  </>;
}

export function PushSettings({ assistantId, now }: { assistantId: string; now: number }) {
  const rpc = useRpc<typeof assistantsRpc>();
  const headingId = useId();
  const settings = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pushSettingsGet', input: { assistantId } });
  const status = experimental_useRpcQuery({ contract: assistantsRpc, method: 'pushStatus', input: {} });
  const data = settings.data?.ok ? settings.data.data : undefined;
  const settingsError = settings.data?.ok === false ? settings.data.message : settings.error ? 'Не удалось загрузить настройки уведомлений.' : '';
  const statusError = status.data?.ok === false ? status.data.message : status.error ? 'Не удалось загрузить состояние каналов.' : '';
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
        setTestError(result.code === 'LIMIT_REACHED' ? 'Проверку можно отправлять раз в минуту.' : result.message);
      } else {
        const names = result.data.channels.map(channel => channelNames[channel]);
        setTestNotice(names.length ? `Дошло: ${names.join(', ')}` : 'Не доставлено ни в один канал');
        void settings.refetch();
      }
    } catch {
      setTestError('Не удалось отправить проверочное уведомление.');
    } finally {
      testing.current = false;
      setTestBusy(false);
    }
  }

  return <section className="assistants-push-settings" aria-labelledby={headingId}>
    <h2 id={headingId} className="assistants-page-title">Уведомления на телефон</h2>
    {data && <DeliverySettings assistantId={assistantId} settings={data} now={now} refetch={settings.refetch} headingId={headingId} />}
    {settingsError && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{settingsError}</p>
      <button className="assistants-button" type="button" disabled={settings.isFetching} onClick={() => void settings.refetch()}>Повторить</button>
    </div>}
    {!data && !settingsError && <p role="status" className="assistants-hint">Загрузка настроек уведомлений…</p>}
    <div className="assistants-item-inset assistants-push-group">
      <h3>Каналы</h3>
      {status.data?.ok && <PushChannels status={status.data.data} />}
      {statusError && <div className="assistants-query-error">
        <p role="alert" className="assistants-error">{statusError}</p>
        <button className="assistants-button" type="button" disabled={status.isFetching} onClick={() => void status.refetch()}>Повторить</button>
      </div>}
      {!status.data && !statusError && <p role="status" className="assistants-hint">Загрузка каналов…</p>}
      <button className="assistants-button" type="button" aria-disabled={testBusy || undefined} aria-busy={testBusy || undefined}
        onClick={() => void sendTest()}>Отправить проверку</button>
      <p role="status" className="assistants-push-status">{testNotice}</p>
      {testError && <p role="alert" className="assistants-error">{testError}</p>}
    </div>
    {data && <div className="assistants-item-inset assistants-push-group">
      <h3>Последние уведомления</h3>
      {data.recent.length ? <ul className="assistants-push-recent">
        {data.recent.slice(0, 5).map(delivery => <li key={`${delivery.itemId}:${delivery.itemRevision}`}>
          <span>{reasons[delivery.reason]} · {deliveryText(delivery)}</span>
          <time className="assistants-hint" dateTime={new Date(delivery.at).toISOString()}>{fullTime(delivery.at)}</time>
        </li>)}
      </ul> : <p className="assistants-hint">Уведомлений пока нет</p>}
    </div>}
  </section>;
}
