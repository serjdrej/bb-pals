import { defaultServerLocale, serverTranslator } from './server-i18n.ts';
import { randomUUID } from 'node:crypto';
import { builtinTemplates } from './builtin-templates.ts';
import { WatchFault } from './automations-adapter.ts';
import {
  hashDto, insertRoutineSeed, listRoutineSeeds, readTemplateReceipt, writeTemplateReceipt,
  type Database, type Invalidate, type StoredRoutine, type Transaction,
} from './assistant-storage.ts';
import { modelTierOf, type modelAdvisor } from './model-advisor.ts';
import type { memoryService } from './memory-service.ts';
import type { pushService } from './push-service.ts';
import {
  assistantAvatar, assistantTemplate, portableTemplateFile, preferences, routineSpec, templateContent,
  type AssistantTemplate, type RoutineSeed, type RpcData, type RpcInput, type TemplateContent,
} from './rpc.ts';

const maxTemplates = 100;
const maxBytes = 256 * 1024;
const pageSize = 25;
const disabledPush = { mode: 'off', timezone: 'UTC', quietHours: null, dailyLimit: 10 } as const;
const secretPatterns = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/i,
  /\bsk-[A-Za-z0-9_-]{6,}/, /\bAIza[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bBearer[ \t]+[A-Za-z0-9_~+/.-]{8,}={0,2}/i,
];

function containsSecret(value: string) {
  if (secretPatterns.some(pattern => pattern.test(value))) return true;
  for (const [, encoded] of value.matchAll(/\bBasic[ \t]+([A-Za-z0-9+/]{4,}={0,2})/gi)) {
    if (Buffer.from(encoded, 'base64').includes(0x3a)) return true;
  }
  return false;
}

function secretFields(value: unknown, path = ''): string[] {
  if (typeof value === 'string') return containsSecret(value) ? [path] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => secretFields(child, path ? path + '.' + key : key));
}

function portableContent(template: AssistantTemplate): TemplateContent {
  const { id: _id, source: _source, revision: _revision, ...content } = template;
  return templateContent.parse(content);
}

function templateSlug(name: string) {
  const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return slug || 'template';
}

function portablePayload(template: AssistantTemplate) {
  const content = portableContent(template);
  storedDefinition(content);
  const payload = portableTemplateFile.parse({
    format: 'bb-pals-template', version: 1, exportedAt: new Date().toISOString(), template: content,
  });
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes)
    throw new WatchFault('LIMIT_REACHED', 'Определение шаблона превышает 256 КиБ.');
  return payload;
}

function parsePortablePayload(payload: unknown) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new WatchFault('INVALID_CONFIG', 'Некорректный файл шаблона.');
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes)
    throw new WatchFault('LIMIT_REACHED', 'Файл шаблона превышает 256 КиБ.');
  const parsed = portableTemplateFile.safeParse(payload);
  if (!parsed.success) throw new WatchFault('INVALID_CONFIG', 'Некорректный файл шаблона.');
  storedDefinition(parsed.data.template);
  return parsed.data;
}

function storedDefinition(template: TemplateContent) {
  if (secretFields(template).length)
    throw new WatchFault('INVALID_CONFIG', 'В шаблоне обнаружен секрет. Удалите его или исключите поле из экспорта.');
  const json = JSON.stringify(template);
  if (Buffer.byteLength(json, 'utf8') > maxBytes)
    throw new WatchFault('LIMIT_REACHED', 'Определение шаблона превышает 256 КиБ.');
  return json;
}

