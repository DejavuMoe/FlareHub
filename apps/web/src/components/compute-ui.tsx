/**
 * Shared widgets for the Workers and Pages consoles (compute feature): fixed-layout tables,
 * detail headers, runtime fields (compatibility date / flags), the cron helper and a code viewer.
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Pagination } from '@cloudflare/kumo/components/pagination';
import { Table } from '@cloudflare/kumo/components/table';
import { TagInput } from '@cloudflare/kumo/components/tag-input';
import { DownloadSimpleIcon, LockKeyIcon, PlusIcon } from '@phosphor-icons/react';
import { useMemo, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { hasCapability } from '../lib/api';
import type { PagesSource } from '../lib/api-compute';
import { usePrincipal } from '../pages/auth';
import { CopyButton, downloadText, formatBytes } from './workbench-ui';

/** Whether the signed-in user may change Workers / Pages (`platform:write`). */
export function useCanWriteCompute() {
  return hasCapability(usePrincipal(), 'platform:write');
}

/** Source of a Pages project: "GitHub · owner/repo" or "Direct upload". */
export function sourceLabel(project: { source: PagesSource | null }, t: TFunction) {
  const source = project.source;
  if (!source?.type) return t('cmp_directUpload');
  const provider = source.type === 'github' ? 'GitHub' : source.type === 'gitlab' ? 'GitLab' : source.type;
  return source.owner || source.repoName ? `${provider} · ${source.owner ?? ''}/${source.repoName ?? ''}` : provider;
}

// =======================================================================================
// Tables
// =======================================================================================

export interface FixedColumn {
  header: ReactNode;
  /** CSS width (`12rem`, `20%`); the remaining columns share the rest. */
  width?: string;
  className?: string;
}

/**
 * Fixed-layout table: a declared column plan so long values never widen a column or grow a row.
 * Cells should truncate (`truncate`) and expose the full value in a `title`.
 */
export function FixedTable({ label, columns, children, empty, minWidth = '48rem' }: {
  label: string;
  columns: FixedColumn[];
  children?: ReactNode;
  /** Rendered as one full-width row when set. */
  empty?: ReactNode;
  minWidth?: string;
}) {
  return <div className="overflow-x-auto">
    <Table layout="fixed" className="data-table w-full text-sm" style={{ minWidth }} aria-label={label}>
      <colgroup>
        {columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}
      </colgroup>
      <Table.Header>
        <Table.Row>
          {columns.map((column, index) => <Table.Head key={index} className={column.className}>{column.header}</Table.Head>)}
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {children}
        {empty && <Table.Row>
          <Table.Cell colSpan={columns.length} className="py-8 text-center text-kumo-subtle">{empty}</Table.Cell>
        </Table.Row>}
      </Table.Body>
    </Table>
  </div>;
}

/** Truncated single-line text with the full value as a tooltip. */
export function Trunc({ children, title, mono, className = '' }: { children: ReactNode; title?: string; mono?: boolean; className?: string }) {
  return <span className={'block truncate ' + (mono ? 'fh-mono ' : '') + className} title={title ?? (typeof children === 'string' ? children : undefined)}>
    {children}
  </span>;
}

/** Page footer for numbered Cloudflare lists (`total_count` known). */
export function PageFooter({ page, perPage, totalCount, onPage }: {
  page: number;
  perPage: number;
  totalCount: number;
  onPage: (page: number) => void;
}) {
  const { t } = useTranslation();
  if (totalCount <= perPage) return null;
  return <div className="flex items-center justify-end border-t border-kumo-hairline px-4 py-2.5">
    <Pagination page={page} setPage={onPage} perPage={perPage} totalCount={totalCount}
      labels={{ previousPage: t('previous'), nextPage: t('next'), firstPage: t('cmp_firstPage'), lastPage: t('cmp_lastPage'), pageNumber: t('cmp_pageNumber') }}>
      <Pagination.Info>{({ pageShowingRange }) => <span className="tabular text-xs text-kumo-subtle">
        {t('cmp_showingRange', { range: pageShowingRange, total: totalCount })}</span>}</Pagination.Info>
      <Pagination.Controls />
    </Pagination>
  </div>;
}

