import { defaultServerLocale, serverText, serverTranslator } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { panelPath, type Database, type Transaction } from './assistant-storage.ts';
import { WatchFault, failure } from './automations-adapter.ts';
import { inboxTags } from './inbox-service.ts';
import type { PushItem } from './push-service.ts';
import { artifactView, reportLine, unsafeChars } from './rpc.ts';
import { payloadHash } from './work-launch-service.ts';
import { lastReport, writeWorkResult, type WorkLaunch } from './work-results.ts';
import { workToolNames, type workRoles } from './work-roles.ts';

const reportText = (max: number) => z.string().trim().min(1).max(max).refine(value => !unsafeChars.test(value));
const candidate = z.strictObject({ key: z.string().trim().normalize('NFC').regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u),
  title: reportLine(80), body: reportText(1000) });
export const workReport = z.strictObject({
  status: z.enum(['done','blocked','needs_decision']), summary: reportText(2000), artifacts: z.array(artifactView).max(10).optional(),
  followups: z.array(reportLine(300)).max(8).optional(), memoryCandidates: z.array(candidate).max(5).optional()
    .refine(rows => !rows || new Set(rows.map(c => c.key.toLowerCase())).size === rows.length, 'Duplicate memory key'),
});
export function workProtocol(name: string, locale: Parameters<typeof serverText>[0] = 'ru') {
  return serverText(locale,
    'Это рабочий тред, запущенный помощником {name}. Когда работа закончена, упёрлась в блокер или требует решения пользователя, вызови bb_pals_work_report один раз на исход. Не вставляй секреты. memoryCandidates — только устойчивые факты для помощника, они не активируются без пользователя.',
    { name: JSON.stringify(name.slice(0, 80)) });
}
export function registerWorkReport(bb: BbPluginApi, db: Database, transaction: Transaction,
  roles: ReturnType<typeof workRoles>, link: (requestId: string, threadId: string) => void,
  refresh: (id: string) => Promise<void>, evaluate: (items: PushItem[]) => Promise<void>,
  guard: (id: string, environmentId: string | null) => Promise<void>, getLocale = defaultServerLocale) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS assistant_report_writes (request_id TEXT NOT NULL, at INTEGER NOT NULL)');
  // A new SQLite connection starts with an empty TEMP schema. Restore the active window from committed reports.
  transaction(() => {
    db.exec('DELETE FROM assistant_report_writes');
    db.prepare(`INSERT INTO assistant_report_writes(request_id,at)
      SELECT request_id,created_at FROM assistant_work_reports WHERE created_at>?`).run(Date.now() - 600000);
  });
  const text = serverTranslator(getLocale);
  bb.agents.registerTool({ name: workToolNames[0], description: text('Передать итог работы во входящие исходного помощника.'),
    presentation: { label: { pending: text('Передача итога работы…'), completed: text('Итог работы передан') }, icon: { glyph: 'Bot' } },
    parameters: workReport, async execute(params, { threadId, projectId, signal }) {
      try {
        signal.throwIfAborted();
        const [thread, namespace] = await Promise.all([bb.sdk.threads.get({ threadId, signal }),
          bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId], signal })]).catch((error: unknown) => {
          if ((error as { status?: number })?.status === 404) throw new WatchFault('FORBIDDEN');
          throw new WatchFault('UNAVAILABLE', 'Не удалось подтвердить рабочий тред.');
        });
        if (thread.id !== threadId || thread.originPluginId !== bb.pluginId || thread.projectId !== projectId ||
          thread.deletedAt != null || thread.parentThreadId || thread.sourceThreadId) throw new WatchFault('FORBIDDEN');
        const metadata = namespace.threads.find(t => t.threadId === threadId)?.metadata ?? null;
        const saved = transaction(() => {
          signal.throwIfAborted();
          const grant = roles.confirmedWork(thread, metadata, thread.originPluginId);
          if (!grant || db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=?').get(threadId)) throw new WatchFault('FORBIDDEN');
          link(grant.requestId, threadId);
          const launch = db.prepare('SELECT * FROM assistant_work_launches WHERE request_id=?').get(grant.requestId) as WorkLaunch;
          if (launch.project_id !== projectId) throw new WatchFault('FORBIDDEN');
          if (launch.autonomy_level && launch.claim_claimed_at === null)
            throw new WatchFault('FORBIDDEN', 'Сначала получите задание через diagnostic_claim.');
          const hash = payloadHash(params), latest = lastReport(db, grant.requestId);
          if (latest?.payload_hash === hash && launch.result_item_id)
            return { itemId: launch.result_item_id, reportSeq: latest.seq, requestId: grant.requestId, autonomy: launch.autonomy_level };
          if (launch.autonomy_level && !db.prepare(`SELECT 1 FROM assistant_work_launches l
            JOIN assistant_decisions d ON d.id=l.decision_id JOIN assistant_global_state g ON g.epoch=d.epoch
            JOIN assistant_profiles p ON p.id=l.assistant_id WHERE l.request_id=? AND d.outcome='allowed'
            AND g.paused=0 AND p.autonomy_level IN ('L2','L3') AND p.autonomy_tripped_at IS NULL
            AND l.guard_state IS NOT 'tripped' AND l.environment_id=?`).get(grant.requestId, thread.environmentId))
            return { revoked: true as const, requestId: grant.requestId };
          const now = Date.now();
          db.prepare('DELETE FROM assistant_report_writes WHERE at<=?').run(now - 600000);
          const recent = db.prepare('SELECT count(*) AS n FROM assistant_report_writes WHERE request_id=?').get(grant.requestId) as { n: number };
          const hourly = db.prepare(`SELECT count(*) AS n FROM assistant_work_reports r JOIN assistant_work_launches l USING(request_id)
            WHERE l.assistant_id=? AND r.created_at>?`).get(grant.assistantId, now - 3600000) as { n: number };
          if (recent.n >= 6 || launch.report_count >= 30 || hourly.n >= 60) throw new WatchFault('LIMIT_REACHED');
          db.prepare('INSERT INTO assistant_report_writes VALUES (?,?)').run(grant.requestId, now);
          const reportSeq = launch.report_count + 1;
          db.prepare(`INSERT INTO assistant_work_reports(id,request_id,seq,status,summary,artifacts_json,followups_json,memory_json,payload_hash,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), grant.requestId, reportSeq, params.status, params.summary,
            JSON.stringify(params.artifacts ?? []), JSON.stringify(params.followups ?? []), JSON.stringify(params.memoryCandidates ?? []), hash, now);
          const item = writeWorkResult(db, launch, params.status, params.summary, thread.title, now, true, getLocale());
          const result = db.prepare(`UPDATE assistant_work_launches SET observe_state='reported',observe_revision=observe_revision+1,
            idle_due_at=NULL,last_signal='report',signal_at=?,report_count=?,result_item_id=?,failure_text=NULL,settled_at=NULL,pr_checked_at=NULL
            WHERE request_id=? AND observe_revision=?`).run(now, reportSeq, item.id, grant.requestId, launch.observe_revision);
          if (!result.changes) throw new WatchFault('CONFLICT');
          return { itemId: item.id, reportSeq, requestId: grant.requestId, revision: item.revision, autonomy: launch.autonomy_level };
        });
        if (saved.revoked) {
          await guard(saved.requestId, thread.environmentId);
          throw new WatchFault('FORBIDDEN', 'Допуск к автономной работе отозван.');
        }
        const { itemId, reportSeq } = saved;
        if (saved.autonomy) await guard(saved.requestId, thread.environmentId);
        if (saved.revision !== undefined) {
          bb.rpc.experimental_invalidate([...inboxTags, 'work:' + itemId]);
          void refresh(saved.requestId);
          void evaluate([{ itemId, revision: saved.revision }]);
        }
        return JSON.stringify({ itemId, reportSeq, status: params.status, link: panelPath(bb.pluginId, 'inbox/item/' + encodeURIComponent(itemId)) });
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(signal.aborted ? new WatchFault('FORBIDDEN') : error, getLocale())) }] };
      }
    } });
}
