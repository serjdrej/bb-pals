import { useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type ReactNode, type Ref, type SetStateAction } from 'react';
import {
  experimental_ProviderModelPicker as ProviderModelPicker, experimental_useRpcQuery, useRpc, type PluginRpcResult,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantAvatar, type AssistantBlueprint, type AssistantPreferences, type AssistantProfile } from '../rpc.ts';
import { fullTime, omitUndefined, profilePresets } from '../ui-logic.ts';
import { AssistantAvatar as Avatar } from './AssistantAvatar.tsx';
import { AvatarPicker } from './AvatarPicker.tsx';
import { PushSettings } from './PushSettings.tsx';
import { AutonomySettings } from './AutonomySettings.tsx';
import { SaveAsTemplateDialog } from './SaveAsTemplateDialog.tsx';
import { ProjectModelPicker } from './ProjectModelPicker.tsx';

export const defaultPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };
const defaultLabel = 'По умолчанию в BB';
const instructionLimit = 3500;

class ProfileActionError extends Error {}

export function FirstChatPreferences({ value, onChange, disabled, modelRationale }: {
  value: AssistantPreferences;
  onChange: Dispatch<SetStateAction<AssistantPreferences>>;
  disabled: boolean;
  modelRationale?: { value: string; onChange(value: string): void };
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
                {value.hostId && value.projectId ? <ProjectModelPicker key={JSON.stringify([value.hostId, value.projectId])}
                  route={{ kind: 'host', hostId: value.hostId, projectId: value.projectId }} value={value.model}
                  onChange={model => onChange(current => ({ ...current, model }))} disabled={disabled} /> : <ProviderModelPicker
                  value={value.model ?? { providerId: '', model: '', reasoningLevel: 'low' }}
                  routing={value.hostId ? { kind: 'host', hostId: value.hostId } : undefined}
                  onChange={model => onChange(current => ({ ...current, model }))}
                  disabled={disabled}
                />}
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
          {modelRationale && <label className="assistants-field">Почему выбрана эта модель
            <textarea className="assistants-control" rows={2} maxLength={240} value={modelRationale.value}
              onChange={event => modelRationale.onChange(event.target.value)} />
          </label>}
        </div>
        {catalog.error && (
          <div className="assistants-query-error">
            <p role="alert" className="assistants-error">Не удалось загрузить проекты и машины.</p>
            <button type="button" className="assistants-button" disabled={catalog.isFetching}
              onClick={() => void catalog.refetch()}>Повторить</button>
          </div>
        )}
      </fieldset>
    </details>
  );
}

type ProfileFieldsValue = AssistantBlueprint['profile'];

function ProfileFields({ id, value, onChange, disabled, nameField, nameError, preferences, children }: {
  id: string;
  value: ProfileFieldsValue;
  onChange(patch: Partial<ProfileFieldsValue>): void;
  disabled: boolean;
  nameField?: Ref<HTMLInputElement>;
  nameError?: boolean;
  preferences?: boolean;
  children?: ReactNode;
}) {
  const inputId = useId();
  return <>
    <label className="assistants-field">
      Имя помощника
      <input ref={nameField} className="assistants-control" value={value.name} required maxLength={80} disabled={disabled}
        data-assistants-focus="editor-name" aria-invalid={nameError}
        aria-describedby={nameError ? inputId + '-name-error' : undefined}
        onChange={event => onChange({ name: event.target.value })} />
      {nameError && <span id={inputId + '-name-error'} className="assistants-error" role="alert">Введите имя помощника.</span>}
    </label>
    <AvatarPicker id={id} name={value.name} avatar={value.avatar} disabled={disabled}
      onChange={update => onChange({ avatar: typeof update === 'function' ? update(value.avatar) : update })} />
    <div className="assistants-field">
      <div className="assistants-field-line">
        <label htmlFor={inputId}>Инструкции / SOP</label>
        <span className="assistants-counter">{value.instructions.length} / {instructionLimit}</span>
      </div>
      <textarea className="assistants-control" id={inputId} value={value.instructions}
        rows={3} maxLength={instructionLimit} disabled={disabled}
        placeholder="Как помощнику отвечать и на что обращать внимание"
        onChange={event => onChange({ instructions: event.target.value })} />
      {children}
    </div>
    {preferences && <FirstChatPreferences value={value.preferences} disabled={disabled}
      onChange={update => onChange({ preferences: typeof update === 'function' ? update(value.preferences) : update })} />}
  </>;
}

