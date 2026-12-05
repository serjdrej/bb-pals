import { decisionReason, defaultServerLocale, serverTranslator } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { hashDto, readAutonomyReceipt, writeAutonomyReceipt, type Database, type Transaction } from './assistant-storage.ts';
import { readAutonomy, readGlobalAutonomy } from './autonomy-service.ts';
import { WatchFault } from './automations-adapter.ts';
import { recordDecision } from './decision-log.ts';
import { executePullAction, isPullAction, validatePullTarget } from './pr-executor.ts';
import { approvalExecution, approvalFormAnswer, approvalFormPayload, approvalParameters, approvalPushState, approvalRendererId, approvalTags,
  type ApprovalExecution, type ApprovalFormPayload, type ApprovalParameters, type RpcData, type RpcInput } from './rpc.ts';
import type { Grant } from './work-roles.ts';

const day = 86_400_000;
const maxLifetime = 7 * day;
const maxBytes = 64 * 1024;
type Context = { threadId: string; projectId: string; signal: AbortSignal };
type Thread = { id: string; projectId?: string | null; environmentId?: string | null; archivedAt?: number | null;
  deletedAt?: number | null; parentThreadId?: string | null; sourceThreadId?: string | null; lifecycleOwnerThreadId?: string | null };
type Summary = RpcData<'approvalList'>['items'][number];
type Decision = RpcData<'approvalDecide'>;
type Row = Summary & { note: string | null; payloadJson: string; hash: string; nonce: string; executionJson: string | null; epoch: number };
type Launch = { requestId: string; projectId: string; assistantId: string; environmentId: string | null;
  claimedAt: number | null; epoch: number; threadId: string | null; state: string };
type Form = { controller: AbortController; result: Promise<unknown> };
type Settlement = 'cancelled' | 'expired';

export function pendingApprovalSignals(db: Database, at: number) {
  const rows = db.prepare(`SELECT a.id AS approvalId,a.assistant_id AS assistantId,a.thread_id AS threadId,
    json_extract(d.metadata_json,'$.push.state') AS pushState FROM assistant_approvals a
    JOIN assistant_decisions d ON d.id=a.decision_id WHERE a.status='pending' AND a.expires_at>?
    ORDER BY a.expires_at,a.id`).all(at) as { approvalId: string; assistantId: string; threadId: string; pushState: unknown }[];
  return rows.map(row => ({ ...row, pushState: approvalPushState.safeParse(row.pushState).data ?? 'not_sent' }));
}

const summaryFields = `a.id AS approvalId,a.decision_id AS decisionId,a.assistant_id AS assistantId,a.thread_id AS threadId,
  a.kind,a.title,a.status,a.revision,a.created_at AS createdAt,a.expires_at AS expiresAt,
  a.decided_at AS decidedAt,a.executed_at AS executedAt`;
function summary({ approvalId, decisionId, assistantId, threadId, kind, title, status, revision,
  createdAt, expiresAt, decidedAt, executedAt }: Summary): Summary {
  return { approvalId, decisionId, assistantId, threadId, kind, title, status, revision, createdAt, expiresAt, decidedAt, executedAt };
}
const payload = (row: Row) => approvalParameters.parse(JSON.parse(row.payloadJson));
const execution = (row: Row) => row.executionJson === null ? null : approvalExecution.parse(JSON.parse(row.executionJson));
function formFields(row: Row): ApprovalFormPayload {
  return { ...payload(row), approvalId: row.approvalId, nonce: row.nonce, hash: row.hash, expiresAt: row.expiresAt };
}

const position = z.strictObject({ id: z.uuid(), at: z.int().nonnegative(), filter: z.string().length(64) });
function readCursor(cursor: string, filter: string) {
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') === cursor) {
      const decoded = position.parse(JSON.parse(bytes.toString('utf8')));
      if (decoded.filter === filter) return decoded;
    }
  } catch { /* Report invalid and mismatched cursors alike. */ }
  throw new WatchFault('INVALID_CONFIG', 'Недействительная страница одобрений.');
}

