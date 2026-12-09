/**
 * Widgets shared by the Tunnels and Email Routing consoles. Layout primitives come from components/layout;
 * these only add network-specific pieces (fixed-plan tables, fixed-width status badges, command blocks).
 */
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Table } from '@cloudflare/kumo/components/table';
import { CheckIcon, CopyIcon, type Icon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, hasCapability } from '../lib/api';
import type { DnsRouteOutcome } from '../lib/api-network';
import { useDensity } from '../lib/preferences';
import { notify } from '../lib/toast';
import { usePrincipal } from '../pages/auth';
import { SkeletonRows } from './layout';
import { useCopy } from './workbench-ui';

/** Tunnels, routes and Email Routing are all written with `dns:write`. */
export function useNetworkWrite() {
  return hasCapability(usePrincipal(), 'dns:write');
}

export type NetColumn = { header: ReactNode; width?: string; className?: string };

/**
 * Table with a fixed column plan (`table-fixed` + colgroup): long values truncate inside their cell instead
 * of widening the table or growing the row.
 */
export function NetTable({ label, columns, children, loading, empty, minWidth = '48rem' }: {
  label: string;
  columns: NetColumn[];
  children?: ReactNode;
  loading?: boolean;
  /** Rendered (full width) instead of rows when there are none. */
  empty?: ReactNode;
  minWidth?: string;
}) {
  const { density } = useDensity();
  if (loading) return <SkeletonRows rows={4} columns={Math.min(columns.length, 5)} />;
  return <div className="overflow-x-auto">
    <Table layout="fixed" className="data-table w-full text-sm" style={{ minWidth }} aria-label={label}>
      <colgroup>{columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}</colgroup>
      <Table.Header variant={density === 'compact' ? 'compact' : 'default'}>
        <Table.Row>
          {columns.map((column, index) => <Table.Head key={index} className={column.className}>{column.header}</Table.Head>)}
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {children}
        {empty && <Table.Row>
          <Table.Cell colSpan={columns.length} className="p-0">{empty}</Table.Cell>
        </Table.Row>}
      </Table.Body>
    </Table>
  </div>;
}

/** One line of text that truncates; the full value is in the tooltip. */
export function Truncated({ text, mono, className = '' }: { text: string | null | undefined; mono?: boolean; className?: string }) {
  if (!text) return <span className="text-kumo-subtle">—</span>;
  return <span className={'block truncate ' + (mono ? 'fh-mono ' : '') + className} title={text}>{text}</span>;
}

/** Fixed-width slot so status badges never change a column's width. */
export function BadgeSlot({ children, width = 'w-28' }: { children: ReactNode; width?: string }) {
  return <span className={'inline-flex shrink-0 ' + width}>{children}</span>;
}

export function DotBadge({ variant, children }: { variant: BadgeVariant; children: ReactNode }) {
  return <Badge appearance="dot" variant={variant}>{children}</Badge>;
}

/** Icon-only copy button (fixed square; only the glyph changes). */
export function CopyIconButton({ text, label }: { text: string; label?: string }) {
  const { t } = useTranslation();
  const { copy, copied } = useCopy();
  return <Button size="xs" variant="ghost" shape="square" icon={copied ? CheckIcon : CopyIcon}
    aria-label={label ?? t('copy')} title={copied ? t('copied') : label ?? t('copy')}
    onClick={(event) => { event.stopPropagation(); void copy(text); }} />;
}

/** Identifier shown truncated in a mono font with an inline copy button. */
export function IdWithCopy({ value, label }: { value: string; label?: string }) {
  return <span className="flex min-w-0 items-center gap-1">
    <span className="fh-mono min-w-0 truncate text-kumo-subtle" title={value}>{value}</span>
    <CopyIconButton text={value} label={label} />
  </span>;
}

/** Command / config snippet with a copy button. `display` may mask a secret that `copyText` contains. */
export function CommandBlock({ display, copyText }: { display: string; copyText: string }) {
  const { t } = useTranslation();
  const { copy, copied } = useCopy();
  return <div className="flex items-start gap-2 rounded-lg border border-kumo-hairline bg-kumo-elevated p-3">
    <code className="fh-mono min-w-0 flex-1 break-all whitespace-pre-wrap">{display}</code>
    <Button size="xs" icon={copied ? CheckIcon : CopyIcon} onClick={() => void copy(copyText)}>{t('copy')}</Button>
  </div>;
}

/**
 * Dialog footer: cancel + submit. The submit button always carries an icon, so its loading spinner replaces
 * the icon in place and the button keeps its width.
 */
export function DialogActions({ submit, icon, onClose, busy, disabled, variant = 'primary', type = 'submit', onSubmit }: {
  submit: string;
  icon: Icon;
  onClose: () => void;
  busy: boolean;
  disabled?: boolean;
  variant?: 'primary' | 'destructive';
  /** `button` + `onSubmit` for dialogs without a form. */
  type?: 'submit' | 'button';
  onSubmit?: () => void;
}) {
  const { t } = useTranslation();
  return <div className="flex justify-end gap-2">
    <Button type="button" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
    <Button type={type} variant={variant} icon={icon} loading={busy} disabled={disabled}
      onClick={type === 'button' ? onSubmit : undefined}>{submit}</Button>
  </div>;
}

/** Header of a resource detail view rendered inside a page (back link above the title, actions right). */
export function NetDetailHeader({ back, title, meta, actions, description }: {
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
        <h2 className="m-0 min-w-0 truncate text-lg font-semibold text-kumo-default">{title}</h2>
        {meta}
      </div>
      {description && <div className="mt-1 text-sm text-kumo-subtle">{description}</div>}
    </div>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </div>;
}

/** Message of a failed request for a toast description (the server forwards Cloudflare's message). */
export function errorDetail(error: unknown): string | undefined {
  if (error instanceof ApiError) return error.detail;
  return error instanceof Error ? error.message : undefined;
}

export function notifyError(title: string, error: unknown) {
  notify.error(title, errorDetail(error));
}

/** Toast for the DNS side effect of a public hostname change. */
export function useDnsOutcomeToast() {
  const { t } = useTranslation();
  return (outcome: DnsRouteOutcome | null | undefined) => {
    if (!outcome) return;
    const values = { hostname: outcome.hostname, zone: outcome.zoneName, previous: outcome.previousContent ?? '' };
    switch (outcome.status) {
      case 'created': notify.success(t('net_dnsCreated', values)); break;
      case 'updated': notify.success(t('net_dnsUpdated', values)); break;
      case 'deleted': notify.success(t('net_dnsDeleted', values)); break;
      case 'unchanged': notify.info(t('net_dnsUnchanged', values)); break;
      case 'skipped': notify.info(t('net_dnsSkipped', values), outcome.message); break;
      case 'conflict': notify.warning(t('net_dnsConflict', values), outcome.message); break;
      default: notify.error(t('net_dnsFailed', values), outcome.message);
    }
  };
}
