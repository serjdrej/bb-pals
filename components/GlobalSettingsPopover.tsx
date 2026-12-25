import { LocaleSwitcher, useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { useState, type FormEvent } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type TodaySnapshot } from '../rpc.ts';
import { todayInputs } from '../ui-logic.ts';
import { PanelIcon } from './PanelUi.tsx';
import { useTodayAction } from './use-today-action.ts';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function GlobalSettings({ settings, refetch }: { settings: TodaySnapshot['budgetAndQuotas']; refetch(): Promise<void> }) {
  const { t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useTodayAction(refetch);
  const [confirmed, setConfirmed] = useState<RpcData<'globalSettingsSave'>>();
  const [draft, setDraft] = useState<{ maxParallel: string; retention: string; revision: number }>();
  const current = confirmed && confirmed.revision > settings.revision ? confirmed : settings;
  const values = draft ?? { maxParallel: String(current.maxParallel), retention: String(current.decisionRetentionDays), revision: current.revision };
  const conflict = draft !== undefined && values.revision !== current.revision;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || conflict) return;
    const maxParallel = Number(values.maxParallel), retention = Number(values.retention);
    const response = await action.run(JSON.stringify(values), id =>
      rpc.call('globalSettingsSave', todayInputs.settings(values.revision, id, maxParallel, retention)));
    if (response) {
      toast.success(t('settingsSaved'));
      setConfirmed(response);
      setDraft(undefined);
    }
  }

  return <Popover>
    <PopoverTrigger asChild><button type="button" className="assistants-button assistants-quiet assistants-console-settings-trigger" aria-label={t('settings')} title={t('globalSettings')}>
      <PanelIcon name="settings" /><span>{t('settings')}</span>
    </button></PopoverTrigger>
    <PopoverContent className="today-popover assistants-overlay-tokens" align="end" aria-label={t('globalSettings')} mobileTitle={t('globalSettings')}>
      <LocaleSwitcher />
      <form onSubmit={event => void save(event)} className="assistants-console-fields">
        <label>{t('parallelLaunches')}<input className="assistants-control" type="number" min={1} max={10} required
          disabled={action.busy} value={values.maxParallel} onChange={e => setDraft({ ...values, maxParallel: e.target.value })} /></label>
        <label>{t('decisionRetention')}<input className="assistants-control" type="number" min={7} max={365} required
          disabled={action.busy} value={values.retention} onChange={e => setDraft({ ...values, retention: e.target.value })} /></label>
        <div className="assistants-console-actions">
          <button className="assistants-button" type="submit" disabled={action.busy || !draft || conflict}>{t('save')}</button>
          {conflict && <button className="assistants-button" type="button" onClick={() => setDraft(undefined)}>{t('loadCurrentValues')}</button>}
        </div>
      </form>
      {conflict && <p role="status">{t('globalSettingsConflict')}</p>}
      {action.error && <p role="alert" className="assistants-console-error">{action.error}</p>}
    </PopoverContent>
  </Popover>;
}
