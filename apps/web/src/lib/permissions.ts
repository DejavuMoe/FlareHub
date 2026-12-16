import { BUILTIN_ROLE_IDS, BUILTIN_ROLES, GLOBAL_ONLY_CAPABILITIES, type Capability } from '@flarehub/shared';
import type { Principal } from './api';

/** The account or zone a page works on (Cloudflare ids). A binding scoped elsewhere grants nothing there. */
export interface ScopeTarget {
  accountId?: string;
  zoneId?: string;
}

type Binding = Principal['bindings'][number];

/** Whether a binding's scope reaches the target, whatever its capabilities. Without a target every binding does. */
function reaches(binding: Binding, target: ScopeTarget | undefined) {
  if (binding.scopeType === 'global' || !target) return true;
  if (binding.scopeType === 'account') return Boolean(target.accountId) && binding.scopeId === target.accountId;
  return Boolean(target.zoneId) && binding.scopeId === target.zoneId;
}

/**
 * Whether the user holds a capability on the target. Mirrors the server (`hasCapability` in auth/rbac.ts), so a
 * button shown here is one the server accepts:
 * - the owner and global bindings reach everything;
 * - system-wide capabilities (users, credentials) come only from global bindings;
 * - an account binding reaches that account and its zones, a zone binding only that zone;
 * - with no target (navigation, "can they do this anywhere"), any binding that may hold the capability counts.
 */
export function can(user: Principal, capability: Capability, target?: ScopeTarget): boolean {
  if (user.isOwner) return true;
  return user.bindings.some((binding) => binding.capabilities.includes(capability)
    && (binding.scopeType === 'global' || (!GLOBAL_ONLY_CAPABILITIES.has(capability) && reaches(binding, target))));
}

/** The capabilities of `required` the user lacks on the target, in the order given. */
export function missing(user: Principal, required: readonly Capability[], target?: ScopeTarget): Capability[] {
  return required.filter((capability) => !can(user, capability, target));
}

/** The roles the user holds on the target (one entry per role, in binding order), to say what they can do there. */
export function rolesAt(user: Principal, target?: ScopeTarget): Array<{ roleId: string; roleName: string }> {
  const seen = new Map<string, string>();
  for (const binding of user.bindings) {
    if (reaches(binding, target) && !seen.has(binding.roleId)) seen.set(binding.roleId, binding.roleName);
  }
  return [...seen].map(([roleId, roleName]) => ({ roleId, roleName }));
}

/** Built-in roles below Owner that grant every capability in `required`, weakest first. */
export function grantingRoles(required: readonly Capability[]): string[] {
  return BUILTIN_ROLES
    .filter((role) => role.id !== BUILTIN_ROLE_IDS.OWNER && required.every((capability) => role.capabilities.includes(capability)))
    .sort((a, b) => a.capabilities.length - b.capabilities.length)
    .map((role) => role.id);
}
