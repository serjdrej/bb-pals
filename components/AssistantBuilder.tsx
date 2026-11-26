import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  experimental_useRpcQuery, ThreadChat, useRpc, type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import { rememberInterview, selectedInterview, sessionValue } from '../panel-session.ts';
import { assistantsRpc, type AssistantPreferences, type AssistantProfile, type RpcData, type RpcInput } from '../rpc.ts';
import { builderInputs, type BuilderDraft, type TemplateAdaptationInput } from '../ui-logic.ts';
import { BlueprintEditor } from './BlueprintEditor.tsx';
import { InterviewComposer } from './InterviewComposer.tsx';
import { defaultPreferences } from './ProfileEditor.tsx';

type Interview = RpcData<'interviewGet'>;
type Tab = 'interview' | 'blueprint';

const tabs = [['interview', 'Интервью'], ['blueprint', 'Черновик']] as const;
const pendingKey = 'bb-assistants.interview.pending';
const historyKey = 'bb-assistants.interview.history';
const composerKey = 'bb-assistants.interview.composer';
const emptyId = '00000000-0000-4000-8000-000000000000';
const stateOrder = { starting: 0, uncertain: 1, failed: 2, open: 3, archived: 4 };

function newer(a: Interview | undefined, b: Interview | undefined) {
  if (!a || !b) return a ?? b;
  if (a.revision !== b.revision) return a.revision > b.revision ? a : b;
  return stateOrder[a.state] >= stateOrder[b.state] ? a : b;
}

