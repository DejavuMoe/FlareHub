import type { ApiShieldView, ClientSecurityView, SecurityStatusResult } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { readApiShield } from '../services/api-shield';
import { ClientSecurityStatusSchema, readClientSecurity } from '../services/client-security';
import { applyResourceChange } from '../services/snapshots';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { pageShieldState, readResource } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// Client-side security (Page Shield) — `/api/zones/:zoneId/client-security`
//
//   GET              { zone, settings | null, scripts, connections, cookies, policies }
//   PUT  /status     { enabled }  snapshotted (rollback from the Snapshots tab), needs `tweaks:write`
//
// API Shield — `/api/zones/:zoneId/api-shield`
//
//   GET              { zone, limits, operations, discovery, schemas, validation | null, sessionIdentifiers | null }
//
// Each list says for itself whether the zone has it (`available: false` with the plan it needs, or not entitled).
// ---------------------------------------------------------------------------------------

export const clientSecurityRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, ...await readClientSecurity(ctx) } satisfies ClientSecurityView);
  })

  .put('/status', jsonBody(ClientSecurityStatusSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { enabled } = c.req.valid('json');
    const before = pageShieldState(await readResource(ctx, { type: 'page_shield' }));
    const result = await applyResourceChange(ctx, { type: 'page_shield' }, { ...before, enabled }, {
      actor: actorFrom(c),
      action: 'client_security.status',
      summary: `${enabled ? 'Turn on' : 'Turn off'} client-side security`,
      before,
    });
    return c.json({ enabled: pageShieldState(result.after).enabled, snapshotId: result.snapshotId, changed: result.changed } satisfies SecurityStatusResult);
  });

export const apiShieldRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, ...await readApiShield(ctx) } satisfies ApiShieldView);
  });