export function templateService(db: Database, tx: Transaction, invalidate: Invalidate, deps: {
  models: ReturnType<typeof modelAdvisor>;
  memory: ReturnType<typeof memoryService>;
  push: ReturnType<typeof pushService>;
  saveProfile(assistantId: string, profile: RpcInput<'templateCreateProfile'>['draft']['profile']): void;
}, getLocale = defaultServerLocale) {
  const text = serverTranslator(getLocale);
  type TemplateRow = { id: string; definition_json: string; revision: number };
  const stored = (row: TemplateRow) => assistantTemplate.parse({
    ...JSON.parse(row.definition_json), id: row.id, source: 'user', revision: row.revision,
  });
  const readTemplate = db.prepare('SELECT * FROM assistant_templates WHERE id=?');
  const readProfile = db.prepare('SELECT * FROM assistant_profiles WHERE id=?');

  function get({ templateId }: RpcInput<'templateGet'>) {
    const found = builtinTemplates[getLocale()].find(template => template.id === templateId);
    if (found) return found;
    const row = readTemplate.get(templateId) as TemplateRow | undefined;
    if (!row) throw new WatchFault('NOT_FOUND', 'Шаблон не найден.');
    return stored(row);
  }

  function current(input: Pick<RpcInput<'templatePreview'>, 'templateId' | 'expectedRevision'>) {
    const template = get(input);
    if (template.revision !== input.expectedRevision)
      throw new WatchFault('CONFLICT', 'Шаблон изменился. Откройте его актуальную версию.', template.revision);
    return template;
  }

  function list({ source, cursor }: RpcInput<'templateList'>): RpcData<'templateList'> {
    const rows = source === 'builtin' ? [] : db.prepare('SELECT id,revision FROM assistant_templates ORDER BY updated_at DESC,id')
      .all() as Pick<TemplateRow, 'id' | 'revision'>[];
    const templates = [...(source === 'user' ? [] : builtinTemplates[getLocale()]), ...rows];
    const signature = hashDto([source ?? null, templates.map(t => [t.id, t.revision])]);
    const offset = cursor ? Number(cursor.split('.')[1]) : 0;
    if (cursor && (cursor !== signature + '.' + offset || offset % pageSize || offset >= templates.length))
      throw new WatchFault('INVALID_CONFIG', 'Список шаблонов изменился. Откройте первую страницу.');
    const items = templates.slice(offset, offset + pageSize).map(({ id }) => get({ templateId: id })).map(
      ({ id, revision, source, name, avatar, category, description, recommendedTier, memory, routines }) =>
        ({ templateId: id, revision, source, name, avatar, category, description, recommendedTier,
          memoryCount: memory.length, seedCount: routines.length }));
    return { items, nextCursor: offset + pageSize < templates.length ? signature + '.' + (offset + pageSize) : null };
  }

  function projected(input: RpcInput<'templateSavePreview'>): RpcData<'templateSavePreview'> {
    const { assistantId, selection, includeTargets, modelMode, includePlacement } = input;
    const row = readProfile.get(assistantId) as { name: string; instructions: string; profile_revision: number;
      instructions_revision: number; preferences_json: string; avatar_json: string | null } | undefined;
    if (!row) throw new WatchFault('NOT_FOUND');
    const selected = preferences.parse(JSON.parse(row.preferences_json));
    const avatar = row.avatar_json ? assistantAvatar.safeParse(JSON.parse(row.avatar_json)).data ?? null : null;
    const allMemory = deps.memory.list({ assistantId }).blocks;
    const push = deps.push.policy(assistantId);
    const allSeeds = listRoutineSeeds(db, assistantId);
    const routineRows = db.prepare(`SELECT * FROM assistant_routines WHERE assistant_id=? AND state NOT IN ('deleted','detached')
      ORDER BY created_at,id`).all(assistantId) as StoredRoutine[];
    const allRoutines = routineRows.map(routine => {
      const spec = routine.desired_config_json ? routineSpec.safeParse(JSON.parse(routine.desired_config_json)).data : undefined;
      return { routine, spec: routine.kind === spec?.kind ? spec : undefined };
    });
    const select = <T,>(ids: string[], values: T[], idOf: (value: T) => string) => ids.map(id => {
      const found = values.find(value => idOf(value) === id);
      if (!found) throw new WatchFault('NOT_FOUND', 'Выбранный источник больше недоступен.');
      return found;
    });
    const memory = select(input.memoryIds, allMemory, block => block.id);
    const seeds = select(input.seedIds, allSeeds, seed => seed.seedId);
    const routines = select(input.routineIds, allRoutines, item => item.routine.id);
    if (seeds.length + routines.length > 8) throw new WatchFault('LIMIT_REACHED', 'Выберите до восьми рутин и заготовок.');
    const unavailableReason = text('Для этой рутины нет безопасной проекции.');
    const portableSeed = (seed: RoutineSeed): RoutineSeed => seed.kind === 'ritual'
      ? { kind: seed.kind, name: seed.name, trigger: seed.trigger, prompt: seed.prompt }
      : { kind: seed.kind, name: seed.name, trigger: seed.trigger,
          ...(includeTargets && seed.watchConfig ? { watchConfig: seed.watchConfig } : {}) };
    const placement = {
      ...(selected.projectId ? { projectId: selected.projectId } : {}),
      ...(selected.hostId ? { hostId: selected.hostId } : {}),
    };
    const parsed = templateContent.safeParse({
      version: 1, name: row.name, description: '', category: '', avatar: selection.avatar ? avatar : null,
      instructions: selection.instructions ? row.instructions : '', recommendedTier: modelTierOf(selected.model),
      ...(modelMode === 'exact' && selected.model ? { defaultModel: selected.model } : {}),
      ...(includePlacement && Object.keys(placement).length ? { placement } : {}),
      memory: memory.map(({ key, title, body, active, pinned }) => ({ key, title, body, active, pinned })),
      push: selection.push ? { mode: push.mode, timezone: push.timezone ?? 'UTC',
        quietHours: push.quietHours, dailyLimit: push.dailyLimit } : disabledPush,
      routines: [...routines.map(({ spec }) => {
        if (!spec) throw new WatchFault('INVALID_CONFIG', unavailableReason);
        return portableSeed(spec);
      }), ...seeds.map(({ seed }) => portableSeed(seed))],
    });
    if (!parsed.success) throw new WatchFault('INVALID_CONFIG', 'Выбранные данные профиля не подходят для шаблона.');
    return {
      template: parsed.data, secretFields: secretFields(parsed.data),
      sourceRevisions: {
        profile: row.profile_revision, instructions: row.instructions_revision, push: push.revision,
        memory: memory.map(({ id, revision }) => ({ id, revision })),
        routines: routines.map(({ routine: { id, revision } }) => ({ id, revision })),
        seeds: seeds.map(({ seedId: id, revision }) => ({ id, revision })),
      },
      options: {
        memory: allMemory.map(({ id, title }) => ({ id, name: title })),
        routines: [
          ...allRoutines.map(({ routine, spec }) => ({ id: routine.id, name: spec?.name ?? (routine.kind === 'legacy'
            ? text('Унаследованная Automation') : text('Рутина')), kind: routine.kind, unavailableReason: spec ? null : unavailableReason })),
        ],
        seeds: allSeeds.map(({ seedId, seed }) => ({ id: seedId, kind: seed.kind, name: seed.name, unavailableReason: null })),
      },
    };
  }

  async function preview(input: RpcInput<'templatePreview'>): Promise<RpcData<'templatePreview'>> {
    const template = current(input);
    const exact = template.source === 'user' ? template.defaultModel : undefined;
    const catalog = await deps.models.page({ route: input.route, tier: template.recommendedTier,
      ...(exact ? { providerId: exact.providerId, selectedModel: exact.model, reasoningLevel: exact.reasoningLevel,
        ...(exact.serviceTier ? { serviceTier: exact.serviceTier } : {}) } : {}) });
    const { placement } = catalog;
    const saved = template.source === 'user' ? template.placement : undefined;
    const warnings: string[] = [];
    if ((saved?.hostId && saved.hostId !== placement.hostId) || (saved?.projectId && saved.projectId !== placement.projectId))
      warnings.push(text('Сохранённое размещение недоступно на выбранном маршруте. Будет использовано выбранное размещение.'));
    const requiresModelChoice = !!exact && !catalog.recommendation;
    if (!catalog.recommendation) warnings.push(catalog.reason.message);
    const recommendation = catalog.recommendation ?? catalog.automaticRecommendation;
    const timezone = input.timezone ?? 'UTC';
    const seeds = template.routines.map(seed => template.source === 'builtin' && seed.trigger?.triggerType === 'schedule'
      ? { ...seed, trigger: { ...seed.trigger, timezone } } : seed);
    const draft: RpcData<'templatePreview'>['draft'] = {
      outcome: 'new_assistant', version: 1, rationale: template.description || template.name,
      modelRationale: catalog.recommendation ? catalog.reason.message : catalog.automaticReason.message,
      profile: { name: template.name, instructions: template.instructions, avatar: template.avatar,
        preferences: { projectId: placement.projectId, hostId: placement.hostId,
          model: requiresModelChoice ? null : recommendation } },
      memory: template.memory, push: template.source === 'builtin' ? { ...template.push, timezone } : template.push,
      routines: [], routineSeeds: seeds,
    };
    return { draft, recommendation, placement, warnings, seeds, requiresModelChoice };
  }

  async function createProfile(input: RpcInput<'templateCreateProfile'>) {
    const { requestId, route, draft } = input;
    const hash = hashDto(['templateCreateProfile', input]);
    const replay = () => readTemplateReceipt<RpcData<'templateCreateProfile'>>(db, requestId, hash);
    const previous = replay();
    if (previous) return previous;
    const template = current(input);
    const exact = draft.profile.preferences.model;
    const model = exact ? templateContent.shape.defaultModel.safeParse(exact).data : undefined;
    if (exact && !model) throw new WatchFault('INVALID_CONFIG', 'Неверный идентификатор модели или режима.');
    const catalog = await deps.models.page({ route, tier: template.recommendedTier,
      ...(model ? { providerId: model.providerId, selectedModel: model.model, reasoningLevel: model.reasoningLevel,
        ...(model.serviceTier ? { serviceTier: model.serviceTier } : {}), refresh: true } : {}) });
    if (draft.profile.preferences.hostId !== catalog.placement.hostId ||
      draft.profile.preferences.projectId !== catalog.placement.projectId)
      throw new WatchFault('INVALID_CONFIG', 'Размещение в черновике не совпадает с выбранным маршрутом.');
    if ((model && !catalog.recommendation) || (!model && template.source === 'user' && template.defaultModel))
      throw new WatchFault('INVALID_CONFIG', 'Подтвердите доступную модель для этого размещения.');
    const result = tx(() => {
      const previous = replay();
      if (previous) return previous;
      current(input);
      const assistantId = 'asst_' + randomUUID(), now = Date.now();
      deps.saveProfile(assistantId, { ...draft.profile,
        preferences: { ...draft.profile.preferences, model: model ? catalog.recommendation : null } });
      db.prepare("UPDATE assistant_profiles SET template_id=?,onboarding_state='offered' WHERE id=?")
        .run(input.templateId, assistantId);
      deps.memory.seedInTransaction(assistantId, draft.memory);
      deps.push.saveInTransaction({ assistantId, expectedRevision: 0, ...draft.push });
      for (const seed of draft.routineSeeds ?? []) insertRoutineSeed(db, assistantId, seed, now);
      const result = { assistantId };
      writeTemplateReceipt(db, requestId, hash, result, now);
      return result;
    });
    invalidate(['assistants', 'memory', 'push', 'routines', result.assistantId, 'attention']);
    return result;
  }

  function mutate<K extends 'templateCreate' | 'templateUpdate' | 'templateDelete' | 'templateImport', T extends object>(
    method: K, input: RpcInput<K>, write: (now: number) => T,
  ) {
    const result = tx(() => {
      if (Buffer.byteLength(JSON.stringify(input), 'utf8') > maxBytes)
        throw new WatchFault('LIMIT_REACHED', 'Файл шаблона превышает 256 КиБ.');
      const hash = hashDto([method, input]);
      const previous = readTemplateReceipt<T>(db, input.requestId, hash);
      if (previous) return previous;
      const now = Date.now();
      const result = write(now);
      writeTemplateReceipt(db, input.requestId, hash, result, now);
      return result;
    });
    invalidate(['templates']);
    return result;
  }

  function create(input: RpcInput<'templateCreate'>) {
    return mutate('templateCreate', input, now => {
      const json = storedDefinition(input.template);
      if ('assistantId' in input) {
        const { sourceRevisions, template: projectedTemplate } = projected(input);
        const { name, category, description, ...content } = input.template;
        if (hashDto(sourceRevisions) !== hashDto(input.sourceRevisions) ||
          hashDto({ ...projectedTemplate, name, category, description }) !== hashDto({ ...content, name, category, description }))
          throw new WatchFault('CONFLICT', 'Данные профиля изменились. Обновите предпросмотр.');
      }
      if ((db.prepare('SELECT count(*) AS n FROM assistant_templates').get() as { n: number }).n >= maxTemplates)
        throw new WatchFault('LIMIT_REACHED', 'На этой установке уже есть 100 шаблонов.');
      const templateId = 'user:' + randomUUID();
      db.prepare('INSERT INTO assistant_templates(id,definition_json,revision,created_at,updated_at) VALUES (?,?,1,?,?)')
        .run(templateId, json, now, now);
      return { templateId, revision: 1 };
    });
  }

  function editable(input: RpcInput<'templateDelete'>) {
    if (input.templateId.startsWith('builtin:')) throw new WatchFault('FORBIDDEN', 'Встроенный шаблон защищён.');
    return current(input);
  }

  return {
    list, get, current, preview, createProfile, create,
    export(input: RpcInput<'templateExport'>) {
      const template = get(input);
      return { filename: templateSlug(template.name) + '.pals.json', payload: portablePayload(template) };
    },
    import(input: RpcInput<'templateImport'>) {
      return mutate('templateImport', input, now => {
        const parsed = parsePortablePayload(input.payload);
        if ((db.prepare('SELECT count(*) AS n FROM assistant_templates').get() as { n: number }).n >= maxTemplates)
          throw new WatchFault('LIMIT_REACHED', 'На этой установке уже есть 100 шаблонов.');
        const templateId = 'user:' + randomUUID();
        db.prepare('INSERT INTO assistant_templates(id,definition_json,revision,created_at,updated_at) VALUES (?,?,1,?,?)')
          .run(templateId, storedDefinition(parsed.template), now, now);
        return { templateId, revision: 1, name: parsed.template.name };
      });
    },
    savePreview: (input: RpcInput<'templateSavePreview'>) => tx(() => projected(input)),
    update(input: RpcInput<'templateUpdate'>) {
      return mutate('templateUpdate', input, now => {
        const { id, revision } = editable(input);
        db.prepare('UPDATE assistant_templates SET definition_json=?,revision=revision+1,updated_at=? WHERE id=?')
          .run(storedDefinition(input.template), now, id);
        return { templateId: id, revision: revision + 1 };
      });
    },
    delete(input: RpcInput<'templateDelete'>) {
      return mutate('templateDelete', input, () => {
        const { id } = editable(input);
        db.prepare('DELETE FROM assistant_templates WHERE id=?').run(id);
        return { deleted: true as const };
      });
    },
    dismiss({ assistantId }: RpcInput<'onboardingDismiss'>): RpcData<'onboardingDismiss'> {
      const onboardingState = tx(() => {
        const row = readProfile.get(assistantId) as { onboarding_state: RpcData<'onboardingDismiss'>['onboardingState'] } | undefined;
        if (!row) throw new WatchFault('NOT_FOUND');
        if (row.onboarding_state !== 'offered') return row.onboarding_state;
        db.prepare("UPDATE assistant_profiles SET onboarding_state='closed' WHERE id=?").run(assistantId);
        return 'closed';
      });
      invalidate(['assistants']);
      return { onboardingState };
    },
  };
}
