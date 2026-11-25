import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_PluginRpcCallError as RpcCallError,
  experimental_useRpcQuery, useBbNavigate, useRpc,
  type NewThreadRequest, type PluginRpcResult,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc } from '../rpc.ts';
import { workThreadStatus } from '../ui-logic.ts';
import { ComposerCatalogState, useAssistantComposerDefaults } from './FirstChat.tsx';
import { PanelIcon } from './PanelUi.tsx';

type Preparation = Extract<PluginRpcResult<typeof assistantsRpc.workPrepare>, { ok: true }>['data'];
type WorkStatus = Extract<PluginRpcResult<typeof assistantsRpc.workGet>, { ok: true }>['data'];
type Owner = { assistantId: string; itemId?: string };
const checking = 'Проверяем, создан ли тред';

function launchReservation(key: string, requestId?: string | null) {
  try {
    if (requestId === null) sessionStorage.removeItem(key);
    else if (requestId !== undefined) sessionStorage.setItem(key, requestId);
    return sessionStorage.getItem(key) ?? undefined;
  } catch { return undefined; }
}

function WorkComposer({ owner, initial }: { owner: Owner; initial: Preparation }) {
  const rpc = useRpc<typeof assistantsRpc>();
  const navigate = useBbNavigate();
  const [prepared, setPrepared] = useState(initial);
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(initial.preferences);
  // The host re-seeds execution choices if any default changes after mounting.
  const [seed, setSeed] = useState(() => waitingForCatalog ? undefined : props);
  if (!seed && !waitingForCatalog) setSeed(props);
  const draftKey = owner.itemId ? 'assistant-work-item-' + owner.itemId : 'assistant-work-profile-' + owner.assistantId;
  const reservationKey = 'bb-assistants.pending.' + draftKey;
  const [requestId, setRequestId] = useState(() => launchReservation(reservationKey));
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
  const submission = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  const recoveryAction = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!requestId || (!threadId && (status?.state !== 'failed' || statusQuery.isFetching))) return;
    launchReservation(reservationKey, null);
    setRequestId(undefined);
    if (!threadId) {
      setError('Запуск отклонён. Проверьте параметры и повторите отправку.');
      setConflict(true);
    }
  }, [requestId, reservationKey, status?.state, statusQuery.isFetching, threadId]);

  useLayoutEffect(() => {
    if ((conflict || uncertain || threadId) && document.activeElement === document.body) recoveryAction.current?.focus();
  }, [conflict, uncertain, threadId]);

  async function refreshPreparation() {
    setRefreshing(true);
    setError('');
    try {
      const result = await rpc.call('workPrepare', owner);
      if (!result.ok) { setError(result.message); return; }
      setPrepared(result.data);
      setConflict(false);
    } catch {
      setError('Не удалось обновить сведения для запуска.');
    } finally {
      setRefreshing(false);
    }
  }

  function submit(request: NewThreadRequest) {
    if (submission.current) return submission.current;
    if (uncertain || conflict || threadId || (owner.itemId && !status)) {
      return Promise.reject(new Error('Проверьте состояние запуска перед отправкой.'));
    }
    setError('');
    launchReservation(reservationKey, prepared.requestId);
    const attempt = async () => {
      const result = await rpc.call('workStart', {
        ...owner, requestId: prepared.requestId, expectedItemRevision: prepared.itemRevision, request,
      }).catch((cause: unknown) => {
        if (cause instanceof RpcCallError && cause.code === 'invalid_input') {
          return { ok: false, code: 'INVALID_CONFIG', message: 'BB отклонил параметры запуска.' } as const;
        }
        return undefined;
      });
      if (result?.ok) {
        launchReservation(reservationKey, null);
        const { threadId, visibility, canSpawnChild } = result.data;
        setPrepared(current => ({ ...current, existingThreadId: threadId }));
        if (visibility !== 'visible' || !canSpawnChild) {
          setLaunchNotice(visibility !== 'visible' ? 'BB создал скрытый тред.' : 'BB создал тред без возможности запускать дочерние треды.');
        } else if (mounted.current) navigate.toThread(threadId);
        return;
      }
      if (!result || result.code === 'LAUNCH_UNCERTAIN' || result.code === 'BUSY' || result.code === 'UNAVAILABLE') {
        setRequestId(prepared.requestId);
        if (owner.itemId) void statusQuery.refetch();
        throw new Error(checking);
      }
      launchReservation(reservationKey, null);
      if (result.code === 'CONFLICT') {
        setConflict(true);
        throw new Error('Данные для запуска изменились. Черновик сохранён.');
      }
      setError(result.message);
      // A confirmed failed attempt can have a request hash tied to the previous draft.
      if (result.code === 'INVALID_CONFIG') setConflict(true);
      throw new Error(result.message);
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
          onClick={() => navigate.toThread(threadId)}>Открыть рабочий тред</button>
        {linked && linked.availability !== 'active' && <p className="assistants-hint">{workThreadStatus(undefined, linked.availability).label}</p>}
        {(launchNotice || linked?.canSpawnChild === false) && <p className="assistants-hint">
          {launchNotice || 'Тред не может запускать дочерние треды.'}</p>}
      </div> : <>
        {seed && <div inert={uncertain || conflict || waitingForStatus}>
          <NewThreadComposer className="assistants-first-composer" layout="document" initialPrompt={initial.initialPrompt}
            draftKey={draftKey} placeholder="Задача для рабочего треда…" {...seed} onSubmit={submit} />
        </div>}
        {!seed && !uncertain && <ComposerCatalogState catalog={catalog} loadingLabel="Загрузка настроек запуска…" />}
        {(waitingForStatus || uncertain) && <div className="assistants-item-inset">
          <p role="status">{uncertain ? checking : 'Проверяем состояние запуска…'}</p>
          {uncertain && <p className="assistants-hint">Черновик сохранён. Можно повторить сверку или вернуться к карточке позже.</p>}
          {statusError && <p className="assistants-error" role="alert">Не удалось сверить состояние запуска.</p>}
          <button type="button" className="assistants-button" ref={conflict ? undefined : recoveryAction} disabled={statusQuery.isFetching}
            onClick={() => void statusQuery.refetch()}>Повторить сверку</button>
          {requestId && status?.state === 'ready' && !statusError && !statusQuery.isFetching &&
            <button type="button" className="assistants-button" onClick={() => {
              setPrepared(current => ({ ...current, requestId }));
              setRequestId(undefined);
            }}>Вернуться к отправке этого запроса</button>}
        </div>}
        {conflict && <div className="assistants-item-inset">
          <p role="alert">Данные для запуска требуют обновления. Введённый текст сохранён.</p>
          <button type="button" className="assistants-button" ref={recoveryAction} disabled={refreshing}
            onClick={() => void refreshPreparation()}>Обновить данные запуска</button>
        </div>}
      </>}
      {error && <p className="assistants-error" role="alert">{error}</p>}
    </>
  );
}

