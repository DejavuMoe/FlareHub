import { eq } from 'drizzle-orm';
import type { Capability, ScopeType } from '@flarehub/shared';
import { db } from '../db';
import { roles, userRoleBindings, users } from '../db/schema';

export interface ResolvedBinding {
  roleId: string;
  roleName: string;
  scopeType: ScopeType;
  scopeId: string | null;
  capabilities: Set<Capability>;
}

export interface AuthPrincipal {
  userId: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  totpEnabled: boolean;
  bindings: ResolvedBinding[];
}

export async function loadPrincipal(userId: string): Promise<AuthPrincipal | null> {
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!user || user.status !== 'active') return null;

  const bindingRows = await db
    .select({
      roleId: userRoleBindings.roleId,
      scopeType: userRoleBindings.scopeType,
      scopeId: userRoleBindings.scopeId,
      roleName: roles.name,
      capabilitiesJson: roles.capabilitiesJson,
    })
    .from(userRoleBindings)
    .innerJoin(roles, eq(userRoleBindings.roleId, roles.id))
    .where(eq(userRoleBindings.userId, userId));

  const bindings: ResolvedBinding[] = bindingRows.map((row) => ({
    roleId: row.roleId,
    roleName: row.roleName,
    scopeType: row.scopeType as ScopeType,
    scopeId: row.scopeId,
    capabilities: new Set(JSON.parse(row.capabilitiesJson) as Capability[]),
  }));

  return {
    userId: user.id,
    email: user.email,
    displayName: user.displayName,
    isOwner: user.isOwner,
    totpEnabled: user.totpEnabled,
    bindings,
  };
}

/**
 * System-wide capabilities that only make sense globally: a binding scoped to an account or
 * zone never grants them (otherwise a zone-scoped Admin could manage users or credentials).
 */
export const GLOBAL_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'system:admin',
  'credential:manage',
]);

/**
 * Evaluates whether a principal holds a capability within an optional account/zone scope.
 */
export function hasCapability(
  principal: AuthPrincipal,
  capability: Capability,
  target?: { cfAccountId?: string; cfZoneId?: string }
): boolean {
  if (principal.isOwner) return true;

  for (const b of principal.bindings) {
    if (!b.capabilities.has(capability)) continue;

    if (b.scopeType === 'global') return true;
    if (GLOBAL_ONLY_CAPABILITIES.has(capability)) continue;
    if (!target) {
      // Capability check without a specific resource (e.g. listing allowed items)
      return true;
    }
    if (b.scopeType === 'account' && target.cfAccountId && b.scopeId === target.cfAccountId) {
      return true;
    }
    if (b.scopeType === 'zone' && target.cfZoneId && b.scopeId === target.cfZoneId) {
      return true;
    }
  }

  return false;
}

export function serializePrincipal(principal: AuthPrincipal) {
  return {
    userId: principal.userId,
    email: principal.email,
    displayName: principal.displayName,
    isOwner: principal.isOwner,
    totpEnabled: principal.totpEnabled,
    bindings: principal.bindings.map((b) => ({
      roleId: b.roleId,
      roleName: b.roleName,
      scopeType: b.scopeType,
      scopeId: b.scopeId,
      capabilities: Array.from(b.capabilities),
    })),
  };
}
