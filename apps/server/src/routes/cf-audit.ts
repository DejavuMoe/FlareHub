import { CfAuditExportQuerySchema, CfAuditQuerySchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { clientIp, queryParams, type AppEnv } from '../lib/http';
import { cfAuditCsv, exportCfAudit, listCfAudit } from '../services/cf-audit';
import { accountFromRequest } from '../services/dev-platform';

// ---------------------------------------------------------------------------------------
// Cloudflare's audit log of an account — `/api/accounts/:accountId/audit-logs`
//
//   GET          ?since&before&actorEmail&actionType&result&zoneName&via&cursor&limit   { entries, cursor, identity }
//   GET /export  same filters, &format=csv|json                                          a file, audited
//
// Read-only. It needs `asset:read` on the account itself: the log covers the whole account (members, API tokens,
// every zone's changes, sign-ins with their IP addresses), so a role on some of its zones does not reach it, the
// same rule as for other account-level resources (`accountFromRequest` refuses zone-only bindings).
// ---------------------------------------------------------------------------------------

export const cfAuditRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(CfAuditQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listCfAudit(ctx, c.get('principal'), c.req.valid('query')));
  })

  .get('/export', queryParams(CfAuditExportQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { format, ...filters } = c.req.valid('query');
    const { entries, truncated } = await exportCfAudit(ctx, c.get('principal'), filters);
    await recordAudit({
      actorUserId: c.get('principal').userId, action: 'cf-audit.export', targetScope: `account:${ctx.cfAccountId}`,
      summary: `Exported ${entries.length}${truncated ? '+' : ''} Cloudflare audit entries of ${ctx.name} as ${format.toUpperCase()}`,
      status: 'ok', ip: clientIp(c),
    });
    const headers = {
      'Content-Disposition': `attachment; filename="cloudflare-audit-${ctx.cfAccountId.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}.${format}"`,
      'Cache-Control': 'no-store',
      'X-Total-Count': String(entries.length),
      'X-Truncated': String(truncated),
    };
    if (format === 'json') {
      return c.body(JSON.stringify({ truncated, entries }, null, 1), 200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    }
    return c.body(cfAuditCsv(entries), 200, { ...headers, 'Content-Type': 'text/csv; charset=utf-8' });
  });
