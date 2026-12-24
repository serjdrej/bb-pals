export function effectiveOpenSql(alias = 'i') {
  return `(${alias}.status='open' OR (${alias}.status='snoozed' AND ${alias}.snoozed_until<=?))`;
}

export function effectiveSnoozedSql(alias = 'i') {
  return `(${alias}.status='snoozed' AND ${alias}.snoozed_until>?)`;
}

export function effectiveInboxStatus(row: { status: string; snoozedUntil?: number | null; snoozed_until?: number | null }, now: number) {
  const until = row.snoozedUntil ?? row.snoozed_until ?? null;
  if (row.status === 'snoozed' && until !== null && until <= now) return 'open' as const;
  return row.status as 'open' | 'snoozed' | 'resolved';
}

export function registerUnicodeLower(db: { function?: (name: string, fn: (value: unknown) => string) => unknown }) {
  try {
    db.function?.('unicode_lower', (value: unknown) => typeof value === 'string' ? value.toLocaleLowerCase() : '');
  } catch {
    // Already registered on this connection.
  }
}

export function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}
