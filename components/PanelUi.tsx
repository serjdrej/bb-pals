import { useEffect, useState, type ComponentProps, type CSSProperties, type RefObject } from 'react';
import { experimental_ThreadStatusGlyph as ThreadStatusGlyph, experimental_usePluginId, useBbNavigate } from '@get-bb/plugin-sdk/app';
import type { profileStatus } from '../ui-logic.ts';

const icons = {
  aperture: <><circle cx="12" cy="12" r="9" /><path d="m9 3 6 10m6-2H10M16 20l-6-10m-8 3h12m-8 6 6-10m5-5-6 11" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  settings: <><path d="M4 7h6m4 0h6M4 17h10m4 0h2" /><circle cx="12" cy="7" r="2" /><circle cx="16" cy="17" r="2" /></>,
  gear: <><path d="M10 3h4l.6 2.2 1.7 1 2.2-.6 2 3.5-1.6 1.6v2l1.6 1.6-2 3.5-2.2-.6-1.7 1L14 21h-4l-.6-2.2-1.7-1-2.2.6-2-3.5 1.6-1.6v-2L3.5 9.7l2-3.5 2.2.6 1.7-1z" /><circle cx="12" cy="12" r="3" /></>,
  archive: <><rect x="4" y="4" width="16" height="4" rx="1" /><path d="M6 9v11h12V9m-8 3h4" /></>,
  chevron: <path d="m9 6 6 6-6 6" />,
  back: <path d="m10 5-7 7 7 7m-7-7h17" />,
  draft: <path d="M7 3h7l4 4v14H7zM13 3v5h5" />,
  shuffle: <path d="M3 6h3c5 0 7 12 12 12h3m-3-3 3 3-3 3M3 18h3c2 0 4-3 5-5m2-3c2-3 3-4 5-4h3m-3-3 3 3-3 3" />,
  reset: <path d="M4 5v6h6M5 10a7.5 7.5 0 1 1 1 8" />,
  alert: <path d="m12 3 10 17H2zM12 8v5m0 2v1" />,
  chat: <path d="M4 4h16v12H9l-5 4z" />,
  inbox: <path d="M3 13 6 5h12l3 8v6H3zm0 0h6l1 3h4l1-3h6" />,
  external: <path d="M14 4h6v6m0-6-9 9m7 0v7H4V6h7" />,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
};

export function PanelIcon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false"
      className="shrink-0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {icons[name]}
    </svg>
  );
}

export function PanelLink({ subPath, onNavigate, ...props }: Omit<ComponentProps<'a'>, 'href' | 'onClick'> & {
  subPath: string;
  onNavigate?(): void;
}) {
  const pluginId = experimental_usePluginId();
  const navigate = useBbNavigate();
  const href = '/plugins/' + encodeURIComponent(pluginId) + '/assistants/' + subPath.split('/').map(encodeURIComponent).join('/');
  return <a {...props} href={href} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (onNavigate) onNavigate();
    else navigate.toPluginPanel('assistants', { subPath });
  }} />;
}

export function StatusGlyph({ status }: { status: ReturnType<typeof profileStatus> }) {
  return (
    <span aria-hidden="true" className="inline-grid size-[14px] shrink-0 place-items-center">
      {status.kind === 'draft' ? <PanelIcon name="draft" size={13} /> :
        <ThreadStatusGlyph indicator={status.indicator} archived={status.kind === 'archive'} size="compact" />}
    </span>
  );
}

export function PanelTooltip({ root }: { root: RefObject<HTMLDivElement | null> }) {
  const [tip, setTip] = useState<{ text: string; position: CSSProperties }>();

  useEffect(() => {
    const panel = root.current;
    if (!panel) return;
    let timer: number | undefined;
    let target: HTMLElement | undefined;
    let targetDelay: number;
    const trigger = (element: EventTarget | null) =>
      element instanceof Element ? element.closest<HTMLElement>('[data-assistants-tip]') : null;

    function hide() {
      window.clearTimeout(timer);
      target = undefined;
      setTip(undefined);
    }
    function show(element: HTMLElement | null, delay: number) {
      if (!element || (element === target && delay >= targetDelay)) return;
      hide();
      target = element;
      targetDelay = delay;
      timer = window.setTimeout(() => {
        const text = element.dataset.assistantsTip;
        if (!element.isConnected || !element.getClientRects().length || !text) return;
        const rect = element.getBoundingClientRect();
        const { innerWidth, innerHeight } = window;
        const leftward = rect.left >= 228 && (element.closest('.assistants-sidebar') || rect.left + 228 > innerWidth);
        const horizontal = leftward ? { right: innerWidth - rect.left + 4 }
          : { left: Math.max(4, Math.min(rect.left, innerWidth - 228)) };
        const top = leftward ? rect.top : rect.bottom + 4;
        const vertical = top + 110 > innerHeight && rect.top > 110
          ? { bottom: innerHeight - (leftward ? rect.bottom : rect.top - 4) }
          : { top };
        setTip({ text, position: { ...horizontal, ...vertical } });
      }, delay);
    }
    function over(event: PointerEvent) {
      if (event.pointerType === 'mouse') show(trigger(event.target), 420);
    }
    function out(event: PointerEvent) {
      if (target && trigger(event.target) === target && trigger(event.relatedTarget) !== target) hide();
    }
    function focus(event: FocusEvent) {
      show(trigger(event.target), 180);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') hide();
    }

    panel.addEventListener('pointerover', over);
    panel.addEventListener('pointerout', out);
    panel.addEventListener('focusin', focus);
    panel.addEventListener('focusout', hide);
    panel.addEventListener('click', hide);
    panel.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    document.addEventListener('keydown', escape);
    return () => {
      window.clearTimeout(timer);
      panel.removeEventListener('pointerover', over);
      panel.removeEventListener('pointerout', out);
      panel.removeEventListener('focusin', focus);
      panel.removeEventListener('focusout', hide);
      panel.removeEventListener('click', hide);
      panel.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      document.removeEventListener('keydown', escape);
    };
  }, [root]);

  return tip && (
    <div role="tooltip" className="assistants-tooltip" style={tip.position}>
      {tip.text}
    </div>
  );
}
