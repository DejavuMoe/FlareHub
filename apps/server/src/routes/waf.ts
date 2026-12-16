import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  createException, deleteException, readManagedRuleset, readManagedWaf, removeDeployment, saveDeployment,
  setDeploymentEnabled, updateException,
} from '../services/managed-waf';
import { MAX_EXPRESSION_LENGTH } from '../services/rule-evaluator';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// WAF managed rules — `/api/zones/:zoneId/waf`
//
//   GET    /managed                              rulesets, deployments, exceptions
//   GET    /managed/rulesets/:rulesetId          a managed ruleset's rules and tags
//   PUT    /managed/deployments/:rulesetId       deploy, or replace a deployment's scope and overrides
//   PATCH  /managed/deployments/:rulesetId       turn a deployment on or off
//   DELETE /managed/deployments/:rulesetId       remove a deployment
//   POST   /managed/exceptions                   add an exception (in front of every deployment)
//   PATCH  /managed/exceptions/:ruleId           change an exception; `first: true` moves it to the top
//   DELETE /managed/exceptions/:ruleId           delete an exception
// Every write snapshots the phase first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const Id = z.string().regex(/^[0-9a-f]{32}$/i, 'Expected a 32-character hexadecimal id');
const Action = z.string().regex(/^[a-z_]{2,32}$/, 'Expected a Rulesets Engine action name');
const Expression = z.string().trim().min(1).max(MAX_EXPRESSION_LENGTH);

const Overrides = z.object({
  action: Action.optional(),
  enabled: z.boolean().optional(),
  categories: z.array(z.object({
    category: z.string().trim().min(1).max(100),
    action: Action.optional(),
    enabled: z.boolean().optional(),
  }).strict()).max(500).default([]),
  rules: z.array(z.object({
    id: Id,
    action: Action.optional(),
    enabled: z.boolean().optional(),
    score_threshold: z.number().int().min(1).max(1000).optional(),
  }).strict()).max(5000).default([]),
}).strict();

const DeploymentSchema = z.object({
  enabled: z.boolean().default(true),
  expression: Expression.default('true'),
  overrides: Overrides.default({ categories: [], rules: [] }),
  owasp: z.object({
    paranoiaLevel: z.number().int().min(1).max(4),
    scoreThreshold: z.number().int().min(1).max(1000).nullable(),
    action: Action.nullable(),
  }).strict().optional(),
}).strict();

const ToggleSchema = z.object({ enabled: z.boolean() }).strict();

const Skip = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  z.object({ kind: z.literal('rulesets'), rulesetIds: z.array(Id).min(1).max(20) }).strict(),
  z.object({ kind: z.literal('rules'), rules: z.record(Id, z.array(Id).min(1).max(1000)) }).strict()
    .refine((skip) => Object.keys(skip.rules).length > 0, 'Choose at least one rule to skip'),
]);

const ExceptionFields = {
  description: z.string().trim().max(500),
  expression: Expression,
  enabled: z.boolean(),
  logging: z.boolean(),
  skip: Skip,
};

const ExceptionSchema = z.object({
  ...ExceptionFields,
  description: ExceptionFields.description.default(''),
  enabled: ExceptionFields.enabled.default(true),
  logging: ExceptionFields.logging.default(true),
}).strict();

const ExceptionPatchSchema = z.object({ ...ExceptionFields, first: z.literal(true) }).partial().strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide fields to change');

function idParam(value: string, what: string): string {
  const parsed = Id.safeParse(value);
  if (!parsed.success) throw new ApiError(400, `Invalid ${what} id`);
  return parsed.data.toLowerCase();
}

export const wafRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/managed', async (c) => {
    const ctx = await zoneFromRequest(c);
    const { overview } = await readManagedWaf(ctx);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview });
  })

  .get('/managed/rulesets/:rulesetId', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await readManagedRuleset(ctx, idParam(c.req.param('rulesetId'), 'ruleset')));
  })

  .put('/managed/deployments/:rulesetId', jsonBody(DeploymentSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await saveDeployment(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset'), c.req.valid('json')));
  })

  .patch('/managed/deployments/:rulesetId', jsonBody(ToggleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await setDeploymentEnabled(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset'), c.req.valid('json').enabled));
  })

  .delete('/managed/deployments/:rulesetId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await removeDeployment(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset')));
  })

  .post('/managed/exceptions', jsonBody(ExceptionSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await createException(ctx, actorFrom(c), c.req.valid('json')), 201);
  })

  .patch('/managed/exceptions/:ruleId', jsonBody(ExceptionPatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await updateException(ctx, actorFrom(c), idParam(c.req.param('ruleId'), 'rule'), c.req.valid('json')));
  })

  .delete('/managed/exceptions/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await deleteException(ctx, actorFrom(c), idParam(c.req.param('ruleId'), 'rule')));
  });
