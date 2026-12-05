import { useEffect, useSyncExternalStore } from 'react';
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
