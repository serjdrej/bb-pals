import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { WatchFault } from './automations-adapter.ts';
import {
  catalogId, catalogModelId, modelEffort,
  type ModelCatalogEntry, type ModelPlacement, type ModelProvider, type ModelReason, type ModelRecommendationTier,
  type ModelRoute, type ModelSelection, type RpcData, type RpcInput,
} from './rpc.ts';

type Sdk = BbPluginApi['sdk'];
type Host = Awaited<ReturnType<Sdk['hosts']['list']>>[number];
type Project = Awaited<ReturnType<Sdk['projects']['list']>>[number];
type Options = Awaited<ReturnType<Sdk['providers']['models']>>;
type Option = Options['models'][number];
type Selected = { providerId: string; model?: string };
type Candidate = {
  entry: ModelCatalogEntry;
  aliases: string[];
  architectRank: number;
  version: number[];
};
type ProviderCatalog = { provider: ModelProvider; candidates: Candidate[]; selected?: Candidate };
type Preferences = {
  projectProviderId?: string;
  defaultProviderId?: string;
  providerOrder?: string[];
  manual?: ModelSelection;
};
type Catalog = { placement: ModelPlacement; providers: ProviderCatalog[]; preferences: Preferences };
type Recommendation = { recommendation: ModelSelection | null; reason: ModelReason };

const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const isAntigravity = (id: string) => id === 'acp-antigravity' || id.startsWith('acp-antigravity-');
const isActive = (host: Host) => host.status === 'connected' && host.lifecycle.phase === 'active';

export function safeCatalogLabel(value: string, fallback: string) {
  return /^[\p{L}\p{N} ._()-]{1,128}$/u.test(value) && value.trim().length ? value : fallback;
}

export function modelPlacements(hosts: Host[], projects: Project[], primaryHostId?: string | null) {
  const activeHosts = hosts.filter(host => isActive(host) && catalogId.safeParse(host.id).success);
  return {
    primaryHostId: activeHosts.some(host => host.id === primaryHostId) ? primaryHostId ?? null : null,
    hosts: activeHosts.map(host => ({ id: host.id, name: safeCatalogLabel(host.name, 'Машина') })),
    projects: projects.filter(project => catalogId.safeParse(project.id).success).map(project => ({
      id: project.id, name: project.kind === 'personal' ? 'Без проекта' : safeCatalogLabel(project.name, 'Проект'),
      hostIds: activeHosts.filter(host => project.kind === 'personal' || project.sources.some(source => source.hostId === host.id))
        .map(host => host.id),
    })),
  };
}

function classify(providerId: string, option: Pick<Option, 'model' | 'isDefault'>) {
  const name = option.model.toLowerCase().split('/').at(-1)!;
  const tokens = name.split(/[^a-z0-9]+/);
  const has = (...modifiers: string[]) => modifiers.some(word => tokens.includes(word));
  const version = (name.match(/\d+(?:[.-]\d+)*/)?.[0] ?? '').split(/[.-]/).filter(Boolean).map(Number);
  const safeText = !has('default', 'adaptive', 'fusion', 'alias', 'embedding', 'embeddings', 'embed', 'rerank', 'reranker',
    'image', 'imagen', 'vision', 'audio', 'tts', 'video', 'speech', 'transcribe', 'transcription', 'realtime', 'robotics', 'moderation');
  let tier: ModelCatalogEntry['tier'] = 'balanced';
  let confidence: ModelCatalogEntry['confidence'] = 'fallback';
  let architectRank = 0;
  if (has('mini', 'nano', 'lite', 'small', 'haiku', 'flash', 'luna')) {
    tier = 'light';
    confidence = 'family';
  } else if (safeText && (has('astra', 'opus', 'fable') || /^gemini[-.0-9]/.test(name) && has('pro'))) {
    tier = 'deep';
    confidence = 'family';
    architectRank = has('astra', 'opus') ? 3 : has('fable') ? 1 : 2;
  } else if (has('sonnet', 'sol', 'terra')) {
    confidence = 'family';
  } else if (safeText && isAntigravity(providerId) && /^gemini-\d/.test(name) && version[0] >= 4 &&
    !option.model.includes('/') && option.isDefault) {
    tier = 'deep';
    architectRank = 1;
  }
  return { tier, confidence, architectRank, version };
}

