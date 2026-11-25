import { useRef, useState, type FormEvent } from 'react';
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useRpcQuery,
  ThreadChat,
  useBbNavigate,
  useRpc,
  type NewThreadRequest,
  type PluginNavPanelProps,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantPreferences, type AssistantProfile } from './rpc.ts';

const control = 'rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';
const action = control + ' transition-colors hover:bg-accent';
const primaryAction = 'rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

function ProfileEditor({ profile, onSaved, onCancel, onDiscarded }: {
  profile?: AssistantProfile;
  onSaved(id: string): Promise<void>;
  onCancel(): void;
  onDiscarded(): Promise<void>;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {}, enabled: !profile?.threadId });
  const [id] = useState(() => profile?.id ?? 'asst_' + crypto.randomUUID());
  const [name, setName] = useState(profile?.name ?? '');
  const [instructions, setInstructions] = useState(profile?.instructions ?? '');
  const [preferences, setPreferences] = useState<AssistantPreferences>(profile?.preferences ?? { projectId: null, hostId: null, model: null });
  const [selectingModel, setSelectingModel] = useState(!!profile?.preferences.model);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const pending = useRef(false);

  async function apply(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить изменение.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim()) {
      setError('Введите имя помощника.');
      return;
    }
    void apply(async () => {
      await rpc.call('save', { id, name, instructions, preferences });
      await onSaved(id);
    });
  }

  return (
    <form onSubmit={save} className="mx-auto w-full max-w-2xl space-y-5 p-4 sm:p-6">
      <h2 className="text-lg font-semibold">{profile ? 'Настройки помощника' : 'Новый помощник'}</h2>
      <label className="grid gap-2 text-sm font-medium">
        Имя помощника
        <input className={control} required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} />
      </label>
      <label className="grid gap-2 text-sm font-medium">
        Инструкции (по желанию)
        <textarea className={control + ' resize-y'} rows={5} maxLength={3500} value={instructions} disabled={busy} onChange={event => setInstructions(event.target.value)} />
        {profile?.threadId && <span className="text-xs font-normal text-muted-foreground">Применятся при следующем запуске сессии провайдера.</span>}
      </label>
      {!profile?.threadId && (
        <fieldset className="space-y-3 border-t border-border pt-4" disabled={busy}>
          <legend className="pr-2 text-sm font-medium">Настройки первого чата</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-2 text-sm">
              Проект
              <select className={control} value={preferences.projectId ?? ''} onChange={event => setPreferences({ ...preferences, projectId: event.target.value || null })}>
                <option value="">По умолчанию в bb</option>
                {catalog.data?.projects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="grid gap-2 text-sm">
              Машина
              <select className={control} value={preferences.hostId ?? ''} onChange={event => setPreferences({ ...preferences, hostId: event.target.value || null })}>
                <option value="">По умолчанию в bb</option>
                {catalog.data?.hosts.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {selectingModel ? (
              <>
                <span className="text-sm">Модель</span>
                <ProviderModelPicker
                  value={preferences.model ?? { providerId: '', model: '', reasoningLevel: 'low' }}
                  routing={preferences.hostId ? { kind: 'host', hostId: preferences.hostId } : undefined}
                  onChange={model => setPreferences(current => ({ ...current, model }))}
                  disabled={busy}
                />
                <button type="button" className={action} onClick={() => {
                  setSelectingModel(false);
                  setPreferences(current => ({ ...current, model: null }));
                }}>По умолчанию в bb</button>
              </>
            ) : (
              <>
                <span className="text-sm">Модель по умолчанию в bb</span>
                <button type="button" className={action} onClick={() => setSelectingModel(true)}>Выбрать модель</button>
              </>
            )}
          </div>
          {catalog.error && <p role="alert" className="text-sm text-destructive">Не удалось загрузить проекты и машины.</p>}
        </fieldset>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primaryAction} disabled={busy}>Сохранить профиль</button>
        <button type="button" className={action} disabled={busy} onClick={onCancel}>Отмена</button>
        {profile && !profile.threadId && !confirmDiscard && (
          <button type="button" className={action + ' ml-auto'} disabled={busy} onClick={() => setConfirmDiscard(true)}>Удалить черновик</button>
        )}
      </div>
      {confirmDiscard && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border p-3 text-sm" role="group" aria-label="Подтвердить удаление черновика">
          <span>Удалить этот черновик?</span>
          <button type="button" className={action + ' text-destructive'} disabled={busy} onClick={() => void apply(async () => {
            await rpc.call('discardDraft', { id });
            await onDiscarded();
          })}>Удалить</button>
          <button type="button" className={action} disabled={busy} onClick={() => setConfirmDiscard(false)}>Оставить</button>
        </div>
      )}
    </form>
  );
}

