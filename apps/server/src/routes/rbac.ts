import { Hono } from 'hono';
import { and, count, eq, inArray, isNotNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  BUILTIN_ROLE_IDS,
  CreateRoleSchema,
  CreateUserSchema,
  UpdateUserBindingsSchema,
  UpdateUserStatusSchema,
  type Capability,
  type RoleView,
  type ScopeType,
  type SsoIdentityView,
  type SsoProvider,
  type UserStatus,
  type UserView,
} from '@flarehub/shared';
import { db, sqlite } from '../db';
import { roles, userRoleBindings, userSsoIdentities, users } from '../db/schema';
import { recordAudit } from '../audit/logger';
import { requireAuth, requireCapability, revokeUserSessions } from '../auth/session';
import { clientIp, jsonBody, type AppEnv } from '../lib/http';
import { hashPassword, normalizeEmail } from '../auth/password';

type BindingInput = z.infer<typeof UpdateUserBindingsSchema>['bindings'][number];

function serializeRole(r: typeof roles.$inferSelect, userCount = 0): RoleView {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    isBuiltin: r.isBuiltin,
    capabilities: JSON.parse(r.capabilitiesJson) as Capability[],
    userCount,
    createdAt: r.createdAt,
  };
}

/**
 * Validates role bindings: roles must exist, the Owner role cannot be granted, and
 * account/zone scopes need an id while global scope must not carry one.
 */
