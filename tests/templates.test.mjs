import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import { builtinTemplates } from '../builtin-templates.ts';
import { assistantTemplate, assistantsRpc, templateContent } from '../rpc.ts';
import { templateExportSelection, templatePreviewInput } from '../ui-logic.ts';
import { assistantId as ordinaryId, composerRequest, profileInput } from './fixtures.mjs';
import { harness } from './server-fixture.mjs';

const projectId = 'proj_test';
const mac = { kind: 'host', hostId: 'host_mac', projectId };
const lm = { kind: 'host', hostId: 'host_lm', projectId };
const timezone = 'Europe/Moscow';
const exactModel = { providerId: 'codex', model: 'mac-mini', reasoningLevel: 'low', serviceTier: 'fast' };
const trigger = { triggerType: 'schedule', cron: '0 9 * * *', timezone };
const watchConfig = { version: 1, releases: ['get-bb/bb'], pulls: [{ repo: 'get-bb/bb', number: 1 }] };
const watcher = { kind: 'watcher', name: 'Observe releases', projectId, trigger, enabled: false, watchConfig };
const ritual = { kind: 'ritual', name: 'Daily ritual', projectId, trigger, enabled: true, prompt: 'Prepare an update.' };
const templateId = suffix => 'builtin:' + suffix;
const contentOf = ({ id, revision, source, ...content }) => content;
const defaultContent = contentOf(builtinTemplates.ru[0]);

function fixture(t) {
  const automations = new Map();
  const createAutomation = t.mock.fn(async ({ input }) => {
    const result = {
      ...input, id: 'auto_' + (automations.size + 1), createdByThreadId: null,
      execution: input.execution.mode === 'script' ? { ...input.execution, resolvedWorkingDirectory: '/storage',
        scriptFile: 'script.sh', storedScriptPath: '/storage/script.sh' } : input.execution,
      nextRunAt: 1000, lastRunAt: null, runCount: 0, lastRunStatus: null, lastRunThreadId: null,
      lastError: null, createdAt: 100, updatedAt: 100,
    };
    automations.set(result.id, result);
    return result;
  });
  const h = harness(t, {
    sdk: {
      hosts: { get: async ({ hostId }) => {
        if (![mac.hostId, lm.hostId].includes(hostId)) throw Object.assign(new Error('missing'), { status: 404 });
        return { id: hostId, name: hostId, status: 'connected', lifecycle: { phase: 'active' } };
      } },
      projects: { list: async () => [{ id: projectId, kind: 'standard', name: 'Shared project',
        sources: [mac, lm].map(({ hostId }) => ({ hostId })) }], defaultExecutionOptions: async () => null },
      environments: { get: async ({ environmentId }) => ({ id: environmentId, hostId: mac.hostId, projectId,
        lifecycle: { phase: 'active' } }) },
      providers: {
        list: async () => [{ id: 'codex', available: true, capabilities: { modelCatalogScope: 'host' } }],
        models: async ({ hostId, environmentId }) => ({
          models: [hostId === mac.hostId || environmentId ? 'mac-mini' : 'lm-mini', 'gpt-6-terra', 'gpt-6-astra']
            .map(model => ({ id: model, model, reasoningDiscovery: 'known', isDefault: false,
              supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort })),
              supportedServiceTiers: [{ id: 'fast' }] })),
          selectedOnlyModels: [], modelLoadError: null,
        }),
      },
      system: { config: async () => ({ generalSettings: { providerOrder: ['codex'] } }),
        executionOptions: async () => ({ models: [], selectedOnlyModels: [], modelLoadError: null }) },
    },
    rpcReplies: {
      'automations/automations_create': createAutomation,
      'automations/automations_list': async () => [...automations.values()],
      'automations/automations_get': async ({ input }) => {
        const row = automations.get(input.automationId);
        if (!row) throw Object.assign(new Error('missing'), { status: 404 });
        return row;
      },
      'automations/automations_update': async ({ input }) => {
        const row = automations.get(input.automationId);
        if (input.name) row.name = input.name;
        return row;
      },
      'automations/automations_resume': async ({ input }) => {
        const row = automations.get(input.automationId);
        row.enabled = true;
        return row;
      },
    },
  });
  h.threads.defaultExecutionOptions = async () => ({ model: 'mac-mini', reasoningLevel: 'low', permissionMode: 'accept-edits' });
  const preview = async (id, route = mac, zone, expectedRevision = 1) =>
    unwrap(await h.call('templatePreview', templatePreviewInput(id, expectedRevision, route, zone)));
  async function create(id, route = mac, zone) {
    const { draft } = await preview(id, route, zone);
    const input = { ...templatePreviewInput(id, 1, route, zone), requestId: randomUUID(), draft };
    return { ...unwrap(await h.call('templateCreateProfile', input)), input };
  }
  const count = table => h.db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  return { ...h, create, preview, count, createAutomation, automations };
}

