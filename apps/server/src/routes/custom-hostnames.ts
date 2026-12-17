import { CreateCustomHostnameSchema, CustomHostnameListQuerySchema, FallbackOriginSchema, UpdateCustomHostnameSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  createCustomHostname, deleteCustomHostname, deleteFallbackOrigin, getCustomHostname, getFallbackOrigin, listCustomHostnames,
  revalidateCustomHostname, setFallbackOrigin, updateCustomHostname,
} from '../services/custom-hostnames';
import { assertPathSegment } from '../services/dev-platform';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Custom hostnames (Cloudflare for SaaS) — `/api/zones/:zoneId/custom-hostnames`
//
//   GET    /?q=&page=               { available, hostnames, page, perPage, total, totalPages, quota } or { available: false, reason }
//   POST   /                        { hostname }        201
//   GET    /fallback-origin         { fallbackOrigin }  null when none is set
//   PUT    /fallback-origin         { fallbackOrigin }  { origin }
//   DELETE /fallback-origin
//   GET    /:id                     { hostname }        what the detail polls while the hostname is pending
//   PATCH  /:id                     { hostname }        SSL settings, custom origin, SNI, metadata
//   POST   /:id/revalidate          { hostname }        PATCH with the same validation method: "check again"
//   DELETE /:id                                         revokes the hostname's certificates too
//
// Each custom hostname is first of all a certificate Cloudflare issues for a customer's domain on this zone, and the
// dashboard keeps it under SSL/TLS, so writes need `ssl:write`, the capability that already orders edge
// certificates. Operators hold it; `zone:manage` (zone lifecycle, account administration) would be too broad a
// requirement for onboarding a SaaS customer. The fallback origin decides where those customers' traffic goes and
// follows the same rule. Reads need `asset:read`.
// ---------------------------------------------------------------------------------------

const WRITE = 'ssl:write' as const;
const hostnameId = (value: string | undefined) => assertPathSegment('hostnameId', value);

export const customHostnameRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(CustomHostnameListQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { q, page } = c.req.valid('query');
    return c.json(await listCustomHostnames(ctx, { q: q || undefined, page }));
  })

  .post('/', jsonBody(CreateCustomHostnameSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ hostname: await createCustomHostname(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/fallback-origin', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ fallbackOrigin: await getFallbackOrigin(ctx) });
  })

  .put('/fallback-origin', jsonBody(FallbackOriginSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ fallbackOrigin: await setFallbackOrigin(ctx, actorFrom(c), c.req.valid('json').origin) });
  })

  .delete('/fallback-origin', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteFallbackOrigin(ctx, actorFrom(c));
    return c.body(null, 204);
  })

  .get('/:id', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ hostname: await getCustomHostname(ctx, hostnameId(c.req.param('id'))) });
  })

  .patch('/:id', jsonBody(UpdateCustomHostnameSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ hostname: await updateCustomHostname(ctx, actorFrom(c), hostnameId(c.req.param('id')), c.req.valid('json')) });
  })

  .post('/:id/revalidate', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ hostname: await revalidateCustomHostname(ctx, actorFrom(c), hostnameId(c.req.param('id'))) });
  })

  .delete('/:id', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteCustomHostname(ctx, actorFrom(c), hostnameId(c.req.param('id')));
    return c.body(null, 204);
  });
