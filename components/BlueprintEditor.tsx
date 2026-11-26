import { useRef, useState } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { sessionValue } from '../panel-session.ts';
import { assistantsRpc, blueprintSchema, type AssistantProfile, type Blueprint, type BlueprintApplyResult, type RpcData } from '../rpc.ts';
import { blueprintConflict, builderInputs, manualBlueprint, omitUndefined, type BuilderDraft } from '../ui-logic.ts';
import { BlueprintFields } from './BlueprintFields.tsx';
import { BlueprintResult } from './BlueprintResult.tsx';

type Snapshot = RpcData<'blueprintGet'>;
type Interview = RpcData<'interviewGet'>;
type Action = 'save' | 'overwrite' | 'apply';
type ApplyInput = ReturnType<typeof builderInputs.blueprintApply>;

function validationMessage(blueprint: Blueprint, issues?: readonly { path: PropertyKey[]; message: string }[]) {
  if (issues?.length) {
    switch (issues[0].path[0]) {
      case 'profile': return 'Проверьте имя, аватар и настройки первого чата.';
      case 'memory': return 'Заполните ключ, заголовок и содержимое каждого блока. Ключи должны быть уникальны.';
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
  return (revision: number) => {
    if (attempt.current?.expectedRevision !== revision) {
      const key = 'bb-assistants.blueprint-apply.' + interviewId + '.' + revision;
      const requestId = sessionValue(key) ?? crypto.randomUUID();
      sessionValue(key, requestId);
      attempt.current = builderInputs.blueprintApply(interviewId, revision, requestId);
    }
    return attempt.current;
  };
}

export function BlueprintEditor({ interview, draft, onDraft, manual, scratch, onManual, onScratch, onOpen, profiles }: {
  interview: Interview;
  draft: BuilderDraft | undefined;
  onDraft(draft: BuilderDraft | undefined): void;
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

  function change(value: Blueprint) {
    onDraft({ blueprint: value, revision: draft?.revision ?? revision });
    setError('');
    setApplyUncertain(false);
  }

  async function submit(action: Action) {
    if (pending.current || frozen || !parsed?.success || validationMessage(parsed.data)) return;
    if (action === 'overwrite' ? conflict === undefined || conflict !== revision : conflict !== undefined) return;
    pending.current = true;
    setBusy(true);
    setError('');
    let sendingApply = false;
    try {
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
      const response = await rpc.call('blueprintApply', applyRequest(expectedRevision));
      if (response.ok) {
        setApplyReply(response.data);
        setApplyUncertain(false);
      } else {
        if (response.code === 'CONFLICT' && draft) {
          // A model write can arrive after our edit commits and before apply starts.
          onDraft({ blueprint: parsed.data, revision: expectedRevision });
          setRejectedRevision(response.currentRevision);
        }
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
  const applyLabel = blueprint?.outcome === 'new_assistant' ? 'Создать помощника'
    : blueprint?.outcome === 'add_routine' ? 'Добавить рутину к ' + (owner ? owner.name : blueprint.assistantId || 'помощнику')
      : 'Подготовить запуск';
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
        {(manual || (imported && !frozen)) && <div className="assistants-actions">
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
          projects={catalog.data?.projects ?? []} personalProjectId={catalog.data?.personalProjectId ?? null}
          savedBudget={draft ? null : latest?.memoryBudget ?? null} disabled={busy || frozen} onChange={change} />
        {!frozen && <div className="assistants-blueprint-actions">
          {invalid && <p className="assistants-hint">{invalid}</p>}
          {error && <p role="alert" className="assistants-error">{error}</p>}
          <div className="assistants-actions">
            <button type="button" className="assistants-button assistants-primary" disabled={busy || !!invalid || conflict !== undefined}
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