export function modelTierOf(model: { providerId: string; model: string } | null) {
  return model ? classify(model.providerId, { model: model.model, isDefault: false }).tier : 'balanced';
}

function placementFault(error: unknown) {
  const status = (error as { status?: number } | undefined)?.status;
  return new WatchFault(status === 404 ? 'NOT_FOUND' : status === 401 || status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE',
    'Не удалось проверить выбранное размещение.');
}

function safeValues(values: string[], schema: typeof catalogId) {
  return [...new Set(values.filter(value => schema.safeParse(value).success))].slice(0, 32);
}

function candidate(providerId: string, option: Option, selectedOnly = false): Candidate {
  const { tier, confidence, architectRank, version } = classify(providerId, option);
  const reasoningDiscovery = option.reasoningDiscovery === 'unknown' ? 'unknown' : 'known';
  return {
    aliases: option.id === option.model || !catalogModelId.safeParse(option.id).success ? [] : [option.id],
    architectRank, version,
    entry: {
      providerId, model: option.model, tier, confidence, isDefault: option.isDefault, selectedOnly,
      reasoningDiscovery,
      reasoningLevels: reasoningDiscovery === 'known'
        ? safeValues(option.supportedReasoningEfforts.map(effort => effort.reasoningEffort), modelEffort) : [],
      serviceTiers: safeValues(option.supportedServiceTiers?.map(tier => tier.id) ?? [], catalogId),
    },
  };
}

function compareVersions(a: number[], b: number[]) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function compareCandidates(a: Candidate, b: Candidate, architect: boolean) {
  return (architect ? b.architectRank - a.architectRank : Number(b.entry.confidence === 'family') - Number(a.entry.confidence === 'family')) ||
    compareVersions(a.version, b.version) || Number(b.entry.isDefault) - Number(a.entry.isDefault) || ordered(a.entry.model, b.entry.model);
}

function matches(candidates: Candidate[], model: string | undefined) {
  if (!model) return undefined;
  return candidates.find(({ entry }) => entry.model === model) ?? candidates.find(({ aliases }) => aliases.includes(model));
}

function fallbackRank(id: string) {
  if (id === 'codex') return 0;
  if (id === 'claude-code') return 1;
  if (isAntigravity(id)) return 2;
  if (id === 'opencode2') return 3;
  if (id === 'acp-devin') return 4;
  return 5;
}

const reasons: Record<ModelReason['code'], string> = {
  manual: 'Сохранённый выбор доступен на этой машине.',
  manual_unavailable: 'Сохранённая модель или её настройки недоступны. Выберите замену.',
  project_provider: 'Провайдер из последних настроек проекта.',
  global_provider: 'Провайдер по умолчанию в настройках BB.',
  provider_order: 'Первый подходящий провайдер в вашем порядке BB.',
  fallback_provider: 'Первый доступный провайдер с подходящей моделью.',
  no_match: 'На этом маршруте нет подтверждённой модели для выбранного режима. Выберите модель вручную.',
};
const reason = (code: ModelReason['code']): ModelReason => ({ code, message: reasons[code] });

function ranked(catalog: Catalog, tier: ModelRecommendationTier, preferences: Preferences) {
  const prioritized = new Map<string, ModelReason['code']>();
  function prefer(id: string | undefined, code: ModelReason['code']) {
    if (id && !prioritized.has(id)) prioritized.set(id, code);
  }
  prefer(preferences.projectProviderId, 'project_provider');
  prefer(preferences.defaultProviderId, 'global_provider');
  for (const id of preferences.providerOrder ?? []) prefer(id, 'provider_order');
  const fallback = catalog.providers.map(item => item.provider.id)
    .sort((a, b) => fallbackRank(a) - fallbackRank(b) || ordered(a, b));
  for (const id of fallback) prefer(id, 'fallback_provider');
  const preferredEffort = tier === 'light' ? 'low' : 'medium';
  return [...prioritized].flatMap(([id, code]) => {
    const provider = catalog.providers.find(item => item.provider.id === id);
    if (provider?.provider.status !== 'ready') return [];
    return provider.candidates
      .filter(({ entry, architectRank }) => entry.reasoningLevels.includes(preferredEffort) &&
        (tier === 'architect' ? architectRank > 0 : entry.tier === tier && (tier !== 'deep' || entry.confidence === 'family' || architectRank > 0)))
      .sort((a, b) => compareCandidates(a, b, tier === 'architect'))
      .map(({ entry }) => ({ entry, code, reasoningLevel: preferredEffort }));
  });
}

