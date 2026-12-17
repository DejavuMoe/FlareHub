import { Badge } from '@cloudflare/kumo/components/badge';
import type { LbOriginHealth } from '@flarehub/shared';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** Small pieces shared by the Load Balancing and Health Checks sections. */

const HEALTH_VARIANTS = { healthy: 'success', degraded: 'warning', unhealthy: 'error', unknown: 'neutral', suspended: 'neutral' } as const;

/** A health verdict (pool, origin, load balancer or health check) as a dot badge. */
export function HealthBadge({ state, label }: { state: keyof typeof HEALTH_VARIANTS; label?: string }) {
  const { t } = useTranslation();
  return <Badge appearance="dot" variant={HEALTH_VARIANTS[state]}>{label ?? t('lb_health_' + state)}</Badge>;
}

/** Why an origin is unhealthy, or how fast it answered when it is not. */
export function OriginHealthText({ health }: { health: LbOriginHealth | undefined }) {
  const { t } = useTranslation();
  if (!health || health.state === 'unknown') return <span className="text-kumo-subtle">{t('lb_noHealthYet')}</span>;
  if (health.state === 'healthy') {
    return <span className="text-kumo-subtle tabular-nums">{[health.rtt, health.responseCode ? `HTTP ${health.responseCode}` : null].filter(Boolean).join(' · ')}</span>;
  }
  return <span className="text-kumo-danger">
    {health.failureReason ?? t('lb_failing')}
    {health.pops > 1 && <span className="text-kumo-subtle"> · {t('lb_failingFrom', { failing: health.pops - health.healthyPops, pops: health.pops })}</span>}
  </span>;
}

/** Toggle chips for a set of codes (regions); each chip's title spells the code out. */
export function ChipSet<T extends string>({ label, hint, options, value, onChange, optionLabel }: {
  label: string;
  hint?: ReactNode;
  options: readonly T[];
  value: readonly T[];
  onChange: (next: T[]) => void;
  optionLabel: (option: T) => string;
}) {
  return <fieldset className="grid gap-1.5">
    <legend className="mb-1.5 text-sm font-medium">{label}</legend>
    <div className="flex flex-wrap gap-1.5">
      {options.map((option) => {
        const on = value.includes(option);
        return <button key={option} type="button" aria-pressed={on} title={optionLabel(option)}
          onClick={() => onChange(on ? value.filter((item) => item !== option) : [...value, option])}
          className={'inline-flex h-7 cursor-pointer items-center rounded-full border px-2.5 text-xs transition-colors duration-150 ease-out '
            + (on ? 'border-kumo-brand bg-kumo-info-tint text-kumo-default'
              : 'border-kumo-line bg-kumo-base text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default')}>
          {option}
        </button>;
      })}
    </div>
    {hint && <p className="m-0 text-sm text-kumo-subtle">{hint}</p>}
  </fieldset>;
}

/** A visible heading and a hint around a control that names itself for screen readers (a segmented choice). */
export function ChoiceField({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium" aria-hidden>{label}</span>
    {children}
    {hint && <p className="m-0 text-sm text-kumo-subtle">{hint}</p>}
  </div>;
}

/** Relative time ("3 hours ago") with the exact time on hover. */
export function Ago({ value }: { value: string }) {
  const { i18n } = useTranslation();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return <span>{value}</span>;
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400], ['hour', 3_600], ['minute', 60]];
  const [unit, size] = units.find(([, length]) => Math.abs(seconds) >= length) ?? ['second', 1];
  return <time dateTime={date.toISOString()} title={date.toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })} className="whitespace-nowrap">
    {format.format(Math.round(seconds / size), unit)}
  </time>;
}
