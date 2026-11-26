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

function validationMessage(blueprint: Blueprint, issues?: readonly { path: PropertyKey[]; message: string }[]) {
  if (issues?.length) {
    switch (issues[0].path[0]) {
      case 'profile': return 'Проверьте имя, аватар и настройки первого чата.';
      case 'memory': return 'Заполните ключ, заголовок и содержимое каждого блока. Ключи должны быть уникальны.';
      case 'memoryOps': return 'Проверьте ключи и содержимое предложенных изменений памяти.';
      case 'seedOps':
      case 'routineSeeds': return 'Проверьте названия, расписания и содержимое заготовок.';
      case 'push': return 'Проверьте часовой пояс, дневной лимит и границы тихих часов.';
      case 'routine':
      case 'routines': return 'Проверьте названия, проекты, расписания, цели GitHub и промпты рутин.';
      case 'assistantId': return 'Выберите помощника.';
      case 'initialPrompt': return 'Введите промпт для разового действия.';
      case 'rationale': return 'Укажите обоснование.';
      default: return 'Проверьте настройки запуска.';
    }
  }
  const routines = blueprint.outcome === 'new_assistant' ? blueprint.routines
    : blueprint.outcome === 'add_routine' ? [blueprint.routine] : [];
  return routines.some(({ trigger }) => trigger.triggerType === 'once' && trigger.runAt <= Date.now())
    ? 'Укажите будущую дату для разового расписания рутины.' : '';
}