function unwrap(response) {
  assert.ok(response.ok, JSON.stringify(response));
  assert.deepEqual(z.json().parse(response.data), response.data);
  return response.data;
}

const casSeed = ({ assistantId, seedId, revision }) => ({ assistantId, seedId, expectedRevision: revision });

test('all six built-ins have the specified seeds, schedules, memory and push policies', async t => {
  const h = fixture(t);
  const expected = [
    ['releases', 'watch', 'light', 'urgent_only', 3, '0 9 * * *', 'scope', 'signal'],
    ['review', 'prism', 'deep', 'blocked_and_urgent', 3, '0 10 * * MON-FRI', 'review-scope', 'finding'],
    ['docs', 'folio', 'balanced', 'off', 3, '0 10 * * MON', 'truth', 'patch'],
    ['digest', 'delta', 'light', 'off', 1, '0 9 * * MON-FRI', 'window', 'format'],
    ['triage', 'pulse', 'balanced', 'blocked_and_urgent', 5, '30 9 * * MON-FRI', 'severity', 'handoff'],
    ['research', 'owl', 'deep', 'off', 2, '0 15 * * FRI', 'evidence', 'uncertainty'],
  ];
  const listed = unwrap(await h.call('templateList', { source: 'builtin' }));
  assert.deepEqual(listed.items.map(card => card.templateId), expected.map(([suffix]) => templateId(suffix)));
  assert.ok(listed.items.every(card => card.memoryCount === 2 && card.seedCount === 1));
  assert.equal(listed.nextCursor, null);
  for (const [suffix, avatar, tier, mode, limit, cron, ...keys] of expected) {
    const id = templateId(suffix);
    const template = unwrap(await h.call('templateGet', { templateId: id }));
    assert.deepEqual(assistantTemplate.parse(template), template);
    assert.equal(template.avatar.presetId, 'lenses-v1-' + avatar);
    assert.equal(template.recommendedTier, tier);
    assert.deepEqual(template.push, { mode, dailyLimit: limit, timezone: 'UTC',
      quietHours: mode === 'off' ? null : { start: 1320, end: 480 } });
    assert.deepEqual(template.memory.map(({ key, pinned, active }) => ({ key, pinned, active })),
      keys.map((key, index) => ({ key, active: true, pinned: index === 0 })));
    const { draft, seeds, recommendation } = await h.preview(id, mac, timezone);
    assert.ok(recommendation);
    assert.deepEqual(draft.routines, []);
    assert.deepEqual(draft.routineSeeds, seeds);
    assert.deepEqual(seeds[0].trigger, { triggerType: 'schedule', cron, timezone });
    assert.equal(draft.push.timezone, timezone);
    assert.equal(seeds[0].kind, suffix === 'releases' ? 'watcher' : 'ritual');
    if (suffix === 'releases') assert.equal(Object.hasOwn(seeds[0], 'watchConfig'), false);
  }
  const environment = { kind: 'environment', environmentId: 'env_workspace' };
  const { draft, placement } = await h.preview(templateId('releases'), environment);
  assert.equal(draft.routineSeeds[0].trigger.timezone, 'UTC');
  assert.deepEqual(placement.route, environment);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  assert.equal(h.createAutomation.mock.callCount(), 0);
});

