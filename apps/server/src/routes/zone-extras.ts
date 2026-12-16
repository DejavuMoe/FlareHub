import { isIP } from 'node:net';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireCapability } from '../auth/session';
import { cfFetch, cfFetchAll } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, accountPath, auditedWrite, seg } from '../services/dev-platform';
import { evaluateRulesetDryRun, explainExpression, MAX_EXPRESSION_LENGTH, probeLiveUrl } from '../services/rule-evaluator';
import {
  TemplateImportSchema, TemplateInputSchema, createTemplate, deleteTemplate, exportTemplates, getTemplate, importTemplates,
  listTemplates, updateTemplate,
} from '../services/rule-templates';
import { SUPPORTED_PHASES } from '../services/rulesets';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { readResource, zonePath, type RulesetState } from '../services/zone-resources';

const DryRun = z.object({
  phase: z.string().refine((phase) => SUPPORTED_PHASES.includes(phase), 'Unsupported ruleset phase').optional(),
  rules: z.array(z.record(z.string(), z.unknown())).max(1000).optional(),
  request: z.object({
    url: z.string().max(8192),
    method: z.string().regex(/^[a-z]+$/i).max(32).optional(),
    ip: z.union([z.ipv4(), z.ipv6()]).optional(),
    country: z.string().regex(/^(?:[a-z]{2}|t1)$/i).optional(),
    userAgent: z.string().max(8192).optional(),
    headers: z.record(z.string(), z.union([z.string().max(8192), z.array(z.string().max(8192)).max(100)])).optional(),
    cookie: z.string().max(8192).optional(),
    threatScore: z.number().int().min(0).max(100).optional(),
    botScore: z.number().int().min(0).max(99).optional(),
    verifiedBot: z.boolean().optional(),
    verifiedBotCategory: z.string().max(100).optional(),
  }),
});

const DnssecPatch = z.object({
  status: z.enum(['active', 'disabled']).optional(),
  dnssec_multi_signer: z.boolean().optional(),
  dnssec_presigned: z.boolean().optional(),
  dnssec_use_nsec3: z.boolean().optional(),
}).strict().refine((body) => Object.keys(body).length > 0, 'Provide at least one DNSSEC setting');

const AccessRuleCreate = z.object({
  mode: z.enum(['block', 'challenge', 'whitelist', 'js_challenge', 'managed_challenge']),
  configuration: z.object({
    target: z.enum(['ip', 'ip6', 'ip_range', 'asn', 'country']),
    value: z.string().trim().min(1).max(100),
  }).refine(({ target, value }) => {
    if (target === 'ip') return isIP(value) === 4;
    if (target === 'ip6') return isIP(value) === 6 && !value.includes('%');
    if (target === 'asn') return /^AS[1-9]\d{0,9}$/i.test(value) && Number(value.slice(2)) <= 4294967295;
    if (target === 'country') return /^(?:[A-Z]{2}|T1)$/i.test(value);
    const [address, prefix, extra] = value.split('/');
    if (!address || !prefix || extra !== undefined || address.includes('%')) return false;
    const family = isIP(address);
    return (family === 4 && ['16', '24'].includes(prefix)) ||
      (family === 6 && ['32', '48', '64', '128'].includes(prefix));
  }, 'Invalid value for the IP access rule target'),
  notes: z.string().max(500).optional(),
});

const ACCESS_RULES_PATH = '/firewall/access_rules/rules';

const TemplateId = z.string().uuid();
const ExportQuery = z.object({ ids: z.string().max(20_000).optional() });

function templateIdParam(id: string): string {
  if (!TemplateId.safeParse(id).success) throw new ApiError(404, 'Rule template not found');
  return id;
}

// Rule templates are user-managed (table `rule_templates`): any signed-in user can read and use
// them; creating, editing, deleting and importing need `rulesets:write` and are audited.

