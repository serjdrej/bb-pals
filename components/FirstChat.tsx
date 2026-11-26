import { useLayoutEffect, useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_useRpcQuery, useRpc, type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantPreferences, type AssistantProfile } from '../rpc.ts';
import { rootStartInput } from '../ui-logic.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';

export function useComposerCatalog(enabled: boolean, withModelPlacement = false) {
  return experimental_useRpcQuery({
    contract: assistantsRpc, method: 'catalog', input: withModelPlacement ? { withModelPlacement: true } : {}, enabled,
  });
}

export function useAssistantComposerDefaults({ hostId, projectId: selectedProject, model }: AssistantPreferences) {
  const catalog = useComposerCatalog(!!hostId);
  const personalProjectId = catalog.data?.personalProjectId;
  const projectId = selectedProject ?? (hostId ? personalProjectId : undefined) ?? undefined;
  const environment: NewThreadRequest['environment'] | undefined = hostId && projectId
    ? {
      type: 'host', hostId,
      workspace: projectId === personalProjectId ? { type: 'personal' } : { type: 'unmanaged', path: null },
    }
    : undefined;
  const waitingForCatalog = !!hostId && (!catalog.data || !projectId);
  return {
    props: {
      defaultProjectId: projectId,
      defaultEnvironment: environment,
      defaultProviderId: model?.providerId,
      defaultModel: model?.model,
      defaultReasoningLevel: model?.reasoningLevel,
      defaultServiceTier: model?.serviceTier,
    },
    waitingForCatalog,
    catalog,
  };
}

export function ComposerCatalogState({ catalog, loadingLabel }: {
  catalog: ReturnType<typeof useAssistantComposerDefaults>['catalog'];
  loadingLabel: string;
}) {
  if (!catalog.error && !catalog.data) return <p role="status" aria-busy="true">{loadingLabel}</p>;
  return (
    <div className="assistants-query-error">
      <p role="alert" className="assistants-error">
        {catalog.error ? 'Не удалось загрузить проекты.' : 'Личный проект для выбранной машины недоступен.'}
      </p>
      <button type="button" className="assistants-button" disabled={catalog.isFetching}
        onClick={() => void catalog.refetch()}>Повторить</button>
    </div>
  );
}

export function FirstChat({ profile, onStarted, onAdapt, draftKey = 'assistant-first-chat-' + profile.id }: {
  profile: AssistantProfile;
  draftKey?: string;
  onStarted(threadId: string): Promise<void>;
  onAdapt(): void;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(profile.preferences);
  const [error, setError] = useState('');
  const [closed, setClosed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const composer = useRef<HTMLDivElement>(null);
  const focusAfterDismiss = useRef(false);
  const submission = useRef<Promise<void> | null>(null);
  const offered = profile.onboardingState === 'offered' && !profile.threadId &&
    !profile.rootStartPending && !starting && !closed;
  useLayoutEffect(() => {
    if (!closed || waitingForCatalog || !focusAfterDismiss.current) return;
    focusAfterDismiss.current = false;
    composer.current?.querySelector<HTMLElement>('textarea, [contenteditable="true"], [role="textbox"]')?.focus();
  }, [closed, waitingForCatalog]);

  async function dismiss() {
    if (dismissing || submission.current) return;
    setDismissing(true);
    setError('');
    try {
      const response = await rpc.call('onboardingDismiss', { assistantId: profile.id });
      if (!response.ok) { setError(response.message); return; }
      focusAfterDismiss.current = true;
      setClosed(true);
    } catch { setError('Не удалось закрыть предложение. Повторите запрос.'); }
    finally { setDismissing(false); }
  }

  function start(request: NewThreadRequest) {
    if (submission.current) return submission.current;
    setError('');
    setStarting(true);
    submission.current = rpc.call('start', rootStartInput(profile.id, request))
      .then(({ threadId }) => onStarted(threadId))
      .catch(() => {
        const message = 'Не удалось открыть чат. Повторите запрос.';
        setError(message);
        submission.current = null;
        setStarting(false);
        throw new Error(message);
      });
    return submission.current;
  }

  return (
    <div className="assistants-main-scroll">
      <section className="assistants-landing" aria-label="Первый чат помощника">
        <div className="assistants-intro">
          <div className="assistants-well assistants-optical">
            <AssistantAvatar profileId={profile.id} avatar={profile.avatar} size={56} />
          </div>
          <div>
            <h2 className="assistants-page-title">{profile.name}</h2>
            <p>Профиль сохранён. Отправьте первое сообщение, чтобы открыть чат.</p>
          </div>
        </div>
        {offered && <section className="assistants-onboarding" aria-label="Первый запуск по шаблону">
          <p>Можно открыть чат с готовой инструкцией или адаптировать профиль под свою задачу.</p>
          <div className="assistants-actions">
            <button type="button" className="assistants-button assistants-primary" disabled={dismissing}
              onClick={() => void dismiss()}>Работать по готовой инструкции</button>
            <button type="button" className="assistants-button" disabled={dismissing}
              onClick={onAdapt}>Оптимизировать через интервью</button>
          </div>
        </section>}
        <div ref={composer}>{waitingForCatalog ? (
          <ComposerCatalogState catalog={catalog} loadingLabel="Загрузка настроек первого чата…" />
        ) : (
          <NewThreadComposer
            className="assistants-first-composer"
            layout="document"
            draftKey={draftKey}
            placeholder="Первое сообщение помощнику…"
            {...props}
            onSubmit={start}
          />
        )}</div>
        {error && <p role="alert" className="assistants-error">{error}</p>}
      </section>
    </div>
  );
}
