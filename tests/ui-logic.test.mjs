import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { automaticAvatar, lensFinish, resolveAvatarDisplay, validateEmoji } from '../avatars.ts';
import { approvalFormAnswer, approvalFormPayload, assistantsRpc } from '../rpc.ts';
import { assistantsThreadTabRef } from '../handoff-target.ts';
import { createHandoffChannel, newHandoffDraft, stashHandoffDraft, takeHandoffDraft } from '../handoff-store.ts';
import { prepareTemplateInterview, rememberInterview, rememberInterviewLaunch, savedInterviewLaunch, selectedInterview, sessionValue } from '../panel-session.ts';
import {aggregateRoutineBadges, appliedRoutineState, approvalDiffPatch, approvalFormSubmission, approvalTargetDetails, assistantRoute, attentionBadge, automaticRailScope, automationUrl, autonomySaveInput, blueprintConflict, blueprintResultRoute, buildUnifiedDiff,
  builderInputs, editBlueprintProfile, finishSidebarDrag, fullTime, groupProfiles, hostOf, inboxBadge, inboxPath, manualBlueprint, minutesToTime, oneOffDestination,
  interviewComposerSeed, interviewModelCatalogInput, isInterviewComposer, launchModelRoute, launchSelection, latestSettings, modelRouteKey,
  prChip, profileStatus, pushReachText, quietHoursSummary, relativeTime, resolveProfile, runDuration, runOutcome,
  rootStartInput, routineInputs, sessionApplyInput, settingsDraftReset, sidebarDragWidth, sidebarKeyWidth, sidebarViewport, snoozeOptions, syncSidebarRail, timeToMinutes, toggleSidebarRail,
  watchBadge, watchSchedule, watchTime, workOutcomeLabel, workOutcomeTone, workThreadStatus,
  projectModelCatalogInput, templateExportSelection, templatePath, templatePreviewInput,
  assistantTabFirstChatKey, assistantTabGroups, assistantTabRootId, firstHandoffSubmission, handoffFocusedThread, handoffMenuPanel, handoffMessageSource,
  decisionDetailInput, decisionListInput, handoffSourceAllowed, handoffTabVisible, rootAttention, setAssistantsTabScreen,
  routineTime, todayChatAttention, todayInputs, normalizeWatchTargetConfig, clusterScheduleMarkers, chunkIds, shortSha, decisionPolicyLabel} from '../ui-logic.ts';
import { architectBlueprint, assistantId, composerRequest, profileInput } from './fixtures.mjs';
import { consumePauseConfirm, requestPauseConfirm } from '../today-view-store.ts';

const interviewId = '78442b8c-9015-485d-92a6-ba98fbd5c3ca';
const requestId = 'a4ec9436-b938-4bcf-8b65-f9e24bf3ae08';

test('routine time distinguishes unchecked, disabled, same-day and later launches', () => {
  const at = new Date(2026, 10, 27, 16).getTime();
  assert.equal(routineTime({ nextRunAt: null, scheduleState: 'unknown' }, at), 'Время уточняется');
  assert.equal(routineTime({ nextRunAt: null, scheduleState: 'unscheduled' }, at), 'Без расписания');
  assert.equal(routineTime({ nextRunAt: at, scheduleState: 'scheduled' }, at), '16:00');
  assert.match(routineTime({ nextRunAt: at + 86400000, scheduleState: 'scheduled' }, at), /28.*16:00/);
});

test('Today groups chats that need attention by active Pal, with waiting chats first', () => {
  const waiting = { id: 'thr_waiting', archived: false };
  const unread = { id: 'thr_unread', archived: false };
  const archived = { id: 'thr_archived', archived: true };
  const quiet = { id: 'thr_quiet', archived: false };
  const profiles = [unread, archived, waiting, quiet];
  const attention = { pendingRoots: 1, unreadRoots: 1, byAssistant: {
    [waiting.id]: { pendingRoots: 1, unreadRoots: 0 },
    [unread.id]: { pendingRoots: 0, unreadRoots: 1 },
    [archived.id]: { pendingRoots: 1, unreadRoots: 0 },
  } };
  const groups = [
    { tone: 'warning', label: 'todayWaitingForReply', profiles: [waiting] },
    { tone: 'unread', label: 'todayUnreadChats', profiles: [unread] },
  ];
  assert.deepEqual(todayChatAttention(profiles, attention), groups);
  assert.deepEqual(todayChatAttention(profiles, { ...attention, pendingRoots: 0 }), [groups[1]]);
  assert.deepEqual(todayChatAttention([], attention), groups.map(group => ({ ...group, profiles: [] })));
  assert.deepEqual(todayChatAttention(profiles, { ...attention, pendingRoots: 0, unreadRoots: 0 }), []);
  assert.deepEqual(todayChatAttention(profiles), []);
});

test('approval targets show the exact repository, PR, branch and applicable merge method', () => {
  const scope = { title: 'Approve', plan: ['Check'], risk: 'Low',
    target: { repo: 'acme/widgets', prNumber: 42, ref: 'refs/heads/fix', headSha: 'a'.repeat(40) } };
  const destination = 'acme/widgets · #42 · refs/heads/fix';
  assert.equal(approvalTargetDetails({ ...scope, kind: 'pr_merge' }), destination + ' · squash');
  assert.equal(approvalTargetDetails({ ...scope, kind: 'pr_merge', target: { ...scope.target, mergeMethod: 'rebase' } }),
    destination + ' · rebase');
  assert.equal(approvalTargetDetails({ ...scope, kind: 'pr_ready' }), destination + ' · без слияния');
  assert.equal(approvalTargetDetails({ ...scope, kind: 'git_commit', target: { ref: 'feature' } }), 'feature');
  assert.equal(approvalTargetDetails({ ...scope, kind: 'pr_create', target: { repo: 'acme/widgets', ref: 'feature' } }),
    'acme/widgets · feature');
});

test('today and decisions routes support the dashboard and a validated assistant filter', () => {
  assert.deepEqual(assistantRoute('today'), { kind: 'today' });
  assert.deepEqual(assistantRoute('decisions'), { kind: 'decisions' });
  assert.deepEqual(assistantRoute('decisions/' + assistantId), { kind: 'decisions', assistantId });
  for (const invalid of ['today/more', 'decisions/unknown', 'decisions/thr_ok/more', 'decisions/thr_bad%2Fid', 'decisions/']) {
    assert.deepEqual(assistantRoute(invalid), { kind: 'missing' }, invalid);
  }
});

test('today and decision journal RPC inputs satisfy strict JSON before round-tripping', () => {
  const filters = { assistantId, action: 'approval', policy: 'quota', outcome: 'deferred', since: 0, until: 200 };
  const invocations = [
    ['todayGet', todayInputs.snapshot()],
    ['todayRefreshRoutines', todayInputs.routines()],
    ['quotaList', todayInputs.quotas()],
    ['approvalDecide', todayInputs.approval(requestId, 0, requestId, 'approve', ' ')],
    ['approvalDecide', todayInputs.approval(requestId, 2, requestId, 'deny', ' revise ')],
    ['pauseSet', todayInputs.pause(0, requestId, true, true)],
    ['pauseSet', todayInputs.pause(0, requestId, true, false)],
    ['pauseSet', todayInputs.pause(1, requestId, false)],
    ['pauseResumeRoutines', todayInputs.resume(1, requestId, ['routine_' + 'a'.repeat(32)])],
    ['globalSettingsSave', todayInputs.settings(1, requestId, 2, 30)],
    ['decisionList', decisionListInput({})],
    ['decisionList', decisionListInput(filters, 'page')],
    ['decisionGet', decisionDetailInput(requestId)],
  ];
  for (const [method, input] of invocations) {
    const json = JSON.parse(JSON.stringify(z.json().parse(input)));
    assert.deepEqual(assistantsRpc[method].input.parse(json), input, method);
  }
  assert.equal(Object.hasOwn(invocations[3][1], 'note'), false);
  assert.equal(invocations[4][1].note, 'revise');
  assert.equal(Object.hasOwn(invocations[7][1], 'stopRunning'), false);
  assert.equal(todayInputs.pause(0, requestId, true).stopRunning, true);
  assert.equal(todayInputs.pause(0, requestId, true, false).stopRunning, false);
  assert.deepEqual(invocations[10][1], {});
  assert.deepEqual(invocations[11][1], { ...filters, cursor: 'page' });
});

test('chat session apply sends confirmed clear as strict JSON', () => {
  const expectedDigest = 'a'.repeat(64);
  const payload = sessionApplyInput(assistantId, expectedDigest, requestId);
  assert.deepEqual(payload, { assistantId, expectedDigest, requestId, mode: 'clear', confirm: true });
  const encoded = JSON.stringify(z.json().parse(payload));
  assert.deepEqual(assistantsRpc.sessionApply.input.parse(JSON.parse(encoded)), payload);
});

test('approval form replies carry only the proof, choice and an optional nonblank note', () => {
  const proof = { approvalId: interviewId, nonce: requestId, hash: 'a'.repeat(64) };
  const payload = approvalFormPayload.parse({ ...proof, kind: 'git_commit', title: 'Коммит', plan: ['Проверить diff'],
    risk: 'Низкий', expiresAt: 20, diffExcerpt: '+ <script>text</script>' });
  for (const [choice, note, fields] of [['approve', '  ', {}], ['deny', ' Нужно уточнение ', { note: 'Нужно уточнение' }]]) {
    const answer = approvalFormSubmission(payload, choice, note);
    assert.deepEqual(answer, { ...proof, choice, ...fields });
    assert.deepEqual(approvalFormAnswer.parse(JSON.parse(JSON.stringify(z.json().parse(answer)))), answer);
  }
});

