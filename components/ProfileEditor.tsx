import { useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import {
  experimental_ProviderModelPicker as ProviderModelPicker, experimental_useRpcQuery, useRpc,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantAvatar, type AssistantPreferences, type AssistantProfile } from '../rpc.ts';
import { AvatarPicker } from './AvatarPicker.tsx';

const defaultPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };
const defaultLabel = 'По умолчанию в BB';
const instructionLimit = 3500;

function FirstChatPreferences({ value, onChange, disabled }: {
  value: AssistantPreferences;
  onChange: Dispatch<SetStateAction<AssistantPreferences>>;
  disabled: boolean;
}) {
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
  const [selectingModel, setSelectingModel] = useState(!!value.model);
  const fields = [
    ['projectId', 'Проект', catalog.data?.projects ?? []],
    ['hostId', 'Машина', catalog.data?.hosts ?? []],
  ] as const;

  return (
    <details className="assistants-preferences" open>
      <summary>Настройки первого чата</summary>
      <fieldset disabled={disabled} className="min-w-0">
        <div className="assistants-columns">
          {fields.map(([key, label, options]) => {
            const current = value[key];
            return (
              <label key={key} className="assistants-field">
                {label}
                <select className="assistants-control" value={current ?? ''}
                  onChange={event => {
                    const selected = event.target.value || null;
                    onChange(current => ({ ...current, [key]: selected }));
                  }}>
                  <option value="">{defaultLabel}</option>
                  {current && !options.some(option => option.id === current) && <option value={current}>{current}</option>}
                  {options.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
                </select>
              </label>
            );
          })}
        </div>
        <div className="assistants-field">
          <span>Модель</span>
          <div className="assistants-model">
            {selectingModel ? (
              <>
                <ProviderModelPicker
                  value={value.model ?? { providerId: '', model: '', reasoningLevel: 'low' }}
                  routing={value.hostId ? { kind: 'host', hostId: value.hostId } : undefined}
                  onChange={model => onChange(current => ({ ...current, model }))}
                  disabled={disabled}
                />
                <button type="button" className="assistants-button" onClick={() => {
                  setSelectingModel(false);
                  onChange(current => ({ ...current, model: null }));
                }}>{defaultLabel}</button>
              </>
            ) : (
              <>
                <span className="text-muted-foreground">{defaultLabel}</span>
                <button type="button" className="assistants-button" onClick={() => setSelectingModel(true)}>Выбрать модель</button>
              </>
            )}
          </div>
        </div>
        {catalog.error && (
          <div className="assistants-query-error">
            <p role="alert" className="assistants-error">Не удалось загрузить проекты и машины. {catalog.error.message}</p>
            <button type="button" className="assistants-button" disabled={catalog.isFetching}
              onClick={() => void catalog.refetch()}>Повторить</button>
          </div>
        )}
      </fieldset>
    </details>
  );
}

export function ProfileEditor({ profile, onSaved, onCancel, onDiscarded, onDiscardFailed }: {
  profile?: AssistantProfile;
  onSaved(id: string): Promise<void>;
  onCancel(): void;
  onDiscarded(id: string): Promise<void>;
  onDiscardFailed(): Promise<void>;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const inputId = useId();
  const [id] = useState(() => profile?.id ?? 'asst_' + crypto.randomUUID());
  const [name, setName] = useState(profile?.name ?? '');
  const [instructions, setInstructions] = useState(profile?.instructions ?? '');
  const [preferences, setPreferences] = useState(profile?.preferences ?? defaultPreferences);
  const [avatar, setAvatar] = useState<AssistantAvatar | null>(profile?.avatar ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const pending = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const restoreDiscardFocus = useRef(false);
  const isDraft = !profile?.threadId && !profile?.archived;
  const canDiscard = isDraft && !!profile?.id.startsWith('asst_');
  const confirming = canDiscard && confirmDiscard;
  const [nameError, setNameError] = useState(false);

  useLayoutEffect(() => {
    if (confirming) keepButton.current?.focus();
    else if (restoreDiscardFocus.current) {
      restoreDiscardFocus.current = false;
      discardButton.current?.focus();
    }
  }, [confirming]);

  async function apply(operation: () => Promise<void>, fallback: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirming) return;
    if (!name.trim()) {
      setNameError(true);
      nameField.current?.focus();
      return;
    }
    void apply(async () => {
      await rpc.call('save', { id, name, instructions, preferences: isDraft ? preferences : profile?.preferences ?? preferences, avatar });
      await onSaved(id);
    }, 'Не удалось сохранить профиль.');
  }

  function keep() {
    if (pending.current) return;
    restoreDiscardFocus.current = true;
    setConfirmDiscard(false);
  }

  function discard() {
    void apply(async () => {
      try {
        await rpc.call('discardDraft', { id });
      } catch (cause) {
        await onDiscardFailed();
        throw cause;
      }
      await onDiscarded(id);
    }, 'Не удалось удалить черновик.');
  }

  return (
    <div className="assistants-main-scroll">
      <form className="assistants-form" onSubmit={save} aria-busy={busy || undefined} onKeyDown={event => {
        if (event.key === 'Escape' && confirming && !pending.current) {
          event.preventDefault();
          event.stopPropagation();
          keep();
        }
      }}>
        <h2 className="assistants-page-title">{profile ? 'Настройки помощника' : 'Новый помощник'}</h2>
        <label className="assistants-field">
          Имя помощника
          <input ref={nameField} className="assistants-control" value={name} required maxLength={80} disabled={busy}
            data-assistants-focus="editor-name" aria-invalid={nameError}
            aria-describedby={nameError ? `${inputId}-name-error` : undefined}
            onChange={event => { setName(event.target.value); setNameError(false); }} />
          {nameError && <span id={`${inputId}-name-error`} className="assistants-error" role="alert">Введите имя помощника.</span>}
        </label>
        <AvatarPicker id={id} name={name} avatar={avatar} onChange={setAvatar} disabled={busy} />
        <div className="assistants-field">
          <div className="assistants-field-line">
            <label htmlFor={`${inputId}-instructions`}>Инструкции</label>
            <span className="assistants-counter">{instructions.length} / {instructionLimit}</span>
          </div>
          <textarea className="assistants-control" id={`${inputId}-instructions`} value={instructions}
            rows={3} maxLength={instructionLimit} disabled={busy}
            placeholder="Как помощнику отвечать и на что обращать внимание"
            onChange={event => setInstructions(event.target.value)} />
          {profile?.threadId && (
            <p className="assistants-hint">Инструкции применятся при следующем запуске сессии провайдера.</p>
          )}
        </div>
        {isDraft && <FirstChatPreferences value={preferences} onChange={setPreferences} disabled={busy} />}
        <div className="assistants-form-end">
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="submit" className="assistants-button assistants-primary" disabled={busy || confirming}>Сохранить профиль</button>
            <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={onCancel}>Отмена</button>
            {canDiscard && !confirming && (
              <button ref={discardButton} type="button" className="assistants-button assistants-quiet assistants-danger assistants-discard"
                disabled={busy} onClick={() => setConfirmDiscard(true)}>Удалить черновик</button>
            )}
          </div>
          {confirming && (
            <div className="assistants-confirm" role="group" aria-label="Подтверждение удаления">
              <span>Удалить черновик «{profile?.name}»?</span>
              <button ref={keepButton} type="button" className="assistants-button" disabled={busy} onClick={keep}>Оставить</button>
              <button type="button" className="assistants-button assistants-danger" disabled={busy} onClick={discard}>Удалить</button>
            </div>
          )}
        </div>
      </form>
    </div>
  );
}
