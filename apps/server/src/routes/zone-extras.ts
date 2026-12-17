import {
  DnssecPatchSchema, RuleDryRunSchema, RuleExplainSchema, RuleProbeSchema, RuleTemplateImportSchema, RuleTemplateInputSchema,
  type DnssecState, type RuleTemplateExport,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireCapability } from '../auth/session';
import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { auditedWrite } from '../services/dev-platform';
import { evaluateRulesetDryRun, explainExpression, probeLiveUrl } from '../services/rule-evaluator';
import {
  createTemplate, deleteTemplate, exportTemplates, getTemplate, importTemplates, listTemplates, updateTemplate,
} from '../services/rule-templates';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { readResource, zonePath, type RulesetState } from '../services/zone-resources';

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
    return c.json(exportTemplates(ids) satisfies RuleTemplateExport);
  })
  .post('/rules/templates/import', requireAuth, requireCapability('rulesets:write'), jsonBody(RuleTemplateImportSchema), async (c) => {
    const { templates, onConflict } = c.req.valid('json');
    return c.json(await importTemplates(templates, onConflict, actorFrom(c)));
  })
  .post('/rules/templates', requireAuth, requireCapability('rulesets:write'), jsonBody(RuleTemplateInputSchema), async (c) =>
    c.json({ template: await createTemplate(c.req.valid('json'), actorFrom(c)) }, 201)
  )
  .get('/rules/templates/:id', requireAuth, (c) => {
    const template = getTemplate(templateIdParam(c.req.param('id')));
    if (!template) throw new ApiError(404, 'Rule template not found');
    return c.json({ template });
  })
  .put('/rules/templates/:id', requireAuth, requireCapability('rulesets:write'), jsonBody(RuleTemplateInputSchema), async (c) =>
    c.json({ template: await updateTemplate(templateIdParam(c.req.param('id')), c.req.valid('json'), actorFrom(c)) })
  )
  .delete('/rules/templates/:id', requireAuth, requireCapability('rulesets:write'), async (c) => {
    const id = templateIdParam(c.req.param('id'));
    await deleteTemplate(id, actorFrom(c));
    return c.json({ deleted: true, id });
  })
  .post('/rules/explain', requireAuth, jsonBody(RuleExplainSchema), (c) =>
    c.json(explainExpression(c.req.valid('json').expression))
  )
  .post('/zones/:zoneId/rulesets/dry-run', requireAuth, jsonBody(RuleDryRunSchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { phase = 'http_request_firewall_custom', rules, request } = c.req.valid('json');
    const draft = rules ?? ((await readResource(ctx, { type: 'ruleset', key: phase })) as RulesetState).rules;
    return c.json(evaluateRulesetDryRun(draft, request));
  })
  .post(
    '/zones/:zoneId/rulesets/probe',
    requireAuth,
    jsonBody(RuleProbeSchema),
    async (c) => {
      const ctx = await zoneFromRequest(c);
      const { url, method } = c.req.valid('json');
      return c.json(await probeLiveUrl(ctx.zone.name, url, method));
    }
  )
  .get('/zones/:zoneId/dnssec', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c);
    const { result } = await cfFetch<DnssecState>(ctx.auth, zonePath(ctx, '/dnssec'), { priority: ctx.priority });
    return c.json({ dnssec: result });
  })
  .patch('/zones/:zoneId/dnssec', requireAuth, jsonBody(DnssecPatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const body = c.req.valid('json');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'dnssec.update',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: 'Update DNSSEC ' + JSON.stringify(body),
      secret: ctx.auth.secret,
    }, () => cfFetch<DnssecState>(ctx.auth, zonePath(ctx, '/dnssec'), { method: 'PATCH', body, priority: ctx.priority }));
    return c.json({ dnssec: result });
  });
