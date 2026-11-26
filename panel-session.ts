import { interviewLaunchSelection, type InterviewLaunchSelection } from './rpc.ts';
import { launchModelRoute, modelRouteKey } from './ui-logic.ts';

export function sessionValue(key: string, value?: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else if (value !== undefined) sessionStorage.setItem(key, value);
    return sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

// An empty selection opens a fresh composer. An absent selection follows
// the server's latest interview, including on a new browser session.
const selectionKey = 'bb-assistants.interview.selected';
export function selectedInterview() {
  const saved = sessionValue(selectionKey);
  return saved === '' ? null : saved;
}

export function rememberInterview(selection: string | null | undefined) {
  sessionValue(selectionKey, selection === undefined ? null : selection ?? '');
}

export function prepareTemplateInterview(templateId: string) {
  const suffix = '.template.' + templateId;
  if (sessionValue('bb-assistants.interview.pending' + suffix)) return;
  sessionValue(selectionKey + suffix, '');
  sessionValue('bb-assistants.interview.composer' + suffix, crypto.randomUUID());
}
type InterviewLaunch = { selection: InterviewLaunchSelection; manual: boolean };
const launchKey = (draftKey: string, route?: string) => 'bb-assistants.interview.launch.' + draftKey + (route ? '.' + route : '');

export function savedInterviewLaunch(draftKey: string, route?: string): InterviewLaunch | undefined {
  try {
    const raw = JSON.parse(sessionValue(launchKey(draftKey, route)) ?? 'null');
    const selection = interviewLaunchSelection.safeParse(raw?.selection).data;
    if (selection && typeof raw.manual === 'boolean' && (!route || modelRouteKey(launchModelRoute(selection)) === route)) {
      if (!route && !raw.manual) {
        const key = modelRouteKey(launchModelRoute(selection));
        const saved = key ? savedInterviewLaunch(draftKey, key) : undefined;
        if (saved?.manual) {
          const { providerId, model, reasoningLevel, serviceTier } = saved.selection;
          const { serviceTier: _lastTier, ...latest } = selection;
          return { manual: true, selection: { ...latest, providerId, model, reasoningLevel,
            ...(serviceTier === undefined ? {} : { serviceTier }) } };
        }
      }
      return { selection, manual: raw.manual };
    }
  } catch { /* A malformed or superseded draft has no restorable selection. */ }
}

export function rememberInterviewLaunch(draftKey: string, launch: InterviewLaunch) {
  const route = modelRouteKey(launchModelRoute(launch.selection));
  if (!route) return;
  const encoded = JSON.stringify(launch);
  sessionValue(launchKey(draftKey), encoded);
  if (launch.manual) sessionValue(launchKey(draftKey, route), encoded);
}
