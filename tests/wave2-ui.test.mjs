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
  aggregateCheckDepth, approvalTargetDetails, assistantRoute, bulkCloseEnabled, compactPanel, confirmCloseScopeText,
  displayTimezone, freezeBulkItems, inboxFilterOf, inboxOtherOpen, inboxPath, l1OnlyTeam, lastOutcomeLabel, lastTickLabel,
  pauseAckInput, profileBodyNav, routinePath, routineTimeLabel, schedulePauseKind, sidebarPauseState, uniqueHealthCounts,
  clusterScheduleMarkers, scheduleAxisInsetPct, scheduleMarkerPosition,
} from '../ui-logic.ts';
import { formatDay } from '../i18n.ts';
import { assistantId, profileInput } from './fixtures.mjs';
import { harness } from './server-fixture.mjs';

if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
if (typeof globalThis.HTMLElement === 'undefined') globalThis.HTMLElement = class HTMLElement {};
const nativeTimeout = globalThis.setTimeout.bind(globalThis);
globalThis.setTimeout = (fn, ms, ...args) => {
  const id = nativeTimeout(fn, ms, ...args);
  id?.unref?.();
  return id;
};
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
  const modules = typeof mocks === 'function' ? mocks(hooks) : mocks;
  const loaded = load(file, { react: hooks, ...modules });
  function render(props = {}, commit) {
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
    commit?.(nodes);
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
  assert.deepEqual(sidebarPauseState({
    data: { ok: true, data: { ...pauseSnapshot, paused: false, pendingStopFailures: [{ threadId: 't', code: 'failed' }] } },
    error: new Error('offline'),
  }), { kind: 'unknown', pending: 1, paused: false });
  assert.equal(sidebarPauseState({ data: { ok: true, data: { ...pauseSnapshot, paused: false } } }).kind, 'active');
  assert.equal(sidebarPauseState({ data: { ok: true, data: { ...pauseSnapshot, paused: true, pendingStopFailures: [{ threadId: 't' }] } } }).pending, 1);
  assert.equal(pauseAckInput({ epoch: 1, revision: 3 }), undefined);
  assert.deepEqual(pauseAckInput(pauseSnapshot), { epoch: 1, expectedRevision: 3, expectedStopFailuresRevision: 4 });
  assert.equal(compactPanel(0), false);
  assert.equal(compactPanel(320), true);
  assert.equal(compactPanel(430), true);
  assert.equal(compactPanel(540), true);
  assert.equal(compactPanel(541), false);
  assert.equal(profileBodyNav(720), true);
  assert.equal(profileBodyNav(721), true);
  assert.equal(profileBodyNav(1080), true);
  assert.equal(profileBodyNav(1081), false);
  assert.equal(lastTickLabel('changed', 'ru'), 'Есть изменения');
  assert.equal(lastTickLabel('changed', 'en'), 'Changes detected');
  assert.equal(aggregateCheckDepth([{ checkDepth: 'full' }, { checkDepth: 'none' }], 'en'), 'Partial check (1 of 2)');
  assert.equal(aggregateCheckDepth([{ checkDepth: 'none' }, { checkDepth: 'full' }], 'ru'), 'Частичная сверка (1 из 2)');
  assert.match(approvalTargetDetails({ kind: 'file_edit', title: 'Edit', plan: ['x'], risk: 'x', files: ['config/example.json', 'b.ts'] }, 'en'), /config\/example\.json/);
  assert.equal(approvalTargetDetails({ kind: 'command', title: 'Run', plan: ['x'], risk: 'x' }, 'en'), 'Target not specified');
  assert.equal(confirmCloseScopeText('ru', 1, 'Pal'), 'Закрыть 1 несрочную открытую карточку на этой странице для «Pal»?');
  assert.equal(confirmCloseScopeText('ru', 2, 'Pal'), 'Закрыть 2 несрочные открытые карточки на этой странице для «Pal»?');
  assert.equal(confirmCloseScopeText('ru', 5, 'Pal'), 'Закрыть 5 несрочных открытых карточек на этой странице для «Pal»?');
  assert.equal(confirmCloseScopeText('ru', 21, 'все помощники', true), 'Закрыть 21 несрочную открытую карточку на этой странице у всех помощников?');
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
  assert.equal(l1OnlyTeam(['L1'], []), true);
  assert.equal(l1OnlyTeam(['L0', 'L1'], []), true);
  assert.equal(l1OnlyTeam(['L1'], [{ approvalId: 'a' }]), false);
  assert.equal(l1OnlyTeam(['L3'], []), false);
  assert.equal(l1OnlyTeam(['L2'], []), false);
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
    '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false, usePanelWidth: () => 1200 },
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
  assert.match(paused.text(), /thr_x/);
  assert.match(paused.text(), /Stop failed/);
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
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
  };
  const exports = load('components/TodayPanel.tsx', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => ({
        data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'approvalList' ? { items: [], nextCursor: null } : method === 'efficiencyGet' ? {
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
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => false, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['pulse', () => {}],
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
  const order = ['needsAttention', 'upcomingRuns', 'today-team'].map(token => html.indexOf(token));
  assert.ok(order.every((value, index) => value >= 0 && (index === 0 || value > order[index - 1])), html);
  assert.match(html, /allOpenInbox/);
  assert.match(html, /urgentInbox/);
  assert.match(html, /otherOpenInbox/);
  assert.doesNotMatch(html, /today-progress|today-results|inbox\/open\/event/);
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
      DialogDescription: wrap, DialogTitle: wrap,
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
    '@/components/ui/dialog': { Dialog: () => null, DialogContent: wrap, DialogDescription: wrap, DialogTitle: wrap },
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
        } : method === 'approvalList' ? { items: [], nextCursor: null } : method === 'todayGet' ? {
          asOf: 1, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
          urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
          routinesHealth: { healthyCount: 0, uncheckedCount: 0, checkedAt: 1, issues: [] },
          team: [{ assistantId, effectiveLevel: 'L3', tripped: false }], upcomingRoutines: [],
          budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [{ level: 'L3' }] },
        } : null },
        refetch: async () => {}, isFetching: false,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => false, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => ['appr_live'], useDismissedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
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
    '../today-view-store.ts': { setTodayView() {}, usePanelWidth: () => 256, useTodayView: () => ['studio', () => {}] },
    './LocaleContext.tsx': locale,
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPausePill.tsx': { EmergencyPausePill: () => React.createElement('button', { type: 'button' }, 'stop') },
    './InboxFilter.tsx': { InboxFilter: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: ({ subPath, ...props }) => React.createElement('a', { href: subPath, ...props }), StatusGlyph: () => null },
    './GlobalSettingsPopover.tsx': { GlobalSettings: () => React.createElement('button', null, 'settings') },
    './ImportTemplateDialog.tsx': { ImportTemplateDialog: () => null },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const inbox = markup(exports.PalsHeaderTitle, { subPath: 'inbox' });
  assert.match(inbox, /<a href="today"[^>]*aria-label="backToToday"/);
  assert.match(inbox, /<strong class="pals-header-current" aria-current="page">inbox<\/strong>/);
  assert.doesNotMatch(markup(exports.PalsHeaderTitle, { subPath: 'today' }), /<a /);
  const html = markup(exports.PalsHeaderContent, { subPath: 'today' });
  assert.match(html, /data-compact="true"/);
  assert.match(html, /more/);
  assert.match(html, /stop/);
  assert.ok(html.indexOf('stop') < html.indexOf('more'), html);
  assert.doesNotMatch(html, /todayView/);
  assert.match(html, /newPal/);
  const overview = readFileSync('PLUGIN_OVERVIEW.md', 'utf8');
  assert.ok(overview.length <= 4000, String(overview.length));
  assert.match(overview, /1\.0\.3/);
  assert.match(overview, /20,000/);
  assert.match(overview, /7–365/);
  assert.match(overview, /direct child threads/);
  const popover = readFileSync('components/ui/popover.tsx', 'utf8');
  assert.doesNotMatch(popover, /"Options"/);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(pkg.version, '1.0.3');
  assert.equal(lock.version, '1.0.3');
  assert.equal(lock.packages[''].version, '1.0.3');
});

