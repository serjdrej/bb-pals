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

export function registerUnicodeLower(db: object) {
  const sqlite = db as {
    function?: (this: unknown, name: string, options: { deterministic: boolean },
      fn: (value: unknown) => string) => unknown;
  };
  if (typeof sqlite.function !== 'function') return;
  try {
    sqlite.function('unicode_lower', { deterministic: true },
      (value: unknown) => typeof value === 'string' ? value.toLowerCase() : '');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already exists|duplicate/i.test(message)) throw error;
  }
}

export function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}
