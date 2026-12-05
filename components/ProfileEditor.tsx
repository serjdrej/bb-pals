import { useLocale } from './LocaleContext.tsx';
import { useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type ReactNode, type Ref, type SetStateAction } from 'react';
import {
  experimental_ProviderModelPicker as ProviderModelPicker, experimental_useRpcQuery, useRpc, type PluginRpcResult,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantAvatar, type AssistantBlueprint, type AssistantPreferences, type AssistantProfile } from '../rpc.ts';
import { fullTime, omitUndefined, localizedProfilePresets, profilePresets } from '../ui-logic.ts';
import { AssistantAvatar as Avatar } from './AssistantAvatar.tsx';
import { AvatarPicker } from './AvatarPicker.tsx';
import { PushSettings } from './PushSettings.tsx';
import { AutonomySettings } from './AutonomySettings.tsx';
import { SaveAsTemplateDialog } from './SaveAsTemplateDialog.tsx';
import { ProjectModelPicker } from './ProjectModelPicker.tsx';

export const defaultPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };
const instructionLimit = 3500;

class ProfileActionError extends Error {}

export function FirstChatPreferences({ value, onChange, disabled, modelRationale }: {
  value: AssistantPreferences;
  onChange: Dispatch<SetStateAction<AssistantPreferences>>;
  disabled: boolean;
  modelRationale?: { value: string; onChange(value: string): void };
}) {
  const { t } = useLocale();
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
  const defaultLabel = t('bbDefault');
  const [selectingModel, setSelectingModel] = useState(!!value.model);
  const fields = [
    ['projectId', t('project'), catalog.data?.projects ?? []],
    ['hostId', t('host'), catalog.data?.hosts ?? []],
  ] as const;

  return (
    <details className="assistants-preferences" open>
      <summary>{t('firstChatSettings')}</summary>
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
          <span>{t('model')}</span>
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
                <button type="button" className="assistants-button" onClick={() => setSelectingModel(true)}>{t('chooseModel')}</button>
              </>
            )}
          </div>
          {modelRationale && <label className="assistants-field">{t('modelRationale')}
            <textarea className="assistants-control" rows={2} maxLength={240} value={modelRationale.value}
              onChange={event => modelRationale.onChange(event.target.value)} />
          </label>}
        </div>
        {catalog.error && (
          <div className="assistants-query-error">
            <p role="alert" className="assistants-error">{t('projectsAndHostsFailed')}</p>
            <button type="button" className="assistants-button" disabled={catalog.isFetching}
              onClick={() => void catalog.refetch()}>{t('retry')}</button>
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
  const { t } = useLocale();
  const inputId = useId();
  return <>
    <label className="assistants-field">
      {t('palName')}
      <input ref={nameField} className="assistants-control" value={value.name} required maxLength={80} disabled={disabled}
        data-assistants-focus="editor-name" aria-invalid={nameError}
        aria-describedby={nameError ? inputId + '-name-error' : undefined}
        onChange={event => onChange({ name: event.target.value })} />
      {nameError && <span id={inputId + '-name-error'} className="assistants-error" role="alert">{t('palNameRequired')}</span>}
    </label>
    <AvatarPicker id={id} name={value.name} avatar={value.avatar} disabled={disabled}
      onChange={update => onChange({ avatar: typeof update === 'function' ? update(value.avatar) : update })} />
    <div className="assistants-field">
      <div className="assistants-field-line">
        <label htmlFor={inputId}>{t('instructions')}</label>
        <span className="assistants-counter">{value.instructions.length} / {instructionLimit}</span>
      </div>
      <textarea className="assistants-control" id={inputId} value={value.instructions}
        rows={3} maxLength={instructionLimit} disabled={disabled}
        placeholder={t('instructionsPlaceholder')}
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
  enabled: 'scheduleActive',
  paused: 'schedulePaused',
  unbound: 'watchNotLinked',
  unknown: 'linkedScheduleUnknown',
} as const;
const archiveRoutineLabels = {
  enabled: 'willPause', paused: 'paused', unbound: 'scheduleNotLinked', error: 'needsCheck',
} as const;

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
  const { locale, t, rpcMessage } = useLocale();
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
  const [confirmDelete, setConfirmDelete] = useState(false);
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
  const isDraft = !profile?.threadId && !profile?.archived && !profile?.rootUnavailable;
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
    }, t('saveProfileFailed'));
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
    }, t('deleteDraftFailed'));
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
    if (next.avatar.presetId === preset.avatar.presetId) {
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
        if (!await recoverDraft()) throw new ProfileActionError(t('cloneDraftUnconfirmed'));
      } else if (!response.ok) {
        if (!(response.code === 'CONFLICT' && request.uncertain && await recoverDraft())) {
          throw new ProfileActionError(rpcMessage(response));
        }
      }
      request.uncertain = true;
      await onCloned(request.draftId);
    }, t('cloneProfileFailed'));
  }

  function cancelArchive() {
    restoreArchiveFocus.current = true;
    setArchive(undefined);
    setError('');
  }

  function prepareArchive() {
    void apply(async () => {
      const response = await rpc.call('archivePreview', { id });
      if (!response.ok) throw new ProfileActionError(rpcMessage(response));
      if (response.data.threadId !== profile?.threadId) {
        await onRefresh();
        throw new ProfileActionError(t('profileChatChanged'));
      }
      if (response.data.archived) {
        await onArchived(id);
        return;
      }
      const watch = response.data.watch === 'enabled' || response.data.watch === 'paused'
        ? await rpc.call('watchGet', { id }).catch(() => undefined)
        : undefined;
      setArchive({ preview: response.data, mode: watch?.ok && watch.data.state === 'ready' ? watch.data.mode : undefined });
    }, t('archivePreviewFailed'));
  }

  function setArchived(archived: boolean, expectedThreadId: string) {
    void apply(async () => {
      const response = await rpc.call('setArchived', { id, expectedThreadId, archived, confirmCascade: archived });
      if (!response.ok) {
        if (response.code === 'CONFLICT' || response.code === 'TARGET_CHANGED') {
          cancelArchive();
          await onRefresh();
        }
        throw new ProfileActionError(rpcMessage(response));
      }
      let notice: string | undefined;
      if (archived && preview?.mode === 'agent') {
        const watch = await rpc.call('watchGet', { id }).catch(() => undefined);
        notice = t(archiveWatchLabels[watch?.ok && watch.data.state === 'ready' ? (watch.data.enabled ? 'enabled' : 'paused') : 'unknown']);
      }
      if (response.data.routineFailures?.length) {
        const failed = response.data.routineFailures.map(({ routineId, code }) => {
          const name = preview?.preview.routines?.find(row => row.routineId === routineId)?.name ?? routineId;
          return `${name} (${code})`;
        }).join(', ');
        notice = [notice, t('archiveRoutinesFailed') + failed].filter(Boolean).join(' · ');
      }
      await onArchived(response.data.id, notice);
    }, archived ? t('archiveFailed') : t('restoreFailed'));
  }

  function deletePal() {
    void apply(async () => {
      const response = await rpc.call('deleteProfile', { id, expectedProfileRevision: instructionsBase.profileRevision, confirm: true });
      if (!response.ok) {
        if (response.code === 'CONFLICT' || response.code === 'TARGET_CHANGED') {
          setConfirmDelete(false);
          await onRefresh();
        }
        throw new ProfileActionError(rpcMessage(response));
      }
      await onDiscarded(response.data.id);
    }, t('deleteProfileFailed'));
  }

  function startNewRootChat() {
    void apply(async () => {
      const response = await rpc.call('detachDeletedRoot', { id });
      if (!response.ok) {
        if (response.code === 'CONFLICT' || response.code === 'TARGET_CHANGED') await onRefresh();
        throw new ProfileActionError(rpcMessage(response));
      }
      await onSaved(response.data.id);
    }, t('detachRootFailed'));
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
        <h2 className="assistants-page-title">{profile ? t('palSettings') : t('newPal')}</h2>
        {!profile && <fieldset className="assistants-presets" disabled={busy}>
          <legend>{t('presets')}</legend>
          <div className="assistants-preset-options">
            {localizedProfilePresets(locale).map(item => (
              <button key={item.avatar.presetId} type="button" className="assistants-button" aria-pressed={item.avatar.presetId === preset.avatar.presetId}
                onClick={() => choosePreset(item)}>
                <Avatar profileId={id} avatar={item.avatar} size={24} />{item.label}
              </button>
            ))}
          </div>
          {nextPreset && <div className="assistants-confirm" role="group" aria-label={t('changePreset')}>
            <span>{t('applyPresetToEdits', { preset: nextPreset.label })}</span>
            <button type="button" className="assistants-button" onClick={() => applyPreset(nextPreset)}>{t('replaceEditedFields')}</button>
            <button type="button" className="assistants-button" onClick={() => applyPreset(nextPreset, true)}>{t('keepYourInput')}</button>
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
            {t('revision')} {instructionsBase.revision} · {instructionsBase.updatedAt === null ? t('beforeUpdate051') : fullTime(instructionsBase.updatedAt, locale)}
          </p>}
          {instructionsConflict && <div className="assistants-item-inset">
            <p role="alert">{t('profileChanged')}</p>
            <p className="assistants-hint">{t('profileRevision', { name: instructionsConflict.name, revision: instructionsConflict.profileRevision })} · {
              instructionsConflict.instructionsUpdatedAt === null ? t('beforeUpdate051') : fullTime(instructionsConflict.instructionsUpdatedAt, locale)
            }</p>
            <p className="assistants-note-body">{instructionsConflict.instructions || t('noInstructions')}</p>
            <div className="assistants-actions">
              <button type="button" className="assistants-button" disabled={busy}
                onClick={() => resolveProfileConflict(instructionsConflict, false)}>{t('keepMyInput')}</button>
              <button type="button" className="assistants-button" disabled={busy}
                onClick={() => resolveProfileConflict(instructionsConflict, true)}>{t('useCurrentProfile')}</button>
            </div>
          </div>}
          {profile?.threadId && (
            <p className="assistants-hint">{t('newSessionInstructions')}</p>
          )}
        </ProfileFields>
        <div className="assistants-form-end">
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="submit" className="assistants-button assistants-primary"
              disabled={busy || confirming || !!preview || !!nextPreset || !!instructionsConflict}>{t('saveProfile')}</button>
            <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
            {canDiscard && !confirming && (
              <button ref={discardButton} type="button" className="assistants-button assistants-quiet assistants-danger assistants-discard"
                disabled={busy} onClick={() => setConfirmDiscard(true)}>{t('deleteDraft')}</button>
            )}
          </div>
          {confirming && (
            <div className="assistants-confirm" role="group" aria-label={t('confirmDelete')}>
              <span>{t('deleteNamedDraft', { name: profile?.name ?? '' })}</span>
              <button ref={keepButton} type="button" className="assistants-button" disabled={busy} onClick={keep}>{t('keep')}</button>
              <button type="button" className="assistants-button assistants-danger" disabled={busy} onClick={discard}>{t('delete')}</button>
            </div>
          )}
        </div>
        {profile && <div className="assistants-profile-lifecycle">
          {profile.rootUnavailable && (
            <div className="assistants-item-inset assistants-root-recovery">
              <p><strong>{t('rootChatUnavailableTitle')}</strong></p>
              <p className="assistants-hint">{t('rootChatUnavailableCopy')}</p>
              <div className="assistants-actions">
                <button type="button" className="assistants-button assistants-primary" disabled={busy || confirming || !!preview}
                  onClick={startNewRootChat}>{t('startNewRootChat')}</button>
                {profile.id.startsWith('asst_') && !confirmDelete && (
                  <button type="button" className="assistants-button assistants-quiet assistants-danger" disabled={busy || confirming || !!preview}
                    onClick={() => setConfirmDelete(true)}>{t('deletePal')}</button>
                )}
              </div>
            </div>
          )}
          {onAdapt && !profile.archived && <button type="button" className="assistants-button"
            disabled={busy || dirty || confirming || !!preview || !!profile.rootStartPending} onClick={onAdapt}>{t('adaptViaInterview')}</button>}
          <button type="button" className="assistants-button" disabled={busy || confirming || !!preview}
            onClick={() => setSavingTemplate(true)}>{t('saveAsTemplate')}</button>
          <button type="button" className="assistants-button" disabled={busy || confirming || !!preview} onClick={clone}>
            {dirty ? t('cloneSavedProfile') : t('cloneProfile')}
          </button>
          {!canDiscard && profile.id.startsWith('asst_') && !profile.rootUnavailable && (profile.archived || !profile.threadId) && !confirmDelete && (
            <button type="button" className="assistants-button assistants-quiet assistants-danger" disabled={busy || confirming || !!preview}
              onClick={() => setConfirmDelete(true)}>{t('deletePal')}</button>
          )}
          {confirmDelete && (
            <div className="assistants-confirm" role="group" aria-label={t('confirmDelete')}>
              <span>{t('deletePalIrreversible', { name: profile.name })}</span>
              <button type="button" className="assistants-button" disabled={busy} onClick={() => setConfirmDelete(false)}>{t('keep')}</button>
              <button type="button" className="assistants-button assistants-danger" disabled={busy} onClick={deletePal}>{t('delete')}</button>
            </div>
          )}
          {profile.threadId && !preview && (profile.archived ? (
            <button ref={archiveButton} type="button" className="assistants-button" disabled={busy}
              onClick={() => setArchived(false, profile.threadId!)}>{t('restoreFromArchive')}</button>
          ) : (
            <button ref={archiveButton} type="button" className="assistants-button assistants-danger" disabled={busy}
              onClick={prepareArchive}>{t('archiveAction')}</button>
          ))}
          {preview && (
            <div className="assistants-confirm assistants-archive-confirm" role="group" aria-label={t('confirmArchive')}>
              <p>{t('dependentThreadsPrefix')} {preview.preview.visibleDependentCount ?? t('countUnavailable')}{t('archiveDependentThreads')}</p>
              <p>{t(archiveWatchLabels[preview.preview.watch])}</p>
              {!!preview.preview.routines?.length && <ul>{preview.preview.routines.map(row =>
                <li key={row.routineId}>{row.name} · {t(archiveRoutineLabels[row.state])}</li>)}</ul>}
              {preview.preview.watch === 'enabled' && (preview.mode === 'script'
                ? <p>{t('scheduleMaySendToArchivedChat')}</p>
                : preview.mode === 'agent' ? <p>{t('scheduleMayDisable')}</p>
                  : <p>{t('scriptMayKeepRunning')}</p>)}
              <div className="assistants-actions">
                <button ref={cancelArchiveButton} type="button" className="assistants-button" disabled={busy} onClick={cancelArchive}>{t('keep')}</button>
                {(preview.preview.watch !== 'unbound' || !!preview.preview.routines?.length) &&
                  <button type="button" className="assistants-button" disabled={busy} onClick={onRoutines}>{t('openRoutines')}</button>}
                <button type="button" className="assistants-button assistants-danger" disabled={busy}
                  onClick={() => setArchived(true, preview.preview.threadId)}>{t('archiveChat')}</button>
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
