import { useLocale } from './LocaleContext.tsx';
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { experimental_NewThreadComposer as NewThreadComposer, experimental_PluginRpcCallError as RpcCallError, experimental_useRpcQuery, experimental_VoiceInputTextarea as VoiceInputTextarea,
  useBbNavigate, useRpc, type NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { type HandoffChannel } from '../handoff-store.ts';
import { handoffComment, handoffLimits } from '../handoff-text.ts';
import { assistantsRpc, type AssistantPreferences, type AssistantProfile, type HandoffSource, type Result, type RpcData, type RpcInput } from '../rpc.ts';
import { firstHandoffSubmission, handoffEligibilityInput, handoffPrepareInput, handoffRecipientAvailable, handoffSendInput, handoffSourceAllowed } from '../ui-logic.ts';
import { ComposerCatalogState, useAssistantComposerDefaults } from './FirstChat.tsx';

type Prepared = RpcData<'handoffPrepare'>;
type Execution = Extract<RpcInput<'handoffSend'>, { kind: 'first' }>['execution'];
type ActiveDraft = NonNullable<ReturnType<HandoffChannel['snapshot']>['active']>;

function FirstHandoffSettings({ draftKey, preferences, previous, comment, onSelect }: {
  draftKey: string;
  preferences: AssistantPreferences;
  previous?: Execution;
  comment: string;
  onSelect(selection: { execution: Execution; comment: string }): void;
}) {
  const { t } = useLocale();
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(preferences);
  const [error, setError] = useState('');
  function select(request: NewThreadRequest) {
    const selection = firstHandoffSubmission(request);
    if (!selection) {
      const message = t('handoffTaskInvalid');
      setError(message);
      throw new Error(message);
    }
    onSelect(selection);
  }
  return <div className="assistants-handoff-settings">
    <p className="assistants-hint">{t('handoffCheckSettings')}</p>
    {waitingForCatalog && !previous
      ? <ComposerCatalogState catalog={catalog} loadingLabel={t('loadingFirstChatSettings')} />
      : <NewThreadComposer className="assistants-first-composer" layout="document" draftKey={draftKey} focusRequest={1}
        initialPrompt={comment} placeholder={t('handoffTaskPlaceholder')} {...props}
        {...(previous && { defaultProjectId: previous.projectId, defaultEnvironment: previous.environment,
          defaultProviderId: previous.providerId, defaultModel: previous.model, defaultReasoningLevel: previous.reasoningLevel,
          defaultServiceTier: previous.serviceTier, defaultPermissionMode: previous.permissionMode })}
        onSubmit={select} />}
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </div>;
}

function PreviewCard({ preview }: { preview: Prepared['preview'] }) {
  const { t } = useLocale();
  const token = `@thread:${preview.threadId}`;
  return <section className="assistants-handoff-preview">
    <h3>{preview.kind === 'thread' ? t('threadCardAndReply') :
      t('messagePreviewTitle', { number: preview.seq, role: preview.role === 'user' ? t('user') : t('assistantRole') })}</h3>
    <pre>{token}{preview.kind === 'message' && ` (${token}#msg=${preview.seq})`}{'\n\n'}{preview.attachment}</pre>
    {preview.truncated && <p className="assistants-hint">{t('previewTruncated')}</p>}
  </section>;
}

function SourcePreview({ source, onWholeMessage }: { source: HandoffSource; onWholeMessage(): void }) {
  const { t, rpcMessage } = useLocale();
  const { data, error, isFetching, refetch } = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'handoffPreview', input: { source },
  });
  if (error || data?.ok === false) return <div>
    <p role="alert" className="assistants-error">{data?.ok === false ? rpcMessage(data) : t('previewLoadFailed')}</p>
    {data?.ok === false && data.code === 'SELECTION_MISMATCH'
      ? <button type="button" className="assistants-button" onClick={onWholeMessage}>{t('previewWholeMessage')}</button>
      : <button type="button" className="assistants-button" disabled={isFetching}
          onClick={() => void refetch()}>{t('refreshPreview')}</button>}
  </div>;
  return data?.ok ? <PreviewCard preview={data.data} /> :
    <p role="status">{t('preparingPreview')}</p>;
}

