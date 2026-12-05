import { useEffect, useMemo, useState } from 'react';
import { useLocale } from './LocaleContext.tsx';
import { quietHoursSummary } from '../ui-logic.ts';
import { browserTimezone, timezoneOptions } from '../timezone.ts';

export { browserTimezone, timezoneOptions };

export function TimezoneSelect({ value, onChange, disabled, required = true, className = 'assistants-control', preview = true, ariaLabel }: {
  value: string;
  onChange(timezone: string): void;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  preview?: boolean;
  ariaLabel?: string;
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
    <select className={className} aria-label={ariaLabel} value={value} required={required} disabled={disabled}
      onChange={event => onChange(event.target.value)}>
      {!zones.includes(value) && <option value={value}>{value}</option>}
      {zones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
    </select>
    {preview && <small className="assistants-hint">{quietHoursSummary(null, value, now, locale)}</small>}
  </>;
}
