import type { Translate } from '../i18n.ts';
import { useLocale } from './LocaleContext.tsx';
import { useRef, useState } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { sessionValue } from '../panel-session.ts';
import { assistantsRpc, blueprintSchema, type AssistantProfile, type Blueprint, type BlueprintApplyResult, type RpcData } from '../rpc.ts';
import { blueprintConflict, builderInputs, manualBlueprint, omitUndefined, type BuilderDraft } from '../ui-logic.ts';
import { BlueprintFields } from './BlueprintFields.tsx';
import { BlueprintDiff } from './BlueprintDiff.tsx';
import { BlueprintResult } from './BlueprintResult.tsx';

type Snapshot = RpcData<'blueprintGet'>;
type Interview = RpcData<'interviewGet'>;
type Action = 'save' | 'overwrite' | 'apply' | 'rebase';
type ApplyInput = ReturnType<typeof builderInputs.blueprintApply>;

function validationMessage(t: Translate, blueprint: Blueprint, issues?: readonly { path: PropertyKey[]; message: string }[]) {
  if (issues?.length) {
    switch (issues[0].path[0]) {
      case 'profile': return t('validateBlueprintProfile');
      case 'memory': return t('validateBlueprintMemory');
      case 'memoryOps': return t('validateBlueprintMemoryOps');
      case 'seedOps':
      case 'routineSeeds': return t('validateBlueprintSeeds');
      case 'push': return t('validateBlueprintPush');
      case 'routine':
      case 'routines': return t('validateBlueprintRoutines');
      case 'assistantId': return t('choosePalValidation');
      case 'initialPrompt': return t('oneOffPromptRequired');
      case 'rationale': return t('rationaleRequired');
      default: return t('checkLaunchSettings');
    }
  }
  const routines = blueprint.outcome === 'new_assistant' ? blueprint.routines
    : blueprint.outcome === 'add_routine' ? [blueprint.routine] : [];
  return routines.some(({ trigger }) => trigger.triggerType === 'once' && trigger.runAt <= Date.now())
    ? t('blueprintFutureDate') : '';
}

function useApplyRequest(interviewId: string) {
  const attempt = useRef<ApplyInput | undefined>(undefined);
  return (revision: number, target?: Snapshot) => {
    if (!attempt.current || attempt.current.expectedRevision !== revision || attempt.current.baseDigest !== target?.baseDigest ||
      attempt.current.confirmedRootId !== target?.currentRootId) {
      const suffix = target ? '.' + target.baseDigest + '.' + (target.currentRootId ?? 'no-root') : '';
      const key = 'bb-pals.blueprint-apply.' + interviewId + '.' + revision + suffix;
      const requestId = sessionValue(key) ?? crypto.randomUUID();
      sessionValue(key, requestId);
      attempt.current = builderInputs.blueprintApply(interviewId, revision, requestId, target);
    }
    return attempt.current;
  };
}