export function approvalService(bb: BbPluginApi, db: Database, transaction: Transaction,
  options: { push: (id: string) => Promise<void>; now?: () => number; runGh?: Parameters<typeof executePullAction>[3] },
  getLocale = defaultServerLocale) {
  const translate = serverTranslator(getLocale);
  const localizedExecution = (row: Row) => {
    const value = execution(row);
    return value && { ...value, message: decisionReason(getLocale(), value.message) };
  };
  const now = options.now ?? Date.now;
  const lifetime = new AbortController();
  const forms = new Map<string, Form>();
  const byId = db.prepare(`SELECT ${summaryFields},a.note,a.payload_json AS payloadJson,a.payload_hash AS hash,a.nonce,
    a.exec_result_json AS executionJson,d.epoch FROM assistant_approvals a JOIN assistant_decisions d ON d.id=a.decision_id
    WHERE a.id=?`);
  const byHash = db.prepare('SELECT id FROM assistant_approvals WHERE thread_id=? AND payload_hash=?');
  const pending = db.prepare("SELECT id FROM assistant_approvals WHERE thread_id=? AND status='pending'");
  const launchFor = db.prepare(`SELECT l.request_id AS requestId,l.project_id AS projectId,l.assistant_id AS assistantId,
    l.environment_id AS environmentId,l.claim_claimed_at AS claimedAt,d.epoch,d.thread_id AS threadId,l.state
    FROM assistant_work_launches l JOIN assistant_decisions d ON d.id=l.decision_id
    WHERE d.thread_id=? AND l.autonomy_level='L3' AND d.outcome='allowed' AND l.guard_state IS NOT 'tripped'
    AND ((l.state='linked' AND l.thread_id=d.thread_id AND l.observe_state<>'gone') OR l.state='submitting')
    AND NOT EXISTS (SELECT 1 FROM assistant_profiles p WHERE p.root_thread_id=d.thread_id)
    AND NOT EXISTS (SELECT 1 FROM assistant_interviews i WHERE i.thread_id=d.thread_id)`);
  const invalidate = () => bb.rpc.experimental_invalidate(approvalTags);
  const read = (id: string) => byId.get(id) as Row | undefined;
  function requireRow(id: string) {
    const row = read(id);
    if (!row) throw new WatchFault('NOT_FOUND');
    return row;
  }
  function allowed(assistantId: string, epoch: number) {
    const global = readGlobalAutonomy(db);
    const { state } = readAutonomy(db, assistantId);
    return global.epoch === epoch && !global.paused && state.level === 'L3' && state.trippedAt === null;
  }
  function launch(threadId: string) {
    return launchFor.get(threadId) as Launch | undefined;
  }
  function matches(thread: Thread, row: Launch, projectId: string | undefined) {
    return thread.id === row.threadId && row.projectId === projectId &&
      (thread.projectId === undefined || thread.projectId === row.projectId) &&
      thread.archivedAt == null && thread.deletedAt == null && !thread.parentThreadId &&
      !thread.sourceThreadId && !thread.lifecycleOwnerThreadId &&
      (thread.environmentId === undefined || row.environmentId === null || thread.environmentId === row.environmentId);
  }
  function canConfigure(thread: Thread, projectId: string | undefined, grant: Extract<Grant, { role: 'work' }>) {
    const row = launch(thread.id);
    return !!row && row.requestId === grant.requestId && row.assistantId === grant.assistantId &&
      matches(thread, row, projectId) && allowed(row.assistantId, row.epoch);
  }
  function eligible(row: Row) {
    const work = launch(row.threadId);
    return work?.state === 'linked' && work.claimedAt !== null && work.assistantId === row.assistantId &&
      work.epoch === row.epoch && allowed(row.assistantId, row.epoch) ? work : null;
  }
  async function getThread(threadId: string, signal: AbortSignal = lifetime.signal) {
    try {
      return await bb.sdk.threads.get({ threadId, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 404) return null;
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить рабочий тред.');
    }
  }
  function authorize(row: Row, thread: Thread | null) {
    const work = eligible(row);
    if (!work || !thread || !matches(thread, work, work.projectId))
      throw new WatchFault('FORBIDDEN', 'Допуск L3 недействителен или отозван.');
  }
  const updateDecision = db.prepare('UPDATE assistant_decisions SET outcome=?,reason=?,updated_at=? WHERE id=?');
  const endPending = db.prepare(`UPDATE assistant_approvals SET status=?,note=?,decided_at=?,revision=revision+1
    WHERE id=? AND status='pending' AND revision=?`);
  const claimExecution = db.prepare(`UPDATE assistant_approvals SET status='executing',revision=revision+1
    WHERE id=? AND status='approved' AND revision=?`);
  function settlePending(row: Row, status: Settlement, at: number) {
    if (!endPending.run(status, null, at, row.approvalId, row.revision).changes) return false;
    updateDecision.run(status === 'expired' ? 'expired' : 'stopped',
      status === 'expired' ? 'Срок одобрения истёк.' : 'Запрос одобрения отменён.', at, row.decisionId);
    return true;
  }
  function settleForm(row: Row, status: Settlement) {
    if (lifetime.signal.aborted) return;
    if (transaction(() => settlePending(row, status, now()))) invalidate();
  }
  function checkPending(row: Row, revision: number) {
    if (row.status !== 'pending' || row.revision !== revision)
      throw new WatchFault('CONFLICT', 'Решение по запросу уже принято или версия изменилась.', row.revision);
  }

  function writeExecution(row: Row, result: ApprovalExecution) {
    const at = now();
    if (!db.prepare(`UPDATE assistant_approvals SET status=?,exec_result_json=?,executed_at=?,revision=revision+1
      WHERE id=? AND status='executing' AND revision=?`)
      .run(result.status, JSON.stringify(result), at, row.approvalId, row.revision).changes) return false;
    db.prepare(`UPDATE assistant_decisions SET reason=?,metadata_json=json_set(metadata_json,'$.execution',json(?)),
      updated_at=? WHERE id=?`).run(result.message, JSON.stringify(result), at, row.decisionId);
    return true;
  }
  async function executeClaimed(row: Row) {
    const action = validatePullTarget(payload(row));
    const result = await executePullAction(action, async () => {
      const actual = await getThread(row.threadId);
      const current = requireRow(row.approvalId);
      if (current.status !== 'executing' || current.revision !== row.revision) throw new WatchFault('CONFLICT');
      authorize(current, actual);
    }, lifetime.signal, options.runGh);
    if (lifetime.signal.aborted) return row;
    if (transaction(() => writeExecution(row, result))) invalidate();
    return requireRow(row.approvalId);
  }

  function toolResult(row: Row) {
    const scope = payload(row);
    const target = scope.target;
    const manualReady = row.kind === 'pr_ready' && row.status === 'approved' && !!target?.repo && !!target.prNumber;
    const approved = row.status === 'approved' && !isPullAction(row.kind) && row.kind !== 'pr_ready' && !!eligible(row);
    return { approved, approvalId: row.approvalId, kind: row.kind, status: row.status, note: row.note,
      ...(approved && { scope }),
      ...(manualReady && {
        manualActionRequired: true,
        manualUrl: `https://github.com/${target?.repo}/pull/${target?.prNumber}`,
        manualNote: translate('Автоматический перевод PR в Ready отключён. Попросите пользователя нажать Ready for review на GitHub.'),
      }),
      ...(row.executionJson !== null && { execution: localizedExecution(row) }) };
  }
  async function notifyThread(row: Row) {
    if (lifetime.signal.aborted) return;
    try {
      const outcome = toolResult(read(row.approvalId) ?? row);
      const text = translate('Решение пользователя по запросу одобрения помощника. Следуй только указанному объёму при approved=true.') + '\n' +
        JSON.stringify(outcome);
      const receipt = await bb.sdk.threads.send({ threadId: row.threadId,
        input: [{ type: 'text', text, mentions: [] }], mode: 'queue-if-active' });
      if (!receipt.ok) throw Error('Отправка решения отклонена.');
    } catch { bb.log.warn('Не удалось доставить решение об одобрении в рабочий тред.'); }
  }

  async function decide(input: RpcInput<'approvalDecide'>, proof?: Pick<Row, 'nonce' | 'hash'>) {
    const { approvalId, choice, expectedRevision, requestId, note = null } = input;
    const hash = hashDto({ method: 'approvalDecide', approvalId, choice, expectedRevision, note });
    const previous = () => readAutonomyReceipt<Decision>(db, requestId, hash);
    const replay = previous();
    if (replay) return { receipt: replay, completion: null };
    const snapshot = requireRow(approvalId);
    checkPending(snapshot, expectedRevision);
    const thread = choice === 'approve' && snapshot.expiresAt > now() ? await getThread(snapshot.threadId) : null;
    lifetime.signal.throwIfAborted();
    const changed = transaction(() => {
      const replay = previous();
      if (replay) return { receipt: replay } as const;
      const row = requireRow(approvalId), at = now();
      checkPending(row, expectedRevision);
      if (proof && (proof.hash !== row.hash || proof.nonce !== row.nonce)) throw new WatchFault('FORBIDDEN');
      if (at >= row.expiresAt) {
        settlePending(row, 'expired', at);
        return { expired: row.revision + 1 } as const;
      }
      if (choice === 'approve') authorize(row, thread);
      const status = choice === 'approve' ? 'approved' : 'denied';
      if (!endPending.run(status, note, at, approvalId, expectedRevision).changes) throw new WatchFault('CONFLICT');
      updateDecision.run(status, choice === 'approve' ? 'Пользователь одобрил запрос.' : 'Пользователь отклонил запрос.',
        at, row.decisionId);
      const receipt = { approvalId, status, revision: expectedRevision + 1 } satisfies Decision;
      writeAutonomyReceipt(db, requestId, hash, receipt, at);
      // Commit the hard action's claim with the approval so a restart can only see an unambiguous execution state.
      if (status === 'approved' && isPullAction(row.kind) && !claimExecution.run(approvalId, receipt.revision).changes)
        throw new WatchFault('CONFLICT');
      return { receipt, row: requireRow(approvalId) } as const;
    });
    if ('expired' in changed) {
      forms.get(approvalId)?.controller.abort();
      invalidate();
      throw new WatchFault('CONFLICT', 'Срок одобрения истёк.', changed.expired);
    }
    if (!changed.row) return { receipt: changed.receipt, completion: null };
    if (!proof) forms.get(approvalId)?.controller.abort();
    invalidate();
    const completion = changed.row.status === 'executing' ? executeClaimed(changed.row) : Promise.resolve(changed.row);
    return { receipt: changed.receipt, completion };
  }

  function open(row: Row, toolSignal?: AbortSignal) {
    const existing = forms.get(row.approvalId);
    if (existing) return existing.result;
    const controller = new AbortController();
    const signal = toolSignal ? AbortSignal.any([controller.signal, toolSignal]) : controller.signal;
    const result = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const current = requireRow(row.approvalId);
      if (current.status !== 'pending') return { approvalId: row.approvalId, status: current.status };
      const timeoutMs = Math.min(maxLifetime, row.expiresAt - now());
      if (timeoutMs <= 0) {
        settleForm(row, 'expired');
        return toolResult(requireRow(row.approvalId));
      }
      const response = await bb.ui.requestInput({ threadId: row.threadId, rendererId: approvalRendererId,
        title: row.title, payload: formFields(row), timeoutMs }, { signal });
      if (lifetime.signal.aborted) return { approvalId: row.approvalId, status: 'pending' };
      if (response.outcome === 'submitted') {
        const answer = approvalFormAnswer.safeParse(response.value);
        if (!answer.success || answer.data.approvalId !== row.approvalId) throw new WatchFault('FORBIDDEN');
        const { nonce, hash, ...input } = answer.data;
        const { completion } = await decide({ ...input, requestId: randomUUID(), expectedRevision: row.revision }, { nonce, hash });
        const final = await completion ?? requireRow(row.approvalId);
        if (!toolSignal) await notifyThread(final);
        return toolResult(final);
      }
      if (response.reason === 'timeout') settleForm(row, 'expired');
      if (response.reason === 'user' || response.reason === 'thread-stopped' || response.reason === 'thread-deleted')
        settleForm(row, 'cancelled');
      // A dashboard winner delivers the result itself. Restart/disposal leave the pending row available for recovery.
      return { approvalId: row.approvalId, status: read(row.approvalId)?.status ?? 'cancelled' };
    }).finally(() => { forms.delete(row.approvalId); });
    forms.set(row.approvalId, { controller, result });
    return result;
  }

  async function requestApproval(ctx: Context, input: ApprovalParameters) {
    const signal = AbortSignal.any([ctx.signal, lifetime.signal]);
    signal.throwIfAborted();
    const scope = approvalParameters.parse(input);
    if (scope.kind === 'pr_ready' || scope.kind === 'pr_merge') validatePullTarget(scope);
    const payloadJson = JSON.stringify(scope), hash = hashDto(scope);
    const thread = await getThread(ctx.threadId, signal);
    signal.throwIfAborted();
    const saved = transaction(() => {
      const work = launch(ctx.threadId), at = now();
      if (!thread || !work || work.state !== 'linked' || work.claimedAt === null || !matches(thread, work, ctx.projectId) ||
        !allowed(work.assistantId, work.epoch)) throw new WatchFault('FORBIDDEN', 'Запрос доступен только допущенному рабочему треду L3.');
      const duplicate = byHash.get(ctx.threadId, hash) as { id: string } | undefined;
      const previous = pending.get(ctx.threadId) as { id: string } | undefined;
      const older = previous && requireRow(previous.id);
      const expired = !!older && older.expiresAt <= at && settlePending(older, 'expired', at);
      if (duplicate) return { row: requireRow(duplicate.id), created: false, expired: expired ? older.approvalId : null };
      if (older && !expired) throw new WatchFault('CONFLICT', 'В треде уже ждёт ответа другой запрос одобрения.');
      const approvalId = randomUUID(), nonce = randomUUID(), expiresAt = at + day;
      const form = approvalFormPayload.parse({ ...scope, approvalId, nonce, hash, expiresAt });
      if (Buffer.byteLength(payloadJson) > maxBytes || Buffer.byteLength(JSON.stringify(form)) > maxBytes)
        throw new WatchFault('INVALID_CONFIG', 'План и форма одобрения должны помещаться в 64 КиБ.');
      const decisionId = recordDecision(db, { epoch: work.epoch, assistantId: work.assistantId, level: 'L3', action: 'approval',
        policy: 'action_approval', outcome: 'pending', reason: 'Запрошено одобрение.', threadId: ctx.threadId,
        expiresAt, metadata: { approvalId, kind: scope.kind } }, at);
      db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,payload_hash,nonce,
        status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`)
        .run(approvalId, decisionId, work.assistantId, ctx.threadId, scope.kind, scope.title, payloadJson, hash, nonce, expiresAt, at);
      return { row: requireRow(approvalId), created: true, expired: expired ? older.approvalId : null };
    });
    if (saved.expired) forms.get(saved.expired)?.controller.abort();
    if (saved.created || saved.expired) invalidate();
    if (saved.row.status !== 'pending') return toolResult(saved.row);
    const result = open(saved.row, ctx.signal);
    if (saved.created) void options.push(saved.row.approvalId).catch(() => bb.log.warn('Не удалось отправить push об одобрении.'));
    return result;
  }

  function abortSettledForms() {
    for (const [id, form] of forms) {
      if (read(id)?.status !== 'pending') form.controller.abort();
    }
  }

  async function reconcileApprovals(startup = false) {
    if (lifetime.signal.aborted) return;
    const at = now();
    const changed = transaction(() => {
      const interrupted = startup
        ? db.prepare("SELECT id FROM assistant_approvals WHERE status='executing'").all() as { id: string }[] : [];
      for (const { id } of interrupted) writeExecution(requireRow(id), { status: 'uncertain',
        message: 'Выполнение прервано перезапуском. Проверьте состояние PR в GitHub.' });
      const expired = db.prepare("SELECT id FROM assistant_approvals WHERE status='pending' AND expires_at<=?").all(at) as { id: string }[];
      for (const { id } of expired) settlePending(requireRow(id), 'expired', at);
      return interrupted.length + expired.length;
    });
    if (changed) invalidate();
    abortSettledForms();
    const rows = db.prepare(`SELECT id FROM assistant_approvals WHERE status='pending' ORDER BY created_at,id`).all() as { id: string }[];
    for (const { id } of rows) {
      if (lifetime.signal.aborted) return;
      const row = read(id);
      if (!row || row.status !== 'pending' || forms.has(id) || !eligible(row)) continue;
      try {
        const thread = await getThread(row.threadId);
        if (lifetime.signal.aborted) return;
        const work = eligible(row);
        if (!thread || thread.archivedAt != null || thread.deletedAt != null) settleForm(row, 'cancelled');
        else if (work && matches(thread, work, work.projectId)) {
          void open(row).catch(() => bb.log.warn('Не удалось восстановить форму одобрения.'));
        }
      } catch { bb.log.warn('Сверка формы одобрения отложена.'); }
    }
  }

  function cancelForThread(threadId: string) {
    if (lifetime.signal.aborted) return;
    const row = pending.get(threadId) as { id: string } | undefined;
    if (!row) return;
    settleForm(requireRow(row.id), 'cancelled');
    forms.get(row.id)?.controller.abort();
  }
  bb.events.on('thread.archived', ({ thread }) => cancelForThread(thread.id));
  bb.events.on('thread.deleted', ({ thread }) => cancelForThread(thread.id));
  bb.onDispose(() => {
    lifetime.abort();
    for (const { controller } of forms.values()) controller.abort();
  });
  return {
    canConfigure, requestApproval, reconcileApprovals, abortSettledForms,
    approvalList({ assistantId, status, cursor, limit = 50 }: RpcInput<'approvalList'>): RpcData<'approvalList'> {
      const filter = hashDto({ assistantId, status });
      const last = cursor === undefined ? null : readCursor(cursor, filter);
      const rows = db.prepare(`SELECT ${summaryFields} FROM assistant_approvals a WHERE (? IS NULL OR a.assistant_id=?)
        AND (? IS NULL OR a.status=?) AND (? IS NULL OR a.created_at<? OR (a.created_at=? AND a.id>?))
        ORDER BY a.created_at DESC,a.id LIMIT ?`).all(assistantId ?? null, assistantId ?? null, status ?? null, status ?? null,
        last?.at ?? null, last?.at ?? null, last?.at ?? null, last?.id ?? null, limit + 1) as Summary[];
      const tail = rows.length > limit ? rows[limit - 1] : null;
      return { items: rows.slice(0, limit), nextCursor: tail ? Buffer.from(JSON.stringify({
        id: tail.approvalId, at: tail.createdAt, filter,
      })).toString('base64url') : null };
    },
    approvalGet({ approvalId }: RpcInput<'approvalGet'>): RpcData<'approvalGet'> {
      const row = requireRow(approvalId);
      return { ...summary(row), payload: payload(row), note: row.note, execution: localizedExecution(row),
        canApprove: row.status === 'pending' && now() < row.expiresAt && !!eligible(row) };
    },
    async approvalDecide(input: RpcInput<'approvalDecide'>) {
      const { receipt, completion } = await decide(input);
      if (completion) void completion.then(notifyThread).catch(() => bb.log.warn('Не удалось завершить принятое одобрение.'));
      return receipt;
    },
  };
}
