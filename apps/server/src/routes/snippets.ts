import { CreateSnippetSchema, SaveSnippetSchema, SnippetNameSchema, SnippetRulesSchema, type SnippetRuleInput } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { auditedWrite } from '../services/dev-platform';
import {
  deleteSnippet, describeRuleChanges, getSnippetCode, listSnippetRules, listSnippets, putSnippetCode, putSnippetRules, snippetLimit,
  snippetsOverview, type SnippetRule,
} from '../services/snippets';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Snippets — `/api/zones/:zoneId/snippets` and `/api/zones/:zoneId/snippet-rules`
//
//   GET    /snippets            { plan, limit, maxBytes, subrequests, snippets, rules }
//   POST   /snippets            { name, modules, mainModule, rule? }  create, optionally with its rule
//   GET    /snippets/:name      { code: { name, mainModule, modules } }
//   PUT    /snippets/:name      { modules, mainModule }  new code
//   DELETE /snippets/:name      removes the snippet's rules, then the snippet
//   PUT    /snippet-rules       { rules }  the whole ordered list
//
// The rules live on their own path because any name is a valid snippet name. Writes need `rulesets:write`;
// input and plan limits are checked before the audited write.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write';
const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;

function requireSnippets(ctx: ZoneContext) {
  if (!snippetLimit(ctx)) throw new ApiError(422, 'Snippets need a Pro plan or higher', { code: 'plan_required', plan: ctx.plan });
}

function snippetName(value: string | undefined): string {
  const parsed = SnippetNameSchema.safeParse(value ?? '');
  if (!parsed.success) throw new ApiError(400, 'Invalid snippet name');
  return parsed.data;
}

async function existing(ctx: ZoneContext, name: string) {
  if (!(await listSnippets(ctx)).some((snippet) => snippet.name === name)) throw new ApiError(404, `Snippet '${name}' not found`);
}

const asInput = (rule: SnippetRule): SnippetRuleInput =>
  ({ snippet_name: rule.snippet_name, expression: rule.expression, description: rule.description, enabled: rule.enabled });

export const snippetRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await snippetsOverview(ctx));
  })

  .post('/', jsonBody(CreateSnippetSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    requireSnippets(ctx);
    const input = c.req.valid('json');
    const snippets = await listSnippets(ctx);
    if (snippets.some((snippet) => snippet.name === input.name)) {
      throw new ApiError(400, `A snippet named '${input.name}' already exists`, {
        issues: [{ path: 'name', code: 'custom', message: 'This name is taken', params: { key: 'taken' } }],
      });
    }
    const limit = snippetLimit(ctx);
    if (snippets.length >= limit) throw new ApiError(422, `This zone may hold ${limit} snippet(s) on its plan`, { code: 'quota_exceeded', limit });
    const rules = input.rule ? await listSnippetRules(ctx) : [];
    const snippet = await auditedWrite({
      actor: actorFrom(c),
      action: 'snippet.create',
      targetScope: scope(ctx),
      summary: `Create snippet ${input.name} on ${ctx.zone.name}${input.rule ? ` (runs when ${input.rule.expression})` : ''}`,
      secret: ctx.auth.secret,
    }, async () => {
      const created = await putSnippetCode(ctx, input.name, input);
      if (input.rule) await putSnippetRules(ctx, [...rules.map(asInput), { snippet_name: input.name, ...input.rule }]);
      return created;
    });
    return c.json({ snippet }, 201);
  })

  .get('/:name', async (c) => {
    const ctx = await zoneFromRequest(c);
    const name = snippetName(c.req.param('name'));
    return c.json({ code: await getSnippetCode(ctx, name) });
  })

  .put('/:name', jsonBody(SaveSnippetSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    requireSnippets(ctx);
    const name = snippetName(c.req.param('name'));
    const input = c.req.valid('json');
    await existing(ctx, name);
    const snippet = await auditedWrite({
      actor: actorFrom(c),
      action: 'snippet.update',
      targetScope: scope(ctx),
      summary: `Update the code of snippet ${name} on ${ctx.zone.name} (${input.modules.length} module(s))`,
      secret: ctx.auth.secret,
    }, () => putSnippetCode(ctx, name, input));
    return c.json({ snippet });
  })

  .delete('/:name', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const name = snippetName(c.req.param('name'));
    await existing(ctx, name);
    const rules = await listSnippetRules(ctx);
    const kept = rules.filter((rule) => rule.snippet_name !== name);
    await auditedWrite({
      actor: actorFrom(c),
      action: 'snippet.delete',
      targetScope: scope(ctx),
      summary: `Delete snippet ${name} from ${ctx.zone.name}${kept.length < rules.length ? ' and its rule' : ''}`,
      secret: ctx.auth.secret,
    }, async () => {
      // Cloudflare refuses to delete a snippet a rule still runs.
      if (kept.length < rules.length) await putSnippetRules(ctx, kept.map(asInput));
      await deleteSnippet(ctx, name);
    });
    return c.json({ deleted: true, name });
  });

export const snippetRuleRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .put('/', jsonBody(SnippetRulesSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    requireSnippets(ctx);
    const { rules } = c.req.valid('json');
    const [snippets, before] = await Promise.all([listSnippets(ctx), listSnippetRules(ctx)]);
    const names = new Set(snippets.map((snippet) => snippet.name));
    const unknown = rules.flatMap((rule, index) => names.has(rule.snippet_name) ? []
      : [{ path: `rules.${index}.snippet_name`, code: 'custom', message: `No snippet named '${rule.snippet_name}'` }]);
    if (unknown.length) throw new ApiError(400, 'Invalid request', { issues: unknown });
    const saved = await auditedWrite({
      actor: actorFrom(c),
      action: 'snippet_rules.update',
      targetScope: scope(ctx),
      summary: `Snippet rules on ${ctx.zone.name}: ${describeRuleChanges(before, rules)}`,
      secret: ctx.auth.secret,
    }, () => putSnippetRules(ctx, rules));
    return c.json({ rules: saved });
  });