test('autonomy read, save and reset payloads are JSON-safe with and without promotion confirmation', () => {
  const policy = { level: 'L1', dailyBudget: 3, loopWindowHours: 6, quotaFloorPct: 0, quotaAction: 'reject', respectQuiet: false,
    allowedTellThreads: ['thr_orchestrator'], egressScope: 'allowlist_and_children', dailyEgressLimit: 20 };
  const save = autonomySaveInput(assistantId, 12, requestId, policy, false);
  const promote = autonomySaveInput(assistantId, 12, requestId, { ...policy, level: 'L3' }, true);
  assert.deepEqual(save, { assistantId, expectedRevision: 12, requestId, ...policy });
  assert.equal(Object.hasOwn(save, 'confirm'), false);
  assert.equal(promote.confirm, true);
  for (const [method, input] of [['autonomyGet', { assistantId }], ['autonomySave', save], ['autonomySave', promote],
    ['autonomyResetTrip', { assistantId, expectedRevision: 12, requestId }]]) {
    assert.deepEqual(assistantsRpc[method].input.parse(JSON.parse(JSON.stringify(z.json().parse(input)))), input, method);
  }
});

test('message actions bind the original thread and steer sequence, and quarantine oversized selections', () => {
  const threadId = 'thr_source';
  const ctx = { threadId, message: { threadId, id: 'msg_4', experimental_messageSeq: 4, sourceSeqEnd: 9, text: 'private text' } };
  const source = { kind: 'message', threadId, messageId: 'msg_4', seq: 4 };
  assert.deepEqual(handoffMessageSource(ctx), { source });
  assert.deepEqual(handoffMessageSource({ ...ctx, selectedText: '😀'.repeat(6000) }),
    { source: { ...source, selectedText: '😀'.repeat(6000) } });
  assert.deepEqual(handoffMessageSource({ ...ctx, selectedText: '😀'.repeat(6001) }), { source, selectionTooLong: true });
  assert.equal(handoffMessageSource({ ...ctx, threadId: 'thr_wrong' }), null);
  assert.equal(handoffMessageSource({ ...ctx, message: { ...ctx.message, experimental_messageSeq: 0 } }), null);
});

test('the menu can route to a fixed tab only for an unambiguous focused thread', () => {
  const left = { threadId: 'thr_left', isFocused: false };
  const right = { threadId: 'thr_right', isFocused: true };
  assert.equal(handoffFocusedThread('thr_right', null), 'thr_right');
  assert.equal(handoffFocusedThread('thr_left', { panes: [left, right] }), 'thr_right');
  assert.equal(handoffFocusedThread('thr_left', { panes: [left, { ...right, isFocused: false }] }), null);
  assert.equal(handoffFocusedThread('thr_left', { panes: [{ ...left, isFocused: true }, right] }), null);
  assert.equal(handoffFocusedThread('thr_left', { panes: [left, { ...right, threadId: null }] }), null);
  const panel = {};
  assert.equal(handoffMenuPanel(panel, 'thr_right', 'thr_left', 'thr_right'), null);
  assert.equal(handoffMenuPanel(panel, 'thr_right', 'thr_right', 'thr_left'), null);
  assert.equal(handoffMenuPanel(panel, 'thr_right', 'thr_right', 'thr_right'), panel);
});

test('handoff draft targets are private to their source and claimable once; split channels keep comments independent', () => {
  const current = newHandoffDraft({ kind: 'message', threadId: 'thr_a', seq: 4, messageId: 'msg_4', selectedText: 'private' },
    { initiator: null });
  const incoming = newHandoffDraft({ kind: 'thread', threadId: 'thr_a' }, { initiator: null });
  const target = stashHandoffDraft(current);
  assert.deepEqual(target, { v: 1, draftId: current.id, sourceThreadId: 'thr_a' });
  assert.equal(takeHandoffDraft({ ...target, sourceThreadId: 'thr_b' }), undefined);
  assert.equal(takeHandoffDraft(target), current);
  assert.equal(takeHandoffDraft(target), undefined);
  const left = createHandoffChannel(), right = createHandoffChannel();
  const events = [];
  const unsubscribe = left.subscribe(() => events.push(left.snapshot()));
  left.open(current);
  left.update(current.id, { comment: 'Черновик' });
  left.open(incoming);
  assert.equal(left.snapshot().incoming, incoming);
  assert.equal(right.snapshot().active, null);
  left.keep();
  assert.equal(left.snapshot().active.comment, 'Черновик');
  left.open(incoming);
  left.update(current.id, { sending: true });
  left.replace();
  assert.equal(left.close(), undefined);
  assert.equal(left.snapshot().active.draft, current);
  left.update(current.id, { sending: false });
  left.replace();
  assert.equal(left.snapshot().active.draft, incoming);
  assert.equal(left.snapshot().active.comment, '');
  assert.equal(events.length, 8);
  unsubscribe();
});

test('editing a recipient or a source before typing keeps that draft across incoming targets', () => {
  const channel = createHandoffChannel();
  const draft = newHandoffDraft({ kind: 'message', threadId: 'thr_a', seq: 4, messageId: 'msg_a' },
    { initiator: null, selectionTooLong: true });
  channel.open(draft);
  const edited = { ...draft, selectionTooLong: undefined, assistantId };
  channel.edit(edited);
  const { input, sendAt, ...execution } = composerRequest;
  channel.update(draft.id, { execution });
  channel.open(newHandoffDraft({ kind: 'thread', threadId: 'thr_b' }, { initiator: null }));
  assert.ok(channel.snapshot().incoming);
  channel.keep();
  assert.deepEqual(channel.snapshot().active.draft, edited);
  assert.deepEqual(channel.snapshot().active.execution, execution);
  channel.edit({ ...edited, assistantId: 'asst_other' });
  assert.equal(channel.snapshot().active.execution, undefined);
});

test('first-chat settings accept the edited instruction and preserve SDK execution options', () => {
  const { input: _input, sendAt: _sendAt, ...execution } = composerRequest;
  const request = { ...execution, input: [{ type: 'text', text: '  Проверьте\r\nчертёж', mentions: [] }] };
  assert.deepEqual(firstHandoffSubmission(request), { execution, comment: 'Проверьте\nчертёж' });
  for (const patch of [{ sendAt: Date.now() }, { input: [...request.input, ...composerRequest.input.slice(1)] },
    { input: [{ ...request.input[0], text: '  ' }] }, { input: [{ ...request.input[0], text: '😀'.repeat(2001) }] },
    { input: [{ ...request.input[0], mentions: [{ resource: { kind: 'thread' } }] }] },
    { providerId: '' }]) assert.equal(firstHandoffSubmission({ ...request, ...patch }), null);
});

test('the Assistants fixed tab accepts only a v1 handoff target with two nonempty identifiers', () => {
  const { id, context, availability, experimental_target: { validate } } = assistantsThreadTabRef;
  assert.deepEqual({ id, context, availability }, { id: 'pals', context: { kind: 'thread' }, availability: 'fixed' });
  const target = { v: 1, draftId: 'draft_a', sourceThreadId: 'thr_a' };
  assert.equal(validate(z.json().parse(target)), true);
  assert.equal(validate(JSON.parse(JSON.stringify(target))), true);
  for (const value of [null, [], 'draft_a', {}, { ...target, v: 2 }, { ...target, v: '1' },
    { ...target, draftId: '' }, { ...target, sourceThreadId: ' ' }, { ...target, extra: undefined },
    { v: 1, draftId: 'draft_a', extra: 'thr_a' }]) assert.equal(validate(value), false);
});

test('the Assistants tab stays visible when the composer refetches eligibility for the same thread', () => {
  const data = { ok: true, data: { eligible: [{ threadId: 'thr_a', allowed: true }] } };
  const ready = { data, error: null, isLoading: false, isFetching: false };
  assert.equal(handoffTabVisible('thr_a', ready), true);
  assert.equal(handoffTabVisible('thr_a', { ...ready, isFetching: true }), true);
});

test('tab visibility requires a matching allowed decision and the composer requires a fresh decision', () => {
  const data = { ok: true, data: { eligible: [{ threadId: 'thr_a', allowed: true }, { threadId: 'thr_b', allowed: false }] } };
  const ready = { data, error: null, isLoading: false, isFetching: false };
  const refetching = { ...ready, isFetching: true };
  assert.equal(handoffSourceAllowed('thr_a', ready), true);
  assert.equal(handoffSourceAllowed('thr_a', refetching), false);
  for (const id of ['thr_b', 'thr_missing']) assert.equal(handoffTabVisible(id, refetching), false);
  for (const patch of [
    { isLoading: true, data: undefined }, { error: new Error() }, { data: { ok: false } },
    { data: { ok: true, data: { eligible: [{ threadId: 'thr_a', allowed: false }] } } },
  ]) assert.equal(handoffTabVisible('thr_a', { ...refetching, ...patch }), false);
});

