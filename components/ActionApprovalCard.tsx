import { useLocale } from './LocaleContext.tsx';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { experimental_copyToClipboard, experimental_Diff as Diff, experimental_useRpcQuery, experimental_VoiceInputTextarea as VoiceInputTextarea, UrlLink, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { approvalFormPayload, assistantsRpc, type ApprovalFormPayload, type ApprovalParameters, type RpcInput } from '../rpc.ts';
import type { MessageKey } from '../i18n.ts';
import { toast } from 'sonner';
import { approvalDiffPatch, approvalFormSubmission, approvalTargetDetails, fullTime, shortSha } from '../ui-logic.ts';

const labels: Record<ApprovalParameters['kind'], MessageKey> = {
  git_commit: 'commitAction', git_push: 'pushAction', pr_create: 'createPr',
  pr_ready: 'markPrReady', pr_merge: 'mergePr', pr_comment: 'commentPr',
  file_edit: 'editFiles', command: 'runCommand',
};

export function ActionApprovalTarget({ payload }: { payload: ApprovalParameters }) {
  const { locale, t } = useLocale();
  const destination = approvalTargetDetails(payload, locale);
  const sha = payload.target?.headSha;
  return <div className="assistants-approval-target" aria-label={t('target')}>
    {t(labels[payload.kind])}{' · ' + destination}
    {sha && ' · '}{sha && <code className="assistants-sha" title={sha}>{shortSha(sha)}</code>}
    {sha && <button type="button" className="assistants-copy" title={sha} aria-label={t('copy')} onClick={() => {
      void experimental_copyToClipboard({ text: sha }).then(copied => copied ? toast.success(t('copied')) : toast.error(t('copyFailed')));
    }}>{t('copy')}</button>}
  </div>;
}


function diffExcerptPatch(payload: ApprovalParameters) {
  if (!payload.diffExcerpt) return { path: payload.files?.[0] ?? 'approval.diff', patch: '' };
  const path = payload.files?.[0] ?? 'approval.diff';
  return { path, patch: approvalDiffPatch(payload.diffExcerpt, path) };
}

export function ActionApprovalCard({ payload, expiresAt, showTarget = true, children }: {
  payload: ApprovalParameters; expiresAt: number; showTarget?: boolean; children?: ReactNode;
}) {
  const { locale, t } = useLocale();
  const { title, plan, risk, files, rollback } = payload;
  const diff = diffExcerptPatch(payload);
  const expires = new Date(expiresAt);
  return <section lang={locale} className="assistants-approval" aria-label={t('approvalRequest')}>
    <header><strong>{title}</strong></header>
    <p>{t('action')}: {t(labels[payload.kind])}</p>
    {showTarget && <ActionApprovalTarget payload={payload} />}
    {plan[0] && <p>{t('expectedConsequence')}: {plan[0]}</p>}
    <div><strong>{t('risk')}</strong><p>{risk}</p></div>
    <small>{t('replyBy')} <time dateTime={expires.toISOString()}>{fullTime(expiresAt, locale)}</time></small>
    {payload.kind === 'pr_ready' && payload.target?.repo && payload.target.prNumber && <p role="note" className="assistants-hint">
      {t('manualPrReadyNote')}{' '}
      <UrlLink href={`https://github.com/${payload.target.repo}/pull/${payload.target.prNumber}`} target="_blank" rel="noreferrer">
        {t('openPullRequest')}
      </UrlLink>
    </p>}
    <details><summary>{t('planAndRisk')}</summary>
      <div><strong>{t('plan')}</strong><ol>{plan.map((step, index) => <li key={index}>{step}</li>)}</ol></div>
      {!!files?.length && <details><summary>{t('affectedFiles', { count: files.length })}</summary>
        <ul>{files.map((file, index) => <li key={index}><code>{file}</code></li>)}</ul>
      </details>}
      {diff.patch && <details><summary>{t('diffExcerpt')}</summary>
        <Diff path={diff.path} patch={diff.patch} overflow="scroll" />
      </details>}
      {rollback && <div><strong>{t('rollback')}</strong><p>{rollback}</p></div>}
    </details>
    {children}
  </section>;
}

function ApprovalForm({ payload, submit, cancel }: Pick<PluginPendingInteractionProps, 'submit' | 'cancel'> & {
  payload: ApprovalFormPayload;
}) {
  const { t } = useLocale();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const submitting = useRef(false);
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'approvalGet', input: { approvalId: payload.approvalId } });
  const data = query.data?.ok ? query.data.data : null;
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const initiator = data ? list.data?.find(profile => profile.id === data.assistantId)?.name : undefined;
  const deadline = data?.expiresAt ?? payload.expiresAt;
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  async function respond(choice: RpcInput<'approvalDecide'>['choice'] | 'cancel') {
    if (submitting.current) return;
    if (choice !== 'cancel') {
      if (data === null || data.status !== 'pending' || (data.expiresAt ?? payload.expiresAt) <= Date.now()) return;
      if (choice === 'approve' && !data.canApprove) return;
    }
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
  const loaded = data !== null;
  const expired = deadline <= Math.max(clock, Date.now());
  const pending = data?.status === 'pending';
  const closed = loaded && (!pending || expired);
  return <ActionApprovalCard payload={payload} expiresAt={payload.expiresAt}>
    {initiator && <p>{t('initiator')}: {initiator}</p>}
    <label>{t('decisionNote')}
      <VoiceInputTextarea value={note} maxLength={1000} rows={2} disabled={busy || closed || !loaded} onValueChange={setNote} />
    </label>
    {data?.status === 'pending' && !data.canApprove && <p role="status">{t('approvalUnavailable')}</p>}
    {error && <p role="alert">{t('approvalReplyFailed')}</p>}
    <div className="assistants-approval-actions">
      <button type="button" disabled={busy || !loaded || !pending || expired || !data?.canApprove} onClick={() => void respond('approve')}>{t('approve')}</button>
      <button type="button" disabled={busy || !loaded || !pending || expired} onClick={() => void respond('deny')}>{t('deny')}</button>
      <button type="button" disabled={busy} onClick={() => void respond('cancel')}>{t('cancel')}</button>
    </div>
  </ActionApprovalCard>;
}

export function ActionApprovalRenderer({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const { locale, t } = useLocale();
  const parsed = approvalFormPayload.safeParse(interaction.payload);
  return parsed.success
    ? <ApprovalForm key={interaction.id} payload={parsed.data} submit={submit} cancel={cancel} />
    : <div lang={locale} className="assistants-approval"><p role="alert">{t('approvalReadFailed')}</p>
      <button type="button" onClick={() => void cancel().catch(() => undefined)}>{t('cancel')}</button></div>;
}
