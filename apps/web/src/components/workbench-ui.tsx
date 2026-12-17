import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Availability, BulkItemStatus, BulkJobStatus, DiffEntry, PlanId, RiskLevel } from '../lib/api';
import { notify } from '../lib/toast';

/** A titled bordered section used across workbench tabs. */
export function Panel({ title, description, actions, children, className = '' }: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return <section className={'panel overflow-clip ' + className}>
    {(title || actions) && <div className="fh-panel-header">
      <div className="min-w-0">
        {title && <h2 className="fh-panel-title">{title}</h2>}
        {description && <p className="fh-panel-description">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>}
    {children}
  </section>;
}

/** Label + description on the left, control on the right. */
export function SettingRow({ label, description, children, warning }: {
  label: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  warning?: ReactNode;
}) {
  return <div className="setting-row flex flex-wrap items-center justify-between gap-3 border-b border-kumo-hairline px-4 last:border-b-0">
    <div className="min-w-0 flex-1 basis-64">
      <div className="text-sm font-medium">{label}</div>
      {description && <div className="mt-0.5 text-xs text-kumo-subtle">{description}</div>}
      {warning && <div className="mt-1 text-xs font-medium text-kumo-danger">{warning}</div>}
    </div>
    <div className="flex flex-wrap items-center gap-2">{children}</div>
  </div>;
}

/**
 * Success feedback. Renders nothing in place: each new non-empty message is shown as a toast, so a confirmation
 * never pushes the page content down (no layout shift).
 */
export function SuccessNote({ children }: { children: ReactNode }) {
  const text = typeof children === 'string' || typeof children === 'number' ? String(children) : '';
  useEffect(() => {
    if (text) notify.success(text);
  }, [text]);
  return null;
}

/** Compact human-readable rendering of an arbitrary JSON value. */
export function formatValue(value: unknown): string {
  if (value === undefined) return '—';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

export function JsonView({ value, className = '' }: { value: unknown; className?: string }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <pre className={'code-block max-h-[28rem] overflow-auto ' + className}>{text ?? 'undefined'}</pre>;
}

export function useCopy() {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy(text: string) {
    setFailed(false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setFailed(true);
    }
  }
  return { copy, copied, failed };
}

/** Copy button with a constant label: only the icon flips to a check, so the button never changes width. */
export function CopyButton({ text, label, size = 'sm' }: { text: string; label?: string; size?: 'xs' | 'sm' | 'base' }) {
  const { t } = useTranslation();
  const { copy, copied, failed } = useCopy();
  return <Button size={size} icon={copied ? CheckIcon : CopyIcon} onClick={() => void copy(text)}
    title={failed ? t('copyFailed') : copied ? t('copied') : undefined}>
    {label ?? t('copy')}
    <span className="sr-only" aria-live="polite">{copied ? t('copied') : failed ? t('copyFailed') : ''}</span>
  </Button>;
}

export function downloadText(filename: string, content: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([content], { type: type + ';charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const riskVariants: Record<RiskLevel, BadgeVariant> = { L0: 'success', L1: 'warning', L2: 'error' };
export function RiskBadge({ level }: { level: RiskLevel }) {
  const { t } = useTranslation();
  return <Badge variant={riskVariants[level]}>{level} · {t('risk' + level)}</Badge>;
}

const availabilityVariants: Record<Availability, BadgeVariant> = {
  available: 'success', api_only: 'info', pro_required: 'purple', enterprise_required: 'orange',
};
export function AvailabilityBadge({ value }: { value: Availability }) {
  const { t } = useTranslation();
  return <Badge variant={availabilityVariants[value]}>{t('avail_' + value)}</Badge>;
}

/** Badge colour of each plan, shared by the plan a zone is on and the plan a feature needs. */
export const PLAN_BADGE_VARIANTS: Record<PlanId, BadgeVariant> = { free: 'neutral', pro: 'blue', business: 'purple', enterprise: 'orange' };
export function PlanBadge({ id, name }: { id: string; name?: string }) {
  const { t } = useTranslation();
  const plan = /\b(free|pro|business|enterprise)\b/i.exec(id + ' ' + (name ?? ''))?.[1]?.toLowerCase() as PlanId | undefined;
  return <Badge variant={plan ? PLAN_BADGE_VARIANTS[plan] : 'neutral'}>{plan ? t(plan) : name || id}</Badge>;
}

const jobVariants: Record<string, BadgeVariant> = {
  queued: 'secondary', running: 'info', pending: 'secondary', completed: 'success', ok: 'success',
  unchanged: 'secondary', completed_with_errors: 'warning', interrupted: 'warning', skipped: 'warning', failed: 'error',
  approved: 'info', executed: 'success', rejected: 'error', expired: 'secondary',
  change: 'info', skip: 'warning', error: 'error',
};
export function JobStatusBadge({ value }: { value: BulkJobStatus | BulkItemStatus | string }) {
  const { t } = useTranslation();
  return <Badge variant={jobVariants[value] ?? 'secondary'}>{t('st_' + value, { defaultValue: value })}</Badge>;
}

const diffStyles: Record<DiffEntry['kind'], string> = {
  added: 'diff-added', removed: 'diff-removed', changed: 'diff-modified',
};

/** Path-level JSON diff (snapshot diff / approval dry-run). */
export function DiffList({ changes }: { changes: DiffEntry[] }) {
  const { t } = useTranslation();
  if (!changes.length) return <p className="p-3 text-sm text-kumo-subtle">{t('noDifferences')}</p>;
  return <div className="overflow-x-auto">
    <table className="diff-table w-full text-sm">
      <thead>
        <tr><th>{t('diffPath')}</th><th>{t('diffKind')}</th><th>{t('before')}</th><th>{t('after')}</th></tr>
      </thead>
      <tbody>
        {changes.map((change, index) => <tr key={change.path + index} className={diffStyles[change.kind]}>
          <td><code className="break-all">{change.path || '/'}</code></td>
          <td className="whitespace-nowrap">{t('diff_' + change.kind)}</td>
          <td><code className="break-all">{formatValue(change.before)}</code></td>
          <td><code className="break-all">{formatValue(change.after)}</code></td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function isDiffEntries(value: unknown): value is DiffEntry[] {
  return Array.isArray(value) && value.every((entry) =>
    entry && typeof entry === 'object' && 'path' in entry && 'kind' in entry);
}

type RequestPreview = { method: string; path: string; before?: unknown; after?: unknown; query?: unknown };

function isRequestPreview(value: unknown): value is RequestPreview {
  return Boolean(value) && typeof value === 'object' && typeof (value as RequestPreview).method === 'string' && typeof (value as RequestPreview).path === 'string';
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Field-level changes of a request body against the current state (everything is "added" when there is none). */
function requestChanges(before: unknown, after: unknown): DiffEntry[] | null {
  if (!isRecord(after)) return null;
  const previous = isRecord(before) ? before : {};
  const changes: DiffEntry[] = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(after)])) {
    const had = key in previous, has = key in after;
    if (had && has && JSON.stringify(previous[key]) === JSON.stringify(after[key])) continue;
    changes.push({ path: key, kind: !had ? 'added' : !has ? 'removed' : 'changed', before: previous[key], after: after[key] } as DiffEntry);
  }
  return changes;
}

/**
 * Renders an approval / operation dry-run payload so the reviewer reads what will change, not JSON: a diff
 * table when it is one, "METHOD path" plus the changed fields for a request preview, JSON as the last resort.
 */
export function DryRunView({ value }: { value: unknown }) {
  if (isDiffEntries(value)) return <DiffList changes={value} />;
  if (value && typeof value === 'object' && 'changes' in value && isDiffEntries((value as { changes: unknown }).changes)) {
    const { changes, ...rest } = value as { changes: DiffEntry[] };
    return <div className="grid gap-2">
      <DiffList changes={changes} />
      {Object.keys(rest).length > 0 && <JsonView value={rest} />}
    </div>;
  }
  if (isRequestPreview(value)) {
    const changes = requestChanges(value.before, value.after);
    const query = isRecord(value.query) && Object.keys(value.query).length > 0 ? value.query : null;
    return <div className="grid gap-2">
      <p className="flex flex-wrap items-center gap-2"><MethodBadge method={value.method} /><code className="text-sm break-all">{value.path}</code></p>
      {changes ? <DiffList changes={changes} /> : value.after != null && <JsonView value={value.after} />}
      {query && <JsonView value={query} />}
    </div>;
  }
  return <JsonView value={value} />;
}

/**
 * Segmented control in the flat Kumo style: one recessed track, options spaced by `gap-1`, and a raised
 * highlight pill that slides to the checked option (measured with offsetLeft/offsetTop + ResizeObserver,
 * so it follows wrapping, font loading and language switches).
 * Radio semantics: arrow keys move the selection, only the checked option is in the tab order.
 */
export function Segmented<T extends string>({ value, options, onChange, label, disabled, fullWidth, size = 'sm', className = '' }: {
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  onChange: (value: T) => void;
  label: string;
  disabled?: boolean;
  /**
   * Track height, matching the controls it sits next to: `sm` 32px (panel toolbars, next to `size="sm"`
   * inputs and buttons), `base` 36px (page headers and forms, next to default-size controls).
   */
  size?: 'sm' | 'base';
  /** Stretch the track and split it evenly between the options. */
  fullWidth?: boolean;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const track = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [animate, setAnimate] = useState(false);
  const checkedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const hasChecked = options.some((option) => option.value === value);

  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure when the options change
  useLayoutEffect(() => {
    const container = track.current;
    if (!container) return;
    const measure = () => {
      const node = refs.current[checkedIndex];
      if (!node || !hasChecked) { setPill(null); return; }
      const next = { x: node.offsetLeft, y: node.offsetTop, w: node.offsetWidth, h: node.offsetHeight };
      setPill((prev) => prev && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h ? prev : next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const node of refs.current) if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [checkedIndex, hasChecked, options.length]);

  // Enable the slide only after the first placement, so the pill never flies in from the corner on mount.
  useEffect(() => {
    if (!pill || animate) return;
    const frame = window.requestAnimationFrame(() => setAnimate(true));
    return () => window.cancelAnimationFrame(frame);
  }, [pill, animate]);

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step || disabled || !options.length) return;
    event.preventDefault();
    const next = (checkedIndex + step + options.length) % options.length;
    onChange(options[next]!.value);
    refs.current[next]?.focus();
  }
  return <div ref={track} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} onKeyDown={keys}
    className={'segmented ' + (fullWidth ? 'flex w-full ' : 'inline-flex max-w-full flex-wrap ') + 'items-center gap-1 rounded-lg bg-kumo-recessed p-0.5 ' + className}>
    {pill && <span aria-hidden className="segmented-pill"
      style={{ width: pill.w, height: pill.h, transform: `translate(${pill.x}px, ${pill.y}px)`, transitionProperty: animate ? undefined : 'none' }} />}
    {options.map((option, index) => {
      const checked = index === checkedIndex && option.value === value;
      return <button
        key={option.value} ref={(node) => { refs.current[index] = node; }}
        type="button" role="radio" aria-checked={checked} disabled={disabled}
        tabIndex={index === checkedIndex ? 0 : -1}
        onClick={() => onChange(option.value)}
        className={(fullWidth ? 'min-w-0 flex-1 truncate ' : '') + 'cursor-pointer rounded-md px-3 ' + (size === 'base' ? 'py-1.5' : 'py-1') + ' text-[0.8125rem] leading-5 whitespace-nowrap transition-colors duration-200 ease-out '
          + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand/80 '
          + 'disabled:cursor-not-allowed disabled:opacity-50 '
          + (checked
            ? 'font-medium text-kumo-default ' + (pill ? '' : 'bg-kumo-base shadow-xs')
            : 'text-kumo-subtle hover:bg-kumo-base/40 hover:text-kumo-default')}
      >{option.label}</button>;
    })}
  </div>;
}

export function MethodBadge({ method }: { method: string }) {
  const m = method.toUpperCase();
  const variant: BadgeVariant = m === 'GET' ? 'success' : m === 'DELETE' ? 'error' : m === 'POST' ? 'info' : 'warning';
  return <Badge variant={variant} className="font-mono">{m}</Badge>;
}

/** Rounds an axis maximum up to 1, 2, 2.5 or 5 × 10ⁿ, so the half-way tick is a round number too. */
export function niceCeil(value: number) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= value) ?? 10;
  return step * magnitude;
}

export function compactNumber(value: number, locale?: string) {
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

export function formatBytes(bytes: number, locale?: string) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value) + ' ' + units[unit];
}

export function ttlLabel(ttl: number, auto: string) {
  if (ttl === 1) return auto;
  if (ttl % 86400 === 0) return `${ttl / 86400}d`;
  if (ttl % 3600 === 0) return `${ttl / 3600}h`;
  if (ttl % 60 === 0) return `${ttl / 60}m`;
  return `${ttl}s`;
}
