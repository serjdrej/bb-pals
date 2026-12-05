import { useLocale } from './LocaleContext.tsx';
import { useState, type FormEvent } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, templateContent, type AssistantProfile, type RpcData, type RpcInput } from '../rpc.ts';
import { templateExportSelection } from '../ui-logic.ts';
import { useRoutineAction } from './RoutinesPanel.tsx';
import { TemplateTextPreview } from './TemplateTextPreview.tsx';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';

type Selection = RpcInput<'templateSavePreview'>;
type Preview = RpcData<'templateSavePreview'>;

export function SaveAsTemplateDialog({ profile, onClose }: { profile: AssistantProfile; onClose(): void }) {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const [selection, setSelection] = useState(() => templateExportSelection(profile.id));
  const [metadata, setMetadata] = useState({ name: profile.name, description: '', category: '' });
  const [preview, setPreview] = useState<{ key: string; data: Preview }>();
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const [saved, setSaved] = useState(false);
  const action = useRoutineAction(() => {});
  const selectionKey = JSON.stringify(selection);
  const current = preview?.key === selectionKey ? preview.data : undefined;
  const busy = action.busy || reading;
  const options = preview?.data.options;
  const content = current && templateContent.safeParse({ ...current.template, ...metadata });

  async function read() {
    if (busy) return;
    setReading(true);
    setReadError('');
    try {
      const result = await rpc.call('templateSavePreview', selection);
      if (result.ok) setPreview({ key: selectionKey, data: result.data });
      else { setPreview(previous => previous ? { ...previous, key: '' } : undefined); setReadError(rpcMessage(result)); }
    } catch { setReadError(t('previewLoadFailed')); }
    finally { setReading(false); }
  }

  function toggle(field: 'memoryIds' | 'routineIds' | 'seedIds', id: string, checked: boolean) {
    setSelection(previous => ({ ...previous,
      [field]: checked ? [...previous[field], id] : previous[field].filter(value => value !== id) }));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!current || current.secretFields.length || !content?.success) return;
    const input = { ...selection, template: content.data, sourceRevisions: current.sourceRevisions };
    void action.run(input, requestId => rpc.call('templateCreate', { ...input, requestId }), () => setSaved(true));
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent hideCloseButton className="assistants-template-dialog assistants-overlay-tokens max-h-[85vh] max-w-2xl overflow-y-auto" aria-label={t('saveAsTemplate')} aria-describedby={undefined}>
    <form className="assistants-template-form" onSubmit={submit}>
      <DialogTitle className="assistants-page-title">{t('saveAsTemplate')}</DialogTitle>
      {saved ? <>
        <p role="status">{t('templateSaved')}</p>
        <button type="button" className="assistants-button assistants-primary" onClick={onClose}>{t('done')}</button>
      </> : <>
        <p className="assistants-hint">{t('templateUsesSelectedData')}</p>
        <fieldset disabled={busy}>
          {([['name', t('name'), 80], ['description', t('description'), 400], ['category', t('category'), 40]] as const)
            .map(([key, label, maxLength]) => <label className="assistants-field" key={key}>{label}
              <input className="assistants-control" required={key === 'name'} maxLength={maxLength} value={metadata[key]}
                onChange={event => setMetadata({ ...metadata, [key]: event.target.value })} />
            </label>)}
          <div className="assistants-template-options">
            {([['instructions', t('instruction')], ['avatar', t('avatar')], ['push', t('pushPolicy')]] as const)
              .map(([key, label]) => <label className="assistants-routine-check" key={key}>
                <input type="checkbox" checked={selection.selection[key]} onChange={event => setSelection({
                  ...selection, selection: { ...selection.selection, [key]: event.target.checked },
                })} /> {label}
              </label>)}
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.includeTargets}
              onChange={event => setSelection({ ...selection, includeTargets: event.target.checked })} /> {t('githubTargets')}</label>
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.modelMode === 'exact'}
              disabled={!profile.preferences.model} onChange={event => setSelection({
                ...selection, modelMode: event.target.checked ? 'exact' : 'tier',
              })} /> {t('exactModelAndLaunchSettings')}</label>
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.includePlacement}
              onChange={event => setSelection({ ...selection, includePlacement: event.target.checked })} /> {t('projectAndHost')}</label>
          </div>
          {options && ([
            ['memoryIds', t('memoryBlocks'), options.memory],
            ['routineIds', t('routines'), options.routines],
            ['seedIds', t('seeds'), options.seeds],
          ] as const).map(([field, label, items]) => !!items.length && <fieldset key={field} className="assistants-template-options">
            <legend>{label}</legend>
            {items.map(item => {
              const reason = 'unavailableReason' in item ? item.unavailableReason : null;
              const selected = selection[field].includes(item.id);
              const limit = field !== 'memoryIds' && selection.routineIds.length + selection.seedIds.length >= 8;
              return <label className="assistants-routine-check" key={item.id}>
                <input type="checkbox" checked={selected} disabled={!!reason || (!selected && limit)}
                  onChange={event => toggle(field, item.id, event.target.checked)} />
                {item.name}{reason && <span className="assistants-hint"> · {reason}</span>}
              </label>;
            })}
          </fieldset>)}
        </fieldset>
        {current?.secretFields.length ? <p role="alert" className="assistants-error">
          {t('templateSecretFields', { fields: current.secretFields.join(', ') })}
        </p> : content?.success && <TemplateTextPreview template={content.data} />}
        {(readError || action.error) && <p role="alert" className="assistants-error">{readError || action.error}</p>}
        <div className="assistants-actions">
          <button type="button" className="assistants-button" disabled={busy} onClick={() => void read()}>
            {preview ? t('refreshPreview') : t('preview')}
          </button>
          <button className="assistants-button assistants-primary" type="submit"
            disabled={busy || !content?.success || !!current?.secretFields.length}>{t('saveTemplate')}</button>
          <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={onClose}>{t('cancel')}</button>
        </div>
      </>}
    </form>
    </DialogContent>
  </Dialog>;
}
