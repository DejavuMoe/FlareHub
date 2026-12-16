import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { cfFetch } from '../cloudflare/client';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, accountPath, assertPathSegment, auditedWrite, seg } from '../services/dev-platform';
import { actorFrom } from '../services/zone-context';
import { listCustomNameservers, serializeCustomNameserver, type CfCustomNameserver } from './dns-settings';

/**
 * Account-wide DNS: the account's custom nameservers, which zones of the account can use as their nameservers
 * (DNS → Settings). Mounted at `/api/accounts/:accountId/dns`. Writes need `dns:write` on the account itself: a
 * zone binding is not enough, because every zone of the account may depend on these names.
 */

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

const CreateSchema = z.object({
  name: z.string().trim().toLowerCase().transform((v) => v.replace(/\.$/, '')).pipe(z.string().regex(HOSTNAME, 'Enter a hostname, such as ns1.example.com')),
  set: z.number().int().min(1).max(5).default(1),
}).strict();

export const dnsAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/custom-nameservers', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ nameservers: await listCustomNameservers(ctx.auth, ctx.cfAccountId, ctx.priority) });
  })

  .post('/custom-nameservers', jsonBody(CreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const created = await auditedWrite(
      {
        actor: actorFrom(c), action: 'dns.custom_ns.create', targetScope: `account:${ctx.cfAccountId}`,
        summary: `Add custom nameserver ${body.name} (set ${body.set}) to ${ctx.name}`, secret: ctx.auth.secret,
      },
      async () => (await cfFetch<CfCustomNameserver>(ctx.auth, accountPath(ctx, '/custom_ns'), {
        method: 'POST', body: { ns_name: body.name, ns_set: body.set }, priority: ctx.priority,
      })).result
    );
    return c.json({ nameserver: serializeCustomNameserver({ ns_set: body.set, ...created, ns_name: created?.ns_name ?? body.name }) }, 201);
  })

  .delete('/custom-nameservers/:name', async (c) => {
    const ctx = await accountFromRequest(c, 'dns:write');
    const name = assertPathSegment('name', c.req.param('name')).toLowerCase();
    await auditedWrite(
      {
        actor: actorFrom(c), action: 'dns.custom_ns.delete', targetScope: `account:${ctx.cfAccountId}`,
        summary: `Remove custom nameserver ${name} from ${ctx.name}`, secret: ctx.auth.secret,
      },
      () => cfFetch(ctx.auth, accountPath(ctx, `/custom_ns/${seg('name', name)}`), { method: 'DELETE', priority: ctx.priority })
    );
    return c.json({ deleted: name });
  });