test('the thread tab preserves independent screens during A → B → A and mounts only the visible selected root', () => {
  const a = { id: 'asst_a', threadId: 'thr_root_a', archived: false };
  const b = { id: 'asst_b', threadId: 'thr_root_b', archived: false };
  const list = { kind: 'list' };
  const select = (profiles, source, profile) => setAssistantsTabScreen(profiles, source, { kind: 'profile', assistantId: profile.id });
  const first = select(new Map(), 'thr_a', a);
  assert.equal(assistantTabRootId(true, first.get('thr_a'), a), a.threadId);
  assert.equal(assistantTabRootId(true, first.get('thr_b') ?? list, a), null);
  const both = select(first, 'thr_b', b);
  assert.equal(assistantTabRootId(true, both.get('thr_b'), b), b.threadId);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), a), a.threadId);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), a, true), null);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), { ...a, rootUnavailable: true }), null);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), { ...a, rootStartPending: true }), null);
  assert.equal(assistantTabRootId(false, both.get('thr_a'), a), null);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), b), null);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), { ...a, archived: true }), null);
  assert.equal(assistantTabRootId(true, both.get('thr_a'), { ...a, threadId: null }), null);
  const handoff = { kind: 'handoff', assistantId: a.id };
  const composing = setAssistantsTabScreen(both, 'thr_a', handoff);
  assert.equal(assistantTabRootId(true, composing.get('thr_a'), a), null);
  assert.equal(composing.get('thr_a'), handoff);
  assert.equal(composing.get('thr_b'), both.get('thr_b'));
  assert.equal(setAssistantsTabScreen(composing, 'thr_a', list).has('thr_a'), false);
  assert.notEqual(assistantTabFirstChatKey('thr_a', a.id), assistantTabFirstChatKey('thr_b', a.id));
  assert.notEqual(assistantTabFirstChatKey('thr_a', a.id), assistantTabFirstChatKey('thr_a', b.id));
});

test('the thread tab offers confirmed active profiles and clean drafts and prioritizes pending root attention', () => {
  const draft = { id: 'draft', threadId: null, updatedAt: 1, archived: false };
  const active = { ...draft, id: 'active', threadId: 'thr_root' };
  assert.deepEqual(assistantTabGroups([draft, active, { ...active, id: 'archive', archived: true },
    { ...draft, id: 'unavailable', rootUnavailable: true }, { ...draft, id: 'pending', rootStartPending: true }]),
  { active: [active], draft: [draft] });
  assert.equal(rootAttention({ pendingRoots: 1, unreadRoots: 1 }).tone, 'warning');
  assert.equal(rootAttention({ pendingRoots: 0, unreadRoots: 1 }).tone, 'neutral');
  assert.equal(rootAttention({ pendingRoots: 0, unreadRoots: 0 }), undefined);
});

test('gallery, manual, template preview, edit and both adaptation routes are distinct', () => {
  const builtin = 'builtin:releases', user = 'user:' + requestId;
  assert.deepEqual(assistantRoute('new'), { kind: 'new' });
  for (const mode of ['interview', 'manual'])
    assert.deepEqual(assistantRoute('new/' + mode), { kind: 'new-builder', mode });
  for (const view of ['template', 'adapt', 'edit'])
    for (const templateId of [builtin, user])
      assert.deepEqual(assistantRoute(templatePath(templateId, view).split('/').map(encodeURIComponent).join('/')),
        { kind: 'template', view, templateId });
  assert.deepEqual(assistantRoute(assistantId + '/adapt'), { kind: 'profile', id: assistantId, view: 'adapt' });
  for (const path of ['new/adapt', 'new/template/user%3Ainvalid', 'new/edit/builtin%3Afoo%2Fbar',
    'new/adapt/' + assistantId, 'new/interview/extra', assistantId + '/adapt/extra'])
    assert.deepEqual(assistantRoute(path), { kind: 'missing' }, path);
});

test('the rail follows the viewport boundaries and parsed builder and adaptation routes', () => {
  const ordinary = ['', assistantId, assistantId + '/edit', assistantId + '/routines', assistantId + '/memory',
    assistantId + '/work', 'inbox', 'inbox/item/item_test', assistantId + '/inbox/resolved',
    'new/template/builtin%3Areleases', 'new/edit/user%3A' + requestId, 'new/adapt'];
  const builders = ['new', 'new/interview', 'new/manual', 'new/adapt/builtin%3Areleases', assistantId + '/adapt'];
  const viewportCases = [[767, 'mobile', false, false], [768, 'narrow', true, true],
    [1279, 'narrow', true, true], [1280, 'wide', false, true]];
  for (const [width, viewport, autoOrdinary, autoBuilder] of viewportCases) {
    assert.equal(sidebarViewport(width), viewport);
    for (const [paths, automatic] of [[ordinary, autoOrdinary], [builders, autoBuilder]]) {
      for (const path of paths) {
        assert.equal(automaticRailScope(sidebarViewport(width), assistantRoute(path), path),
          automatic ? `${viewport}:${path}` : undefined, `${width}px /${path}`);
      }
    }
  }
});

test('automatic rail overrides are scoped to the viewport band and full route', () => {
  const scope = (width, path) => automaticRailScope(sidebarViewport(width), assistantRoute(path), path);
  for (const path of ['new', 'new/adapt/builtin%3Areleases', assistantId + '/adapt']) {
    assert.equal(scope(900, path), scope(1100, path));
    assert.notEqual(scope(1279, path), scope(1280, path));
    assert.equal(scope(1280, path), scope(1440, path));
    assert.equal(scope(767, path), undefined);
  }
  assert.notEqual(scope(1280, 'new/interview'), scope(1280, 'new/manual'));
  assert.notEqual(scope(1280, 'new/adapt/builtin%3Areleases'), scope(1280, 'new/adapt/builtin%3Adocs'));
  assert.notEqual(scope(900, assistantId), scope(900, 'inbox'));
  assert.equal(scope(1280, assistantId), undefined);

  for (const preferredCollapsed of [true, false]) {
    const saved = { expanded: false, preferredCollapsed };
    const narrow = scope(900, 'new');
    const automatic = syncSidebarRail(saved, narrow);
    const expanded = toggleSidebarRail(automatic);
    assert.deepEqual(expanded, { autoScope: narrow, expanded: true, preferredCollapsed });
    assert.equal(syncSidebarRail(expanded, scope(1100, 'new')), expanded);
    assert.deepEqual(toggleSidebarRail(expanded), automatic);

    for (const next of [scope(1280, 'new'), scope(900, 'new/manual'), scope(1280, assistantId), scope(767, 'new')]) {
      const left = syncSidebarRail(expanded, next);
      assert.deepEqual(left, { autoScope: next, expanded: false, preferredCollapsed });
      assert.deepEqual(syncSidebarRail(left, narrow), automatic);
    }
    assert.equal(toggleSidebarRail(saved).preferredCollapsed, !preferredCollapsed);
  }
});

test('the right splitter grows towards the left and clamps pointer and keyboard widths', () => {
  assert.equal(sidebarDragWidth(264, 500, 460), 304);
  assert.equal(sidebarDragWidth(264, 500, 540), 224);
  assert.equal(sidebarDragWidth(264, 500, 0), 360);
  assert.equal(sidebarDragWidth(264, 500, 1000), 220);

  for (const [key, regular, shifted] of [['ArrowLeft', 272, 296], ['ArrowRight', 256, 232],
    ['Home', 220, 220], ['End', 360, 360], ['Tab', undefined, undefined]]) {
    assert.equal(sidebarKeyWidth(264, key, false), regular, key);
    assert.equal(sidebarKeyWidth(264, key, true), shifted, key);
  }
  assert.equal(sidebarKeyWidth(356, 'ArrowLeft', true), 360);
  assert.equal(sidebarKeyWidth(224, 'ArrowRight', true), 220);
});

test('splitter cancellation restores the starting width without saving the preview', () => {
  const drag = { startWidth: 264, startX: 500, latestWidth: 304 };
  assert.deepEqual(finishSidebarDrag(drag, 'pointercancel', 460), { width: 264, save: false });
  assert.deepEqual(finishSidebarDrag(drag, 'pointerup', 440), { width: 324, save: true });
  assert.deepEqual(finishSidebarDrag(drag, 'lostpointercapture', 440), { width: 304, save: true });
});

test('template preview parameters and default export choices survive JSON transport', () => {
  const route = { kind: 'host', hostId: 'host_test' };
  const utc = templatePreviewInput('builtin:docs', 1, route);
  const local = templatePreviewInput('builtin:docs', 1, route, 'Europe/Moscow');
  assert.equal(Object.hasOwn(utc, 'timezone'), false);
  assert.deepEqual(local, { ...utc, timezone: 'Europe/Moscow' });
  for (const input of [utc, local]) assert.deepEqual(assistantsRpc.templatePreview.input.parse(z.json().parse(input)), input);
  const exported = templateExportSelection(assistantId);
  assert.deepEqual(assistantsRpc.templateSavePreview.input.parse(z.json().parse(exported)), exported);
  assert.deepEqual(exported, {
    assistantId, selection: { instructions: true, avatar: true, push: true },
    memoryIds: [], seedIds: [], routineIds: [], includeTargets: false, modelMode: 'tier', includePlacement: false,
  });
});

