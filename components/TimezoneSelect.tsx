import { useEffect, useMemo, useState } from 'react';
import { useLocale } from './LocaleContext.tsx';
import { quietHoursSummary } from '../ui-logic.ts';

export const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function timezoneOptions() {
  return [...new Set(['UTC', browserTimezone, ...Intl.supportedValuesOf('timeZone')])].sort();
}

export function TimezoneSelect({ value, onChange, disabled, required = true, className = 'assistants-control', preview = true }: {
  value: string;
  onChange(timezone: string): void;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  preview?: boolean;
}) {
  const { locale } = useLocale();
  const zones = useMemo(timezoneOptions, []);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!preview) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [preview]);
  return <>
    <select className={className} value={value} required={required} disabled={disabled}
      onChange={event => onChange(event.target.value)}>
      {!zones.includes(value) && <option value={value}>{value}</option>}
      {zones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
    </select>
    {preview && <small className="assistants-hint">{quietHoursSummary(null, value, now, locale)}</small>}
  </>;
}
