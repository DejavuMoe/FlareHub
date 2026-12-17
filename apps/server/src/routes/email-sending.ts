import {
  CreateSendingSubdomainSchema, CreateSuppressionSchema, SuppressionQuerySchema, UpdateSendingSubdomainSchema, UpdateSuppressionSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  addMissingRecords, createSubdomain, createSuppression, deleteSubdomain, deleteSuppression, getComplaints, getOverview, listSuppressions,
  previewSubdomain, repairDns, updateSubdomain, updateSuppression,
} from '../services/email-sending';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Email Sending
//
// Zone — `/api/zones/:zoneId/email-sending`
//   GET    /?refresh=true                    { available, subdomains (with DNS diff), dnsCheckedAt }
//   POST   /preview                          { records, issues }     dry run, nothing written
//   POST   /subdomains                       { subdomain }           Cloudflare publishes its records
//   PATCH  /subdomains/:tag                  { subdomain }           { previewEnabled?, dropSuppressedRecipients? }
//   DELETE /subdomains/:tag                                          stops sending, Cloudflare removes its records
//   POST   /subdomains/:tag/dns/missing      { created, snapshotId, dns }   through FlareHub's DNS write path
//   POST   /subdomains/:tag/dns/repair       { dns }                 Cloudflare's DNS Fix (publish + lock)
//   GET    /subdomains/:tag/complaints       { complaints, startAt, endAt }   last seven days
//
// Account — `/api/accounts/:accountId/email-sending`
//   GET    /suppressions?search&reason&scope { available, suppressions, truncated }
//   POST   /suppressions                     { suppression }
//   PATCH  /suppressions/:id                 { suppression }         { note?, expiresAt? }
//   DELETE /suppressions/:id
//
// Writes need `dns:write`, the capability Email Routing already uses on the same page: a sending subdomain is DNS
// (creating or stopping one makes Cloudflare add or remove records in the zone, and the missing records are added
// through the DNS write path), and the suppression list decides where the zone's mail may go, as destination
// addresses do for routing. `zone:manage` would hand out zone lifecycle rights for a mail setting; `tweaks:write`
// covers performance switches, not records. Suppressions belong to the account, so they need the capability on
// the account, exactly like Email Routing's destination addresses.
// ---------------------------------------------------------------------------------------

const WRITE = 'dns:write' as const;
const tagParam = (value: string | undefined) => assertPathSegment('subdomainId', value);
const OverviewQuery = z.object({ refresh: z.enum(['true', 'false']).optional() });

export const zoneEmailSendingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(OverviewQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getOverview(ctx, { refresh: c.req.valid('query').refresh === 'true' }));
  })

  .post('/preview', jsonBody(CreateSendingSubdomainSchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await previewSubdomain(ctx, c.req.valid('json').name));
  })

  .post('/subdomains', jsonBody(CreateSendingSubdomainSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ subdomain: await createSubdomain(ctx, actorFrom(c), c.req.valid('json').name) }, 201);
  })

  .patch('/subdomains/:tag', jsonBody(UpdateSendingSubdomainSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ subdomain: await updateSubdomain(ctx, actorFrom(c), tagParam(c.req.param('tag')), c.req.valid('json')) });
  })

  .delete('/subdomains/:tag', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteSubdomain(ctx, actorFrom(c), tagParam(c.req.param('tag')));
    return c.body(null, 204);
  })

  .post('/subdomains/:tag/dns/missing', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json(await addMissingRecords(ctx, actorFrom(c), tagParam(c.req.param('tag'))));
  })

  .post('/subdomains/:tag/dns/repair', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ dns: await repairDns(ctx, actorFrom(c), tagParam(c.req.param('tag'))) });
  })

  .get('/subdomains/:tag/complaints', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getComplaints(ctx, tagParam(c.req.param('tag'))));
  });

const suppressionParam = (value: string | undefined) => assertPathSegment('suppressionId', value);

export const emailSendingAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/suppressions', queryParams(SuppressionQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listSuppressions(ctx, c.req.valid('query')));
  })

  .post('/suppressions', jsonBody(CreateSuppressionSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ suppression: await createSuppression(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .patch('/suppressions/:id', jsonBody(UpdateSuppressionSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ suppression: await updateSuppression(ctx, actorFrom(c), suppressionParam(c.req.param('id')), c.req.valid('json')) });
  })

  .delete('/suppressions/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteSuppression(ctx, actorFrom(c), suppressionParam(c.req.param('id')));
    return c.body(null, 204);
  });
