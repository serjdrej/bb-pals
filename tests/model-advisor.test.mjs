import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { modelAdvisor, recommend } from '../model-advisor.ts';
import { assistantsRpc } from '../rpc.ts';
import { matchingModelCatalog } from '../ui-logic.ts';
import { harness } from './server-fixture.mjs';

const mac = { kind: 'host', hostId: 'host_mac', projectId: 'proj_bb' };
const lm = { kind: 'host', hostId: 'host_lm', projectId: 'proj_bb' };
const workspace = { kind: 'environment', environmentId: 'env_bb' };
const neon = 'gemini-4-neon';
const antigravity = 'acp-antigravity-lm';
const provider = (id, modelCatalogScope = 'host') => ({ id, available: true, capabilities: { modelCatalogScope } });
const model = (name, efforts = ['low', 'medium', 'high'], options = {}) => ({
  id: name, model: name, displayName: name, isDefault: false, reasoningDiscovery: 'known', defaultReasoningEffort: 'medium',
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })), ...options,
});
const options = (models, selectedOnlyModels = []) => ({ models, selectedOnlyModels, modelLoadError: null });
const missing = { ...options([]), modelLoadError: {
  code: 'missing_executable', providerId: antigravity, detail: 'person@corp.example: C:\\Users\\private\\agent.exe',
} };
const architecture = (providerId, model) => ({ providerId, model, reasoningLevel: 'medium' });

function sdkFor(t, {
  providers = [provider('codex'), provider('claude-code'), provider(antigravity), provider('opencode2', 'workspace')],
  projectProvider = antigravity, defaultProvider = null, order = ['codex', 'opencode2'], lookup, execution,
} = {}) {
  const hosts = [mac, lm].map(({ hostId }) => ({
    id: hostId, name: hostId === lm.hostId ? 'Windows workstation' : 'owner@example.org /home/owner',
    status: 'connected', lifecycle: { phase: 'active' }, threadStorageRootPath: '/home/owner',
  }));
  const projects = [
    { id: 'proj_bb', kind: 'standard', name: 'ssh://git.example.org/private', gitRemoteUrl: 'ssh://git.example.org/private',
      sources: hosts.map(host => ({ hostId: host.id, path: '/home/owner/checkouts' })) },
    { id: 'proj_single', kind: 'standard', name: 'On laptop', sources: [{ hostId: mac.hostId, path: '/Users/owner' }] },
    { id: 'proj_personal', kind: 'personal', name: 'Local account', sources: [] },
  ];
  return {
    hosts: { get: t.mock.fn(async ({ hostId }) => hosts.find(host => host.id === hostId)), list: t.mock.fn(async () => hosts) },
    projects: {
      list: t.mock.fn(async () => projects),
      defaultExecutionOptions: t.mock.fn(async () => projectProvider ? { providerId: projectProvider, reasoningLevel: 'high' } : null),
    },
    environments: { get: t.mock.fn(async ({ environmentId }) => ({
      id: environmentId, hostId: mac.hostId, projectId: 'proj_bb', lifecycle: { phase: 'active' },
    })) },
    providers: {
      list: t.mock.fn(async () => providers),
      models: t.mock.fn(async args => lookup ? lookup(args) : options([])),
    },
    system: {
      config: t.mock.fn(async () => ({ primaryHostId: mac.hostId,
        generalSettings: { defaultProviderId: defaultProvider, providerOrder: order }, env: { PRIVATE: 'credential' } })),
      executionOptions: t.mock.fn(async args => execution ? execution(args) : options([])),
    },
  };
}

