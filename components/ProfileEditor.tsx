import { useLocale } from './LocaleContext.tsx';
import { toast } from 'sonner';
import { VoiceInputTextarea } from './VoiceInputTextarea.tsx';
import { useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type KeyboardEvent, type ReactNode, type Ref, type SetStateAction } from 'react';
import {
  experimental_ProviderModelPicker as ProviderModelPicker, experimental_useRpcQuery, useRpc, type PluginRpcResult,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantAvatar, type AssistantBlueprint, type AssistantPreferences, type AssistantProfile } from '../rpc.ts';
import { fullTime, omitUndefined } from '../ui-logic.ts';
import { AvatarPicker } from './AvatarPicker.tsx';
import { PushSettings } from './PushSettings.tsx';
import { AutonomySettings } from './AutonomySettings.tsx';
import { SaveAsTemplateDialog } from './SaveAsTemplateDialog.tsx';
import { ProjectModelPicker } from './ProjectModelPicker.tsx';

export const defaultPreferences: AssistantPreferences = { projectId: null, hostId: null, model: null };
const instructionLimit = 3500;

function canonicalConfig(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map(key => [key, canonicalConfig((value as Record<string, unknown>)[key])]));
}

function sameConfig(left: unknown, right: unknown) {
  return JSON.stringify(canonicalConfig(left)) === JSON.stringify(canonicalConfig(right));
}

class ProfileActionError extends Error {}

