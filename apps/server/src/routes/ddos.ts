import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  DDOS_ACTIONS, DDOS_SENSITIVITIES, createDdosOverride, deleteDdosOverride, readDdosRules, readHttpDdos, updateDdosOverride,
} from '../services/http-ddos';
import { MAX_EXPRESSION_LENGTH } from '../services/rule-evaluator';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// HTTP DDoS Attack Protection overrides — `/api/zones/:zoneId/ddos`
//
//   GET    /http                      the managed ruleset, the overrides and what the plan allows
//   GET    /http/rules                the managed ruleset's rules and tags
//   POST   /http/overrides            add an override (scoped ones first, one for all requests last)
//   PATCH  /http/overrides/:ruleId    change an override; `first: true` moves it to the top
//   DELETE /http/overrides/:ruleId    remove an override: Cloudflare's defaults apply again
// Every write snapshots the phase first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const Id = z.string().regex(/^[0-9a-f]{32}$/i, 'Expected a 32-character hexadecimal id');
const Levels = {
  action: z.enum(DDOS_ACTIONS).optional(),
  sensitivity_level: z.enum(DDOS_SENSITIVITIES).optional(),
};

const Overrides = z.object({
  ...Levels,
  categories: z.array(z.object({ category: z.string().trim().min(1).max(100), ...Levels }).strict()).max(200).default([]),
  rules: z.array(z.object({ id: Id.transform((id) => id.toLowerCase()), ...Levels }).strict()).max(1000).default([]),
}).strict();

const Fields = {
  description: z.string().trim().max(500),
  expression: z.string().trim().min(1).max(MAX_EXPRESSION_LENGTH),
  overrides: Overrides,
};

const CreateSchema = z.object({
  description: Fields.description.default(''),
  expression: Fields.expression.default('true'),
  enabled: z.boolean().default(true),
  overrides: Fields.overrides,
}).strict();

const PatchSchema = z.object({ ...Fields, enabled: z.boolean(), first: z.literal(true) }).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide fields to change');

function ruleParam(value: string): string {
  const parsed = Id.safeParse(value);
  if (!parsed.success) throw new ApiError(400, 'Invalid rule id');
  return parsed.data.toLowerCase();
}

export const ddosRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/http', async (c) => {
    const ctx = await zoneFromRequest(c);
    const { overview } = await readHttpDdos(ctx);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview });
  })

  .get('/http/rules', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await readDdosRules(ctx));
  })

  .post('/http/overrides', jsonBody(CreateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await createDdosOverride(ctx, actorFrom(c), c.req.valid('json')), 201);
  })

  .patch('/http/overrides/:ruleId', jsonBody(PatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await updateDdosOverride(ctx, actorFrom(c), ruleParam(c.req.param('ruleId')), c.req.valid('json')));
  })

  .delete('/http/overrides/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await deleteDdosOverride(ctx, actorFrom(c), ruleParam(c.req.param('ruleId'))));
  });