test('template profile creation rolls back all writes and replays a committed request after reload', async t => {
  const h = fixture(t);
  const id = templateId('releases');
  const { draft } = await h.preview(id, mac, timezone);
  const input = { ...templatePreviewInput(id, 1, mac, timezone), requestId: randomUUID(),
    draft: { ...draft, profile: { ...draft.profile, instructions: 'Edited SOP.' } } };
  h.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON assistant_template_receipts BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.equal((await h.call('templateCreateProfile', input)).code, 'INTERNAL');
  const tables = ['assistant_profiles', 'assistant_memory_blocks', 'assistant_routine_seeds', 'assistant_template_receipts'];
  for (const table of tables) assert.equal(h.count(table), 0);
  h.db.exec('DROP TRIGGER fail_receipt');
  const [one, two] = await Promise.all([h.call('templateCreateProfile', input), h.call('templateCreateProfile', input)]);
  const created = unwrap(one);
  assert.deepEqual(unwrap(two), created);
  const { assistantId } = created;
  const [profile] = await h.call('list');
  assert.equal(profile.templateId, id);
  assert.equal(profile.onboardingState, 'offered');
  assert.equal(profile.instructions, 'Edited SOP.');
  assert.deepEqual(profile.preferences.model, draft.profile.preferences.model);
  const { blocks } = unwrap(await h.call('memoryList', { assistantId }));
  assert.deepEqual(blocks.map(({ key }) => key), ['scope', 'signal']);
  const { mode, quietHours, dailyLimit, timezone: pushZone } = unwrap(await h.call('pushSettingsGet', { assistantId }));
  assert.deepEqual({ mode, quietHours, dailyLimit, timezone: pushZone }, draft.push);
  const [seed] = unwrap(await h.call('routineSeedList', { assistantId }));
  assert.equal(seed.seed.trigger.timezone, timezone);
  assert.equal(h.count('assistant_routines'), 0);
  assert.equal(h.createAutomation.mock.callCount(), 0);
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  assert.equal(h.count('assistant_template_receipts'), 1);
  h.reload();
  assert.deepEqual(unwrap(await h.call('templateCreateProfile', input)), created);
  assert.equal((await h.call('templateCreateProfile', { ...input, draft })).code, 'CONFLICT');
});

test('dismiss and the first successful root start close onboarding without extra spawns or seed activation', async t => {
  const h = fixture(t);
  const id = templateId('review');
  const first = await h.create(id);
  const second = await h.create(id);
  await h.call('save', profileInput);
  assert.equal(unwrap(await h.call('onboardingDismiss', { assistantId: ordinaryId })).onboardingState, 'none');
  for (let i = 0; i < 2; i++)
    assert.equal(unwrap(await h.call('onboardingDismiss', { assistantId: first.assistantId })).onboardingState, 'closed');
  assert.equal(h.threads.spawn.mock.callCount(), 0);
  await h.call('start', { id: second.assistantId, request: composerRequest });
  assert.equal(h.threads.spawn.mock.callCount(), 1);
  assert.equal((await h.call('list')).find(profile => profile.id === second.assistantId).onboardingState, 'closed');
  assert.equal(unwrap(await h.call('routineSeedList', { assistantId: second.assistantId })).length, 1);
  assert.equal(h.count('assistant_routines'), 0);
  assert.equal(h.createAutomation.mock.callCount(), 0);
});

test('an unconfirmed root start preserves offered and exposes the pending state', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('review'));
  h.threads.spawn.mock.mockImplementationOnce(async () => { throw Error('lost response'); });
  await assert.rejects(h.call('start', { id: assistantId, request: composerRequest }));
  const [profile] = await h.call('list');
  assert.equal(profile.onboardingState, 'offered');
  assert.equal(profile.rootStartPending, true);
  assert.equal(profile.threadId, null);
  assert.equal(h.count('assistant_routines'), 0);
});