test('W2F layout, schedule facts, inbox return path and CSS order stay aligned', () => {
  const css = readFileSync('panel.css', 'utf8');
  assert.match(css, /\.assistants-panel \{\s*display: flex;\s*flex-direction: column;/);
  assert.equal(css.includes('order: -1'), false);
  assert.match(css, /\.pals-header-content\[data-compact="true"\] \.pals-header-more/);
  const panel = readFileSync('components/PalsPanel.tsx', 'utf8');
  assert.equal(panel.includes("inboxPath(route.status, selectedId, inboxFilterOf(route))"), true);
  assert.equal(inboxPath('open', assistantId, 'event'), assistantId + '/inbox/open/event');
  const schedule = load('components/TodaySchedule.tsx', {
    '../today-view-store.ts': { peekTodayReturn: () => undefined },
    './LocaleContext.tsx': locale,
    '../i18n.ts': i18n,
    '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelLink: ({ children, ...props }) => React.createElement('a', props, children) },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const asOf = Date.parse('2026-12-24T10:00:00Z');
  const data = {
    asOf, pause: { ...pauseSnapshot, paused: true, unresumedCount: 0, routines: [] },
    upcomingRoutines: [
      { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch A', nextRunAt: asOf + 3_600_000, scheduleState: 'scheduled', problem: 'paused' },
      { assistantId, assistantName: 'Pal', routineId: routineB, name: 'Watch B', nextRunAt: asOf + 7_200_000, scheduleState: 'scheduled', problem: null },
    ],
    routinesHealth: {
      healthyCount: 1, uncheckedCount: 0, checkedAt: asOf, issues: [],
      checks: [
        { routineId: routineA, hasSchedule: true, localEnabled: true, externalEnabled: true, configAligned: 'conflict',
          checkedAt: asOf, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'changed' },
        { routineId: routineB, hasSchedule: true, localEnabled: true, externalEnabled: true, configAligned: 'healthy',
          checkedAt: asOf, checkDepth: 'none', lastOutcome: 'failed', lastTick: 'quiet' },
      ],
    },
  };
  const html = markup(schedule.TodaySchedule, { data, pulse: true, onOpen() {}, check() {}, busy: false });
  assert.match(html, /<time /);
  assert.match(html, /globalPause/);
  assert.match(html, /configConflict/);
  assert.match(html, /configConflict · globalPause/);
  assert.match(html, new RegExp(formatDay('en', asOf + 3_600_000).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, /Partial check \(1 of 2\)/);
  assert.match(html, /Changes detected/);
  assert.doesNotMatch(html, /latestOutcome/);
  const origins = [...html.matchAll(/data-today-origin="([^"]+)"/g)].map(match => match[1]);
  assert.doesNotMatch(html, /today-legend|legend:/);
  assert.ok(origins.includes('run:' + routineA));
  assert.ok(origins.includes('cluster:' + routineA));
  assert.equal(new Set(origins).size, origins.length);
});

test('W2F reconcile freezes the opened version, hides prompt on read failure and confirms Sync once', async () => {
  const rows = [routineRow(routineA), routineRow(routineB)];
  const profile = { id: assistantId, name: 'Pal', archived: false, threadId: 'thr_root' };
  let detail = { ok: true, data: rows[1] };
  const ui = mount('components/RoutinesPanel.tsx', 'RoutinesPanel', {
    './LocaleContext.tsx': locale,
    './VoiceInputTextarea.tsx': { VoiceInputGuardProvider: wrap, VoiceInputTextarea: wrap },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => {
        if (method === 'routineList') return { data: { ok: true, data: rows }, refetch: async () => {}, isFetching: false };
        if (method === 'routineGet') return { data: detail, refetch: async () => {}, isFetching: false };
        if (method === 'catalog') return { data: { projects: [], personalProjectId: null }, refetch: async () => {}, isFetching: false };
        if (method === 'routineSeedList') return { data: { ok: true, data: [] }, refetch: async () => {}, isFetching: false };
        return { data: { ok: true, data: { runs: [], nextCursor: null } }, refetch: async () => {}, isFetching: false };
      },
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return { ok: true, data: rows[1] }; } }),
    },
    '../rpc.ts': rpc,
    '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: ({ open, children }) => open ? children : null, DialogContent: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useVisiblePolling() {} },
    './RoutineRunWidgets.tsx': { AutomationLink: () => React.createElement('a', null, 'automation'), DryRunReport: () => null, RunTable: () => null },
    './WatchTargets.tsx': { WatchTargetEditor: () => null },
    './RoutineSeedFields.tsx': { RoutineSeedFields: () => null, seedKindKeys: { ritual: 'ritual', watcher: 'watcher' }, seedScheduleLabel: () => '' },
    './TimezoneSelect.tsx': { TimezoneSelect: () => null, browserTimezone: 'UTC' },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const props = { profile, routineId: routineB, onOpenRoot() {}, onBackToList() {} };
  ui.render(props).find(node => node.props.children === 'useAutomationsValue').props.onClick();
  const opened = ui.render(props);
  assert.match(opened.text(), /Active prompt/);
  rows[1] = { ...rows[1], revision: 3, check: { ...rows[1].check, externalVersion: 'ver-2', externalPrompt: 'Newer prompt' } };
  detail = { ok: true, data: rows[1] };
  ui.render(props);
  const stale = ui.render(props);
  stale.find(node => node.props.children === 'confirm')?.props.onClick();
  await flush();
  assert.equal(ui.sent.filter(item => item.method === 'routineReconcile').length, 0);
  assert.match(stale.text() + ui.render(props).text(), /reconcileDraftStale/);

  rows[1] = routineRow(routineB);
  detail = { ok: true, data: rows[1] };
  ui.render(props).find(node => node.props.children === 'restorePalsValue').props.onClick();
  ui.render(props);
  detail = { ok: false, code: 'UNAVAILABLE' };
  ui.render(props);
  const failed = ui.render(props);
  assert.doesNotMatch(failed.text(), /Active prompt/);
  failed.find(node => node.props.children === 'confirm')?.props.onClick();
  await flush();
  assert.equal(ui.sent.filter(item => item.method === 'routineReconcile').length, 0);

  detail = { ok: true, data: rows[1] };
  ui.render(props).find(node => node.props.children === 'syncExecution').props.onClick();
  const syncOpen = ui.render(props);
  assert.equal(ui.sent.filter(item => item.method === 'routineSyncExecution').length, 0);
  syncOpen.find(node => node.props.children === 'confirm').props.onClick();
  await flush();
  assert.equal(ui.sent.filter(item => item.method === 'routineSyncExecution').length, 1);
  assert.equal(ui.sent.find(item => item.method === 'routineSyncExecution').input.expectedRevision, 2);
});

test('W2F Today ignores a stale health override and recovers approvals from approvalList', async () => {
  let snapshot = {
    asOf: 20, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
    urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
    routinesHealth: { healthyCount: 1, uncheckedCount: 0, checkedAt: 10, issues: [
      { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch', problem: 'uncertain' },
    ], checks: [] },
    team: [], upcomingRoutines: [],
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
  };
  const ui = mount('components/TodayPanel.tsx', 'TodayPanel', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => ({
        data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'approvalList'
          ? { items: [{ approvalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }], nextCursor: null }
          : method === 'approvalGet' ? { approvalId: input.approvalId, title: 'Recovered', status: 'failed', threadId: 'thr_wave2', execution: { message: 'nope' } }
          : method === 'efficiencyGet' ? null : snapshot },
        refetch: async () => {}, isFetching: false, error: undefined,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async (method, input) => {
        ui.sent.push({ method, input });
        return { ok: true, data: { healthyCount: 4, uncheckedCount: 0, checkedAt: 20, issues: [
          { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch', problem: 'failed' },
        ], checks: [] } };
      } }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => false, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
    },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 2, urgent: 0 }, error: false, refetch: async () => {} }) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': { ActionApprovalCard: wrap, ActionApprovalTarget: () => null },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': { EmergencyPauseBar: () => null },
    './TodayTeam.tsx': { TodayTeam: () => null },
    './TodaySchedule.tsx': { TodaySchedule: ({ data, check }) => React.createElement('button', { type: 'button', onClick: check },
      'healthy:' + data.routinesHealth.healthyCount) },
    './PanelUi.tsx': { PanelLink: wrap },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async (_sig, send) => {
      const result = await send('req');
      return result?.ok ? result.data : undefined;
    } }) },
  });
  const props = {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  };
  const first = ui.render(props);
  assert.match(first.text(), /healthy:1/);
  assert.match(first.text(), /otherOpenInbox/);
  assert.match(first.text(), /executionFailed/);
  assert.match(first.text(), /Recovered/);
  first.find(node => node.props.children === 'healthy:1').props.onClick();
  await flush();
  const checked = ui.render(props);
  assert.match(checked.text(), /healthy:4/);
  snapshot = { ...snapshot, routinesHealth: { healthyCount: 5, uncheckedCount: 0, checkedAt: 30, issues: [], checks: [] } };
  ui.render(props);
  const newer = ui.render(props);
  assert.match(newer.text(), /healthy:5/);
  assert.doesNotMatch(newer.text(), /healthy:4/);
});

test('W2F pause surfaces list every stop failure and keep a confirmed live count', async () => {
  let live = { ok: true, data: { ...pauseSnapshot, activeCountUnavailable: false, activeAutonomousCount: 3,
    pendingStopFailures: [{ threadId: null, code: 'unavailable' }, { threadId: 'thr_b', code: 'interrupted' }] } };
  const ui = mount('components/EmergencyPauseBar.tsx', 'EmergencyPauseBar', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: () => ({ data: live, error: undefined, refetch: async () => {}, isFetching: false }),
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return { ok: false, code: 'CONFLICT' }; } }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelIcon: () => null },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async (_sig, send) => {
      const result = await send('req');
      return result?.ok ? result.data : undefined;
    } }) },
  });
  const snapshot = { ...pauseSnapshot, unresumedCount: 0, routines: [], activeCountUnavailable: true, activeAutonomousCount: 0,
    pendingStopFailures: [{ threadId: 'thr_a', code: 'failed' }] };
  const idle = ui.render({ snapshot, refetch: async () => {} });
  assert.match(idle.text(), /thr_b/);
  idle.find(node => node.props.children === 'emergencyPause').props.onClick();
  const confirming = ui.render({ snapshot, refetch: async () => {} });
  assert.match(confirming.text(), /\(3\)/);
  assert.doesNotMatch(confirming.text(), /\(0\)/);
  assert.match(confirming.text(), /Thread list unavailable/);
  assert.match(confirming.text(), /Stop interrupted/);
  live = { ok: false, code: 'UNAVAILABLE' };
  const unavailable = ui.render({ snapshot, refetch: async () => {} });
  assert.match(unavailable.text(), /activeCountUnavailable|stopAttemptHint/);
  assert.doesNotMatch(unavailable.text(), /\(0\)/);
});