export function WorkLaunchPanel({ assistantId, itemId }: Owner) {
  const rpc = useRpc<typeof assistantsRpc>();
  const latestRpc = useRef(rpc);
  useLayoutEffect(() => { latestRpc.current = rpc; }, [rpc]);
  const [initial, setInitial] = useState<Preparation>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError('');
    void latestRpc.current.call('workPrepare', { assistantId, itemId }).then(result => {
      if (cancelled) return;
      if (result.ok) setInitial(result.data);
      else setError(result.message);
    }, () => {
      if (!cancelled) setError('Не удалось подготовить запуск.');
    });
    return () => { cancelled = true; };
  }, [assistantId, itemId, attempt]);
  return (
    <div className="assistants-main-scroll">
      <section className="assistants-records assistants-work" aria-label="Запуск рабочего треда">
        <span className="assistants-work-mark"><PanelIcon name="aperture" size={24} /></span>
        {initial ? <WorkComposer owner={{ assistantId, itemId }} initial={initial} /> : error ? <div className="assistants-query-error">
          <p className="assistants-error" role="alert">{error}</p>
          <button type="button" className="assistants-button" onClick={() => setAttempt(value => value + 1)}>Повторить</button>
        </div> : <p role="status">Подготовка рабочего треда…</p>}
      </section>
    </div>
  );
}