export function recommend(catalog: Catalog, tier: ModelRecommendationTier, preferences: Preferences = catalog.preferences): Recommendation {
  if (preferences.manual) {
    const manual = preferences.manual;
    const provider = catalog.providers.find(item => item.provider.id === manual.providerId);
    const entry = matches([...(provider?.candidates ?? []), ...(provider?.selected ? [provider.selected] : [])], manual.model)?.entry;
    const supported = entry && entry.reasoningDiscovery === 'known' && (entry.reasoningLevels.length
      ? entry.reasoningLevels.includes(manual.reasoningLevel) : ['', 'default', 'none'].includes(manual.reasoningLevel));
    if (provider?.provider.status === 'ready' && entry && supported &&
      (!manual.serviceTier || manual.serviceTier === 'default' || entry.serviceTiers.includes(manual.serviceTier))) {
      return { recommendation: { ...manual, model: entry.model }, reason: reason('manual') };
    }
    const unavailable = reason('manual_unavailable');
    if (provider?.provider.status === 'missing_executable')
      unavailable.message = 'BB не нашёл исполняемый файл выбранного провайдера на этой машине. Выберите замену.';
    return { recommendation: null, reason: unavailable };
  }
  const first = ranked(catalog, tier, preferences)[0];
  if (first) {
    const { entry: { providerId, model }, reasoningLevel, code } = first;
    return { recommendation: { providerId, model, reasoningLevel }, reason: reason(code) };
  }
  return { recommendation: null, reason: tier === 'architect'
    ? { code: 'no_match', message: 'На этом маршруте нет модели для интервью с подтверждённым medium. Выберите модель вручную.' }
    : reason('no_match') };
}

// Instance-local cache. The key includes the route and selected model, and
// each request owns its result even if a newer request replaces its entry.
function discovery(sdk: Sdk) {
  type Read = () => Promise<Options>;
  const cache = new Map<string, { expires: number; promise: Promise<Options | null> }>();
  const queue: (() => void)[] = [];
  let running = 0;
  function drain() {
    while (running < 3 && queue.length) queue.shift()!();
  }
  function load(key: string, read: Read, fresh: boolean) {
    const current = cache.get(key);
    if (!fresh && current && current.expires > Date.now()) return current.promise;
    const entry = { expires: Infinity, promise: new Promise<Options | null>(resolve => {
      queue.push(() => {
        running++;
        void Promise.resolve().then(read).then(resolve, () => resolve(null)).finally(() => {
          running--;
          drain();
        });
      });
    }) };
    void entry.promise.then(result => {
      entry.expires = Date.now() + (result && !result.modelLoadError && result.models.length ? 60_000 : 5_000);
    });
    cache.delete(key);
    cache.set(key, entry);
    drain();
    if (cache.size > 512) cache.delete(cache.keys().next().value!);
    return entry.promise;
  }
  return (routing: { hostId: string; projectId?: string } | { environmentId: string },
    providerId: string, fresh: boolean, selectedModel?: string) => {
    const key = JSON.stringify([routing, providerId, selectedModel ?? null]);
    return load(key, () => {
      const args = { ...routing, providerId, preferCached: !fresh, signal: AbortSignal.timeout(20_000) };
      return selectedModel === undefined ? sdk.providers.models(args) : sdk.system.executionOptions({ ...args, selectedModel });
    }, fresh);
  };
}

