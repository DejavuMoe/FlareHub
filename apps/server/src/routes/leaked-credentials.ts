import type { CredentialDetectionResult, LeakedCredentialsView, SecurityStatusResult } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { assertPathSegment, auditedWrite } from '../services/dev-platform';
import {
  DETECTIONS_PATH, DetectionSchema, StatusSchema, customDetectionsAvailable, describeDetection, detectionBody, listDetections,
  readLeakedCredentials, serializeDetection,
} from '../services/leaked-credentials';
import { applyResourceChange } from '../services/snapshots';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { zonePath } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// Leaked credentials detection — `/api/zones/:zoneId/leaked-credentials`
//
//   GET                     { enabled, customAvailable, detections | null, fields }
//   PUT    /status          { enabled }  snapshotted (rollback from the Snapshots tab)
//   POST   /detections      { username, password? }  Enterprise only
//   PUT    /detections/:id  { username, password? }
//   DELETE /detections/:id
//
// Writes need `tweaks:write`, like the hidden tweak that turned the detection on before. Every write is audited.
// ---------------------------------------------------------------------------------------

const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;

function requireCustom(ctx: ZoneContext) {
  if (!customDetectionsAvailable(ctx.plan)) throw new ApiError(400, 'Custom detection locations are available on Enterprise plans');
}

async function findDetection(ctx: ZoneContext, id: string) {
  const detection = (await listDetections(ctx)).find((item) => item.id === id);
  if (!detection) throw new ApiError(404, 'Detection not found');
  return detection;
}

export const leakedCredentialRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, ...await readLeakedCredentials(ctx) } satisfies LeakedCredentialsView);
  })

  .put('/status', jsonBody(StatusSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { enabled } = c.req.valid('json');
    const result = await applyResourceChange(ctx, { type: 'leaked_credential_checks' }, { enabled }, {
      actor: actorFrom(c),
      action: 'leaked_credentials.status',
      summary: `${enabled ? 'Turn on' : 'Turn off'} leaked credentials detection`,
    });
    return c.json({ enabled: Boolean((result.after as { enabled?: boolean } | undefined)?.enabled ?? enabled), snapshotId: result.snapshotId, changed: result.changed } satisfies SecurityStatusResult);
  })

  .post('/detections', jsonBody(DetectionSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    requireCustom(ctx);
    const input = c.req.valid('json');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'leaked_credentials.detection.create',
      targetScope: scope(ctx),
      summary: `Add a leaked credentials detection on ${ctx.zone.name}: ${describeDetection(input)}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, DETECTIONS_PATH), { method: 'POST', body: detectionBody(input), priority: ctx.priority }));
    const detection = serializeDetection(result);
    if (!detection) throw new ApiError(502, 'Cloudflare did not return the detection');
    return c.json({ detection } satisfies CredentialDetectionResult, 201);
  })

  .put('/detections/:detectionId', jsonBody(DetectionSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    requireCustom(ctx);
    const id = assertPathSegment('detectionId', c.req.param('detectionId'));
    const input = c.req.valid('json');
    const before = await findDetection(ctx, id);
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'leaked_credentials.detection.update',
      targetScope: scope(ctx),
      summary: `Change a leaked credentials detection on ${ctx.zone.name} from ${describeDetection(before)} to ${describeDetection(input)}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, `${DETECTIONS_PATH}/${id}`), { method: 'PUT', body: detectionBody(input), priority: ctx.priority }));
    return c.json({ detection: serializeDetection(result) ?? { id, username: input.username, password: input.password ?? null } } satisfies CredentialDetectionResult);
  })

  .delete('/detections/:detectionId', async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    requireCustom(ctx);
    const id = assertPathSegment('detectionId', c.req.param('detectionId'));
    const before = await findDetection(ctx, id);
    await auditedWrite({
      actor: actorFrom(c),
      action: 'leaked_credentials.detection.delete',
      targetScope: scope(ctx),
      summary: `Remove a leaked credentials detection from ${ctx.zone.name}: ${describeDetection(before)}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, `${DETECTIONS_PATH}/${id}`), { method: 'DELETE', priority: ctx.priority }));
    return c.json({ deleted: id });
  });