// =======================================================================================
// Detail header (list → detail pages)
// =======================================================================================

/** Title row of a resource detail view: back link, name + badges, actions. */
export function DetailHeader({ back, title, meta, actions, description }: {
  back: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  description?: ReactNode;
}) {
  return <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
    <div className="min-w-0">
      {back}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h2 className="m-0 truncate text-lg font-semibold text-kumo-default">{title}</h2>
        {meta}
      </div>
      {description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}
    </div>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </div>;
}

// =======================================================================================
// Variables
// =======================================================================================

/** Badge for a variable / binding type (plain text, JSON, secret, KV …). */
export function VarTypeBadge({ type }: { type: string }) {
  const { t } = useTranslation();
  if (/secret/i.test(type)) {
    return <Badge variant="warning"><LockKeyIcon size={11} className="mr-1" aria-hidden />{t('cmp_typeSecret')}</Badge>;
  }
  if (type === 'plain_text') return <Badge variant="secondary">{t('cmp_typePlain')}</Badge>;
  if (type === 'json') return <Badge variant="info">JSON</Badge>;
  return <Badge variant="outline">{type}</Badge>;
}

/** The value cell of a variable row: secrets are never shown. */
export function VarValue({ value, secret }: { value: unknown; secret: boolean }) {
  const { t } = useTranslation();
  if (secret) {
    return <span className="inline-flex items-center gap-1.5 text-xs text-kumo-subtle"><LockKeyIcon size={13} aria-hidden />{t('cmp_secretHidden')}</span>;
  }
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  return <Trunc mono title={text}>{text || <span className="text-kumo-subtle">{t('cmp_emptyValue')}</span>}</Trunc>;
}

// =======================================================================================
// Runtime fields
// =======================================================================================

/** Well-known compatibility flags offered as one-click suggestions (any flag can be typed). */
export const COMMON_COMPAT_FLAGS = ['nodejs_compat', 'nodejs_als', 'global_fetch_strictly_public', 'streams_enable_constructors', 'url_standard'] as const;

export function CompatDateField({ value, onChange, disabled, label }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  const today = new Date().toISOString().slice(0, 10);
  const invalid = value !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value);
  return <div className="grid gap-1.5">
    <Input type="date" label={label ?? t('cmp_compatDate')} value={value} max={today} disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      description={t('cmp_compatDateHelp')} error={invalid ? t('cmp_compatDateInvalid') : undefined} />
    {!disabled && value !== today && <button type="button" className="w-fit cursor-pointer text-xs text-kumo-link hover:underline"
      onClick={() => onChange(today)}>{t('cmp_useToday', { date: today })}</button>}
  </div>;
}

