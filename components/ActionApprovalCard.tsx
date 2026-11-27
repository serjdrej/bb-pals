import { useRef, useState, type ReactNode } from 'react';
import { experimental_useRpcQuery, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { approvalFormPayload, assistantsRpc, type ApprovalFormPayload, type ApprovalParameters, type RpcInput } from '../rpc.ts';
import { approvalFormSubmission } from '../ui-logic.ts';

const labels: Record<ApprovalParameters['kind'], string> = {
  git_commit: 'Создать коммит', git_push: 'Отправить изменения в Git', pr_create: 'Создать pull request',
  pr_ready: 'Перевести pull request в Ready', pr_merge: 'Слить pull request', pr_comment: 'Оставить комментарий в pull request',
  file_edit: 'Изменить файлы', command: 'Выполнить команду',
};

export function ActionApprovalCard({ payload, expiresAt, children }: {
  payload: ApprovalParameters; expiresAt: number; children?: ReactNode;
}) {
  const { kind, title, plan, risk, files, diffExcerpt, target, rollback } = payload;
  const destination = [target?.repo, target?.prNumber === undefined ? null : '#' + target.prNumber,
    target?.ref, target?.headSha, kind === 'pr_merge' ? target?.mergeMethod ?? 'squash' : null].filter(Boolean);
  const expires = new Date(expiresAt);
  return <section className="assistants-approval" aria-label="Запрос одобрения">
    <header><strong>{title}</strong><span>{labels[kind]}</span></header>
    {destination.length > 0 && <div className="assistants-approval-target" aria-label="Цель">{destination.join(' · ')}</div>}
    <div><strong>План</strong><ol>{plan.map((step, index) => <li key={index}>{step}</li>)}</ol></div>
    {!!files?.length && <details><summary>Затронутые файлы ({files.length})</summary>
      <ul>{files.map((file, index) => <li key={index}><code>{file}</code></li>)}</ul>
    </details>}
    {diffExcerpt && <details><summary>Фрагмент diff</summary><pre>{diffExcerpt}</pre></details>}
    <div><strong>Риск</strong><p>{risk}</p></div>
    {rollback && <div><strong>Откат</strong><p>{rollback}</p></div>}
    <small>Ответ до <time dateTime={expires.toISOString()}>{expires.toLocaleString('ru-RU')}</time></small>
    {children}
  </section>;
}

function ApprovalForm({ payload, submit, cancel }: Pick<PluginPendingInteractionProps, 'submit' | 'cancel'> & {
  payload: ApprovalFormPayload;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const submitting = useRef(false);
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalGet', input: { approvalId: payload.approvalId } });
  const data = query.data?.ok ? query.data.data : null;
  async function respond(choice: RpcInput<'approvalDecide'>['choice'] | 'cancel') {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(false);
    try {
      await (choice === 'cancel' ? cancel() : submit(approvalFormSubmission(payload, choice, note)));
    } catch {
      setError(true);
      submitting.current = false;
      setBusy(false);
    }
  }
  const closed = data !== null && data.status !== 'pending';
  return <ActionApprovalCard payload={payload} expiresAt={payload.expiresAt}>
    <label>Заметка к решению
      <textarea value={note} maxLength={1000} rows={2} disabled={busy || closed} onChange={e => setNote(e.target.value)} />
    </label>
    {data?.status === 'pending' && !data.canApprove && <p role="status">Сейчас одобрение недоступно.</p>}
    {error && <p role="alert">Не удалось отправить ответ. Попробуйте ещё раз.</p>}
    <div className="assistants-approval-actions">
      <button type="button" disabled={busy || !data?.canApprove} onClick={() => void respond('approve')}>Одобрить</button>
      <button type="button" disabled={busy || closed} onClick={() => void respond('deny')}>Отклонить</button>
      <button type="button" disabled={busy} onClick={() => void respond('cancel')}>Отмена</button>
    </div>
  </ActionApprovalCard>;
}

export function ActionApprovalRenderer({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = approvalFormPayload.safeParse(interaction.payload);
  return parsed.success
    ? <ApprovalForm key={interaction.id} payload={parsed.data} submit={submit} cancel={cancel} />
    : <div className="assistants-approval"><p role="alert">Не удалось прочитать запрос одобрения.</p>
      <button type="button" onClick={() => void cancel().catch(() => undefined)}>Отмена</button></div>;
}