test('the project picker pages the selected checkout and probes only its selected provider', () => {
  const route = { kind: 'host', projectId: 'proj_one', hostId: 'host_one' };
  const value = { providerId: 'workspace', model: 'vendor/model', reasoningLevel: 'medium' };
  const cursor = 'a'.repeat(64) + '.25';
  for (const [provider, page, filter] of [['', undefined, {}], ['workspace', cursor,
    { providerId: 'workspace', selectedModel: value.model, cursor }], ['other', undefined, { providerId: 'other' }]]) {
    const input = projectModelCatalogInput(route, provider, value, page);
    assert.deepEqual(assistantsRpc.modelCatalog.input.parse(z.json().parse(input)), { route, tier: 'balanced', ...filter });
  }
});

test('reopening the builder restores the selected interview or a fresh composer in this session', () => {
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
  } });
  try {
    assert.equal(selectedInterview(), undefined);
    rememberInterview(interviewId);
    assert.equal(selectedInterview(), interviewId);
    rememberInterview(null);
    assert.equal(selectedInterview(), null);
    rememberInterview(undefined);
    assert.equal(selectedInterview(), undefined);
    const suffix = '.template.builtin:review', selected = 'bb-pals.interview.selected' + suffix;
    sessionValue(selected, interviewId);
    prepareTemplateInterview('builtin:review');
    assert.equal(sessionValue(selected), '');
    const composer = sessionValue('bb-pals.interview.composer' + suffix);
    assert.ok(composer);
    sessionValue(selected, interviewId);
    sessionValue('bb-pals.interview.pending' + suffix, requestId);
    prepareTemplateInterview('builtin:review');
    assert.equal(sessionValue(selected), interviewId);
    assert.equal(sessionValue('bb-pals.interview.composer' + suffix), composer);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  }
});

test('the builder restores the manual execution selection before submit, scoped to its draft and route', t => {
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'sessionStorage', previous) : delete globalThis.sessionStorage);
  const draftKey = 'assistant-interview-test';
  const manual = launchSelection({ ...composerRequest,
    projectId: 'proj_test', environment: { type: 'reuse', environmentId: 'env_manual' },
    model: 'anthropic/claude-opus-5-5', providerId: 'opencode2', reasoningLevel: 'medium',
    permissionMode: 'accept-edits', serviceTier: 'fast',
  });
  const route = launchModelRoute(manual);
  assert.deepEqual(route, { kind: 'environment', environmentId: 'env_manual' });
  assert.equal(isInterviewComposer('bb.promptbox.contents-plugin-draft-' + draftKey + '-3', draftKey), true);
  assert.equal(isInterviewComposer('bb.promptbox.contents-plugin-draft-' + draftKey + '-2-3', draftKey), false);
  assert.ok(!Object.hasOwn(manual, 'input'));
  rememberInterviewLaunch(draftKey, { selection: manual, manual: true });
  assert.deepEqual(savedInterviewLaunch(draftKey), { selection: manual, manual: true });
  assert.equal(savedInterviewLaunch('other-draft'), undefined);
  const later = { ...manual, environment: { type: 'host', hostId: 'host_lm', workspace: { type: 'unmanaged', path: null } } };
  rememberInterviewLaunch(draftKey, { selection: later, manual: false });
  assert.deepEqual(savedInterviewLaunch(draftKey), { selection: later, manual: false });
  assert.deepEqual(savedInterviewLaunch(draftKey, modelRouteKey(route)), { selection: manual, manual: true });
  assert.equal(savedInterviewLaunch(draftKey, modelRouteKey(launchModelRoute(later))), undefined);
  rememberInterviewLaunch(draftKey, { selection: { ...manual, model: 'provider-default', permissionMode: 'auto' }, manual: false });
  assert.deepEqual(savedInterviewLaunch(draftKey), { manual: true, selection: { ...manual, permissionMode: 'auto' } });
  const seed = interviewComposerSeed(manual, manual, manual.permissionMode);
  assert.deepEqual(z.json().parse(seed), {
    defaultProjectId: 'proj_test', defaultEnvironment: manual.environment, defaultProviderId: 'opencode2',
    defaultModel: manual.model, defaultReasoningLevel: 'medium', defaultServiceTier: 'fast', defaultPermissionMode: 'accept-edits',
  });
  const check = interviewModelCatalogInput(route, manual, true);
  assert.deepEqual(assistantsRpc.modelCatalog.input.parse(z.json().parse(check)), check);
});

test('nested provider JSON retains array positions and omits absent object fields on the composer wire', () => {
  const environment = { type: 'provider', environmentProviderId: 'provider', inputs: { list: [undefined, , { a: undefined, b: 1 }] } };
  const request = { ...composerRequest, environment };
  for (const input of [rootStartInput(assistantId, request), builderInputs.interviewStart(requestId, request)]) {
    assert.deepEqual(z.json().parse(input).request.environment.inputs, { list: [null, null, { b: 1 }] });
  }
});

test('every builder UI call omits absent optional values before BB and strict RPC validation', () => {
  const request = { ...composerRequest, serviceTier: undefined, sendAt: undefined,
    executionInputSources: { ...composerRequest.executionInputSources, serviceTier: undefined },
    input: composerRequest.input.map(part => ({ ...part, visibility: undefined })),
  };
  const blueprint = structuredClone(architectBlueprint);
  blueprint.profile.preferences.model = { providerId: 'codex', model: 'test', reasoningLevel: 'high', serviceTier: undefined };
  const calls = {
    modelCatalog: interviewModelCatalogInput({ kind: 'host', hostId: 'host_lm', projectId: undefined }),
    interviewActive: builderInputs.interviewActive(),
    interviewStart: builderInputs.interviewStart(requestId, request),
    interviewGet: builderInputs.interviewGet(interviewId),
    interviewArchive: builderInputs.interviewArchive({ interviewId, revision: 4, state: 'open', threadId: 'thr_interview' }),
    blueprintGet: builderInputs.blueprintGet(interviewId),
    blueprintEdit: builderInputs.blueprintEdit(interviewId, 2, blueprint),
    blueprintApply: builderInputs.blueprintApply(interviewId, 2, requestId),
  };
  for (const [method, input] of Object.entries(calls)) {
    assert.deepEqual(assistantsRpc[method].input.parse(z.json().parse(input)), input, method);
  }
  assert.equal(Object.hasOwn(calls.interviewStart.request, 'serviceTier'), false);
  assert.equal(Object.hasOwn(calls.blueprintEdit.blueprint.profile.preferences.model, 'serviceTier'), false);
  assert.equal(Object.hasOwn(request, 'serviceTier'), true);
  assert.deepEqual(calls.interviewArchive, { interviewId, expectedRevision: 4 });
});

test('adaptation UI builds JSON-only start, scope, diff confirmation and apply requests', () => {
  const templateId = 'builtin:releases';
  const seed = { kind: 'watcher', name: 'Local seed', trigger: null, watchConfig: undefined };
  const draft = { ...architectBlueprint, routines: [], routineSeeds: [seed], modelRationale: undefined };
  const blueprint = { version: 1, outcome: 'update_assistant', profile: draft.profile, rationale: draft.rationale,
    push: draft.push, modelRationale: undefined, memoryOps: [{ block: draft.memory[0], expectedRevision: null }],
    seedOps: [{ seed, seedId: requestId, expectedRevision: 1 }] };
  const snapshot = { interviewId, revision: 3, baseDigest: 'a'.repeat(64), currentDigest: 'b'.repeat(64),
    profileRevision: 4, instructionsRevision: 3, pushRevision: 0, currentRootId: 'thr_root', blueprint,
    diff: { memory: [{ currentRevision: 2 }], seeds: [{ currentRevision: null }] } };
  const calls = [
    ['interviewActive', builderInputs.interviewActive({ targetAssistantId: assistantId })],
    ['interviewActive', builderInputs.interviewActive({ templateId })],
    ['interviewStart', builderInputs.interviewStart(requestId, composerRequest, { targetAssistantId: assistantId })],
    ['interviewStart', builderInputs.interviewStart(requestId, composerRequest, { templateId, expectedRevision: 1,
      route: { kind: 'host', hostId: 'host_lm' }, draft })],
    ['blueprintEdit', builderInputs.blueprintEdit(interviewId, 3, blueprint)],
    ['blueprintRebase', builderInputs.blueprintRebase(snapshot)],
    ['blueprintApply', builderInputs.blueprintApply(interviewId, 3, requestId, snapshot)],
    ['blueprintApply', builderInputs.blueprintApply(interviewId, 3, requestId, { ...snapshot, currentRootId: null })],
  ];
  for (const [method, input] of calls) {
    assert.deepEqual(assistantsRpc[method].input.parse(z.json().parse(input)), input, method);
    assert.deepEqual(JSON.parse(JSON.stringify(input)), input, method);
  }
  assert.equal(Object.hasOwn(calls[3][1], 'route'), false);
  assert.equal(calls[5][1].blueprint.memoryOps[0].expectedRevision, 2);
  assert.deepEqual(calls[5][1].blueprint.seedOps[0], { seed: { kind: 'watcher', name: 'Local seed', trigger: null },
    seedId: null, expectedRevision: null });
  assert.deepEqual(calls[6][1], { interviewId, expectedRevision: 3, requestId, baseDigest: snapshot.baseDigest,
    expectedProfileRevision: 4, expectedInstructionsRevision: 3, expectedPushRevision: 0, confirmedRootId: 'thr_root' });
  assert.equal(calls[7][1].confirmedRootId, null);
});

