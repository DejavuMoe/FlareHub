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
