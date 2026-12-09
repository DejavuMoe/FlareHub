import { Hono } from 'hono';
import { and, count, desc, eq, like, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { auditLogs, users } from '../db/schema';
import { hasCapability } from '../auth/rbac';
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
 * Paginated audit log. `system:admin` holders see every entry; other users only see the
 * entries they produced themselves.
 */
export const auditRoutes = new Hono<AppEnv>().use(requireAuth).get('/', queryParams(AuditQuerySchema), (c) => {
  const principal = c.get('principal');
  const q = c.req.valid('query');
  const isAdmin = hasCapability(principal, 'system:admin');

  const filters: SQL[] = [];
  if (!isAdmin) filters.push(eq(auditLogs.actorUserId, principal.userId));
  else if (q.actorUserId) filters.push(eq(auditLogs.actorUserId, q.actorUserId));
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
    scope: isAdmin ? 'all' : 'own',
  });
});