test('manual profile fields retain the exact interviewed revision, memory, push, and both routines', () => {
  const draft = { blueprint: architectBlueprint, revision: 2 };
  const imported = manualBlueprint(draft);
  assert.deepEqual(imported, draft);
  const manualProfile = { ...imported.blueprint.profile, name: 'Name edited by hand',
    instructions: 'SOP edited by hand', avatar: null,
    preferences: { projectId: 'proj_test', hostId: 'host_test', model: null } };
  const manual = editBlueprintProfile(imported.blueprint, manualProfile);
  assert.deepEqual(manual, { ...architectBlueprint, profile: manualProfile });
  assert.deepEqual(builderInputs.blueprintEdit(interviewId, imported.revision, manual),
    { interviewId, expectedRevision: 2, blueprint: manual });
  assert.equal(manualBlueprint({ blueprint: { outcome: 'one_off' }, revision: 1 }), undefined);
  assert.equal(blueprintConflict(draft, 2), undefined);
  assert.equal(blueprintConflict(draft, 2, 3), 3);
  assert.equal(blueprintConflict(draft, 4, 3), 4);
  assert.equal(blueprintConflict(undefined, 4), undefined);
  assert.deepEqual(draft, { blueprint: architectBlueprint, revision: 2 });
});

test('builder result links and live recovery actions follow the outcome and each routine status', () => {
  const failed = { routineId: 'routine_' + 'a'.repeat(32), name: 'Watcher', kind: 'watcher', status: 'failed', message: 'Rejected.' };
  const waiting = { routineId: 'routine_' + 'b'.repeat(32), name: 'Ritual', kind: 'ritual', status: 'waiting_root' };
  assert.equal(blueprintResultRoute({ outcome: 'new_assistant', assistantId, routines: [failed, waiting] }), assistantId);
  assert.equal(blueprintResultRoute({ outcome: 'add_routine', assistantId, routine: waiting }), assistantId + '/routines');
  const adapted = { outcome: 'update_assistant', assistantId, profileRevision: 1, changedMemoryKeys: [], seedIds: [] };
  assert.equal(blueprintResultRoute(adapted), assistantId);
  assert.equal(blueprintResultRoute({ ...adapted, seedIds: [requestId] }), assistantId + '/routines');
  const oneOff = { outcome: 'one_off', initialPrompt: 'Check once.', preferences: profileInput.preferences };
  const launch = { initialPrompt: oneOff.initialPrompt, preferences: oneOff.preferences, draftKey: 'assistant-one-off-' + interviewId };
  assert.deepEqual(oneOffDestination({ ...oneOff, destination: 'bb' }, interviewId), launch);
  assert.deepEqual(oneOffDestination({ ...oneOff, destination: 'work', assistantId }, interviewId), launch);

  const live = { state: 'failed', actions: ['retry'] };
  assert.deepEqual(appliedRoutineState(failed, live, false), { status: 'failed', retry: true, openRoot: false, message: 'Rejected.' });
  assert.equal(appliedRoutineState(failed, { ...live, state: 'uncertain' }, false).retry, true);
  assert.deepEqual(appliedRoutineState(waiting, undefined, false), { status: 'waiting_root', openRoot: true, retry: false, message: undefined });
  assert.equal(appliedRoutineState(waiting, { ...live, state: 'waiting_root' }, true).retry, true);
  assert.deepEqual(appliedRoutineState(failed, { ...live, state: 'ready', actions: [] }, true),
    { status: 'ready', retry: false, openRoot: false, message: undefined });
});

test('attention badge retains exact counts, semantic tones and a stale breakdown', () => {
  const neutral = { open: 0, urgent: 0, unreadRoots: 0, pendingRoots: 0, pendingApprovals: 0, tripped: 0, total: 0, tone: 'neutral' };
  assert.equal(attentionBadge(neutral), null);
  assert.equal(attentionBadge(undefined, true), null);
  for (const total of [1, 9, 10, 99, 100]) {
    assert.deepEqual(attentionBadge({ ...neutral, open: total, total }), {
      count: total, tone: 'neutral', label: `Входящие: ${total} · Ожидают ответа: 0 · Непрочитанные чаты: 0`,
    });
  }
  assert.deepEqual(attentionBadge({ open: 7, urgent: 0, unreadRoots: 1, pendingRoots: 1, total: 9, tone: 'warning' }, true), {
    count: 9, tone: 'warning', label: 'Входящие: 7 · Ожидают ответа: 1 · Непрочитанные чаты: 1 · Данные устарели',
  });
  assert.equal(attentionBadge({ ...neutral, open: 1, urgent: 1, total: 1, tone: 'critical' }).tone, 'critical');
});

test('routine form and action requests satisfy BB strict JSON before RPC validation', () => {
  const requestId = 'a4ec9436-b938-4bcf-8b65-f9e24bf3ae08';
  const pendingRequestId = '1205e9ee-b862-4ec5-b5c1-d01cf95fd89d';
  const row = { assistantId, routineId: 'routine_' + 'a'.repeat(32), revision: 1, pendingRequestId: null };
  const trigger = { triggerType: 'schedule', cron: '0 9 * * MON-FRI', timezone: 'Europe/Moscow' };
  const target = { projectId: 'proj_test', automationId: 'auto_test' };
  const base = { projectId: target.projectId, name: 'Routine', enabled: true, trigger };
  const ritual = { ...base, kind: 'ritual', prompt: 'Summarize.' };
  const watcher = { ...base, kind: 'watcher', watchConfig: { version: 1, releases: ['get-bb/bb'], pulls: [] } };
  const inputs = [
    ['attentionSummary', {}], ['catalog', {}],
    ['routineList', routineInputs.list(assistantId)],
    ['routineCreate', routineInputs.create(assistantId, requestId, watcher)],
    ['routineCreate', routineInputs.create(assistantId, requestId, ritual)],
    ['routineAttach', routineInputs.attach(assistantId, requestId, target)],
    ['routineCandidates', routineInputs.candidates(assistantId, '')],
    ['routineCandidates', routineInputs.candidates(assistantId, target.projectId)],
    ['routineUpdate', routineInputs.update(row, requestId, watcher, true)],
    ['routineUpdate', routineInputs.update(row, requestId, ritual, false)],
    ['routineUpdate', routineInputs.update(row, requestId, base, false)],
    ['routineSetEnabled', routineInputs.setEnabled(row, requestId, false)],
    ['routineRunNow', routineInputs.runNow(row, requestId)],
    ['routineHistory', routineInputs.history(row, null)],
    ['routineHistory', routineInputs.history(row, 'next')],
    ['routineDryStart', routineInputs.dryStart(row, requestId)],
    ['routineDryGet', routineInputs.dryGet(row, requestId)],
    ['routineDetach', routineInputs.detach(row, requestId)],
    ['routineDelete', routineInputs.delete(row, requestId)],
    ['routineRetry', routineInputs.retry(row, requestId)],
    ['routineRetry', routineInputs.retry({ ...row, pendingRequestId }, requestId)],
  ];
  for (const [method, input] of inputs) assert.deepEqual(assistantsRpc[method].input.parse(z.json().parse(input)), input);
  assert.equal(routineInputs.retry({ ...row, pendingRequestId }, requestId).requestId, pendingRequestId);
  assert.equal(Object.hasOwn(routineInputs.history(row, null), 'cursor'), false);
  assert.equal(Object.hasOwn(routineInputs.update(row, requestId, ritual, false).patch, 'trigger'), false);
});

test('all work outcomes have both a visible label and a lens finish', () => {
  for (const [outcome, label, tone] of [
    ['done', 'Готово', 'jade'], ['needs_decision', 'Нужно решение', 'amber'],
    ['needs_input', 'Ждёт ответа', 'amber-ring'], ['blocked', 'Блокер', 'coral'],
    ['failed', 'Сбой', 'coral-struck'], ['settled', 'Ход завершён без отчёта', 'muted'],
  ]) {
    assert.equal(workOutcomeLabel(outcome), label);
    assert.equal(workOutcomeTone(outcome), tone);
  }
});

test('PR chips present the BB snapshot and omit absent or invalid links', () => {
  const url = 'https://github.com/team/project/pull/123';
  const pullRequest = { number: 123, state: 'open', checks: 'passing', attention: 'none', url };
  const chip = (changes = {}) => prChip({ outcome: 'available', pullRequest: { ...pullRequest, ...changes } });
  assert.deepEqual(chip(), { label: '#123 · open · ✓ checks', url, attention: undefined });
  assert.deepEqual(chip({ checks: 'failing', attention: 'checks_failed' }), {
    label: '#123 · open · ✕ checks', url, attention: 'Проверки завершились с ошибкой',
  });
  assert.equal(chip({ checks: 'pending', state: 'draft' }).label, '#123 · draft · … checks');
  assert.equal(chip({ checks: 'no_checks', state: 'merged' }).label, '#123 · merged · нет проверок');
  assert.equal(chip({ checks: 'unknown', attention: '__proto__', state: 'closed' }).label, '#123 · closed · статус проверок неизвестен');
  assert.equal(chip({ attention: '__proto__' }).attention, undefined);
  assert.equal(chip({ url: 'https://github.com.example.org/team/project/pull/123' }), null);
  assert.equal(chip({ url: 'javascript:alert(1)' }), null);
  assert.equal(prChip(null), null);
  assert.equal(prChip({ outcome: 'absent' }), null);
});

