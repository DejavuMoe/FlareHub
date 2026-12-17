import type { BotOverviewResponse } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { BOT_FIELDS, BOT_FIELD_NAMES, readBotManagement, updateBotManagement, type BotSettings } from '../services/bot-management';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Bot protection — `/api/zones/:zoneId/bots`
//
//   GET    /      the zone's bot product and the settings Cloudflare reports for it
//   PATCH  /      change settings; ones the zone's product does not have are refused (422)
// Every write snapshots the settings first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const enumOf = (values: readonly string[]) => z.enum(values as [string, ...string[]]);

const PatchSchema = z.object(Object.fromEntries(BOT_FIELD_NAMES.map((field) => {
  const kind = BOT_FIELDS[field].kind;
  const schema = kind.type === 'boolean' ? z.boolean()
    : kind.type === 'enum' ? enumOf(kind.values)
      : z.record(z.string().regex(/^[a-z0-9_]{1,64}$/, 'Expected an agent name'), enumOf(kind.values));
  return [field, schema.optional()];
}))).strict().refine((patch) => Object.keys(patch).length > 0, 'Provide settings to change');

export const botRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const { overview } = await readBotManagement(ctx);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview } satisfies BotOverviewResponse);
  })

  .patch('/', jsonBody(PatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    return c.json(await updateBotManagement(ctx, actorFrom(c), c.req.valid('json') as BotSettings));
  });
