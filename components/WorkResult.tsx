import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type RpcData, type RpcInput } from '../rpc.ts';
import { hostOf, prChip, workOutcomeLabel, workOutcomeTone } from '../ui-logic.ts';
import { PanelIcon, PanelLink } from './PanelUi.tsx';

type ResultView = RpcData<'workResultGet'>;
type Report = NonNullable<ResultView['report']>;

export function WorkOutcome({ outcome }: { outcome: NonNullable<ResultView['item']['workOutcome']> }) {
  return <span className="assistants-work-outcome">
    <span className="assistants-outcome-lens" data-tone={workOutcomeTone(outcome)} aria-hidden="true" />
    {workOutcomeLabel(outcome)}
  </span>;
}

export function WorkPrChip({ pr }: { pr: ResultView['pr'] }) {
  const chip = prChip(pr);
  if (!chip) return null;
  const description = ['PR ветки окружения', chip.attention].filter(Boolean).join(' · ');
  return <a className="assistants-watch-link assistants-pr-chip" href={chip.url} target="_blank" rel="noreferrer noopener"
    title={description} aria-description={description}>
    <span>{chip.label}</span><PanelIcon name="external" size={12} /><small>из BB</small>
  </a>;
}

function Artifact({ artifact }: { artifact: Report['artifacts'][number] }) {
  if (artifact.kind === 'file' || artifact.kind === 'commit') {
    return <>{artifact.label && <span>{artifact.label} </span>}
      <code>{artifact.kind === 'file' ? artifact.path : artifact.sha}</code></>;
  }
  const host = hostOf(artifact.url);
  const label = artifact.label ?? 'Pull request';
  return <>
    {host ? <>
      <a className="assistants-watch-link" href={artifact.url} target="_blank" rel="noreferrer noopener">{label}</a>
      {' '}<small className="assistants-hint">{host}</small>
    </> : <span>{label}</span>}
    {artifact.kind === 'pull_request' && <>{' '}<small className="assistants-hint">по словам исполнителя</small></>}
  </>;
}

// This is the existing server message for the key conflict. Other CONFLICT responses require a fresh report.
const duplicateKey = 'Заметка с таким ключом уже есть в памяти.';