test('seed edit and delete enforce owner and revision and do not materialize a routine', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('releases'));
  const [seed] = unwrap(await h.call('routineSeedList', { assistantId }));
  await h.call('save', profileInput);
  const patch = { ...casSeed(seed), seed: { ...seed.seed, name: 'Adjusted', trigger: null } };
  assert.equal((await h.call('routineSeedEdit', { ...patch, assistantId: ordinaryId })).code, 'NOT_FOUND');
  const changed = unwrap(await h.call('routineSeedEdit', patch));
  assert.equal(changed.revision, 2);
  assert.deepEqual(changed.seed, patch.seed);
  assert.equal((await h.call('routineSeedDelete', casSeed(seed))).code, 'CONFLICT');
  assert.deepEqual(unwrap(await h.call('routineSeedDelete', casSeed(changed))), { deleted: true });
  assert.deepEqual(unwrap(await h.call('routineSeedList', { assistantId })), []);
  assert.equal(h.createAutomation.mock.callCount(), 0);
});

test('explicit activation reserves atomically, materializes one watcher and replays the same operation', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('releases'));
  const [seed] = unwrap(await h.call('routineSeedList', { assistantId }));
  const input = { ...casSeed(seed), requestId: randomUUID(), spec: watcher };
  await h.call('start', { id: assistantId, request: composerRequest });
  assert.equal(h.createAutomation.mock.callCount(), 0);
  assert.equal((await h.call('routineSeedActivate', { ...input, spec: ritual })).code, 'INVALID_CONFIG');
  assert.equal((await h.call('routineSeedActivate', { ...input, expectedRevision: 2 })).code, 'CONFLICT');
  h.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON assistant_template_receipts BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  assert.equal((await h.call('routineSeedActivate', input)).code, 'INTERNAL');
  assert.equal(h.count('assistant_routine_seeds'), 1);
  assert.equal(h.count('assistant_routines'), 0);
  assert.equal(h.count('assistant_routine_ops'), 0);
  assert.equal(h.createAutomation.mock.callCount(), 0);
  h.db.exec('DROP TRIGGER fail_receipt');
  const created = unwrap(await h.call('routineSeedActivate', input));
  assert.equal(created.state, 'ready');
  assert.equal(h.count('assistant_routine_seeds'), 0);
  assert.equal(h.count('assistant_routine_ops'), 1);
  assert.equal(h.createAutomation.mock.callCount(), 1);
  h.reload();
  assert.deepEqual(unwrap(await h.call('routineSeedActivate', input)), created);
  assert.equal((await h.call('routineSeedActivate', { ...input, spec: { ...watcher, enabled: true } })).code, 'CONFLICT');
  assert.equal(h.createAutomation.mock.callCount(), 1);
});

test('an explicitly activated ritual waits for root while untouched seeds stay local', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('review'));
  const [seed] = unwrap(await h.call('routineSeedList', { assistantId }));
  const input = { ...casSeed(seed), requestId: randomUUID(), spec: ritual };
  h.invalidate.mock.resetCalls();
  const seedCountsAtInvalidation = [];
  h.invalidate.mock.mockImplementation(tags => {
    if (JSON.stringify(tags) === JSON.stringify(['routines', assistantId]))
      seedCountsAtInvalidation.push(h.count('assistant_routine_seeds'));
  });
  const waiting = unwrap(await h.call('routineSeedActivate', input));
  assert.equal(waiting.state, 'waiting_root');
  assert.equal(h.createAutomation.mock.callCount(), 0);
  assert.deepEqual(unwrap(await h.call('routineSeedActivate', input)), waiting);
  assert.deepEqual(unwrap(await h.call('routineSeedList', { assistantId })), []);
  assert.deepEqual(seedCountsAtInvalidation.slice(0, 2), [1, 0]);
});

test('a failed automation create keeps the activated seed available', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('releases'));
  const [seed] = unwrap(await h.call('routineSeedList', { assistantId }));
  await h.call('start', { id: assistantId, request: composerRequest });
  h.createAutomation.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('invalid automation'), { status: 400, code: 'invalid_input' });
  });
  const input = { ...casSeed(seed), requestId: randomUUID(), spec: watcher };
  const result = await h.call('routineSeedActivate', input);
  assert.equal(result.code, 'INVALID_AUTOMATION');
  assert.equal(h.count('assistant_routine_seeds'), 1);
  assert.deepEqual(unwrap(await h.call('routineSeedList', { assistantId })), [seed]);
  assert.equal(h.count('assistant_routines'), 1);
});

