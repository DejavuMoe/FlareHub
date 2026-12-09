/**
 * Small, reusable widgets of the zone Rules tab (rule editor, rules table, template picker).
 * Layout follows components/layout.tsx: label above input, colour-only state changes, fixed widths
 * for counters so nothing reflows.
 */
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { useId, type ReactNode } from 'react';

export function actionVariant(action: string | null | undefined): BadgeVariant {
  if (!action) return 'neutral';
  if (action === 'block') return 'error';
  if (action.includes('challenge')) return 'warning';
  if (action === 'skip' || action === 'log') return 'info';
  if (action === 'redirect' || action === 'route') return 'purple';
  if (action === 'rewrite') return 'teal';
  return 'secondary';
}

/** Action badge with a fixed max width; the full label stays in the title. */
export function ActionBadge({ action, label }: { action: string | undefined; label: string }) {
  return <Badge variant={actionVariant(action)} className="max-w-full">
    <span className="truncate" title={label}>{label}</span>
  </Badge>;
}

/** Inline validation message under a field (renders nothing when there is no error). */
export function FieldMessage({ error }: { error?: string | null }) {
  if (!error) return null;
  return <p role="alert" className="m-0 text-xs text-kumo-danger">{error}</p>;
}

/** Label above a control, optional helper text and error below. */
export function Field({ label, description, error, children, className = '' }: {
  label: ReactNode;
  description?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
}) {
  return <div className={'grid content-start gap-1.5 ' + className}>
    <span className="text-sm font-medium text-kumo-default">{label}</span>
    {children}
    {description && <span className="text-xs text-kumo-subtle">{description}</span>}
    <FieldMessage error={error} />
  </div>;
}

/** Monospace textarea with a visible label (expressions, JSON, response bodies). */
export function CodeArea({ label, value, onChange, description, error, rows = 4, placeholder, readOnly, className = '' }: {
  label: ReactNode;
  value: string;
  onChange?: (value: string) => void;
  description?: ReactNode;
  error?: string | null;
  rows?: number;
  placeholder?: string;
  readOnly?: boolean;
  className?: string;
}) {
  const id = useId();
  return <div className={'grid content-start gap-1.5 ' + className}>
    <label htmlFor={id} className="text-sm font-medium text-kumo-default">{label}</label>
    <textarea id={id} className="code-input" style={{ minHeight: `${rows * 1.2 + 1.3}rem` }} spellCheck={false}
      value={value} placeholder={placeholder} readOnly={readOnly}
      aria-invalid={error ? true : undefined}
      onChange={(event) => onChange?.(event.target.value)} />
    {description && <span className="text-xs text-kumo-subtle">{description}</span>}
    <FieldMessage error={error} />
  </div>;
}

/** Checkbox with a label and an optional one-line explanation underneath. */
export function CheckField({ label, description, checked, onChange, disabled }: {
  label: ReactNode;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return <div className="grid gap-0.5">
    <Checkbox label={label} checked={checked} disabled={disabled} onCheckedChange={(value) => onChange(value === true)} />
    {description && <span className="pl-6 text-xs text-kumo-subtle">{description}</span>}
  </div>;
}

/** `used / limit` with a stable width and a warning tone at the limit. */
export function QuotaCount({ used, limit }: { used: number | null; limit: number }) {
  const tone = used === null ? 'text-kumo-subtle' : used > limit ? 'text-kumo-danger' : used >= limit ? 'text-kumo-warning' : 'text-kumo-subtle';
  return <span className={'inline-block min-w-[3.25rem] text-right text-xs tabular-nums ' + tone}>
    {used ?? '–'} / {limit}
  </span>;
}

/** Thin quota bar (colour only; fixed height). */
export function QuotaBar({ used, limit, label }: { used: number; limit: number; label: string }) {
  const ratio = Math.min(100, (used / Math.max(1, limit)) * 100);
  const tone = used > limit ? 'bg-kumo-danger' : ratio >= 100 ? 'bg-kumo-warning' : ratio >= 80 ? 'bg-kumo-warning' : 'bg-kumo-brand';
  return <span role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit}
    className="block h-1 w-full overflow-hidden rounded-full bg-kumo-line">
    <span className={'block h-full ' + tone} style={{ width: ratio + '%' }} />
  </span>;
}
