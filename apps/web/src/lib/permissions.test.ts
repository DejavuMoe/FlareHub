import { describe, expect, test } from 'bun:test';
import { BUILTIN_ROLE_IDS, BUILTIN_ROLES, type Capability, type ScopeType } from '@flarehub/shared';
import type { Principal } from './api';
import { can, grantingRoles, missing, rolesAt } from './permissions';

const role = (id: string) => BUILTIN_ROLES.find((item) => item.id === id)!;

function user(bindings: Array<[roleId: string, scopeType: ScopeType, scopeId: string | null]>, isOwner = false): Principal {
  return {
    userId: 'u1', email: 'u@example.com', displayName: 'U', isOwner, totpEnabled: false,
    bindings: bindings.map(([roleId, scopeType, scopeId]) => ({
      roleId, scopeType, scopeId, roleName: role(roleId).name, capabilities: [...role(roleId).capabilities] as Capability[],
    })),
  };
}

const ZONE_A = { accountId: 'acc-1', zoneId: 'zone-a' };
const ZONE_B = { accountId: 'acc-1', zoneId: 'zone-b' };
const ZONE_C = { accountId: 'acc-2', zoneId: 'zone-c' };

describe('can', () => {
  test('a zone-scoped operator writes DNS on that zone only', () => {
    const operator = user([[BUILTIN_ROLE_IDS.VIEWER, 'global', null], [BUILTIN_ROLE_IDS.OPERATOR, 'zone', 'zone-a']]);
    expect(can(operator, 'dns:write', ZONE_A)).toBe(true);
    expect(can(operator, 'dns:write', ZONE_B)).toBe(false);
    expect(can(operator, 'asset:read', ZONE_B)).toBe(true);
    // Without a target (navigation) the binding counts.
    expect(can(operator, 'dns:write')).toBe(true);
  });

  test('an account binding reaches the account and its zones, not other accounts', () => {
    const operator = user([[BUILTIN_ROLE_IDS.OPERATOR, 'account', 'acc-1']]);
    expect(can(operator, 'ssl:write', ZONE_A)).toBe(true);
    expect(can(operator, 'ssl:write', ZONE_B)).toBe(true);
    expect(can(operator, 'ssl:write', ZONE_C)).toBe(false);
    expect(can(operator, 'ssl:write', { accountId: 'acc-1' })).toBe(true);
  });

  test('a zone binding never reaches account-level products', () => {
    const admin = user([[BUILTIN_ROLE_IDS.ADMIN, 'zone', 'zone-a']]);
    expect(can(admin, 'platform:write', { accountId: 'acc-1' })).toBe(false);
    expect(can(admin, 'zone:manage', ZONE_A)).toBe(true);
  });

  test('users and credentials need a global binding', () => {
    const scopedAdmin = user([[BUILTIN_ROLE_IDS.ADMIN, 'account', 'acc-1']]);
    expect(can(scopedAdmin, 'system:admin')).toBe(false);
    expect(can(scopedAdmin, 'credential:manage', { accountId: 'acc-1' })).toBe(false);
    expect(can(user([[BUILTIN_ROLE_IDS.ADMIN, 'global', null]]), 'system:admin')).toBe(true);
  });

  test('the owner can do everything, a viewer nothing that writes', () => {
    expect(can(user([], true), 'zone:manage', ZONE_C)).toBe(true);
    const viewer = user([[BUILTIN_ROLE_IDS.VIEWER, 'global', null]]);
    expect(missing(viewer, ['asset:read', 'dns:write', 'cache:purge'], ZONE_A)).toEqual(['dns:write', 'cache:purge']);
  });
});

describe('explaining a missing permission', () => {
  test('roles on the target leave out bindings scoped elsewhere', () => {
    const mixed = user([
      [BUILTIN_ROLE_IDS.VIEWER, 'global', null],
      [BUILTIN_ROLE_IDS.OPERATOR, 'zone', 'zone-a'],
      [BUILTIN_ROLE_IDS.ADMIN, 'account', 'acc-2'],
    ]);
    expect(rolesAt(mixed, ZONE_B).map((item) => item.roleId)).toEqual([BUILTIN_ROLE_IDS.VIEWER]);
    expect(rolesAt(mixed, ZONE_A).map((item) => item.roleId)).toEqual([BUILTIN_ROLE_IDS.VIEWER, BUILTIN_ROLE_IDS.OPERATOR]);
    expect(rolesAt(mixed).length).toBe(3);
  });

  test('granting roles are the built-in roles below owner, weakest first', () => {
    expect(grantingRoles(['dns:write'])).toEqual([BUILTIN_ROLE_IDS.OPERATOR, BUILTIN_ROLE_IDS.ADMIN]);
    expect(grantingRoles(['platform:write'])).toEqual([BUILTIN_ROLE_IDS.ADMIN]);
    expect(grantingRoles(['dns:write', 'bulk:execute'])).toEqual([BUILTIN_ROLE_IDS.OPERATOR, BUILTIN_ROLE_IDS.ADMIN]);
  });
});
