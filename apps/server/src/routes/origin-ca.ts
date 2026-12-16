import { pattern } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { cfFetch, cfFetchAll } from '../cloudflare/client';
import { generateKeyAndCsr } from '../lib/csr';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { audited, foreignHosts } from './certificates';

/**
 * Origin CA certificates: free certificates signed by Cloudflare, trusted only by Cloudflare, for the connection
 * between Cloudflare and the origin (what Full (strict) checks). Mounted at `/api/zones/:zoneId/origin-certificates`.
 *
 * Creating one makes the key pair here. The private key is returned in that one response and kept nowhere, exactly
 * like the dashboard, which shows it once.
 */

export interface CfOriginCertificate {
  id: string;
  hostnames?: string[];
  expires_on?: string;
  request_type?: string;
  requested_validity?: number;
  certificate?: string;
}

/** Origin CA reports times the way Go prints them (`2040-01-02 03:04:05 +0000 UTC`); everything else here is ISO. */
function isoTime(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value.replace(/ \+0000 UTC$/, 'Z').replace(' ', 'T'));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function serializeOriginCertificate(cert: CfOriginCertificate) {
  return {
    id: cert.id,
    hostnames: cert.hostnames ?? [],
    expiresOn: isoTime(cert.expires_on),
    keyType: cert.request_type === 'origin-ecc' ? 'ecc' : cert.request_type === 'origin-rsa' ? 'rsa' : cert.request_type ?? null,
    validityDays: cert.requested_validity ?? null,
  };
}

/** The validity periods Origin CA offers, 7 days to 15 years. */
export const ORIGIN_VALIDITY_DAYS = [7, 30, 90, 365, 730, 1095, 5475] as const;

const CreateSchema = z
  .object({
    hostnames: z.array(z.string().trim().toLowerCase().regex(...pattern('wildcardHostname'))).min(1).max(100),
    keyType: z.enum(['rsa', 'ecc']).default('rsa'),
    validityDays: z.union(ORIGIN_VALIDITY_DAYS.map((days) => z.literal(days))).default(5475),
  })
  .strict();

/** A certificate belongs to the zone when it covers at least one of its hostnames; that is also how Cloudflare lists them. */
const belongsToZone = (ctx: ZoneContext, cert: CfOriginCertificate) =>
  (cert.hostnames ?? []).length > foreignHosts(ctx.zone.name, cert.hostnames ?? []).length;

export const originCaRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const certificates = await cfFetchAll<CfOriginCertificate>(ctx.auth, '/certificates', { query: { zone_id: ctx.zone.cfZoneId }, maxPages: 4 });
    return c.json({ zone: { name: ctx.zone.name }, certificates: certificates.map(serializeOriginCertificate) });
  })

  .post('/', jsonBody(CreateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const hostnames = [...new Set(body.hostnames)];
    const foreign = foreignHosts(ctx.zone.name, hostnames);
    if (foreign.length) throw new ApiError(400, `Not part of ${ctx.zone.name}: ${foreign.join(', ')}`);

    const { csr, privateKey } = await generateKeyAndCsr(hostnames[0]!.replace(/^\*\./, ''), body.keyType);
    const issued = await audited(ctx, actorFrom(c), 'origin_certificate.create',
      `Issued an Origin CA certificate (${body.keyType}, ${body.validityDays} days) for ${hostnames.join(', ')}`, async () =>
        (await cfFetch<CfOriginCertificate>(ctx.auth, '/certificates', {
          method: 'POST',
          body: { csr, hostnames, request_type: body.keyType === 'ecc' ? 'origin-ecc' : 'origin-rsa', requested_validity: body.validityDays },
        })).result);
    if (!issued.certificate) throw new ApiError(502, 'Cloudflare issued the certificate but did not return it');
    // The key exists only in this response; nothing may keep a copy on the way.
    c.header('Cache-Control', 'no-store');
    return c.json({ certificate: serializeOriginCertificate(issued), pem: issued.certificate, privateKey }, 201);
  })

  .delete('/:certificateId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const current = (await cfFetch<CfOriginCertificate>(ctx.auth, `/certificates/${certificateId}`)).result;
    // Certificate ids are account-wide; someone scoped to this zone must not reach another zone's certificate.
    if (!belongsToZone(ctx, current)) throw new ApiError(404, 'No such certificate on this zone');
    const hosts = (current.hostnames ?? []).join(', ');
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Revoking cannot be undone. An origin still serving this certificate (${hosts}) fails Full (strict) until it gets a new one; resend with ?confirm=true.`, {
        requiresConfirmation: true,
        hostnames: current.hostnames ?? [],
      });
    }
    await audited(ctx, actorFrom(c), 'origin_certificate.revoke', `Revoked Origin CA certificate ${certificateId} (${hosts})`, async () =>
      cfFetch(ctx.auth, `/certificates/${certificateId}`, { method: 'DELETE' }));
    return c.json({ ok: true });
  });
