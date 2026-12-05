import { useLocale } from './LocaleContext.tsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_PluginRpcCallError as RpcCallError,
  experimental_useRpcQuery, useBbNavigate, useRpc,
  type NewThreadRequest, type PluginRpcResult,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcInput } from '../rpc.ts';
import { sessionValue } from '../panel-session.ts';
import { workPrepareInput, workStartInput, workThreadStatus } from '../ui-logic.ts';
import { ComposerCatalogState, useAssistantComposerDefaults } from './FirstChat.tsx';
import { PanelIcon } from './PanelUi.tsx';

type Preparation = Extract<PluginRpcResult<typeof assistantsRpc.workPrepare>, { ok: true }>['data'];
type WorkStatus = Extract<PluginRpcResult<typeof assistantsRpc.workGet>, { ok: true }>['data'];
type Owner = RpcInput<'workPrepare'>;
type WorkSeed = Pick<Preparation, 'initialPrompt' | 'preferences'> & { draftKey: string };

function WorkComposer({ owner, initial, seededDraftKey }: { owner: Owner; initial: Preparation; seededDraftKey?: string }) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const [prepared, setPrepared] = useState(initial);
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(initial.preferences);
  // The host re-seeds execution choices if any default changes after mounting.
  const [seed, setSeed] = useState(() => waitingForCatalog ? undefined : props);
  if (!seed && !waitingForCatalog) setSeed(props);
  const draftKey = seededDraftKey ?? (owner.itemId ? 'assistant-work-item-' + owner.itemId : 'assistant-work-profile-' + owner.assistantId);
  const reservationKey = 'bb-pals.pending.' + draftKey;
  const [requestId, setRequestId] = useState(() => sessionValue(reservationKey));
  const statusQuery = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'workGet', input: owner.itemId ? { itemId: owner.itemId } : { requestId: requestId ?? prepared.requestId },
    enabled: !!(owner.itemId || requestId),
  });
  const status: WorkStatus | undefined = statusQuery.data?.ok ? statusQuery.data.data : undefined;
  const statusError = statusQuery.error || statusQuery.data?.ok === false;
  const linked = status?.state === 'linked' ? status : undefined;
  const threadId = linked?.threadId ?? prepared.existingThreadId;
  const uncertain = !threadId && (requestId !== undefined || status?.state === 'submitting' || status?.state === 'uncertain');
  const [conflict, setConflict] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [launchNotice, setLaunchNotice] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [confirmRecovery, setConfirmRecovery] = useState(false);
  const submission = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  const recoveryAction = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!requestId || (!threadId && (status?.state !== 'failed' || statusQuery.isFetching))) return;
    if (!threadId || !seededDraftKey) {
      sessionValue(reservationKey, null);
      setRequestId(undefined);
    }
    if (!threadId) {
      setError(t('launchRejected'));
      setConflict(true);
    }
  }, [requestId, reservationKey, seededDraftKey, status?.state, statusQuery.isFetching, threadId]);

  useLayoutEffect(() => {
    if ((conflict || uncertain || threadId) && document.activeElement === document.body) recoveryAction.current?.focus();
  }, [conflict, uncertain, threadId]);

  useEffect(() => {
    if (!uncertain) setConfirmRecovery(false);
  }, [uncertain]);

  async function recoverLaunch(confirm: boolean) {
    if (recovering) return;
    setRecovering(true);
    setError('');
    try {
      const key = owner.itemId ? { itemId: owner.itemId } : { requestId: requestId ?? prepared.requestId };
      const result = await rpc.call('workRecover', { ...key, confirm });
      if (result.ok) {
        setConfirmRecovery(false);
        await statusQuery.refetch();
        return;
      }
      if (result.code === 'LAUNCH_UNCERTAIN' && !confirm) setConfirmRecovery(true);
      else setError(rpcMessage(result));
    } catch {
      if (!confirm) setConfirmRecovery(true);
      else setError(t('launchVerifyFailed'));
    } finally {
      setRecovering(false);
    }
  }

  async function refreshPreparation() {
    setRefreshing(true);
    setError('');
    try {
      const result = await rpc.call('workPrepare', owner);
      if (!result.ok) { setError(rpcMessage(result)); return; }
      setPrepared(result.data);
      setConflict(false);
    } catch {
      setError(t('launchInfoRefreshFailed'));
    } finally {
      setRefreshing(false);
    }
  }

  function submit(request: NewThreadRequest) {
    if (submission.current) return submission.current;
    if (uncertain || conflict || threadId || (owner.itemId && !status)) {
      return Promise.reject(new Error(t('checkLaunchBeforeSending')));
    }
    setError('');
    sessionValue(reservationKey, prepared.requestId);
    const attempt = async () => {
      const result = await rpc.call('workStart', workStartInput(owner, prepared, request)).catch((cause: unknown) => {
        if (cause instanceof RpcCallError && cause.code === 'invalid_input') {
          return { ok: false, code: 'INVALID_CONFIG', message: t('bbRejectedLaunch') } as const;
        }
        return undefined;
      });
      if (result?.ok) {
        if (!seededDraftKey) sessionValue(reservationKey, null);
        const { threadId, visibility, canSpawnChild } = result.data;
        setPrepared(current => ({ ...current, existingThreadId: threadId }));
        if (visibility !== 'visible' || !canSpawnChild) {
          setLaunchNotice(visibility !== 'visible' ? t('bbCreatedHiddenThread') : t('bbCreatedThreadWithoutChildren'));
        } else if (mounted.current) navigate.toThread(threadId);
        return;
      }
      if (!result || result.code === 'LAUNCH_UNCERTAIN' || result.code === 'BUSY' || result.code === 'UNAVAILABLE') {
        setRequestId(prepared.requestId);
        if (owner.itemId) void statusQuery.refetch();
        throw new Error(t('checkingThreadCreated'));
      }
      sessionValue(reservationKey, null);
      if (result.code === 'CONFLICT') {
        setConflict(true);
        throw new Error(t('launchInfoChanged'));
      }
      setError(rpcMessage(result));
      // A confirmed failed attempt can have a request hash tied to the previous draft.
      if (result.code === 'INVALID_CONFIG') setConflict(true);
      throw new Error(rpcMessage(result));
    };
    submission.current = attempt().finally(() => { submission.current = null; });
    return submission.current;
  }

  const waitingForStatus = !!owner.itemId && !status && !threadId && !uncertain;
  return (
    <>
      <h3 className="assistants-page-title">{prepared.title}</h3>
      {threadId ? <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-primary" ref={recoveryAction} disabled={linked?.availability === 'deleted'}
          onClick={() => navigate.toThread(threadId)}>{t('openWorkThread')}</button>
        {linked && linked.availability !== 'active' && <p className="assistants-hint">{workThreadStatus(undefined, linked.availability, locale).label}</p>}
        {(launchNotice || linked?.canSpawnChild === false) && <p className="assistants-hint">
          {launchNotice || t('threadCannotStartChildren')}</p>}
      </div> : <>
        {seed && <div inert={uncertain || conflict || waitingForStatus}>
          <NewThreadComposer className="assistants-first-composer" layout="document" initialPrompt={initial.initialPrompt}
            draftKey={draftKey} placeholder={t('workThreadTaskPlaceholder')} {...seed} onSubmit={submit} />
        </div>}
        {!seed && !uncertain && <ComposerCatalogState catalog={catalog} loadingLabel={t('loadingLaunchSettings')} />}
        {(waitingForStatus || uncertain) && <div className="assistants-item-inset">
          <p role="status">{uncertain ? t('checkingThreadCreated') : t('checkingLaunch')}</p>
          {uncertain && <p className="assistants-hint">{t('launchDraftSaved')}</p>}
          {statusError && <p className="assistants-error" role="alert">{t('launchVerifyFailed')}</p>}
          <button type="button" className="assistants-button" ref={conflict ? undefined : recoveryAction} disabled={statusQuery.isFetching}
            onClick={() => void statusQuery.refetch()}>{t('retryVerification')}</button>
          {uncertain && !confirmRecovery && <button type="button" className="assistants-button" disabled={recovering}
            onClick={() => void recoverLaunch(false)}>{recovering ? t('checkingThreadCreated') : t('recoverLaunch')}</button>}
          {uncertain && confirmRecovery && <div className="assistants-item-inset">
            <p role="alert">{t('confirmRecoverLaunch')}</p>
            <button type="button" className="assistants-button assistants-primary" disabled={recovering}
              onClick={() => void recoverLaunch(true)}>{t('confirmEndLaunch')}</button>
          </div>}
          {requestId && status?.state === 'ready' && !statusError && !statusQuery.isFetching &&
            <button type="button" className="assistants-button" onClick={() => {
              setPrepared(current => ({ ...current, requestId }));
              setRequestId(undefined);
            }}>{t('backToSending')}</button>}
        </div>}
        {conflict && <div className="assistants-item-inset">
          <p role="alert">{t('launchInfoNeedsRefresh')}</p>
          <button type="button" className="assistants-button" ref={recoveryAction} disabled={refreshing}
            onClick={() => void refreshPreparation()}>{t('refreshLaunchInfo')}</button>
        </div>}
      </>}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </>
  );
}

