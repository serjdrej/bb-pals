import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { recordDecision } from '../decision-log.ts';
import * as i18n from '../i18n.ts';
import * as rpc from '../rpc.ts';
import { assistantsRpc, efficiencySummary } from '../rpc.ts';
import * as uiLogic from '../ui-logic.ts';
import {
  assistantRoute, bulkCloseEnabled, compactPanel, displayTimezone, freezeBulkItems, inboxFilterOf, inboxOtherOpen, inboxPath,
  l1OnlyTeam, lastOutcomeLabel, lastTickLabel, pauseAckInput, routinePath, routineTimeLabel, schedulePauseKind, sidebarPauseState,
  uniqueHealthCounts,
} from '../ui-logic.ts';
import { assistantId, profileInput } from './fixtures.mjs';
import { harness } from './server-fixture.mjs';

const req = createRequire(process.cwd() + '/package.json');
const ts = req('typescript');
const React = req('react');
const { renderToStaticMarkup } = req('react-dom/server');
const routineA = 'routine_' + 'a'.repeat(32);
const routineB = 'routine_' + 'b'.repeat(32);
const wrap = ({ children }) => children ?? null;
const locale = {
  useLocale: () => ({
    locale: 'en',
    t: (key, params) => params ? key + ':' + JSON.stringify(params) : key,
    rpcMessage: result => result?.code ?? 'error',
  }),
};

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function load(file, mocks) {
  const source = readFileSync(file, 'utf8');
  const js = ts.transpileModule(source, { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  const exports = {};
  new Function('require', 'exports', js)(name => Object.hasOwn(mocks, name) ? mocks[name] : req(name), exports);
  return exports;
}

function markup(Component, props, mocks) {
  return renderToStaticMarkup(React.createElement(Component, props));
}

function mount(file, name, mocks) {
  const slots = [], effects = [], sent = [], queries = [];
  let idx = 0;
  const hooks = {
    useState(initial) {
      const i = idx++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial) { const i = idx++; return slots[i] ??= { current: initial }; },
    useEffect(effect, deps) {
      const i = idx++;
      if (!slots[i] || !deps || !deps.every((value, j) => Object.is(value, slots[i][j]))) effects.push(effect);
      slots[i] = deps ?? [];
    },
    useLayoutEffect(effect, deps) { hooks.useEffect(effect, deps); },
    useMemo(factory) { return factory(); },
    useCallback(fn) { return fn; },
    useId: () => 'id',
    useSyncExternalStore(_subscribe, get) { return get(); },
  };
  const loaded = load(file, { react: hooks, ...mocks });
  function render(props = {}) {
    idx = 0;
    const nodes = [];
    function walk(node) {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node?.props) { nodes.push(node); walk(node.props.children); }
    }
    function expand(node) {
      if (Array.isArray(node)) return node.map(expand);
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') return expand(node.type(node.props ?? {}));
      if (node.props?.children !== undefined) return { ...node, props: { ...node.props, children: expand(node.props.children) } };
      return node;
    }
    walk(expand(loaded[name](props)));
    effects.splice(0).forEach(effect => effect());
    return {
      nodes,
      find(predicate) { return nodes.find(predicate); },
      text() { return JSON.stringify(nodes.map(node => node.props)); },
    };
  }
  return { sent, queries, render, loaded };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

const pauseSnapshot = {
  paused: false, revision: 3, epoch: 1, pausedAt: null, activeAutonomousCount: 2,
  routines: [], activeCountUnavailable: false, pendingStopFailures: [], stopFailuresRevision: 4,
};

test('S2-1 sidebar pause states stay honest and helpers keep unique health counts', () => {
  assert.deepEqual(sidebarPauseState({}), { kind: 'checking', pending: 0, paused: false });
  assert.deepEqual(sidebarPauseState({ error: new Error('offline') }), { kind: 'unknown', pending: 0, paused: false });
  assert.equal(sidebarPauseState({ data: { ok: true, data: { ...pauseSnapshot, paused: false } } }).kind, 'active');
  assert.equal(sidebarPauseState({ data: { ok: true, data: { ...pauseSnapshot, paused: true, pendingStopFailures: [{ threadId: 't' }] } } }).pending, 1);
  assert.equal(pauseAckInput({ epoch: 1, revision: 3 }), undefined);
  assert.deepEqual(pauseAckInput(pauseSnapshot), { epoch: 1, expectedRevision: 3, expectedStopFailuresRevision: 4 });
  assert.equal(compactPanel(0), false);
  assert.equal(compactPanel(320), true);
  assert.equal(compactPanel(430), true);
  assert.equal(compactPanel(431), false);
  const checks = [
    { routineId: routineA, configAligned: 'conflict', localEnabled: false, externalEnabled: true },
    { routineId: routineA, configAligned: 'conflict', localEnabled: false, externalEnabled: true },
    { routineId: routineB, configAligned: 'unchecked', localEnabled: true, externalEnabled: true },
  ];
  assert.deepEqual(uniqueHealthCounts(undefined), undefined);
  assert.deepEqual(uniqueHealthCounts(checks), { conflict: 1, paused: 1, unchecked: 1, unavailable: 0, overlap: true });
  assert.equal(uniqueHealthCounts(checks, true).paused, 2);
  assert.equal(schedulePauseKind({ localEnabled: false, externalEnabled: true }, false), 'local');
  assert.equal(schedulePauseKind({ localEnabled: true, externalEnabled: false }, false), 'external');
  assert.equal(schedulePauseKind({ localEnabled: true, externalEnabled: true }, true), 'global');
  assert.equal(lastTickLabel('quiet', 'en'), 'No changes');
  assert.equal(lastTickLabel('stale', 'en'), 'Stale data');
  assert.equal(lastTickLabel(null, 'en'), 'No data');
  assert.equal(lastOutcomeLabel('succeeded', 'en'), 'Completed');
  assert.match(displayTimezone('en'), /\S/);
  assert.match(routineTimeLabel({ nextRunAt: Date.parse('2026-12-24T10:00:00Z'), scheduleState: 'scheduled' }, Date.parse('2026-12-24T09:00:00Z'), 'en'), /·/);
  assert.equal(inboxOtherOpen({ open: 5, urgent: 2 }), 3);
  assert.equal(l1OnlyTeam([{ effectiveLevel: 'L1' }], []), true);
  assert.equal(l1OnlyTeam([{ effectiveLevel: 'L1' }], [{ approvalId: 'a' }]), false);
  assert.equal(l1OnlyTeam([{ effectiveLevel: 'L3' }], []), false);
});

test('S2-1 PalsSidebar renders checking, unknown, active and paused without a false green state', () => {
  let pause = { data: undefined, error: undefined, isFetching: true, refetch: async () => {} };
  const exports = load('components/PalsSidebar.tsx', {
    '@get-bb/plugin-sdk/app': {
      experimental_useCommandShortcut: () => null,
      experimental_useRpcQuery: ({ method }) => method === 'pauseGet' ? pause : { data: [], error: undefined, refetch: async () => {}, isFetching: false },
      experimental_useSidebarThreads: () => ({ threads: [] }),
      useBbNavigate: () => ({ toPluginPanel() {} }),
    },
    '../rpc.ts': { assistantsRpc },
    '../ui-logic.ts': uiLogic,
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 0, urgent: 0 } }), useAttentionSummary: () => ({ data: undefined }) },
    '../today-view-store.ts': { requestPauseConfirm() {} },
    './LocaleContext.tsx': locale,
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, StatusGlyph: () => null },
  });
  const render = () => markup(exports.PalsSidebar, { subPath: 'today' });
  const checking = render();
  assert.match(checking, /pauseChecking/);
  assert.doesNotMatch(checking, /pals-sidebar-autonomy-dot/);
  pause = { data: { ok: false, code: 'UNAVAILABLE' }, error: undefined, isFetching: false, refetch: async () => {} };
  const unknown = render();
  assert.match(unknown, /pauseStatusUnknown/);
  assert.match(unknown, /retry/);
  assert.doesNotMatch(unknown, /pals-sidebar-autonomy-dot/);
  pause = { data: { ok: true, data: { ...pauseSnapshot, paused: false } }, error: undefined, isFetching: false, refetch: async () => {} };
  const active = render();
  assert.match(active, /autonomyActive/);
  assert.match(active, /pals-sidebar-autonomy-dot/);
  pause = { data: { ok: true, data: { ...pauseSnapshot, paused: true, pendingStopFailures: [{ threadId: 'thr_x' }] } },
    error: undefined, isFetching: false, refetch: async () => {} };
  const paused = render();
  assert.match(paused, /emergencyPauseOn/);
  assert.match(paused, /pals-sidebar-autonomy-dot/);
  assert.match(paused, /pausePendingFailures/);
});

