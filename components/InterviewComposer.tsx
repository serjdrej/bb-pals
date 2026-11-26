import { useLayoutEffect, useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_useRpcQuery, useBbContext, useComposers, useRpc,
  type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import { rememberInterviewLaunch, savedInterviewLaunch } from '../panel-session.ts';
import {
  assistantsRpc, type AssistantPreferences, type InterviewLaunchSelection, type ModelRoute, type ModelSelection, type RpcData,
} from '../rpc.ts';
import {
  interviewComposerSeed, interviewModelCatalogInput, isInterviewComposer, launchModelRoute, launchSelection, matchingModelCatalog,
  modelRouteKey, sameExecution,
} from '../ui-logic.ts';
import { useComposerCatalog } from './FirstChat.tsx';

type Placement = Pick<InterviewLaunchSelection, 'projectId' | 'environment'>;
type Boot = {
  route: ModelRoute;
  seed: ReturnType<typeof interviewComposerSeed>;
  model: ModelSelection | null | undefined;
  confirmation: string | undefined;
};
const disabledRoute: ModelRoute = { kind: 'host', hostId: 'unresolved' };

function useModelCatalog(route: ModelRoute | undefined, model?: ModelSelection) {
  const input = interviewModelCatalogInput(route ?? disabledRoute, model);
  const valid = assistantsRpc.modelCatalog.input.safeParse(input).success;
  const query = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'modelCatalog', input: valid ? input : interviewModelCatalogInput(disabledRoute),
    enabled: !!route && valid,
  });
  const data = query.data?.ok ? matchingModelCatalog(route, query.data.data) : undefined;
  const error = route && (!valid ? 'Сохранённая модель недоступна. Выберите замену.'
    : query.data?.ok === false ? query.data.message : query.error ? 'Не удалось проверить модели на выбранном размещении.' : undefined);
  return { data, error, refetch: query.refetch, fetching: query.isFetching };
}

export function InterviewComposer({ draftKey, preferences, disabled, onSubmit }: {
  draftKey: string;
  preferences: AssistantPreferences;
  disabled: boolean;
  onSubmit(request: NewThreadRequest): Promise<void>;
}) {
  const context = useBbContext();
  const { data: catalog, error, refetch } = useComposerCatalog(true, true);
  const [saved] = useState(() => savedInterviewLaunch(draftKey));
  const [chosenHost, setChosenHost] = useState('');
  const [boot, setBoot] = useState<Boot>();
  const placement = catalog?.placement;
  const project = placement?.projects.find(project => project.id === (preferences.projectId ?? context.projectId)) ??
    placement?.projects.find(project => project.id === catalog?.personalProjectId);
  const personal = project?.id === catalog?.personalProjectId;
  const eligibleHosts = placement?.hosts.filter(host => project?.hostIds.includes(host.id)) ?? [];
  const preferredHost = chosenHost || preferences.hostId || (personal ? placement?.primaryHostId : undefined);
  const hostId = eligibleHosts.find(host => host.id === preferredHost)?.id ?? (eligibleHosts.length === 1 ? eligibleHosts[0].id : undefined);
  const requested: Placement | undefined = saved?.selection ?? (project && hostId ? {
    projectId: project.id, environment: { type: 'host', hostId, workspace: personal ? { type: 'personal' } : { type: 'unmanaged', path: null } },
  } : undefined);
  const initialRoute = requested && launchModelRoute(requested);
  const initial = useModelCatalog(boot ? undefined : initialRoute, saved?.manual ? saved.selection : undefined);
  if (!boot && requested && initialRoute && (initial.data || initial.error)) {
    const model = initial.data?.recommendation;
    setBoot({
      route: initialRoute, model, seed: interviewComposerSeed(requested, model, saved?.selection.permissionMode),
      confirmation: model ? undefined : initial.error || initial.data?.reason.message,
    });
  }
  if (boot) return <SeededComposer boot={boot} draftKey={draftKey} savedManual={saved?.manual ?? false}
    disabled={disabled} onSubmit={onSubmit} />;

  if (!requested && placement) return eligibleHosts.length ? <label className="assistants-interview-placement">
    <span>Машина для интервью</span>
    <select className="assistants-control" disabled={disabled} value={chosenHost} onChange={event => setChosenHost(event.target.value)}>
      <option value="">Выберите машину</option>
      {eligibleHosts.map(host => <option key={host.id} value={host.id}>{host.name}</option>)}
    </select>
  </label> : <div className="assistants-query-error">
    <p role="status" className="assistants-hint">Для интервью нет доступной машины с рабочей копией выбранного проекта.</p>
    <button type="button" className="assistants-button" onClick={() => void refetch()}>Повторить</button>
  </div>;
  if (error && !requested) return <div className="assistants-query-error">
    <p role="alert" className="assistants-error">Не удалось загрузить машины и проекты.</p>
    <button type="button" className="assistants-button" onClick={() => void refetch()}>Повторить</button>
  </div>;
  return <p role="status" aria-busy="true">Проверяем модели для интервью…</p>;
}

