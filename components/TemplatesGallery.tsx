import { modelRationaleText, pluralKey } from '../i18n.ts';
import { useLocale } from './LocaleContext.tsx';
import { VoiceInputGuardProvider, VoiceInputTextarea } from './VoiceInputTextarea.tsx';
import { useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { experimental_ProviderModelPicker as ProviderModelPicker, experimental_saveFile, experimental_useRpcQuery, useRpc } from '@get-bb/plugin-sdk/app';
import {
  assistantsRpc, templateContent, templateDraft, type AssistantTemplate, type ModelRoute, type RpcData, type TemplateContent,
} from '../rpc.ts';
import { previewMemory } from '../memory-context.ts';
import { modelRouteKey, omitUndefined, templatePath, templatePreviewInput, type TemplateAdaptationInput } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';
import { useComposerCatalog } from './FirstChat.tsx';
import { MemoryFields, PushFields } from './BlueprintFields.tsx';
import { FirstChatPreferences, ProfileEditor } from './ProfileEditor.tsx';
import { useRoutineAction } from './RoutinesPanel.tsx';
import { RoutineSeedListFields } from './RoutineSeedFields.tsx';
import { tierLabels } from './TemplateTextPreview.tsx';
import { ProjectModelPicker } from './ProjectModelPicker.tsx';
import { browserTimezone } from '../timezone.ts';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

type Card = RpcData<'templateList'>['items'][number];
type Draft = RpcData<'templatePreview'>['draft'];

function TemplateStatus({ error, onRetry }: { error: string; onRetry(): void }) {
  const { t } = useLocale();
  return error ? <div className="assistants-query-error">
    <p role="alert" className="assistants-error">{error}</p>
    <button type="button" className="assistants-button" onClick={onRetry}>{t('retry')}</button>
  </div> : <p role="status">{t('loadingTemplates')}</p>;
}

async function downloadTemplate(rpc: ReturnType<typeof useRpc<typeof assistantsRpc>>, templateId: string) {
  const result = await rpc.call('templateExport', { templateId });
  if (!result.ok) throw Object.assign(new Error(result.message), { result });
  const blob = new Blob([JSON.stringify(result.data.payload, null, 2)], { type: 'application/json' });
  const saved = await experimental_saveFile({ fileName: result.data.filename, blob });
  if (saved !== 'started') throw Object.assign(new Error('save failed'), { result });
}

function TemplateCard({ card, onOpen, refresh }: { card: Card; onOpen(path: string): void; refresh(): void }) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(refresh);
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const bound = { templateId: card.templateId, expectedRevision: card.revision };
  return <article className="assistants-template-card">
    <div className="assistants-template-card-title">
      <AssistantAvatar profileId={card.templateId} avatar={card.avatar} size={36} />
      <div><h4>{card.name}</h4>{card.category && <p className="assistants-hint">{card.category}</p>}</div>
    </div>
    {card.description && <p>{card.description}</p>}
    <p className="assistants-hint">{t(pluralKey(locale, card.seedCount, { one: 'templateCardSummaryOne', few: 'templateCardSummaryFew', many: 'templateCardSummaryMany' }),
      { tier: t(tierLabels[card.recommendedTier]), memory: card.memoryCount, seeds: card.seedCount })}</p>
    <div className="assistants-actions">
      <button type="button" className="assistants-button" onClick={() => onOpen(templatePath(card.templateId))}>{t('preview')}</button>
      <button type="button" className="assistants-button assistants-quiet" disabled={exporting} onClick={() => {
        setExporting(true);
        void downloadTemplate(rpc, card.templateId).then(() => toast.success(t('templateExported')))
          .catch(error => toast.error(error?.result ? rpcMessage(error.result) : t('templateExportFailed'))).finally(() => setExporting(false));
      }}>{t('exportTemplate')}</button>
      {card.source === 'user' && <>
        <button type="button" className="assistants-button assistants-quiet"
          onClick={() => onOpen(templatePath(card.templateId, 'edit'))}>{t('editAction')}</button>
        <button type="button" className="assistants-button assistants-quiet assistants-danger"
          disabled={action.busy} onClick={() => setConfirming(true)}>{t('delete')}</button>
      </>}
    </div>
    {confirming && <div className="assistants-confirm">
      <p>{t('confirmDeleteTemplate', { name: card.name })}</p>
      <div className="assistants-actions">
        <button type="button" className="assistants-button assistants-danger" disabled={action.busy}
          onClick={() => void action.run(bound, requestId => rpc.call('templateDelete', { ...bound, requestId }),
            () => setConfirming(false))}>{t('deleteTemplate')}</button>
        <button type="button" className="assistants-button" disabled={action.busy} onClick={() => setConfirming(false)}>{t('cancel')}</button>
      </div>
    </div>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
  </article>;
}

function TemplateSection({ source, onOpen }: { source: AssistantTemplate['source']; onOpen(path: string): void }) {
  const { t, rpcMessage } = useLocale();
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'templateList',
    input: { source, ...(cursor ? { cursor } : {}) } });
  const data = query.data?.ok ? query.data.data : undefined;
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('templatesLoadFailed') : '';
  function refresh() {
    if (cursor) setPages([]);
    else void query.refetch();
  }
  return <section className="assistants-template-section">
    <h3>{source === 'builtin' ? t('builtinTemplates') : t('myTemplates')}</h3>
    {!data ? <TemplateStatus error={error} onRetry={refresh} /> : data.items.length ? <>
      <div className="assistants-template-grid">{data.items.map(card =>
        <TemplateCard key={card.templateId} card={card} onOpen={onOpen} refresh={refresh} />)}</div>
      {(cursor || data.nextCursor) && <div className="assistants-actions">
        {cursor && <button type="button" className="assistants-button" disabled={query.isFetching}
          onClick={() => setPages(pages.slice(0, -1))}>{t('previousPage')}</button>}
        {data.nextCursor && <button type="button" className="assistants-button" disabled={query.isFetching}
          onClick={() => { if (data.nextCursor) setPages([...pages, data.nextCursor]); }}>{t('nextPage')}</button>}
      </div>}
    </> : <p className="assistants-hint">{t('myTemplatesEmpty')}</p>}
  </section>;
}