test('W2F inbox bulk close sends one RPC, keeps the trigger mounted and names the Pal', async () => {
  const items = [
    { id: 'item_open', assistantId, status: 'open', importance: 'normal', revision: 2, kind: 'event', title: 'Release',
      evidence: 'v2', source: 'watch', sourceRef: { kind: 'chat' }, createdAt: 1, snoozedUntil: null, workThreadId: null,
      workOutcome: null, recommendation: null },
  ];
  const ui = mount('components/InboxPanel.tsx', 'InboxPanel', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: () => ({ data: { ok: true, data: { items, nextCursor: null } }, refetch: async () => {}, isFetching: false }),
      UrlLink: wrap, useBbNavigate: () => ({ experimental_threadHref: () => null, toThread() {} }),
      useRpc: () => ({ call: async (method, input) => { ui.sent.push({ method, input }); return { ok: true, data: { resolvedCount: 1 } }; } }),
    },
    '../rpc.ts': { assistantsRpc }, '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': {
      Dialog: ({ open, children }) => open ? children : null,
      DialogContent: wrap, DialogDescription: wrap, DialogTitle: wrap,
    },
    '../use-visible-polling.ts': { useInboxWakeup() {}, useVisiblePolling() {} },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: wrap },
    './WorkResult.tsx': { WorkOutcome: () => null, WorkPrChip: () => null, WorkResultDetails: () => null },
  });
  const props = {
    status: 'open', assistantId, kind: 'event', profiles: [{ id: assistantId, name: 'Pal' }], threads: new Map(), now: 10,
    onItem() {}, onWork() {}, countsError: false, counts: { open: 1, urgent: 0 }, retryCounts: async () => {},
    onStatus() {}, onPage() {},
  };
  ui.render(props).find(node => node.props.children === 'closeNonUrgentOnPage').props.onClick();
  const dialog = ui.render(props);
  const trigger = dialog.find(node => node.props.children === 'closeNonUrgentOnPage');
  assert.equal(trigger.props.disabled, true);
  assert.match(dialog.text(), /Pal/);
  assert.doesNotMatch(dialog.text(), new RegExp(assistantId));
  const confirm = dialog.find(node => node.props.children === 'confirm');
  confirm.props.onClick();
  confirm.props.onClick();
  await flush();
  assert.equal(ui.sent.filter(item => item.method === 'inboxBulkResolve').length, 1);
});

test('W2F approval form shows files before the decision and disables Deny until loaded', () => {
  let approval = { data: undefined, error: undefined };
  const payload = {
    approvalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    hash: 'a'.repeat(64), expiresAt: Date.now() + 60_000, kind: 'file_edit', title: 'Edit config',
    plan: ['Patch'], risk: 'Low', files: ['config/example.json'],
  };
  const ui = mount('components/ActionApprovalCard.tsx', 'ActionApprovalRenderer', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_copyToClipboard: async () => true, experimental_Diff: () => null,
      experimental_useRpcQuery: ({ method }) => method === 'approvalGet' ? approval : { data: [{ id: assistantId, name: 'Pal' }] },
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap,
    },
    '../rpc.ts': rpc, '../ui-logic.ts': uiLogic, 'sonner': { toast: { success() {}, error() {} } },
  });
  const loading = ui.render({ interaction: { id: 'ix', payload }, submit: async () => {}, cancel: async () => {} });
  assert.equal(loading.find(node => node.props.children === 'deny').props.disabled, true);
  approval = { data: { ok: true, data: { assistantId, status: 'pending', expiresAt: payload.expiresAt, canApprove: true } } };
  const ready = ui.render({ interaction: { id: 'ix', payload }, submit: async () => {}, cancel: async () => {} });
  assert.match(ready.text(), /config\/example\.json/);
  assert.match(ready.text(), /Pal/);
  assert.equal(ready.find(node => node.props.children === 'deny').props.disabled, false);
  approval = { data: { ok: true, data: { assistantId, status: 'pending', expiresAt: Date.now() - 1, canApprove: true } } };
  const expired = ui.render({ interaction: { id: 'ix', payload }, submit: async () => {}, cancel: async () => {} });
  assert.equal(expired.find(node => node.props.children === 'deny').props.disabled, true);
});

test('W2F efficiency detail marks the 20,000-row cap without changing the legacy summary', async t => {
  const h = harness(t, { legacy: true });
  await h.call('save', profileInput);
  h.db.prepare(`WITH RECURSIVE counter(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counter WHERE n<?)
    INSERT INTO assistant_decisions(id,epoch,action,policy,outcome,reason,created_at,updated_at)
    SELECT printf('cap-%06d', n),0,'launch','test','allowed','',1,1 FROM counter`).run(20_000);
  const detail = unwrap(await h.call('efficiencyGet', { detail: true }));
  assert.equal(detail.windowTruncated, true);
  const legacy = unwrap(await h.call('efficiencyGet', {}));
  assert.equal(efficiencySummary.safeParse(legacy).success, true);
  assert.equal('windowTruncated' in legacy, false);
  assert.equal('retentionDays' in legacy, false);
});

test('R3W2-1 bulk close copy keeps {count} and natural all-Pals vs named-Pal wording', () => {
  const counts = [1, 2, 5, 11, 21, 22, 25, 31, 41, 91, 100, 101, 111];
  for (const locale of ['ru', 'en']) {
    for (const count of counts) {
      const all = confirmCloseScopeText(locale, count, 'все помощники', true);
      const named = confirmCloseScopeText(locale, count, 'Pal');
      assert.match(all, new RegExp('\\b' + count + '\\b'));
      assert.match(named, new RegExp('\\b' + count + '\\b'));
      assert.equal(all.includes(String(count)), true);
      if (locale === 'ru') {
        assert.match(all, /у всех помощников/);
        assert.match(named, /для «Pal»/);
        assert.doesNotMatch(all, /для все помощники/);
      } else {
        assert.match(all, /across all Pals/);
        assert.match(named, /for Pal/);
      }
    }
  }
  assert.equal(confirmCloseScopeText('ru', 21, 'Pal'), 'Закрыть 21 несрочную открытую карточку на этой странице для «Pal»?');
  assert.equal(confirmCloseScopeText('en', 21, 'Pal'), 'Close 21 non-urgent open items on this page for Pal?');
});

