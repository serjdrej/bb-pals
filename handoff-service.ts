import type { Locale } from './i18n.ts';
import { defaultServerLocale, serverTranslator, serverText } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { NewThreadRequest } from '@get-bb/plugin-sdk/app';
import type { Database } from './assistant-storage.ts';
import { WatchFault } from './automations-adapter.ts';
import { fitsCodePoints, handoffComment, handoffLimits, normalizeHandoffLines, sanitizeHandoffText } from './handoff-text.ts';
import type { HandoffSource, RpcData, RpcInput } from './rpc.ts';
import { classifyThreadRole } from './thread-roles.ts';
import { payloadHash, spawnInputRejected } from './work-launch-service.ts';

type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;
type SourceThread = Pick<Thread, 'id' | 'visibility' | 'deletedAt' | 'originPluginId' | 'parentThreadId' | 'sourceThreadId'>;
type Prepared = RpcData<'handoffPrepare'>;
type Destination = Prepared['destination'];
type Preview = Prepared['preview'];
type Receipt = RpcData<'handoffSend'>;
type SendRequest = RpcInput<'handoffSend'>;
type Ticket = {
  assistantId: string; source: HandoffSource; sourceHash: string; destinationHash: string; kind: Destination['kind'];
  expiresAt: number; bytes: number; locale: Locale;
  attempt?: { hash: string; promise: Promise<Receipt>; running: boolean };
};

const ticketTtl = 10 * 60_000;
const ticketLimit = 200;
const ticketBudget = 1024 * 1024;
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
const storedBytes = (value: object) => JSON.stringify(value).length * 2;

function limitedText(text: string, max: number, bytes: number, locale: Locale) {
  const truncation = serverText(locale, '… [усечено]');
  // Only the portion that fits the code-point limit is copied.
  let offset = 0;
  for (const point of text) {
    if (max-- === 0) break;
    offset += point.length;
  }
  const prefix = text.slice(0, offset);
  if (offset === text.length && byteLength(prefix) <= bytes) return { text, truncated: false };
  const points = Array.from(prefix);
  points.splice(Math.max(0, points.length - truncation.length));
  let size = byteLength(points.join('')) + byteLength(truncation);
  while (size > bytes && points.length) size -= byteLength(points.pop()!);
  return { text: points.join('') + truncation, truncated: true };
}

function handoffInput(preview: Preview, comment: string, locale: Locale): [Extract<NewThreadRequest['input'][number], { type: 'text' }>] {
  const token = `@thread:${preview.threadId}`;
  const pointer = preview.kind === 'message' ? ` (${token}#msg=${preview.seq})` : '';
  const prefix = `${serverText(locale, 'Поручение пользователя')}\n${comment}\n\n${serverText(locale, 'Источник')}\n`;
  return [{
    type: 'text', text: prefix + token + pointer + '\n\n' + preview.attachment,
    mentions: [{ start: prefix.length, end: prefix.length + token.length,
      resource: { kind: 'thread', threadId: preview.threadId, projectId: preview.projectId, label: preview.title } }],
  }];
}

function readError(error: unknown, missing: string, unavailable: string): never {
  if ((error as { status?: number })?.status === 404) throw new WatchFault('NOT_FOUND', missing);
  throw new WatchFault('UNAVAILABLE', unavailable);
}

export function handoffDeliveryError(error: unknown): WatchFault {
  const status = (error as { status?: number })?.status;
  if (spawnInputRejected(error))
    return new WatchFault('UNSUPPORTED', 'BB отклонил параметры передачи. Проверьте настройки и откройте новый предпросмотр.');
  if (status === 401 || status === 403) return new WatchFault('FORBIDDEN', 'BB запретил передачу в этот чат.');
  if (status === 404 || status === 409) return new WatchFault('TARGET_CHANGED', 'Получатель изменился. Откройте новый предпросмотр.');
  return new WatchFault('LAUNCH_UNCERTAIN', 'Результат неизвестен. Проверьте чат помощника и его очередь.');
}

