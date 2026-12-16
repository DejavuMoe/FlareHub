import { pattern } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { inspectCertificatePair } from '../lib/certificate-pem';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { audited, foreignHosts } from './certificates';

/**
 * Authenticated Origin Pulls with the zone's own client certificates. Three independent layers, the most specific
 * one winning for a hostname: per-hostname certificates, then the zone-level certificate, then Cloudflare's own
 * certificate (the `tls_client_auth` zone setting, switched on the SSL settings). This route covers the first two.
 * Mounted at `/api/zones/:zoneId/origin-pulls`.
 *
 * Cloudflare returns the private key (and the certificate) with every read of these certificates; neither ever
 * leaves this route.
 */

export interface CfClientAuthCertificate {
  id: string;
  certificate?: string;
  private_key?: string;
  issuer?: string;
  signature?: string;
  serial_number?: string;
  status?: string;
  expires_on?: string;
  uploaded_on?: string;
  enabled?: boolean;
}

export interface CfHostnameAssociation {
  hostname: string;
  cert_id?: string;
  enabled?: boolean | null;
  status?: string;
  cert_status?: string;
  expires_on?: string;
  issuer?: string;
  certificate?: string;
  private_key?: string;
  updated_at?: string;
}

/** Only what is safe to show: never the certificate body, never the key. */
export function serializeClientAuthCertificate(cert: CfClientAuthCertificate) {
  return {
    id: cert.id,
    issuer: cert.issuer ?? null,
    serialNumber: cert.serial_number ?? null,
    signature: cert.signature ?? null,
    status: cert.status ?? 'active',
    expiresOn: cert.expires_on ?? null,
    uploadedOn: cert.uploaded_on ?? null,
  };
}

export function serializeHostnameAssociation(association: CfHostnameAssociation) {
  return {
    hostname: association.hostname,
    certificateId: association.cert_id ?? null,
    enabled: association.enabled ?? null,
    status: association.status ?? null,
    updatedAt: association.updated_at ?? null,
  };
}