test('R3W2-2 pixel clustering, unique cluster origins, portal button CSS and single Inbox aria-current', () => {
  const left = 0, span = 6 * 3_600_000;
  const close = [
    { routineId: 'a', nextRunAt: 90 * 60_000 },
    { routineId: 'b', nextRunAt: 105 * 60_000 },
  ];
  for (const axisWidth of [320, 390, 430, 768]) {
    const clusters = clusterScheduleMarkers(close, left, span, axisWidth);
    assert.equal(clusters.length, 1, String(axisWidth));
    assert.deepEqual(clusters[0].items.map(row => row.routineId), ['a', 'b']);
  }
  const far = clusterScheduleMarkers(close, left, span, 1440);
  const gapPx = far.length === 2 ? (far[1].position - far[0].position) / 100 * 1440 : 0;
  if (far.length === 2) assert.ok(gapPx >= 40, String(gapPx));
  const triple = [
    { routineId: 'a', nextRunAt: 60 * 60_000 },
    { routineId: 'b', nextRunAt: 60 * 60_000 + 0.045 * span },
    { routineId: 'c', nextRunAt: 60 * 60_000 + 0.09 * span },
  ];
  for (const axisWidth of [320, 390, 430, 768, 1440]) {
    const clusters = clusterScheduleMarkers(triple, left, span, axisWidth);
    for (let i = 1; i < clusters.length; i++) {
      const px = (clusters[i].position - clusters[i - 1].position) / 100 * axisWidth;
      assert.ok(px + 0.01 >= 40, axisWidth + ':' + px);
    }
  }
  const hourApart = clusterScheduleMarkers([
    { routineId: 'a', nextRunAt: 60 * 60_000 },
    { routineId: 'b', nextRunAt: 120 * 60_000 },
  ], left, span, 320);
  assert.equal(hourApart.length, 2);

  const asOf = Date.parse('2026-12-24T10:00:00Z');
  const schedule = load('components/TodaySchedule.tsx', {
    '../today-view-store.ts': { peekTodayReturn: () => undefined },
    './LocaleContext.tsx': locale,
    '../i18n.ts': i18n,
    '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelLink: ({ children, ...props }) => React.createElement('a', props, children) },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const html = markup(schedule.TodaySchedule, {
    data: {
      asOf, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] },
      upcomingRoutines: [
        { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch A', nextRunAt: asOf + 90 * 60_000, scheduleState: 'scheduled', problem: null },
        { assistantId, assistantName: 'Pal', routineId: routineB, name: 'Watch B', nextRunAt: asOf + 105 * 60_000, scheduleState: 'scheduled', problem: null },
      ],
      routinesHealth: { healthyCount: 2, uncheckedCount: 0, checkedAt: asOf, issues: [], checks: [] },
    },
    pulse: true, onOpen() {}, check() {}, busy: false,
  });
  assert.match(html, /cluster-trigger:/);
  assert.match(html, /cluster-item:/);
  assert.match(html, new RegExp('cluster-item:' + routineA));
  assert.match(html, /data-today-fallback="cluster-trigger:/);
  const origins = [...html.matchAll(/data-today-origin="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(origins).size, origins.length);

  const css = readFileSync('panel.css', 'utf8');
  assert.match(css, /assistants-overlay-tokens \.assistants-actions \.assistants-button \{ min-height: 40px; \}/);
  assert.match(css, /min-height: 44px/);
  const panel = readFileSync('components/PalsPanel.tsx', 'utf8');
  assert.match(panel, /current: route\.kind !== 'inbox' && \(view === 'chat' \|\| view === 'work' \|\| view === 'adapt'\)/);
  assert.match(panel, /current: route\.kind === 'inbox'/);
});

test('R3W2-3 compact pause label, stale pill Retry and 40px Today links', () => {
  const css = readFileSync('panel.css', 'utf8');
  assert.match(css, /\.pals-header-pause,[\s\S]*flex-shrink: 0|\.pals-header-pause \{[\s\S]*flex-shrink: 0/);
  assert.match(css, /today-inbox-breakdown a, \.today-results a/);
  assert.match(css, /min-height: 40px/);
  let data = { ok: true, data: { ...pauseSnapshot, paused: true } };
  let error;
  const ui = mount('components/EmergencyPausePill.tsx', 'EmergencyPausePill', {
    '@get-bb/plugin-sdk/app': {
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
      useBbNavigate: () => ({ toPluginPanel() {} }),
      experimental_useRpcQuery: () => ({ data, error, refetch: async () => { ui.sent.push({ method: 'refetch' }); }, isFetching: false }),
    },
    '../rpc.ts': { assistantsRpc },
    '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': { usePendingPauseConfirm: () => null, consumePauseConfirm: () => false, usePanelWidth: () => 320 },
    './LocaleContext.tsx': locale,
    './PanelUi.tsx': { PanelIcon: () => null },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const paused = ui.render();
  assert.match(paused.text(), /"paused"/);
  assert.match(paused.text(), /emergencyPauseOn/);
  error = new Error('offline');
  const stale = ui.render();
  assert.match(stale.text(), /pauseSnapshotStale/);
  stale.find(node => node.props.children === 'retry').props.onClick();
  assert.equal(ui.sent.some(item => item.method === 'refetch'), true);
});

test('R3W2-4 drawer open focus waits for realized content and Inbox lost-response stays uncertain', async () => {
  const overlay = readFileSync('components/ui/responsive-overlay.tsx', 'utf8');
  assert.match(overlay, /isContentRealized=\{isContentRealized\}/);
  assert.match(overlay, /openFocusAppliedRef/);
  const refs = [];
  const effects = [];
  let idx = 0;
  const react = {
    useRef(initial) { const i = idx++; return refs[i] ??= { current: initial }; },
    useLayoutEffect(effect) { effects.push(effect); },
  };
  const RealReact = req('react');
  const loaded = load('components/ui/responsive-overlay.tsx', {
    react: Object.assign(Object.create(RealReact), react),
    'react-dom': { createPortal: node => node },
    '@radix-ui/react-slot': { Slot: wrap },
    './overlay-trigger.js': {
      blurActiveKeyboardInputBeforeOverlayOpen() {}, blurActiveKeyboardInputBeforeOverlayClose() {},
      blurActiveKeyboardInputWithin() {}, getOverlayTriggerClassName: () => '', preventOverlayTriggerSelection() {},
    },
    './hooks/use-compact-viewport.js': { useIsCompactViewport: () => true },
    './hooks/use-pointer-coarse.js': { usePointerCoarse: () => false },
    '../../lib/portal-scope.js': { usePortalScopeProps: () => ({}) },
    '../../lib/utils.js': { cn: (...parts) => parts.filter(Boolean).join(' ') },
    '../../lib/ime-keyboard': { isNonImeKey: () => false },
  });
  const body = {};
  const ownerDocument = {
    activeElement: body, body, defaultView: { requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame() {} },
    addEventListener() {}, removeEventListener() {},
  };
  const panel = { ownerDocument, focus() { ownerDocument.activeElement = panel; } };
  let focused = 0;
  const panelRef = { current: panel };
  const run = realized => {
    idx = 0;
    effects.length = 0;
    loaded.usePersistentOverlayFocus({
      open: true, isContentRealized: realized, panelRef, requestClose() {},
      onOpenAutoFocus() { focused += 1; ownerDocument.activeElement = panel; },
    });
    effects.splice(0).forEach(effect => effect());
  };
  run(false);
  assert.equal(focused, 0);
  assert.equal(ownerDocument.activeElement, body);
  run(true);
  assert.equal(focused, 1);
  run(true);
  assert.equal(focused, 1);

  const items = [{
    id: 'item_open', assistantId, status: 'open', importance: 'normal', revision: 2, kind: 'event', title: 'Release',
    evidence: 'v2', source: 'watch', sourceRef: { kind: 'chat' }, createdAt: 1, snoozedUntil: null, workThreadId: null,
    workOutcome: null, recommendation: null,
  }];
  const inbox = mount('components/InboxPanel.tsx', 'InboxPanel', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: () => ({ data: { ok: true, data: { items, nextCursor: null } }, refetch: async () => {}, isFetching: false }),
      UrlLink: wrap, useBbNavigate: () => ({ experimental_threadHref: () => null, toThread() {} }),
      useRpc: () => ({ call: async () => { throw new Error('lost'); } }),
    },
    '../rpc.ts': { assistantsRpc }, '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: ({ open, children }) => open ? children : null, DialogContent: wrap, DialogDescription: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useInboxWakeup() {}, useVisiblePolling() {} },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './PanelUi.tsx': { PanelIcon: () => null, PanelLink: wrap },
    './WorkResult.tsx': { WorkOutcome: () => null, WorkPrChip: () => null, WorkResultDetails: () => null },
  });
  const props = {
    status: 'open', assistantId, kind: 'event', profiles: [{ id: assistantId, name: 'Pal' }], threads: new Map(), now: 10,
    onItem() {}, onWork() {}, countsError: false, counts: { open: 1, urgent: 0 }, retryCounts: async () => {},
    onStatus() {}, onPage() {},
  };
  inbox.render(props).find(node => node.props.children === 'closeNonUrgentOnPage').props.onClick();
  inbox.render(props).find(node => node.props.children === 'confirm').props.onClick();
  await flush();
  const lost = inbox.render(props);
  assert.match(lost.text(), /bulkCloseUnconfirmed/);
  assert.doesNotMatch(lost.text(), /itemStateChangeFailed|listChangedNothingClosed/);
});

test('R3W2-5 selected routine hides list prompt and blocks reconcile until fresh routineGet', () => {
  const rows = [routineRow(routineB)];
  const profile = { id: assistantId, name: 'Pal', archived: false, threadId: 'thr_root' };
  let detail = { data: undefined, isFetching: true, error: undefined };
  const ui = mount('components/RoutinesPanel.tsx', 'RoutinesPanel', {
    './LocaleContext.tsx': locale,
    './VoiceInputTextarea.tsx': { VoiceInputGuardProvider: wrap, VoiceInputTextarea: wrap },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => {
        if (method === 'routineList') return { data: { ok: true, data: rows }, refetch: async () => {}, isFetching: false };
        if (method === 'routineGet') return { ...detail, refetch: async () => {} };
        if (method === 'catalog') return { data: { projects: [], personalProjectId: null }, refetch: async () => {}, isFetching: false };
        if (method === 'routineSeedList') return { data: { ok: true, data: [] }, refetch: async () => {}, isFetching: false };
        return { data: { ok: true, data: { runs: [], nextCursor: null } }, refetch: async () => {}, isFetching: false };
      },
      useRpc: () => ({ call: async () => ({ ok: true, data: rows[0] }) }),
    },
    '../rpc.ts': rpc,
    '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: ({ open, children }) => open ? children : null, DialogContent: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useVisiblePolling() {} },
    './RoutineRunWidgets.tsx': { AutomationLink: () => React.createElement('a', null, 'automation'), DryRunReport: () => null, RunTable: () => null },
    './WatchTargets.tsx': { WatchTargetEditor: () => null },
    './RoutineSeedFields.tsx': { RoutineSeedFields: () => null, seedKindKeys: { ritual: 'ritual', watcher: 'watcher' }, seedScheduleLabel: () => '' },
    './TimezoneSelect.tsx': { TimezoneSelect: () => null, browserTimezone: 'UTC' },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const props = { profile, routineId: routineB, onOpenRoot() {}, onBackToList() {} };
  const loading = ui.render(props);
  assert.match(loading.text(), /routineDetailLoading/);
  assert.doesNotMatch(loading.text(), /Active prompt/);
  assert.equal(loading.find(node => node.props.children === 'useAutomationsValue'), undefined);
  assert.equal(loading.find(node => node.props.children === 'restorePalsValue'), undefined);
  assert.equal(loading.find(node => node.props.children === 'syncExecution'), undefined);
  detail = { data: { ok: true, data: rows[0] }, isFetching: false, error: undefined };
  const ready = ui.render(props);
  assert.match(ready.text(), /Active prompt/);
  assert.ok(ready.find(node => node.props.children === 'restorePalsValue'));
});

test('R3W2-6 Today clears stale nextRunAt and schedule rows keep day plus pause with conflict', async () => {
  const asOf = Date.parse('2026-12-24T10:00:00Z');
  const nextRunAt = asOf + 3_600_000;
  let snapshot = {
    asOf, pause: { ...pauseSnapshot, paused: true, unresumedCount: 0, routines: [] }, approvals: [],
    urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
    routinesHealth: { healthyCount: 1, uncheckedCount: 0, checkedAt: 10, issues: [], checks: [
      { routineId: routineA, hasSchedule: true, localEnabled: true, externalEnabled: true, configAligned: 'conflict',
        checkedAt: 10, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'quiet' },
    ] },
    team: [], upcomingRoutines: [
      { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch', nextRunAt, scheduleState: 'scheduled', problem: 'paused' },
    ],
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
  };
  const ui = mount('components/TodayPanel.tsx', 'TodayPanel', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => ({
        data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'approvalList' ? { items: [], nextCursor: null } : null },
        refetch: async () => {}, isFetching: false, error: undefined,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async (method, input) => {
        ui.sent.push({ method, input });
        return { ok: true, data: { healthyCount: 0, uncheckedCount: 0, checkedAt: 20, issues: [], checks: [
          { routineId: routineA, hasSchedule: false, localEnabled: true, externalEnabled: false, configAligned: 'healthy',
            checkedAt: 20, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'quiet' },
        ] } };
      } }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => false, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
    },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 0, urgent: 0 }, error: false, refetch: async () => {} }) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': { ActionApprovalCard: wrap, ActionApprovalTarget: () => null },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': { EmergencyPauseBar: () => null },
    './TodayTeam.tsx': { TodayTeam: () => null },
    './TodaySchedule.tsx': { TodaySchedule: ({ data, check }) => React.createElement('button', { type: 'button', onClick: check },
      'next:' + String(data.upcomingRoutines[0]?.nextRunAt) + ':' + data.routinesHealth.checks[0]?.externalEnabled) },
    './PanelUi.tsx': { PanelLink: wrap },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async (_sig, send) => {
      const result = await send('req');
      return result?.ok ? result.data : undefined;
    } }) },
  });
  const props = {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  };
  const first = ui.render(props);
  assert.match(first.text(), new RegExp('next:' + nextRunAt));
  first.find(node => String(node.props.children).startsWith('next:')).props.onClick();
  await flush();
  const checked = ui.render(props);
  assert.match(checked.text(), /next:null:false/);

  const schedule = load('components/TodaySchedule.tsx', {
    '../today-view-store.ts': { peekTodayReturn: () => undefined },
    './LocaleContext.tsx': locale, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelLink: ({ children, ...props }) => React.createElement('a', props, children) },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const html = markup(schedule.TodaySchedule, { data: snapshot, pulse: true, onOpen() {}, check() {}, busy: false });
  assert.match(html, new RegExp(formatDay('en', nextRunAt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(html, /configConflict · globalPause/);
  assert.match(routineTimeLabel({ nextRunAt, scheduleState: 'scheduled' }, asOf, 'en'), new RegExp(formatDay('en', nextRunAt).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('R3W2-7 dismissed finished approvals stay hidden and ApprovalForm blocks an expired decision', async () => {
  const memory = new Map();
  globalThis.localStorage = {
    getItem: key => memory.has(key) ? memory.get(key) : null,
    setItem: (key, value) => { memory.set(key, String(value)); },
    removeItem: key => { memory.delete(key); },
  };
  const store = await import('../today-view-store.ts');
  store.dismissDecidedApproval('fin_1');
  assert.equal(JSON.parse(localStorage.getItem('bb-pals.today.dismissedApprovals')).includes('fin_1'), true);
  store.dismissDecidedApproval('live_approved');
  const today = load('components/TodayPanel.tsx', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => ({
        data: { ok: true, data: method === 'approvalGet' ? {
          approvalId: input.approvalId, title: input.approvalId === 'fin_1' ? 'Done' : 'Live',
          status: input.approvalId === 'fin_1' ? 'failed' : 'approved', threadId: 'thr_wave2',
        } : method === 'approvalList' ? { items: [{ approvalId: input?.status === 'approved' ? 'live_approved' : 'fin_1',
          status: input?.status === 'approved' ? 'approved' : 'failed' }], nextCursor: null }
          : method === 'todayGet' ? {
            asOf: 1, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
            urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
            routinesHealth: { healthyCount: 0, uncheckedCount: 0, checkedAt: 1, issues: [] },
            team: [], upcomingRoutines: [],
            budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
          } : null },
        refetch: async () => {}, isFetching: false,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: id => id === 'fin_1', rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => ['fin_1', 'live_approved'], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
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
  const html = markup(today.TodayPanel, {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  });
  assert.doesNotMatch(html, /Done/);
  assert.match(html, /Live|approvedAwaiting/);

  let submitted = 0;
  const payload = {
    approvalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    hash: 'a'.repeat(64), expiresAt: Date.now() - 5, kind: 'file_edit', title: 'Edit config',
    plan: ['Patch'], risk: 'Low', files: ['config/example.json'],
  };
  const form = mount('components/ActionApprovalCard.tsx', 'ActionApprovalRenderer', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_copyToClipboard: async () => true, experimental_Diff: () => null,
      experimental_useRpcQuery: ({ method }) => method === 'approvalGet'
        ? { data: { ok: true, data: { assistantId, status: 'pending', expiresAt: payload.expiresAt, canApprove: true } } }
        : { data: [{ id: assistantId, name: 'Pal' }] },
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap,
    },
    '../rpc.ts': rpc, '../ui-logic.ts': uiLogic, 'sonner': { toast: { success() {}, error() {} } },
  });
  const expired = form.render({ interaction: { id: 'ix', payload }, submit: async () => { submitted += 1; }, cancel: async () => {} });
  assert.equal(expired.find(node => node.props.children === 'deny').props.disabled, true);
  assert.equal(expired.find(node => node.props.children === 'approve').props.disabled, true);
  expired.find(node => node.props.children === 'deny').props.onClick();
  await flush();
  assert.equal(submitted, 0);
});

test('R4W2-1 cached routineGet stays blocked while isFetching and until revision catches up', () => {
  const rows = [routineRow(routineB)];
  const profile = { id: assistantId, name: 'Pal', archived: false, threadId: 'thr_root' };
  let detail = { data: { ok: true, data: rows[0] }, isFetching: true, error: undefined };
  const ui = mount('components/RoutinesPanel.tsx', 'RoutinesPanel', {
    './LocaleContext.tsx': locale,
    './VoiceInputTextarea.tsx': { VoiceInputGuardProvider: wrap, VoiceInputTextarea: wrap },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => {
        if (method === 'routineList') return { data: { ok: true, data: rows }, refetch: async () => {}, isFetching: false };
        if (method === 'routineGet') return { ...detail, refetch: async () => {} };
        if (method === 'catalog') return { data: { projects: [], personalProjectId: null }, refetch: async () => {}, isFetching: false };
        if (method === 'routineSeedList') return { data: { ok: true, data: [] }, refetch: async () => {}, isFetching: false };
        return { data: { ok: true, data: { runs: [], nextCursor: null } }, refetch: async () => {}, isFetching: false };
      },
      useRpc: () => ({ call: async () => ({ ok: true, data: rows[0] }) }),
    },
    '../rpc.ts': rpc,
    '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: ({ open, children }) => open ? children : null, DialogContent: wrap, DialogTitle: wrap },
    '../use-visible-polling.ts': { useVisiblePolling() {} },
    './RoutineRunWidgets.tsx': { AutomationLink: () => React.createElement('a', null, 'automation'), DryRunReport: () => null, RunTable: () => null },
    './WatchTargets.tsx': { WatchTargetEditor: () => null },
    './RoutineSeedFields.tsx': { RoutineSeedFields: () => null, seedKindKeys: { ritual: 'ritual', watcher: 'watcher' }, seedScheduleLabel: () => '' },
    './TimezoneSelect.tsx': { TimezoneSelect: () => null, browserTimezone: 'UTC' },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const props = { profile, routineId: routineB, onOpenRoot() {}, onBackToList() {} };
  const fetching = ui.render(props);
  assert.match(fetching.text(), /routineDetailLoading/);
  assert.doesNotMatch(fetching.text(), /Active prompt/);
  assert.equal(fetching.find(node => node.props.children === 'useAutomationsValue'), undefined);
  assert.equal(fetching.find(node => node.props.children === 'restorePalsValue'), undefined);
  assert.equal(fetching.find(node => node.props.children === 'syncExecution'), undefined);
  detail = { data: { ok: true, data: { ...rows[0], revision: 1 } }, isFetching: false, error: undefined };
  const staleRevision = ui.render(props);
  assert.doesNotMatch(staleRevision.text(), /Active prompt/);
  assert.equal(staleRevision.find(node => node.props.children === 'restorePalsValue'), undefined);
  detail = { data: { ok: true, data: rows[0] }, isFetching: false, error: undefined };
  const ready = ui.render(props);
  assert.match(ready.text(), /Active prompt/);
  assert.ok(ready.find(node => node.props.children === 'restorePalsValue'));
});

test('R4W2-2 axis markers stay inset at both edges and keep 44px neighbor spacing', () => {
  const left = 0, span = 6 * 3_600_000;
  const edges = [
    { routineId: 'left', nextRunAt: left },
    { routineId: 'right', nextRunAt: left + span },
  ];
  for (const axisWidth of [320, 390, 430, 768, 1440]) {
    const clusters = clusterScheduleMarkers(edges, left, span, axisWidth);
    assert.equal(clusters.length, 2, String(axisWidth));
    for (const cluster of clusters) {
      const center = cluster.position / 100 * axisWidth;
      assert.ok(center >= 20 && center <= axisWidth - 20, axisWidth + ':' + center);
    }
    const gap = (clusters[1].position - clusters[0].position) / 100 * axisWidth;
    assert.ok(gap >= 44, axisWidth + ':' + gap);
    const inset = scheduleAxisInsetPct(axisWidth);
    assert.ok(Math.abs(scheduleMarkerPosition(left, left, span, axisWidth) - inset) < 1e-9);
    assert.ok(Math.abs(scheduleMarkerPosition(left + span, left, span, axisWidth) - (100 - inset)) < 1e-9);
  }
  const nearRight = [
    { routineId: 'a', nextRunAt: left + span - 15 * 60_000 },
    { routineId: 'b', nextRunAt: left + span },
  ];
  for (const axisWidth of [320, 390, 430, 768, 1440]) {
    const clusters = clusterScheduleMarkers(nearRight, left, span, axisWidth);
    for (const cluster of clusters) {
      const center = cluster.position / 100 * axisWidth;
      assert.ok(center >= 20 && center <= axisWidth - 20, axisWidth + ':' + center);
    }
    for (let i = 1; i < clusters.length; i++) {
      const px = (clusters[i].position - clusters[i - 1].position) / 100 * axisWidth;
      assert.ok(px + 0.01 >= 44, axisWidth + ':' + px);
    }
  }
});

test('R4W2-5 dismissed finished follow-ups leave Needs attention empty while unfinished stay visible', () => {
  const today = load('components/TodayPanel.tsx', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method, input }) => ({
        data: { ok: true, data: method === 'approvalGet' ? {
          approvalId: input.approvalId, title: 'Done', status: 'failed', threadId: 'thr_wave2',
        } : method === 'approvalList' ? { items: [{ approvalId: 'fin_1', status: 'failed' }], nextCursor: null }
          : method === 'todayGet' ? {
            asOf: 1, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
            urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
            routinesHealth: { healthyCount: 0, uncheckedCount: 0, checkedAt: 1, issues: [] },
            team: [], upcomingRoutines: [],
            budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
          } : null },
        refetch: async () => {}, isFetching: false,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => true, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => ['fin_1'], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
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
  const html = markup(today.TodayPanel, {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  });
  assert.doesNotMatch(html, /needsAttention/);
  assert.doesNotMatch(html, /Done/);
});

test('R4W2-4 trigger conflict clears stale nextRunAt while Today refreshes', async () => {
  const asOf = Date.parse('2026-12-24T10:00:00Z');
  const nextRunAt = asOf + 3_600_000;
  const snapshot = {
    asOf, pause: { ...pauseSnapshot, paused: false, unresumedCount: 0, routines: [] }, approvals: [],
    urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
    routinesHealth: { healthyCount: 1, uncheckedCount: 0, checkedAt: 10, issues: [], checks: [
      { routineId: routineA, hasSchedule: true, localEnabled: true, externalEnabled: true, configAligned: 'healthy',
        checkedAt: 10, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'quiet', changedFields: [] },
    ] },
    team: [], upcomingRoutines: [
      { assistantId, assistantName: 'Pal', routineId: routineA, name: 'Watch', nextRunAt, scheduleState: 'scheduled', problem: null },
    ],
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
  };
  const ui = mount('components/TodayPanel.tsx', 'TodayPanel', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => ({
        data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'approvalList' ? { items: [], nextCursor: null } : null },
        refetch: async () => {}, isFetching: false, error: undefined,
      }),
      experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
      useRpc: () => ({ call: async (method, input) => {
        ui.sent.push({ method, input });
        return { ok: true, data: { healthyCount: 0, uncheckedCount: 0, checkedAt: 20, issues: [], checks: [
          { routineId: routineA, hasSchedule: true, localEnabled: true, externalEnabled: true, configAligned: 'conflict',
            checkedAt: 20, checkDepth: 'full', lastOutcome: 'succeeded', lastTick: 'quiet', changedFields: ['trigger'] },
        ] } };
      } }),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': {
      approvalObservation: () => undefined, capFinishedApprovals() {}, dismissDecidedApproval() {}, isKnownFinishedApproval: () => false, rememberApprovalObservation() {}, rememberDecidedApproval() {}, setTodayView() {},
      useDecidedApprovals: () => [], useDismissedApprovals: () => [], usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
    },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({ data: { open: 0, urgent: 0 }, error: false, refetch: async () => {} }) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': { ActionApprovalCard: wrap, ActionApprovalTarget: () => null },
    './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': { EmergencyPauseBar: () => null },
    './TodayTeam.tsx': { TodayTeam: () => null },
    './TodaySchedule.tsx': { TodaySchedule: ({ data, check }) => React.createElement('button', { type: 'button', onClick: check },
      'next:' + String(data.upcomingRoutines[0]?.nextRunAt) + ':' + data.upcomingRoutines[0]?.scheduleState) },
    './PanelUi.tsx': { PanelLink: wrap },
    './use-today-action.ts': { useTodayAction: () => ({ busy: false, error: '', run: async (_sig, send) => {
      const result = await send('req');
      return result?.ok ? result.data : undefined;
    } }) },
  });
  const props = {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  };
  const first = ui.render(props);
  assert.match(first.text(), new RegExp('next:' + nextRunAt + ':scheduled'));
  first.find(node => String(node.props.children).startsWith('next:')).props.onClick();
  await flush();
  const checked = ui.render(props);
  assert.match(checked.text(), /next:null:unknown/);
});

test('R5W2-1 newer approvalGet finished status drops dismissed follow-up before stale approvalList refreshes', () => {
  const snapshot = {
    asOf: 1, pause: { ...pauseSnapshot, unresumedCount: 0, routines: [] }, approvals: [],
    urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
    routinesHealth: { healthyCount: 0, uncheckedCount: 0, checkedAt: 1, issues: [] },
    team: [], upcomingRoutines: [],
    budgetAndQuotas: { activeSlots: 0, maxParallel: 2, quotas: [], revision: 1, budgets: [] },
  };
  const props = {
    profiles: [{ id: assistantId, name: 'Pal', archived: false }], statusOf: () => ({ label: 'ok', accessible: 'ok' }),
    inboxStale: false, retryInbox() {}, listLoading: false, listError: false, retryList() {},
    onNew() {}, onAssistantInbox() {}, onOpen() {}, onItem() {},
  };
  const mountToday = (listItem, detail, dismissed) => {
    const observations = new Map();
    const hidden = [...dismissed];
    const ui = mount('components/TodayPanel.tsx', 'TodayPanel', {
      './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
      '@get-bb/plugin-sdk/app': {
        experimental_useRpcQuery: ({ method, input }) => ({
          data: { ok: true, data: method === 'approvalGet' ? {
            approvalId: input.approvalId, title: detail.title, status: detail.status, revision: detail.revision, threadId: 'thr_wave2',
          } : method === 'approvalList' ? { items: [listItem].flat(), nextCursor: null }
            : method === 'todayGet' ? snapshot : null },
          refetch: async () => {}, isFetching: false,
        }),
        experimental_VoiceInputTextarea: wrap, UrlLink: wrap, useBbNavigate: () => ({ toThread() {} }),
        useRpc: () => ({ call: async () => ({ ok: true, data: {} }) }),
      },
      '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
      '../today-view-store.ts': {
        approvalObservation: id => observations.get(id),
        capFinishedApprovals() {},
        dismissDecidedApproval(id) { if (!hidden.includes(id)) hidden.push(id); },
        isKnownFinishedApproval: id => observations.get(id) && ['executed', 'failed', 'uncertain', 'denied', 'expired', 'cancelled'].includes(observations.get(id).status),
        rememberApprovalObservation(id, status, revision) { observations.set(id, { status, revision }); },
        rememberDecidedApproval() {}, setTodayView() {},
        useDecidedApprovals: () => [], useDismissedApprovals: () => hidden, usePanelWidth: () => 1200, useTodayView: () => ['studio', () => {}],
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
    return { ui, observations, hidden };
  };

  const finished = Array.from({ length: 5 }, (_, i) => ({ approvalId: 'done' + i, status: 'executed', revision: 1 }));
  const { ui } = mountToday(finished, { title: 'Done', status: 'executed', revision: 1 }, []);
  let focused;
  const target = id => ({ focus() { focused = id; } });
  const render = () => ui.render(props, nodes => {
    const buttons = nodes.filter(n => n.props['data-dismiss-follow-up'] !== undefined);
    nodes.find(n => n.props.className === 'today-shell').props.ref.current = {
      querySelectorAll: selector => selector === '[data-dismiss-follow-up]' ? buttons.map((_, i) => target(i)) : [],
      querySelector: selector => selector.includes('.today-team') ? target('team') : null,
    };
  }).nodes.filter(n => n.props['data-dismiss-follow-up'] !== undefined);
  let buttons = render();
  for (const [index, expected] of [[2, 2], [3, 2], [0, 0], [1, 0], [0, 'team']]) {
    focused = undefined;
    buttons[index].props.onClick();
    buttons = render();
    assert.equal(focused, expected);
  }

  const stale = mountToday(
    { approvalId: 'fin_stale', status: 'executing', revision: 1 },
    { title: 'Done', status: 'failed', revision: 2 },
    [],
  );
  const open = stale.ui.render(props);
  assert.match(open.text(), /needsAttention/);
  assert.match(open.text(), /Done/);
  open.find(node => node.props.children === 'dismissNotice').props.onClick();
  const dismissed = stale.ui.render(props);
  assert.equal(stale.observations.get('fin_stale')?.status, 'failed');
  assert.equal(stale.observations.get('fin_stale')?.revision, 2);
  assert.doesNotMatch(dismissed.text(), /needsAttention/);
  assert.doesNotMatch(dismissed.text(), /Done/);

  const live = mountToday(
    { approvalId: 'live_exec', status: 'executing', revision: 2 },
    { title: 'Live', status: 'executing', revision: 2 },
    ['live_exec'],
  );
  live.ui.render(props);
  const visible = live.ui.render(props);
  assert.match(visible.text(), /needsAttention/);
  assert.match(visible.text(), /Live|executingApproval/);
});

test('v1.0.3 BB shrink-to-content header, independent card links and compact target sizes', () => {
  const css = readFileSync('panel.css', 'utf8');
  // BB 0.52.0 wraps the slot in "pointer-events-auto flex min-w-0 max-w-full items-center gap-2".
  assert.match(css, /\.pals-header-crumbs, \.pals-header-profile, \.pals-header-identity \{[^}]*flex: 0 1 auto;[^}]*max-width: 100%/);
  assert.doesNotMatch(css, /\.pals-header-(?:identity|profile|crumbs)[^{]*\{[^}]*flex: 1 1 0/);
  assert.match(css, /\.pals-header-content \.assistants-button, \.pals-header-pause \{[^}]*min-height: 28px/);
  assert.match(css, /\.today-health, \.today-run a, \.assistants-console-link \{ min-height: 28px/);
  assert.doesNotMatch(css, /(?:\.pals-header-pause|\.today-run a)[^{]*\{[^}]*min-height: 4[04]px/);
  assert.doesNotMatch(css, /\.today-(?:chat|person-link)::after/);
  assert.match(css, /\.today-icon \{[^}]*min-width: 28px; min-height: 28px/);
  assert.match(css, /@container \(max-width: 480px\) \{\s*\.today-icon \{ min-width: 40px; min-height: 40px/);
  assert.match(css, /\.today-results li \{[^}]*minmax\(120px, 180px\)/);
  assert.match(css, /@container \(max-width: 520px\) \{\s*\.today-results li \{ grid-template-columns: minmax\(0, 1fr\)/);
  assert.doesNotMatch(css, /\.assistants-optical[^{]*\{[^}]*linear-gradient|\.today-table[^{]*\{[^}]*inset 2px 0/);
  const team = readFileSync('components/TodayTeam.tsx', 'utf8');
  assert.match(team, /<PanelLink className="today-portrait" subPath=\{p.id\}/);
  assert.match(team, /<h3><PanelLink subPath=\{p.id\}/);
  assert.match(team, /data-today-origin=\{'team:' \+ next.routineId\}\s+onNavigate=\{\(\) => onOpen\(routinePath\(p.id, next.routineId\)\)/);
});

test('v1.0.3 Studio keeps replies above work and issues, deduplicates threads and brings quiet teams forward', () => {
  const owner = { assistantId, assistantName: 'Pal' };
  const snapshot = {
    asOf: 10, pause: pauseSnapshot, approvals: [], urgent: { items: [], trips: [] },
    activeWork: [
      { ...owner, status: 'waiting_input', requestId: 'w', threadId: 'waiting', title: 'Review draft' },
      { ...owner, status: 'working', requestId: 'j', threadId: 'running', title: 'Prepare digest' },
    ],
    routinesHealth: { checks: [], issues: [{ ...owner, name: 'Conflict', routineId: routineA, problem: 'failed' }] },
    recentResults: [1, 2, 3].map(at => ({ ...owner, itemId: String(at), at, title: 'Report ' + at, workOutcome: 'done' })),
    budgetAndQuotas: { quotas: [] },
  };
  const ui = mount('components/TodayPanel.tsx', 'TodayPanel', {
    './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ method }) => ({ data: { ok: true, data: method === 'todayGet' ? snapshot :
        method === 'approvalList' ? { items: [] } : null } }),
      useBbNavigate: () => ({}), useRpc: () => ({}),
    },
    '../rpc.ts': { assistantsRpc }, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    '../today-view-store.ts': { usePanelWidth: () => 420, useTodayView: () => ['studio'],
      useDecidedApprovals: () => [], useDismissedApprovals: () => [] },
    '../use-assistant-attention.ts': { useInboxCounts: () => ({}) },
    '../use-visible-polling.ts': { useInboxWakeup() {} },
    './ActionApprovalCard.tsx': {}, './AssistantAvatar.tsx': { AssistantAvatar: () => null },
    './EmergencyPauseBar.tsx': {}, './TodayTeam.tsx': { TodayTeam: () => null },
    './TodaySchedule.tsx': { TodaySchedule: () => React.createElement('section', { className: 'today-schedule' }) },
    './PanelUi.tsx': { PanelLink: ({ children, subPath }) => React.createElement('a', { href: subPath }, children) },
    './use-today-action.ts': { useTodayAction: () => ({}) },
  });
  const props = {
    profiles: [{ id: assistantId, name: 'Pal', threadId: 'root' }, { id: 'other', name: 'Duplicate', threadId: 'waiting' }],
    attention: { pendingRoots: 2, unreadRoots: 1, byAssistant: {
      [assistantId]: { pendingRoots: 1, unreadRoots: 1 }, other: { pendingRoots: 1 },
    } },
  };
  const sections = page => page.nodes.filter(n => n.type === 'section').map(n => n.props.className);
  const active = ui.render(props);
  assert.deepEqual(sections(active), ['today-priority', 'today-progress', 'today-team', 'today-schedule', 'today-results']);
  const priority = active.find(n => n.props.className === 'today-priority');
  const replies = JSON.stringify(priority.props);
  assert.match(replies, /todayChatWaiting.*Review draft.*Conflict/);
  assert.doesNotMatch(replies, /Duplicate|unreadReplyReason|Prepare digest/);
  const progress = JSON.stringify(active.find(n => n.props.className === 'today-progress').props);
  assert.match(progress, /Prepare digest/);
  assert.doesNotMatch(progress, /Review draft/);
  assert.doesNotMatch(active.text(), /Report 3/);
  assert.match(active.text(), /inbox\/open\/event/);
  active.find(n => n.props['aria-expanded'] === false).props.onClick();
  assert.match(ui.render(props).text(), /Report 3/);
  snapshot.activeWork = [];
  snapshot.recentResults = [];
  snapshot.routinesHealth.issues = [];
  const calm = ui.render({ ...props, attention: { byAssistant: {} } });
  assert.match(calm.text(), /allClear/);
  assert.deepEqual(sections(calm), ['today-team', 'today-schedule']);
  let retries = 0;
  for (const attention of [undefined, { byAssistant: {} }, props.attention]) {
    const stale = ui.render({ ...props, attention, attentionStale: true, retryAttention: () => retries++ });
    assert.doesNotMatch(stale.text(), /allClear/);
    assert.match(stale.text(), /attentionRefreshFailed/);
    if (attention === props.attention) assert.match(stale.text(), /todayChatWaiting/);
    stale.find(n => n.props.children === 'retry').props.onClick();
  }
  assert.equal(retries, 3);
  delete snapshot.routinesHealth.checks;
  assert.doesNotMatch(ui.render({ ...props, attention: { byAssistant: {} } }).text(), /allClear/);
  const first = ui.render({ profiles: [] });
  assert.deepEqual(first.nodes.filter(n => n.props.className?.includes('assistants-primary')).map(n => n.props.children),
    ['firstPalQuickTemplates']);
});

test('v1.0.3 Studio schedule preview restores a fourth origin and narrow Pulse shows one list with four hours', () => {
  let originId;
  const ui = load('components/TodaySchedule.tsx', {
    '../today-view-store.ts': { peekTodayReturn: () => ({ originId }) },
    './LocaleContext.tsx': locale, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelLink: ({ children, ...props }) => React.createElement('a', props, children) },
    '@/components/ui/popover': { Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap },
  });
  const asOf = Date.UTC(2026, 0, 1, 10);
  const data = { asOf, pause: pauseSnapshot, routinesHealth: { checks: [], checkedAt: asOf },
    upcomingRoutines: [1, 2, 3, 4].map(n => ({
      routineId: 'r' + n, assistantId, assistantName: 'Pal', name: 'Run ' + n, nextRunAt: asOf + n * 3600000,
    })) };
  const render = pulse => markup(ui.TodaySchedule, { data, pulse, busy: false });
  assert.equal(render(false).match(/class="today-run"/g).length, 3);
  assert.match(render(false), /aria-expanded="false".*allRuns/);
  originId = 'run:r4';
  assert.match(render(false), /data-today-origin="run:r4"/);
  const pulse = render(true);
  assert.doesNotMatch(pulse, /today-legend|conflictCount|pausedCount/);
  assert.equal(pulse.match(/class="today-run"/g).length, 4);
  assert.equal(pulse.split('today-hours')[1].split('</div>')[0].match(/<time>/g).length, 4);
});

test('v1.0.3 clearing an empty Inbox search resets pagination and keeps status, kind and Pal', () => {
  const pages = [];
  const ui = mount('components/InboxPanel.tsx', 'InboxPanel', {
    './LocaleContext.tsx': locale,
    '@get-bb/plugin-sdk/app': {
      experimental_useRpcQuery: ({ input }) => {
        ui.queries.push(input);
        return { data: { ok: true, data: { items: [], nextCursor: null } } };
      },
      useBbNavigate: () => ({}), useRpc: () => ({}),
    },
    '../rpc.ts': { assistantsRpc }, '../ui-logic.ts': uiLogic,
    '@/components/ui/dialog': { Dialog: () => null },
    '../use-visible-polling.ts': { useInboxWakeup() {}, useVisiblePolling() {} },
    './AssistantAvatar.tsx': {}, './PanelUi.tsx': { PanelIcon: () => null }, './WorkResult.tsx': {},
  });
  const props = { status: 'closed', assistantId, kind: 'event', profiles: [], threads: new Map(),
    initialSearch: ' needle ', initialCursors: [undefined, 'next'], onPage: (...args) => pages.push(args) };
  const page = ui.render(props);
  assert.match(page.text(), /emptyInboxSearch.*needle/);
  let focused = false;
  page.find(node => node.props.type === 'search').props.ref.current = { focus() { focused = true; } };
  assert.ok(page.find(node => node.props.role === 'status' && node.props.children.includes('emptyInboxSearch')));
  page.find(node => node.props.children === 'clearSearch').props.onClick();
  assert.equal(focused, true);
  assert.match(ui.render(props).text(), /noClosedItems/);
  assert.deepEqual(pages, [[[undefined], '']]);
  assert.deepEqual(ui.queries.at(-1), { status: 'closed', kind: 'event', assistantId });
});

test('v1.0.3 template menu and routine comparison keep secondary actions grouped', () => {
  const gallery = readFileSync('components/TemplatesGallery.tsx', 'utf8').split('export function TemplateScreen')[0];
  assert.match(gallery, /assistants-primary"[^>]*.*preview.*<PopoverTrigger.*<PopoverContent.*moreActions.*exportTemplate.*editAction.*delete.*<\/PopoverContent>/s);
  assert.doesNotMatch(gallery.split('export function TemplatesGallery')[1], /assistants-primary/);
  const diff = readFileSync('components/RoutinesPanel.tsx', 'utf8');
  assert.match(diff, /<details className="assistants-routine-unchanged">[\s\S]*unchanged\.map/);
  assert.match(diff, /!reconcileLocked && <div className="assistants-actions">[^]*?useAutomationsValue[^]*?restorePalsValue[^]*?<\/div>/);
});

test('R1 BB slots measure their own row including traffic-light padding and independent resizes', t => {
  const observers = new Map();
  for (const key of ['ResizeObserver', 'getComputedStyle']) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  globalThis.ResizeObserver = class {
    constructor(update) { this.update = update; }
    observe(row) { observers.set(row, this.update); }
  };
  globalThis.getComputedStyle = row => row;
  let width;
  const store = load('today-view-store.ts', {
    react: { useLayoutEffect: run => run(), useState: () => [0, next => { width = next; }] },
    '@get-bb/plugin-sdk/app': {},
  });
  const attach = px => {
    const row = { clientWidth: px - 32, paddingLeft: '0px', paddingRight: '0px' };
    const panel = { closest: () => null, parentElement: { querySelector: () => row } };
    store.usePanelWidth({ current: panel });
    const read = () => { observers.get(row)(); return width; };
    return { row, read };
  };
  for (const [a, b] of [[1020, 420], [420, 1020], [721, 719]]) {
    const left = attach(a), right = attach(b);
    assert.deepEqual([left.read(), right.read()], [a - 32, b - 32]);
    left.row.clientWidth = 1168;
    assert.equal(profileBodyNav(left.read()), false);
    assert.equal(right.read(), b - 32);
    assert.equal(profileBodyNav(right.read()), true);
  }
  const mac = attach(431);
  mac.row.paddingLeft = '109px';
  assert.equal(mac.read(), 290);
  assert.equal(compactPanel(mac.read()), true);
});

test('R2 Today returns belong to the originating pane, including independent consumption', () => {
  const store = load('today-view-store.ts', { '@get-bb/plugin-sdk/app': {} });
  const left = {}, right = {};
  const run = { view: 'studio', scrollTop: 520, originId: 'run:r7' };
  const cluster = { view: 'pulse', scrollTop: 340, originId: 'cluster:r4' };
  store.rememberTodayReturn(run, left);
  assert.equal(store.peekTodayReturn(right), undefined);
  store.rememberTodayReturn(cluster, right);
  assert.equal(store.takeTodayReturn(), undefined);
  assert.equal(store.takeTodayReturn(right), cluster);
  assert.equal(store.peekTodayReturn(left), run);
  assert.equal(store.takeTodayReturn(left), run);
  assert.equal(store.peekTodayReturn(left), undefined);
});

test('R2 PalsPanel keeps the return until TodayPanel and TodaySchedule reveal run seven after a stale fetch', t => {
  const store = load('today-view-store.ts', { '@get-bb/plugin-sdk/app': {} });
  const pane = {}, scroller = { scrollTop: 0 };
  const run = { focus() { document.activeElement = run; } };
  const rows = Array.from({ length: 8 }, (_, i) => ({
    routineId: 'r' + (i + 1), assistantId, assistantName: 'Pal', name: 'Report', nextRunAt: null, problem: 'paused',
  }));
  const snapshot = {
    asOf: 10, pause: pauseSnapshot, approvals: [], urgent: { items: [], trips: [] }, activeWork: [], recentResults: [],
    budgetAndQuotas: { quotas: [] }, routinesHealth: { checks: [], issues: [] }, upcomingRoutines: rows.slice(0, 3),
  };
  let notify, fetching = true;
  const frames = [];
  const globals = {
    document: { body: {}, activeElement: null }, CSS: { escape: id => id },
    MutationObserver: class {
      constructor(fn) { notify = fn; }
      observe(_, options) { assert.ok(options.attributeFilter.includes('data-today-fetching')); }
      disconnect() {}
    },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: fn => frames.push(fn),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
    globalThis[key] = value;
  }
  t.mock.method(window, 'setInterval', () => 1);
  const panel = mount('components/PalsPanel.tsx', 'PalsPanel', react => {
    const mocks = {
      react, sonner: {}, '../rpc.ts': rpc, '../ui-logic.ts': uiLogic, '../i18n.ts': i18n,
      './LocaleContext.tsx': { ...locale, LocaleSwitcher: () => null },
      '../today-view-store.ts': { ...store, useTodayView: () => ['studio'], usePanelWidth: () => 420,
        useDecidedApprovals: () => [], useDismissedApprovals: () => [] },
      '@get-bb/plugin-sdk/app': {
        useBbNavigate: () => ({}), useRpc: () => ({}), experimental_useSidebarThreads: () => ({ threads: [] }),
        experimental_useRpcQuery: ({ method }) => method === 'list' ? { data: [{ id: assistantId, name: 'Pal' }] }
          : { isFetching: fetching, data: { ok: true, data: method === 'todayGet' ? snapshot : method === 'approvalList' ? { items: [] } : null } },
      },
      '../use-assistant-attention.ts': { useInboxCounts: () => ({}), useAttentionSummary: () => ({}) },
      '../use-visible-polling.ts': { useInboxWakeup() {} }, './use-today-action.ts': { useTodayAction: () => ({}) },
      './PanelUi.tsx': { PanelLink: props => React.createElement('a', props) },
      './TodayTeam.tsx': { TodayTeam: () => null }, '@/components/ui/popover': {}, '../panel-session.ts': {},
    };
    for (const name of ['AssistantAvatar', 'AssistantBuilder', 'DecisionsPanel', 'FirstChat', 'InboxPanel', 'MemoryPanel',
      'ProfileEditor', 'RoutinesPanel', 'TemplatesGallery', 'WorkLaunchPanel', 'ActionApprovalCard', 'EmergencyPauseBar']) {
      mocks['./' + name + '.tsx'] = {};
    }
    mocks['./TodaySchedule.tsx'] = load('components/TodaySchedule.tsx', mocks);
    mocks['./TodayPanel.tsx'] = load('components/TodayPanel.tsx', mocks);
    return mocks;
  });
  const render = () => panel.render({ subPath: 'today' }, nodes => {
    const shell = nodes.find(n => n.props.className === 'today-shell');
    nodes[0].props.ref.current = {
      closest: () => pane, clientWidth: 420,
      querySelector(selector) {
        if (selector === '.today-scroll') return scroller;
        if (selector === '.today-schedule') return nodes.find(n => n.props.className === 'today-schedule');
        if (selector === '.today-shell[data-today-fetching="true"]') return shell.props['data-today-fetching'] === 'true';
        if (selector === '[data-today-origin="run:r7"]' && nodes.some(n => n.props['data-today-origin'] === 'run:r7')) return run;
      },
    };
  });
  store.rememberTodayReturn({ view: 'studio', originId: 'run:r7', scrollTop: 520 }, pane);
  render();
  render();
  for (let i = 0; i < 48; i++) frames.shift()?.();
  assert.equal(store.peekTodayReturn(pane)?.originId, 'run:r7');
  snapshot.upcomingRoutines = rows;
  fetching = false;
  render();
  assert.equal(render().nodes.filter(n => n.props.className === 'today-run').length, 8);
  notify();
  assert.equal(document.activeElement, run);
  assert.equal(scroller.scrollTop, 520);
  assert.equal(store.peekTodayReturn(pane), undefined);
});

test('R1 slow Today arrival reveals run seven even after an initially empty schedule', () => {
  const ui = mount('components/TodaySchedule.tsx', 'TodaySchedule', {
    '../today-view-store.ts': { peekTodayReturn: () => ({ originId: 'run:r7' }) },
    './LocaleContext.tsx': locale, '../i18n.ts': i18n, '../ui-logic.ts': uiLogic,
    './PanelUi.tsx': { PanelLink: props => React.createElement('a', props) },
    '@/components/ui/popover': {},
  });
  const data = { asOf: 10, pause: pauseSnapshot, routinesHealth: { checks: [], checkedAt: 10 }, upcomingRoutines: [] };
  const render = () => ui.render({ data, pulse: false });
  render();
  data.upcomingRoutines = Array.from({ length: 8 }, (_, i) => ({
    routineId: 'r' + (i + 1), assistantId, assistantName: 'Pal', name: 'Report', nextRunAt: null, problem: 'paused',
  }));
  data.routinesHealth.checks = [{ routineId: 'r1', localEnabled: false }];
  render();
  const ready = render();
  assert.equal(ready.nodes.filter(n => n.props.className === 'today-run').length, 8);
  assert.ok(ready.find(n => n.props['data-today-origin'] === 'run:r7'));
  const row = JSON.stringify(ready.find(n => n.props.className === 'today-run').props);
  assert.match(row, /localPause/);
  assert.doesNotMatch(row, /"paused"/);
});

test('R1 localized disclosure counts and desktop menu labels', () => {
  for (const [n, runs, results] of [[4, 'запуска', 'итога'], [5, 'запусков', 'итогов'],
    [11, 'запусков', 'итогов'], [21, 'запуск', 'итог'], [22, 'запуска', 'итога']]) {
    for (const [key, word] of [['Runs', runs], ['Results', results]]) {
      const prefix = 'all' + key;
      const label = lang => i18n.t(lang, i18n.pluralKey(lang, n, {
        one: prefix + 'One', few: prefix + 'Few', many: prefix + 'Many',
      }), { count: n });
      assert.equal(label('ru'), 'Все ' + n + ' ' + word);
      assert.equal(label('en'), 'All ' + n + ' ' + key.toLowerCase());
    }
  }
  for (const [component, key] of [['TemplatesGallery', 'templateActionsFor'], ['TodaySchedule', 'upcomingRuns'],
    ['PalsHeader', 'more'], ['RoutinesPanel', 'moreActions'], ['EmergencyPausePill', 'emergencyPause'], ['GlobalSettingsPopover', 'globalSettings']]) {
    const source = readFileSync('components/' + component + '.tsx', 'utf8');
    assert.match(source, new RegExp("<PopoverContent[^>]*aria-label=\\{t\\('" + key + "'"));
  }
  const css = readFileSync('panel.css', 'utf8');
  assert.match(css, /\.pals-inbox-filter-wrap \{[^}]*width: clamp\(112px, 18cqi, 180px\)/);
  assert.match(css, /\.pals-inbox-filter-wrap \.assistants-inbox-filter \{[^}]*margin-inline-start: 0/);
  assert.match(css, /\.today-shell \.assistants-primary:is\(:hover, :focus-visible, :active\) \{ color: var\(--primary-foreground\)/);
  assert.match(css, /:not\(\.assistants-primary\):hover/);
});