function HandoffEditor({ channel, active, profiles, loading, sourceAccess, retryAccess, visible, onClose }: {
  channel: HandoffChannel;
  active: ActiveDraft;
  profiles: readonly AssistantProfile[];
  loading: boolean;
  sourceAccess: 'allowed' | 'denied' | 'loading' | 'error';
  retryAccess(): void;
  visible: boolean;
  onClose(): void;
}) {
  const { t, rpcMessage } = useLocale();
  const { draft, comment, sending, outcome, execution } = active;
  const { source, assistantId = '' } = draft;
  const selectionTooLong = !!(draft.source && draft.selectionTooLong);
  const sourceDenied = sourceAccess !== 'allowed';
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ key: string; result: Result<Prepared> }>();
  const [sendError, setSendError] = useState('');
  const [needsFresh, setNeedsFresh] = useState(false);
  const [settings, setSettings] = useState(false);
  const rpc = useRpc<typeof assistantsRpc>();
  const latestRpc = useRef(rpc);
  useLayoutEffect(() => { latestRpc.current = rpc; }, [rpc]);
  const navigate = useBbNavigate();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const submission = useRef<Promise<void> | null>(null);
  const commentId = useId();
  const profile = profiles.find(item => item.id === assistantId && handoffRecipientAvailable(item));
  const selectedId = profile?.id;
  const key = JSON.stringify([selectedId, source, attempt]);
  const prepared = !sourceDenied && reply?.key === key && reply.result.ok ? reply.result.data : undefined;
  const editingSettings = settings && prepared?.destination.kind === 'first' && !needsFresh;
  const prepareError = reply?.key === key && !reply.result.ok ? reply.result : undefined;
  const cleaned = handoffComment(comment);
  const count = Array.from(cleaned).length;
  const validComment = count > 0 && count <= handoffLimits.comment;
  const ask = source?.kind === 'message' ? t('whatToDoWithMessage') : t('whatToDoWithContext');

  useLayoutEffect(() => {
    if (visible) (textarea.current ?? closeButton.current)?.focus({ preventScroll: true });
  }, [visible, !!source, sourceDenied]);
  useLayoutEffect(() => {
    if (outcome && visible) closeButton.current?.focus();
  }, [outcome, visible]);
  useLayoutEffect(() => {
    if (execution && !settings && visible) confirmButton.current?.focus();
  }, [execution, settings, visible]);

  useEffect(() => {
    if (!source || !selectedId || selectionTooLong || sourceDenied || outcome) return;
    let cancelled = false;
    void latestRpc.current.call('handoffPrepare', handoffPrepareInput(selectedId, source)).then(result => {
      if (!cancelled) setReply({ key, result });
    }, () => {
      if (!cancelled) setReply({ key, result: { ok: false, code: 'UNAVAILABLE', retryable: true,
        message: t('handoffPrepareFailed') } });
    });
    return () => { cancelled = true; };
  }, [key, outcome, selectedId, selectionTooLong, source, sourceDenied]);

  function resetPreparation() {
    setSendError('');
    setNeedsFresh(false);
    setSettings(false);
    channel.update(draft.id, { execution: undefined });
    setAttempt(value => value + 1);
  }

  function prepareWholeMessage() {
    if (source?.kind !== 'message') return;
    channel.edit({ ...draft, selectionTooLong: undefined, source: { kind: 'message', threadId: source.threadId, seq: source.seq, messageId: source.messageId } });
    resetPreparation();
  }

  function send() {
    if (submission.current || channel.snapshot().active?.sending || !prepared || !validComment || needsFresh || outcome) return;
    if (prepared.destination.kind === 'first' && (!execution || settings)) return;
    const input = handoffSendInput(prepared.ticket, crypto.randomUUID(), cleaned,
      prepared.destination.kind === 'first' ? execution : undefined);
    channel.update(draft.id, { sending: true });
    setSendError('');
    submission.current = Promise.resolve().then(async () => {
      const result = await rpc.call('handoffSend', input);
      if (result.ok) channel.update(draft.id, { comment: '', outcome: result.data });
      else if (result.code === 'LAUNCH_UNCERTAIN') channel.update(draft.id, {
        outcome: { delivery: 'uncertain', message: rpcMessage(result) },
      });
      else {
        setSendError(rpcMessage(result));
        setNeedsFresh(result.code !== 'INVALID_COMMENT');
      }
    }).catch((error: unknown) => {
      if (error instanceof RpcCallError && error.code === 'invalid_input') {
        setSendError(t('handoffInputRejected'));
        setNeedsFresh(true);
      } else channel.update(draft.id, { outcome: { delivery: 'uncertain', message: t('deliveryUnknown') } });
    }).finally(() => {
      submission.current = null;
      channel.update(draft.id, { sending: false });
    });
  }

  function openChat(threadId: string) {
    onClose();
    navigate.toThread(threadId);
  }

  return <div className="assistants-handoff-editor">
    {outcome ? (
      outcome.delivery === 'uncertain' ? <div>
        <p role="alert" className="assistants-error">{outcome.message}</p>
        {comment && <p className="assistants-handoff-retained">{comment}</p>}
        {prepared?.destination.kind === 'existing'
          ? <button type="button" className="assistants-button" onClick={() => {
            if (prepared.destination.kind === 'existing') openChat(prepared.destination.rootThreadId);
          }}>{t('openPalChat')}</button>
          : <button type="button" className="assistants-button" onClick={() => {
            onClose();
            navigate.toPluginPanel('pals', { subPath: assistantId });
          }}>{t('openPalProfile')}</button>}
      </div> : <div className="assistants-actions">
        <p role="status">{outcome.delivery === 'queued' ? t('queued') : outcome.delivery === 'started' ? t('chatStartedAndSent') : t('sent')}</p>
        <button type="button" className="assistants-button assistants-primary" onClick={() => openChat(outcome.threadId)}>
          {t('openPalChat')}
        </button>
      </div>
    ) : !source ? <p role="alert">{t('draftLost')}</p>
      : sourceDenied ? <>
        <p role="status">{sourceAccess === 'denied' ? t('handoffSourceDenied') :
          sourceAccess === 'loading' ? t('checkingSource') : t('sourceCheckFailed')}</p>
        {sourceAccess === 'error' && <button type="button" className="assistants-button" onClick={retryAccess}>{t('retry')}</button>}
        {comment && <p className="assistants-handoff-retained">{comment}</p>}
      </> : <>
      <label className="assistants-field">{t('pal')}
        <select className="assistants-control" disabled={sending || loading} value={profile?.id ?? ''} onChange={event => {
          channel.edit({ ...draft, assistantId: event.target.value });
          resetPreparation();
        }}>
          <option value="">{loading ? t('loadingPals') : t('choosePal')}</option>
          {profiles.filter(handoffRecipientAvailable).map(item => <option key={item.id} value={item.id}>
            {item.name} · {item.threadId ? t('existingChat') : t('firstChat')}
          </option>)}
        </select>
      </label>
      {prepared ? <PreviewCard preview={prepared.preview} /> :
        !selectionTooLong && !prepareError && <SourcePreview source={source} onWholeMessage={prepareWholeMessage} />}
      {profile && reply?.key !== key && !selectionTooLong && <p role="status">{t('checkingRecipient')}</p>}
      {selectionTooLong && <p role="alert" className="assistants-error">{t('selectionTooLong')}</p>}
      {prepareError && <p role="alert" className="assistants-error">{rpcMessage(prepareError)}</p>}
      {(selectionTooLong || prepareError?.code === 'SELECTION_MISMATCH') &&
        <button type="button" className="assistants-button" onClick={prepareWholeMessage}>{t('previewWholeMessage')}</button>}
      {prepareError && prepareError.code !== 'SELECTION_MISMATCH' && <button type="button" className="assistants-button"
        onClick={resetPreparation}>{t('refreshPreview')}</button>}
      {!editingSettings && <>
        <label className="assistants-field">{ask}
          <VoiceInputTextarea ref={textarea} className="assistants-control" rows={3} value={comment} disabled={sending}
            aria-describedby={commentId} aria-invalid={count > handoffLimits.comment}
            onValueChange={next => channel.update(draft.id, { comment: next })} />
        </label>
        <p id={commentId} className={count > handoffLimits.comment ? 'assistants-error' : 'assistants-hint'}>
          {count} / {handoffLimits.comment}
        </p>
      </>}
      {prepared?.destination.kind === 'first' && !needsFresh && <>
        {settings ? <FirstHandoffSettings draftKey={`assistant-handoff-settings-${draft.id}-${assistantId}`}
          preferences={prepared.destination.preferences} previous={execution} comment={comment}
          onSelect={selection => { channel.update(draft.id, selection); setSettings(false); }} />
          : <button type="button" className="assistants-button" disabled={sending} onClick={() => setSettings(true)}>
            {execution ? t('editLaunchSettings') : t('chooseLaunchSettings')}
          </button>}
      </>}
      {sendError && <p role="alert" className="assistants-error">{sendError}</p>}
      {needsFresh && <button type="button" className="assistants-button" onClick={resetPreparation}>{t('refreshPreview')}</button>}
      {prepared?.destination.kind === 'first' && execution && !settings && !needsFresh &&
        <p className="assistants-hint">{t('recipient', { name: profile?.name ?? '' })}</p>}
    </>}
    <div className="assistants-actions">
      {!outcome && prepared && !needsFresh && (prepared.destination.kind === 'existing' || (execution && !settings)) &&
        <button ref={confirmButton} type="button" className="assistants-button assistants-primary" disabled={sending || !validComment}
          onClick={send}>{sending ? t('sendingHandoff') : prepared.destination.kind === 'first' ? t('startChatAndHandOff') : t('sendToPal', { name: profile?.name ?? '' })}</button>}
      <button ref={closeButton} type="button" className="assistants-button" disabled={sending} onClick={onClose}>
        {outcome ? t('close') : t('cancel')}
      </button>
    </div>
  </div>;
}

