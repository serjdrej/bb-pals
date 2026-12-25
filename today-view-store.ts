import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { experimental_usePluginId } from '@get-bb/plugin-sdk/app';

export type TodayViewMode = 'studio' | 'pulse';

const fallbackPluginId = 'bb-pals';
const legacyViewKey = 'bb-pals.today.view';
let pluginId = fallbackPluginId;

function storageKey(id = pluginId) {
  return id + '.today.view';
}

function readStored(key: string): TodayViewMode | null {
  try {
    const value = localStorage.getItem(key);
    return value === 'studio' || value === 'pulse' ? value : null;
  } catch { return null; }
}

function readView() {
  return readStored(storageKey()) ?? readStored(legacyViewKey) ?? 'studio';
}

let view: TodayViewMode = typeof localStorage === 'undefined' ? 'studio' : readView();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

function onStorage(event: StorageEvent) {
  if (event.key !== storageKey() && event.key !== legacyViewKey && event.key !== null) return;
  const next = readView();
  if (next !== view) {
    view = next;
    emit();
  }
}

const getView = () => view;
const getServerView = () => 'studio' as const;

export function configureTodayViewStorage(nextPluginId: string) {
  if (!nextPluginId || nextPluginId === pluginId) return;
  pluginId = nextPluginId;
  const next = readView();
  if (next !== view) {
    view = next;
    emit();
  }
  decidedApprovals = readDecided();
  emitDecided();
  dismissedApprovals = readDismissed();
  emitDismissed();
}

export function setTodayView(next: TodayViewMode) {
  if (view === next) return;
  view = next;
  try { localStorage.setItem(storageKey(), next); } catch { /* The in-memory mode still synchronizes this window. */ }
  emit();
}

export function toggleTodayView() {
  setTodayView(view === 'studio' ? 'pulse' : 'studio');
}

export function useTodayView() {
  const id = experimental_usePluginId();
  useEffect(() => configureTodayViewStorage(id), [id]);
  return [useSyncExternalStore(subscribe, getView, getServerView), setTodayView] as const;
}

let pauseConfirmSequence = 0;
let pendingPauseConfirm: number | null = null;
const pauseListeners = new Set<() => void>();

function subscribePauseConfirm(listener: () => void) {
  pauseListeners.add(listener);
  return () => { pauseListeners.delete(listener); };
}

function emitPauseConfirm() {
  for (const listener of pauseListeners) listener();
}

export function requestPauseConfirm() {
  pendingPauseConfirm = ++pauseConfirmSequence;
  emitPauseConfirm();
  return pendingPauseConfirm;
}

export function consumePauseConfirm(token: number) {
  if (pendingPauseConfirm !== token) return false;
  pendingPauseConfirm = null;
  emitPauseConfirm();
  return true;
}

export function usePendingPauseConfirm() {
  return useSyncExternalStore(subscribePauseConfirm, () => pendingPauseConfirm, () => null);
}

const headerRow = '[data-testid="app-page-header-content-row"]';

// The two BB slots and body have separate React roots. Their nearest shared
// layout source is the host row, even when two panes have identical routes.
export function paneHeader(element: HTMLElement): HTMLElement | null {
  const header = element.closest<HTMLElement>(headerRow) ?? element.closest('header');
  if (header) return header;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const row = parent.querySelector<HTMLElement>(headerRow);
    if (row) return row;
    if (parent.matches('[data-pane-id], [data-bb-pane-id]')) break;
  }
  return null;
}