export function CompatFlagsField({ value, onChange, disabled, label }: {
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  const suggestions = COMMON_COMPAT_FLAGS.filter((flag) => !value.includes(flag));
  return <div className="grid gap-1.5">
    <TagInput label={label ?? t('cmp_compatFlags')} value={value} onValueChange={onChange} disabled={disabled} readOnly={disabled}
      placeholder={t('cmp_compatFlagsPlaceholder')} description={t('cmp_compatFlagsHelp')}
      validateValue={(flag) => /^[a-z0-9_]+$/.test(flag)}
      labels={{
        input: t('cmp_compatFlags'),
        removeValue: (flag) => t('cmp_removeFlag', { flag }),
        invalidValue: () => t('cmp_flagInvalid'),
      }} />
    {!disabled && suggestions.length > 0 && <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-kumo-subtle">{t('cmp_suggested')}</span>
      {suggestions.map((flag) => <Button key={flag} size="xs" variant="ghost" icon={PlusIcon} onClick={() => onChange([...value, flag])}>
        <span className="fh-mono">{flag}</span>
      </Button>)}
    </div>}
  </div>;
}

// =======================================================================================
// Cron helper
// =======================================================================================

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/**
 * Expands one cron field into its values. Day-of-week uses Cloudflare's numbering
 * (1 = Sunday … 7 = Saturday; names SUN–SAT) and is returned as JS weekdays (0 = Sunday).
 * Returns null for syntax this helper cannot evaluate (L, W, #, ?).
 */
function expandField(field: string, min: number, max: number, kind: 'minute' | 'hour' | 'dom' | 'month' | 'dow'): Set<number> | null {
  const out = new Set<number>();
  const toNumber = (token: string): number | null => {
    const upper = token.toUpperCase();
    if (kind === 'month' && MONTHS.includes(upper)) return MONTHS.indexOf(upper) + 1;
    if (kind === 'dow' && DAYS.includes(upper)) return DAYS.indexOf(upper) + 1;
    if (!/^\d+$/.test(token)) return null;
    const n = Number(token);
    return kind === 'dow' && n === 0 ? 1 : n;
  };
  for (const part of field.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!range || !Number.isInteger(step) || step < 1) return null;
    let from: number;
    let to: number;
    if (range === '*') {
      from = min;
      to = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      const start = toNumber(a ?? '');
      const end = toNumber(b ?? '');
      if (start === null || end === null) return null;
      from = start;
      to = end;
    } else {
      const value = toNumber(range);
      if (value === null) return null;
      from = value;
      to = stepText === undefined ? value : max;
    }
    if (from < min || to > max || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(kind === 'dow' ? v - 1 : v);
  }
  return out;
}

export function parseCron(expr: string) {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const sets = {
    minute: expandField(minute, 0, 59, 'minute'),
    hour: expandField(hour, 0, 23, 'hour'),
    dom: expandField(dom, 1, 31, 'dom'),
    month: expandField(month, 1, 12, 'month'),
    dow: expandField(dow, 1, 7, 'dow'),
  };
  return { fields: { minute, hour, dom, month, dow }, sets };
}

/** Next `count` UTC run times, or null when the expression cannot be evaluated here. */
export function nextCronRuns(expr: string, count = 3, from = new Date()): Date[] | null {
  const parsed = parseCron(expr);
  if (!parsed) return null;
  const { minute, hour, dom, month, dow } = parsed.sets;
  if (!minute || !hour || !dom || !month || !dow) return null;
  const domAny = parsed.fields.dom === '*';
  const dowAny = parsed.fields.dow === '*';
  const minutes = [...minute].sort((a, b) => a - b);
  const hours = [...hour].sort((a, b) => a - b);
  const runs: Date[] = [];
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  for (let day = 0; day < 366 * 5 && runs.length < count; day++) {
    const date = new Date(start + day * 86_400_000);
    if (!month.has(date.getUTCMonth() + 1)) continue;
    const domHit = dom.has(date.getUTCDate());
    const dowHit = dow.has(date.getUTCDay());
    const dayOk = domAny && dowAny ? true : domAny ? dowHit : dowAny ? domHit : domHit || dowHit;
    if (!dayOk) continue;
    for (const h of hours) {
      for (const m of minutes) {
        const at = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m));
        if (at.getTime() > from.getTime()) runs.push(at);
        if (runs.length >= count) return runs;
      }
    }
  }
  return runs;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Human-readable description of common cron shapes; falls back to a generic label. */