function FirstChat({ profile, onStarted }: { profile: AssistantProfile; onStarted(): Promise<void> }) {
  const rpc = useRpc<typeof assistantsRpc>();
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {} });
  const [error, setError] = useState('');
  const { preferences } = profile;
  const personalProjectId = catalog.data?.personalProjectId;
  const projectId = preferences.projectId ?? (preferences.hostId ? personalProjectId : undefined) ?? undefined;
  const environment: NewThreadRequest['environment'] | undefined = preferences.hostId && projectId
    ? { type: 'host', hostId: preferences.hostId, workspace: projectId === personalProjectId ? { type: 'personal' } : { type: 'unmanaged', path: null } }
    : undefined;

  return (
    <section className="mx-auto w-full max-w-2xl space-y-4 p-4 sm:p-6" aria-label="Первый чат помощника">
      <h2 className="text-lg font-semibold">{profile.name}</h2>
      <p className="text-sm text-muted-foreground">Профиль сохранён. Отправьте первое сообщение, чтобы открыть чат.</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <NewThreadComposer
        layout="document"
        draftKey={'assistant-first-chat-' + profile.id}
        placeholder="Первое сообщение помощнику"
        defaultProjectId={projectId}
        defaultEnvironment={environment}
        defaultProviderId={preferences.model?.providerId}
        defaultModel={preferences.model?.model}
        defaultReasoningLevel={preferences.model?.reasoningLevel}
        defaultServiceTier={preferences.model?.serviceTier}
        onSubmit={async request => {
          setError('');
          try {
            await rpc.call('start', { id: profile.id, request });
            await onStarted();
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Не удалось открыть чат.');
            throw cause;
          }
        }}
      />
    </section>
  );
}

function Assistants({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const list = experimental_useRpcQuery({ contract: assistantsRpc, method: 'list', input: {} });
  const profiles = list.data ?? [];
  const [id, mode] = subPath.split('/');
  const creating = id === 'new';
  const selected = id ? profiles.find(item => item.id === id || item.threadId === id) : profiles[0];
  const editing = creating || (mode === 'edit' && !!selected);
  const open = (path?: string) => navigate.toPluginPanel('assistants', path ? { subPath: path } : undefined);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-3">
        <select className={control + ' max-w-full'} aria-label="Выбрать помощника" value={selected?.id ?? ''} disabled={!profiles.length || editing} onChange={event => open(event.target.value)}>
          {!selected && <option value="">Выбрать помощника</option>}
          {profiles.map(item => <option key={item.id} value={item.id}>{item.name}{item.threadId ? '' : ' · Черновик'}</option>)}
        </select>
        {selected && !editing && <button type="button" className={action} onClick={() => open(selected.id + '/edit')}>Настройки</button>}
        <button type="button" className={action + ' ml-auto'} disabled={editing} onClick={() => open('new')}>＋ Новый помощник</button>
      </div>
      {editing ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <ProfileEditor
            key={selected?.id ?? 'new'}
            profile={selected}
            onCancel={() => open(selected?.id)}
            onSaved={async profileId => { await list.refetch(); open(profileId); }}
            onDiscarded={async () => { await list.refetch(); open(); }}
          />
        </div>
      ) : selected?.threadId ? (
        <ThreadChat key={selected.threadId} threadId={selected.threadId} variant="full" className="min-h-0 flex-1" />
      ) : selected ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <FirstChat key={selected.id} profile={selected} onStarted={list.refetch} />
        </div>
      ) : (
        <p className="p-4 text-sm" role="status">
          {list.isLoading ? 'Загрузка помощников…' : list.error ? 'Не удалось загрузить помощников.' : subPath ? 'Помощник не найден.' : 'Создайте профиль помощника.'}
        </p>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: 'assistants', path: 'assistants', title: 'Помощники', icon: 'Bot', component: Assistants });
});