test('route-specific RPC skips a missing executable despite available:true, respects workspace scope and sanitizes replies', async t => {
  const sdk = sdkFor(t, { lookup({ providerId, hostId }) {
    if (providerId === antigravity) return hostId === lm.hostId ? options([model(neon, undefined, { isDefault: true })]) : missing;
    if (providerId === 'codex') return options([
      model('gpt-6.2-astra', undefined, { id: 'private@example.org', displayName: 'C:\\Users\\private',
        description: 'raw log', sessionOptions: [{ id: 'cache', value: 'private-token' }] }),
      model('https://secret.example.org/path'), model('C:/Users/private'), model('/home/private'),
    ]);
    return options([]);
  } });
  const { call } = harness(t, { sdk, locale: 'ru' });
  const result = async route => {
    const reply = await call('modelCatalog', { route, tier: 'architect' });
    assert.ok(reply.ok, JSON.stringify(reply));
    assert.deepEqual(z.json().parse(reply), reply);
    return reply.data;
  };
  const macCatalog = await result(mac);
  const lmCatalog = await result(lm);
  assert.deepEqual(macCatalog.recommendation, architecture('codex', 'gpt-6.2-astra'));
  assert.deepEqual(lmCatalog.recommendation, architecture(antigravity, neon));
  assert.equal(lmCatalog.reason.code, 'project_provider');
  assert.equal(lmCatalog.shortlist[0].confidence, 'fallback');
  assert.equal(macCatalog.reason.code, 'provider_order');
  assert.deepEqual(macCatalog.providers.find(item => item.id === antigravity),
    { id: antigravity, status: 'missing_executable', scope: 'host' });
  assert.equal(macCatalog.placement.hostName, 'Машина');
  assert.equal(macCatalog.placement.projectName, 'Проект');
  const dto = JSON.stringify([macCatalog, lmCatalog]);
  assert.doesNotMatch(dto, /@|git\.example|secret\.example|private|\/home\/|Users|sessionOptions|detail|raw log|credential/);
  assert.deepEqual(sdk.providers.list.mock.calls.slice(0, 2).map(call => call.arguments[0]), [{ hostId: mac.hostId }, { hostId: lm.hostId }]);
  const calls = sdk.providers.models.mock.calls.map(call => call.arguments[0]);
  assert.ok(calls.some(call => call.providerId === 'opencode2' && call.hostId === lm.hostId && call.projectId === lm.projectId));
  assert.ok(calls.some(call => call.providerId === 'codex' && call.hostId === mac.hostId && !Object.hasOwn(call, 'projectId')));
  const onEnvironment = await result(workspace);
  assert.deepEqual(onEnvironment.placement.route, workspace);
  assert.deepEqual(sdk.providers.list.mock.calls.at(-1).arguments[0], { environmentId: 'env_bb' });
  assert.ok(!sdk.providers.models.mock.calls.some(({ arguments: [args] }) => args.providerId === 'codex' && args.environmentId));
  for (const call of sdk.providers.models.mock.calls.map(call => call.arguments[0]).filter(call => call.environmentId))
    assert.equal(Object.hasOwn(call, 'hostId') || Object.hasOwn(call, 'projectId'), false);
  const placement = (await call('catalog', { withModelPlacement: true })).placement;
  assert.deepEqual(placement.projects.find(item => item.id === 'proj_single').hostIds, [mac.hostId]);
});

test('workspace providers require a checkout, and unavailable placements are rejected before model calls', async t => {
  const sdk = sdkFor(t, { providers: [provider('opencode2', 'workspace')] });
  const { page } = modelAdvisor(sdk);
  assert.equal((await page({ route: { kind: 'host', hostId: lm.hostId }, tier: 'architect' })).providers[0].status, 'workspace_required');
  assert.equal((await page({ route: { ...lm, projectId: 'proj_personal' }, tier: 'architect' })).providers[0].status, 'workspace_required');
  await assert.rejects(page({ route: { ...lm, projectId: 'proj_single' }, tier: 'architect' }), { code: 'UNAVAILABLE' });
  (await sdk.hosts.get({ hostId: lm.hostId })).status = 'disconnected';
  await assert.rejects(page({ route: lm, tier: 'architect' }), { code: 'UNAVAILABLE' });
  assert.equal(sdk.providers.models.mock.callCount(), 0);
  assert.deepEqual(sdk.projects.list.mock.calls[0].arguments, [{ includePersonal: true }]);
});

