import { Hono } from 'hono';
import { and, count, desc, eq, inArray, like, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { auditLogs, cfZones, users } from '../db/schema';
import { hasCapability, type AuthPrincipal } from '../auth/rbac';
import { resolveScopeFilter } from '../auth/scope';
import { requireAuth } from '../auth/session';
import { queryParams, type AppEnv } from '../lib/http';

const AuditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  action: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['ok', 'error', 'denied']).optional(),
  actorUserId: z.string().trim().min(1).optional(),
});

/**
 * Audit visibility for a principal:
 * - Owner, `system:admin` holders and global `asset:read` holders see every entry;
 * - scoped users see their own actions plus entries whose `targetScope` is one of their
 *   authorized scopes (`account:<id>`, `zone:<id>`, including zones inside granted accounts);
 * - users without `asset:read` only see their own actions.
 */
export function auditVisibilityFilter(principal: AuthPrincipal): { all: true } | { all: false; where: SQL } {
  if (hasCapability(principal, 'system:admin')) return { all: true };
  const scope = resolveScopeFilter(principal, 'asset:read');
  if (scope.all) return { all: true };

  const allowed = new Set<string>();
  for (const id of scope.accountIds) allowed.add(`account:${id}`);
  for (const id of scope.zoneIds) allowed.add(`zone:${id}`);
  if (scope.accountIds.length) {
    const zonesInAccounts = db
      .selectDistinct({ cfZoneId: cfZones.cfZoneId })
      .from(cfZones)
      .where(inArray(cfZones.cfAccountId, scope.accountIds))
      .all();
    for (const z of zonesInAccounts) allowed.add(`zone:${z.cfZoneId}`);
  }

  const own = eq(auditLogs.actorUserId, principal.userId);
  const where = allowed.size ? or(own, inArray(auditLogs.targetScope, [...allowed]))! : own;
  return { all: false, where };
}

/** Paginated audit log, filtered by the caller's visibility (see auditVisibilityFilter). */
export const auditRoutes = new Hono<AppEnv>().use(requireAuth).get('/', queryParams(AuditQuerySchema), (c) => {
  const principal = c.get('principal');
  const q = c.req.valid('query');
  const visibility = auditVisibilityFilter(principal);

  const filters: SQL[] = [];
  if (!visibility.all) filters.push(visibility.where);
  if (q.actorUserId) filters.push(eq(auditLogs.actorUserId, q.actorUserId));
  if (q.action) filters.push(like(auditLogs.action, `${q.action.replace(/[%_]/g, '')}%`));
  if (q.status) filters.push(eq(auditLogs.status, q.status));
  const where = filters.length ? and(...filters) : undefined;

  const total = db.select({ n: count() }).from(auditLogs).where(where).get()?.n ?? 0;
  const rows = db
    .select({
      id: auditLogs.id,
      actorUserId: auditLogs.actorUserId,
      actorEmail: users.email,
      actorMcpTokenId: auditLogs.actorMcpTokenId,
      action: auditLogs.action,
      targetScope: auditLogs.targetScope,
      summary: auditLogs.summary,
      status: auditLogs.status,
      cfStatusCode: auditLogs.cfStatusCode,
      durationMs: auditLogs.durationMs,
      ip: auditLogs.ip,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .leftJoin(users, eq(auditLogs.actorUserId, users.id))
    .where(where)
    .orderBy(desc(auditLogs.createdAt), sql`${auditLogs}.rowid DESC`)
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
    .all();

  return c.json({
    entries: rows,
    page: q.page,
    pageSize: q.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / q.pageSize)),
    scope: visibility.all ? 'all' : 'scoped',
  });
});