test('artifact hosts use the visible HTTPS destination', () => {
  assert.equal(hostOf('https://Docs.Example.com/page?a=1#section'), 'docs.example.com');
  assert.equal(hostOf('https://пример.рф/'), 'xn--e1afmkfd.xn--p1ai');
  for (const url of ['http://example.com/', 'https://trusted.example@other.example/', 'https://example.com:8443/',
    'https://127.0.0.1/', 'https://example.com\\path', 'javascript:alert(1)', '//example.com', 'broken']) {
    assert.equal(hostOf(url), null, url);
  }
});

test('clock inputs round trip every minute and reject invalid values', () => {
  assert.equal(minutesToTime(0), '00:00');
  assert.equal(minutesToTime(425), '07:05');
  assert.equal(minutesToTime(1439), '23:59');
  for (let minute = 0; minute < 1440; minute++) assert.equal(timeToMinutes(minutesToTime(minute)), minute);
  for (const minutes of [-1, 1440, 1.5, NaN, Infinity]) assert.equal(minutesToTime(minutes), '');
  for (const time of ['', '7:05', '24:00', '17:60', '07:05:00', ' 07:05', '07:05\n']) assert.equal(timeToMinutes(time), null);
});

test('quiet hours use local time, end exclusively and cross midnight and DST', () => {
  const summary = (iso, q, tz = 'America/New_York') => quietHoursSummary(q, tz, Date.parse(iso));
  const overnight = { start: 22 * 60, end: 7 * 60 };
  const active = ' · тихие часы действуют';
  assert.equal(summary('2026-03-08T03:00Z', overnight), 'сейчас 22:00 по этой зоне' + active);
  assert.equal(summary('2026-03-08T07:00Z', overnight), 'сейчас 03:00 по этой зоне' + active);
  assert.equal(summary('2026-03-08T11:00Z', overnight), 'сейчас 07:00 по этой зоне');
  assert.equal(summary('2026-11-01T05:30Z', overnight), 'сейчас 01:30 по этой зоне' + active);
  assert.equal(summary('2026-11-01T06:30Z', overnight), 'сейчас 01:30 по этой зоне' + active);
  assert.equal(summary('2026-07-01T00:00Z', null, 'UTC'), 'сейчас 00:00 по этой зоне');
  assert.equal(summary('2026-07-01T12:00Z', { start: 720, end: 780 }, 'UTC'), 'сейчас 12:00 по этой зоне' + active);
  assert.equal(summary('2026-07-01T13:00Z', { start: 720, end: 780 }, 'UTC'), 'сейчас 13:00 по этой зоне');
  assert.equal(summary('2026-07-01T13:00Z', null, 'Invalid/Zone'), 'Время для этой зоны недоступно');
});

test('push reach describes registration, plugin state and uncertainty', () => {
  const base = {
    plugin: 'ready', reach: 'mobile', hints: [],
    channels: { mobile: { enabled: true, devices: 1 }, web: { enabled: true }, desktop: { enabled: false } },
  };
  const text = override => pushReachText({ ...base, ...override });
  assert.equal(text({}), 'Мобильный канал доступен');
  assert.equal(text({ plugin: 'disabled', hints: ['register_mobile'] }), 'Плагин push-notifications выключен');
  assert.equal(text({ plugin: 'missing' }), 'Плагин push-notifications не установлен');
  assert.equal(text({ reach: 'open_clients_only', hints: ['register_mobile', 'clients_only'] }),
    'На телефон уведомления не придут: устройство не зарегистрировано');
  assert.equal(text({ reach: 'open_clients_only', hints: ['mobile_disabled'] }), 'Мобильный канал выключен');
  assert.equal(text({ reach: 'open_clients_only' }), 'Доставка доступна в открытых клиентах bb');
  assert.equal(text({ reach: 'none' }), 'Нет доступных каналов доставки');
  assert.equal(text({ plugin: 'unavailable', reach: 'none' }), 'Доступность каналов неизвестна');
  assert.equal(text({ plugin: 'unavailable', reach: 'open_clients_only', channels: {
    ...base.channels, mobile: { enabled: true, devices: null },
  } }), 'Доступность мобильного канала неизвестна');
});

test('lens finishes match the linear sRGB reference colors', () => {
  for (const [color, base, hi, shade] of [
    ['#000000', '#6F6F6F', '#C6C6C6', '#3F3F3F'],
    ['#FFFFFF', '#BFBFBF', '#E1E1E1', '#707070'],
    ['amber', '#E5A44F', '#F2D6BF', '#875F2B'],
  ]) {
    assert.deepEqual(lensFinish(color), { base, hi, shade });
  }
  assert.deepEqual(lensFinish('future-color'), lensFinish('slate'));
  assert.deepEqual(lensFinish('#e5a44f'), lensFinish('amber'));
});

test('automatic avatars hash the original profile ID as UTF-8', () => {
  for (const [id, lens, color] of [
    ['thr_watch12', 'watch', 'amber'],
    ['помощник', 'folio', 'tide'],
    ['🚀', 'watch', 'slate'],
    ['THR_WATCH12', 'pulse', 'jade'],
  ]) {
    const expected = { v: 1, kind: 'preset', presetId: 'lenses-v1-' + lens, color };
    assert.deepEqual(automaticAvatar(id), expected);
    assert.deepEqual(automaticAvatar(id), expected);
  }
});

test('display fallbacks preserve the stored avatar and its authored color', () => {
  const id = 'thr_watch12';
  assert.equal(resolveAvatarDisplay(id, null).color, 'amber');
  for (const legacy of [
    { v: 1, kind: 'icon', icon: 'Bot', color: 'unknown' },
    { v: 1, kind: 'initials', color: 'slate' },
    { v: 1, kind: 'preset', presetId: 'future-lens', color: '#ABCDEF' },
  ]) {
    const snapshot = { ...legacy };
    const display = resolveAvatarDisplay(id, Object.freeze(legacy));
    assert.equal(display.lens.id, 'lenses-v1-watch');
    assert.equal(display.color, snapshot.color);
    assert.deepEqual(legacy, snapshot);
  }
  const oldEmoji = { v: 1, kind: 'emoji', emoji: 'legacy text', color: 'rose' };
  assert.equal(resolveAvatarDisplay(id, oldEmoji), oldEmoji);
});

test('custom emoji accepts one emoji grapheme after trimming', () => {
  for (const emoji of ['🔭', '👩🏽‍💻', '🇷🇺', '🇷', '7️⃣']) assert.equal(validateEmoji(' ' + emoji + ' '), emoji);
  for (const value of ['', 'hello', 'Я', '7', 'A\u20E3', '\u20E3', '🔭🦉', '🚀 x', '😀' + '\u0301'.repeat(31)]) {
    assert.equal(validateEmoji(value), null);
  }
});

test('relative time uses elapsed minutes and hours, then a short local date', () => {
  const now = new Date(2026, 10, 25, 15).getTime();
  const minute = 60_000;
  assert.equal(relativeTime(now - minute + 1, now), 'сейчас');
  assert.equal(relativeTime(now - 2 * minute, now), '2 мин');
  assert.equal(relativeTime(now - 180 * minute, now), '3 ч');
  assert.equal(relativeTime(now - 24 * 60 * minute, now), 'вчера');
  const old = new Date(2026, 10, 18, 12).getTime();
  assert.equal(relativeTime(old, now), new Intl.DateTimeFormat('ru', { month: 'short', day: 'numeric' }).format(old));
});

function makeProfile(id, updatedAt, threadId = null, archived = false) {
  return { ...profileInput, id, threadId, archived, avatar: null, updatedAt };
}

test('groups follow the RPC lifecycle and sort by descending timestamp and ascending ID', () => {
  const profiles = [
    makeProfile('z', 10, 'thr_z'),
    makeProfile('a', 10, 'thr_a'),
    makeProfile('B', 10, 'thr_b'),
    makeProfile('recent', 11, 'thr_recent'),
    makeProfile('draft-older', 20),
    makeProfile('draft-newer', 21),
    makeProfile('archived', 24, 'thr_archived', true),
    makeProfile('archive-without-thread', 25, null, true),
  ];
  const groups = groupProfiles(Object.freeze(profiles));
  assert.deepEqual(Object.keys(groups), ['active', 'draft', 'archive']);
  assert.deepEqual(groups.active.map(profile => profile.id), ['recent', 'B', 'a', 'z']);
  assert.deepEqual(groups.draft.map(profile => profile.id), ['draft-newer', 'draft-older']);
  assert.deepEqual(groups.archive.map(profile => profile.id), ['archive-without-thread', 'archived']);
});

