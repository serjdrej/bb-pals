import { z } from 'zod';
import { WatchFault } from './automations-adapter.ts';
import type { ApprovalExecution, ApprovalParameters } from './rpc.ts';
import { runWatchGh } from './watch-service.ts';

type PullAction = ApprovalParameters & {
  kind: 'pr_ready' | 'pr_merge';
  target: NonNullable<ApprovalParameters['target']> & { repo: string; prNumber: number; headSha: string };
};

export function isPullAction(kind: ApprovalParameters['kind']): kind is PullAction['kind'] {
  return kind === 'pr_ready' || kind === 'pr_merge';
}

export function pullAction(scope: ApprovalParameters): PullAction {
  const { kind, target } = scope;
  if (!isPullAction(kind) || !target?.repo || !target.prNumber || !target.headSha)
    throw new WatchFault('INVALID_CONFIG', 'Для операции с PR укажите репозиторий, номер PR и ожидаемый head SHA.');
  if (kind === 'pr_ready' && target.mergeMethod)
    throw new WatchFault('INVALID_CONFIG', 'Способ слияния применяется только к операции pr_merge.');
  return { ...scope, kind, target: { ...target, repo: target.repo, prNumber: target.prNumber, headSha: target.headSha } };
}

const pull = z.object({
  number: z.int().positive(), url: z.string(), headRefOid: z.string().regex(/^[0-9a-f]{40}$/),
  headRefName: z.string(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']), isDraft: z.boolean(),
  autoMergeRequest: z.object({}).nullable(),
});

const failed = (message: string): ApprovalExecution => ({ status: 'failed', message });
export async function executePullAction(scope: PullAction, beforeWrite: () => Promise<void>,
  lifetime: AbortSignal, runGh = runWatchGh): Promise<ApprovalExecution> {
  const { kind, target: { repo, prNumber, headSha, ref, mergeMethod = 'squash' } } = scope;
  const args = [String(prNumber), '--repo', repo];
  function run(argv: string[]) {
    const timeoutMs = 25_000;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    return runGh(argv, { signal, timeoutMs });
  }
  let pr: z.infer<typeof pull>;
  const read = async () => pull.parse(JSON.parse(await run(['pr', 'view', ...args, '--json',
    'number,url,headRefOid,headRefName,state,isDraft,autoMergeRequest'])));
  try {
    pr = await read();
  } catch {
    return failed('Не удалось проверить состояние PR в GitHub.');
  }
  if (pr.number !== prNumber || pr.url.toLowerCase() !== `https://github.com/${repo.toLowerCase()}/pull/${prNumber}` ||
    !pr.headRefOid.startsWith(headSha) || (ref && ref !== pr.headRefName && ref !== 'refs/heads/' + pr.headRefName))
    return failed('Репозиторий, номер, ветка или head SHA PR изменились.');
  if (pr.state !== 'OPEN' || pr.isDraft !== (kind === 'pr_ready') || pr.autoMergeRequest !== null)
    return failed('Текущее состояние PR не соответствует одобренному действию.');
  try {
    await beforeWrite();
    lifetime.throwIfAborted();
  } catch {
    return failed('Допуск к операции отозван перед изменением PR.');
  }
  try {
    await run(kind === 'pr_ready' ? ['pr', 'ready', ...args] :
      ['pr', 'merge', ...args, '--match-head-commit', pr.headRefOid, '--' + mergeMethod]);
    if (kind === 'pr_ready') {
      // gh pr ready has no atomic head precondition. Verify the acknowledged effect before issuing a receipt.
      const after = await read().catch(() => null);
      if (!after || after.url !== pr.url || after.number !== prNumber || after.headRefOid !== pr.headRefOid ||
        after.headRefName !== pr.headRefName || after.isDraft || after.state !== 'OPEN')
        return { status: 'uncertain', message: 'Команда Ready отправлена. Проверьте ревизию и состояние PR в GitHub.' };
    }
    return { status: 'executed', message: 'GitHub принял команду ' + kind + '.' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if ((error instanceof WatchFault && error.code === 'GITHUB') || code === 'ENOENT' || code === 'EACCES')
      return failed('Не удалось запустить проверенный бинарник gh.');
    return { status: 'uncertain', message: 'Исход команды GitHub неизвестен. Проверьте состояние PR перед новым запросом.' };
  }
}
