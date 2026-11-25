import { useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_useRpcQuery, useRpc, type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import { assistantsRpc, type AssistantProfile } from '../rpc.ts';
import { AssistantAvatar } from './AssistantAvatar.tsx';

export function FirstChat({ profile, onStarted }: {
  profile: AssistantProfile;
  onStarted(threadId: string): Promise<void>;
}) {
  const rpc = useRpc<typeof assistantsRpc>();
  const { hostId, projectId: selectedProject, model } = profile.preferences;
  const catalog = experimental_useRpcQuery({ contract: assistantsRpc, method: 'catalog', input: {}, enabled: !!hostId });
  const [error, setError] = useState('');
  const submission = useRef<Promise<void> | null>(null);
  const personalProjectId = catalog.data?.personalProjectId;
  const projectId = selectedProject ?? (hostId ? personalProjectId : undefined) ?? undefined;
  const environment: NewThreadRequest['environment'] | undefined = hostId && projectId
    ? {
      type: 'host', hostId,
      workspace: projectId === personalProjectId ? { type: 'personal' } : { type: 'unmanaged', path: null },
    }
    : undefined;
  const waitingForCatalog = !!hostId && (!catalog.data || !projectId);

  function start(request: NewThreadRequest) {
    if (submission.current) return submission.current;
    setError('');
    submission.current = rpc.call('start', { id: profile.id, request })
      .then(({ threadId }) => onStarted(threadId))
      .catch(() => {
        const message = 'Не удалось открыть чат. Повторите запрос.';
        setError(message);
        submission.current = null;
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
        {waitingForCatalog ? (
          catalog.error || catalog.data ? (
            <div className="assistants-query-error">
              <p role="alert" className="assistants-error">
                {catalog.error ? 'Не удалось загрузить проекты.' : 'Личный проект для выбранной машины недоступен.'}
              </p>
              <button type="button" className="assistants-button" disabled={catalog.isFetching}
                onClick={() => void catalog.refetch()}>Повторить</button>
            </div>
          ) : <p role="status" aria-busy="true">Загрузка настроек первого чата…</p>
        ) : (
          <NewThreadComposer
            className="assistants-first-composer"
            layout="document"
            draftKey={'assistant-first-chat-' + profile.id}
            placeholder="Первое сообщение помощнику…"
            defaultProjectId={projectId}
            defaultEnvironment={environment}
            defaultProviderId={model?.providerId}
            defaultModel={model?.model}
            defaultReasoningLevel={model?.reasoningLevel}
            defaultServiceTier={model?.serviceTier}
            onSubmit={start}
          />
        )}
        {error && <p role="alert" className="assistants-error">{error}</p>}
      </section>
    </div>
  );
}
