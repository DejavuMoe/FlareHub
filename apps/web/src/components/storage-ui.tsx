/**
 * Widgets shared by the KV, D1 and R2 consoles (storage feature).
 */
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Field } from '@cloudflare/kumo/components/field';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowsClockwiseIcon, CaretRightIcon, DatabaseIcon } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { hasCapability } from '../lib/api';
import { useDensity } from '../lib/preferences';
import { usePrincipal } from '../pages/auth';
import { Select } from './ui';
import { formatBytes, formatValue } from './workbench-ui';

/** Every KV / D1 / R2 write needs `platform:write`. */
export function useCanWriteStorage() {
  return hasCapability(usePrincipal(), 'platform:write');
}

/** Value that follows `value` after `delay` ms without changes (search fields). */
export function useDebounced<T>(value: T, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

// =======================================================================================
// Tables
// =======================================================================================

export interface TableColumn {
  header: ReactNode;
  /** CSS width for the `<col>` (e.g. '2.75rem', '9rem', '22%'); omit for the flexible column. */
  width?: string;
  className?: string;
}

/**
 * Data table with a fixed column plan (`table-layout: fixed` + colgroup), so long values truncate inside
 * their cell instead of resizing the table, and row height never depends on content.
 */
export function FixedTable({ label, columns, children, empty, minWidth = '44rem' }: {
  label: string;
  columns: TableColumn[];
  children?: ReactNode;
  /** Rendered as one full-width row when set. */
  empty?: ReactNode;
  minWidth?: string;
}) {
  const { density } = useDensity();
  return <div className="overflow-x-auto">
    <table className="data-table w-full table-fixed" aria-label={label} style={{ minWidth }} data-density={density}>
      <colgroup>{columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}</colgroup>
      <thead>
        <tr>{columns.map((column, index) => <th key={index} className={'text-left ' + (column.className ?? '')}>{column.header}</th>)}</tr>
      </thead>
      <tbody>
        {children}
        {empty && <tr><td colSpan={columns.length} className="p-0">{empty}</td></tr>}
      </tbody>
    </table>
  </div>;
}

/** Select-all checkbox for a table header. */
export function SelectAll({ total, selected, onChange, label }: {
  total: number;
  selected: number;
  onChange: (all: boolean) => void;
  label: string;
}) {
  return <Checkbox aria-label={label} checked={total > 0 && selected === total} indeterminate={selected > 0 && selected < total}
    disabled={!total} onCheckedChange={(checked) => onChange(Boolean(checked))} />;
}

/** Single line of text that truncates; the full value is in the tooltip. */
export function Truncate({ text, mono, className = '' }: { text: string; mono?: boolean; className?: string }) {
  return <span title={text} className={'block min-w-0 truncate ' + (mono ? 'font-mono text-xs ' : '') + className}>{text}</span>;
}

export function Bytes({ value }: { value: number | null | undefined }) {
  const { i18n } = useTranslation();
  if (value == null) return <span className="text-kumo-subtle">—</span>;
  return <span className="whitespace-nowrap tabular-nums">{formatBytes(value, i18n.resolvedLanguage)}</span>;
}

export function Num({ value }: { value: number | null | undefined }) {
  const { i18n } = useTranslation();
  if (value == null) return <span className="text-kumo-subtle">—</span>;
  return <span className="tabular-nums">{new Intl.NumberFormat(i18n.resolvedLanguage).format(value)}</span>;
}

/** "Load more" footer for cursor-paginated lists; keeps its height while loading. */
export function LoadMore({ hasMore, loading, onLoad, summary }: {
  hasMore: boolean;
  loading: boolean;
  onLoad: () => void;
  summary?: ReactNode;
}) {
  const { t } = useTranslation();
  if (!hasMore && !summary) return null;
  return <div className="flex min-h-12 items-center justify-between gap-3 border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">
    <span className="tabular-nums">{summary}</span>
    {hasMore && <Button size="sm" icon={ArrowsClockwiseIcon} loading={loading} onClick={onLoad}>{t('loadMore')}</Button>}
  </div>;
}

/** Starts a browser download of a same-origin URL (server answers with Content-Disposition: attachment). */
export function triggerDownload(url: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

// =======================================================================================
// Inputs
// =======================================================================================

/** Monospace textarea (JSON, SQL, values) wrapped in a Kumo Field for label / description / error. */
export function CodeField({ label, description, error, className = 'min-h-40', ...props }: {
  label: ReactNode;
  description?: ReactNode;
  error?: string | null;
  className?: string;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className'>) {
  return <Field label={label} description={description} required={props.required === false ? false : undefined}
    error={error ? { message: error, match: true } : undefined}>
    <textarea spellCheck={false} {...props} aria-invalid={error ? true : undefined}
      className={'code-input ' + className + (error ? ' !shadow-[0_0_0_1px_var(--color-kumo-danger)]' : '')} />
  </Field>;
}

export type DurationUnit = 'seconds' | 'minutes' | 'hours' | 'days';
export const DURATION_FACTORS: Record<DurationUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

/** Number + unit picker; reports seconds. */
export function DurationInput({ label, amount, unit, onAmount, onUnit, error, description, units = ['minutes', 'hours', 'days'] }: {
  label: string;
  amount: string;
  unit: DurationUnit;
  onAmount: (value: string) => void;
  onUnit: (unit: DurationUnit) => void;
  error?: string | null;
  description?: ReactNode;
  units?: DurationUnit[];
}) {
  const { t } = useTranslation();
  return <div className="grid gap-1.5">
    <div className="grid grid-cols-[minmax(0,1fr)_9rem] items-end gap-2">
      <Input label={label} type="number" min={1} step={1} inputMode="numeric" value={amount} variant={error ? 'error' : undefined}
        onChange={(event) => onAmount(event.target.value)} />
      <Select aria-label={t('sto_unit')} value={unit} onChange={(value) => onUnit(value as DurationUnit)}
        options={units.map((value) => ({ value, label: t('sto_unit_' + value) }))} className="w-full" />
    </div>
    {error ? <p className="text-sm text-kumo-danger">{error}</p> : description && <p className="text-sm text-kumo-subtle">{description}</p>}
  </div>;
}

/** `<input type="datetime-local">` value for a Date (local time, minute precision). */
export function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Parses a datetime-local value; null when empty or invalid. */
export function fromLocalInput(value: string): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Parses a JSON object (not array / scalar); returns an error key when invalid. */
export function parseJsonObject(text: string): { value?: Record<string, unknown>; error?: 'sto_jsonInvalid' | 'sto_jsonNotObject' } {
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'sto_jsonNotObject' };
    return { value: parsed as Record<string, unknown> };
  } catch {
    return { error: 'sto_jsonInvalid' };
  }
}

export function byteLength(text: string) {
  return new TextEncoder().encode(text).length;
}

// =======================================================================================
// Labels
// =======================================================================================

/** Region / location hint with its human name (`wnam` → "Western North America (WNAM)"). */
export function useLocationLabel() {
  const { t } = useTranslation();
  return (hint: string | null | undefined) => {
    if (!hint) return '—';
    const key = hint.toLowerCase();
    const name = t('sto_loc_' + key, { defaultValue: '' });
    return name ? `${name} (${hint.toUpperCase()})` : hint.toUpperCase();
  };
}

export function useJurisdictionLabel() {
  const { t } = useTranslation();
  return (value: string | null | undefined) => t('sto_jur_' + (value || 'default'), { defaultValue: value || t('sto_jur_default') });
}

// =======================================================================================
// Result grid (D1)
// =======================================================================================

function cellText(value: unknown): string {
  if (Array.isArray(value) && value.every((item) => typeof item === 'number')) return `BLOB (${value.length} bytes)`;
  return formatValue(value);
}

/**
 * Scrollable result grid: sticky header, row numbers, fixed 16rem max cell width with truncation (full value
 * in the tooltip), NULL shown distinctly. Never lets a long value change the row height.
 */
export function ResultGrid({ columns, rows, offset = 0, maxHeight = '28rem', label }: {
  columns: string[];
  rows: unknown[][];
  offset?: number;
  maxHeight?: string;
  label: string;
}) {
  const { t } = useTranslation();
  if (!columns.length) {
    return <div className="grid place-items-center gap-1 px-4 py-10 text-center text-sm text-kumo-subtle">
      <DatabaseIcon size={18} aria-hidden />{t('sto_noColumns')}
    </div>;
  }
  return <div className="overflow-auto" style={{ maxHeight }}>
    <table className="data-table min-w-full border-separate border-spacing-0 text-xs" aria-label={label}>
      <thead className="sticky top-0 z-[1]">
        <tr>
          <th className="w-12 text-right tabular-nums">#</th>
          {columns.map((column, index) => <th key={index} className="max-w-64 text-left"><span className="block truncate font-mono" title={column}>{column}</span></th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, rowIndex) => <tr key={rowIndex}>
          <td className="w-12 text-right text-kumo-subtle tabular-nums">{offset + rowIndex + 1}</td>
          {columns.map((_, index) => {
            const value = row[index];
            return <td key={index} className="max-w-64">
              {value === null || value === undefined
                ? <span className="font-mono text-kumo-subtle italic">NULL</span>
                : <span className={'block truncate font-mono ' + (typeof value === 'number' ? 'tabular-nums' : '')} title={cellText(value)}>{cellText(value)}</span>}
            </td>;
          })}
        </tr>)}
        {!rows.length && <tr><td colSpan={columns.length + 1} className="py-8 text-center text-kumo-subtle">{t('sto_noRows')}</td></tr>}
      </tbody>
    </table>
  </div>;
}