test('S2-1 pause pill never shows a fabricated zero and retries stop only while paused', async () => {
  let data = { ...pauseSnapshot, activeCountUnavailable: true, activeAutonomousCount: 0 };
  const ui = mount('components/EmergencyPausePill.tsx', 'EmergencyPausePill', {
    '@get-bb/plugin-sdk/app': {
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return { ok: true, data: { stopFailures: [] } }; } }),
      useBbNavigate: () => ({ toPluginPanel() {} }),
      experimental_useRpcQuery: () => ({ data: { ok: true, data }, refetch: async () => {}, isFetching: false }),
    },
    '../rpc.ts': { assistantsRpc },
    '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false },
    './LocaleContext.tsx': locale,
    './PanelUi.tsx': { PanelIcon: () => null },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const unavailable = ui.render();
  assert.match(unavailable.text(), /activeCountUnavailable/);
  assert.doesNotMatch(unavailable.text(), /\(0\)/);
  assert.match(unavailable.text(), /stopAttemptHint/);
  data = { ...pauseSnapshot, paused: true, pendingStopFailures: [{ threadId: 'thr_x' }],
    routines: [{ routineId: routineA, wasEnabled: true, resumedAt: null }] };
  const paused = ui.render();
  assert.match(paused.text(), /newLaunchesPaused/);
  assert.match(paused.text(), /unconfirmedThreadStops/);
  assert.match(paused.text(), /pausedRoutinesWaiting/);
  paused.find(node => node.props.children === 'retryStop').props.onClick();
  await flush();
  assert.equal(ui.sent[0].method, 'pauseSet');
  assert.equal(ui.sent[0].input.stopRunning, true);
  assert.equal(ui.sent[0].input.paused, true);
  data = { ...pauseSnapshot, paused: false, pendingStopFailures: [{ threadId: 'thr_x' }] };
  const lifted = ui.render();
  assert.equal(lifted.find(node => node.props.children === 'retryStop'), undefined);
  lifted.find(node => node.props.children === 'ackStopFailures').props.onClick();
  await flush();
  const ack = ui.sent.find(item => item.method === 'pauseAckStopFailures');
  assert.deepEqual(ack.input, { epoch: 1, expectedRevision: 3, expectedStopFailuresRevision: 4 });
});

