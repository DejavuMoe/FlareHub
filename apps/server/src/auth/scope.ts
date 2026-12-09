import type { Capability } from '@flarehub/shared';
import { hasCapability, type AuthPrincipal } from './rbac';

/** True when the principal may access a specific zone (via global, account or zone scope). */
export function canAccessZone(
  principal: AuthPrincipal,
  zone: { cfAccountId: string; cfZoneId: string },
  capability: Capability = 'asset:read'
): boolean {
  return hasCapability(principal, capability, { cfAccountId: zone.cfAccountId, cfZoneId: zone.cfZoneId });
}

/**
 * True when the principal may see an account: either a global/account-scoped binding covers
 * it, or at least one of its zones is visible (zone-scoped users still see the parent account).
 */
export function canAccessAccount(
  principal: AuthPrincipal,
  cfAccountId: string,
  visibleZoneAccountIds: ReadonlySet<string>,
  capability: Capability = 'asset:read'
): boolean {
  return (
    hasCapability(principal, capability, { cfAccountId }) ||
    visibleZoneAccountIds.has(cfAccountId)
  );
}

/** The set of resources a principal may read with a capability, for SQL-side filtering. */
export type ScopeFilter =
  | { all: true }
  | {
      all: false;
      /** Accounts granted by account-scoped bindings. */
      accountIds: string[];
      /** Zones granted by zone-scoped bindings. */
      zoneIds: string[];
    };

export function resolveScopeFilter(principal: AuthPrincipal, capability: Capability = 'asset:read'): ScopeFilter {
  if (principal.isOwner) return { all: true };
  const accountIds = new Set<string>();
  const zoneIds = new Set<string>();
  for (const b of principal.bindings) {
    if (!b.capabilities.has(capability)) continue;
    if (b.scopeType === 'global') return { all: true };
    if (!b.scopeId) continue;
    if (b.scopeType === 'account') accountIds.add(b.scopeId);
    else if (b.scopeType === 'zone') zoneIds.add(b.scopeId);
  }
  return { all: false, accountIds: [...accountIds], zoneIds: [...zoneIds] };
}