type Preset = (typeof profilePresets)[number];
type ArchivePreview = Extract<PluginRpcResult<typeof assistantsRpc.archivePreview>, { ok: true }>['data'];

const archiveWatchLabels = {
  enabled: 'Расписание активно.',
  paused: 'Расписание на паузе.',
  unbound: 'Наблюдение не привязано.',
  unknown: 'Состояние связанного расписания неизвестно.',
};
const archiveRoutineLabels = {
  enabled: 'Будет приостановлена', paused: 'На паузе', unbound: 'Расписание не привязано', error: 'Требует проверки',
};

type ProfileEditorProps = {
  profile?: AssistantProfile;
  now: number;
  onSaved(id: string): Promise<void>;
  onCancel(): void;
  onDiscarded(id: string): Promise<void>;
  onRefresh(): Promise<void>;
  onCloned(id: string): Promise<void>;
  onArchived(id: string, notice?: string): Promise<void>;
  onRoutines(): void;
  onAdapt?(): void;
};

export function ProfileEditor(props: ProfileEditorProps | { imported: Parameters<typeof ProfileFields>[0] }) {
  if ('imported' in props) return <ProfileFields {...props.imported} preferences={props.imported.preferences ?? true} />;
  return <StandaloneProfileEditor {...props} />;
}

