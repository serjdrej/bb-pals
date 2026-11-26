import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { experimental_NewThreadComposer as NewThreadComposer, experimental_PluginRpcCallError as RpcCallError, experimental_useRpcQuery,
  useBbNavigate, useRpc, type NewThreadRequest } from '@get-bb/plugin-sdk/app';
import { type HandoffChannel } from '../handoff-store.ts';
import { handoffComment, handoffLimits } from '../handoff-text.ts';
import { assistantsRpc, type AssistantPreferences, type AssistantProfile, type Result, type RpcData, type RpcInput } from '../rpc.ts';
import { handoffEligibilityInput, handoffExecutionFrom, handoffPrepareInput, handoffSendInput } from '../ui-logic.ts';
import { ComposerCatalogState, useAssistantComposerDefaults } from './FirstChat.tsx';

type Prepared = RpcData<'handoffPrepare'>;
type Execution = Extract<RpcInput<'handoffSend'>, { kind: 'first' }>['execution'];
type ActiveDraft = NonNullable<ReturnType<HandoffChannel['snapshot']>['active']>;
const unknownDelivery = 'Результат неизвестен. Проверьте чат помощника и его очередь.';
const settingsPrompt = 'Подтвердить настройки первого чата';

function FirstHandoffSettings({ draftKey, preferences, previous, onSelect }: {
  draftKey: string;
  preferences: AssistantPreferences;
  previous?: Execution;
  onSelect(execution: Execution): void;
}) {
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(preferences);
  const [error, setError] = useState('');
  function select(request: NewThreadRequest) {
    const execution = handoffExecutionFrom(request, settingsPrompt);
    if (!execution) {
      const message = 'Оставьте в конструкторе текст «Подтвердить настройки первого чата», уберите вложения и выберите немедленный запуск.';
      setError(message);
      throw new Error(message);
    }
    onSelect(execution);
  }
  return <div className="assistants-handoff-settings">
    <p className="assistants-hint">Выберите настройки запуска и подтвердите их кнопкой конструктора. Поручение можно изменить в поле выше.</p>
    {waitingForCatalog && !previous
      ? <ComposerCatalogState catalog={catalog} loadingLabel="Загрузка настроек первого чата…" />
      : <NewThreadComposer className="assistants-first-composer" layout="document" draftKey={draftKey}
        initialPrompt={settingsPrompt} placeholder={settingsPrompt} {...props}
        {...(previous && { defaultProjectId: previous.projectId, defaultEnvironment: previous.environment,
          defaultProviderId: previous.providerId, defaultModel: previous.model, defaultReasoningLevel: previous.reasoningLevel,
          defaultServiceTier: previous.serviceTier, defaultPermissionMode: previous.permissionMode })}
        onSubmit={select} />}
    {error && <p role="alert" className="assistants-error">{error}</p>}
  </div>;
}

function PreviewCard({ preview }: { preview: Prepared['preview'] }) {
  const token = `@thread:${preview.threadId}`;
  return <section className="assistants-handoff-preview">
    <h3>{preview.kind === 'thread' ? 'Карточка треда и последний ответ' :
      `Сообщение №${preview.seq} · ${preview.role === 'user' ? 'Пользователь' : 'Ассистент'}`}</h3>
    <pre>{token}{preview.kind === 'message' && ` (${token}#msg=${preview.seq})`}{'\n\n'}{preview.attachment}</pre>
    {preview.truncated && <p className="assistants-hint">Текст предпросмотра усечён.</p>}
  </section>;
}