export function FirstChatPreferences({ value, onChange, disabled, modelRationale, onVoiceInputActiveChange }: {
  value: AssistantPreferences;
  onChange: Dispatch<SetStateAction<AssistantPreferences>>;
  disabled: boolean;
  modelRationale?: { value: string; onChange(value: string): void };
  onVoiceInputActiveChange?(active: boolean): void;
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
            <VoiceInputTextarea className="assistants-control" rows={2} maxLength={240} value={modelRationale.value}
              onValueChange={modelRationale.onChange} onVoiceInputActiveChange={onVoiceInputActiveChange} />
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

function ProfileFields({ id, value, onChange, disabled, nameField, nameError, preferences, children, onVoiceInputActiveChange }: {
  id: string;
  value: ProfileFieldsValue;
  onChange(patch: Partial<ProfileFieldsValue>): void;
  disabled: boolean;
  nameField?: Ref<HTMLInputElement>;
  nameError?: boolean;
  preferences?: boolean;
  children?: ReactNode;
  onVoiceInputActiveChange?(active: boolean): void;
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
      <VoiceInputTextarea className="assistants-control" id={inputId} value={value.instructions}
        rows={3} maxLength={instructionLimit} disabled={disabled}
        placeholder={t('instructionsPlaceholder')}
        onValueChange={instructions => onChange({ instructions })} onVoiceInputActiveChange={onVoiceInputActiveChange} />
      {children}
    </div>
    {preferences && <FirstChatPreferences value={value.preferences} disabled={disabled}
      onVoiceInputActiveChange={onVoiceInputActiveChange}
      onChange={update => onChange({ preferences: typeof update === 'function' ? update(value.preferences) : update })} />}
  </>;
}

type ArchivePreview = Extract<PluginRpcResult<typeof assistantsRpc.archivePreview>, { ok: true }>['data'];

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
  cancelSignal?: number;
};

export function ProfileEditor(props: ProfileEditorProps | { imported: Parameters<typeof ProfileFields>[0] }) {
  if ('imported' in props) return <ProfileFields {...props.imported} preferences={props.imported.preferences ?? true} />;
  return <StandaloneProfileEditor {...props} />;
}

function StandaloneProfileEditor({ profile, now, onSaved, onCancel, onDiscarded, onRefresh, onCloned, onArchived, onRoutines,
  onAdapt, cancelSignal }: ProfileEditorProps) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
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
  const [avatar, setAvatar] = useState<AssistantAvatar | null>(profile?.avatar ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [archive, setArchive] = useState<ArchivePreview>();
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
  const preview = canArchive && archive?.threadId === profile?.threadId ? archive : undefined;
  const dirty = !!profile && (name !== profile.name || instructions !== profile.instructions ||
    JSON.stringify(avatar) !== JSON.stringify(profile.avatar) || JSON.stringify(preferences) !== JSON.stringify(profile.preferences));
  const [nameError, setNameError] = useState(false);
  type SettingsTab = 'profile' | 'autonomy' | 'notifications';
  const settingsTabId = useId();
  const settingsTabButtons = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('profile');
  const [pendingTab, setPendingTab] = useState<SettingsTab>();
  const [pendingAction, setPendingAction] = useState<'save' | 'cancel'>();
  const [confirmTabDiscard, setConfirmTabDiscard] = useState(false);
  const [autonomyDirty, setAutonomyDirty] = useState(false);
  const [notificationsDirty, setNotificationsDirty] = useState(false);
  const [resetSignals, setResetSignals] = useState({ autonomy: 0, notifications: 0 });
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  const handledCancelSignal = useRef(cancelSignal);
  const dirtyTabs: Record<SettingsTab, boolean> = { profile: dirty, autonomy: autonomyDirty, notifications: notificationsDirty };
  const hiddenTabsDirty = autonomyDirty || notificationsDirty;
  const confirmationDirty = pendingTab ? dirtyTabs[settingsTab] : hiddenTabsDirty;

  function clearTabConfirmation() {
    setPendingTab(undefined);
    setPendingAction(undefined);
    setConfirmTabDiscard(false);
  }

  function chooseSettingsTab(next: SettingsTab) {
    if (next === settingsTab) return;
    if (dirtyTabs[settingsTab]) {
      setPendingTab(next);
      setPendingAction(undefined);
      setConfirmTabDiscard(true);
      return;
    }
    setSettingsTab(next);
  }

  function onSettingsTabKey(event: KeyboardEvent<HTMLButtonElement>, current: SettingsTab) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const tabs: SettingsTab[] = ['profile', 'autonomy', 'notifications'];
    const index = tabs.indexOf(current);
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    chooseSettingsTab(next);
    if (!dirtyTabs[current]) settingsTabButtons.current[next]?.focus();
  }

  function resetSettingsTab(tab: SettingsTab) {
    if (tab === 'profile') {
      if (!profile) return;
      setName(profile.name);
      setInstructions(profile.instructions);
      setPreferences(profile.preferences);
      setAvatar(profile.avatar);
      setInstructionsConflict(undefined);
      return;
    }
    setResetSignals(current => ({ ...current, [tab]: current[tab] + 1 }));
  }

  function discardProfileEdits() {
    const action = pendingAction;
    if (pendingTab) resetSettingsTab(settingsTab);
    else {
      if (autonomyDirty) resetSettingsTab('autonomy');
      if (notificationsDirty) resetSettingsTab('notifications');
    }
    const nextTab = pendingTab;
    clearTabConfirmation();
    if (nextTab) setSettingsTab(nextTab);
    if (action === 'cancel') onCancel();
    else if (action === 'save') performSave();
  }

  function keepEditingProfile() {
    clearTabConfirmation();
  }

  function requestCancel() {
    if (hiddenTabsDirty) {
      setPendingTab(undefined);
      setPendingAction('cancel');
      setConfirmTabDiscard(true);
      return;
    }
    onCancel();
  }

  useEffect(() => {
    if (handledCancelSignal.current === cancelSignal) return;
    handledCancelSignal.current = cancelSignal;
    requestCancel();
  }, [cancelSignal, hiddenTabsDirty]);

  useEffect(() => {
    if (confirmTabDiscard && !confirmationDirty) clearTabConfirmation();
  }, [confirmTabDiscard, confirmationDirty]);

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

  function performSave() {
    void apply(async () => {
      try {
        await rpc.call('save', omitUndefined({
          id, name, instructions, preferences, avatar,
          mode: profile ? 'update' : 'create',
          ...(profile ? {
            expectedInstructionsRevision: instructionsBase.revision,
            expectedProfileRevision: instructionsBase.profileRevision,
          } : {}),
        }));
      } catch (cause) {
        // The legacy save RPC returns its success shape directly. Confirm conflicts by reading the saved revision.
        let listed;
        try {
          listed = await rpc.call('list', {});
        } catch {
          throw new ProfileActionError(t('profileListUnavailable'));
        }
        if (!Array.isArray(listed)) throw new ProfileActionError(t('profileListUnavailable'));
        const latest = listed.find(item => item.id === id);
        if (!profile && latest && latest.name === name.trim() && latest.instructions === instructions.trim()
          && sameConfig(latest.preferences, preferences)
          && sameConfig(latest.avatar, avatar)) {
          clearTabConfirmation();
          toast.success(t('settingsSaved'));
          await onSaved(id);
          return;
        }
        if (profile && !latest) throw new ProfileActionError(t('profileDeleted'));
        if (!latest) throw cause instanceof Error && 'code' in cause && cause.code === 'NOT_FOUND'
          ? new ProfileActionError(t('profileDeleted')) : cause;
        if (latest.instructionsRevision === instructionsBase.revision &&
          latest.profileRevision === instructionsBase.profileRevision) {
          if (profile) throw new ProfileActionError(t('profileChanged'));
          throw cause;
        }
        setInstructionsConflict(latest);
        return;
      }
      clearTabConfirmation();
      toast.success(t('settingsSaved'));
      await onSaved(id);
    }, t('saveProfileFailed'));
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirming || preview || instructionsConflict || voiceInputActive) return;
    if (!name.trim()) {
      setNameError(true);
      nameField.current?.focus();
      return;
    }
    if (hiddenTabsDirty) {
      setPendingTab(undefined);
      setPendingAction('save');
      setConfirmTabDiscard(true);
      return;
    }
    performSave();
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
      setArchive(response.data);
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
      if (response.data.routineFailures?.length) {
        const failed = response.data.routineFailures.map(({ routineId, code }) => {
          const name = preview?.routines?.find(row => row.routineId === routineId)?.name ?? routineId;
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
      {profile && <div className="assistants-tabs assistants-settings-tabs" role="tablist" aria-label={t('palSettings')}>
        {(['profile', 'autonomy', 'notifications'] as const).map(tab => <button type="button" role="tab" key={tab}
          id={settingsTabId + '-' + tab} aria-controls={settingsTabId + '-pane-' + tab} aria-selected={settingsTab === tab}
          tabIndex={settingsTab === tab ? 0 : -1} ref={element => { settingsTabButtons.current[tab] = element; }}
          onKeyDown={event => onSettingsTabKey(event, tab)} onClick={() => chooseSettingsTab(tab)}>{t(tab)}</button>)}
      </div>}
      {confirmTabDiscard && <div className="assistants-confirm" role="group" aria-label={t('unsavedTabChanges')}>
        <span>{t(pendingTab ? 'unsavedTabChanges' : 'unsavedSettingsChanges')}</span>
        <button type="button" className="assistants-button" onClick={keepEditingProfile}>{t('keepEditing')}</button>
        <button type="button" className="assistants-button assistants-danger" onClick={discardProfileEdits}>
          {t(pendingTab ? 'discardChangesSwitch' : 'discardChangesContinue')}
        </button>
      </div>}
      <form hidden={!!profile && settingsTab !== 'profile'} className="assistants-form" onSubmit={save}
        id={settingsTabId + '-pane-profile'} role={profile ? 'tabpanel' : undefined}
        aria-labelledby={profile ? settingsTabId + '-profile' : undefined} aria-busy={busy || undefined} onKeyDown={event => {
        if (event.key === 'Escape' && (confirming || preview) && !pending.current) {
          event.preventDefault();
          event.stopPropagation();
          if (confirming) keep();
          else if (preview) cancelArchive();
        }
      }}>
        <h2 className="assistants-page-title">{profile ? t('palSettings') : t('newPal')}</h2>
        {profile && !isDraft && <dl className="assistants-binding-summary" aria-label={t('bindingSummary')}>
          <div><dt>{t('project')}</dt><dd>{(() => {
            const boundProjectId = profile.rootProjectId ?? preferences.projectId;
            return boundProjectId ? catalog.data?.projects.find(project => project.id === boundProjectId)?.name ?? boundProjectId : '—';
          })()}</dd></div>
          <div><dt>{t('host')}</dt><dd>{preferences.hostId ? catalog.data?.hosts.find(host => host.id === preferences.hostId)?.name ?? preferences.hostId : '—'}</dd></div>
          <div><dt>{t('model')}</dt><dd>{preferences.model ? preferences.model.providerId + ' / ' + preferences.model.model : '—'}</dd></div>
        </dl>}
        <ProfileFields id={id} value={{ name, instructions, avatar, preferences }} disabled={busy}
          nameField={nameField} nameError={nameError} preferences={isDraft} onVoiceInputActiveChange={setVoiceInputActive}
          onChange={patch => {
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
              disabled={busy || confirming || !!preview || !!instructionsConflict || voiceInputActive}>{t('saveProfile')}</button>
            <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={requestCancel}>{t('cancel')}</button>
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
          {!isDraft && <section className="assistants-danger-zone" aria-label={t('dangerZone')}><h3>{t('dangerZone')}</h3>
          {!canDiscard && profile.id.startsWith('asst_') && (profile.rootUnavailable || profile.archived || !profile.threadId) && !confirmDelete && (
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
              <p>{t('dependentThreadsPrefix')} {preview.visibleDependentCount ?? t('countUnavailable')}{t('archiveDependentThreads')}</p>
              {!!preview.routines?.length && <ul>{preview.routines.map(row =>
                <li key={row.routineId}>{row.name} · {t(archiveRoutineLabels[row.state])}</li>)}</ul>}
              <div className="assistants-actions">
                <button ref={cancelArchiveButton} type="button" className="assistants-button" disabled={busy} onClick={cancelArchive}>{t('keep')}</button>
                {!!preview.routines?.length &&
                  <button type="button" className="assistants-button" disabled={busy} onClick={onRoutines}>{t('openRoutines')}</button>}
                <button type="button" className="assistants-button assistants-danger" disabled={busy}
                  onClick={() => setArchived(true, preview.threadId)}>{t('archiveChat')}</button>
              </div>
            </div>
          )}
          </section>}
        </div>}
      </form>
      {profile && savingTemplate && <SaveAsTemplateDialog profile={profile} onClose={() => setSavingTemplate(false)} />}
      {profile && <div hidden={settingsTab !== 'autonomy'} id={settingsTabId + '-pane-autonomy'} role="tabpanel"
        aria-labelledby={settingsTabId + '-autonomy'}>
        <AutonomySettings key={profile.id} assistantId={profile.id} now={now}
          onDirtyChange={setAutonomyDirty} resetSignal={resetSignals.autonomy} />
      </div>}
      {profile && <div hidden={settingsTab !== 'notifications'} id={settingsTabId + '-pane-notifications'} role="tabpanel"
        aria-labelledby={settingsTabId + '-notifications'}>
        <PushSettings assistantId={profile.id} now={now}
          onDirtyChange={setNotificationsDirty} resetSignal={resetSignals.notifications} />
      </div>}
    </div>
  );
}