function StandaloneProfileEditor({ profile, now, onSaved, onCancel, onDiscarded, onRefresh, onCloned, onArchived, onRoutines,
  onAdapt }: ProfileEditorProps) {
  const rpc = useRpc<typeof assistantsRpc>();
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [id] = useState(() => profile?.id ?? 'asst_' + crypto.randomUUID());
  const [name, setName] = useState(profile?.name ?? '');
  const [instructions, setInstructions] = useState(profile?.instructions ?? '');
  const [instructionsBase, setInstructionsBase] = useState(() => ({
    revision: profile?.instructionsRevision ?? 0,
    updatedAt: profile?.instructionsUpdatedAt ?? null,
    profileRevision: profile?.profileRevision ?? 0,
  }));
  const [instructionsConflict, setInstructionsConflict] = useState<AssistantProfile>();
  const [preferences, setPreferences] = useState(profile?.preferences ?? defaultPreferences);
  const [avatar, setAvatar] = useState<AssistantAvatar | null>(profile ? profile.avatar : profilePresets[0].avatar);
  const [preset, setPreset] = useState<Preset>(profilePresets[0]);
  const [nextPreset, setNextPreset] = useState<Preset>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [archive, setArchive] = useState<{ preview: ArchivePreview; mode?: 'script' | 'agent' }>();
  const cloneRequest = useRef<{ draftId: string; uncertain: boolean }>(undefined);
  const pending = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const restoreDiscardFocus = useRef(false);
  const archiveButton = useRef<HTMLButtonElement>(null);
  const cancelArchiveButton = useRef<HTMLButtonElement>(null);
  const restoreArchiveFocus = useRef(false);
  const isDraft = !profile?.threadId && !profile?.archived;
  const canDiscard = isDraft && !!profile?.id.startsWith('asst_');
  const confirming = canDiscard && confirmDiscard;
  const canArchive = !!profile?.threadId;
  const preview = canArchive && archive?.preview.threadId === profile?.threadId ? archive : undefined;
  const dirty = !!profile && (name !== profile.name || instructions !== profile.instructions ||
    JSON.stringify(avatar) !== JSON.stringify(profile.avatar) || JSON.stringify(preferences) !== JSON.stringify(profile.preferences));
  const editedPresetFields = {
    name: name !== preset.name,
    instructions: instructions !== preset.instructions,
    avatar: JSON.stringify(avatar) !== JSON.stringify(preset.avatar),
  };
  const [nameError, setNameError] = useState(false);

  useLayoutEffect(() => {
    if (confirming) keepButton.current?.focus();
    else if (restoreDiscardFocus.current) {
      restoreDiscardFocus.current = false;
      discardButton.current?.focus();
    }
  }, [confirming]);

  useLayoutEffect(() => {
    if (busy) return;
    if (preview) cancelArchiveButton.current?.focus();
    else if (restoreArchiveFocus.current) {
      restoreArchiveFocus.current = false;
      archiveButton.current?.focus();
    }
  }, [preview, busy]);

  async function apply(operation: () => Promise<void>, fallback: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof ProfileActionError ? cause.message : fallback);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirming || preview || nextPreset || instructionsConflict) return;
    if (!name.trim()) {
      setNameError(true);
      nameField.current?.focus();
      return;
    }
    void apply(async () => {
      try {
        await rpc.call('save', omitUndefined({
          id, name, instructions, preferences, avatar,
          expectedInstructionsRevision: instructionsBase.revision,
          expectedProfileRevision: instructionsBase.profileRevision,
        }));
      } catch (cause) {
        // The legacy save RPC returns its success shape directly. Confirm conflicts by reading the saved revision.
        const latest = profile && (await rpc.call('list', {}).catch(() => undefined))?.find(item => item.id === id);
        if (!latest || (latest.instructionsRevision === instructionsBase.revision &&
          latest.profileRevision === instructionsBase.profileRevision)) throw cause;
        setInstructionsConflict(latest);
        return;
      }
      await onSaved(id);
    }, 'Не удалось сохранить профиль.');
  }

  function resolveProfileConflict(latest: AssistantProfile, useLatest: boolean) {
    if (useLatest) {
      setName(latest.name);
      setAvatar(latest.avatar);
      setInstructions(latest.instructions);
    }
    if (useLatest || !isDraft) setPreferences(latest.preferences);
    setInstructionsBase({ revision: latest.instructionsRevision, updatedAt: latest.instructionsUpdatedAt,
      profileRevision: latest.profileRevision });
    setInstructionsConflict(undefined);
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
        await onRefresh();
        throw cause;
      }
      await onDiscarded(id);
    }, 'Не удалось удалить черновик.');
  }

  function applyPreset(next: Preset, keepEdits = false) {
    setPreset(next);
    setNextPreset(undefined);
    if (!keepEdits || !editedPresetFields.name) setName(next.name);
    if (!keepEdits || !editedPresetFields.instructions) setInstructions(next.instructions);
    if (!keepEdits || !editedPresetFields.avatar) setAvatar(next.avatar);
    setNameError(false);
    if (next.name === '') nameField.current?.focus();
  }

  function choosePreset(next: Preset) {
    if (next === preset) {
      setNextPreset(undefined);
      if (next.name === '') nameField.current?.focus();
      return;
    }
    if (Object.values(editedPresetFields).some(Boolean)) setNextPreset(next);
    else applyPreset(next);
  }

  function clone() {
    void apply(async () => {
      const request = cloneRequest.current ??= { draftId: 'asst_' + crypto.randomUUID(), uncertain: false };
      async function recoverDraft() {
        const profiles = await rpc.call('list', {}).catch(() => undefined);
        return profiles?.some(item => item.id === request.draftId && !item.threadId && !item.archived);
      }
      const response = await rpc.call('cloneProfile', { id, draftId: request.draftId }).catch(() => undefined);
      if (!response) {
        request.uncertain = true;
        if (!await recoverDraft()) throw new ProfileActionError('Не удалось подтвердить создание черновика. Повторите клонирование.');
      } else if (!response.ok) {
        if (!(response.code === 'CONFLICT' && request.uncertain && await recoverDraft())) {
          throw new ProfileActionError(response.message);
        }
      }
      request.uncertain = true;
      await onCloned(request.draftId);
    }, 'Не удалось клонировать профиль.');
  }

  function cancelArchive() {
    restoreArchiveFocus.current = true;
    setArchive(undefined);
    setError('');
  }

  function prepareArchive() {
    void apply(async () => {
      const response = await rpc.call('archivePreview', { id });
      if (!response.ok) throw new ProfileActionError(response.message);
      if (response.data.threadId !== profile?.threadId) {
        await onRefresh();
        throw new ProfileActionError('Чат профиля изменился. Повторите запрос.');
      }
      if (response.data.archived) {
        await onArchived(id);
        return;
      }
      const watch = response.data.watch === 'enabled' || response.data.watch === 'paused'
        ? await rpc.call('watchGet', { id }).catch(() => undefined)
        : undefined;
      setArchive({ preview: response.data, mode: watch?.ok && watch.data.state === 'ready' ? watch.data.mode : undefined });
    }, 'Не удалось проверить последствия архивации.');
  }

  function setArchived(archived: boolean, expectedThreadId: string) {
    void apply(async () => {
      const response = await rpc.call('setArchived', { id, expectedThreadId, archived, confirmCascade: archived });
      if (!response.ok) {
        if (response.code === 'CONFLICT' || response.code === 'TARGET_CHANGED') {
          cancelArchive();
          await onRefresh();
        }
        throw new ProfileActionError(response.message);
      }
      let notice: string | undefined;
      if (archived && preview?.mode === 'agent') {
        const watch = await rpc.call('watchGet', { id }).catch(() => undefined);
        notice = archiveWatchLabels[watch?.ok && watch.data.state === 'ready' ? (watch.data.enabled ? 'enabled' : 'paused') : 'unknown'];
      }
      if (response.data.routineFailures?.length) {
        const failed = response.data.routineFailures.map(({ routineId, code }) => {
          const name = preview?.preview.routines?.find(row => row.routineId === routineId)?.name ?? routineId;
          return `${name} (${code})`;
        }).join(', ');
        notice = [notice, 'Не удалось приостановить рутины · ' + failed].filter(Boolean).join(' · ');
      }
      await onArchived(response.data.id, notice);
    }, archived ? 'Не удалось архивировать чат.' : 'Не удалось вернуть чат из архива.');
  }

  return (
    <div className="assistants-main-scroll">
      <form className="assistants-form" onSubmit={save} aria-busy={busy || undefined} onKeyDown={event => {
        if (event.key === 'Escape' && (confirming || preview || nextPreset) && !pending.current) {
          event.preventDefault();
          event.stopPropagation();
          if (confirming) keep();
          else if (preview) cancelArchive();
          else setNextPreset(undefined);
        }
      }}>
        <h2 className="assistants-page-title">{profile ? 'Настройки помощника' : 'Новый помощник'}</h2>
        {!profile && <fieldset className="assistants-presets" disabled={busy}>
          <legend>Пресеты</legend>
          <div className="assistants-preset-options">
            {profilePresets.map(item => (
              <button key={item.label} type="button" className="assistants-button" aria-pressed={item === preset}
                onClick={() => choosePreset(item)}>
                <Avatar profileId={id} avatar={item.avatar} size={24} />{item.label}
              </button>
            ))}
          </div>
          {nextPreset && <div className="assistants-confirm" role="group" aria-label="Смена пресета">
            <span>Применить «{nextPreset.label}» к полям, которые вы изменили?</span>
            <button type="button" className="assistants-button" onClick={() => applyPreset(nextPreset)}>Заменить изменённые поля</button>
            <button type="button" className="assistants-button" onClick={() => applyPreset(nextPreset, true)}>Оставить свой ввод</button>
          </div>}
        </fieldset>}
        <ProfileFields id={id} value={{ name, instructions, avatar, preferences }} disabled={busy}
          nameField={nameField} nameError={nameError} preferences={isDraft} onChange={patch => {
            if (patch.name !== undefined) { setName(patch.name); setNameError(false); }
            if (patch.instructions !== undefined) setInstructions(patch.instructions);
            if (patch.avatar !== undefined) setAvatar(patch.avatar);
            if (patch.preferences) setPreferences(patch.preferences);
          }}>
          {profile && <p className="assistants-hint">
            Ревизия {instructionsBase.revision} · {instructionsBase.updatedAt === null ? 'До обновления на 0.5.1' : fullTime(instructionsBase.updatedAt)}
          </p>}
          {instructionsConflict && <div className="assistants-item-inset">
            <p role="alert">Профиль изменился после открытия редактора. Ваш ввод сохранён.</p>
            <p className="assistants-hint">«{instructionsConflict.name}» · Ревизия {instructionsConflict.profileRevision} · {
              instructionsConflict.instructionsUpdatedAt === null ? 'До обновления на 0.5.1' : fullTime(instructionsConflict.instructionsUpdatedAt)
            }</p>
            <p className="assistants-note-body">{instructionsConflict.instructions || 'Инструкции пусты'}</p>
            <div className="assistants-actions">
              <button type="button" className="assistants-button" disabled={busy}
                onClick={() => resolveProfileConflict(instructionsConflict, false)}>Оставить мой ввод</button>
              <button type="button" className="assistants-button" disabled={busy}
                onClick={() => resolveProfileConflict(instructionsConflict, true)}>Взять текущий профиль</button>
            </div>
          </div>}
          {profile?.threadId && (
            <p className="assistants-hint">Инструкции применятся при следующем запуске сессии провайдера.</p>
          )}
        </ProfileFields>
        <div className="assistants-form-end">
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="submit" className="assistants-button assistants-primary"
              disabled={busy || confirming || !!preview || !!nextPreset || !!instructionsConflict}>Сохранить профиль</button>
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
        {profile && <div className="assistants-profile-lifecycle">
          {onAdapt && !profile.archived && <button type="button" className="assistants-button"
            disabled={busy || dirty || confirming || !!preview || !!profile.rootStartPending} onClick={onAdapt}>Адаптировать через интервью</button>}
          <button type="button" className="assistants-button" disabled={busy || confirming || !!preview}
            onClick={() => setSavingTemplate(true)}>Сохранить как шаблон</button>
          <button type="button" className="assistants-button" disabled={busy || confirming || !!preview} onClick={clone}>
            {dirty ? 'Клонировать сохранённый профиль' : 'Клонировать профиль'}
          </button>
          {profile.threadId && !preview && (profile.archived ? (
            <button ref={archiveButton} type="button" className="assistants-button" disabled={busy}
              onClick={() => setArchived(false, profile.threadId!)}>Вернуть из архива</button>
          ) : (
            <button ref={archiveButton} type="button" className="assistants-button assistants-danger" disabled={busy}
              onClick={prepareArchive}>В архив</button>
          ))}
          {preview && (
            <div className="assistants-confirm assistants-archive-confirm" role="group" aria-label="Подтверждение архивации">
              <p>Видимые зависимые треды · {preview.preview.visibleDependentCount ?? 'число недоступно'}. Вместе с чатом BB может архивировать и скрытые зависимые треды.</p>
              <p>{archiveWatchLabels[preview.preview.watch]}</p>
              {!!preview.preview.routines?.length && <ul>{preview.preview.routines.map(row =>
                <li key={row.routineId}>{row.name} · {archiveRoutineLabels[row.state]}</li>)}</ul>}
              {preview.preview.watch === 'enabled' && (preview.mode === 'script'
                ? <p>Расписание продолжит запускаться и может попытаться отправить сообщение в архивный чат</p>
                : preview.mode === 'agent' ? <p>BB может отключить расписание, если чат указан получателем.</p>
                  : <p>Сценарий может продолжить запуски после архивации чата.</p>)}
              <div className="assistants-actions">
                <button ref={cancelArchiveButton} type="button" className="assistants-button" disabled={busy} onClick={cancelArchive}>Оставить</button>
                {(preview.preview.watch !== 'unbound' || !!preview.preview.routines?.length) &&
                  <button type="button" className="assistants-button" disabled={busy} onClick={onRoutines}>Открыть рутины</button>}
                <button type="button" className="assistants-button assistants-danger" disabled={busy}
                  onClick={() => setArchived(true, preview.preview.threadId)}>Архивировать чат</button>
              </div>
            </div>
          )}
        </div>}
      </form>
      {profile && savingTemplate && <SaveAsTemplateDialog profile={profile} onClose={() => setSavingTemplate(false)} />}
      {profile && <AutonomySettings key={profile.id} assistantId={profile.id} now={now} />}
      {profile && <PushSettings assistantId={profile.id} now={now} />}
    </div>
  );
}
