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
