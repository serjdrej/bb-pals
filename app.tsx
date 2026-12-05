import {
  definePluginApp, experimental_lazy, experimental_MESSAGE_ACTION_GROUPS, experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_ROW_GROUPS,
} from '@get-bb/plugin-sdk/app';
import { currentLocale } from './components/LocaleContext.tsx';
import { openHandoff } from './handoff-actions.ts';
import { assistantsThreadTabRef } from './handoff-target.ts';
import { t } from './i18n.ts';
import { approvalRendererId } from './rpc.ts';
import {
  useAssistantsBadge, useAssistantsTabVisible, useMessageHandoffData, usePalContextVisible, usePalRowMetadataData,
  usePalsPageTitle, useThreadHandoffData,
} from './shell-hooks.ts';
import { requestPauseConfirm, toggleTodayView } from './today-view-store.ts';
import { handoffMenuPanel, handoffMessageSource } from './ui-logic.ts';
import './panel.css';

const LazyPalsPanel = experimental_lazy(() => import('./components/surfaces/PalsPanelSurface.tsx'));
const LazyPalsSidebar = experimental_lazy(() => import('./components/surfaces/PalsSidebarSurface.tsx'));
const LazyPalsHeaderTitle = experimental_lazy(() => import('./components/surfaces/PalsHeaderSurface.tsx'));
const LazyPalsHeaderContent = experimental_lazy(() => import('./components/surfaces/PalsHeaderSurface.tsx')
  .then(module => ({ default: module.PalsHeaderContentSurface })));
const LazyPalsSettings = experimental_lazy(() => import('./components/surfaces/PalsSettingsSurface.tsx'));
const LazyPalsHomepage = experimental_lazy(() => import('./components/surfaces/PalsHomepageSurface.tsx'));
const LazyPalsApproval = experimental_lazy(() => import('./components/surfaces/PalsApprovalSurface.tsx'));
const LazyPalsThreadTab = experimental_lazy(() => import('./components/surfaces/PalsThreadTabSurface.tsx'));
const LazyPalsHandoff = experimental_lazy(() => import('./components/surfaces/PalsHandoffSurface.tsx'));
const LazyPalContextBanner = experimental_lazy(() => import('./components/surfaces/PalsThreadContextSurface.tsx'));
const LazyPalContextCardRow = experimental_lazy(() => import('./components/surfaces/PalsThreadContextSurface.tsx')
  .then(module => ({ default: module.PalContextCardRowSurface })));
const LazyPalThreadInfoRow = experimental_lazy(() => import('./components/surfaces/PalsThreadContextSurface.tsx')
  .then(module => ({ default: module.PalThreadInfoRowSurface })));
const LazyPalRowMetadata = experimental_lazy(() => import('./components/surfaces/PalsThreadContextSurface.tsx')
  .then(module => ({ default: module.PalRowMetadataSurface })));

