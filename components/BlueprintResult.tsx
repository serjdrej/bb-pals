import { useLocale } from './LocaleContext.tsx';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  experimental_NewThreadComposer as NewThreadComposer, experimental_useRpcQuery, useBbNavigate, useRpc, useSdk,
  type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import { sessionValue } from '../panel-session.ts';
import { assistantsRpc, type AssistantProfile, type BlueprintApplyResult, type RoutineView } from '../rpc.ts';
import { appliedRoutineState, blueprintResultRoute, oneOffDestination, oneOffSpawnInput, routineInputs, routineStatusLabel, type AppliedRoutine } from '../ui-logic.ts';
import { ComposerCatalogState, useAssistantComposerDefaults } from './FirstChat.tsx';
import { useRoutineAction } from './RoutinesPanel.tsx';
import { WorkLaunchPanel } from './WorkLaunchPanel.tsx';

function RoutineResult({ summary, live, profile, onOpenRoot, onRefresh }: {
  summary: AppliedRoutine; live: RoutineView | undefined; profile: AssistantProfile | undefined;
  onOpenRoot(): void; onRefresh(): void;
}) {
  const { locale, t } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const action = useRoutineAction(onRefresh);
  const { status, openRoot, retry, message } = appliedRoutineState(summary, live, !!profile?.threadId);
  return <li className="assistants-blueprint-card">
    <strong>{live?.spec?.name ?? summary.name}</strong>
    <p>{routineStatusLabel(status, locale)}</p>
    {message && <p className="assistants-hint">{message}</p>}
    {openRoot && !profile?.archived && <button type="button" className="assistants-button" onClick={onOpenRoot}>{t('openFirstChat')}</button>}
    {retry && live && !profile?.archived && <button type="button" className="assistants-button" disabled={action.busy}
      onClick={() => void action.run([live.revision, live.pendingRequestId], id =>
        rpc.call('routineRetry', routineInputs.retry(live, id)))}>
      {status === 'waiting_root' ? t('activateSchedule') : t('retry')}
    </button>}
    {action.error && <p role="alert" className="assistants-error">{action.error}</p>}
  </li>;
}

function AppliedAssistant({ result, profiles, onOpen }: {
  result: Exclude<BlueprintApplyResult, { outcome: 'one_off' }>;
  profiles: AssistantProfile[]; onOpen(path: string): void;
}) {
  const { t } = useLocale();
  const { assistantId } = result;
  const routines = result.outcome === 'new_assistant' ? result.routines : result.outcome === 'add_routine' ? [result.routine] : [];
  const query = experimental_useRpcQuery({
    contract: assistantsRpc, method: 'routineList', input: routineInputs.list(assistantId), enabled: routines.length > 0,
  });
  const live = query.data?.ok ? query.data.data : undefined;
  const profile = profiles.find(item => item.id === assistantId);
  const error = routines.length > 0 && (query.error || query.data?.ok === false);
  return <>
    <div className="assistants-actions">
      <button type="button" className="assistants-button assistants-primary" onClick={() => onOpen(blueprintResultRoute(result))}>
        {result.outcome === 'new_assistant' || (result.outcome === 'update_assistant' && !result.seedIds.length)
          ? t('openProfile') : t('openRoutines')}
      </button>
    </div>
    {error && <div className="assistants-query-error">
      <p role="alert" className="assistants-error">{t('routineStatusesRefreshFailed')}</p>
      <button type="button" className="assistants-button" disabled={query.isFetching} onClick={() => void query.refetch()}>{t('refreshStatuses')}</button>
    </div>}
    {routines.length > 0 && <ul className="assistants-blueprint-results" aria-label={t('routineStatuses')}>
      {routines.map(summary => <RoutineResult key={summary.routineId} summary={summary}
        live={live?.find(row => row.routineId === summary.routineId)} profile={profile}
        onOpenRoot={() => onOpen(assistantId)} onRefresh={() => void query.refetch()} />)}
    </ul>}
  </>;
}

function BbComposer({ seed }: { seed: ReturnType<typeof oneOffDestination> }) {
  const { t } = useLocale();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const { props, waitingForCatalog, catalog } = useAssistantComposerDefaults(seed.preferences);
  const key = 'bb-pals.sent.' + seed.draftKey;
  const [threadId, setThreadId] = useState(() => sessionValue(key));
  const submission = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function submit(request: NewThreadRequest) {
    if (submission.current) return submission.current;
    submission.current = sdk.threads.spawn(oneOffSpawnInput(request))
      .then(thread => {
        sessionValue(key, thread.id);
        setThreadId(thread.id);
        if (mounted.current) navigate.toThread(thread.id);
      })
      .catch(() => {
        submission.current = null;
        throw new Error(t('bbSendUnconfirmed'));
      });
    return submission.current;
  }

  if (threadId) return <button type="button" className="assistants-button assistants-primary"
    onClick={() => navigate.toThread(threadId)}>{t('openBbThread')}</button>;
  if (waitingForCatalog) return <ComposerCatalogState catalog={catalog} loadingLabel={t('loadingLaunchSettings')} />;
  return <NewThreadComposer className="assistants-first-composer" layout="document" {...props}
    draftKey={seed.draftKey} initialPrompt={seed.initialPrompt} placeholder={t('bbThreadTaskPlaceholder')} onSubmit={submit} />;
}

export function BlueprintResult({ result, interviewId, profiles, onOpen }: {
  result: BlueprintApplyResult; interviewId: string; profiles: AssistantProfile[]; onOpen(path: string): void;
}) {
  const { t } = useLocale();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, []);
  const title = result.outcome === 'new_assistant' ? t('palCreated')
    : result.outcome === 'add_routine' ? t('routineAdded')
      : result.outcome === 'update_assistant' ? t('profileUpdated') : t('oneOffAction');
  return <section className="assistants-blueprint-result">
    <h3 tabIndex={-1} ref={heading}>{title}</h3>
    {result.outcome !== 'one_off' ? <AppliedAssistant result={result} profiles={profiles} onOpen={onOpen} />
      : result.destination === 'work' ? <WorkLaunchPanel assistantId={result.assistantId} seed={oneOffDestination(result, interviewId)} />
        : <BbComposer seed={oneOffDestination(result, interviewId)} />}
  </section>;
}
