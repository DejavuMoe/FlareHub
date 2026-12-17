import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { accountsQuery, findZoneByCfId, zonesQuery, type Account } from './api';
import { readUserItem, writeUserItem } from './user-storage';

/** Pages that work on one account at a time. Links to them carry `?account=`, so the account follows the person. */
export const ACCOUNT_PAGES: readonly string[] = ['/workers', '/pages', '/kv', '/d1', '/r2', '/queues', '/tunnels', '/devices', '/lists', '/bulk-redirects', '/account-waf', '/web-analytics', '/api-tokens', '/members', '/billing', '/turnstile', '/logpush', '/registrar', '/alerts', '/workflows', '/ai-models', '/ai-gateway', '/hyperdrive', '/vectorize', '/secrets-store', '/access', '/images', '/stream', '/gateway'];
export const isAccountPage = (pathname: string) => ACCOUNT_PAGES.includes(pathname);

const KEY = 'account';

/** The account last chosen anywhere (an account page, the zones list filter), per signed-in user. */
export const rememberedAccount = () => readUserItem(KEY) ?? undefined;
export const rememberAccount = (accountId: string) => writeUserItem(KEY, accountId);

/**
 * Resolves the account an account-level page works on: the `account` search param when it is visible to the
 * user, else the last account chosen, else the first account. No navigation happens on mount, so the page renders
 * once with a stable account.
 */
export function useAccountSelection(requested: string | undefined) {
  const accounts = useQuery(accountsQuery);
  const list: Account[] = accounts.data?.accounts ?? [];
  const has = (id: string | undefined) => Boolean(id && list.some((account) => account.cfAccountId === id));
  const remembered = rememberedAccount();
  const accountId = has(requested) ? requested : has(remembered) ? remembered : list[0]?.cfAccountId;
  return { accounts, list, accountId, account: list.find((item) => item.cfAccountId === accountId) };
}

/** The zone open in the zone workbench (`/zones/:zoneId`), if any. */
export function useOpenZone() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const match = /^\/zones\/([^/]+)/.exec(pathname);
  const zones = useQuery({ ...zonesQuery, enabled: Boolean(match) });
  const zoneId = match ? decodeURIComponent(match[1]!) : undefined;
  return { zoneId, zone: zoneId ? findZoneByCfId(zones.data?.zones, zoneId) : undefined };
}

/**
 * The account the person is working in, wherever they are: an account page's account, the account the zones list
 * is filtered to, the open zone's account; elsewhere the last account chosen. Links to account pages carry it, so
 * moving from a zone to Workers, or from Workers to KV, stays in one account.
 */
export function useContextAccount(): string | undefined {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const requested = useRouterState({
    select: (state) => {
      const value = (state.location.search as { account?: unknown }).account;
      return typeof value === 'string' && value ? value : undefined;
    },
  });
  const { accountId } = useAccountSelection(isAccountPage(pathname) || pathname === '/' ? requested : undefined);
  const { zone } = useOpenZone();
  if (zone) return zone.cfAccountId;
  return accountId;
}

/** Search params for a link to `to`: the context account for account pages, nothing otherwise. */
export const accountSearch = (to: string, accountId: string | undefined): Record<string, string> =>
  isAccountPage(to) && accountId ? { account: accountId } : {};