export function HandoffComposer({ channel, profiles, loading, listError, onRefresh, visible = true, onClose }: {
  channel: HandoffChannel;
  profiles: readonly AssistantProfile[];
  loading: boolean;
  listError: boolean;
  onRefresh(): void;
  visible?: boolean;
  onClose(): void;
}) {
  const { t } = useLocale();
  const { active, incoming } = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const keepButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (visible && incoming) keepButton.current?.focus({ preventScroll: true });
  }, [visible, incoming]);
  const sourceId = active?.draft.source?.threadId;
  const eligibility = experimental_useRpcQuery({ contract: assistantsRpc, method: 'handoffEligibility',
    input: handoffEligibilityInput([sourceId ?? 'handoff-no-source']), enabled: !!sourceId });
  const sourceAccess = sourceId && handoffSourceAllowed(sourceId, eligibility) ? 'allowed' :
    eligibility.isFetching || eligibility.isLoading ? 'loading' :
    eligibility.error || !eligibility.data?.ok ? 'error' : 'denied';
  if (!active) return null;
  return <section aria-label={t('handoffToPal')} className="assistants-handoff"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || active.sending) return;
      event.preventDefault();
      event.stopPropagation();
      if (incoming) channel.keep();
      else onClose();
    }}>
    {incoming && <div className="assistants-item-inset assistants-handoff-conflict">
      <p role="alert">{t('handoffAlreadyOpen')}</p>
      <div className="assistants-actions">
        <button ref={keepButton} type="button" className="assistants-button" onClick={() => channel.keep()}>{t('keepCurrentDraft')}</button>
        <button type="button" className="assistants-button" disabled={active.sending} onClick={() => channel.replace()}>{t('replaceDraft')}</button>
      </div>
    </div>}
    {listError && <div className="assistants-query-error">
      <p role="status">{t('palsRefreshFailed')}</p>
      <button type="button" className="assistants-button" onClick={onRefresh}>{t('retry')}</button>
    </div>}
    <div inert={!!incoming}>
      <HandoffEditor key={active.draft.id} channel={channel} active={active} profiles={profiles} loading={loading}
        sourceAccess={sourceAccess} retryAccess={() => void eligibility.refetch()} visible={visible && !incoming} onClose={onClose} />
    </div>
  </section>;
}