test('profile export projects only selected portable fields and checks every selected source revision', async t => {
  const h = fixture(t);
  const { assistantId } = await h.create(templateId('releases'));
  const first = (await h.call('list')).find(item => item.id === assistantId);
  await h.call('save', { id: assistantId, name: first.name, instructions: first.instructions, avatar: first.avatar,
    preferences: { ...first.preferences, model: exactModel } });
  await h.call('start', { id: assistantId, request: composerRequest });
  const live = unwrap(await h.call('routineCreate', { assistantId, requestId: randomUUID(), spec: watcher }));
  h.db.prepare(`INSERT INTO assistant_routines (id,assistant_id,kind,project_id,automation_id,state,revision,created_at,updated_at)
    VALUES ('routine_legacy',?,'legacy',?,'auto_legacy','ready',0,1,1)`).run(assistantId, projectId);
  h.db.prepare('UPDATE assistant_watcher_state SET snapshot_json=? WHERE routine_id=?')
    .run('{"privateBaseline":"internal_snapshot_value"}', live.routineId);
  await h.call('save', profileInput);
  const foreign = unwrap(await h.call('memoryPut', { assistantId: ordinaryId, key: 'outside', title: 'Outside',
    body: 'Unrelated', active: true, pinned: false }));
  const empty = templateExportSelection(assistantId);
  const initial = unwrap(await h.call('templateSavePreview', empty));
  assert.deepEqual(initial.template.memory, []);
  assert.deepEqual(initial.template.routines, []);
  assert.equal(Object.hasOwn(initial.template, 'defaultModel'), false);
  assert.equal(Object.hasOwn(initial.template, 'placement'), false);
  assert.ok(initial.options.routines.some(item => item.id === 'routine_legacy' && item.unavailableReason));
  assert.equal((await h.call('templateSavePreview', { ...empty, memoryIds: [foreign.id] })).code, 'NOT_FOUND');
  const keep = initial.options.memory[0].id;
  const seedId = initial.options.seeds[0].id;
  const selection = { ...empty, memoryIds: [keep], routineIds: [live.routineId], seedIds: [seedId] };
  const safe = unwrap(await h.call('templateSavePreview', selection));
  assert.equal(safe.template.memory.length, 1);
  assert.equal(safe.template.routines.length, 2);
  assert.ok(safe.template.routines.every(seed => !Object.hasOwn(seed, 'watchConfig')));
  const selected = { ...selection, includeTargets: true, modelMode: 'exact', includePlacement: true };
  const exported = unwrap(await h.call('templateSavePreview', selected));
  assert.deepEqual(exported.template.routines[0].watchConfig, watchConfig);
  assert.equal(exported.template.routines[1].watchConfig, undefined);
  assert.deepEqual(exported.template.defaultModel, exactModel);
  assert.deepEqual(exported.template.placement, { projectId, hostId: mac.hostId });
  assert.doesNotMatch(JSON.stringify(exported.template),
    /automation_id|automationId|external_fingerprint|snapshot|internal_snapshot_value|nonce|sessionOptions|root_thread|thr_spawned|asst_|auto_/);
  const send = { ...selected, requestId: randomUUID(), template: { ...exported.template, name: 'Personal release watcher' },
    sourceRevisions: exported.sourceRevisions };
  for (const field of ['profile', 'instructions', 'push'])
    assert.equal((await h.call('templateCreate', { ...send, sourceRevisions: { ...send.sourceRevisions,
      [field]: send.sourceRevisions[field] + 1 } })).code, 'CONFLICT', field);
  for (const field of ['memory', 'routines', 'seeds'])
    assert.equal((await h.call('templateCreate', { ...send, sourceRevisions: { ...send.sourceRevisions,
      [field]: send.sourceRevisions[field].map(item => ({ ...item, revision: item.revision + 1 })) } })).code, 'CONFLICT', field);
  assert.equal((await h.call('templateCreate', { ...send, template: { ...send.template,
    memory: [...send.template.memory, { key: 'added', title: 'Added', body: 'Unapproved', active: true, pinned: false }] } })).code, 'CONFLICT');
  const created = unwrap(await h.call('templateCreate', send));
  assert.deepEqual(unwrap(await h.call('templateCreate', send)), created);
  const saved = unwrap(await h.call('templateGet', { templateId: created.templateId }));
  assert.equal(saved.memory.length, 1);
  assert.equal(saved.memory[0].key, 'scope');
  const onMac = await h.preview(saved.id);
  assert.deepEqual(onMac.recommendation, exactModel);
  assert.deepEqual(onMac.warnings, []);
  const onLm = await h.preview(saved.id, lm);
  assert.equal(onLm.warnings.length, 2);
  assert.equal(onLm.requiresModelChoice, true);
  assert.equal(onLm.draft.profile.preferences.model, null);
  assert.equal(onLm.recommendation.model, 'lm-mini');
  const portable = { ...templatePreviewInput(saved.id, 1, lm), draft: onLm.draft, requestId: randomUUID() };
  assert.equal((await h.call('templateCreateProfile', portable)).code, 'INVALID_CONFIG');
  const replacement = { ...portable, draft: { ...portable.draft, profile: { ...portable.draft.profile,
    preferences: { ...portable.draft.profile.preferences, model: onLm.recommendation } } } };
  assert.ok(unwrap(await h.call('templateCreateProfile', replacement)).assistantId);
});