test('discovery probes at most three unknown contenders and confirms medium from the addressed result', async t => {
  const unknown = (name, opts = {}) => model(name, [], { reasoningDiscovery: 'unknown', ...opts });
  const contenders = ['6.2', '6.1', '6', '5.10', '5.6'].map(version => 'gpt-' + version + '-astra');
  const sdk = sdkFor(t, {
    providers: [provider('opencode2', 'workspace')], lookup: () => options([...contenders.map(name => unknown('ns/' + name)),
      model('ns/gpt-19-astra', []), unknown('ns/gpt-20-astra-mini')]),
    execution({ selectedModel }) {
      return options([model(selectedModel, selectedModel.includes('6.1') ? ['medium', 'high'] : [])]);
    },
  });
  const { page } = modelAdvisor(sdk);
  const catalog = await page({ route: workspace, tier: 'architect' });
  assert.deepEqual(catalog.recommendation, architecture('opencode2', 'ns/gpt-6.1-astra'));
  const calls = sdk.system.executionOptions.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(calls.map(call => call.selectedModel), contenders.slice(0, 3).map(name => 'ns/' + name));
  for (const call of calls) assert.deepEqual(Object.keys(call).sort(), ['environmentId', 'preferCached', 'providerId', 'selectedModel', 'signal']);
  assert.deepEqual(catalog.models.find(item => item.model === 'ns/gpt-19-astra').reasoningLevels, []);
});

test('architect ranks numeric versions, favors Opus over Fable, and excludes small, alias and specialized candidates', async t => {
  const sdk = sdkFor(t, {
    providers: [provider('codex'), provider('claude-code'), provider('acp-devin')],
    lookup: ({ providerId }) => options((providerId === 'codex' ? [
      'gpt-5.6-astra', 'gpt-5.10-astra', 'gpt-6-astra', 'gpt-6.1-astra', 'gpt-6.2-astra',
      'gpt-9-astra-mini', 'gpt-9-astra-luna', 'gpt-9-astra-vision', 'gpt-9-astra-adaptive', 'gpt-9-astra-fusion',
    ] : providerId === 'claude-code' ? [
      'claude-fable-9-2', 'claude-opus-5-6', 'claude-opus-5-10', 'claude-sonnet-5-5', 'gemini-9-pro-flash',
    ] : ['acp-default']).map(name => model(name))),
  });
  const { readCatalog } = modelAdvisor(sdk);
  const catalog = await readCatalog(mac);
  assert.deepEqual(recommend(catalog, 'architect', { providerOrder: ['claude-code'] }).recommendation,
    architecture('claude-code', 'claude-opus-5-10'));
  const codex = catalog.providers.find(item => item.provider.id === 'codex');
  assert.deepEqual(recommend(catalog, 'architect', { defaultProviderId: 'codex' }).recommendation,
    architecture('codex', 'gpt-6.2-astra'));
  codex.candidates = codex.candidates.filter(item => !item.entry.model.startsWith('gpt-6'));
  assert.deepEqual(recommend(catalog, 'architect', { projectProviderId: 'codex', defaultProviderId: 'claude-code' }).recommendation,
    architecture('codex', 'gpt-5.10-astra'));
  const devin = catalog.providers.find(item => item.provider.id === 'acp-devin');
  assert.equal(recommend({ ...catalog, providers: [devin] }, 'architect').recommendation, null);
  assert.equal(recommend(catalog, 'light').recommendation.reasoningLevel, 'low');
});

test('selected-only aliases restore a canonical manual model but never enter the automatic shortlist', async t => {
  const legacy = model('vendor/legacy-opus', ['medium'], { id: 'legacy-alias' });
  const sdk = sdkFor(t, { providers: [provider('codex')], lookup: () => options([model('gpt-6-sol')], [legacy]) });
  const { page } = modelAdvisor(sdk);
  const input = { route: mac, tier: 'architect', providerId: 'codex', selectedModel: 'legacy-alias', reasoningLevel: 'medium' };
  const restored = await page(input);
  assert.deepEqual(restored.recommendation, architecture('codex', 'vendor/legacy-opus'));
  assert.equal(restored.reason.code, 'manual');
  assert.equal(restored.models.find(item => item.model === 'vendor/legacy-opus').selectedOnly, true);
  assert.equal(restored.automaticRecommendation, null);
  assert.deepEqual(restored.shortlist, []);
  const rejected = await page({ ...input, refresh: true, reasoningLevel: 'high' });
  assert.equal(rejected.recommendation, null);
  assert.equal(rejected.reason.code, 'manual_unavailable');
  assert.equal(sdk.providers.models.mock.calls.at(-1).arguments[0].preferCached, false);
  assert.equal((await page({ ...input, providerId: 'not-codex' })).recommendation, null);
});