function SeededComposer({ boot, draftKey, savedManual, disabled, onSubmit }: {
  boot: Boot; draftKey: string; savedManual: boolean; disabled: boolean;
  onSubmit(request: NewThreadRequest): Promise<void>;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const composer = useComposers().find(item => item.scope.kind === 'new-thread' && isInterviewComposer(item.key, draftKey));
  const selection = composer?.selection ? launchSelection(composer.selection) : undefined;
  const observedRoute = selection && launchModelRoute(selection);
  const route = selection ? observedRoute : boot.route;
  const routeKey = modelRouteKey(route);
  const { data, error, refetch, fetching } = useModelCatalog(route);
  const [confirmation, setConfirmation] = useState(boot.confirmation);
  const [actionPending, setActionPending] = useState(false);
  const [actionError, setActionError] = useState('');
  const firstSelection = useRef(true);
  const previous = useRef({ key: modelRouteKey(boot.route), manual: savedManual, model: boot.model });
  const serializedSelection = selection ? JSON.stringify(selection) : '';
  const savedForRoute = routeKey && data ? savedInterviewLaunch(draftKey, routeKey)?.selection : undefined;

  useLayoutEffect(() => {
    if (confirmation || actionPending || !serializedSelection || !routeKey) return;
    const current: InterviewLaunchSelection = JSON.parse(serializedSelection);
    const last = previous.current;
    if (firstSelection.current) {
      firstSelection.current = false;
      if (boot.model && last.key === routeKey && !sameExecution(current, boot.model)) {
        setConfirmation('BB изменил модель при открытии композера. Проверьте выбор перед отправкой.');
        return;
      }
    }
    const manual = last.key === routeKey && (last.manual || !sameExecution(current, last.model));
    rememberInterviewLaunch(draftKey, { selection: current, manual });
    previous.current = { key: routeKey, manual, model: current };
  }, [actionPending, boot.model, confirmation, draftKey, routeKey, serializedSelection]);

  function remember(current: InterviewLaunchSelection) {
    firstSelection.current = false;
    rememberInterviewLaunch(draftKey, { selection: current, manual: true });
    previous.current = { key: modelRouteKey(launchModelRoute(current)), manual: true, model: current };
    setConfirmation(undefined);
    setActionError('');
  }

  async function useChoice(model: ModelSelection) {
    if (!composer || !route) return;
    setActionPending(true);
    setActionError('');
    try {
      const applied = launchSelection(await composer.setSelection({
        providerId: model.providerId, model: model.model, reasoningLevel: model.reasoningLevel,
        ...(model.serviceTier === undefined ? {} : { serviceTier: model.serviceTier }),
      }));
      if (!applied || modelRouteKey(launchModelRoute(applied)) !== routeKey ||
        !sameExecution(model, { ...applied, serviceTier: model.serviceTier === undefined ? undefined : applied.serviceTier }))
        throw new Error('Настройки изменились, пока BB проверял модель.');
      remember(applied);
    } catch {
      setActionError('BB не смог применить этот выбор. Проверьте машину и модель.');
    } finally {
      setActionPending(false);
    }
  }

  async function start(request: NewThreadRequest) {
    if (confirmation || actionPending) throw new Error('Подтвердите модель интервью перед отправкой.');
    const current = launchSelection(request);
    const submittedRoute = current && launchModelRoute(current);
    if (!current || !submittedRoute) throw new Error('Выберите существующую машину или рабочее окружение для интервью.');
    if (matchingModelCatalog(submittedRoute, data)?.automaticRecommendation === null && !previous.current.manual) {
      const message = 'Подтвердите выбранную модель для этого размещения.';
      setConfirmation(message);
      throw new Error(message);
    }
    const input = assistantsRpc.modelCatalog.input.safeParse(interviewModelCatalogInput(submittedRoute, current, true));
    if (!input.success) throw new Error('Проверьте модель и параметры запуска интервью.');
    try {
      const checked = await rpc.call('modelCatalog', input.data).catch(() => undefined);
      if (!checked) throw new Error('Не удалось обновить модели перед отправкой.');
      if (!checked.ok) throw new Error(checked.message);
      const { recommendation, placement, reason } = checked.data;
      if (!recommendation) {
        setConfirmation(reason.message);
        throw new Error(reason.message);
      }
      if (modelRouteKey(placement.route) !== modelRouteKey(submittedRoute) || placement.projectId !== current.projectId)
        throw new Error('Размещение изменилось. Проверьте машину и проект перед отправкой.');
      const actual = { ...current, model: recommendation.model };
      remember(actual);
      return onSubmit({ ...request, model: actual.model });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Не удалось проверить модель перед отправкой.';
      setActionError(message);
      throw new Error(message);
    }
  }

  const recommendation = data?.automaticRecommendation;
  const canChange = !!composer && !disabled && !actionPending;
  return <div className="assistants-interview-composer">
    <div className="assistants-interview-advice" aria-live="polite">
      <Advice data={data} error={error} hasRoute={!!route} />
      <div className="assistants-interview-actions">
        {recommendation && <button type="button" className="assistants-button" disabled={!canChange}
          onClick={() => void useChoice(recommendation)}>Использовать рекомендацию</button>}
        {savedForRoute && selection && !sameExecution(selection, savedForRoute) && <button type="button"
          className="assistants-button" disabled={!canChange} onClick={() => void useChoice(savedForRoute)}>Вернуть сохранённую модель</button>}
        {error && <button type="button" className="assistants-button" disabled={fetching}
          onClick={() => void refetch()}>Повторить</button>}
      </div>
    </div>
    {confirmation && <div className="assistants-interview-advice">
      <p role="status" className="assistants-hint">{confirmation}</p>
      <button type="button" className="assistants-button" disabled={!selection || !canChange}
        onClick={() => selection && remember(selection)}>Подтвердить модель композера</button>
    </div>}
    {actionError && <p role="alert" className="assistants-error">{actionError}</p>}
    <div inert={disabled || actionPending}>
      <NewThreadComposer className="assistants-first-composer" layout="document" draftKey={draftKey}
        placeholder="Какую задачу должен решать помощник?" {...boot.seed} onSubmit={start} />
    </div>
  </div>;
}

function Advice({ data, error, hasRoute }: { data: RpcData<'modelCatalog'> | undefined; error?: string; hasRoute: boolean }) {
  if (error) return <p role="status" className="assistants-hint">{error}</p>;
  if (!hasRoute) return <p role="status" className="assistants-hint">Выберите машину или рабочее окружение для подбора модели.</p>;
  if (!data) return <p role="status" className="assistants-hint">Обновляем рекомендацию для выбранной машины…</p>;
  const pick = data.automaticRecommendation;
  return <p className="assistants-hint"><strong>{data.placement.hostName}</strong>
    {pick && <> · {pick.providerId} / {pick.model} · {pick.reasoningLevel}</>}
    <br />{data.automaticReason.message}</p>;
}