test('known secret formats are reported without echoing values and blocked on every template write', async t => {
  const h = fixture(t);
  const secrets = ['ghp_' + 'x'.repeat(36), 'github_pat_' + 'y'.repeat(48), 'sk-test_fixture_123',
    'AIza' + 'Z'.repeat(35), '-----BEGIN OPENSSH PRIVATE KEY-----', 'Bearer fake.access.token',
    'Basic ' + Buffer.from('fixture:password').toString('base64'),
    ...['gho_', 'ghu_', 'ghs_', 'ghr_'].map(prefix => prefix + 'x'.repeat(36))];
  const withoutInstructions = { ...templateExportSelection(ordinaryId), selection: { instructions: false, avatar: false, push: false } };
  const created = unwrap(await h.call('templateCreate', { requestId: randomUUID(), template: defaultContent }));
  for (const secret of secrets) {
    await h.call('save', { ...profileInput, instructions: secret });
    const input = templateExportSelection(ordinaryId);
    const preview = unwrap(await h.call('templateSavePreview', input));
    assert.deepEqual(preview.secretFields, ['instructions']);
    const exportResult = await h.call('templateCreate', { ...input, requestId: randomUUID(), template: preview.template,
      sourceRevisions: preview.sourceRevisions });
    assert.equal(exportResult.code, 'INVALID_CONFIG');
    assert.ok(!JSON.stringify(exportResult).includes(secret));
    const template = { ...defaultContent, memory: [{ key: 'note', title: 'Test', body: secret, active: true, pinned: false }] };
    assert.equal((await h.call('templateCreate', { requestId: randomUUID(), template })).code, 'INVALID_CONFIG');
    assert.equal((await h.call('templateUpdate', { templateId: created.templateId, requestId: randomUUID(),
      expectedRevision: 1, template })).code, 'INVALID_CONFIG');
  }
  const clean = unwrap(await h.call('templateSavePreview', withoutInstructions));
  assert.deepEqual(clean.secretFields, []);
  assert.equal(clean.template.instructions, '');
  assert.equal(clean.template.avatar, null);
  assert.equal(clean.template.push.mode, 'off');
  assert.equal(h.count('assistant_templates'), 1);
});