test('a selected-only catalog can restore a manual choice without an automatic candidate', async t => {
  const sdk = sdkFor(t, { providers: [provider('codex')], lookup: () => options([], [model('legacy-opus', ['provider-specific:extra-deep'])]) });
  const result = await modelAdvisor(sdk).page({ route: mac, tier: 'architect',
    providerId: 'codex', selectedModel: 'legacy-opus', reasoningLevel: 'provider-specific:extra-deep', refresh: true });
  assert.deepEqual(result.recommendation, { providerId: 'codex', model: 'legacy-opus', reasoningLevel: 'provider-specific:extra-deep' });
  assert.equal(result.automaticRecommendation, null);
});

test('the shortlist is computed before pagination and cursors are bound to the route and snapshot', async t => {
  const sdk = sdkFor(t, {
    providers: [provider('codex')], lookup: () => options([
      ...Array.from({ length: 25 }, (_, i) => model('fallback-' + i)), model('gpt-6.2-astra'),
    ]),
  });
  const { page } = modelAdvisor(sdk);
  const input = { route: mac, tier: 'architect' };
  const first = await page(input);
  assert.equal(first.models.length, 25);
  assert.equal(first.models.some(item => item.model === 'gpt-6.2-astra'), false);
  assert.equal(first.recommendation.model, 'gpt-6.2-astra');
  assert.ok(assistantsRpc.modelCatalog.input.safeParse({ ...input, cursor: first.nextCursor }).success);
  assert.deepEqual((await page({ ...input, cursor: first.nextCursor })).models.map(item => item.model), ['gpt-6.2-astra']);
  await assert.rejects(page({ ...input, route: lm, cursor: first.nextCursor }), { code: 'INVALID_CONFIG' });
});

test('late replies stay on their original route and the discovery limit applies across concurrent reads', async t => {
  const releases = [];
  const sdk = sdkFor(t, {
    providers: [provider('codex'), provider('claude-code'), provider(antigravity), provider('acp-devin')],
    lookup: ({ hostId, providerId }) => new Promise(resolve => releases.push(() =>
      resolve(providerId === 'codex' ? options([model(hostId === mac.hostId ? 'gpt-6.1-astra' : 'gpt-6.2-astra')]) : missing))),
  });
  const { page } = modelAdvisor(sdk);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const old = page({ route: mac, tier: 'architect' });
  await tick();
  assert.equal(releases.length, 3);
  const finishOldRoute = releases.pop();
  const current = page({ route: lm, tier: 'architect' });
  await tick();
  assert.equal(sdk.providers.models.mock.callCount(), 3);
  for (let i = 0; i < 5; i++) {
    releases.splice(0).forEach(finish => finish());
    await tick();
  }
  const latest = await current;
  assert.equal(latest.recommendation.model, 'gpt-6.2-astra');
  finishOldRoute();
  const stale = await old;
  assert.equal(matchingModelCatalog(lm, stale), undefined);
  assert.equal(matchingModelCatalog(lm, latest), latest);
  assert.equal(stale.recommendation.model, 'gpt-6.1-astra');
  assert.equal((await page({ route: lm, tier: 'architect' })).recommendation.model, 'gpt-6.2-astra');
});

test('successful discovery is reused for 60 seconds and failures are retried after 5 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const sdk = sdkFor(t, {
    providers: [provider('codex'), provider(antigravity)],
    lookup: ({ providerId }) => providerId === 'codex' ? options([model('gpt-6.2-astra')]) : missing,
  });
  const { page } = modelAdvisor(sdk);
  const input = { route: mac, tier: 'architect' };
  await page(input);
  t.mock.timers.setTime(4_999);
  await page(input);
  assert.equal(sdk.providers.models.mock.callCount(), 2);
  t.mock.timers.setTime(5_000);
  await page(input);
  assert.equal(sdk.providers.models.mock.callCount(), 3);
  assert.equal(sdk.providers.models.mock.calls.at(-1).arguments[0].providerId, antigravity);
  t.mock.timers.setTime(60_000);
  await page(input);
  assert.equal(sdk.providers.models.mock.callCount(), 5);
});
