import { ProhibitInsetIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { EmptyState } from '../../../components/layout';

/**
 * A traffic product Cloudflare refuses on this zone (plan, add-on or credential permission): explained as a state of
 * the zone with Cloudflare's own reason, not shown as an error.
 */
export function TrafficUnavailable({ title, hint, message }: { title: string; hint: string; message: string }) {
  return <div className="panel">
    <EmptyState icon={ProhibitInsetIcon} title={title}
      description={<>
        <span className="block">{hint}</span>
        <span className="mt-2 block font-mono text-xs text-kumo-subtle">{message}</span>
      </>} />
  </div>;
}

/** A visible heading and a hint around a segmented choice (the control names itself for screen readers). */
export function ChoiceField({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium" aria-hidden>{label}</span>
    {children}
    {hint && <p className="m-0 text-sm text-kumo-subtle">{hint}</p>}
  </div>;
}

/** A figure with a label under it, for a row of live numbers. */
export function Figure({ label, value, hint }: { label: ReactNode; value: ReactNode; hint?: ReactNode }) {
  return <div className="grid min-w-0 content-start gap-0.5">
    <dt className="text-xs text-kumo-subtle">{label}</dt>
    <dd className="m-0 text-lg font-semibold tabular-nums">{value}</dd>
    {hint && <dd className="m-0 text-xs text-kumo-subtle">{hint}</dd>}
  </div>;
}