const zonePath = (ctx: ZoneContext, sub: string) => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}${sub}`;
const BASE = '/origin_tls_client_auth';
const pemText = (max: number) => z.string().trim().min(1).max(max);
const PairSchema = z.object({ certificate: pemText(65_536), privateKey: pemText(32_768) }).strict();
const EnableSchema = z.object({ enabled: z.boolean() }).strict();
const AssociationSchema = z
  .object({
    config: z
      .array(
        z.object({
          hostname: z.string().trim().toLowerCase().max(253).regex(...pattern('wildcardHostname')),
          certificateId: z.string().trim().min(1).max(36),
          /** `null` removes the association. */
          enabled: z.boolean().nullable(),
        }).strict(),
      )
      .min(1)
      .max(100)
      .refine((config) => new Set(config.map((entry) => entry.hostname)).size === config.length, 'Each hostname may appear once'),
  })
  .strict();

/** A pair that will be presented to the origin: its hostnames do not matter, the rest does. */
function checkPair(body: { certificate: string; privateKey: string }) {
  return inspectCertificatePair(body.certificate, body.privateKey);
}

async function bestEffort<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof CloudflareApiError) return null;
    throw err;
  }
}

export const originPullRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const [global, zoneLevel, zoneCertificates, hostnameCertificates, associations] = await Promise.all([
      bestEffort(async () => (await cfFetch<{ value?: string }>(ctx.auth, zonePath(ctx, '/settings/tls_client_auth'))).result?.value ?? null),
      bestEffort(async () => (await cfFetch<{ enabled?: boolean }>(ctx.auth, zonePath(ctx, `${BASE}/settings`))).result?.enabled ?? false),
      cfFetchAll<CfClientAuthCertificate>(ctx.auth, zonePath(ctx, BASE), { maxPages: 4 }),
      cfFetchAll<CfClientAuthCertificate>(ctx.auth, zonePath(ctx, `${BASE}/hostnames/certificates`), { maxPages: 4 }),
      // Without a status Cloudflare lists only active associations; ones still deploying matter as much.
      cfFetchAll<CfHostnameAssociation>(ctx.auth, zonePath(ctx, `${BASE}/hostnames`), { query: { status: 'all' }, maxPages: 10 }),
    ]);
    return c.json({
      zone: { name: ctx.zone.name },
      global: global === 'on' || global === 'off' ? global : null,
      zoneLevel: { enabled: zoneLevel },
      zoneCertificates: zoneCertificates.filter((cert) => cert.status !== 'deleted').map(serializeClientAuthCertificate),
      hostnameCertificates: hostnameCertificates.filter((cert) => cert.status !== 'deleted').map(serializeClientAuthCertificate),
      associations: associations
        .filter((association) => association.status !== 'deleted')
        .sort((a, b) => a.hostname.localeCompare(b.hostname))
        .map(serializeHostnameAssociation),
    });
  })

  /** Zone-level AOP with the zone's own certificate. Turning it off can take the site down, so it needs confirmation. */
  .put('/zone-level', jsonBody(EnableSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const { enabled } = c.req.valid('json');
    if (!enabled && c.req.query('confirm') !== 'true') {
      throw new ApiError(409, 'Without zone-level Authenticated Origin Pulls Cloudflare stops presenting your certificate; an origin that requires it refuses every request. Resend with ?confirm=true.', {
        requiresConfirmation: true,
      });
    }
    const result = await audited(ctx, actorFrom(c), 'origin_pulls.zone_level', `${enabled ? 'Enabled' : 'Disabled'} zone-level Authenticated Origin Pulls`, async () =>
      (await cfFetch<{ enabled?: boolean }>(ctx.auth, zonePath(ctx, `${BASE}/settings`), { method: 'PUT', body: { enabled } })).result);
    return c.json({ zoneLevel: { enabled: result?.enabled ?? enabled } });
  })

  .post('/zone-certificates', jsonBody(PairSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const inspected = checkPair(body);
    const cert = await audited(ctx, actorFrom(c), 'origin_pulls.zone_certificate.upload',
      `Uploaded a zone-level origin pull certificate issued by ${inspected.issuer} (expires ${inspected.expiresOn.slice(0, 10)})`, async () =>
        (await cfFetch<CfClientAuthCertificate>(ctx.auth, zonePath(ctx, BASE), {
          method: 'POST', body: { certificate: body.certificate, private_key: body.privateKey },
        })).result);
    return c.json({ certificate: serializeClientAuthCertificate(cert) }, 201);
  })

  .delete('/zone-certificates/:certificateId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, 'Deleting the zone-level certificate stops Cloudflare presenting it to the origin. Resend with ?confirm=true.', {
        requiresConfirmation: true,
      });
    }
    await audited(ctx, actorFrom(c), 'origin_pulls.zone_certificate.delete', `Deleted zone-level origin pull certificate ${certificateId}`, async () =>
      cfFetch(ctx.auth, zonePath(ctx, `${BASE}/${certificateId}`), { method: 'DELETE' }));
    return c.json({ ok: true });
  })

  .post('/hostname-certificates', jsonBody(PairSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const inspected = checkPair(body);
    const cert = await audited(ctx, actorFrom(c), 'origin_pulls.hostname_certificate.upload',
      `Uploaded a per-hostname origin pull certificate issued by ${inspected.issuer} (expires ${inspected.expiresOn.slice(0, 10)})`, async () =>
        (await cfFetch<CfClientAuthCertificate>(ctx.auth, zonePath(ctx, `${BASE}/hostnames/certificates`), {
          method: 'POST', body: { certificate: body.certificate, private_key: body.privateKey },
        })).result);
    return c.json({ certificate: serializeClientAuthCertificate(cert) }, 201);
  })

  /** A certificate still tied to hostnames is not deleted: those hostnames would silently fall back to another layer. */
  .delete('/hostname-certificates/:certificateId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const associations = await cfFetchAll<CfHostnameAssociation>(ctx.auth, zonePath(ctx, `${BASE}/hostnames`), { query: { status: 'all' }, maxPages: 10 });
    const inUse = associations.filter((association) => association.cert_id === certificateId && association.status !== 'deleted' && association.enabled !== null);
    if (inUse.length) {
      throw new ApiError(409, `This certificate is still used for ${inUse.map((association) => association.hostname).join(', ')}; remove those hostnames first.`, {
        code: 'certificate_in_use',
        hostnames: inUse.map((association) => association.hostname),
      });
    }
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, 'Deleting a certificate cannot be undone without its private key. Resend with ?confirm=true.', { requiresConfirmation: true });
    }
    await audited(ctx, actorFrom(c), 'origin_pulls.hostname_certificate.delete', `Deleted per-hostname origin pull certificate ${certificateId}`, async () =>
      cfFetch(ctx.auth, zonePath(ctx, `${BASE}/hostnames/certificates/${certificateId}`), { method: 'DELETE' }));
    return c.json({ ok: true });
  })

  /**
   * Ties hostnames to certificates, switches them on or off, or (`enabled: null`) removes them. Anything that stops a
   * hostname presenting its certificate needs confirmation.
   */
  .put('/hostnames', jsonBody(AssociationSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const { config } = c.req.valid('json');
    const foreign = foreignHosts(ctx.zone.name, config.map((entry) => entry.hostname));
    if (foreign.length) throw new ApiError(400, `Not hostnames of ${ctx.zone.name}: ${foreign.join(', ')}`, { code: 'hostname_foreign', hostnames: foreign });
    if (config.some((entry) => entry.hostname.startsWith('*.'))) {
      throw new ApiError(400, 'Per-hostname origin pulls take exact hostnames, not wildcards', { code: 'hostname_wildcard' });
    }
    const weakening = config.filter((entry) => entry.enabled !== true).map((entry) => entry.hostname);
    if (weakening.length && c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Cloudflare stops presenting a client certificate for ${weakening.join(', ')}; an origin that requires one refuses those requests. Resend with ?confirm=true.`, {
        requiresConfirmation: true,
        hostnames: weakening,
      });
    }
    const describe = (entry: (typeof config)[number]) =>
      `${entry.hostname} ${entry.enabled === null ? 'removed' : `${entry.enabled ? 'on' : 'off'} with ${entry.certificateId}`}`;
    const result = await audited(ctx, actorFrom(c), 'origin_pulls.hostnames', `Per-hostname origin pulls: ${config.map(describe).join('; ')}`, async () =>
      (await cfFetch<CfHostnameAssociation[]>(ctx.auth, zonePath(ctx, `${BASE}/hostnames`), {
        method: 'PUT',
        body: { config: config.map((entry) => ({ hostname: entry.hostname, cert_id: entry.certificateId, enabled: entry.enabled })) },
      })).result);
    return c.json({ associations: (Array.isArray(result) ? result : []).map(serializeHostnameAssociation) });
  });