test('status follows the live indicator without changing the RPC lifecycle', () => {
  const profile = makeProfile('asst_test', 10, 'thr_test');
  const waiting = { indicator: 'waiting-for-input', indicatorLabel: 'Thread needs user input', status: 'active', runtimeStatus: 'active' };
  assert.deepEqual(profileStatus(profile, waiting), {
    label: 'Ждёт ответа', accessible: 'Thread needs user input', indicator: 'waiting-for-input', kind: 'thread',
  });
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'runtime', indicatorLabel: null }).label, 'В работе');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'none', runtimeStatus: 'waiting-for-host' }).label, 'Ждёт машину');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'runtime', runtimeStatus: 'future', indicatorLabel: 'Resuming' }).label, 'Resuming');
  assert.equal(profileStatus(profile, { ...waiting, indicator: 'future', indicatorLabel: '' }).label, 'В работе');
  assert.deepEqual(profileStatus(profile, { ...waiting, indicator: 'future-status', indicatorLabel: 'New status' }), {
    label: 'New status', accessible: 'New status', indicator: 'none', kind: 'thread',
  });
  assert.equal(profileStatus(profile).label, 'Чат открыт');
  assert.equal(profileStatus({ ...profile, archived: true }, waiting).label, 'В архиве');
  assert.equal(profileStatus({ ...profile, threadId: null }).label, 'Без чата');
});

test('the panel parses routes and decodes the ID once', () => {
  for (const [path, expected] of [
    ['', { kind: 'root' }],
    ['new', { kind: 'new' }],
    ['thr_%77atch12/edit', { kind: 'profile', id: 'thr_watch12', view: 'edit' }],
    [assistantId, { kind: 'profile', id: assistantId, view: 'chat' }],
    [assistantId + '/watch', { kind: 'profile', id: assistantId, view: 'routines' }],
    [assistantId + '/routines', { kind: 'profile', id: assistantId, view: 'routines' }],
    [assistantId + '/routines/routine_same', { kind: 'profile', id: assistantId, view: 'routines', routineId: 'routine_same' }],
    ['inbox/open/event', { kind: 'inbox', status: 'open', filter: 'event' }],
    ['inbox/open?kind=event', { kind: 'inbox', status: 'open', filter: 'event' }],
    [assistantId + '/memory', { kind: 'profile', id: assistantId, view: 'memory' }],
    [assistantId + '/work', { kind: 'profile', id: assistantId, view: 'work' }],
    ['thr_%2577atch12/watch', { kind: 'missing' }],
    ['inbox/item/item_1', { kind: 'item', itemId: 'item_1' }],
    ['%69nbox/it%65m/item_%D1%8F/wo%72k', { kind: 'item-work', itemId: 'item_я' }],
    ['inbox/item/%252F', { kind: 'item', itemId: '%2F' }],
    ...['arbitrary', 'asst_bad/memory', 'bad/inbox', '/watch', 'thr_%E0/watch', 'thr_test/watch/extra', 'thr_test/other', 'thr_test/chat', 'thr_test/',
      'new/edit', 'inbox/other', 'inbox/open', 'inbox/item', 'inbox/item/', 'inbox/item/id/work/extra',
      'inbox/item/id/edit', 'thr_test/inbox/resolved/extra', 'thr_test/inbox/%FF', 'thr_test/inbox/open',
      'thr_test/inbox//resolved', 'thr_test/%2F', 'thr_%2ftest/memory', 'inbox/item/a%2Fb/work',
      'inbox/item/id/%2F', 'inbox/%E0%A4', 'inbox/item/%00', 'inbox/item/%2e%2e'].map(path =>
      [path, { kind: 'missing' }]),
  ]) {
    assert.deepEqual(assistantRoute(path), expected, path);
  }
});

test('global and profile inbox paths round trip all three statuses', () => {
  for (const [status, suffix] of [['open', ''], ['snoozed', '/snoozed'], ['resolved', '/resolved']]) {
    for (const id of [undefined, 'thr_legacy']) {
      const path = inboxPath(status, id);
      assert.equal(path, (id ? id + '/' : '') + 'inbox' + suffix);
      assert.deepEqual(assistantRoute(path), { kind: 'inbox', status, ...(id ? { id } : {}) });
    }
  }
});

test('profile IDs take precedence and legacy thread IDs resolve in all profile views', () => {
  const profile = makeProfile('asst_test', 10, 'thr_link');
  const other = makeProfile('thr_link', 20, 'thr_old');
  for (const suffix of ['', '/edit', '/watch', '/routines', '/work', '/memory', '/inbox', '/inbox/resolved', '/inbox/snoozed']) {
    const { id } = assistantRoute('thr_link' + suffix);
    assert.equal(resolveProfile([profile], id), profile);
    assert.equal(resolveProfile([profile, other], id), other);
  }
  assert.equal(resolveProfile([profile], 'thr_missing'), undefined);
});

test('snooze presents local confirmation times and rolls midnight into the next calendar day', () => {
  const now = new Date(2026, 11, 31, 23, 30).getTime();
  const twoHours = new Date(2027, 0, 1, 1, 30).getTime();
  const tomorrow = new Date(2027, 0, 1, 9).getTime();
  assert.deepEqual(snoozeOptions(now), [
    { label: 'На 2 часа', until: twoHours, localTime: fullTime(twoHours) },
    { label: 'Завтра, 09:00', until: tomorrow, localTime: fullTime(tomorrow) },
  ]);
});

test('work status distinguishes an unlisted thread from its live and confirmed lifecycle states', () => {
  assert.equal(workThreadStatus().label, 'Статус уточняется');
  assert.equal(workThreadStatus(undefined, 'active').label, 'Статус уточняется');
  assert.equal(workThreadStatus(undefined, 'archived').label, 'Тред в архиве');
  assert.equal(workThreadStatus(undefined, 'deleted').label, 'Тред удалён');
  assert.equal(workThreadStatus(undefined, 'unavailable').label, 'Тред недоступен');
  assert.equal(workThreadStatus({ indicator: 'waiting-for-input', runtimeStatus: 'active' }).label, 'Ждёт ответа');
});

test('the BB navigation badge is absent on first error and zero and flags urgent inbox items', () => {
  assert.equal(inboxBadge(), null);
  assert.equal(inboxBadge({ open: 12, urgent: 1 }, true), null);
  assert.equal(inboxBadge({ open: 0, urgent: 0 }), null);
  assert.deepEqual(inboxBadge({ open: 12, urgent: 0 }), { count: 12, tone: 'neutral', label: 'Требуют внимания: 12' });
  assert.deepEqual(inboxBadge({ open: 104, urgent: 2 }), { count: 104, tone: 'warning', label: 'Требуют внимания: 104' });
});

test('all normalized watch outcomes have a label', () => {
  for (const [outcome, count, label] of [
    ['running', null, 'Выполняется'], ['quiet', null, 'Тихо'],
    ['events', 3, 'Найдены события · 3'], ['events', null, 'Найдены события'],
    ['error', null, 'Ошибка'], ['skipped', null, 'Пропущен'], ['success', null, 'Завершён'],
  ]) {
    assert.equal(runOutcome({ outcome, count }), label);
  }
});





test('watch badge distinguishes pause, failure and stale results', () => {
  for (const [paused, failed, stale, glyph, label] of [
    [true, true, false, '!', 'Ошибка наблюдения · Наблюдение на паузе'],
    [false, true, false, '!', 'Ошибка наблюдения'],
    [true, false, false, 'Ⅱ', 'Наблюдение на паузе'],
    [false, false, false, undefined, undefined],
    [true, true, true, undefined, undefined],
  ]) {
    const badge = watchBadge({ paused, failed, stale });
    assert.equal(badge?.glyph, glyph);
    assert.equal(badge?.label, label);
  }
});

test('aggregateRoutineBadges keeps missing, conflict and unavailable attention visible', () => {
  const item = (assistantId, routineId, patch = {}) => ({
    assistantId, routineId, enabled: true, paused: false, missing: false, unavailable: false,
    conflict: false, attention: false, ...patch,
  });
  const badges = aggregateRoutineBadges([
    item('asst_a', 'rt_ok'),
    item('asst_a', 'rt_missing', { enabled: false, missing: true, attention: true }),
    item('asst_b', 'rt_conflict', { conflict: true, attention: true }),
    item('asst_c', 'rt_paused', { enabled: false, paused: true }),
    item('asst_d', 'rt_unavailable', { enabled: false, unavailable: true, attention: true }),
  ]);
  assert.deepEqual(badges.get('asst_a'), { paused: false, failed: true, stale: false });
  assert.deepEqual(badges.get('asst_b'), { paused: false, failed: true, stale: false });
  assert.deepEqual(badges.get('asst_c'), { paused: true, failed: false, stale: false });
  assert.deepEqual(badges.get('asst_d'), { paused: false, failed: true, stale: false });
  assert.equal(watchBadge(badges.get('asst_a'))?.glyph, '!');
  assert.equal(watchBadge(badges.get('asst_b'))?.glyph, '!');
  assert.equal(watchBadge(badges.get('asst_c'))?.glyph, 'Ⅱ');
  assert.equal(watchBadge(badges.get('asst_d'))?.glyph, '!');
});

