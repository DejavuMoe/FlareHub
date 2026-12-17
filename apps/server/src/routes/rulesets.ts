import {
  RuleCreateSchema, RuleDuplicateSchema, RulePatchSchema, RulesetPutSchema, formatted,
  type RulesOverview, type RulesPhasePutResult, type RulesPhaseState,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { CloudflareApiError } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { auditZoneRulesets } from '../services/rule-templates';
import {
  RULESET_PHASES, SUPPORTED_PHASES, applyRuleOperation, missingAssetIssues, regexAllowed, validateRuleset, type RuleInput,
} from '../services/rulesets';
import { applyResourceChange } from '../services/snapshots';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { readResource, type RulesetState } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// Rulesets — `/api/zones/:zoneId/rulesets`
//
//   GET    /                                   phases (rules, quota) + audit
//   PUT    /:phase                             replace the whole phase (JSON editor)
//   POST   /:phase/rules                       create a rule (optional position)
//   PATCH  /:phase/rules/:ruleId               update / enable / disable / move a rule
//   POST   /:phase/rules/:ruleId/duplicate     copy a rule right below itself (disabled by default)
//   DELETE /:phase/rules/:ruleId               delete a rule
// Every write snapshots the phase first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const RulesetsQuery = z.object({ phase: z.string().trim().optional() });
const RuleId = formatted('cfId');

/** Shared with the account WAF routes, which edit account rulesets with the same rule shapes. */
export { RuleCreateSchema, RuleDuplicateSchema as DuplicateSchema, RulePatchSchema };

function phaseParam(phase: string): string {
  if (!RULESET_PHASES[phase]) throw new ApiError(400, `Unsupported phase '${phase}'`, { supported: SUPPORTED_PHASES });
  return phase;
}

export function ruleIdParam(ruleId: string): string {
  const parsed = RuleId.safeParse(ruleId);
  if (!parsed.success) throw new ApiError(400, 'Invalid rule id');
  return parsed.data;
}

export const rulesetRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(RulesetsQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    const only = c.req.valid('query').phase;
    if (only && !RULESET_PHASES[only]) throw new ApiError(400, `Unsupported phase '${only}'`, { supported: SUPPORTED_PHASES });
    const phases = only ? [only] : SUPPORTED_PHASES;
    const out: RulesPhaseState[] = [];
    for (const phase of phases) {
      const info = RULESET_PHASES[phase]!;
      const limit = info.limits[ctx.plan];
      try {
        const state = (await readResource(ctx, { type: 'ruleset', key: phase })) as RulesetState;
        out.push({
          phase,
          label: info.label,
          rulesetId: state.id ?? null,
          description: state.description ?? '',
          used: state.rules.length,
          limit,
          remaining: Math.max(0, limit - state.rules.length),
          rules: state.rules,
        });
      } catch (err) {
        if (!(err instanceof CloudflareApiError)) throw err;
        out.push({ phase, label: info.label, used: null, limit, remaining: null, rules: [], error: sanitizeUpstreamMessage(err, [ctx.auth.secret]) });
      }
    }
    const inspected = out.filter((phase) => phase.used !== null);
    return c.json({
      zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan },
      regexAllowed: regexAllowed(ctx.plan),
      phases: out,
      audit: auditZoneRulesets(ctx.plan, inspected),
    } satisfies RulesOverview);
  })

  .put('/:phase', jsonBody(RulesetPutSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const phase = c.req.param('phase');
    const body = c.req.valid('json');
    const issues = validateRuleset(phase, ctx.plan, body.rules);
    if (!issues.length) issues.push(...await missingAssetIssues(ctx, phase, body.rules.map((rule, index) => ({ rule, index }))));
    if (issues.length) {
      throw new ApiError(422, issues.map((i) => i.message).join(' '), { issues, plan: ctx.plan, phase });
    }
    const next: RulesetState = { rules: body.rules, ...(body.description ? { description: body.description } : {}) };
    const before = (await readResource(ctx, { type: 'ruleset', key: phase })) as RulesetState;
    const res = await applyResourceChange(
      ctx,
      { type: 'ruleset', key: phase },
      { ...next, id: before.id ?? null, description: next.description ?? before.description ?? '' },
      {
        actor: actorFrom(c),
        action: 'rulesets.update',
        summary: `Replace ${RULESET_PHASES[phase]!.label} (${phase}) with ${body.rules.length} rule(s)`,
        before,
      }
    );
    const after = (res.after ?? before) as RulesetState;
    const limit = RULESET_PHASES[phase]!.limits[ctx.plan];
    return c.json({
      phase,
      snapshotId: res.snapshotId,
      changed: res.changed,
      ruleset: after,
      quota: { used: after.rules.length, limit, remaining: Math.max(0, limit - after.rules.length) },
    } satisfies RulesPhasePutResult);
  })

  .post('/:phase/rules', jsonBody(RuleCreateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const phase = phaseParam(c.req.param('phase'));
    const { rule, position } = c.req.valid('json');
    const result = await applyRuleOperation(ctx, phase, { kind: 'create', rule: rule as RuleInput, position }, actorFrom(c));
    return c.json(result, 201);
  })

  .patch('/:phase/rules/:ruleId', jsonBody(RulePatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const phase = phaseParam(c.req.param('phase'));
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    const { rule, position } = c.req.valid('json');
    return c.json(await applyRuleOperation(ctx, phase, { kind: 'update', ruleId, patch: rule as Partial<RuleInput>, position }, actorFrom(c)));
  })

  .post('/:phase/rules/:ruleId/duplicate', jsonBody(RuleDuplicateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const phase = phaseParam(c.req.param('phase'));
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    const body = c.req.valid('json');
    const result = await applyRuleOperation(ctx, phase, { kind: 'duplicate', ruleId, ...body }, actorFrom(c));
    return c.json(result, 201);
  })

  .delete('/:phase/rules/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const phase = phaseParam(c.req.param('phase'));
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    return c.json(await applyRuleOperation(ctx, phase, { kind: 'delete', ruleId }, actorFrom(c)));
  });
