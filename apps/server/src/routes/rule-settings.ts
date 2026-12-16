import { UpdateManagedTransformsSchema, UrlNormalizationSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { auditedWrite } from '../services/dev-platform';
import {
  describeScope, managedTransforms, planTransformChanges, updateManagedTransforms, updateUrlNormalization, urlNormalization,
} from '../services/rule-settings';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Rules settings of a zone
//
//   GET   /api/zones/:zoneId/managed-transforms   { plan, transforms }  the transforms the plan allows
//   PATCH /api/zones/:zoneId/managed-transforms   { managed_request_headers?, managed_response_headers? }
//         turns transforms on or off; ones left out keep their state. Refused (422) when two conflicting
//         transforms would be on, and (404) for a transform the zone does not have.
//   GET   /api/zones/:zoneId/url-normalization    { type, scope }
//   PUT   /api/zones/:zoneId/url-normalization    { type, scope }
//
// Writes need `rulesets:write`; a write that changes nothing is not sent.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write';
const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;

export const managedTransformRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await managedTransforms(ctx));
  })

  .patch('/', jsonBody(UpdateManagedTransformsSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const before = await managedTransforms(ctx);
    const changes = planTransformChanges(before.transforms, c.req.valid('json'));
    if (!changes.length) return c.json({ ...before, changed: false });
    const on = changes.filter((change) => change.enabled).map((change) => change.transform.id);
    const off = changes.filter((change) => !change.enabled).map((change) => change.transform.id);
    const summary = [on.length ? `Turn on ${on.join(', ')}` : '', off.length ? `${on.length ? 'turn' : 'Turn'} off ${off.join(', ')}` : '']
      .filter(Boolean).join(' and ') + ` (managed transforms) on ${ctx.zone.name}`;
    const transforms = await auditedWrite({
      actor: actorFrom(c),
      action: 'managed_transforms.update',
      targetScope: scope(ctx),
      summary,
      secret: ctx.auth.secret,
    }, () => updateManagedTransforms(ctx, changes));
    return c.json({ plan: ctx.plan, transforms, changed: true });
  });

export const urlNormalizationRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await urlNormalization(ctx));
  })

  .put('/', jsonBody(UrlNormalizationSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const input = c.req.valid('json');
    const before = await urlNormalization(ctx);
    if (before.type === input.type && before.scope === input.scope) return c.json({ ...before, changed: false });
    const what = (value: { type: string; scope: Parameters<typeof describeScope>[0] }) =>
      `${value.type === 'rfc3986' ? 'RFC 3986' : 'Cloudflare'}, ${describeScope(value.scope)}`;
    const after = await auditedWrite({
      actor: actorFrom(c),
      action: 'url_normalization.update',
      targetScope: scope(ctx),
      summary: `Set URL normalization on ${ctx.zone.name} to ${what(input)} (was ${what(before)})`,
      secret: ctx.auth.secret,
    }, () => updateUrlNormalization(ctx, input));
    return c.json({ ...after, changed: true });
  });