export function useCronDescription() {
  const { t, i18n } = useTranslation();
  return (expr: string): string => {
    const parsed = parseCron(expr);
    if (!parsed) return t('cmp_cronInvalid');
    const { minute, hour, dom, month, dow } = parsed.fields;
    const isNum = (v: string) => /^\d+$/.test(v);
    const time = isNum(minute) && isNum(hour) ? `${pad(Number(hour))}:${pad(Number(minute))}` : null;
    const step = (v: string) => /^\*\/(\d+)$/.exec(v)?.[1];
    const weekday = (n: number) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'long', timeZone: 'UTC' })
      .format(new Date(Date.UTC(2023, 0, 1 + n)));
    if (dom === '*' && month === '*' && dow === '*') {
      if (minute === '*' && hour === '*') return t('cmp_cronEveryMinute');
      if (step(minute) && hour === '*') return t('cmp_cronEveryNMinutes', { count: Number(step(minute)) });
      if (isNum(minute) && hour === '*') return t('cmp_cronHourly', { minute: pad(Number(minute)) });
      if (isNum(minute) && step(hour)) return t('cmp_cronEveryNHours', { count: Number(step(hour)), minute: pad(Number(minute)) });
      if (time) return t('cmp_cronDaily', { time });
    }
    if (time && dom === '*' && month === '*' && parsed.sets.dow) {
      const days = [...parsed.sets.dow].sort((a, b) => a - b);
      if (days.length === 5 && days.join() === '1,2,3,4,5') return t('cmp_cronWeekdays', { time });
      return t('cmp_cronWeekly', { days: days.map(weekday).join(', '), time });
    }
    if (time && isNum(dom) && month === '*' && dow === '*') return t('cmp_cronMonthly', { day: Number(dom), time });
    return t('cmp_cronCustom');
  };
}

/** Common schedules offered in the cron editor. */
export const CRON_PRESETS = ['*/5 * * * *', '*/15 * * * *', '0 * * * *', '0 */6 * * *', '0 0 * * *', '0 9 * * MON-FRI', '0 0 * * SUN', '0 0 1 * *'] as const;

export function CronPreview({ expr }: { expr: string }) {
  const { t, i18n } = useTranslation();
  const describe = useCronDescription();
  const runs = useMemo(() => (expr.trim() ? nextCronRuns(expr) : null), [expr]);
  const valid = Boolean(parseCron(expr));
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  return <div className="grid min-h-16 content-start gap-1 rounded-lg border border-kumo-hairline bg-kumo-elevated px-3 py-2.5 text-sm">
    <span className={valid ? 'font-medium' : 'text-kumo-danger'}>{expr.trim() ? describe(expr) : t('cmp_cronEmpty')}</span>
    <span className="tabular text-xs text-kumo-subtle">
      {runs && runs.length > 0 ? t('cmp_cronNextRuns', { runs: runs.map((run) => format.format(run)).join(' · ') })
        : valid ? t('cmp_cronNoPreview') : ' '}
    </span>
  </div>;
}

// =======================================================================================
// Code viewer
// =======================================================================================

export function CodeViewer({ name, content, size }: { name: string; content: string; size: number }) {
  const { t, i18n } = useTranslation();
  const lines = content.split('\n');
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <span className="fh-mono truncate font-medium">{name}</span>
      <span className="tabular text-xs text-kumo-subtle">{t('cmp_codeStats', { lines: lines.length, size: formatBytes(size, i18n.resolvedLanguage) })}</span>
      <div className="ml-auto flex items-center gap-2">
        <CopyButton text={content} />
        <Button size="sm" icon={DownloadSimpleIcon} onClick={() => downloadText(name.split('/').pop() || 'worker.js', content, 'text/javascript')}>
          {t('cmp_download')}
        </Button>
      </div>
    </div>
    <div className="flex max-h-[36rem] overflow-auto rounded-lg border border-kumo-hairline bg-kumo-elevated font-mono text-xs leading-5">
      <pre aria-hidden className="sticky left-0 m-0 shrink-0 select-none border-r border-kumo-hairline bg-kumo-elevated px-2 py-2 text-right text-kumo-subtle tabular">
        {lines.map((_, index) => index + 1).join('\n')}
      </pre>
      <pre className="m-0 min-w-0 flex-1 px-3 py-2 whitespace-pre">{content}</pre>
    </div>
  </div>;
}