export function modelAdvisor(sdk: Sdk) {
  const discover = discovery(sdk);

  async function resolvePlacement(route: ModelRoute) {
    const environment = route.kind === 'environment' ? await sdk.environments.get({ environmentId: route.environmentId })
      .catch(error => { throw placementFault(error); }) : null;
    const hostId = route.kind === 'host' ? route.hostId : environment!.hostId;
    const projectId = route.kind === 'host' ? route.projectId : environment!.projectId;
    const [host, projects] = await Promise.all([
      sdk.hosts.get({ hostId }),
      sdk.projects.list({ includePersonal: true }),
    ]).catch(error => { throw placementFault(error); });
    if (!isActive(host) || (environment && environment.lifecycle.phase !== 'active'))
      throw new WatchFault('UNAVAILABLE', 'Выбранное размещение сейчас недоступно.');
    const project = projectId ? projects.find(item => item.id === projectId) : undefined;
    if (projectId && !project) throw new WatchFault('NOT_FOUND', 'Выбранный проект недоступен.');
    if (route.kind === 'host' && project?.kind === 'standard' && !project.sources.some(source => source.hostId === hostId))
      throw new WatchFault('UNAVAILABLE', 'На выбранной машине нет рабочей копии проекта.');
    if (!catalogId.safeParse(hostId).success || (projectId && !catalogId.safeParse(projectId).success))
      throw new WatchFault('INVALID_CONFIG', 'Идентификатор размещения недоступен для подбора.');
    const placement = {
      route, hostId, hostName: safeCatalogLabel(host.name, 'Машина'), projectId: projectId ?? null,
      projectName: project ? project.kind === 'personal' ? 'Без проекта' : safeCatalogLabel(project.name, 'Проект') : null,
    };
    return { placement, project };
  }

  async function readCatalog(route: ModelRoute, selected?: Selected,
    { tier = 'architect', fresh = false }: { tier?: ModelRecommendationTier; fresh?: boolean } = {}): Promise<Catalog> {
    const { placement, project } = await resolvePlacement(route);
    const { hostId, projectId } = placement;
    const listRoute = route.kind === 'environment' ? { environmentId: route.environmentId } : { hostId };
    const [providers, remembered, config] = await Promise.all([
      sdk.providers.list(listRoute),
      projectId ? sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null) : null,
      sdk.system.config().catch(() => null),
    ]).catch(() => { throw new WatchFault('UNAVAILABLE', 'Не удалось получить провайдеров для выбранного размещения.'); });
    const preferences = {
      projectProviderId: remembered?.providerId,
      defaultProviderId: config?.generalSettings.defaultProviderId ?? undefined,
      providerOrder: config?.generalSettings.providerOrder,
    };
    const available = providers.filter(provider => catalogId.safeParse(provider.id).success &&
      (!fresh || provider.id === selected?.providerId)).sort((a, b) => ordered(a.id, b.id)).slice(0, 128);
    const catalogs = await Promise.all(available.map(async (provider): Promise<ProviderCatalog> => {
      const id = provider.id;
      const scope = provider.capabilities.modelCatalogScope;
      const unavailable = (status: ModelProvider['status']): ProviderCatalog => ({ provider: { id, scope, status }, candidates: [] });
      if (!provider.available) return unavailable('provider_unavailable');
      if (scope === 'workspace' && route.kind === 'host' && project?.kind !== 'standard') return unavailable('workspace_required');
      const routing = scope === 'host' ? { hostId } : route.kind === 'environment' ? listRoute : { hostId, projectId: projectId! };
      const options = await discover(routing, id, fresh);
      if (!options || options.modelLoadError) return unavailable(options?.modelLoadError?.code ?? 'failed');
      const candidates = options.models.filter(option => catalogModelId.safeParse(option.model).success)
        .map(option => candidate(id, option));
      const selectedModel = selected?.providerId === id ? selected.model : undefined;
      const selectedOnly = (items: Option[], model: string) => matches(items
        .filter(option => catalogModelId.safeParse(option.model).success).map(option => candidate(id, option, true)), model);
      const fromCatalog = matches(candidates, selectedModel);
      let selection = fromCatalog ?? (selectedModel ? selectedOnly(options.selectedOnlyModels, selectedModel) : undefined);
      const probes = new Set<string>();
      if (selectedModel && (!selection || selection.entry.reasoningDiscovery === 'unknown'))
        probes.add(selection?.entry.model ?? selectedModel);
      if (!fresh) {
        const prospects = candidates.filter(({ entry, architectRank }) => entry.reasoningDiscovery === 'unknown' &&
          (tier === 'architect' ? architectRank > 0 : entry.tier === tier))
          .sort((a, b) => compareCandidates(a, b, tier === 'architect'));
        for (const { entry } of prospects) {
          if (probes.size >= 3) break;
          probes.add(entry.model);
        }
      }
      await Promise.all([...probes].map(async model => {
        const resolved = await discover(routing, id, fresh, model);
        if (!resolved || resolved.modelLoadError) return;
        const known = matches(resolved.models.filter(option => option.reasoningDiscovery !== 'unknown' &&
          catalogModelId.safeParse(option.model).success).map(option => candidate(id, option)), model) ??
          selectedOnly(resolved.selectedOnlyModels.filter(option => option.reasoningDiscovery !== 'unknown'), model);
        if (!known) return;
        const original = matches(candidates, model);
        if (original && original.entry.model === known.entry.model) {
          original.entry.reasoningDiscovery = 'known';
          original.entry.reasoningLevels = known.entry.reasoningLevels;
          original.entry.serviceTiers = known.entry.serviceTiers;
        }
        if (selectedModel && model === (selection?.entry.model ?? selectedModel)) {
          selection = original ?? { ...known, entry: { ...known.entry, selectedOnly: true } };
        }
      }));
      if (!candidates.length && !selection) return unavailable('empty');
      return { provider: { id, scope, status: 'ready' }, candidates, ...(selection ? { selected: selection } : {}) };
    }));
    return { placement, providers: catalogs, preferences };
  }

  async function page(input: RpcInput<'modelCatalog'>): Promise<RpcData<'modelCatalog'>> {
    const { route, tier, providerId, selectedModel, reasoningLevel, serviceTier, cursor, refresh } = input;
    const catalog = await readCatalog(route, providerId ? { providerId, ...(selectedModel ? { model: selectedModel } : {}) } : undefined,
      { tier, fresh: refresh === true });
    const automatic = recommend(catalog, tier);
    const manual = providerId && selectedModel && reasoningLevel !== undefined
      ? recommend(catalog, tier, { manual: { providerId, model: selectedModel, reasoningLevel, ...(serviceTier ? { serviceTier } : {}) } })
      : null;
    const rows = catalog.providers.filter(item => !providerId || item.provider.id === providerId).flatMap(({ candidates, selected }) =>
      [...candidates, ...(selected?.entry.selectedOnly ? [selected] : [])].map(({ entry }) => entry))
      .sort((a, b) => ordered(a.providerId, b.providerId) || ordered(a.model, b.model));
    const signature = createHash('sha256').update(JSON.stringify([route, tier, providerId, selectedModel, rows])).digest('hex');
    let offset = 0;
    if (cursor) {
      const [hash, index] = cursor.split('.');
      offset = Number(index);
      if (hash !== signature || offset >= rows.length || offset % 25)
        throw new WatchFault('INVALID_CONFIG', 'Каталог изменился. Откройте первую страницу.');
    }
    return {
      placement: catalog.placement, providers: catalog.providers.map(item => item.provider),
      selectedEntry: catalog.providers.find(item => item.provider.id === providerId)?.selected?.entry ?? null,
      ...(manual ?? automatic), manualReason: manual?.reason ?? null,
      automaticRecommendation: automatic.recommendation, automaticReason: automatic.reason,
      shortlist: ranked(catalog, tier, catalog.preferences).slice(0, 8).map(item => item.entry),
      models: rows.slice(offset, offset + 25), nextCursor: offset + 25 < rows.length ? signature + '.' + (offset + 25) : null,
    };
  }

  return { resolvePlacement, readCatalog, page };
}