function HandoffEditor({ channel, active, profiles, loading, sourceDenied, visible, onClose }: {
  channel: HandoffChannel;
  active: ActiveDraft;
  profiles: readonly AssistantProfile[];
  loading: boolean;
  sourceDenied: boolean;
  visible: boolean;
  onClose(): void;
}) {
  const { draft, comment, sending, outcome } = active;
  const [source, setSource] = useState(draft.source);
  const [selectionTooLong, setSelectionTooLong] = useState(!!(draft.source && draft.selectionTooLong));
  const [assistantId, setAssistantId] = useState(draft.assistantId ?? '');
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ key: string; result: Result<Prepared> }>();
  const [sendError, setSendError] = useState('');
  const [needsFresh, setNeedsFresh] = useState(false);
  const [settings, setSettings] = useState(false);
  const [execution, setExecution] = useState<Execution>();
  const rpc = useRpc<typeof assistantsRpc>();
  const latestRpc = useRef(rpc);
  useLayoutEffect(() => { latestRpc.current = rpc; }, [rpc]);
  const navigate = useBbNavigate();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const submission = useRef<Promise<void> | null>(null);
  const commentId = useId();
  const profile = profiles.find(item => item.id === assistantId && !item.archived);
  const selectedId = profile?.id;
  const key = JSON.stringify([selectedId, source, attempt]);
  const prepared = !sourceDenied && reply?.key === key && reply.result.ok ? reply.result.data : undefined;
  const prepareError = reply?.key === key && !reply.result.ok ? reply.result : undefined;
  const cleaned = handoffComment(comment);
  const count = Array.from(cleaned).length;
  const validComment = count > 0 && count <= handoffLimits.comment;
  const ask = source?.kind === 'message' ? 'Что сделать с этим сообщением?' : 'Что сделать с контекстом?';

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
        message: 'Не удалось подготовить передачу.' } });
    });
    return () => { cancelled = true; };
  }, [key, outcome, selectedId, selectionTooLong, source, sourceDenied]);

  function resetPreparation() {
    setSendError('');
    setNeedsFresh(false);
    setSettings(false);
    setExecution(undefined);
    setAttempt(value => value + 1);
  }

  function prepareWholeMessage() {
    if (source?.kind !== 'message') return;
    setSource({ kind: 'message', threadId: source.threadId, seq: source.seq, messageId: source.messageId });
    setSelectionTooLong(false);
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
        outcome: { delivery: 'uncertain', message: result.message },
      });
      else {
        setSendError(result.message);
        setNeedsFresh(result.code !== 'INVALID_COMMENT');
      }
    }).catch((error: unknown) => {
      if (error instanceof RpcCallError && error.code === 'invalid_input') {
        setSendError('BB отклонил параметры передачи. Откройте новый предпросмотр.');
        setNeedsFresh(true);
      } else channel.update(draft.id, { outcome: { delivery: 'uncertain', message: unknownDelivery } });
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
          }}>Открыть чат помощника</button>
          : <button type="button" className="assistants-button" onClick={() => {
            onClose();
            navigate.toPluginPanel('assistants', { subPath: assistantId });
          }}>Открыть профиль помощника</button>}
      </div> : <div className="assistants-actions">
        <p role="status">{outcome.delivery === 'queued' ? 'В очереди' : outcome.delivery === 'started' ? 'Чат создан, поручение передано' : 'Отправлено'}</p>
        <button type="button" className="assistants-button assistants-primary" onClick={() => openChat(outcome.threadId)}>
          Открыть чат помощника
        </button>
      </div>
    ) : !source ? <p role="alert">Черновик истёк или утрачен. Повторите действие в исходном треде.</p>
      : sourceDenied ? <>
        <p role="alert">Передача из этого треда недоступна.</p>
        {comment && <p className="assistants-handoff-retained">{comment}</p>}
      </> : <>
      <label className="assistants-field">Помощник
        <select className="assistants-control" disabled={sending || loading} value={profile?.id ?? ''} onChange={event => {
          setAssistantId(event.target.value);
          resetPreparation();
        }}>
          <option value="">{loading ? 'Загрузка помощников…' : 'Выберите помощника'}</option>
          {profiles.filter(item => !item.archived).map(item => <option key={item.id} value={item.id}>
            {item.name} · {item.threadId ? 'существующий чат' :
              item.rootUnavailable || item.rootStartPending ? 'проверка привязки' : 'первый чат'}
          </option>)}
        </select>
      </label>
      {prepared && <PreviewCard preview={prepared.preview} />}
      {profile && reply?.key !== key && !selectionTooLong && <p role="status">Подготовка предпросмотра…</p>}
      {selectionTooLong && <p role="alert" className="assistants-error">Выделение слишком длинное. Выделите более короткий фрагмент.</p>}
      {prepareError && <p role="alert" className="assistants-error">{prepareError.message}</p>}
      {(selectionTooLong || prepareError?.code === 'SELECTION_MISMATCH') &&
        <button type="button" className="assistants-button" onClick={prepareWholeMessage}>Предпросмотреть целое сообщение</button>}
      {prepareError && prepareError.code !== 'SELECTION_MISMATCH' && <button type="button" className="assistants-button"
        onClick={resetPreparation}>Обновить предпросмотр</button>}
      <label className="assistants-field">{ask}
        <textarea ref={textarea} className="assistants-control" rows={3} value={comment} disabled={sending}
          aria-describedby={commentId} aria-invalid={count > handoffLimits.comment}
          onChange={event => channel.update(draft.id, { comment: event.target.value })} />
      </label>
      <p id={commentId} className={count > handoffLimits.comment ? 'assistants-error' : 'assistants-hint'}>
        {count} / {handoffLimits.comment}
      </p>
      {prepared?.destination.kind === 'first' && !needsFresh && <>
        {settings ? <FirstHandoffSettings draftKey={`assistant-handoff-settings-${draft.id}-${assistantId}`}
          preferences={prepared.destination.preferences} previous={execution}
          onSelect={selection => { setExecution(selection); setSettings(false); }} />
          : <button type="button" className="assistants-button" disabled={sending} onClick={() => setSettings(true)}>
            {execution ? 'Изменить настройки запуска' : 'Выбрать настройки запуска'}
          </button>}
      </>}
      {sendError && <p role="alert" className="assistants-error">{sendError}</p>}
      {needsFresh && <button type="button" className="assistants-button" onClick={resetPreparation}>Обновить предпросмотр</button>}
      {prepared?.destination.kind === 'first' && execution && !settings && !needsFresh &&
        <p className="assistants-hint">Получатель · {profile?.name}</p>}
    </>}
    <div className="assistants-actions">
      {!outcome && prepared && !needsFresh && (prepared.destination.kind === 'existing' || (execution && !settings)) &&
        <button ref={confirmButton} type="button" className="assistants-button assistants-primary" disabled={sending || !validComment}
          onClick={send}>{sending ? 'Передача…' : prepared.destination.kind === 'first' ? 'Создать чат и передать' : `Отправить ${profile?.name}`}</button>}
      <button ref={closeButton} type="button" className="assistants-button" disabled={sending} onClick={onClose}>
        {outcome ? 'Закрыть' : 'Отмена'}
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
  const { active, incoming } = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const sourceId = active?.draft.source?.threadId;
  const eligibility = experimental_useRpcQuery({ contract: assistantsRpc, method: 'handoffEligibility',
    input: handoffEligibilityInput([sourceId ?? 'handoff-no-source']), enabled: !!sourceId });
  const sourceDenied = eligibility.data?.ok === true &&
    eligibility.data.data.eligible.some(entry => entry.threadId === sourceId && !entry.allowed);
  if (!active) return null;
  return <section aria-label="Передать помощнику" className="assistants-handoff"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || active.sending) return;
      event.preventDefault();
      event.stopPropagation();
      if (incoming) channel.keep();
      else onClose();
    }}>
    {incoming && <div className="assistants-item-inset assistants-handoff-conflict">
      <p role="alert">Текущий черновик содержит комментарий. Какой черновик открыть?</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button" onClick={() => channel.keep()}>Сохранить текущий черновик</button>
        <button type="button" className="assistants-button" disabled={active.sending} onClick={() => channel.replace()}>Заменить новым</button>
      </div>
    </div>}
    {listError && <div className="assistants-query-error">
      <p role="status">Не удалось обновить список помощников.</p>
      <button type="button" className="assistants-button" onClick={onRefresh}>Повторить</button>
    </div>}
    <HandoffEditor key={active.draft.id} channel={channel} active={active} profiles={profiles} loading={loading}
      sourceDenied={sourceDenied} visible={visible} onClose={onClose} />
  </section>;
}