export default definePluginApp(app => {
  app.slots.homepageSection({ id: 'pals-home', title: 'Pals', component: LazyPalsHomepage });
  app.slots.settingsSection({ id: 'pals-settings', title: 'Pals', description: t(currentLocale(), 'palsSettingsDescription'),
    component: LazyPalsSettings });
  app.slots.experimental_threadContextItem({
    id: 'pal-context', title: 'Pal', group: experimental_THREAD_INFO_ROW_GROUPS.thread, order: 20,
    banner: {
      useVisible: usePalContextVisible,
      summary: LazyPalContextBanner,
    },
    card: { row: LazyPalContextCardRow },
  });
  app.slots.experimental_threadInfoRow({
    id: 'pal-owner', group: experimental_THREAD_INFO_ROW_GROUPS.thread, order: 20,
    component: LazyPalThreadInfoRow,
  });
  app.slots.experimental_threadRowMetadata({
    id: 'pal-badge', order: 20, useData: usePalRowMetadataData,
    component: LazyPalRowMetadata,
  });
  app.slots.pendingInteraction({ id: approvalRendererId, component: LazyPalsApproval });
  app.slots.navPanel({
    id: 'pals', path: 'pals', title: 'Pals', icon: 'Bot',
    component: LazyPalsPanel,
    experimental_sidebar: LazyPalsSidebar,
    experimental_usePageTitle: usePalsPageTitle,
    experimental_useBadge: useAssistantsBadge,
    experimental_headerTitle: LazyPalsHeaderTitle,
    headerContent: LazyPalsHeaderContent,
  });
  app.slots.experimental_tab({ ...assistantsThreadTabRef, title: 'Pals', icon: 'Bot', layout: 'flush',
    component: LazyPalsThreadTab, useVisible: useAssistantsTabVisible });
  app.slots.experimental_appOverlay({ id: 'handoff', component: LazyPalsHandoff });

  app.commands.register({
    id: 'pals.open-today', title: 'Pals: Open Today', experimental_keyScope: 'pluginPage', defaultShortcut: { key: 't' },
    run: ({ navigate }) => navigate.toPluginPanel('pals', { subPath: 'today' }),
  });
  app.commands.register({
    id: 'pals.open-inbox', title: 'Pals: Open Inbox', experimental_keyScope: 'pluginPage', defaultShortcut: { key: 'i' },
    run: ({ navigate }) => navigate.toPluginPanel('pals', { subPath: 'inbox' }),
  });
  app.commands.register({
    id: 'pals.open-decisions', title: 'Pals: Open Decision Journal', experimental_keyScope: 'pluginPage', defaultShortcut: { key: 'd' },
    run: ({ navigate }) => navigate.toPluginPanel('pals', { subPath: 'decisions' }),
  });
  app.commands.register({
    id: 'pals.new-pal', title: 'Pals: Create new Pal', experimental_keyScope: 'pluginPage', defaultShortcut: { key: 'c' },
    run: ({ navigate }) => navigate.toPluginPanel('pals', { subPath: 'new' }),
  });
  app.commands.register({
    id: 'pals.toggle-view', title: 'Pals: Switch Studio / Pulse view', experimental_keyScope: 'pluginPage', defaultShortcut: { key: 'v' },
    run: ({ navigate }) => {
      toggleTodayView();
      navigate.toPluginPanel('pals', { subPath: 'today' });
    },
  });
  app.commands.register({
    id: 'pals.emergency-pause', title: 'Pals: Emergency Pause',
    run: ({ navigate }) => {
      requestPauseConfirm();
      navigate.toPluginPanel('pals', { subPath: 'today' });
    },
  });

  app.slots.messageAction({
    id: 'handoff-message', title: t('en', 'handoffToPal'), icon: 'Bot',
    experimental_group: experimental_MESSAGE_ACTION_GROUPS.compose,
    experimental_order: 40,
    experimental_placement: 'menu',
    experimental_useData: useMessageHandoffData,
    experimental_item(input) {
      if (!input.data?.allowed || !input.message.experimental_settled) return null;
      const draft = handoffMessageSource({ threadId: input.message.threadId, message: input.message });
      if (!draft) return null;
      return { label: input.data.label, icon: 'Bot', run({ confirm }) {
        openHandoff(draft.source, input.panel, draft.selectionTooLong);
        confirm();
      } };
    },
    experimental_selectionItem(input) {
      if (!input.data?.allowed || !input.message.experimental_settled) return null;
      const draft = handoffMessageSource({ threadId: input.message.threadId, message: input.message, selectedText: input.selection.text });
      if (!draft) return null;
      return { label: input.data.label, icon: 'Bot', run({ confirm }) {
        openHandoff(draft.source, input.panel, draft.selectionTooLong);
        confirm();
      } };
    },
  });
  app.slots.experimental_threadAction({
    id: 'handoff-thread', title: t('en', 'handoffToPal'), icon: 'Bot',
    group: experimental_THREAD_ACTION_GROUPS.open, placement: 'menu', useData: useThreadHandoffData,
    item(ctx) {
      const { thread, data } = ctx;
      if (!data?.allowed(thread.id)) return null;
      const capturedFocus = data.focusThreadId;
      return { label: data.label, icon: 'Bot', run() {
        openHandoff({ kind: 'thread', threadId: thread.id },
          handoffMenuPanel(ctx.panel, thread.id, capturedFocus, data.focused.current));
      } };
    },
  });
});
