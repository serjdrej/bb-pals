import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { experimental_usePluginId, useRpc, type PluginRpcClient } from '@get-bb/plugin-sdk/app';
import {
  isLocalePreference, localePreferences, localeStorageKey, resolveLocale, rpcFailureText, t,
  type Locale, type LocalePreference, type Translate,
} from '../i18n.ts';
import type { assistantsRpc } from '../rpc.ts';

let storageKey = localeStorageKey;

function readPreference(key: string) {
  try {
    const stored = localStorage.getItem(key);
    return isLocalePreference(stored) ? stored : null;
  } catch { return null; }
}

function storedPreference() {
  return readPreference(storageKey) ?? readPreference(localeStorageKey);
}

export function configureLocaleStorage(pluginId: string) {
  const nextKey = pluginId + '.locale';
  if (!pluginId || nextKey === storageKey) return;
  storageKey = nextKey;
  const stored = storedPreference();
  if (stored && stored !== preference) update(stored);
  if (stored) persist(stored);
}

let preference: LocalePreference = storedPreference() ?? 'auto';
let revision = 0;
let surfaces = 0;
let opened = 0;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

function update(next: LocalePreference) {
  revision++;
  if (preference === next) return;
  preference = next;
  for (const listener of listeners) listener();
}

function persist(next: LocalePreference) {
  try { localStorage.setItem(storageKey, next); } catch { /* Keep the in-memory choice. */ }
}

function onStorage(event: StorageEvent) {
  if (event.key === storageKey || event.key === null) update(storedPreference() ?? 'auto');
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

const getPreference = () => preference;
const serverPreference = () => 'auto' as const;
const resolve = (value: LocalePreference) => resolveLocale(value, globalThis.navigator?.language);

export const currentLocale = () => resolve(preference);

export function useCurrentLocale() {
  const pluginId = experimental_usePluginId();
  useEffect(() => configureLocaleStorage(pluginId), [pluginId]);
  return resolve(useSyncExternalStore(subscribe, getPreference, serverPreference));
}

type LocaleClient = PluginRpcClient<typeof assistantsRpc>;

function sync(rpc: LocaleClient) {
  const version = revision;
  const state = { preference, resolved: currentLocale() };
  // Finish an in-flight write before publishing the latest choice.
  writes = writes.then(() => version === revision ? rpc.call('localeSet', state) : undefined)
    .catch(() => { /* The next open or selection retries with the current preference. */ });
}

function connect(rpc: LocaleClient) {
  if (surfaces++ === 0) {
    const opening = ++opened;
    const version = revision;
    void rpc.call('localeGet', {}).catch(() => null).then(server => {
      if (!surfaces || opened !== opening || revision !== version) return;
      if (server && storedPreference() === null && version === 0) {
        update(server.preference);
        if (server.preference !== 'auto') persist(server.preference);
      }
      sync(rpc);
    });
  }
  return () => { surfaces--; };
}

const LocaleContext = createContext<{
  locale: Locale;
  preference: LocalePreference;
  setPreference(preference: LocalePreference): void;
  t: Translate;
  rpcMessage(failure: Parameters<typeof rpcFailureText>[1]): string;
} | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const pluginId = experimental_usePluginId();
  const rpc = useRpc<typeof assistantsRpc>();
  const selected = useSyncExternalStore(subscribe, getPreference, serverPreference);
  const locale = resolve(selected);
  useEffect(() => configureLocaleStorage(pluginId), [pluginId]);
  useEffect(() => connect(rpc), [rpc]);

  return <LocaleContext.Provider value={{
    locale, preference: selected, t: (key, params) => t(locale, key, params),
    rpcMessage: failure => rpcFailureText(locale, failure),
    setPreference(next) {
      update(next);
      persist(next);
      sync(rpc);
    },
  }}>{children}</LocaleContext.Provider>;
}

export function useLocale() {
  const context = useContext(LocaleContext);
  if (!context) throw new Error('useLocale requires LocaleProvider');
  return context;
}

const optionLabels: Record<LocalePreference, string> = { auto: 'Auto', en: 'EN', ru: 'RU' };

export function LocaleSwitcher() {
  const { preference, setPreference, t } = useLocale();
  return <div className="assistants-locale" role="group" aria-label={t('language')}>
    {localePreferences.map(option => <button type="button" key={option} aria-pressed={option === preference}
      onClick={() => setPreference(option)}>{optionLabels[option]}</button>)}
  </div>;
}
