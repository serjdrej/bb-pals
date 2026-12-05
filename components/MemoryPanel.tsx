import { useLocale } from './LocaleContext.tsx';
import { VoiceInputGuardProvider, VoiceInputTextarea } from './VoiceInputTextarea.tsx';
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type MemoryBlock, type RpcInput } from '../rpc.ts';
import { pluralKey, type Translate } from '../i18n.ts';
import { fullTime } from '../ui-logic.ts';
import { PanelIcon } from './PanelUi.tsx';

type Fields = Pick<MemoryBlock, 'title' | 'body' | 'active' | 'pinned'>;
type Editor = {
  block?: MemoryBlock;
  key: string;
  fields: Fields;
  latest?: MemoryBlock | null;
};

function noteFields({ title, body, active, pinned }: Fields): Fields {
  return { title, body, active, pinned };
}

function author(block: MemoryBlock, t: Translate) {
  return block.source === 'assistant' ? t('pal') : block.source === 'assistant_state' ? t('stateMemory') : t('user');
}

function BlockForm({ editor, busy, onFields, onSubmit, onCancel, onRebase }: {
  editor: Editor;
  busy: boolean;
  onFields(fields: Partial<Fields>): void;
  onSubmit(): void;
  onCancel(): void;
  onRebase(): void;
}) {
  const { locale, t } = useLocale();
  const first = useRef<HTMLInputElement>(null);
  const { fields, block, latest } = editor;
  const id = useId();
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  useLayoutEffect(() => { first.current?.focus(); }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!voiceInputActive && fields.title.trim() && fields.body.trim()) onSubmit();
  }

  return (
    <form className="assistants-item assistants-memory-form" aria-labelledby={id} onSubmit={submit}
      onKeyDown={event => {
        if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel(); }
      }}>
      <VoiceInputGuardProvider onActiveChange={setVoiceInputActive}>
      <h3 id={id}>{block ? t('editNoteHeading') : t('newNote')}</h3>
      <label className="assistants-field">{t('fieldTitle')}
        <input ref={first} className="assistants-control" required maxLength={80} value={fields.title} disabled={busy}
          onChange={event => onFields({ title: event.target.value })} />
      </label>
      <label className="assistants-field">
        <span className="assistants-field-line">{t('note')} <span className="assistants-counter">{fields.body.length.toLocaleString(locale)} / {(1000).toLocaleString(locale)}</span></span>
        <VoiceInputTextarea className="assistants-control" rows={4} required maxLength={1000} value={fields.body} disabled={busy}
          onValueChange={body => onFields({ body })} />
      </label>
      <div className="assistants-actions">
        <label className="assistants-memory-check"><input type="checkbox" checked={fields.active} disabled={busy}
          onChange={event => onFields({ active: event.target.checked })} />{t('noteActive')}</label>
        <label className="assistants-memory-check"><input type="checkbox" checked={fields.pinned} disabled={busy}
          onChange={event => onFields({ pinned: event.target.checked })} />{t('notePinned')}</label>
      </div>
      {latest !== undefined && <div className="assistants-item-inset">
        <p role="alert">{latest ? t('noteChangedDraftKept') : t('noteRemovedDraftKept')}</p>
        {latest && <>
          <p className="assistants-hint">{t('currentNoteRevision', { revision: latest.revision, author: author(latest, t), time: fullTime(latest.updatedAt, locale) })}</p>
          <strong>{latest.title}</strong>
          <p className="assistants-note-body">{latest.body}</p>
          <p className="assistants-hint">{latest.active ? t('noteActive') : t('noteInactive')} · {latest.pinned ? t('notePinned') : t('unpinned')}</p>
        </>}
        <button type="button" className="assistants-button" disabled={busy} onClick={onRebase}>
          {latest ? t('editLatestNote') : t('saveAsNewNote')}
        </button>
      </div>}
      <div className="assistants-actions">
        <button type="submit" className="assistants-button assistants-primary"
          disabled={busy || voiceInputActive || latest !== undefined || !fields.title.trim() || !fields.body.trim()}>{t('saveNote')}</button>
        <button type="button" className="assistants-button" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
      </div>
      </VoiceInputGuardProvider>
    </form>
  );
}