function MemoryCandidate({ candidate, input, name, assistantId, stale, onConflict, onRetry }: {
  candidate: Report['memoryCandidates'][number];
  input: RpcInput<'workMemoryAccept'>;
  name: string;
  assistantId: string;
  stale: boolean;
  onConflict(): Promise<void>;
  onRetry(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'accepted' | 'duplicate' } | { kind: 'error'; message: string }>();
  const pending = useRef(false);
  const action = useRef<HTMLButtonElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const restoreFocus = useRef(false);
  const accepted = !!candidate.accepted || feedback?.kind === 'accepted';
  const duplicate = feedback?.kind === 'duplicate';

  useLayoutEffect(() => {
    if (accepted || duplicate) {
      if (restoreFocus.current && document.activeElement === document.body) link.current?.focus();
      restoreFocus.current = false;
    }
  }, [accepted, duplicate]);

  useEffect(() => {
    if (candidate.accepted && feedback?.kind === 'accepted') setFeedback(undefined);
  }, [candidate.accepted, feedback?.kind]);

  async function accept() {
    if (pending.current || stale) return;
    pending.current = true;
    restoreFocus.current = document.activeElement === action.current;
    setBusy(true);
    setFeedback(undefined);
    onRetry();
    try {
      const result = await rpc.call('workMemoryAccept', input);
      if (result.ok) setFeedback({ kind: 'accepted' });
      else if (result.code === 'CONFLICT' && result.message === duplicateKey) setFeedback({ kind: 'duplicate' });
      else if (result.code === 'CONFLICT') await onConflict();
      else setFeedback({ kind: 'error', message: result.message });
    } catch {
      setFeedback({ kind: 'error', message: 'Не удалось сохранить заметку в памяти. Повторите запрос.' });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <li className="assistants-item-inset assistants-memory-candidate">
    <strong>{candidate.title}</strong>
    <p className="assistants-note-body">{candidate.body}</p>
    {!(accepted || duplicate) && <button ref={action} type="button" className="assistants-button"
      aria-disabled={busy || stale || undefined} aria-busy={busy || undefined} onClick={() => void accept()}>
      В память «{name}»
    </button>}
    <span role="status" className="assistants-candidate-status">
      {(accepted || duplicate) && <PanelLink ref={link} subPath={`${assistantId}/memory`} className="assistants-watch-link">
        {accepted ? '✓ В памяти' : 'Такой ключ уже есть — открыть память'}
      </PanelLink>}
    </span>
    {!accepted && feedback?.kind === 'error' && <p role="alert" className="assistants-error">{feedback.message}</p>}
  </li>;
}

export function WorkResultDetails({ view, name, refetch }: { view: ResultView; name: string; refetch(): Promise<void> }) {
  const { item, report, launch, lastOutput, guardState, guardSummary } = view;
  const [conflict, setConflict] = useState<{ revision: number; reportId: string }>();
  const conflictAlert = useRef<HTMLParagraphElement>(null);
  const stale = !!conflict && conflict.revision === item.revision && conflict.reportId === report?.id;

  useLayoutEffect(() => {
    if (conflict && !stale && document.activeElement === document.body) conflictAlert.current?.focus();
  }, [conflict, stale]);

  return <div className="assistants-work-details">
    {guardState && <section className="assistants-item-inset">
      <h4>Проверка worktree</h4>
      <p role={guardState === 'tripped' ? 'alert' : 'status'}
        className={guardState === 'tripped' || guardState === 'changed' ? 'assistants-error' : undefined}>
        {guardSummary ?? 'Результат проверки пока недоступен.'}
      </p>
    </section>}
    {report && <section className="assistants-item-inset assistants-work-report">
      <h4>Отчёт исполнителя <small className="assistants-hint">· не проверен</small></h4>
      <p className="assistants-note-body">{report.summary}</p>
      {report.artifacts.length > 0 && <section>
        <h5>Артефакты</h5>
        <ul className="assistants-artifacts">
          {report.artifacts.map((artifact, index) => <li key={index}><Artifact artifact={artifact} /></li>)}
        </ul>
      </section>}
      {report.followups.length > 0 && <section>
        <h5>Следующие шаги</h5>
        <ol className="assistants-work-followups">
          {report.followups.map((step, index) => <li className="assistants-note-body" key={index}>{step}</li>)}
        </ol>
      </section>}
      {report.memoryCandidates.length > 0 && <section>
        <h5>В память помощника</h5>
        <ul className="assistants-candidates">
          {report.memoryCandidates.map(candidate => <MemoryCandidate key={report.id + ':' + candidate.index}
            name={name} assistantId={item.assistantId} stale={stale} candidate={candidate}
            input={{ itemId: item.id, expectedItemRevision: item.revision, reportId: report.id, candidateIndex: candidate.index }}
            onRetry={() => setConflict(undefined)} onConflict={async () => {
              setConflict({ revision: item.revision, reportId: report.id });
              await refetch();
            }} />)}
        </ul>
      </section>}
    </section>}
    {conflict && <p ref={conflictAlert} tabIndex={-1} role="alert" className="assistants-error">Отчёт обновился, проверьте ещё раз</p>}
    {item.workOutcome === 'settled' && lastOutput !== null && <section className="assistants-item-inset assistants-work-report">
      <h4>Последнее сообщение треда <small className="assistants-hint">· не проверено</small></h4>
      <p className="assistants-note-body">{lastOutput}</p>
    </section>}
    {item.workOutcome === 'failed' && launch.failureText && <p className="assistants-note-body">{launch.failureText}</p>}
  </div>;
}
