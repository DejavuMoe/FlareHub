import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, accountsQuery, zonesQuery, type Account, type Zone } from '../lib/api';
import { ErrorNotice, Select } from './ui';

/**
 * Account selector for account-level V2 products. Picks the first visible account when the
 * current value is missing or no longer visible, so deep links and fresh visits both work.
 */
export function AccountPicker({ value, onChange }: { value: string | undefined; onChange: (accountId: string) => void }) {
  const { t } = useTranslation();
  const accounts = useQuery(accountsQuery);
  const list: Account[] = accounts.data?.accounts ?? [];
  const valid = list.some((account) => account.cfAccountId === value);
  const first = list[0]?.cfAccountId;

  useEffect(() => {
    if (accounts.isSuccess && !valid && first) onChange(first);
  }, [accounts.isSuccess, valid, first, onChange]);

  if (accounts.isError) return <ErrorNotice error={accounts.error} retry={() => void accounts.refetch()} />;
  if (accounts.isSuccess && !list.length) return <Banner variant="alert" size="sm" description={t('noAccounts')} />;
  return <div className="w-full max-w-sm">
    <Select label={t('account')} value={valid ? value : ''} disabled={!list.length} onChange={(event) => onChange(event.target.value)}>
      {!valid && <option value="" disabled>{accounts.isPending ? t('loading') : t('choose')}</option>}
      {list.map((account) => <option key={account.cfAccountId} value={account.cfAccountId}>{account.name}</option>)}
    </Select>
  </div>;
}

/** Zone selector for zone-level V2 features (Email Routing). */
export function ZonePicker({ value, onChange, accountId }: {
  value: string | undefined;
  onChange: (zone: Zone) => void;
  /** Restrict to one account's zones. */
  accountId?: string;
}) {
  const { t } = useTranslation();
  const zones = useQuery(zonesQuery);
  const list = (zones.data?.zones ?? []).filter((zone) => !accountId || zone.cfAccountId === accountId);
  const current = list.find((zone) => zone.cfZoneId === value);
  const fallback = current ? undefined : list[0];

  useEffect(() => {
    if (zones.isSuccess && fallback) onChange(fallback);
  }, [zones.isSuccess, fallback?.cfZoneId]);

  if (zones.isError) return <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />;
  if (zones.isSuccess && !list.length) return <Banner variant="alert" size="sm" description={t('noZonesAvailable')} />;
  return <div className="w-full max-w-sm">
    <Select label={t('zone')} value={current ? current.cfZoneId : ''} disabled={!list.length}
      onChange={(event) => {
        const next = list.find((zone) => zone.cfZoneId === event.target.value);
        if (next) onChange(next);
      }}>
      {!current && <option value="" disabled>{zones.isPending ? t('loading') : t('choose')}</option>}
      {list.map((zone) => <option key={zone.cfZoneId} value={zone.cfZoneId}>
        {zone.name}{zone.accountName ? ` · ${zone.accountName}` : ''}
      </option>)}
    </Select>
  </div>;
}

/** Cloudflare ISO timestamps (Workers, Pages, Tunnels …) in the UI locale. */
export function IsoDate({ value }: { value: string | null | undefined }) {
  const { i18n } = useTranslation();
  if (!value) return <span className="text-kumo-subtle">—</span>;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return <span className="text-kumo-subtle">{value}</span>;
  return <time dateTime={date.toISOString()} className="whitespace-nowrap text-kumo-subtle">
    {date.toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' })}
  </time>;
}

const toneVariants: Record<string, BadgeVariant> = {
  // Pages deployment stages
  success: 'success', failure: 'error', active: 'info', idle: 'secondary', canceled: 'neutral', skipped: 'neutral',
  // Tunnels
  healthy: 'success', degraded: 'warning', down: 'error', inactive: 'neutral',
  // Drift
  clean: 'success', drifted: 'warning', error: 'error', never: 'secondary',
  // Email Routing / R2 domains
  ready: 'success', enabled: 'success', disabled: 'neutral', pending: 'warning', unconfigured: 'neutral', misconfigured: 'error',
  verified: 'success', unverified: 'warning', initializing: 'info',
};

/** Status badge for Cloudflare product states; unknown values show verbatim. */
export function ToneBadge({ value, prefix = 'v2st_' }: { value: string | null | undefined; prefix?: string }) {
  const { t } = useTranslation();
  if (!value) return <span className="text-kumo-subtle">—</span>;
  const key = value.toLowerCase();
  return <Badge appearance="dot" variant={toneVariants[key] ?? 'neutral'}>{t(prefix + key, { defaultValue: value })}</Badge>;
}

/** 422 validation issues (tunnel ingress, …) sent by the server as `issues: string[]`. */
export function IssueList({ error }: { error: unknown }) {
  if (!(error instanceof ApiError)) return null;
  const issues = error.details.issues;
  if (!Array.isArray(issues) || !issues.length) return null;
  return <ul className="list-disc space-y-0.5 pl-5 text-xs text-kumo-danger">
    {issues.filter((issue): issue is string => typeof issue === 'string').map((issue) => <li key={issue}>{issue}</li>)}
  </ul>;
}