// =======================================================================================
// Breadcrumbs (R2 folders)
// =======================================================================================

/** Folder path breadcrumbs: root label, then one crumb per `/`-terminated segment of `prefix`. */
export function PrefixBreadcrumbs({ root, prefix, onNavigate }: { root: string; prefix: string; onNavigate: (prefix: string) => void }) {
  const parts = prefix.split('/').filter(Boolean);
  const crumbs = [{ label: root, prefix: '' }, ...parts.map((part, index) => ({ label: part, prefix: parts.slice(0, index + 1).join('/') + '/' }))];
  return <nav aria-label="breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
    {crumbs.map((crumb, index) => {
      const last = index === crumbs.length - 1;
      return <span key={crumb.prefix} className="flex min-w-0 items-center gap-1">
        {index > 0 && <CaretRightIcon size={12} className="shrink-0 text-kumo-subtle" aria-hidden />}
        {last
          ? <span aria-current="page" className="max-w-[16rem] truncate font-medium" title={crumb.label}>{crumb.label}</span>
          : <button type="button" className="max-w-[12rem] cursor-pointer truncate text-kumo-link hover:underline" title={crumb.label}
            onClick={() => onNavigate(crumb.prefix)}>{crumb.label}</button>}
      </span>;
    })}
  </nav>;
}
