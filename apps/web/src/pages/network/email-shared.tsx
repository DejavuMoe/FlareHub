/** Helpers shared by the Email Routing tabs. */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { DotBadge } from '../../components/network-ui';
import type { Zone } from '../../lib/api';
import {
  netApi, netKeys, type EmailAddress, type EmailRule, type EmailRuleAction, type EmailSettings,
} from '../../lib/api-network';
import { can } from '../../lib/permissions';
import { usePrincipal } from '../auth';

export type EmailView = 'overview' | 'rules' | 'addresses' | 'sending' | 'suppressions';
export const EMAIL_VIEWS: EmailView[] = ['overview', 'rules', 'addresses', 'sending', 'suppressions'];

export function useEmailRouting(zone: Zone) {
  return useQuery({ queryKey: netKeys.email(zone.cfZoneId), queryFn: ({ signal }) => netApi.emailRouting(zone.cfZoneId, signal) });
}

/** Destination addresses of the account; not asked for when the user's roles reach only some of its zones. */
export function useEmailAddresses(accountId: string) {
  const readable = can(usePrincipal(), 'asset:read', { accountId });
  return useQuery({
    queryKey: netKeys.addresses(accountId),
    queryFn: ({ signal }) => netApi.emailAddresses(accountId, signal),
    retry: 1,
    enabled: readable,
  });
}

/** The address list cannot be shown: it failed, or it was not asked for (no role on the account). */
export function addressesUnavailable(query: ReturnType<typeof useEmailAddresses>) {
  return query.isError || (query.isPending && query.fetchStatus === 'idle');
}

export function useCatchAll(zone: Zone) {
  return useQuery({ queryKey: netKeys.catchAll(zone.cfZoneId), queryFn: ({ signal }) => netApi.catchAll(zone.cfZoneId, signal) });
}

/** Verified destination addresses (the only ones a forward action can use). */
export function verifiedAddresses(addresses: EmailAddress[] | undefined) {
  return (addresses ?? []).filter((address) => Boolean(address.verified)).map((address) => address.email).sort();
}

const statusVariants = {
  ready: 'success', unconfigured: 'neutral', misconfigured: 'error', 'misconfigured/locked': 'error', unlocked: 'warning', disabled: 'neutral',
} as const;

/** Email Routing state of a zone: enabled flag + DNS configuration status. */
export function EmailStatusBadge({ settings }: { settings: EmailSettings | undefined }) {
  const { t } = useTranslation();
  if (!settings) return <span className="fh-skeleton inline-block h-5 w-20 align-middle" />;
  const key = settings.enabled === false ? 'disabled' : (settings.status ?? 'unconfigured').toLowerCase();
  const variant = statusVariants[key as keyof typeof statusVariants] ?? 'neutral';
  return <DotBadge variant={variant}>{t(`net_emailStatus_${key.replace('/', '_')}`, { defaultValue: settings.status ?? key })}</DotBadge>;
}

/** Literal `to` address of a rule (custom address), or null for catch-all / compound matchers. */
export function ruleAddress(rule: EmailRule): string | null {
  const matcher = rule.matchers.find((item) => item.type === 'literal' && item.field === 'to');
  return matcher?.value ?? null;
}

export function isCatchAllRule(rule: EmailRule) {
  return rule.matchers.length > 0 && rule.matchers.every((matcher) => matcher.type === 'all');
}

/** A rule the editor can round-trip: one `to` literal and one forward / worker / drop action. */
export function isSimpleRule(rule: EmailRule) {
  const [matcher] = rule.matchers;
  const [action] = rule.actions;
  if (!matcher || !action || rule.matchers.length !== 1 || rule.actions.length !== 1) return false;
  return matcher.type === 'literal' && matcher.field === 'to'
    && (action.type === 'drop' || ((action.type === 'forward' || action.type === 'worker') && action.value.length > 0));
}

export function isWranglerManaged(source: string | null | undefined) {
  return (source ?? '').toLowerCase() === 'wrangler';
}

const actionVariants = { forward: 'info', worker: 'purple', drop: 'neutral' } as const;

export function ActionBadge({ action }: { action: EmailRuleAction | undefined }) {
  const { t } = useTranslation();
  if (!action?.type) return <span className="text-kumo-subtle">—</span>;
  const variant = actionVariants[action.type as keyof typeof actionVariants] ?? 'neutral';
  return <DotBadge variant={variant}>{t(`net_emailAction_${action.type}`, { defaultValue: action.type })}</DotBadge>;
}

/** Destination column text: addresses, Worker name or nothing (drop). */
export function actionTarget(actions: EmailRuleAction[]): string | null {
  const values = actions.flatMap((action) => (action.type === 'drop' ? [] : action.value));
  return values.length ? values.join(', ') : null;
}