export function handoffService(bb: BbPluginApi, db: Database, knownWork: (threadId: string) => boolean, recipients: {
  withProfileOperation<T>(id: string, action: () => Promise<T>): Promise<T>;
  destination(assistantId: string, sourceThreadId: string): Promise<Destination>;
  start(assistantId: string, request: NewThreadRequest): Promise<{ threadId: string }>;
}, getLocale = defaultServerLocale) {
  const root = db.prepare('SELECT 1 FROM assistant_profiles WHERE root_thread_id=? OR id=?');
  const interview = db.prepare('SELECT 1 FROM assistant_interviews WHERE thread_id=?');
  const serviceSource = (id: string) => root.get(id, id) || interview.get(id);
  const tickets = new Map<string, Ticket>();
  let ticketBytes = 0;
  let runningBytes = 0;
  function pruneTickets() {
    const now = Date.now();
    for (const [id, entry] of tickets) {
      if (entry.expiresAt > now || entry.attempt?.running) continue;
      tickets.delete(id);
      ticketBytes -= entry.bytes;
    }
  }
  const timer = setInterval(pruneTickets, 30_000);
  timer.unref();
  bb.onDispose(() => { clearInterval(timer); tickets.clear(); ticketBytes = 0; runningBytes = 0; });

  function allowed(thread: SourceThread, pluginMetadata: Record<string, unknown> = {}) {
    if (thread.visibility !== 'visible' || thread.deletedAt != null || serviceSource(thread.id)) return false;
    if (thread.originPluginId !== bb.pluginId) return true;
    const { kind } = pluginMetadata;
    if (kind === 'assistant-root' || kind === 'assistant-architect') return false;
    // Older plugin-owned roots can exist before profile reconciliation.
    const { role } = classifyThreadRole({ thread, pluginMetadata, pluginOrigin: true, knownWork: knownWork(thread.id), historical: true });
    return role === 'work' || (role !== 'legacy' && pluginMetadata.assistantId === undefined);
  }

  async function eligibility({ threadIds }: RpcInput<'handoffEligibility'>): Promise<RpcData<'handoffEligibility'>> {
    const ids = [...new Set(threadIds)];
    const query = { threadIds: ids, includeHidden: true, limit: 200 };
    try {
      const active = await bb.sdk.threads.list({ ...query, archived: false });
      const found = new Set(active.map(thread => thread.id));
      const missing = ids.filter(id => !found.has(id));
      const archived = missing.length ? await bb.sdk.threads.list({ ...query, threadIds: missing, archived: true }) : [];
      const visible = new Map([...active, ...archived]
        .filter(thread => thread.visibility === 'visible' && thread.deletedAt == null)
        .map(thread => [thread.id, thread]));
      const pluginIds = ids.filter(id => visible.get(id)?.originPluginId === bb.pluginId);
      const { threads } = pluginIds.length
        ? await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: pluginIds }) : { threads: [] };
      const metadata = new Map(threads.map(item => [item.threadId, item.metadata]));

      return { eligible: ids.map(threadId => {
        const thread = visible.get(threadId);
        return { threadId, allowed: !!thread && allowed(thread, metadata.get(threadId)) };
      }) };
    } catch {
      throw new WatchFault('UNAVAILABLE', 'Не удалось проверить доступность исходных тредов.');
    }
  }

  async function projectSource(source: HandoffSource, locale = getLocale()) {
    const text = serverTranslator(() => locale);
    const { threadId } = source;
    const thread = await bb.sdk.threads.get({ threadId }).catch(error =>
      readError(error, 'Исходный тред удалён или недоступен.', 'Не удалось прочитать исходный тред.'));
    if (thread.id !== threadId || thread.deletedAt != null)
      throw new WatchFault('NOT_FOUND', 'Исходный тред удалён или недоступен.');
    const metadata = thread.originPluginId === bb.pluginId
      ? (await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId] }).catch(() => {
        throw new WatchFault('UNAVAILABLE', 'Не удалось проверить привязку исходного треда.');
      })).threads.find(row => row.threadId === threadId)?.metadata : undefined;
    if (!allowed(thread, metadata)) throw new WatchFault('FORBIDDEN', 'Передача из этого треда недоступна.');
    const project = await bb.sdk.projects.get({ projectId: thread.projectId }).catch(error => {
      if ((error as { status?: number })?.status === 404) return null;
      throw new WatchFault('UNAVAILABLE', 'Не удалось прочитать проект исходного треда.');
    });
    const rawTitle = thread.title || thread.titleFallback || thread.id;
    const rawProject = project?.name || thread.projectId;
    const title = limitedText(sanitizeHandoffText(rawTitle).trim() || thread.id, handoffLimits.title, 800, locale);
    const projectName = limitedText(sanitizeHandoffText(rawProject).trim() || thread.projectId, handoffLimits.title, 800, locale);
    const card = { threadId, projectId: thread.projectId, projectName: projectName.text, title: title.text };
    const subject = text('Название: {title}\nПроект: {project} ({id})', { title: card.title, project: card.projectName, id: card.projectId });
    const truncated = title.truncated || projectName.truncated;
    let rawBody: string | null;
    let quote: string | null;
    let heading: string;
    let preview: Preview;
    if (source.kind === 'message') {
      const missing = 'Сообщение удалено или скрыто после очистки контекста.';
      const { message } = await bb.sdk.threads.message({ threadId, seq: source.seq, before: 0, after: 0 }).catch(error =>
        readError(error, missing, 'Не удалось прочитать исходное сообщение.'));
      if (!message || message.id !== source.messageId || message.threadId !== threadId || message.messageSeq !== source.seq ||
        (message.role !== 'user' && message.role !== 'assistant')) throw new WatchFault('NOT_FOUND', missing);
      rawBody = normalizeHandoffLines(message.text);
      const selected = source.selectedText === undefined ? undefined : normalizeHandoffLines(source.selectedText);
      if (selected !== undefined && !rawBody.includes(selected)) throw new WatchFault('SELECTION_MISMATCH');
      quote = selected ?? rawBody;
      heading = subject + '\n\n' + text('Цитата сообщения №{seq} ({role})', {
        seq: source.seq, role: text(message.role === 'user' ? 'Пользователь' : 'Ассистент'),
      }) + '\n';
      preview = { ...card, kind: 'message', role: message.role, seq: source.seq, truncated, attachment: heading };
    } else {
      const { output } = await bb.sdk.threads.output({ threadId }).catch(error =>
        readError(error, 'Исходный тред удалён или недоступен.', 'Не удалось прочитать последний ответ.'));
      rawBody = quote = output;
      const status = thread.archivedAt != null ? text('архивирован') : sanitizeHandoffText(thread.status);
      heading = subject + '\n' + text('Статус: {status}\n\nПоследний ответ', { status }) + '\n';
      preview = { ...card, kind: 'thread', hasOutput: output !== null, truncated, attachment: heading };
    }
    // Budget for any valid comment before showing the user the exact quote.
    const remaining = handoffLimits.bytes - handoffLimits.comment * 4 - byteLength(handoffInput(preview, '', locale)[0].text);
    const body = quote === null ? { text: text('Последний ответ пока отсутствует.'), truncated: false }
      : limitedText(sanitizeHandoffText(quote), handoffLimits.quote, remaining, locale);
    preview = { ...preview, attachment: heading + body.text, truncated: preview.truncated || body.truncated };
    // The thread and its plugin metadata can change while BB reads the message or final output.
    const { eligible } = await eligibility({ threadIds: [threadId] });
    if (!eligible[0]?.allowed) throw new WatchFault('FORBIDDEN', 'Передача из этого треда недоступна.');
    return { preview, hash: payloadHash({ preview, rawTitle, rawProject, rawBody }) };
  }

  async function prepare({ assistantId, source }: RpcInput<'handoffPrepare'>): Promise<Prepared> {
    pruneTickets();
    if (tickets.size >= ticketLimit || ticketBytes >= ticketBudget) throw new WatchFault('LIMIT_REACHED');
    return recipients.withProfileOperation(assistantId, async () => {
      const destination = await recipients.destination(assistantId, source.threadId);
      const locale = getLocale();
      const { preview, hash } = await projectSource(source, locale);
      const ticket = randomUUID();
      const expiresAt = Date.now() + ticketTtl;
      // Only the source selector and hashes are retained, with room reserved for the receipt.
      const bytes = 1024 + storedBytes(source);
      if (tickets.size >= ticketLimit || ticketBytes + bytes > ticketBudget) throw new WatchFault('LIMIT_REACHED');
      tickets.set(ticket, { assistantId, source, sourceHash: hash, destinationHash: payloadHash(destination),
        kind: destination.kind, expiresAt, bytes, locale });
      ticketBytes += bytes;
      return { ticket, expiresAt, destination, preview };
    });
  }

  async function deliver(entry: Ticket, request: SendRequest): Promise<Receipt> {
    return recipients.withProfileOperation(entry.assistantId, async () => {
      const { preview, hash } = await projectSource(entry.source, entry.locale).catch(error => {
        if (error instanceof WatchFault && error.code === 'SELECTION_MISMATCH')
          throw new WatchFault('CONFLICT', 'Исходное сообщение изменилось. Откройте новый предпросмотр.');
        throw error;
      });
      if (entry.sourceHash !== hash) throw new WatchFault('CONFLICT', 'Источник изменился. Откройте новый предпросмотр.');
      const destination = await recipients.destination(entry.assistantId, entry.source.threadId);
      if (serviceSource(entry.source.threadId))
        throw new WatchFault('FORBIDDEN', 'Передача из этого треда недоступна.');
      if (entry.destinationHash !== payloadHash(destination))
        throw new WatchFault('TARGET_CHANGED', 'Получатель изменился. Откройте новый предпросмотр.');
      const input = handoffInput(preview, request.comment, entry.locale);
      if (byteLength(input[0].text) > handoffLimits.bytes) throw new WatchFault('INVALID_COMMENT');
      if (request.kind === 'first') {
        const started = await recipients.start(entry.assistantId, { ...request.execution, input });
        return { delivery: 'started', threadId: started.threadId };
      }
      if (destination.kind !== 'existing') throw new WatchFault('TARGET_CHANGED');
      const threadId = destination.rootThreadId;
      const receipt = await bb.sdk.threads.send({ threadId, input, mode: 'queue-if-active' }).catch(error => {
        throw handoffDeliveryError(error);
      });
      try { bb.rpc.experimental_invalidate(['attention']); }
      catch { /* The delivery receipt remains valid if a cache refresh fails. */ }
      return receipt.delivery === 'sent' ? { delivery: 'sent', threadId, messageSequence: receipt.messageSequence }
        : { delivery: 'queued', threadId, queuedMessageId: receipt.queuedMessage.id };
    });
  }

  function send(request: SendRequest): Promise<Receipt> {
    pruneTickets();
    const entry = tickets.get(request.ticket);
    if (!entry) throw new WatchFault('EXPIRED', 'Срок предпросмотра истёк. Откройте новый предпросмотр.');
    const comment = handoffComment(request.comment);
    const normalized = { ...request, comment };
    const hash = payloadHash(normalized);
    if (entry.attempt) {
      if (entry.attempt.hash !== hash) throw new WatchFault('CONFLICT', 'Этот предпросмотр уже использован.');
      return entry.attempt.promise;
    }
    if (entry.kind !== request.kind) throw new WatchFault('TARGET_CHANGED', 'Получатель изменился. Откройте новый предпросмотр.');
    if (!comment || !fitsCodePoints(comment, handoffLimits.comment)) throw new WatchFault('INVALID_COMMENT');
    const reserved = storedBytes(normalized) + handoffLimits.bytes * 2;
    if (runningBytes + reserved > ticketBudget) throw new WatchFault('LIMIT_REACHED', 'Память передач заполнена. Повторите позже.');
    runningBytes += reserved;
    const attempt = { hash, running: true,
      promise: Promise.resolve().then(() => deliver(entry, normalized)).finally(() => {
        attempt.running = false;
        if (tickets.get(request.ticket) === entry) runningBytes -= reserved;
      }) };
    entry.attempt = attempt;
    return attempt.promise;
  }

  return {
    eligibility,
    async preview({ source }: RpcInput<'handoffPreview'>) {
      return (await projectSource(source)).preview;
    },
    prepare,
    send,
  };
}
