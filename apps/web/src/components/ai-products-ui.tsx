import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { ProhibitIcon, type Icon } from '@phosphor-icons/react';
import type { AiProductUnavailable, WorkflowInstanceStatus } from '@flarehub/shared';
import { useTranslation } from 'react-i18next';
import { EmptyState } from './layout';

/** Shared pieces of the Workflows, Workers AI and AI Gateway pages. */

const STATUS_VARIANTS: Record<WorkflowInstanceStatus, BadgeVariant> = {
  complete: 'success', running: 'info', waiting: 'info', queued: 'secondary', paused: 'warning', waitingForPause: 'warning',
  rollingBack: 'warning', errored: 'error', terminated: 'neutral',
};

export function InstanceStatusBadge({ status }: { status: WorkflowInstanceStatus }) {
  const { t } = useTranslation();
  return <Badge appearance="dot" variant={STATUS_VARIANTS[status] ?? 'neutral'}>{t('wf_status_' + status)}</Badge>;
}

/** The product cannot be used on this account: a calm state with what to do, not an error. */
export function ProductUnavailable({ product, refusal, icon = ProhibitIcon }: { product: string; refusal: AiProductUnavailable; icon?: Icon }) {
  const { t } = useTranslation();
  return <div className="panel">
    <EmptyState icon={icon} title={t(refusal.reason === 'permission' ? 'aip_noPermission' : 'aip_unavailable', { product })}
      description={<span className="grid gap-2">
        <span>{t(refusal.reason === 'permission' ? 'aip_noPermissionHint' : 'aip_unavailableHint', { product })}</span>
        <span className="font-mono text-xs text-kumo-subtle">{refusal.message}</span>
      </span>} />
  </div>;
}

/** "850 ms", "12 s", "3 min 4 s", "2 h 5 min", "3 d 4 h". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** Milliseconds between two ISO times; up to now when the end is open. */
export function span(start: string | null | undefined, end: string | null | undefined): number | null {
  if (!start) return null;
  const from = Date.parse(start);
  const to = end ? Date.parse(end) : Date.now();
  return Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, to - from) : null;
}

/** Pretty JSON of a value that may itself be JSON text. */
export function prettyJson(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2) ?? 'null';
}
