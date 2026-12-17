import type { SecurityEventsOverviewResponse } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { queryParams, type AppEnv } from '../lib/http';
import { EVENT_RANGES, EventFiltersSchema, readSecurityEvents, type EventRange } from '../services/security-events';
import { zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Security events — `/api/zones/:zoneId/security-events`
//
//   GET /?range=24h&action=block&country=CN…   counts, series, top lists and recent single events
// Read-only; filters compare one field each for equality.
// ---------------------------------------------------------------------------------------

const Query = EventFiltersSchema.extend({
  range: z.enum(Object.keys(EVENT_RANGES) as [EventRange, ...EventRange[]]).default('24h'),
}).strict();

export const securityEventRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(Query), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { range, ...filters } = c.req.valid('query');
    const overview = await readSecurityEvents(ctx, { range, filters });
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview } satisfies SecurityEventsOverviewResponse);
  });