export function BlueprintEditor({ interview, draft, onDraft, allowManual, manual, scratch, onManual, onScratch, onOpen, profiles }: {
  interview: Interview;
  draft: BuilderDraft | undefined;
  onDraft(draft: BuilderDraft | undefined): void;
  allowManual: boolean;
  manual: boolean;
  scratch: boolean;
  onManual(): void;
  onScratch(scratch: boolean): void;
  onOpen(path: string): void;
  profiles: AssistantProfile[];
}) {
  const { t, rpcMessage } = useLocale();
  const { interviewId } = interview;
  const rpc = useRpc<typeof assistantsRpc>();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'blueprintGet', input: builderInputs.blueprintGet(interviewId) });
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
  const [editReply, setEditReply] = useState<Snapshot>();
  const [applyReply, setApplyReply] = useState<BlueprintApplyResult>();
  const [rejectedRevision, setRejectedRevision] = useState<number>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [applyUncertain, setApplyUncertain] = useState(false);
  const [confirmedRoot, setConfirmedRoot] = useState('');
  const pending = useRef(false);
  const applyRequest = useApplyRequest(interviewId);

  const queried = query.data?.ok ? query.data.data : undefined;
  const latest = editReply && (!queried || queried.revision < editReply.revision) ? editReply : queried;
  const revision = latest?.revision ?? 0;
  const blueprint = draft?.blueprint ?? latest?.blueprint;
  const result = applyReply ?? latest?.applyResult;
  const conflict = blueprintConflict(draft, revision, rejectedRevision);
  const frozen = !!result || !!latest?.applied || interview.state !== 'open';
  const parsed = blueprint ? blueprintSchema.safeParse(omitUndefined(blueprint)) : undefined;
  const invalid = blueprint && validationMessage(t, blueprint, parsed?.success === false ? parsed.error.issues : undefined);
  const imported = manualBlueprint(blueprint ? { revision: draft?.revision ?? revision, blueprint } : undefined);
  const editingImported = manual && !!imported && !scratch;
  const readError = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('blueprintLoadFailed') : '';
  const targeted = interview.mode === 'target';
  const diff = latest?.diff;
  const needsRebase = !!(latest?.stale || diff?.operationConflict);
  const rootConfirmation = latest?.currentRootId ? JSON.stringify([revision, latest.currentDigest, latest.currentRootId]) : '';
  const targetReady = !targeted || (!draft && !!diff && !needsRebase && (!rootConfirmation || confirmedRoot === rootConfirmation));
  const rebase = latest && builderInputs.blueprintRebase(latest);

  function change(value: Blueprint) {
    onDraft({ blueprint: value, revision: draft?.revision ?? revision });
    setError('');
    setApplyUncertain(false);
  }

  async function submit(action: Action) {
    if (pending.current || frozen || !parsed?.success || validationMessage(t, parsed.data)) return;
    if (action === 'overwrite' ? conflict === undefined || conflict !== revision : conflict !== undefined) return;
    if (action === 'apply' && !targetReady) return;
    if (action === 'rebase' && (draft || !rebase || !needsRebase)) return;
    pending.current = true;
    setBusy(true);
    setError('');
    let sendingApply = false;
    try {
      if (action === 'rebase' && rebase) {
        const response = await rpc.call('blueprintRebase', rebase);
        if (response.ok) {
          setEditReply(response.data);
          setRejectedRevision(undefined);
          setConfirmedRoot('');
        } else setError(rpcMessage(response));
        return;
      }
      let expectedRevision = draft?.revision ?? revision;
      if (draft) {
        const response = await rpc.call('blueprintEdit', builderInputs.blueprintEdit(interviewId,
          action === 'overwrite' ? revision : expectedRevision, parsed.data));
        if (!response.ok) {
          setError(rpcMessage(response));
          if (response.code === 'CONFLICT') setRejectedRevision(response.currentRevision);
          return;
        }
        expectedRevision = response.data.revision;
        setEditReply(response.data);
        setRejectedRevision(undefined);
        onDraft(undefined);
      }
      if (action !== 'apply') return;
      sendingApply = true;
      const response = await rpc.call('blueprintApply', applyRequest(expectedRevision, targeted ? latest : undefined));
      if (response.ok) {
        setApplyReply(response.data);
        setApplyUncertain(false);
      } else {
        if (response.code === 'CONFLICT' && draft) {
          // A model write can arrive after our edit commits and before apply starts.
          onDraft({ blueprint: parsed.data, revision: expectedRevision });
          setRejectedRevision(response.currentRevision);
        }
        if (targeted && (response.code === 'TARGET_CHANGED' || response.code === 'CONFLICT')) setConfirmedRoot('');
        setApplyUncertain(response.code === 'BUSY' || response.code === 'UNAVAILABLE');
        setError(rpcMessage(response));
      }
    } catch {
      if (sendingApply) setApplyUncertain(true);
      setError(sendingApply ? t('blueprintApplyUnconfirmed')
        : t('blueprintSaveUnconfirmed'));
    } finally {
      pending.current = false;
      setBusy(false);
      void query.refetch();
    }
  }

  const owner = blueprint?.outcome === 'add_routine' && profiles.find(profile => profile.id === blueprint.assistantId);
  const targetName = diff?.profile.before.name ?? profiles.find(profile => profile.id === interview.targetAssistantId)?.name ?? t('blueprintPalFallback');
  const applyLabel = blueprint?.outcome === 'new_assistant' ? t('createPal')
    : blueprint?.outcome === 'add_routine' ? t('addRoutineToPal', { name: owner ? owner.name : blueprint.assistantId || t('blueprintPalFallback') })
      : blueprint?.outcome === 'update_assistant' ? t('applyBlueprintToPal', { name: targetName }) : t('prepareLaunch');
  return <>
    {manual && scratch && imported && <div className="assistants-actions assistants-blueprint-return">
      <button type="button" className="assistants-button" onClick={onManual}>{t('openInterviewBlueprint')}</button>
    </div>}
    <section className="assistants-blueprint" hidden={manual && scratch} aria-busy={busy || undefined}>
      {readError && <div className="assistants-query-error">
        <p role="alert" className="assistants-error">{readError}</p>
        <button type="button" className="assistants-button" disabled={query.isFetching}
          onClick={() => void query.refetch()}>{t('refreshBlueprint')}</button>
      </div>}
      {result && <BlueprintResult result={result} interviewId={interviewId} profiles={profiles} onOpen={onOpen} />}
      {!blueprint && !readError && <p role="status" className="assistants-hint">{!latest ? t('loadingBlueprint')
        : interview.state === 'archived' ? t('interviewWithoutBlueprint')
          : t('interviewWillDraftBlueprint')}</p>}
      {blueprint && (!result || draft) && <>
        {result && draft && <p role="alert" className="assistants-error">{t('blueprintAlreadyApplied')}</p>}
        <div className="assistants-field-line">
          <h3>{editingImported ? t('interviewBlueprint') : t('draft')}</h3>
          <span className="assistants-hint">{t('blueprintRevision', { revision })}</span>
        </div>
        {editingImported && <p className="assistants-hint">{t('blueprintSavesTogether')}</p>}
        {allowManual && (manual || (imported && !frozen)) && <div className="assistants-actions">
          {manual ? <button type="button" className="assistants-button assistants-quiet" disabled={busy}
            onClick={() => onScratch(true)}>{t('openBlankFormOrPresets')}</button>
            : <button type="button" className="assistants-button" disabled={busy} onClick={onManual}>{t('openManualForm')}</button>}
        </div>}
        {conflict !== undefined && !frozen && <div className="assistants-item-inset">
          <p role="alert">{t('blueprintConflictMessage', { revision: conflict })}</p>
          <div className="assistants-actions">
            <button type="button" className="assistants-button" disabled={busy || revision < conflict} onClick={() => {
              onDraft(undefined);
              setRejectedRevision(undefined);
              setError('');
            }}>{t('acceptInterviewerVersion')}</button>
            <button type="button" className="assistants-button" disabled={busy || !!invalid || revision < conflict}
              onClick={() => void submit('overwrite')}>{t('overwriteWithMyEdits')}</button>
            {revision < conflict && <button type="button" className="assistants-button" disabled={query.isFetching}
              onClick={() => void query.refetch()}>{t('loadBlueprintRevision', { revision: conflict })}</button>}
          </div>
        </div>}
        <BlueprintFields key={draft?.revision ?? revision} blueprint={blueprint} interviewId={interviewId} profiles={profiles}
          projects={catalog.data?.projects ?? []} personalProjectId={catalog.data?.personalProjectId ?? null} template={interview.mode === 'template'}
          savedBudget={draft ? null : latest?.memoryBudget ?? null} disabled={busy || frozen} onChange={change} />
        {targeted && !frozen && draft && <p className="assistants-hint">{t('blueprintSaveForPreview')}</p>}
        {diff && !draft && interview.targetAssistantId &&
          <BlueprintDiff diff={diff} budget={latest?.memoryBudget ?? null} assistantId={interview.targetAssistantId} />}
        {!frozen && <div className="assistants-blueprint-actions">
          {needsRebase && <div className="assistants-item-inset">
            <p role="status">{t('reviewBlueprintChanges')}</p>
            {diff?.operationConflict && <p>{t('blueprintOperationConflict')}</p>}
            <button type="button" className="assistants-button" disabled={busy || !!draft || !!invalid || !rebase}
              onClick={() => void submit('rebase')}>{t('confirmBlueprintReview')}</button>
          </div>}
          {rootConfirmation && <div className="assistants-item-inset">
            <p>{t('blueprintRootContextWarning')}</p>
            <label className="assistants-routine-check"><input type="checkbox" checked={confirmedRoot === rootConfirmation}
              disabled={busy || !!draft || needsRebase} onChange={event => setConfirmedRoot(event.target.checked ? rootConfirmation : '')} />
              {t('confirmBlueprintRoot')}</label>
          </div>}
          {invalid && <p className="assistants-hint">{invalid}</p>}
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="button" className="assistants-button assistants-primary" disabled={busy || !!invalid || conflict !== undefined || !targetReady}
              onClick={() => void submit('apply')}>{applyUncertain ? t('retryBlueprintApply') : applyLabel}</button>
            {draft && <button type="button" className="assistants-button" disabled={busy || !!invalid || conflict !== undefined}
              onClick={() => void submit('save')}>{t('saveBlueprint')}</button>}
            {applyUncertain && <button type="button" className="assistants-button" disabled={query.isFetching || busy}
              onClick={() => void query.refetch()}>{t('verifyBlueprintResult')}</button>}
          </div>
        </div>}
      </>}
    </section>
  </>;
}