function MemoryRow({ block, suggestion, busy, includedIds, onEdit, onToggle, onDelete }: {
  block: MemoryBlock;
  includedIds: string[];
  suggestion: boolean;
  busy: boolean;
  onEdit(button: HTMLButtonElement): void;
  onToggle(fields: Partial<Fields>): void;
  onDelete(): void;
}) {
  const { locale, t } = useLocale();
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const excluded = block.active && !includedIds.includes(block.id);
  const assistantState = block.source === 'assistant_state';
  const remove = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (confirming) cancel.current?.focus(); }, [confirming]);
  function keep() {
    setConfirming(false);
    remove.current?.focus();
  }
  return (
    <article className="assistants-item assistants-memory-row" aria-labelledby={id}>
      <h3 id={id}>{block.title}</h3>
      <div className="assistants-item-meta">
        <span>{t('currentNoteAuthor', { author: author(block, t) })}</span>
        <time dateTime={new Date(block.updatedAt).toISOString()}>{fullTime(block.updatedAt, locale)}</time>
        {excluded && <span className="assistants-console-chip" data-tone="amber">{t('memoryExcludedByBudget')}</span>}
        {assistantState && <span className="assistants-neutral-chip">{t('readOnly')}</span>}
      </div>
      <p className="assistants-note-body">{block.body}</p>
      <div className="assistants-actions">
        {suggestion ? <button type="button" className="assistants-button assistants-primary" disabled={busy}
          onClick={() => onToggle({ active: true })}>{t('acceptNote')}</button> : !assistantState && <>
          <label className="assistants-memory-check"><input type="checkbox" role="switch" checked={block.active} disabled={busy}
            onChange={event => onToggle({ active: event.target.checked })} />{t('noteActive')}</label>
          <button type="button" className="assistants-button" aria-pressed={block.pinned} disabled={busy}
            onClick={() => onToggle({ pinned: !block.pinned })}>{block.pinned ? t('unpin') : t('pin')}</button>
        </>}
        {!assistantState && <button type="button" className="assistants-button assistants-quiet" disabled={busy}
          onClick={event => onEdit(event.currentTarget)}>{t('edit')}</button>}
        <button type="button" ref={remove} className="assistants-button assistants-quiet" aria-expanded={confirming}
          disabled={busy} onClick={() => confirming ? keep() : setConfirming(true)}>{t('delete')}</button>
      </div>
      {confirming && <div className="assistants-item-inset" role="group" aria-label={t('noteDeletion')}
        onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); keep(); } }}>
        <p>{t('confirmDeleteNote', { title: block.title })}</p>
        <div className="assistants-actions">
          <button type="button" ref={cancel} className="assistants-button" disabled={busy} onClick={keep}>{t('cancel')}</button>
          <button type="button" className="assistants-button assistants-danger" disabled={busy}
            onClick={() => { setConfirming(false); onDelete(); }}>{t('deleteNote')}</button>
        </div>
      </div>}
    </article>
  );
}

