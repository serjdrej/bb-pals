export function resolveBrowserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export const browserTimezone = resolveBrowserTimezone();

export function timezoneOptions(browserZone = browserTimezone) {
  let supported: readonly string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === 'function') supported = Intl.supportedValuesOf('timeZone');
  } catch {
    supported = [];
  }
  return [...new Set(['UTC', browserZone, ...supported].filter(zone => zone.trim()))].sort();
}