test('schedules use local one-off times and human-readable recurring patterns', () => {
  const timezone = 'Europe/Moscow';
  for (const [cron, expected] of [
    ['0 9 * * *', 'Ежедневно в 09:00'],
    ['7 23 * * *', 'Ежедневно в 23:07'],
    ['15 0 * * 1-5', 'По будням в 00:15'],
    ['15 0 * * MON-FRI', 'По будням в 00:15'],
    ['30 * * * *', 'Ежечасно на 30-й минуте'],
    ['45 8 * * 1', 'Еженедельно: понедельник, 08:45'],
    ['45 8 * * SUN', 'Еженедельно: воскресенье, 08:45'],
    ['*/10 * * * *', '*/10 * * * *'],
    ['60 24 * * *', '60 24 * * *'],
  ]) {
    assert.equal(watchSchedule({ triggerType: 'schedule', cron, timezone }), expected + ' · ' + timezone);
  }
  assert.equal(watchSchedule({ triggerType: 'schedule', cron: '0 9 * * *', timezone }, 'en'), 'Daily at 09:00 · ' + timezone);
  assert.equal(watchSchedule({ triggerType: 'schedule', cron: '30 * * * *', timezone }, 'en'), 'Hourly at minute 30 · ' + timezone);
  assert.equal(watchSchedule({ triggerType: 'schedule', cron: '15 0 * * MON-FRI', timezone }, 'en'), 'Weekdays at 00:15 · ' + timezone);
  assert.equal(watchSchedule({ triggerType: 'schedule', cron: '45 8 * * 1', timezone }, 'en'), 'Monday at 08:45 · ' + timezone);
  const runAt = Date.UTC(2026, 10, 26, 6, 0, 1);
  assert.equal(watchSchedule({ triggerType: 'once', runAt }, 'ru', timezone), '26 нояб. 2026 г., 09:00:01 · Europe/Moscow');
  assert.equal(watchTime(runAt, timezone), '26 нояб. 2026 г., 09:00:01 · Europe/Moscow');
  assert.equal(watchTime(runAt, 'Invalid/Zone'), watchTime(runAt));
});

test('unified text diffs carry exact paths, hunks and headerless approval excerpts', () => {
  const patch = buildUnifiedDiff('alpha\nbeta\ngamma\n', 'alpha\nbeta changed\ngamma\n', 'notes/today.md');
  assert.match(patch, /^diff --git a\/notes\/today\.md b\/notes\/today\.md\n--- a\/notes\/today\.md\n\+\+\+ b\/notes\/today\.md\n/);
  assert.match(patch, /@@ -1,3 \+1,3 @@\n alpha\n-beta\n\+beta changed\n gamma\n$/);
  assert.equal(buildUnifiedDiff('same', 'same', 'notes/today.md'), '');
  const excerpt = approvalDiffPatch('-old\n+new', 'src/file.ts');
  assert.equal(excerpt, '--- a/src/file.ts\n+++ b/src/file.ts\n@@ -1 +1 @@\n-old\n+new\n');
  assert.equal(approvalDiffPatch('@@ -1 +1 @@\n-old\n+new', 'src/file.ts'), '@@ -1 +1 @@\n-old\n+new\n');
});

test('approval diff excerpts normalize CRLF, avoid double headers and hide whitespace-only text', () => {
  assert.equal(approvalDiffPatch('-old\r\n+new\r\n', 'src/file.ts'),
    '--- a/src/file.ts\n+++ b/src/file.ts\n@@ -1 +1 @@\n-old\n+new\n');
  assert.equal(approvalDiffPatch(' \n\t\r\n', 'src/file.ts'), '');
  const headered = '--- a/original.ts\n+++ b/original.ts\n-old\n+new';
  assert.equal(approvalDiffPatch(headered, 'src/file.ts'),
    '--- a/src/file.ts\n+++ b/src/file.ts\n@@ -1 +1 @@\n-old\n+new\n');
  const complete = 'diff --git a/original.ts b/original.ts\n--- a/original.ts\n+++ b/original.ts\n@@ -1 +1 @@\n-old\n+new';
  assert.equal(approvalDiffPatch(complete, 'src/file.ts'), complete + '\n');
});

test('unified diffs trim common prefixes and use a bounded fallback for very large inputs', () => {
  const before = [...Array.from({ length: 1000 }, (_, index) => 'same' + index), 'old', 'tail'].join('\n');
  const after = [...Array.from({ length: 1000 }, (_, index) => 'same' + index), 'new', 'tail'].join('\n');
  const patch = buildUnifiedDiff(before, after, 'large.md');
  assert.match(patch, /@@ -998,5 \+998,5 @@/);
  assert.ok(patch.length < 500, String(patch.length));
  const hugeBefore = Array.from({ length: 1001 }, (_, index) => 'before' + index).join('\n');
  const hugeAfter = Array.from({ length: 1001 }, (_, index) => 'after' + index).join('\n');
  const huge = buildUnifiedDiff(hugeBefore, hugeAfter, 'huge.md');
  assert.ok(huge.indexOf('-before1000') < huge.indexOf('+after0'));
  assert.ok(!huge.includes(' before500\n-before501'));
});

test('run durations cover unfinished runs and elapsed units', () => {
  for (const [finishedAt, label] of [
    [null, '—'], [1, '—'], [100, '0 мс'], [231, '131 мс'], [1500, '1 с'],
    [62_100, '1 мин 2 с'], [3_660_100, '1 ч 1 мин'],
  ]) {
    assert.equal(runDuration({ startedAt: 100, finishedAt }), label);
  }
});

test('Automation card routes are same-origin and encode each ID independently', () => {
  for (const [projectId, automationId, suffix] of [
    ['proj_example', 'auto_example', 'proj_example/auto_example'],
    ['proj/a?b', 'auto%#в', 'proj%2Fa%3Fb/auto%25%23%D0%B2'],
  ]) {
    assert.equal(automationUrl(projectId, automationId), '/plugins/automations/automations/' + suffix);
  }
});



test('settings forms share one draft reset clearing edits, saved snapshot and conflict together', () => {
  for (const conflict of [false, null]) {
    assert.deepEqual(settingsDraftReset(conflict),
      { edits: undefined, saved: undefined, conflict, error: '' });
  }
});

test('a saved snapshot only masks refetched settings while strictly newer', () => {
  const settings = { revision: 5 }, saved = { revision: 6 };
  assert.equal(latestSettings(saved, settings, saved.revision, settings.revision), saved);
  // After Discard or a conflict reload the snapshot is cleared, and an equal or
  // older one must never shadow the freshly refetched settings — the reload
  // button stays usable even when latest.revision === draft.revision.
  assert.equal(latestSettings({ revision: 5 }, settings, 5, 5), settings);
  assert.equal(latestSettings({ revision: 4 }, settings, 4, 5), settings);
  assert.equal(latestSettings(undefined, settings, undefined, 5), settings);
  assert.equal(latestSettings(saved, settings, undefined, 5), settings);
});

test('normalizeWatchTargetConfig preserves non-empty v2 and downgrades empty or legacy disallowed v2', () => {
  const v1 = { version: 1, releases: ['owner/repo'], pulls: [{ repo: 'owner/repo', number: 7 }] };
  const v2 = { ...v1, version: 2, tags: ['owner/repo'], branches: [{ repo: 'owner/repo', branch: 'main' }], repoPulls: ['owner/repo'] };
  assert.equal(normalizeWatchTargetConfig(v1), v1);
  assert.equal(normalizeWatchTargetConfig(v1, false), v1);
  assert.equal(normalizeWatchTargetConfig(v2), v2);
  assert.deepEqual(normalizeWatchTargetConfig(v2, false), v1);
  assert.deepEqual(normalizeWatchTargetConfig({ ...v2, tags: [], branches: [], repoPulls: [] }), v1);
  assert.deepEqual(normalizeWatchTargetConfig({ ...v1, version: 2, tags: [], branches: [], repoPulls: [] }, false), v1);
});

test('clusterScheduleMarkers, chunkIds, shortSha and decision policy labels are deterministic', () => {
  const rows = [
    { routineId: 'a', nextRunAt: 1_000 },
    { routineId: 'b', nextRunAt: 1_100 },
    { routineId: 'c', nextRunAt: 200_000 },
  ];
  assert.deepEqual(clusterScheduleMarkers(rows, 0, 300_000).map(cluster => ({ count: cluster.count, ids: cluster.items.map(row => row.routineId) })), [
    { count: 2, ids: ['a', 'b'] },
    { count: 1, ids: ['c'] },
  ]);
  assert.deepEqual(chunkIds(Array.from({ length: 101 }, (_, i) => 'r' + i), 50).map(chunk => chunk.length), [50, 50, 1]);
  assert.equal(shortSha('abcdef1234567890'), 'abcdef1');
  assert.equal(shortSha('abc'), 'abc');
  assert.equal(decisionPolicyLabel('daily_budget', 'en'), 'Daily budget');
  assert.equal(decisionPolicyLabel('daily_budget', 'ru'), 'Дневной бюджет');
  assert.equal(decisionPolicyLabel('custom_policy', 'en'), 'custom_policy');
});


test('emergency pause confirmation stays pending across consumers and is consumed once', () => {
  assert.equal(consumePauseConfirm(999_999), false);
  const first = requestPauseConfirm();
  assert.equal(consumePauseConfirm(first), true, 'a request issued before a consumer mounts remains consumable');
  assert.equal(consumePauseConfirm(first), false, 'the same token is not consumed twice');
  const second = requestPauseConfirm();
  assert.notEqual(second, first);
  assert.equal(consumePauseConfirm(first), false);
  assert.equal(consumePauseConfirm(second), true);
});