export const zoneExtrasRoutes = new Hono<AppEnv>()
  .get('/rules/templates', requireAuth, (c) => c.json({ templates: listTemplates() }))
  .get('/rules/templates/export', requireAuth, queryParams(ExportQuery), (c) => {
    const ids = c.req.valid('query').ids?.split(',').map((id) => id.trim()).filter(Boolean);
    return c.json(exportTemplates(ids));
  })
  .post('/rules/templates/import', requireAuth, requireCapability('rulesets:write'), jsonBody(TemplateImportSchema), async (c) => {
    const { templates, onConflict } = c.req.valid('json');
    return c.json(await importTemplates(templates, onConflict, actorFrom(c)));
  })
  .post('/rules/templates', requireAuth, requireCapability('rulesets:write'), jsonBody(TemplateInputSchema), async (c) =>
    c.json({ template: await createTemplate(c.req.valid('json'), actorFrom(c)) }, 201)
  )
  .get('/rules/templates/:id', requireAuth, (c) => {
    const template = getTemplate(templateIdParam(c.req.param('id')));
    if (!template) throw new ApiError(404, 'Rule template not found');
    return c.json({ template });
  })
  .put('/rules/templates/:id', requireAuth, requireCapability('rulesets:write'), jsonBody(TemplateInputSchema), async (c) =>
    c.json({ template: await updateTemplate(templateIdParam(c.req.param('id')), c.req.valid('json'), actorFrom(c)) })
  )
  .delete('/rules/templates/:id', requireAuth, requireCapability('rulesets:write'), async (c) => {
    const id = templateIdParam(c.req.param('id'));
    await deleteTemplate(id, actorFrom(c));
    return c.json({ deleted: true, id });
  })
  .post('/rules/explain', requireAuth, jsonBody(z.object({ expression: z.string().min(1).max(MAX_EXPRESSION_LENGTH) })), (c) =>
    c.json(explainExpression(c.req.valid('json').expression))
  )
  .post('/zones/:zoneId/rulesets/dry-run', requireAuth, jsonBody(DryRun), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { phase = 'http_request_firewall_custom', rules, request } = c.req.valid('json');
    const draft = rules ?? ((await readResource(ctx, { type: 'ruleset', key: phase })) as RulesetState).rules;
    return c.json(evaluateRulesetDryRun(draft, request));
  })
  .post(
    '/zones/:zoneId/rulesets/probe',
    requireAuth,
    jsonBody(z.object({ url: z.string().max(8192), method: z.enum(['HEAD', 'GET']).default('HEAD') })),
    async (c) => {
      const ctx = await zoneFromRequest(c);
      const { url, method } = c.req.valid('json');
      return c.json(await probeLiveUrl(ctx.zone.name, url, method));
    }
  )
  .get('/zones/:zoneId/dnssec', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c);
    const { result } = await cfFetch(ctx.auth, zonePath(ctx, '/dnssec'), { priority: ctx.priority });
    return c.json({ dnssec: result });
  })
  .patch('/zones/:zoneId/dnssec', requireAuth, jsonBody(DnssecPatch), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'dnssec.update',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: 'Update DNSSEC ' + JSON.stringify(body),
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, '/dnssec'), { method: 'PATCH', body, priority: ctx.priority }));
    return c.json({ dnssec: result });
  })
  .get('/zones/:zoneId/firewall/access-rules', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c);
    const rules = await cfFetchAll(ctx.auth, zonePath(ctx, ACCESS_RULES_PATH), { priority: ctx.priority });
    return c.json({ rules });
  })
  .post('/zones/:zoneId/firewall/access-rules', requireAuth, jsonBody(AccessRuleCreate), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const body = c.req.valid('json');
    const { configuration } = body;
    if (configuration.target === 'asn' || configuration.target === 'country') configuration.value = configuration.value.toUpperCase();
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.access_rule.create',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: 'Create ' + body.mode + ' IP access rule for ' + configuration.value,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, ACCESS_RULES_PATH), { method: 'POST', body, priority: ctx.priority }));
    return c.json({ rule: result }, 201);
  })
  .delete('/zones/:zoneId/firewall/access-rules/:ruleId', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const ruleId = c.req.param('ruleId');
    const path = zonePath(ctx, ACCESS_RULES_PATH + '/' + seg('ruleId', ruleId));
    await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.access_rule.delete',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: 'Delete IP access rule ' + ruleId,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, path, { method: 'DELETE', priority: ctx.priority }));
    return c.json({ deleted: true, id: ruleId });
  })
  .get('/accounts/:accountId/rules/lists', requireAuth, async (c) => {
    const ctx = await accountFromRequest(c);
    const { result } = await cfFetch(ctx.auth, accountPath(ctx, '/rules/lists'), { priority: ctx.priority });
    return c.json({ lists: result });
  });