export function WorkLaunchPanel({ assistantId, itemId, seed }: Owner & { seed?: WorkSeed }) {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const latestRpc = useRef(rpc);
  useLayoutEffect(() => { latestRpc.current = rpc; }, [rpc]);
  const [initial, setInitial] = useState<Preparation>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError('');
    void latestRpc.current.call('workPrepare', workPrepareInput(assistantId, itemId)).then(result => {
      if (cancelled) return;
      if (result.ok) setInitial(result.data);
      else setError(rpcMessage(result));
    }, () => {
      if (!cancelled) setError(t('launchPrepareFailed'));
    });
    return () => { cancelled = true; };
  }, [assistantId, itemId, attempt]);
  return (
    <div className="assistants-main-scroll">
      <section className="assistants-records assistants-work" aria-label={t('workThreadLaunch')}>
        <span className="assistants-work-mark"><PanelIcon name="aperture" size={24} /></span>
        {initial ? <WorkComposer owner={workPrepareInput(assistantId, itemId)}
          initial={seed ? { ...initial, initialPrompt: seed.initialPrompt, preferences: seed.preferences } : initial}
          seededDraftKey={seed?.draftKey} /> : error ? <div className="assistants-query-error">
          <p className="assistants-error" role="alert">{error}</p>
          <button type="button" className="assistants-button" onClick={() => setAttempt(value => value + 1)}>{t('retry')}</button>
        </div> : <p role="status">{t('preparingWorkThread')}</p>}
      </section>
    </div>
  );
}