export function AssistantBuilder({ mobile, profiles, manualForm, initialMode = 'interview', onOpen, target, template }: {
  mobile: boolean;
  profiles: AssistantProfile[];
  manualForm?: ReactNode;
  initialMode?: 'interview' | 'manual';
  onOpen(path: string): void;
  target?: AssistantProfile;
  template?: { id: string; staged?: TemplateAdaptationInput; prepare: ReactNode };
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const scope: RpcInput<'interviewActive'>['scope'] = target ? { targetAssistantId: target.id } : template ? { templateId: template.id } : undefined;
  const suffix = target ? '.target.' + target.id : template ? '.template.' + template.id : '';
  const scopedSelection = 'bb-assistants.interview.selected' + suffix;
  const active = experimental_useRpcQuery({ contract: assistantsRpc, method: 'interviewActive', input: builderInputs.interviewActive(scope) });
  const [selection, setSelection] = useState<string | null | undefined>(() => {
    if (!scope) return selectedInterview();
    const saved = sessionValue(scopedSelection);
    return saved === '' ? null : saved;
  });
  const [reservation, setReservation] = useState(() => sessionValue(pendingKey + suffix));
  const [history, setHistory] = useState(() => (sessionValue(historyKey + suffix) ?? '').split(',')
    .filter(interviewId => assistantsRpc.interviewGet.input.safeParse(builderInputs.interviewGet(interviewId)).success));
  const [observed, setObserved] = useState<Interview>();
  const [mode, setMode] = useState(initialMode);
  const [scratch, setScratch] = useState(true);
  const [tab, setTab] = useState<Tab>('interview');
  const [drafts, setDrafts] = useState<Record<string, BuilderDraft | undefined>>({});
  const [composeKey, setComposeKey] = useState(() => sessionValue(composerKey + suffix) ?? 'initial' + suffix);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unknownStart, setUnknownStart] = useState(false);
  const [requestMissing, setRequestMissing] = useState(false);
  const pending = useRef(false);
  const startId = useRef(reservation);
  const scopedPreferences = target ? { ...target.preferences, projectId: target.rootProjectId ?? target.preferences.projectId, model: null }
    : template?.staged?.draft.profile.preferences;
  const latestPreferences = useRef(scopedPreferences ?? defaultPreferences);
  const [preferences, setPreferences] = useState<AssistantPreferences>(latestPreferences.current);
  const activeInterview = active.data?.ok ? active.data.data : undefined;
  const interviewId = reservation ?? (selection === undefined ? activeInterview?.interviewId : selection);
  const lookup = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'interviewGet', input: builderInputs.interviewGet(interviewId ?? emptyId),
    enabled: !!interviewId,
  });
  const lookupInterview = lookup.data?.ok && lookup.data.data.interviewId === interviewId ? lookup.data.data : undefined;
  const interview = newer(observed?.interviewId === interviewId ? observed : undefined, newer(lookupInterview,
    activeInterview?.interviewId === interviewId ? activeInterview ?? undefined : undefined));
  const composing = selection === null || interview?.state === 'failed' || (!!reservation && interview?.state !== 'open') ||
    (selection === undefined && !reservation && active.data?.ok && active.data.data === null) || requestMissing;
  const showChat = mode === 'interview' && (!mobile || tab === 'interview');
  const showDraft = mode === 'manual' || (!!interview && (!mobile || tab === 'blueprint'));
  const showTabs = mobile && mode === 'interview' && !!interview;
  const tabId = useId();
  const tabButtons = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const chatPane = useRef<HTMLElement>(null);
  const draftPane = useRef<HTMLDivElement>(null);
  const focusManual = useRef(false);
  const recoveryButton = useRef<HTMLButtonElement>(null);
  const archiveKey = interviewId ? 'bb-assistants.archive.' + interviewId : '';
  const [archiveRetry, setArchiveRetry] = useState<string>();
  const readError = (selection === undefined && !interview && !interviewId)
    ? active.data?.ok === false ? active.data.message : active.error ? 'Не удалось проверить активное интервью.' : ''
    : !interview && !composing && !reservation && (lookup.data?.ok === false ? lookup.data.message
      : lookup.error ? 'Не удалось загрузить интервью.' : '');

  useLayoutEffect(() => {
    if (mode === 'manual' && focusManual.current) {
      focusManual.current = false;
      const fields = draftPane.current?.querySelectorAll<HTMLElement>('[data-assistants-focus="editor-name"]');
      Array.from(fields ?? []).find(field => field.getClientRects().length)?.focus();
    }
  }, [mode, scratch]);

  useLayoutEffect(() => {
    if (!showChat || document.activeElement !== document.body) return;
    if (interview?.state === 'open') chatPane.current?.focus({ preventScroll: true });
    else if (unknownStart || interview?.state === 'uncertain') recoveryButton.current?.focus({ preventScroll: true });
  }, [interview?.state, unknownStart, showChat]);

  function remember(id: string) {
    setHistory(previous => {
      if (previous.includes(id)) return previous;
      return [...previous, id];
    });
  }
  useLayoutEffect(() => { sessionValue(historyKey + suffix, history.join(',')); }, [history, suffix]);

  function persistSelection(id: string | null | undefined) {
    if (suffix) sessionValue(scopedSelection, id === undefined ? null : id ?? '');
    else rememberInterview(id);
  }

  useLayoutEffect(() => {
    if (!reservation || pending.current || unknownStart || interview?.interviewId !== reservation ||
      interview.state === 'starting' || interview.state === 'uncertain') return;
    setSelection(interview.interviewId);
    persistSelection(interview.interviewId);
    sessionValue(pendingKey + suffix, null);
    setReservation(undefined);
    if (interview.state === 'failed') startId.current = undefined;
  }, [reservation, interview, unknownStart]);

  function choose(next: string | null) {
    if (pending.current) return;
    if (interviewId && (interview || reservation)) remember(interviewId);
    if (next) remember(next);
    if (reservation && next !== reservation) {
      sessionValue(pendingKey + suffix, null);
      setReservation(undefined);
    }
    startId.current = next === reservation ? reservation : undefined;
    setSelection(next);
    persistSelection(next);
    setError('');
    setUnknownStart(false);
    setRequestMissing(false);
    setMode('interview');
    setTab('interview');
    if (next === null) setPreferences(latestPreferences.current);
    const key = crypto.randomUUID();
    sessionValue(composerKey + suffix, key);
    setComposeKey(key);
  }

  function record(view: Interview) {
    setObserved(view);
    setSelection(view.interviewId);
    persistSelection(view.state === 'archived' ? undefined : view.interviewId);
    remember(view.interviewId);
    setUnknownStart(false);
    setRequestMissing(false);
    if (view.state !== 'starting' && view.state !== 'uncertain') {
      sessionValue(pendingKey + suffix, null);
      setReservation(undefined);
    }
  }

  async function run(action: () => Promise<void>, fallback: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) {
      const message = cause instanceof BuilderActionError ? cause.message : fallback;
      setError(message);
      throw new Error(message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function start(request: NewThreadRequest) {
    if (pending.current) return Promise.reject(new Error('Запуск уже выполняется.'));
    if (target && (target.archived || target.rootStartPending || (target.threadId && request.projectId !== target.rootProjectId)))
      return Promise.reject(new Error('Для интервью нужен активный помощник и проект его корневого чата.'));
    if (template && !template.staged) return Promise.reject(new Error('Подготовьте черновик шаблона.'));
    const requestId = startId.current ??= crypto.randomUUID();
    const input = builderInputs.interviewStart(requestId, request, target ? { targetAssistantId: target.id } : template?.staged);
    if (!assistantsRpc.interviewStart.input.safeParse(input).success)
      return Promise.reject(new Error('Введите первое сообщение и проверьте настройки запуска.'));
    return run(async () => {
      sessionValue(pendingKey + suffix, requestId);
      setReservation(requestId);
      setUnknownStart(true);
      const response = await rpc.call('interviewStart', input);
      if (!response.ok) {
        if (['INVALID_CONFIG', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'TARGET_CHANGED', 'BUSY'].includes(response.code)) {
          sessionValue(pendingKey + suffix, null);
          setReservation(undefined);
          setUnknownStart(false);
          startId.current = undefined;
        }
        throw new BuilderActionError(response.message);
      }
      const { projectId, environment } = input.request;
      latestPreferences.current = {
        projectId, hostId: environment.type === 'host' ? environment.hostId ?? null : null,
        model: null,
      };
      record(response.data);
      if (response.data.state === 'failed') {
        // A definitive BB rejection allows a new payload on the next send.
        startId.current = undefined;
        throw new BuilderActionError('BB отклонил запуск. Проверьте настройки и повторите отправку.');
      }
      if (response.data.state !== 'open') throw new BuilderActionError('Запуск интервью ещё требует сверки.');
    }, 'Не удалось подтвердить запуск интервью. Сверьте его состояние.');
  }

  function reconcile() {
    const id = interview?.interviewId ?? reservation ?? interviewId;
    if (!id) return;
    void run(async () => {
      const response = await rpc.call('interviewGet', builderInputs.interviewGet(id));
      if (response.ok) {
        record(response.data);
        if (response.data.state === 'failed') startId.current = undefined;
        return;
      }
      if (response.code === 'NOT_FOUND' && reservation === id) {
        setRequestMissing(true);
        setUnknownStart(false);
        return;
      }
      throw new BuilderActionError(response.message);
    }, 'Не удалось сверить запуск интервью.').catch(() => {});
  }

  function archive() {
    if (!interview || !archiveKey) return;
    const stored = sessionValue(archiveKey);
    const input = builderInputs.interviewArchive(interview);
    if (stored !== undefined) input.expectedRevision = Number(stored);
    void run(async () => {
      setSelection(interview.interviewId);
      persistSelection(interview.interviewId);
      remember(interview.interviewId);
      sessionValue(archiveKey, String(input.expectedRevision));
      setArchiveRetry(interview.interviewId);
      const response = await rpc.call('interviewArchive', input);
      if (!response.ok) {
        if (response.code === 'CONFLICT' && response.currentRevision !== undefined && response.currentRevision !== input.expectedRevision + 1) {
          sessionValue(archiveKey, null);
          setArchiveRetry(undefined);
          void lookup.refetch();
        }
        throw new BuilderActionError(response.message);
      }
      sessionValue(archiveKey, null);
      setArchiveRetry(undefined);
      record(response.data);
    }, 'Не удалось подтвердить архивацию. Повторите сверку.').catch(() => {});
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, current: Tab) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'interview' : event.key === 'End' ? 'blueprint'
      : current === 'interview' ? 'blueprint' : 'interview';
    setTab(next);
    tabButtons.current[next]?.focus();
  }

  const ids = [...new Set([...history, ...(interview ? [interview.interviewId] : [])])];
  const verifyingStart = !requestMissing && (unknownStart || interview?.state === 'starting' || interview?.state === 'uncertain' ||
    (!!reservation && !interview));
  const canStartNew = !!interview || verifyingStart;
  const retryArchive = !!interview && (archiveRetry === interview.interviewId || !!sessionValue(archiveKey));

  if (composing && template && !template.staged && !verifyingStart) return template.prepare;

  return <div className="assistants-builder">
    {!scope && <nav className="assistants-builder-bar" aria-label="Способ создания помощника">
      <button type="button" className="assistants-button" aria-pressed={mode === 'interview'} onClick={() => setMode('interview')}>
        Собрать через интервью
      </button>
      <button type="button" className="assistants-button" aria-pressed={mode === 'manual'} onClick={() => {
        if (mode !== 'manual') { setMode('manual'); setScratch(true); }
      }}>
        Вручную / из пресета
      </button>
    </nav>}
    {mode === 'interview' && <div className="assistants-builder-bar assistants-builder-tools">
      {canStartNew && <button type="button" className="assistants-button" disabled={busy} onClick={() => choose(null)}>Новое интервью</button>}
      {ids.length > 0 && (ids.length > 1 || !interview) && <label className="assistants-builder-select">
        <span className="sr-only">Выбрать интервью</span>
        <select className="assistants-control" value={interviewId ?? ''} disabled={busy}
          onChange={event => choose(event.target.value || null)}>
          <option value="">Выберите интервью</option>
          {ids.map((id, index) => <option key={id} value={id}>Интервью {index + 1}</option>)}
        </select>
      </label>}
      {interview && (retryArchive || interview.state === 'open' || interview.state === 'failed') &&
        <button type="button" className="assistants-button assistants-quiet" disabled={busy} onClick={archive}>
          {retryArchive ? 'Повторить архивацию' : 'Завершить / архивировать интервью'}
        </button>}
      {error && <p role="alert" className="assistants-error">{error}</p>}
    </div>}
    {showTabs && <div className="assistants-builder-bar" role="tablist" aria-label="Интервью и черновик">
      {tabs.map(([key, label]) => <button type="button" className="assistants-button" role="tab" key={key}
        id={tabId + '-' + key} aria-controls={tabId + '-pane-' + key} aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
        ref={element => { tabButtons.current[key] = element; }}
        onKeyDown={event => onTabKey(event, key)} onClick={() => setTab(key)}>{label}</button>)}
    </div>}
    <div className="assistants-builder-split" data-split={mode === 'interview' && !!interview && !mobile}>
      <section ref={chatPane} className="assistants-builder-chat" hidden={!showChat} tabIndex={showTabs ? 0 : -1}
        id={tabId + '-pane-interview'} role={showTabs ? 'tabpanel' : undefined}
        aria-labelledby={showTabs ? tabId + '-interview' : undefined} aria-label={showTabs ? undefined : 'Интервью'}>
        {showChat && interview?.state === 'open' && interview.threadId && !verifyingStart &&
          <ThreadChat key={interview.threadId} threadId={interview.threadId} variant="full" className="min-h-0 flex-1" />}
        <div className="assistants-main-scroll assistants-builder-intro"
          hidden={interview?.state === 'open' && !!interview.threadId && !verifyingStart}>
          {composing && target && <p className="assistants-item-inset">
            SOP и память помощника «{target.name}» будут переданы выбранному провайдеру при запуске интервью.
          </p>}
          {composing && target?.archived && <p role="status">Чтобы начать адаптацию, верните помощника из архива.</p>}
          {composing && !target?.archived && <InterviewComposer key={composeKey} draftKey={'assistant-interview-' + composeKey}
            preferences={scopedPreferences ?? preferences} disabled={verifyingStart || busy || !!target?.rootStartPending} onSubmit={start} />}
          {verifyingStart && <div className="assistants-item-inset">
            <p role="status">Проверяем, создан ли тред интервью.</p>
            <button type="button" className="assistants-button" disabled={busy} ref={recoveryButton} onClick={reconcile}>Сверить запуск</button>
          </div>}
          {requestMissing && <p role="status" className="assistants-hint">Запуск пока не найден. Можно отправить сообщение повторно с тем же запросом.</p>}
          {interview?.state === 'failed' && !error &&
            <p className="assistants-hint">BB отклонил запуск. Проверьте настройки и повторите отправку.</p>}
          {interview?.state === 'archived' && <p role="status">Интервью архивировано.</p>}
          {readError && <div className="assistants-query-error">
            <p role="alert" className="assistants-error">{readError}</p>
            <button type="button" className="assistants-button" disabled={active.isFetching || lookup.isFetching}
              onClick={() => void (interviewId ? lookup.refetch() : active.refetch())}>Повторить</button>
          </div>}
          {!interview && !composing && !verifyingStart && !readError && <p role="status">Загрузка интервью…</p>}
        </div>
      </section>
      <div ref={draftPane} className="assistants-builder-draft assistants-main-scroll" hidden={!showDraft}
        tabIndex={showTabs ? 0 : undefined} id={tabId + '-pane-blueprint'}
        role={showTabs ? 'tabpanel' : undefined} aria-labelledby={showTabs ? tabId + '-blueprint' : undefined}>
        {interview ? <BlueprintEditor key={interview.interviewId} interview={interview} draft={drafts[interview.interviewId]}
          onDraft={draft => setDrafts(current => ({ ...current, [interview.interviewId]: draft }))}
          allowManual={!scope} manual={mode === 'manual'} scratch={scratch} onScratch={setScratch}
          onManual={() => { focusManual.current = true; setScratch(false); setMode('manual'); }}
          profiles={profiles} onOpen={onOpen} /> : null}
        <div className="assistants-blueprint-scratch" hidden={mode !== 'manual' || (!!interview && !scratch)}>{manualForm}</div>
      </div>
    </div>
  </div>;
}

class BuilderActionError extends Error {}