function useApplyRequest(interviewId: string) {
  const attempt = useRef<ApplyInput | undefined>(undefined);
  return (revision: number, target?: Snapshot) => {
    if (!attempt.current || attempt.current.expectedRevision !== revision || attempt.current.baseDigest !== target?.baseDigest ||
      attempt.current.confirmedRootId !== target?.currentRootId) {
      const suffix = target ? '.' + target.baseDigest + '.' + (target.currentRootId ?? 'no-root') : '';
      const key = 'bb-assistants.blueprint-apply.' + interviewId + '.' + revision + suffix;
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
  const invalid = blueprint && validationMessage(blueprint, parsed?.success === false ? parsed.error.issues : undefined);
  const imported = manualBlueprint(blueprint ? { revision: draft?.revision ?? revision, blueprint } : undefined);
  const editingImported = manual && !!imported && !scratch;
  const readError = query.data?.ok === false ? query.data.message : query.error ? 'Не удалось загрузить черновик.' : '';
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
    if (pending.current || frozen || !parsed?.success || validationMessage(parsed.data)) return;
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
        } else setError(response.message);
        return;
      }
      let expectedRevision = draft?.revision ?? revision;
      if (draft) {
        const response = await rpc.call('blueprintEdit', builderInputs.blueprintEdit(interviewId,
          action === 'overwrite' ? revision : expectedRevision, parsed.data));
        if (!response.ok) {
          setError(response.message);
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
        setError(response.message);
      }
    } catch {
      if (sendingApply) setApplyUncertain(true);
      setError(sendingApply ? 'Не удалось подтвердить применение. Сверьте результат или повторите тот же запрос.'
        : 'Не удалось подтвердить сохранение. Ваши правки остались в форме.');
    } finally {
      pending.current = false;
      setBusy(false);
      void query.refetch();
    }
  }

  const owner = blueprint?.outcome === 'add_routine' && profiles.find(profile => profile.id === blueprint.assistantId);
  const targetName = diff?.profile.before.name ?? profiles.find(profile => profile.id === interview.targetAssistantId)?.name ?? 'помощнику';
  const applyLabel = blueprint?.outcome === 'new_assistant' ? 'Создать помощника'
    : blueprint?.outcome === 'add_routine' ? 'Добавить рутину к ' + (owner ? owner.name : blueprint.assistantId || 'помощнику')
      : blueprint?.outcome === 'update_assistant' ? 'Применить изменения к «' + targetName + '»' : 'Подготовить запуск';
  return <>
    {manual && scratch && imported && <div className="assistants-actions assistants-blueprint-return">
      <button type="button" className="assistants-button" onClick={onManual}>Открыть проект из интервью</button>
    </div>}
    <section className="assistants-blueprint" hidden={manual && scratch} aria-busy={busy || undefined}>
      {readError && <div className="assistants-query-error">
        <p role="alert" className="assistants-error">{readError}</p>
        <button type="button" className="assistants-button" disabled={query.isFetching}
          onClick={() => void query.refetch()}>Обновить черновик</button>
      </div>}
      {result && <BlueprintResult result={result} interviewId={interviewId} profiles={profiles} onOpen={onOpen} />}
      {!blueprint && !readError && <p role="status" className="assistants-hint">{!latest ? 'Загрузка черновика…'
        : interview.state === 'archived' ? 'У этого интервью нет черновика.'
          : 'Интервьюер соберёт черновик помощника здесь, как только прояснит задачу.'}</p>}
      {blueprint && (!result || draft) && <>
        {result && draft && <p role="alert" className="assistants-error">Проект уже применён. Ниже остались ваши несохранённые правки.</p>}
        <div className="assistants-field-line">
          <h3>{editingImported ? 'Проект из интервью' : 'Черновик'}</h3>
          <span className="assistants-hint">Ревизия {revision}</span>
        </div>
        {editingImported && <p className="assistants-hint">Профиль, стартовая память, push и рутины сохранятся вместе.</p>}
        {allowManual && (manual || (imported && !frozen)) && <div className="assistants-actions">
          {manual ? <button type="button" className="assistants-button assistants-quiet" disabled={busy}
            onClick={() => onScratch(true)}>Открыть пустую форму / пресеты</button>
            : <button type="button" className="assistants-button" disabled={busy} onClick={onManual}>Открыть в ручной форме</button>}
        </div>}
        {conflict !== undefined && !frozen && <div className="assistants-item-inset">
          <p role="alert">Черновик изменился. Текущая ревизия {conflict}. Ваши правки сохранены в форме.</p>
          <div className="assistants-actions">
            <button type="button" className="assistants-button" disabled={busy || revision < conflict} onClick={() => {
              onDraft(undefined);
              setRejectedRevision(undefined);
              setError('');
            }}>Принять версию интервьюера</button>
            <button type="button" className="assistants-button" disabled={busy || !!invalid || revision < conflict}
              onClick={() => void submit('overwrite')}>Сохранить мои правки поверх</button>
            {revision < conflict && <button type="button" className="assistants-button" disabled={query.isFetching}
              onClick={() => void query.refetch()}>Загрузить ревизию {conflict}</button>}
          </div>
        </div>}
        <BlueprintFields key={draft?.revision ?? revision} blueprint={blueprint} interviewId={interviewId} profiles={profiles}
          projects={catalog.data?.projects ?? []} personalProjectId={catalog.data?.personalProjectId ?? null} template={interview.mode === 'template'}
          savedBudget={draft ? null : latest?.memoryBudget ?? null} disabled={busy || frozen} onChange={change} />
        {targeted && !frozen && draft && <p className="assistants-hint">Сохраните черновик, чтобы увидеть обновлённый предпросмотр.</p>}
        {diff && !draft && interview.targetAssistantId &&
          <BlueprintDiff diff={diff} budget={latest?.memoryBudget ?? null} assistantId={interview.targetAssistantId} />}
        {!frozen && <div className="assistants-blueprint-actions">
          {needsRebase && <div className="assistants-item-inset">
            <p role="status">Сверьте предложение с текущим профилем и подтвердите показанные изменения.</p>
            {diff?.operationConflict && <p>Если показанного блока или заготовки больше нет, предложение создаст новую запись.
              Если достигнут лимит записей, уберите лишние операции из черновика.</p>}
            <button type="button" className="assistants-button" disabled={busy || !!draft || !!invalid || !rebase}
              onClick={() => void submit('rebase')}>Подтвердить сверку</button>
          </div>}
          {rootConfirmation && <div className="assistants-item-inset">
            <p>У помощника открыт корневой чат. SOP и память обновятся при следующей инициализации контекста, модель — для новых запусков.</p>
            <label className="assistants-routine-check"><input type="checkbox" checked={confirmedRoot === rootConfirmation}
              disabled={busy || !!draft || needsRebase} onChange={event => setConfirmedRoot(event.target.checked ? rootConfirmation : '')} />
              Подтверждаю применение к профилю с этим корневым чатом</label>
          </div>}
          {invalid && <p className="assistants-hint">{invalid}</p>}
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="button" className="assistants-button assistants-primary" disabled={busy || !!invalid || conflict !== undefined || !targetReady}
              onClick={() => void submit('apply')}>{applyUncertain ? 'Повторить применение' : applyLabel}</button>
            {draft && <button type="button" className="assistants-button" disabled={busy || !!invalid || conflict !== undefined}
              onClick={() => void submit('save')}>Сохранить черновик</button>}
            {applyUncertain && <button type="button" className="assistants-button" disabled={query.isFetching || busy}
              onClick={() => void query.refetch()}>Сверить результат</button>}
          </div>
        </div>}
      </>}
    </section>
  </>;
}