export function MemoryPanel({ assistantId, sopChars = 0 }: { assistantId: string; sopChars?: number }) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const result = experimental_useRpcQuery({ contract: assistantsRpc, method: 'memoryList', input: { assistantId } });
  const memory = result.data?.ok ? result.data.data : undefined;
  const readError = result.data?.ok === false ? rpcMessage(result.data) : result.error ? t('memoryLoadFailed') : undefined;
  const [editor, setEditor] = useState<Editor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const opener = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editorArea = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const blocks = memory?.blocks ?? [];
  const suggestions = blocks.filter(block => block.source === 'assistant' && !block.active);
  const stateBlocks = blocks.filter(block => block.source === 'assistant_state');
  const regular = blocks.filter(block => block.source !== 'assistant_state' && (block.source !== 'assistant' || block.active));

  function focusReturn() {
    window.requestAnimationFrame(() => {
      const target = opener.current?.isConnected && !opener.current.disabled ? opener.current : add.current;
      if (target && !target.disabled) target.focus();
      else heading.current?.focus();
    });
  }

  function closeEditor() {
    setEditor(undefined);
    setError('');
    focusReturn();
  }

  async function write(input: RpcInput<'memoryPut'> | RpcInput<'memoryDelete'>, options: {
    editing?: boolean;
    deleting?: boolean;
  } = {}) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const response = 'title' in input ? await rpc.call('memoryPut', input) : await rpc.call('memoryDelete', input);
      if (response.ok) {
        if (options.editing) setEditor(undefined);
        await result.refetch();
        if (options.editing) focusReturn();
        else if (options.deleting || ('blockId' in input && suggestions.some(block => block.id === input.blockId))) {
          heading.current?.focus();
        }
        return;
      }
      if ((response.code === 'CONFLICT' || response.code === 'NOT_FOUND') && 'blockId' in input) {
        if (options.editing) {
          const fresh = await rpc.call('memoryList', { assistantId });
          if (!fresh.ok) { setError(rpcMessage(fresh)); return; }
          const latest = fresh.data.blocks.find(block => block.id === input.blockId) ?? null;
          setEditor(current => current && ({ ...current, latest }));
        } else setError(t('noteChangedRetry'));
        await result.refetch();
      } else setError(rpcMessage(response));
    } catch {
      setError(t('memorySaveFailed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function begin(block: MemoryBlock | undefined, button: HTMLButtonElement) {
    opener.current = button;
    setError('');
    setEditor({
      block, key: block?.key ?? 'note/' + crypto.randomUUID(),
      fields: block ? noteFields(block) : { title: '', body: '', active: true, pinned: false },
    });
  }

  function submitEditor() {
    if (!editor || editor.latest !== undefined) return;
    const input = { assistantId, key: editor.key, ...editor.fields };
    const target = editor.block;
    void write(target ? { ...input, blockId: target.id, expectedRevision: target.revision } : input, { editing: true });
  }

  function section(label: string, items: MemoryBlock[], suggestion = false) {
    if (!items.length) return null;
    return (
      <section className="assistants-memory-group" aria-label={label}>
        <h3>{label}</h3>
        {items.map(block => {
          const target = { assistantId, blockId: block.id, expectedRevision: block.revision };
          return <MemoryRow key={block.id} block={block} suggestion={suggestion} busy={busy} includedIds={memory?.includedIds ?? []}
            onEdit={button => {
              if (editor) editorArea.current?.focus();
              else begin(block, button);
            }}
            onToggle={fields => void write({ ...target, key: block.key, ...noteFields(block), ...fields })}
            onDelete={() => void write(target, { deleting: true })} />;
        })}
      </section>
    );
  }

  function budgetRow(label: string, used: number, max: number) {
    const pct = Math.min(100, Math.round(100 * used / max));
    const tone = memory && memory.omittedActiveCount > 0 || pct >= 90 ? 'critical' : pct >= 75 ? 'warning' : 'neutral';
    return <div className="assistants-memory-meter-row">
      <span>{label}</span>
      <span className="assistants-memory-track"><span className="assistants-memory-fill" data-tone={tone} style={{ width: pct + '%' }} /></span>
      <span>{used.toLocaleString(locale)} / {max.toLocaleString(locale)} · {pct}%</span>
    </div>;
  }

  return (
    <div className="assistants-main-scroll">
      <section className="assistants-records" aria-label={t('palMemory')}>
        <div className="assistants-memory-summary">
          <h3 className="assistants-page-title" ref={heading} tabIndex={-1}>{t('memory')}</h3>
          {memory && <div className="assistants-item-meta" role="status">
            <strong>{t(pluralKey(locale, memory.includedIds.length, { one: 'memoryBlocksInContextOne', few: 'memoryBlocksInContextFew', many: 'memoryBlocksInContextMany' }),
              { included: memory.includedIds.length, total: memory.includedIds.length + memory.omittedActiveCount })}</strong>
            <span>{t('memoryCharacterBudget', { used: memory.usedPromptChars.toLocaleString(locale), max: (3000).toLocaleString(locale) })}</span>
          </div>}
          <p className="assistants-hint">{t('memoryNextSession')}</p>
        </div>
        {memory && <div className="assistants-memory-meter" role="status">
          {budgetRow(t('memoryPromptBudget'), memory.usedPromptChars, 3000)}
          {budgetRow(t('combinedMemoryBudget'), sopChars + memory.usedPromptChars, 8192)}
          {memory.omittedActiveCount > 0 && <p className="assistants-console-chip" data-tone="amber">{t('memoryOmittedFromSession', { count: memory.omittedActiveCount })}</p>}
        </div>}
        {readError && <div className="assistants-query-error">
          <p className="assistants-error" role="alert">{readError}</p>
          <button type="button" className="assistants-button" disabled={result.isFetching} onClick={() => void result.refetch()}>{t('retry')}</button>
        </div>}
        {!memory && !readError && <p role="status">{t('loadingMemory')}</p>}
        {memory && <div className="assistants-actions">
          <button type="button" ref={add} className="assistants-button assistants-primary"
            disabled={busy || !!editor || blocks.length >= memory.maxBlocks} onClick={event => begin(undefined, event.currentTarget)}>
            <PanelIcon name="plus" />{t('addNote')}
          </button>
          {blocks.length >= memory.maxBlocks && <p className="assistants-hint">{t('memoryNoteLimit', { max: memory.maxBlocks })}</p>}
        </div>}
        {editor && <div ref={editorArea} tabIndex={-1}>
          <BlockForm editor={editor} busy={busy}
            onFields={fields => setEditor(current => current && ({ ...current, fields: { ...current.fields, ...fields } }))}
            onSubmit={submitEditor} onCancel={closeEditor}
            onRebase={() => setEditor(current => current && ({
              ...current, block: current.latest ?? undefined, latest: undefined,
              key: current.latest?.key ?? 'note/' + crypto.randomUUID(),
            }))} />
        </div>}
        {error && <p className="assistants-error" role="alert">{error}</p>}
        {memory && blocks.length === 0 && !editor && <p className="assistants-empty">{t('memoryEmpty')}</p>}
        {stateBlocks.length > 0 && <details className="assistants-memory-system">
          <summary>{t('systemStateCursors')} <span className="assistants-neutral-chip">{t('readOnly')}</span></summary>
          {section(t('systemStateCursors'), stateBlocks)}
        </details>}
        {section(t('palSuggestions'), suggestions, true)}
        {section(t('pinnedNotes'), regular.filter(block => block.pinned))}
        {section(t('notes'), regular.filter(block => !block.pinned))}
      </section>
    </div>
  );
}