export function usePanelWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const row = paneHeader(element);
    const update = () => {
      if (!row) return setWidth(element.clientWidth);
      const style = getComputedStyle(row);
      setWidth(Math.max(0, row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)));
    };
    update();
    const observer = new ResizeObserver(update);
    // Content-box changes include BB's animated traffic-light padding.
    observer.observe(row ?? element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export type TodayReturn = { view: TodayViewMode; scrollTop: number; originId: string; fallbackOrigin?: string };
const standalonePane = {};
const todayReturns = new WeakMap<object, TodayReturn>();

export function rememberTodayReturn(next: TodayReturn, paneKey: object = standalonePane) {
  todayReturns.set(paneKey, next);
}

export function peekTodayReturn(paneKey: object = standalonePane) {
  return todayReturns.get(paneKey);
}

export function takeTodayReturn(paneKey: object = standalonePane) {
  const current = todayReturns.get(paneKey);
  todayReturns.delete(paneKey);
  return current;
}

const decidedKey = () => pluginId + '.today.approvals';
const dismissedKey = () => pluginId + '.today.dismissedApprovals';
let decidedApprovals: string[] = [];
let dismissedApprovals: string[] = [];

function readDecided() {
  try {
    const raw = localStorage.getItem(decidedKey());
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch { return []; }
}

function readDismissed() {
  try {
    const raw = localStorage.getItem(dismissedKey());
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(-100) : [];
  } catch { return []; }
}

if (typeof localStorage !== 'undefined') {
  decidedApprovals = readDecided();
  dismissedApprovals = readDismissed();
}
const decidedListeners = new Set<() => void>();
const dismissedListeners = new Set<() => void>();

function emitDecided() {
  for (const listener of decidedListeners) listener();
}

export function rememberDecidedApproval(approvalId: string) {
  if (!approvalId || decidedApprovals.includes(approvalId)) return;
  decidedApprovals = [...decidedApprovals, approvalId];
  try { localStorage.setItem(decidedKey(), JSON.stringify(decidedApprovals)); } catch { /* Keep the in-memory list. */ }
  emitDecided();
}

const finishedApprovals = new Set<string>();

function emitDismissed() {
  for (const listener of dismissedListeners) listener();
}

export function dismissDecidedApproval(approvalId: string) {
  if (!approvalId) return;
  decidedApprovals = decidedApprovals.filter(id => id !== approvalId);
  try { localStorage.setItem(decidedKey(), JSON.stringify(decidedApprovals)); } catch { /* Keep the in-memory list. */ }
  emitDecided();
  if (!dismissedApprovals.includes(approvalId)) dismissedApprovals = [...dismissedApprovals, approvalId].slice(-100);
  try { localStorage.setItem(dismissedKey(), JSON.stringify(dismissedApprovals)); } catch { /* Keep the in-memory list. */ }
  emitDismissed();
}

export function useDismissedApprovals() {
  const id = experimental_usePluginId();
  useEffect(() => {
    configureTodayViewStorage(id);
    const next = readDismissed();
    if (next.join() !== dismissedApprovals.join()) {
      dismissedApprovals = next;
      emitDismissed();
    }
  }, [id]);
  return useSyncExternalStore(listener => {
    dismissedListeners.add(listener);
    return () => { dismissedListeners.delete(listener); };
  }, () => dismissedApprovals, () => [] as string[]);
}

export function isKnownFinishedApproval(approvalId: string) {
  return finishedApprovals.has(approvalId);
}

const finishedFollowUpStatuses = new Set(['executed', 'failed', 'uncertain', 'denied', 'expired', 'cancelled']);
const approvalObservations = new Map<string, { status: string; revision: number }>();

export function rememberApprovalObservation(approvalId: string, status: string, revision: number) {
  if (!approvalId || typeof status !== 'string' || !Number.isFinite(revision)) return;
  const prev = approvalObservations.get(approvalId);
  if (prev && (prev.revision > revision || (prev.revision === revision && prev.status === status))) return;
  approvalObservations.set(approvalId, { status, revision });
  if (finishedFollowUpStatuses.has(status)) finishedApprovals.add(approvalId);
  // A detail response can finish before the list refreshes. Reclassify its
  // card immediately, including when it was recovered from the list alone.
  decidedApprovals = [...decidedApprovals];
  emitDecided();
}

export function approvalObservation(approvalId: string) {
  return approvalObservations.get(approvalId);
}

export function capFinishedApprovals(finishedIds: readonly string[]) {
  for (const id of finishedIds) finishedApprovals.add(id);
  const unfinished = decidedApprovals.filter(id => !finishedApprovals.has(id));
  const keptFinished = decidedApprovals.filter(id => finishedApprovals.has(id)).slice(-20);
  const next = [...unfinished, ...keptFinished];
  if (next.join() === decidedApprovals.join()) return;
  decidedApprovals = next;
  try { localStorage.setItem(decidedKey(), JSON.stringify(decidedApprovals)); } catch { /* Keep the in-memory list. */ }
  emitDecided();
}

export function useDecidedApprovals() {
  const id = experimental_usePluginId();
  useEffect(() => {
    configureTodayViewStorage(id);
    const next = readDecided();
    if (next.join() !== decidedApprovals.join()) {
      decidedApprovals = next;
      emitDecided();
    }
  }, [id]);
  return useSyncExternalStore(listener => {
    decidedListeners.add(listener);
    return () => { decidedListeners.delete(listener); };
  }, () => decidedApprovals, () => [] as string[]);
}
