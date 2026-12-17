import { Hono } from 'hono';
import { and, count, desc, eq, gte, inArray, isNull, like, lt, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { AUDIT_EXPORT_LIMIT, AuditExportQuerySchema, type AuditFilterSchema, AuditQuerySchema, type AuditActor, type AuditEntry, type AuditPage } from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { db } from '../db';
import { mcpTokens } from '../db/mcp-tables';
import { auditLogs, cfZones, personalAccessTokens, users } from '../db/schema';
import { hasCapability, type AuthPrincipal } from '../auth/rbac';
import { resolveScopeFilter } from '../auth/scope';
import { requireAuth } from '../auth/session';
import { clientIp, queryParams, type AppEnv } from '../lib/http';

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

type AuditFilter = z.output<typeof AuditFilterSchema>;

/** The caller's visibility plus the filters of the request. */
function auditWhere(principal: AuthPrincipal, q: AuditFilter): { where: SQL | undefined; scope: 'all' | 'scoped' } {
  const visibility = auditVisibilityFilter(principal);
  const filters: SQL[] = [];
  if (!visibility.all) filters.push(visibility.where);
  if (q.actorUserId) filters.push(eq(auditLogs.actorUserId, q.actorUserId));
  if (q.actor === 'system') filters.push(and(isNull(auditLogs.actorUserId), isNull(auditLogs.actorMcpTokenId))!);
  else if (q.actor?.startsWith('user:')) filters.push(eq(auditLogs.actorUserId, q.actor.slice(5)));
  else if (q.actor?.startsWith('mcp:')) filters.push(eq(auditLogs.actorMcpTokenId, q.actor.slice(4)));
  if (q.action) filters.push(like(auditLogs.action, `${q.action.replace(/[%_]/g, '')}%`));
  if (q.status) filters.push(eq(auditLogs.status, q.status));
  if (q.from !== undefined) filters.push(gte(auditLogs.createdAt, q.from));
  if (q.to !== undefined) filters.push(lt(auditLogs.createdAt, q.to));
  return { where: filters.length ? and(...filters) : undefined, scope: visibility.all ? 'all' : 'scoped' };
}

function selectEntries(where: SQL | undefined, limit: number, offset = 0): AuditEntry[] {
  return db
    .select({
      id: auditLogs.id,
      actorUserId: auditLogs.actorUserId,
      actorEmail: users.email,
      actorMcpTokenId: auditLogs.actorMcpTokenId,
      actorMcpTokenName: mcpTokens.name,
      actorAccessTokenId: auditLogs.actorAccessTokenId,
      actorAccessTokenName: personalAccessTokens.name,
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
    .leftJoin(mcpTokens, eq(auditLogs.actorMcpTokenId, mcpTokens.id))
    .leftJoin(personalAccessTokens, eq(auditLogs.actorAccessTokenId, personalAccessTokens.id))
    .where(where)
    .orderBy(desc(auditLogs.createdAt), sql`${auditLogs}.rowid DESC`)
    .limit(limit)
    .offset(offset)
    .all() as AuditEntry[];
}

const CSV_COLUMNS = ['createdAt', 'actor', 'action', 'targetScope', 'summary', 'status', 'cfStatusCode', 'durationMs', 'ip', 'id'] as const;

/** One CSV field; a leading formula character is neutralised so spreadsheets never evaluate it. */
export function csvField(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(entries: AuditEntry[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const entry of entries) {
    const who = entry.actorEmail ?? (entry.actorMcpTokenId ? `mcp:${entry.actorMcpTokenName ?? entry.actorMcpTokenId}` : entry.actorUserId ?? 'system');
    const actor = entry.actorAccessTokenId ? `${who} (token ${entry.actorAccessTokenName ?? entry.actorAccessTokenId})` : who;
    lines.push(CSV_COLUMNS.map((column) => csvField(column === 'actor' ? actor : column === 'createdAt' ? new Date(entry.createdAt).toISOString() : entry[column])).join(','));
  }
  // A BOM so spreadsheet apps read the UTF-8 (Chinese summaries, IDNs) correctly.
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** Paginated audit log, filtered by the caller's visibility (see auditVisibilityFilter). */
export const auditRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', queryParams(AuditQuerySchema), (c) => {
    const q = c.req.valid('query');
    const { where, scope } = auditWhere(c.get('principal'), q);
    const total = db.select({ n: count() }).from(auditLogs).where(where).get()?.n ?? 0;
    const page: AuditPage = {
      entries: selectEntries(where, q.pageSize, (q.page - 1) * q.pageSize),
      page: q.page,
      pageSize: q.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / q.pageSize)),
      scope,
    };
    return c.json(page);
  })
  // Who the caller can filter by: actors of the entries they can see, busiest first.
  .get('/actors', (c) => {
    const { where } = auditWhere(c.get('principal'), {});
    const rows = db
      .select({ userId: auditLogs.actorUserId, email: users.email, tokenId: auditLogs.actorMcpTokenId, tokenName: mcpTokens.name, n: count() })
      .from(auditLogs)
      .leftJoin(users, eq(auditLogs.actorUserId, users.id))
      .leftJoin(mcpTokens, eq(auditLogs.actorMcpTokenId, mcpTokens.id))
      .where(where)
      .groupBy(auditLogs.actorUserId, auditLogs.actorMcpTokenId)
      .orderBy(desc(count()))
      .limit(200)
      .all();
    const actors = new Map<string, AuditActor>();
    for (const row of rows) {
      // An MCP call carries both the token and its owner; it is filed under the token.
      const actor: AuditActor = row.tokenId ? { id: `mcp:${row.tokenId}`, kind: 'mcp', label: row.tokenName ?? row.tokenId, count: row.n }
        : row.userId ? { id: `user:${row.userId}`, kind: 'user', label: row.email ?? row.userId, count: row.n }
          : { id: 'system', kind: 'system', label: 'system', count: row.n };
      const seen = actors.get(actor.id);
      actors.set(actor.id, seen ? { ...seen, count: seen.count + actor.count } : actor);
    }
    return c.json({ actors: [...actors.values()] });
  })
  // The filtered log as a file, newest first, at most AUDIT_EXPORT_LIMIT rows. The export is itself audited.
  .get('/export', queryParams(AuditExportQuerySchema), async (c) => {
    const q = c.req.valid('query');
    const principal = c.get('principal');
    const { where } = auditWhere(principal, q);
    const total = db.select({ n: count() }).from(auditLogs).where(where).get()?.n ?? 0;
    const entries = selectEntries(where, AUDIT_EXPORT_LIMIT);
    await recordAudit({
      actorUserId: principal.userId, action: 'audit.export', targetScope: 'global',
      summary: `Exported ${entries.length} of ${total} audit entries as ${q.format.toUpperCase()}`, status: 'ok', ip: clientIp(c),
    });
    const stamp = new Date().toISOString().slice(0, 10);
    const headers = {
      'Content-Disposition': `attachment; filename="flarehub-audit-${stamp}.${q.format}"`,
      'Cache-Control': 'no-store',
      'X-Total-Count': String(total),
      'X-Truncated': String(total > entries.length),
    };
    if (q.format === 'json') return c.body(JSON.stringify({ total, truncated: total > entries.length, entries }, null, 1), 200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    return c.body(toCsv(entries), 200, { ...headers, 'Content-Type': 'text/csv; charset=utf-8' });
  });