test('user CRUD is idempotent and uses CAS, and deleting a source preserves profiles and interview provenance', async t => {
  const h = fixture(t);
  const createInput = { requestId: randomUUID(), template: defaultContent };
  const created = unwrap(await h.call('templateCreate', createInput));
  const { templateId: id } = created;
  assert.match(id, /^user:[a-f0-9-]{36}$/);
  assert.deepEqual(unwrap(await h.call('templateCreate', createInput)), created);
  assert.equal((await h.call('templateCreate', { ...createInput, template: { ...defaultContent, name: 'Other' } })).code, 'CONFLICT');
  const { assistantId } = await h.create(id);
  h.db.prepare(`INSERT INTO assistant_interviews(interview_id,request_id,request_hash,project_id,nonce,state,created_at,
    updated_at,source_template_id,source_template_revision) VALUES (?,?,?,?,?,'starting',1,1,?,1)`)
    .run(randomUUID(), randomUUID(), 'hash', projectId, randomUUID(), id);
  const update = { templateId: id, expectedRevision: 1, requestId: randomUUID(), template: { ...defaultContent, name: 'Updated' } };
  assert.deepEqual(unwrap(await h.call('templateUpdate', update)), { templateId: id, revision: 2 });
  assert.deepEqual(unwrap(await h.call('templateUpdate', update)), { templateId: id, revision: 2 });
  assert.equal((await h.call('templateUpdate', { ...update, requestId: randomUUID() })).code, 'CONFLICT');
  assert.equal((await h.call('templatePreview', templatePreviewInput(id, 1, mac))).currentRevision, 2);
  assert.equal((await h.call('templateUpdate', { ...update, templateId: templateId('releases'), requestId: randomUUID() })).code, 'FORBIDDEN');
  const remove = { templateId: id, expectedRevision: 1, requestId: randomUUID() };
  assert.equal((await h.call('templateDelete', remove)).code, 'CONFLICT');
  assert.equal((await h.call('templateDelete', { ...remove, templateId: templateId('releases') })).code, 'FORBIDDEN');
  const deletion = { ...remove, expectedRevision: 2 };
  assert.deepEqual(unwrap(await h.call('templateDelete', deletion)), { deleted: true });
  assert.deepEqual(unwrap(await h.call('templateDelete', deletion)), { deleted: true });
  assert.equal((await h.call('templateGet', { templateId: id })).code, 'NOT_FOUND');
  assert.equal((await h.call('list')).find(profile => profile.id === assistantId).templateId, id);
  assert.equal(h.db.prepare('SELECT source_template_id FROM assistant_interviews').get().source_template_id, id);
});

test('UTF-8 size and installation count are limited, with section-bound pages of 25', async t => {
  const h = fixture(t);
  const large = { ...defaultContent,
    memory: Array.from({ length: 32 }, (_, index) => ({ key: 'key-' + index,
      title: 'Data', body: '\u0000'.repeat(1000), active: true, pinned: false })),
    routines: Array.from({ length: 8 }, () => ({ kind: 'ritual', name: 'Data', prompt: '述'.repeat(3500), trigger: null })),
  };
  assert.ok(templateContent.safeParse(large).success);
  assert.ok(Buffer.byteLength(JSON.stringify(large), 'utf8') > 256 * 1024);
  assert.equal((await h.call('templateCreate', { requestId: randomUUID(), template: large })).code, 'LIMIT_REACHED');
  assert.equal(h.count('assistant_templates'), 0);
  for (let i = 0; i < 100; i++)
    unwrap(await h.call('templateCreate', { requestId: randomUUID(), template: { ...defaultContent, name: 'Copy ' + i } }));
  assert.equal((await h.call('templateCreate', { requestId: randomUUID(), template: defaultContent })).code, 'LIMIT_REACHED');
  const first = unwrap(await h.call('templateList', { source: 'user' }));
  assert.equal(first.items.length, 25);
  assert.equal((await h.call('templateList', { source: 'builtin', cursor: first.nextCursor })).code, 'INVALID_CONFIG');
  let page = first;
  const ids = [];
  while (page) {
    assert.equal(page.items.length, 25);
    ids.push(...page.items.map(item => item.templateId));
    page = page.nextCursor ? unwrap(await h.call('templateList', { source: 'user', cursor: page.nextCursor })) : null;
  }
  assert.equal(new Set(ids).size, 100);
  const all = unwrap(await h.call('templateList', {}));
  assert.equal(all.items.filter(item => item.source === 'builtin').length, 6);
  assert.equal(assistantsRpc.templateList.output.parse({ ok: true, data: all }).data.items.length, 25);
});

