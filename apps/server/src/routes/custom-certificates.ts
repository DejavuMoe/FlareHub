import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { inspectCertificatePair } from '../lib/certificate-pem';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { audited } from './certificates';

/**
 * Custom certificates: certificates bought elsewhere and uploaded with their key, served at the edge in place of
 * the ones Cloudflare issues (Business and Enterprise). Keyless SSL servers are listed read-only.
 * Mounted at `/api/zones/:zoneId/custom-certificates`.
 */

export interface CfCustomCertificate {
  id: string;
  hosts?: string[];
  issuer?: string;
  signature?: string;
  status?: string;
  bundle_method?: string;
  geo_restrictions?: { label?: string };
  policy_restrictions?: string;
  priority?: number;
  expires_on?: string;
  uploaded_on?: string;
  modified_on?: string;
  keyless_server?: { name?: string; host?: string };
}

interface CfKeylessServer {
  id: string;
  name?: string;
  host?: string;
  port?: number;
  status?: string;
  enabled?: boolean;
  permissions?: string[];
  tunnel?: { private_ip?: string; vnet_id?: string };
}

export function serializeCustomCertificate(cert: CfCustomCertificate) {
  return {
    id: cert.id,
    hosts: cert.hosts ?? [],
    issuer: cert.issuer ?? null,
    signature: cert.signature ?? null,
    status: cert.status ?? 'active',
    bundleMethod: cert.bundle_method ?? null,
    geoRestriction: cert.geo_restrictions?.label ?? null,
    policy: cert.policy_restrictions ?? null,
    priority: cert.priority ?? null,
    expiresOn: cert.expires_on ?? null,
    uploadedOn: cert.uploaded_on ?? null,
    keylessServer: cert.keyless_server?.name ?? cert.keyless_server?.host ?? null,
  };
}

function serializeKeyless(server: CfKeylessServer) {
  return {
    id: server.id,
    name: server.name ?? server.host ?? server.id,
    host: server.host ?? null,
    port: server.port ?? null,
    status: server.status ?? null,
    enabled: server.enabled ?? false,
    tunnel: server.tunnel?.private_ip ? { privateIp: server.tunnel.private_ip, vnetId: server.tunnel.vnet_id ?? null } : null,
  };
}

/** Cloudflare uses priority 1 first, as in its certificate priority table. */
const byPriority = (a: CfCustomCertificate, b: CfCustomCertificate) =>
  (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER);

