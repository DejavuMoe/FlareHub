import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { useQuery } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { BuildingsIcon } from '@phosphor-icons/react';
import type { Capability } from '@flarehub/shared';
import { NoAccess, PermissionScope, ReadOnlyHint } from './access';
import { can, missing } from '../lib/permissions';
import { usePrincipal } from '../pages/auth';
import { EmptyState, PageHeader, SkeletonBlock } from './layout';
import { useTranslation } from 'react-i18next';
import { ApiError, accountsQuery, zonesQuery, type Account, type Zone } from '../lib/api';
import { readUserItem, writeUserItem } from '../lib/user-storage';
import { ErrorNotice, Select } from './ui';

const ACCOUNT_KEY = 'account';

const storedAccount = () => readUserItem(ACCOUNT_KEY) ?? undefined;

/**
 * Resolves the account an account-level page works on: the `account` search param when it is visible to the
 * user, else the last account used on any account-level page, else the first account. No navigation happens
 * on mount, so the page renders once with a stable account.
 */
export function useAccountSelection(requested: string | undefined) {
  const accounts = useQuery(accountsQuery);
  const list: Account[] = accounts.data?.accounts ?? [];
  const has = (id: string | undefined) => Boolean(id && list.some((account) => account.cfAccountId === id));
  const remembered = storedAccount();
  const accountId = has(requested) ? requested : has(remembered) ? remembered : list[0]?.cfAccountId;
  return { accounts, list, accountId, account: list.find((item) => item.cfAccountId === accountId) };
}

/**
 * Account switcher for page headers. Default-size like the header buttons next to it, so the row has one
 * height. Remembers the choice across account-level pages.
 */
export function AccountSwitcher({ value, onChange, list, disabled }: {
  value: string | undefined;
  onChange: (accountId: string) => void;
  list: Account[];
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return <Select aria-label={t('account')} className="w-56 max-w-full" value={value ?? ''} disabled={disabled || !list.length}
    placeholder={t('chooseAccount')}
    onChange={(next) => {
      writeUserItem(ACCOUNT_KEY, next);
      onChange(next);
    }}
    options={list.map((account) => ({ value: account.cfAccountId, label: account.name }))} />;
}

/**
 * Page frame for account-level products (Workers, Pages, KV, D1, R2, Tunnels): header with the account
 * switcher on the right and the body rendered for the resolved account (re-mounted when it changes).
 * Permission checks inside (`useCan`) count only bindings that reach that account.
 */
export function AccountPage({ title, description, account, onAccount, needs, actions, children }: {
  title: string;
  description?: ReactNode;
  account: string | undefined;
  onAccount: (accountId: string) => void;
  /** Permissions the page changes things with; the header marks it read-only when the user lacks them here. */
  needs: readonly Capability[];
  /**
   * The page's primary "Create …" button, right of the switcher; hidden while an empty state offers it.
   * `allowed`: the user holds every permission in `needs` on this account.
   */
  actions?: (accountId: string, allowed: boolean) => ReactNode;
  children: (accountId: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const { accounts, list, accountId } = useAccountSelection(account);
  const user = usePrincipal();
  // A role on some of the account's zones shows the account here but does not reach its own resources.
  const readable = !accountId || can(user, 'asset:read', { accountId });
  const allowed = readable && missing(user, needs, { accountId }).length === 0;
  return <PermissionScope accountId={accountId}>
    <PageHeader title={title} description={description} primaryAction={accountId && actions?.(accountId, allowed)}
      meta={accountId && readable && <ReadOnlyHint needs={needs} />}
      actions={<AccountSwitcher value={accountId} list={list} onChange={onAccount} />} />
    {accounts.isPending ? <SkeletonBlock className="h-64 rounded-xl" />
      : accounts.isError ? <ErrorNotice error={accounts.error} retry={() => void accounts.refetch()} />
        : !accountId ? <div className="panel"><EmptyState icon={BuildingsIcon} title={t('noAccounts')} description={t('noAccountsHint')} /></div>
          : !readable ? <NoAccess needs="asset:read" note={t('acc_accountScopeNote')} />
            : <div key={accountId} className="grid min-w-0 gap-4">{children(accountId)}</div>}
  </PermissionScope>;
}

/** Account selector form field (dialogs). */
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
  return <Select label={t('account')} value={valid && value ? value : ''} disabled={!list.length} onChange={onChange}
    placeholder={accounts.isPending ? t('loading') : t('choose')}
    options={list.map((account) => ({ value: account.cfAccountId, label: account.name }))} />;
}

/**
 * Zone selector. `compact` renders the page-header variant (no label, fixed width); otherwise a labelled form field.
 * Falls back to the first visible zone when the value is missing.
 */
export function ZonePicker({ value, onChange, accountId, compact }: {
  value: string | undefined;
  onChange: (zone: Zone) => void;
  /** Restrict to one account's zones. */
  accountId?: string;
  compact?: boolean;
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
  const options = list.map((zone) => ({ value: zone.cfZoneId, label: zone.name + (zone.accountName && !compact ? ` · ${zone.accountName}` : '') }));
  const change = (id: string) => {
    const next = list.find((zone) => zone.cfZoneId === id);
    if (next) onChange(next);
  };
  return compact
    ? <Select aria-label={t('zone')} className="w-56 max-w-full" value={current ? current.cfZoneId : ''} disabled={!list.length}
      placeholder={zones.isPending ? t('loading') : t('choose')} onChange={change} options={options} />
    : <Select label={t('zone')} value={current ? current.cfZoneId : ''} disabled={!list.length}
      placeholder={zones.isPending ? t('loading') : t('choose')} onChange={change} options={options} />;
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