test('portable template export/import roundtrips, rejects secrets and malformed payloads, and replays requestId', async t => {
  const h = fixture(t);
  const created = unwrap(await h.call('templateCreate', { requestId: randomUUID(), template: defaultContent }));
  const exported = unwrap(await h.call('templateExport', { templateId: created.templateId }));
  assert.match(exported.filename, /^[a-z0-9-]+\.pals\.json$/);
  assert.equal(exported.payload.format, 'bb-pals-template');
  assert.equal(exported.payload.version, 1);
  assert.ok(Date.parse(exported.payload.exportedAt));
  assert.deepEqual(exported.payload.template, templateContent.parse(defaultContent));
  assert.equal('id' in exported.payload.template, false);
  assert.equal('source' in exported.payload.template, false);
  assert.equal('revision' in exported.payload.template, false);

  const requestId = randomUUID();
  const imported = unwrap(await h.call('templateImport', { payload: exported.payload, requestId }));
  assert.equal(imported.name, defaultContent.name);
  const replayed = unwrap(await h.call('templateImport', { payload: exported.payload, requestId }));
  assert.deepEqual(replayed, imported);
  assert.equal(h.count('assistant_templates'), 2);
  const copy = unwrap(await h.call('templateGet', { templateId: imported.templateId }));
  assert.deepEqual(templateContent.parse(contentOf(copy)), exported.payload.template);

  for (const [name, payload, code] of [
    ['malformed', { format: 'wrong' }, 'INVALID_CONFIG'],
    ['secret', { ...exported.payload, template: { ...exported.payload.template, instructions: 'token sk-test123456' } }, 'INVALID_CONFIG'],
    ['oversize', { ...exported.payload, padding: 'x'.repeat(256 * 1024) }, 'LIMIT_REACHED'],
  ]) {
    const result = await h.call('templateImport', { payload, requestId: randomUUID() });
    assert.equal(result.ok, false, name);
    assert.equal(result.code, code, name);
  }

  const secretTemplate = { ...defaultContent, instructions: 'use sk-test123456' };
  h.db.prepare('INSERT INTO assistant_templates(id,definition_json,revision,created_at,updated_at) VALUES (?,?,1,1,1)')
    .run('user:' + randomUUID(), JSON.stringify(secretTemplate));
  const secretId = h.db.prepare("SELECT id FROM assistant_templates WHERE definition_json LIKE '%sk-test123456%'").get().id;
  const rejectedExport = await h.call('templateExport', { templateId: secretId });
  assert.equal(rejectedExport.ok, false);
  assert.equal(rejectedExport.code, 'INVALID_CONFIG');
});

test('templateImport enforces maxTemplates, builtin export is portable, and replay conflicts are explicit', async t => {
  const h = fixture(t);
  const builtin = unwrap(await h.call('templateExport', { templateId: templateId('releases') }));
  assert.equal(builtin.payload.format, 'bb-pals-template');
  assert.equal(builtin.payload.template.name.length > 0, true);

  const created = unwrap(await h.call('templateCreate', { requestId: randomUUID(), template: defaultContent }));
  const exported = unwrap(await h.call('templateExport', { templateId: created.templateId }));
  const requestId = randomUUID();
  unwrap(await h.call('templateImport', { payload: exported.payload, requestId }));
  const changed = { ...exported.payload, template: { ...exported.payload.template, name: 'Changed payload' } };
  const conflict = await h.call('templateImport', { payload: changed, requestId });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'CONFLICT');

  for (let i = h.count('assistant_templates'); i < 100; i++)
    h.db.prepare('INSERT INTO assistant_templates(id,definition_json,revision,created_at,updated_at) VALUES (?,?,1,1,1)')
      .run('user:' + randomUUID(), JSON.stringify({ ...defaultContent, name: 'bulk ' + i }));
  const limited = await h.call('templateImport', { payload: exported.payload, requestId: randomUUID() });
  assert.equal(limited.ok, false);
  assert.equal(limited.code, 'LIMIT_REACHED');
});
