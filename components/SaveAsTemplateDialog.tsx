import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, templateContent, type AssistantProfile, type RpcData, type RpcInput } from '../rpc.ts';
import { templateExportSelection } from '../ui-logic.ts';
import { useRoutineAction } from './RoutinesPanel.tsx';
import { TemplateTextPreview } from './TemplateTextPreview.tsx';

type Selection = RpcInput<'templateSavePreview'>;
type Preview = RpcData<'templateSavePreview'>;

export function SaveAsTemplateDialog({ profile, onClose }: { profile: AssistantProfile; onClose(): void }) {
  const rpc = useRpc<typeof assistantsRpc>();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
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
      else { setPreview(previous => previous ? { ...previous, key: '' } : undefined); setReadError(result.message); }
    } catch { setReadError('Не удалось загрузить предпросмотр.'); }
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

  return <dialog ref={dialog} className="assistants-template-dialog" aria-label="Сохранить как шаблон"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form className="assistants-template-form" onSubmit={submit}>
      <h2 className="assistants-page-title">Сохранить как шаблон</h2>
      {saved ? <>
        <p role="status">Шаблон сохранён в разделе «Мои шаблоны».</p>
        <button type="button" className="assistants-button assistants-primary" onClick={onClose}>Готово</button>
      </> : <>
        <p className="assistants-hint">В шаблон попадут выбранные данные сохранённого профиля.</p>
        <fieldset disabled={busy}>
          {([['name', 'Название', 80], ['description', 'Описание', 400], ['category', 'Категория', 40]] as const)
            .map(([key, label, maxLength]) => <label className="assistants-field" key={key}>{label}
              <input className="assistants-control" required={key === 'name'} maxLength={maxLength} value={metadata[key]}
                onChange={event => setMetadata({ ...metadata, [key]: event.target.value })} />
            </label>)}
          <div className="assistants-template-options">
            {([['instructions', 'Инструкция'], ['avatar', 'Аватар'], ['push', 'Push-политика']] as const)
              .map(([key, label]) => <label className="assistants-routine-check" key={key}>
                <input type="checkbox" checked={selection.selection[key]} onChange={event => setSelection({
                  ...selection, selection: { ...selection.selection, [key]: event.target.checked },
                })} /> {label}
              </label>)}
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.includeTargets}
              onChange={event => setSelection({ ...selection, includeTargets: event.target.checked })} /> Цели GitHub</label>
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.modelMode === 'exact'}
              disabled={!profile.preferences.model} onChange={event => setSelection({
                ...selection, modelMode: event.target.checked ? 'exact' : 'tier',
              })} /> Точная модель и параметры запуска</label>
            <label className="assistants-routine-check"><input type="checkbox" checked={selection.includePlacement}
              onChange={event => setSelection({ ...selection, includePlacement: event.target.checked })} /> Проект и машина</label>
          </div>
          {options && ([
            ['memoryIds', 'Блоки памяти', options.memory],
            ['routineIds', 'Рутины', options.routines],
            ['seedIds', 'Заготовки', options.seeds],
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
          В выбранных данных обнаружен секрет. Исключите поле или исправьте исходные данные. Поля: {current.secretFields.join(', ')}.
        </p> : content?.success && <TemplateTextPreview template={content.data} />}
        {(readError || action.error) && <p role="alert" className="assistants-error">{readError || action.error}</p>}
        <div className="assistants-actions">
          <button type="button" className="assistants-button" disabled={busy} onClick={() => void read()}>
            {preview ? 'Обновить предпросмотр' : 'Предпросмотр'}
          </button>
          <button className="assistants-button assistants-primary" type="submit"
            disabled={busy || !content?.success || !!current?.secretFields.length}>Сохранить шаблон</button>
          <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={onClose}>Отмена</button>
        </div>
      </>}
    </form>
  </dialog>;
}