test('S2-1 Today keeps operational blocks above the catalog and hides empty L3 tiles', () => {
  const snapshot = {
    asOf: Date.parse('2026-12-24T10:00:00Z'),
    pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] },
    approvals: [],
    urgent: { items: [], trips: [] },
    activeWork: [],
    recentResults: [],
    routinesHealth: { healthyCount: 1, uncheckedCount: 0, checkedAt: 1, issues: [
      { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch', problem: 'failed' },
    ] },
    team: [{ assistantId, effectiveLevel: 'L1', tripped: false }],
    upcomingRoutines: [],
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1 },
  };
  const exports = load('components/TodayPanel.tsx', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => ({
        data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'efficiencyGet' ? {
          windowDays: 7, since: 1, until: 2, launches: { allowed: 0, deferred: 0, rejected: 0 },
          workOutcomes: { done: 0, blocked: 0, failed: 0, settled: 0, needs_input: 0, needs_decision: 0 },
          approvals: { approved: 0, denied: 0, expired: 0 }, egress: { allowed: 0, rejected: 0, loops: 0 },
          watchEvents: 0, topPals: [], retentionDays: 30, windowTruncated: false,
          approvalOutcomes: { executed: 0, failed: 0, uncertain: 0, awaiting: 0 },
        } : undefined },
        refetch: async () => {}, isFetching: false, error: undefined,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc },
    '../i18n.ts': i18n,
    '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      dismissDecidedApproval() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['pulse', () => {}],
    },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 4, urgent: 1 }, error: false, refetch: async () => {} }) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': { ActionApprovalCard: wrap, ActionApprovalTarget: () => null },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': { EmergencyPauseBar: () => React.createElement('section', { 'data-block': 'pause' }) },
    './TodayTeam.tsx': { TodayTeam: () => React.createElement('section', { 'data-block': 'team' }, 'team') },
    './TodaySchedule.tsx': { TodaySchedule: () => React.createElement('section', { 'data-block': 'schedule' }, 'upcomingRuns') },
    './PanelUi.tsx': { PanelLink: ({ children, subPath }) => React.createElement('a', { href: subPath }, children) },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async () => undefined }) },
  });
  const html = markup(exports.TodayPanel, {
    profiles: [{ id: assistantId, name: 'Pal', archived: false, threadId: 'thr_root' }],
    statusOf: () => ({ label: 'ok', accessible: 'ok' }), inboxStale: false, retryInbox() {},
    listLoading: false, listError: false, retryList() {}, onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  });
  const order = ['needsAttention', 'upcomingRuns', 'inProgress', 'recentResults', 'team'].map(token => html.indexOf(token));
  assert.ok(order.every((value, index) => value >= 0 && (index === 0 || value > order[index - 1])), html);
  assert.match(html, /allOpenInbox/);
  assert.match(html, /urgentInbox/);
  assert.match(html, /otherOpenInbox/);
  assert.match(html, /inbox\/open\/event/);
  assert.doesNotMatch(html, /l3Approvals/);
});