function ImportTemplateDialog() {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const [open, setOpen] = useState(false);
  const [json, setJson] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempts = useRef(new Map<string, string>());

  async function submit() {
    setBusy(true);
    setError('');
    try {
      if (new Blob([json]).size > 256 * 1024) {
        setError(t('templateImportTooLarge'));
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(json);
      } catch {
        setError(t('templateImportMalformed'));
        return;
      }
      let requestId = attempts.current.get(json);
      if (!requestId) {
        requestId = crypto.randomUUID();
        attempts.current.set(json, requestId);
      }
      let result;
      try {
        result = await rpc.call('templateImport', { payload, requestId });
      } catch {
        setError(t('templateImportNetworkFailed'));
        return;
      }
      if (!result.ok) {
        setError(rpcMessage(result));
        return;
      }
      attempts.current.delete(json);
      toast.success(t('templateImported'));
      setJson('');
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><button type="button" className="assistants-button">{t('importTemplate')}</button></DialogTrigger>
    <DialogContent className="assistants-template-import assistants-overlay-tokens max-h-[85vh] overflow-y-auto" aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{t('importTemplateTitle')}</DialogTitle>
        <DialogDescription>{t('templateImportHint')}</DialogDescription></DialogHeader>
      <label className="assistants-field">{t('templateFile')}
        <input type="file" accept=".json,.pals.json,application/json" onChange={event => {
          const file = event.target.files?.[0];
          if (!file) return;
          if (file.size > 256 * 1024) { setError(t('templateImportTooLarge')); return; }
          void file.text().then(text => { setJson(text); setError(''); }).catch(() => setError(t('templateFileReadFailed')));
        }} />
      </label>
      <label className="assistants-field">{t('pasteTemplateJson')}
        <textarea className="assistants-control" rows={9} value={json} onChange={event => setJson(event.target.value)} />
      </label>
      {error && <p role="alert" className="assistants-error">{error}</p>}
      <DialogFooter>
        <button type="button" className="assistants-button assistants-primary" disabled={busy || !json.trim()} onClick={() => void submit()}>{t('importTemplate')}</button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function TemplatesGallery({ onOpen }: { onOpen(path: string): void }) {
  const { t } = useLocale();
  return <div className="assistants-main-scroll"><div className="assistants-template-page">
    <div className="assistants-actions">
      <button type="button" className="assistants-button assistants-primary"
        onClick={() => onOpen('new/interview')}>{t('buildThroughInterview')}</button>
      <button type="button" className="assistants-button" onClick={() => onOpen('new/manual')}>{t('blankManual')}</button>
      <ImportTemplateDialog />
    </div>
    <TemplateSection source="builtin" onOpen={onOpen} />
    <TemplateSection source="user" onOpen={onOpen} />
  </div></div>;
}

export function TemplateScreen({ templateId, editing, staged, onOpen, onCreated, onAdapt }: {
  templateId: string; editing: boolean; onOpen(path: string): void; onCreated(id: string): void;
  staged?: TemplateAdaptationInput;
  onAdapt(input: TemplateAdaptationInput): void;
}) {
  const { t, rpcMessage } = useLocale();
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'templateGet', input: { templateId } });
  const data = query.data?.ok && query.data.data.id === templateId ? query.data.data : undefined;
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('templateLoadFailed') : '';
  return <div className="assistants-main-scroll"><div className="assistants-template-page">
    {!data ? <TemplateStatus error={error} onRetry={() => void query.refetch()} /> : editing
      ? <TemplateEditor key={data.id + ':' + data.revision} template={data} onSaved={() => onOpen('new')} onCancel={() => onOpen('new')} />
      : <TemplateProfile key={data.id + ':' + data.revision} template={data}
        staged={staged?.expectedRevision === data.revision ? staged : undefined} onOpen={onOpen} onCreated={onCreated} onAdapt={onAdapt} />}
  </div></div>;
}

function TemplateProfile({ template, staged, onOpen, onCreated, onAdapt }: {
  template: AssistantTemplate; onOpen(path: string): void; onCreated(id: string): void;
  staged?: TemplateAdaptationInput;
  onAdapt(input: TemplateAdaptationInput): void;
}) {
  const { t } = useLocale();
  const catalog = useComposerCatalog(true, true);
  const placement = catalog.data?.placement;
  const saved = template.source === 'user' ? template.placement : undefined;
  const stagedRoute = staged?.route.kind === 'host' ? staged.route : undefined;
  const [chosenHost, setChosenHost] = useState(stagedRoute?.hostId);
  const [chosenProject, setChosenProject] = useState(stagedRoute ? stagedRoute.projectId ?? '' : undefined);
  const hostId = (placement?.hosts.some(item => item.id === chosenHost) ? chosenHost : undefined) ||
    (placement?.hosts.some(item => item.id === saved?.hostId) ? saved?.hostId : undefined) ||
    placement?.primaryHostId || placement?.hosts[0]?.id;
  const projects = placement?.projects.filter(item => hostId && item.hostIds.includes(hostId)) ?? [];
  const projectId = (chosenProject === '' || projects.some(project => project.id === chosenProject) ? chosenProject : undefined) ??
    (projects.some(project => project.id === saved?.projectId) ? saved?.projectId : undefined) ??
    (projects.some(project => project.id === catalog.data?.personalProjectId) ? catalog.data?.personalProjectId : undefined) ?? '';
  const route: ModelRoute | null = hostId ? { kind: 'host', hostId, ...(projectId ? { projectId } : {}) } : null;
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [edits, setEdits] = useState(staged?.draft);
  const rpc = useRpc<typeof assistantsRpc>();
  const { rpcMessage } = useLocale();
  return <>
    <section className="assistants-template-section">
      <div className="assistants-template-card-title">
        <AssistantAvatar profileId={template.id} avatar={template.avatar} size={44} />
        <div><h3 className="assistants-page-title">{template.name}</h3><p className="assistants-hint">{template.category}</p></div>
      </div>
      <p>{template.description}</p>
      <div className="assistants-actions">
        {template.source === 'builtin' && <button type="button" className="assistants-button" disabled={busy}
          onClick={() => onOpen(templatePath(template.id, 'edit'))}>{t('savePersonalCopy')}</button>}
        <button type="button" className="assistants-button assistants-quiet" disabled={exporting} onClick={() => {
          setExporting(true);
          void downloadTemplate(rpc, template.id).then(() => toast.success(t('templateExported')))
            .catch(error => toast.error(error?.result ? rpcMessage(error.result) : t('templateExportFailed')))
            .finally(() => setExporting(false));
        }}>{t('exportTemplate')}</button>
      </div>
    </section>
    {catalog.error ? <TemplateStatus error={t('projectsAndHostsFailed')} onRetry={() => void catalog.refetch()} />
      : !placement ? <p role="status">{t('loadingPlacement')}</p>
        : !route ? <TemplateStatus error={t('firstChatHostUnavailable')} onRetry={() => void catalog.refetch()} />
          : <>
            <fieldset className="assistants-columns" disabled={busy}>
              <label className="assistants-field">{t('host')}
                <select className="assistants-control" value={hostId} onChange={event => {
                  setChosenHost(event.target.value);
                  setChosenProject(undefined);
                }}>{placement.hosts.map(host => <option key={host.id} value={host.id}>{host.name}</option>)}</select>
              </label>
              <label className="assistants-field">{t('project')}
                <select className="assistants-control" value={projectId} onChange={event => setChosenProject(event.target.value)}>
                  <option value="">{t('bbDefault')}</option>
                  {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
                </select>
              </label>
            </fieldset>
            <TemplateDraft key={modelRouteKey(route)} template={template} route={route} edits={edits}
              initialModel={modelRouteKey(stagedRoute) === modelRouteKey(route) ? staged?.draft.profile.preferences.model : undefined}
              onEdit={setEdits} onBusy={setBusy} onCreated={onCreated} onAdapt={onAdapt} />
          </>}
  </>;
}

function TemplateDraft({ template, route, edits, initialModel, onEdit, onBusy, onCreated, onAdapt }: {
  template: AssistantTemplate; route: ModelRoute; edits?: Draft;
  initialModel?: Draft['profile']['preferences']['model'];
  onEdit(draft: Draft): void; onBusy(busy: boolean): void; onCreated(id: string): void;
  onAdapt(input: TemplateAdaptationInput): void;
}) {
  const { locale, t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const timezone = browserTimezone;
  const input = templatePreviewInput(template.id, template.revision, route, timezone);
  const query = experimental_useRpcQuery({ contract: assistantsRpc, method: 'templatePreview', input });
  const data = query.data?.ok && modelRouteKey(query.data.data.placement.route) === modelRouteKey(route) ? query.data.data : undefined;
  const [manual, setManual] = useState(initialModel);
  const [validation, setValidation] = useState('');
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  const action = useRoutineAction(() => onBusy(false));
  const error = query.data?.ok === false ? rpcMessage(query.data) : query.error ? t('templatePreviewFailed') : '';
  if (!data) return <TemplateStatus error={error} onRetry={() => void query.refetch()} />;
  const base = data.draft;
  const model = manual === undefined ? base.profile.preferences.model : manual;
  const selected = edits ?? base;
  const draft: Draft = {
    ...selected, ...(manual !== undefined ? { modelRationale: model ? t('modelChosenManually') : t('usingBbDefaultModel') }
      : base.modelRationale ? { modelRationale: base.modelRationale } : {}),
    profile: { ...selected.profile, preferences: { ...base.profile.preferences, model } },
  };
  const requiresModel = data.requiresModelChoice && !model;

  function submit(adapt: boolean) {
    if (voiceInputActive) return;
    const parsed = templateDraft.safeParse(omitUndefined(draft));
    if (!parsed.success || requiresModel) {
      setValidation(t('templateDraftInvalid'));
      return;
    }
    setValidation('');
    const payload = { ...input, draft: parsed.data };
    if (adapt) { onAdapt(payload); return; }
    onBusy(true);
    void action.run(payload, requestId => rpc.call('templateCreateProfile', { ...payload, requestId }),
      value => onCreated(value.assistantId));
  }

  return <form className="assistants-template-form" noValidate onSubmit={event => { event.preventDefault(); submit(false); }}>
    <VoiceInputGuardProvider onActiveChange={setVoiceInputActive}>
    <fieldset className="assistants-blueprint-fields" disabled={action.busy}>
      {data.warnings.map(warning => <p className="assistants-hint" role="status" key={warning}>{warning}</p>)}
      <section className="assistants-blueprint-card">
        <h4>{t('palProfile')}</h4>
        <ProfileEditor imported={{ id: template.id, value: draft.profile, disabled: action.busy, preferences: false,
          onChange: patch => onEdit({ ...draft, profile: { ...draft.profile, ...patch } }) }} />
      </section>
      <section className="assistants-blueprint-card">
        <h4>{t('templateModelTier', { tier: t(tierLabels[template.recommendedTier]) })}</h4>
        <p className="assistants-hint">{base.modelRationale && modelRationaleText(locale, base.modelRationale)}</p>
        {route.kind === 'host' && route.projectId ? <ProjectModelPicker route={route} value={model} onChange={setManual}
          disabled={action.busy} /> : <ProviderModelPicker value={model ?? { providerId: '', model: '', reasoningLevel: '' }} routing={route}
          onChange={setManual} disabled={action.busy} />}
        {data.recommendation && <button type="button" className="assistants-button" onClick={() => setManual(data.recommendation)}>
          {t('useModelRecommendation', { model: data.recommendation.model, effort: data.recommendation.reasoningLevel || t('defaultEffort') })}
        </button>}
        {!data.requiresModelChoice && model && <button type="button" className="assistants-button assistants-quiet"
          onClick={() => setManual(null)}>{t('bbDefaultModel')}</button>}
      </section>
      <MemoryFields blocks={draft.memory} budget={previewMemory(draft, locale)} onChange={memory => onEdit({ ...draft, memory })} />
      <PushFields value={draft.push} onChange={push => onEdit({ ...draft, push })} />
      <RoutineSeedListFields seeds={draft.routineSeeds ?? []} disabled={action.busy}
        onChange={routineSeeds => onEdit({ ...draft, routineSeeds })} />
    </fieldset>
    {(validation || action.error) && <p role="alert" className="assistants-error">{validation || action.error}</p>}
    <div className="assistants-actions">
      <button type="submit" className="assistants-button assistants-primary"
        disabled={action.busy || requiresModel || voiceInputActive}>{t('createFromTemplate')}</button>
      <button type="button" className="assistants-button" disabled={action.busy || requiresModel || voiceInputActive}
        onClick={() => submit(true)}>{t('adaptViaInterview')}</button>
    </div>
    </VoiceInputGuardProvider>
  </form>;
}

function contentOf({ id: _id, revision: _revision, source: _source, ...template }: AssistantTemplate): TemplateContent {
  return template;
}

function TemplateEditor({ template, onSaved, onCancel }: { template: AssistantTemplate; onSaved(): void; onCancel(): void }) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(() => {});
  const [form, setForm] = useState(() => contentOf(template));
  const [error, setError] = useState('');
  const [voiceInputActive, setVoiceInputActive] = useState(false);
  const { name, instructions, avatar, memory, push, routines, defaultModel, placement } = form;
  const preferences = { projectId: placement?.projectId ?? null, hostId: placement?.hostId ?? null, model: defaultModel ?? null };

  function submit(event: FormEvent) {
    event.preventDefault();
    if (voiceInputActive) return;
    const parsed = templateContent.safeParse(omitUndefined(form));
    if (!parsed.success) { setError(t('templateFieldsInvalid')); return; }
    setError('');
    const definition = parsed.data;
    void action.run(definition, requestId => template.source === 'builtin'
      ? rpc.call('templateCreate', { requestId, template: definition })
      : rpc.call('templateUpdate', { requestId, templateId: template.id, expectedRevision: template.revision, template: definition }),
    onSaved);
  }

  return <form className="assistants-template-form" noValidate onSubmit={submit}>
    <VoiceInputGuardProvider onActiveChange={setVoiceInputActive}>
    <h3 className="assistants-page-title">{template.source === 'builtin' ? t('personalTemplateCopy') : t('editTemplate')}</h3>
    <fieldset className="assistants-blueprint-fields" disabled={action.busy}>
      <section className="assistants-blueprint-card">
        <ProfileEditor imported={{ id: template.id, value: { name, instructions, avatar, preferences }, disabled: action.busy,
          preferences: false, onChange: patch => setForm({ ...form, ...patch }) }} />
        <label className="assistants-field">{t('description')}
          <VoiceInputTextarea className="assistants-control" maxLength={400} value={form.description}
            onValueChange={description => setForm({ ...form, description })} />
        </label>
        <label className="assistants-field">{t('category')}
          <input className="assistants-control" maxLength={40} value={form.category}
            onChange={event => setForm({ ...form, category: event.target.value })} />
        </label>
        <label className="assistants-field">{t('recommendedTier')}
          <select className="assistants-control" value={form.recommendedTier}
            onChange={event => setForm({ ...form, recommendedTier: event.target.value as TemplateContent['recommendedTier'] })}>
            {Object.entries(tierLabels).map(([value, label]) => <option value={value} key={value}>{t(label)}</option>)}
          </select>
        </label>
        <FirstChatPreferences value={preferences} disabled={action.busy} onChange={update => {
          const { projectId, hostId, model } = typeof update === 'function' ? update(preferences) : update;
          const { defaultModel: _model, placement: _placement, ...content } = form;
          setForm({ ...content, ...(model ? { defaultModel: model } : {}),
            ...(projectId || hostId ? { placement: { ...(projectId ? { projectId } : {}), ...(hostId ? { hostId } : {}) } } : {}) });
        }} />
      </section>
      <MemoryFields blocks={memory} budget={previewMemory({ profile: { name, instructions, avatar, preferences }, memory }, locale)}
        onChange={memory => setForm({ ...form, memory })} />
      <PushFields value={push} onChange={push => setForm({ ...form, push })} />
      <RoutineSeedListFields seeds={routines} disabled={action.busy} onChange={routines => setForm({ ...form, routines })} />
    </fieldset>
    {(error || action.error) && <p role="alert" className="assistants-error">{error || action.error}</p>}
    <div className="assistants-actions">
      <button className="assistants-button assistants-primary" type="submit" disabled={action.busy || voiceInputActive}>{t('saveTemplate')}</button>
      <button className="assistants-button" type="button" disabled={action.busy} onClick={onCancel}>{t('cancel')}</button>
    </div>
    </VoiceInputGuardProvider>
  </form>;
}
