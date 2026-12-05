import { useLayoutEffect, useMemo, useRef } from 'react';
import {
  experimental_usePluginId, experimental_useRpcKeyedQuery, experimental_useRpcQuery, useBbContext, useSidebarSplitLayout,
  type ExperimentalPageTitle, type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { useCurrentLocale } from './components/LocaleContext.tsx';
import { assistantsRpc } from './rpc.ts';
import {
  assistantRoute, attentionBadge, handoffEligibilityInput, handoffFocusedThread, handoffSourceAllowed, handoffTabVisible,
} from './ui-logic.ts';
import { t } from './i18n.ts';
import { useAttentionSummary } from './use-assistant-attention.ts';

export function usePalContextVisible({ threadId }: { threadId: string }) {
  const keys = useMemo(() => [threadId], [threadId]);
  const query = experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'threadPalContext', keys });
  return (query.data?.[threadId] ?? null) !== null;
}

export function usePalRowMetadataData({ threads }: { threads: readonly { id: string }[] }) {
  const keys = useMemo(() => threads.map(thread => thread.id), [threads]);
  return experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'threadPalContext', keys });
}

export function useAssistantsTabVisible({ threadId }: { threadId: string }) {
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'handoffEligibility',
    input: handoffEligibilityInput([threadId]) });
  return handoffTabVisible(threadId, query);
}

export function useThreadHandoffData({ threadIds }: { threadIds: readonly string[] }) {
  const locale = useCurrentLocale();
  const { threadId } = useBbContext();
  const split = useSidebarSplitLayout();
  const focusThreadId = handoffFocusedThread(threadId, split);
  const focused = useRef(focusThreadId);
  useLayoutEffect(() => {
    focused.current = focusThreadId;
    return () => { focused.current = null; };
  }, [focusThreadId]);
  const query = experimental_useRpcKeyedQuery({ contract: assistantsRpc, method: 'handoffMenuEligibility', keys: threadIds });
  return {
    allowed: (id: string) => !query.isLoading && !query.isFetching && !query.error && query.data?.[id] === true,
    focused, focusThreadId, label: t(locale, 'handoffToPal'),
  };
}

export function useMessageHandoffData({ threadId }: { threadId: string }) {
  const locale = useCurrentLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'handoffEligibility',
    input: handoffEligibilityInput([threadId]) });
  const allowed = handoffSourceAllowed(threadId, query);
  const label = t(locale, 'handoffToPal');
  return useMemo(() => ({ allowed, label }), [allowed, label]);
}

export function useAssistantsBadge() {
  const { data, stale } = useAttentionSummary();
  return attentionBadge(data, stale, useCurrentLocale());
}

function panelHref(pluginId: string, subPath?: string) {
  const base = '/plugins/' + encodeURIComponent(pluginId) + '/pals';
  return subPath ? base + '/' + subPath.split('/').map(encodeURIComponent).join('/') : base;
}

export function usePalsPageTitle({ subPath }: PluginNavPanelProps): ExperimentalPageTitle | null {
  const locale = useCurrentLocale();
  const pluginId = experimental_usePluginId();
  const route = assistantRoute(subPath);
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const root = { label: 'Pals', to: panelHref(pluginId, 'today') };
  const title = (label: string, path?: string): ExperimentalPageTitle => ({
    breadcrumbs: path ? [root, { label, to: panelHref(pluginId, path) }] : [root, { label }],
    windowTitle: 'Pals › ' + label,
  });
  if (route.kind === 'today' || route.kind === 'root') return title(t(locale, 'today'), 'today');
  if (route.kind === 'decisions') return title(t(locale, 'decisionJournal'), 'decisions');
  if (route.kind === 'new') return title(t(locale, 'templates'), 'new');
  if (route.kind === 'new-builder') return title(t(locale, 'newPal'), 'new');
  if (route.kind === 'template') return title(t(locale, 'templates'), 'new');
  if (route.kind === 'inbox' && !route.id) return title(t(locale, 'inbox'), 'inbox');
  if (route.kind === 'item' || route.kind === 'item-work') {
    const label = route.kind === 'item' ? t(locale, 'inboxItem') : t(locale, 'workThread');
    return {
      breadcrumbs: [root, { label: t(locale, 'inbox'), to: panelHref(pluginId, 'inbox') }, { label }],
      windowTitle: 'Pals › ' + t(locale, 'inbox') + ' › ' + label,
    };
  }
  const profileId = route.kind === 'profile' ? route.id : route.kind === 'inbox' ? route.id : undefined;
  if (!profileId) return title(t(locale, 'today'), 'today');
  const profile = list.data?.find(row => row.id === profileId);
  const name = profile?.name ?? profileId;
  const pal = { label: name, to: panelHref(pluginId, profileId) };
  const section = route.kind === 'inbox' ? 'inbox' : route.kind === 'profile' ? route.view : 'chat';
  const sectionKey = section === 'routines' ? 'routines' : section === 'memory' ? 'memory' : section === 'edit' ? 'settings' : section === 'inbox' ? 'inbox' : '';
  if (!sectionKey) return { breadcrumbs: [root, pal], windowTitle: 'Pals › ' + name };
  const label = t(locale, sectionKey);
  const sectionPath = sectionKey === 'inbox' ? profileId + '/inbox' : sectionKey === 'settings' ? profileId + '/edit' : profileId + '/' + sectionKey;
  return {
    breadcrumbs: [root, pal, { label, to: panelHref(pluginId, sectionPath) }],
    windowTitle: 'Pals › ' + name + ' › ' + label,
  };
}