test('S2-1 efficiencyGet keeps the adcb890 summary and detail never treats failed approvals as executed', async t => {
  const h = harness(t, { legacy: true });
  await h.call('save', profileInput);
  const approvalId = randomUUID();
  const decisionId = recordDecision(h.db, { epoch: 0, assistantId, level: 'L3', action: 'approval', policy: 'test',
    outcome: 'pending', reason: 'test', threadId: 'thr_wave2', metadata: {} }, Date.now());
  h.db.prepare(`INSERT INTO assistant_approvals(id,decision_id,assistant_id,thread_id,kind,title,payload_json,
    payload_hash,nonce,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    approvalId, decisionId, assistantId, 'thr_wave2', 'file_edit', 'title', '{"kind":"file_edit","title":"title","plan":["x"],"risk":"x"}',
    'hash-' + approvalId, randomUUID(), 'failed', Date.now() + 1000, Date.now());
  const legacy = unwrap(await h.call('efficiencyGet', {}));
  assert.equal(efficiencySummary.safeParse(legacy).success, true);
  assert.equal('retentionDays' in legacy, false);
  assert.equal(legacy.approvals.approved, 1);
  const detail = unwrap(await h.call('efficiencyGet', { detail: true }));
  assert.equal(detail.approvalOutcomes.executed, 0);
  assert.equal(detail.approvalOutcomes.failed, 1);
  assert.equal(typeof detail.retentionDays, 'number');
  assert.equal(assistantsRpc.efficiencyGet.input.safeParse({ detail: true }).success, true);
});

test('S2-2 routine routes select the exact id and missing routines stay unavailable', () => {
  assert.equal(routinePath(assistantId, routineA), assistantId + '/routines/' + routineA);
  assert.deepEqual(assistantRoute(assistantId + '/routines/' + routineA),
    { kind: 'profile', id: assistantId, view: 'routines', routineId: routineA });
  assert.deepEqual(assistantRoute(assistantId + '/routines/' + routineB),
    { kind: 'profile', id: assistantId, view: 'routines', routineId: routineB });
  assert.deepEqual(assistantRoute(assistantId + '/watch'), { kind: 'profile', id: assistantId, view: 'routines' });
  assert.deepEqual(assistantRoute('inbox/open/event'), { kind: 'inbox', status: 'open', filter: 'event' });
  assert.equal(inboxPath('open', undefined, 'event'), 'inbox/open/event');
  assert.equal(inboxFilterOf(assistantRoute('inbox/open/work_result')), 'work_result');
  assert.deepEqual(assistantRoute('inbox/open'), { kind: 'missing' });
});

function routineRow(id, name = 'Same name') {
  return {
    assistantId, routineId: id, projectId: 'proj_test', automationId: 'auto_' + id.slice(-4),
    kind: 'ritual', revision: 2, state: 'ready', health: 'CONFLICT', pendingRequestId: null,
    spec: { kind: 'ritual', projectId: 'proj_test', name, enabled: true, prompt: 'Saved prompt',
      trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' } },
    automation: { name: 'External name', enabled: false, trigger: { triggerType: 'schedule', cron: '0 10 * * *', timezone: 'UTC' },
      nextRunAt: 1, lastRunStatus: 'succeeded', lastError: null },
    actions: ['sync', 'detach', 'update'],
    check: {
      routineId: id, hasSchedule: true, localEnabled: true, externalEnabled: false, configAligned: 'conflict',
      checkedAt: 10, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'quiet',
      externalVersion: 'ver-1', changedFields: ['name', 'trigger', 'enabled'], executionDrift: true,
      externalPrompt: 'Active prompt',
    },
  };
}

test('S2-2 RoutinesPanel deep-link, Saved vs Active diff and confirmed reconcile payloads', async () => {
  const rows = [routineRow(routineA), routineRow(routineB)];
  const profile = { id: assistantId, name: 'Pal', archived: false, threadId: 'thr_root' };
  const ui = mount('components/RoutinesPanel.tsx', 'RoutinesPanel', {
    './LocaleContext.tsx': locale,
    './VoiceInputTextarea.tsx': { VoiceInputGuardProvider: wrap, VoiceInputTextarea: wrap },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => {
        ui.queries.push({ method, input });
        if (method === 'routineList') return { data: { ok: true, data: rows }, refetch: async () => {}, isFetching: false };
        if (method === 'routineGet') return { data: { ok: true, data: rows.find(row => row.routineId === input.routineId) }, refetch: async () => {}, isFetching: false };
        if (method === 'catalog') return { data: { projects: [], personalProjectId: null }, refetch: async () => {}, isFetching: false };
        if (method === 'routineSeedList') return { data: { ok: true, data: [] }, refetch: async () => {}, isFetching: false };
        return { data: { ok: true, data: { runs: [], nextCursor: null } }, refetch: async () => {}, isFetching: false };
      },
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return { ok: true, data: rows[0] }; } }),
    },
    '../rpc.ts': rpc,
    '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: ({ open, children }) => open ? children : null, DialogContent: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useVisiblePolling() {} },
    './RoutineRunWidgets.tsx': { AutomationLink: () => React.createElement('a', null, 'automation'), DryRunReport: () => null, RunTable: () => null },
    './WatchTargets.tsx': { WatchTargetEditor: () => null },
    './RoutineSeedFields.tsx': { RoutineSeedFields: () => null, seedKindKeys: { ritual: 'ritual', watcher: 'watcher' }, seedScheduleLabel: () => '' },
    './TimezoneSelect.tsx': { TimezoneSelect: () => null, browserTimezone: 'UTC' },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: ({ mobileTitle, children }) => React.createElement('div', { 'data-mobile-title': mobileTitle }, children), PopoverTrigger: wrap },
  });
  const selected = ui.render({ profile, routineId: routineB, onOpenRoot() {}, onBackToList() {} });
  assert.match(selected.text(), new RegExp(routineB));
  assert.doesNotMatch(selected.text(), new RegExp(routineA));
  assert.match(selected.text(), /savedInPals/);
  assert.match(selected.text(), /activeInAutomations/);
  assert.match(selected.text(), /executionDriftSeparate/);
  assert.match(selected.text(), /moreActions/);
  assert.doesNotMatch(selected.text(), /"Options"/);
  assert.equal(selected.find(node => node.props.children === 'unlink'), undefined);
  selected.find(node => node.props.children === 'useAutomationsValue').props.onClick();
  const confirming = ui.render({ profile, routineId: routineB, onOpenRoot() {}, onBackToList() {} });
  confirming.find(node => node.props.children === 'confirm').props.onClick();
  await flush();
  const reconcile = ui.sent.find(item => item.method === 'routineReconcile');
  assert.equal(reconcile.input.action, 'accept_external');
  assert.equal(reconcile.input.field, 'name');
  assert.equal(reconcile.input.expectedExternalVersion, 'ver-1');
  assert.equal(reconcile.input.confirm, true);
  assert.equal(reconcile.input.assistantId, assistantId);
  assert.equal(reconcile.input.routineId, routineB);
  const missing = ui.render({ profile, routineId: 'routine_' + 'c'.repeat(32), onOpenRoot() {}, onBackToList() {} });
  assert.match(missing.text(), /routineUnavailable/);
  assert.doesNotMatch(missing.text(), /savedInPals/);
});

test('S2-3 inbox bulk close, kind filter and approval outcome tracking', async () => {
  const items = [
    { id: 'item_open', assistantId, status: 'open', importance: 'normal', revision: 2, kind: 'event', title: 'Release',
      evidence: 'v2', source: 'watch', sourceRef: { kind: 'github', repo: 'get-bb/bb', url: 'https://github.com/get-bb/bb' },
      createdAt: 1, snoozedUntil: null, workThreadId: null, workOutcome: null, recommendation: null },
    { id: 'item_urgent', assistantId, status: 'open', importance: 'urgent', revision: 1, kind: 'event', title: 'Urgent',
      evidence: 'now', source: 'watch', sourceRef: { kind: 'chat' }, createdAt: 2, snoozedUntil: null,
      workThreadId: null, workOutcome: null, recommendation: null },
  ];
  assert.equal(bulkCloseEnabled({ status: 'open', search: '', countsError: false, counts: { open: 2 }, page: { items }, nonUrgentCount: 1 }), true);
  assert.equal(bulkCloseEnabled({ status: 'open', search: 'q', countsError: false, counts: { open: 2 }, page: { items }, nonUrgentCount: 1 }), false);
  assert.equal(bulkCloseEnabled({ status: 'open', search: '', countsError: true, counts: { open: 2 }, page: { items }, nonUrgentCount: 1 }), false);
  assert.deepEqual(freezeBulkItems(items), [{ itemId: 'item_open', expectedRevision: 2 }]);

  let bulkResult = { ok: false, code: 'SELECTION_MISMATCH' };
  const ui = mount('components/InboxPanel.tsx', 'InboxPanel', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => {
        ui.queries.push({ method, input });
        return { data: { ok: true, data: { items, nextCursor: null } }, refetch: async () => {}, isFetching: false, error: undefined };
      },
      UrlLink: wrap, useBbNavigate: () => ({ experimental_threadHref: () => null, toThread() {} }),
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return bulkResult; } }),
    },
    '../rpc.ts': { assistantsRpc },
    '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': {
      Dialog: ({ open, children }) => open ? children : null,
      DialogContent: ({ children, onOpenAutoFocus }) => { onOpenAutoFocus?.({ preventDefault() {} }); return children; },
      DialogTitle: wrap,
    },
    '../use-visible-polling.ts': { useInboxWakeup() {}, useVisiblePolling() {} },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: wrap },
    './WorkResult.tsx': { WorkOutcome: () => null, WorkPrChip: () => null, WorkResultDetails: () => null },
  });
  const props = {
    status: 'open', kind: 'event', profiles: [{ id: assistantId, name: 'Pal' }], threads: new Map(), now: 10,
    onItem() {}, onWork() {}, countsError: false, counts: { open: 2, urgent: 1 }, retryCounts: async () => {},
    onStatus() {}, onPage() {},
  };
  const page = ui.render(props);
  assert.equal(ui.queries.find(query => query.method === 'inboxList').input.kind, 'event');
  assert.match(page.text(), /closeNotification/);
  assert.match(page.text(), /outcomeUnconfirmed/);
  page.find(node => node.props.children === 'closeNonUrgentOnPage').props.onClick();
  const dialog = ui.render(props);
  assert.ok(dialog.find(node => node.props.children === 'cancel'));
  dialog.find(node => node.props.children === 'confirm').props.onClick();
  await flush();
  const after = ui.render(props);
  assert.match(after.text(), /listChangedNothingClosed/);
  assert.deepEqual(ui.sent[0].input.items, [{ itemId: 'item_open', expectedRevision: 2 }]);

  const searching = mount('components/InboxPanel.tsx', 'InboxPanel', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: () => ({ data: { ok: true, data: { items, nextCursor: null } }, refetch: async () => {}, isFetching: false }),
      UrlLink: wrap, useBbNavigate: () => ({ experimental_threadHref: () => null, toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc }, '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: () => null, DialogContent: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useInboxWakeup() {}, useVisiblePolling() {} },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: wrap },
    './WorkResult.tsx': { WorkOutcome: () => null, WorkPrChip: () => null, WorkResultDetails: () => null },
  });
  const searched = searching.render({ ...props, initialSearch: 'needle' });
  assert.equal(searched.find(node => node.props.children === 'closeNonUrgentOnPage'), undefined);

  const today = load('components/TodayPanel.tsx', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => ({
        data: { ok: true, data: method === 'approvalGet' ? {
          approvalId: input.approvalId, title: 'Ship', status: 'executing', threadId: 'thr_wave2', execution: { message: 'running' },
        } : method === 'todayGet' ? {
          asOf: 1, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
          urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
          routinesHealth: { healthyCount: 0, uncheckedCount: 0, checkedAt: 1, issues: [] },
          team: [{ assistantId, effectiveLevel: 'L3', tripped: false }], upcomingRoutines: [],
          budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1 },
        } : null },
        refetch: async () => {}, isFetching: false,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      dismissDecidedApproval() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => ['appr_live'], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
    },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 0, urgent: 0 }, error: false, refetch: async () => {} }) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': { ActionApprovalCard: wrap, ActionApprovalTarget: () => null },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': { EmergencyPauseBar: () => null },
    './TodayTeam.tsx': { TodayTeam: () => null },
    './TodaySchedule.tsx': { TodaySchedule: () => null },
    './PanelUi.tsx': { PanelLink: wrap },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async () => undefined }) },
  });
  const follow = markup(today.TodayPanel, {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  });
  assert.match(follow, /executingApproval/);
  assert.match(follow, /appr_live|Ship/);
});

test('S2-3 compact header keeps Stop and More, and S2-4 docs stay within the release limits', () => {
  const exports = load('components/PalsHeader.tsx', {
    '@get-bb/plugin-sdk/app': {
      experimental_useCommandShortcut: () => null,
      experimental_useRpcQuery: () => ({ data: [], refetch: async () => {}, isFetching: false }),
      experimental_useSidebarThreads: () => ({ threads: [] }),
      useBbNavigate: () => ({ toPluginPanel() {} }),
    },
    '../rpc.ts': { assistantsRpc },
    '../ui-logic.ts': uiLogic,
    '../use-assistant-attention.ts': { useAttentionSummary: () => ({ data: undefined }) },
    '../today-view-store.ts': { setTodayView() {}, usePanelWidth: () => 390, useTodayView: () => ['studio', () => {}] },
    './LocaleContext.tsx': locale,
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPausePill.tsx': { EmergencyPausePill: () => React.createElement('button', { type: 'button' }, 'stop') },
    './InboxPanel.tsx': { InboxFilter: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: wrap, StatusGlyph: () => null },
    './GlobalSettingsPopover.tsx': { GlobalSettings: () => React.createElement('button', null, 'settings') },
    './ImportTemplateDialog.tsx': { ImportTemplateDialog: () => null },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const html = markup(exports.PalsHeaderContent, { subPath: 'today' });
  assert.match(html, /data-compact="true"/);
  assert.match(html, /more/);
  assert.match(html, /stop/);
  assert.doesNotMatch(html, /todayView/);
  assert.match(html, /newPal/);
  const overview = readFileSync('PLUGIN_OVERVIEW.md', 'utf8');
  assert.ok(overview.length <= 4000, String(overview.length));
  assert.match(overview, /1\.0\.2/);
  assert.match(overview, /20,000/);
  assert.match(overview, /7–365/);
  assert.match(overview, /direct child threads/);
  const popover = readFileSync('components/ui/popover.tsx', 'utf8');
  assert.doesNotMatch(popover, /"Options"/);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(pkg.version, '1.0.2');
  assert.equal(lock.version, '1.0.2');
  assert.equal(lock.packages[''].version, '1.0.2');
});