const zonePath = (ctx: ZoneContext, sub: string) => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}${sub}`;
const PAID = new Set(['business', 'enterprise']);

const pemText = (max: number) => z.string().trim().min(1).max(max);
const BundleMethod = z.enum(['ubiquitous', 'optimal', 'force']);

const UploadSchema = z
  .object({
    certificate: pemText(65_536),
    privateKey: pemText(32_768),
    bundleMethod: BundleMethod.default('ubiquitous'),
    /** `sni_custom` serves clients that send SNI (every current one); `legacy_custom` also answers the rest. */
    type: z.enum(['sni_custom', 'legacy_custom']).default('sni_custom'),
    /** Geo Key Manager: where the private key may be held. */
    geoRestriction: z.enum(['us', 'eu', 'highest_security']).optional(),
  })
  .strict();

const ReplaceSchema = z
  .object({ certificate: pemText(65_536).optional(), privateKey: pemText(32_768).optional(), bundleMethod: BundleMethod.optional() })
  .strict()
  .refine((body) => Boolean(body.certificate) === Boolean(body.privateKey), 'Send the new certificate together with its private key')
  .refine((body) => body.certificate || body.bundleMethod, 'Nothing to change');

const PrioritySchema = z.object({ order: z.array(z.string().trim().min(1).max(36)).min(1).max(100) }).strict()
  .refine((body) => new Set(body.order).size === body.order.length, 'Each certificate may appear once');

export const customCertificateRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const paid = PAID.has(ctx.plan);
    // How many the zone may hold; zero on plans without custom certificates. Best effort: the list never waits on it.
    let quota: number | null = null;
    try {
      const { result } = await cfFetch<{ meta?: { custom_certificate_quota?: number } }>(ctx.auth, zonePath(ctx, ''));
      if (typeof result?.meta?.custom_certificate_quota === 'number') quota = result.meta.custom_certificate_quota;
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
    }
    let certificates: CfCustomCertificate[] = [];
    try {
      certificates = await cfFetchAll<CfCustomCertificate>(ctx.auth, zonePath(ctx, '/custom_certificates'), { maxPages: 4 });
    } catch (err) {
      // Zones on plans without custom certificates may answer with an error; for them the list is simply empty.
      if (!(err instanceof CloudflareApiError) || paid) throw err;
    }
    // Keyless SSL is an Enterprise feature; other plans are not asked.
    let keyless: CfKeylessServer[] = [];
    if (ctx.plan === 'enterprise') {
      try {
        keyless = await cfFetchAll<CfKeylessServer>(ctx.auth, zonePath(ctx, '/keyless_certificates'), { maxPages: 2 });
      } catch (err) {
        if (!(err instanceof CloudflareApiError)) throw err;
      }
    }
    return c.json({
      zone: { name: ctx.zone.name, plan: ctx.plan },
      available: paid,
      quota: quota ?? (paid ? null : 0),
      certificates: certificates.sort(byPriority).map(serializeCustomCertificate),
      keyless: keyless.map(serializeKeyless),
    });
  })

  .post('/', jsonBody(UploadSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const inspected = inspectCertificatePair(body.certificate, body.privateKey, { zoneName: ctx.zone.name });
    const cert = await audited(ctx, actorFrom(c), 'custom_certificate.upload',
      `Uploaded a custom certificate for ${inspected.hosts.join(', ')} (${body.type}, expires ${inspected.expiresOn.slice(0, 10)})`, async () =>
        (await cfFetch<CfCustomCertificate>(ctx.auth, zonePath(ctx, '/custom_certificates'), {
          method: 'POST',
          body: {
            certificate: body.certificate, private_key: body.privateKey, bundle_method: body.bundleMethod, type: body.type,
            ...(body.geoRestriction ? { geo_restrictions: { label: body.geoRestriction } } : {}),
          },
        })).result);
    return c.json({ certificate: serializeCustomCertificate(cert) }, 201);
  })

  /** Re-prioritize: `order` lists certificate ids, the one to use first at the top. */
  .put('/priority', jsonBody(PrioritySchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const { order } = c.req.valid('json');
    const result = await audited(ctx, actorFrom(c), 'custom_certificate.prioritize', `Re-prioritized custom certificates: ${order.join(' > ')}`, async () =>
      (await cfFetch<CfCustomCertificate[]>(ctx.auth, zonePath(ctx, '/custom_certificates/prioritize'), {
        method: 'PUT',
        body: { certificates: order.map((id, index) => ({ id, priority: index + 1 })) },
      })).result);
    return c.json({ certificates: (Array.isArray(result) ? result : []).sort(byPriority).map(serializeCustomCertificate) });
  })

  /** Renewal: a new certificate with its key, or another bundle method. A modern (SNI) certificate comes back with a new id. */
  .patch('/:certificateId', jsonBody(ReplaceSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const body = c.req.valid('json');
    const inspected = body.certificate && body.privateKey
      ? inspectCertificatePair(body.certificate, body.privateKey, { zoneName: ctx.zone.name }) : null;
    const summary = inspected
      ? `Replaced custom certificate ${certificateId} with one for ${inspected.hosts.join(', ')} (expires ${inspected.expiresOn.slice(0, 10)})`
      : `Changed the bundle method of custom certificate ${certificateId} to ${body.bundleMethod}`;
    const cert = await audited(ctx, actorFrom(c), 'custom_certificate.replace', summary, async () =>
      (await cfFetch<CfCustomCertificate>(ctx.auth, zonePath(ctx, `/custom_certificates/${certificateId}`), {
        method: 'PATCH',
        body: {
          ...(body.certificate ? { certificate: body.certificate, private_key: body.privateKey } : {}),
          ...(body.bundleMethod ? { bundle_method: body.bundleMethod } : {}),
        },
      })).result);
    return c.json({ certificate: serializeCustomCertificate(cert) });
  })

  .delete('/:certificateId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const current = (await cfFetch<CfCustomCertificate>(ctx.auth, zonePath(ctx, `/custom_certificates/${certificateId}`))).result;
    const hosts = (current.hosts ?? []).join(', ');
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Deleting this certificate hands ${hosts || 'its hostnames'} back to Cloudflare's own certificates, or to none; it cannot be undone without the private key. Resend with ?confirm=true.`, {
        requiresConfirmation: true,
        hosts: current.hosts ?? [],
      });
    }
    await audited(ctx, actorFrom(c), 'custom_certificate.delete', `Deleted custom certificate ${certificateId} (${hosts})`, async () =>
      cfFetch(ctx.auth, zonePath(ctx, `/custom_certificates/${certificateId}`), { method: 'DELETE' }));
    return c.json({ ok: true });
  });