function validateBindings(bindings: BindingInput[]): { error: string } | { normalized: BindingInput[] } {
  const roleIds = [...new Set(bindings.map((b) => b.roleId))];
  const found = new Set(
    db.select({ id: roles.id }).from(roles).where(inArray(roles.id, roleIds)).all().map((r) => r.id)
  );
  const normalized: BindingInput[] = [];
  const seen = new Set<string>();
  for (const b of bindings) {
    if (!found.has(b.roleId)) return { error: `Unknown role '${b.roleId}'` };
    if (b.roleId === BUILTIN_ROLE_IDS.OWNER) return { error: 'The Owner role cannot be assigned' };
    const scopeId = b.scopeId?.trim() || null;
    if (b.scopeType === 'global' && scopeId) return { error: 'Global bindings must not have a scopeId' };
    if (b.scopeType !== 'global' && !scopeId) return { error: `${b.scopeType} bindings require a scopeId` };
    const key = `${b.roleId}|${b.scopeType}|${scopeId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ roleId: b.roleId, scopeType: b.scopeType, scopeId });
  }
  return { normalized };
}

/** `managed` maps a role id to the provider that keeps the user's global binding of that role in step. */
function insertBindings(userId: string, bindings: BindingInput[], now: number, managed = new Map<string, string>()): void {
  for (const b of bindings) {
    db.insert(userRoleBindings)
      .values({
        id: randomUUID(),
        userId,
        roleId: b.roleId,
        scopeType: b.scopeType,
        scopeId: b.scopeId ?? null,
        createdAt: now,
        managedBy: b.scopeType === 'global' ? managed.get(b.roleId) ?? null : null,
      })
      .run();
  }
}

function listUsersWithBindings() {
  const userRows = db.select().from(users).orderBy(users.createdAt).all();
  const bindingRows = db
    .select({
      id: userRoleBindings.id,
      userId: userRoleBindings.userId,
      roleId: userRoleBindings.roleId,
      roleName: roles.name,
      scopeType: userRoleBindings.scopeType,
      scopeId: userRoleBindings.scopeId,
      managedBy: userRoleBindings.managedBy,
    })
    .from(userRoleBindings)
    .innerJoin(roles, eq(userRoleBindings.roleId, roles.id))
    .all();
  const byUser = new Map<string, typeof bindingRows>();
  for (const b of bindingRows) {
    const list = byUser.get(b.userId) ?? [];
    list.push(b);
    byUser.set(b.userId, list);
  }
  const identities = new Map<string, SsoIdentityView[]>();
  for (const row of db.select().from(userSsoIdentities).orderBy(userSsoIdentities.createdAt).all()) {
    const list = identities.get(row.userId) ?? [];
    list.push(serializeIdentity(row));
    identities.set(row.userId, list);
  }
  return userRows.map((u) => serializeUser(u, byUser.get(u.id) ?? [], identities.get(u.id) ?? []));
}

function serializeIdentity(row: typeof userSsoIdentities.$inferSelect): SsoIdentityView {
  return {
    id: row.id,
    provider: row.provider as SsoProvider,
    issuer: row.issuer,
    subject: row.subject,
    email: row.email,
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

function serializeUser(
  u: typeof users.$inferSelect,
  bindings: { id: string; roleId: string; roleName: string; scopeType: string; scopeId: string | null; managedBy: string | null }[],
  ssoIdentities: SsoIdentityView[] = []
): UserView {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    status: u.status as UserStatus,
    isOwner: u.isOwner,
    totpEnabled: u.totpEnabled,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    bindings: bindings.map((b) => ({
      id: b.id,
      roleId: b.roleId,
      roleName: b.roleName,
      scopeType: b.scopeType as ScopeType,
      scopeId: b.scopeId,
      ...(b.managedBy ? { managedBy: b.managedBy as SsoProvider } : {}),
    })),
    ssoIdentities,
  };
}

function getUserWithBindings(userId: string) {
  return listUsersWithBindings().find((u) => u.id === userId) ?? null;
}

export const rbacRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('system:admin'))

  // ---- Roles -----------------------------------------------------------------------------
  .get('/roles', (c) => {
    const usage = new Map(
      db
        .select({ roleId: userRoleBindings.roleId, n: count() })
        .from(userRoleBindings)
        .groupBy(userRoleBindings.roleId)
        .all()
        .map((r) => [r.roleId, r.n])
    );
    const rows = db.select().from(roles).orderBy(roles.createdAt).all();
    return c.json({ roles: rows.map((r) => serializeRole(r, usage.get(r.id) ?? 0)) });
  })

  .post('/roles', jsonBody(CreateRoleSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const name = body.name.trim();
    if (db.select({ id: roles.id }).from(roles).where(eq(roles.name, name)).get()) {
      return c.json({ error: `A role named '${name}' already exists` }, 409);
    }
    const role = {
      id: `role_${randomUUID()}`,
      name,
      description: body.description?.trim() ?? '',
      isBuiltin: false,
      capabilitiesJson: JSON.stringify([...new Set(body.capabilities)]),
      createdAt: Date.now(),
    };
    await db.insert(roles).values(role);
    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.role.create',
      targetScope: 'global',
      summary: `Role '${name}' created with ${body.capabilities.join(', ')}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ role: serializeRole(role) }, 201);
  })

  .put('/roles/:id', jsonBody(CreateRoleSchema), async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const body = c.req.valid('json');
    const role = db.select().from(roles).where(eq(roles.id, id)).get();
    if (!role) return c.json({ error: 'Role not found' }, 404);
    if (role.isBuiltin) return c.json({ error: 'Built-in roles cannot be edited' }, 403);
    const name = body.name.trim();
    const clash = db.select({ id: roles.id }).from(roles).where(eq(roles.name, name)).get();
    if (clash && clash.id !== id) return c.json({ error: `A role named '${name}' already exists` }, 409);
    const capabilities = [...new Set(body.capabilities)];
    await db
      .update(roles)
      .set({ name, description: body.description?.trim() ?? '', capabilitiesJson: JSON.stringify(capabilities) })
      .where(eq(roles.id, id));
    const before = new Set(JSON.parse(role.capabilitiesJson) as Capability[]);
    const added = capabilities.filter((cap) => !before.has(cap));
    const removed = [...before].filter((cap) => !capabilities.includes(cap));
    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.role.update',
      targetScope: 'global',
      summary: `Role '${role.name}' updated${name !== role.name ? `, renamed to '${name}'` : ''}${
        added.length ? `; added ${added.join(', ')}` : ''}${removed.length ? `; removed ${removed.join(', ')}` : ''}`,
      status: 'ok',
      ip: clientIp(c),
    });
    const usage = db.select({ n: count() }).from(userRoleBindings).where(eq(userRoleBindings.roleId, id)).get();
    const updated = db.select().from(roles).where(eq(roles.id, id)).get()!;
    return c.json({ role: serializeRole(updated, usage?.n ?? 0) });
  })

  .delete('/roles/:id', async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const role = db.select().from(roles).where(eq(roles.id, id)).get();
    if (!role) return c.json({ error: 'Role not found' }, 404);
    if (role.isBuiltin) return c.json({ error: 'Built-in roles cannot be deleted' }, 403);
    const inUse = db.select({ n: count() }).from(userRoleBindings).where(eq(userRoleBindings.roleId, id)).get();
    if ((inUse?.n ?? 0) > 0) {
      return c.json({ error: `Role is still bound to ${inUse?.n} user binding(s)` }, 409);
    }
    await db.delete(roles).where(eq(roles.id, id));
    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.role.delete',
      targetScope: 'global',
      summary: `Role '${role.name}' deleted`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true });
  })

  // ---- Users -----------------------------------------------------------------------------
  .get('/users', (c) => c.json({ users: listUsersWithBindings() }))

  .post('/users', jsonBody(CreateUserSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const email = normalizeEmail(body.email);
    if (db.select({ id: users.id }).from(users).where(eq(users.email, email)).get()) {
      return c.json({ error: 'A user with this email already exists' }, 409);
    }
    const checked = validateBindings(body.bindings);
    if ('error' in checked) return c.json({ error: checked.error }, 400);

    const passwordHash = await hashPassword(body.password);
    const userId = randomUUID();
    const now = Date.now();
    sqlite.transaction(() => {
      db.insert(users)
        .values({
          id: userId,
          email,
          displayName: body.displayName?.trim() || email.split('@')[0] || email,
          passwordHash,
          status: 'active',
          isOwner: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      insertBindings(userId, checked.normalized, now);
    })();

    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.user.create',
      targetScope: 'global',
      summary: `User ${email} created with ${checked.normalized.length} binding(s)`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ user: getUserWithBindings(userId) }, 201);
  })

  .put('/users/:id/bindings', jsonBody(UpdateUserBindingsSchema), async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const target = db.select().from(users).where(eq(users.id, id)).get();
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (target.isOwner) return c.json({ error: 'The Owner cannot be demoted or re-scoped' }, 403);

    const checked = validateBindings(c.req.valid('json').bindings);
    if ('error' in checked) return c.json({ error: checked.error }, 400);

    const now = Date.now();
    sqlite.transaction(() => {
      // A global binding single sign-on keeps in step stays the provider's while the admin keeps its role; a new or
      // changed one is the admin's own (the next synced sign-in puts the provider's role back next to it).
      const managed = new Map(
        db
          .select({ roleId: userRoleBindings.roleId, managedBy: userRoleBindings.managedBy })
          .from(userRoleBindings)
          .where(and(eq(userRoleBindings.userId, id), eq(userRoleBindings.scopeType, 'global'), isNotNull(userRoleBindings.managedBy)))
          .all()
          .map((row) => [row.roleId, row.managedBy!] as const)
      );
      db.delete(userRoleBindings).where(eq(userRoleBindings.userId, id)).run();
      insertBindings(id, checked.normalized, now, managed);
      db.update(users).set({ updatedAt: now }).where(eq(users.id, id)).run();
    })();

    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.user.bindings',
      targetScope: 'global',
      summary: `Bindings of ${target.email} replaced: ${checked.normalized
        .map((b) => `${b.roleId}@${b.scopeType}${b.scopeId ? `:${b.scopeId}` : ''}`)
        .join(', ')}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ user: getUserWithBindings(id) });
  })

  .patch('/users/:id/status', jsonBody(UpdateUserStatusSchema), async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const { status } = c.req.valid('json');
    const target = db.select().from(users).where(eq(users.id, id)).get();
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (target.isOwner) return c.json({ error: 'The Owner cannot be disabled' }, 403);
    if (target.id === principal.userId) return c.json({ error: 'You cannot change your own status' }, 400);

    await db.update(users).set({ status, updatedAt: Date.now() }).where(eq(users.id, id));
    if (status === 'disabled') await revokeUserSessions(id);

    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.user.status',
      targetScope: 'global',
      summary: `User ${target.email} set to ${status}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ user: getUserWithBindings(id) });
  })

  /**
   * Unlinks a single sign-on identity. The user keeps their account and sessions; their next sign-in with that
   * provider links by verified email again, which is how an identity whose subject changed at the provider (or a
   * conflicting one) is replaced.
   */
  .delete('/users/:id/sso/:identityId', async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const target = db.select().from(users).where(eq(users.id, id)).get();
    if (!target) return c.json({ error: 'User not found' }, 404);
    const match = and(eq(userSsoIdentities.id, c.req.param('identityId')), eq(userSsoIdentities.userId, id));
    const identity = db.select().from(userSsoIdentities).where(match).get();
    if (!identity) return c.json({ error: 'SSO identity not found' }, 404);
    db.delete(userSsoIdentities).where(match).run();
    await recordAudit({
      actorUserId: principal.userId,
      action: 'rbac.user.sso_unlink',
      targetScope: 'global',
      summary: `${identity.provider === 'oidc' ? 'OIDC' : 'Cloudflare Access'} identity (${identity.email}) unlinked from ${target.email}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ user: getUserWithBindings(id) });
  });
