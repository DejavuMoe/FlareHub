import { pattern } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { generateKeyAndCsr } from '../lib/csr';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { audited, foreignHosts } from './certificates';

/**
 * mTLS client certificates, issued by the Cloudflare managed CA for devices and services that call the zone, and
 * the hostnames on which Cloudflare asks visitors for one. Asking is not enforcing: a WAF custom rule decides what
 * happens to requests without a valid certificate. Mounted at `/api/zones/:zoneId/client-certificates`.
 */

export interface CfClientCertificate {
  id: string;
  certificate?: string;
  certificate_authority?: { id?: string; name?: string };
  common_name?: string;
  organization?: string;
  organizational_unit?: string;
  country?: string;
  state?: string;
  location?: string;
  csr?: string;
  expires_on?: string;
  issued_on?: string;
  fingerprint_sha256?: string;
  serial_number?: string;
  signature?: string;
  ski?: string;
  status?: string;
  validity_days?: number;
}

export function serializeClientCertificate(cert: CfClientCertificate) {
  return {
    id: cert.id,
    commonName: cert.common_name ?? null,
    organization: [cert.organization, cert.organizational_unit].filter(Boolean).join(' / ') || null,
    certificateAuthority: cert.certificate_authority?.name ?? null,
    status: cert.status ?? 'active',
    issuedOn: cert.issued_on ?? null,
    expiresOn: cert.expires_on ?? null,
    validityDays: cert.validity_days ?? null,
    serialNumber: cert.serial_number ?? null,
    fingerprintSha256: cert.fingerprint_sha256 ?? null,
    /** Public: the certificate is what the client presents. */
    pem: cert.certificate ?? null,
  };
}

const STATUSES = ['all', 'active', 'pending_reactivation', 'pending_revocation', 'revoked'] as const;
const zonePath = (ctx: ZoneContext, sub: string) => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}${sub}`;
/** Fifteen years, the longest Cloudflare's own CAs issue for. */
export const CLIENT_CERTIFICATE_MAX_DAYS = 5475;
const Validity = z.number().int().min(1).max(CLIENT_CERTIFICATE_MAX_DAYS);
/** Cloudflare's managed CA takes a common name of any shape; keep it printable and short. */
const CommonName = z.string().trim().min(1).max(64).regex(...pattern('printableAscii'));

const CreateSchema = z.union([
  // FlareHub makes the key and the CSR; the key is returned once.
  z.object({ commonName: CommonName, keyType: z.enum(['rsa', 'ecc']).default('rsa'), validityDays: Validity }).strict(),
  // The caller keeps its own key and sends only the CSR.
  z.object({ csr: z.string().trim().min(1).max(16_384).regex(/-----BEGIN (NEW )?CERTIFICATE REQUEST-----/, 'Not a PEM certificate request'), validityDays: Validity }).strict(),
]);

const HostnamesSchema = z
  .object({
    hostnames: z.array(z.string().trim().toLowerCase().max(253).regex(...pattern('wildcardHostname'))).max(500),
  })
  .strict()
  .refine((body) => new Set(body.hostnames).size === body.hostnames.length, 'Each hostname may appear once');

async function hostnamesOf(ctx: ZoneContext): Promise<string[] | null> {
  try {
    const { result } = await cfFetch<{ hostnames?: string[] | null }>(ctx.auth, zonePath(ctx, '/certificate_authorities/hostname_associations'));
    return [...(result?.hostnames ?? [])].sort();
  } catch (err) {
    if (err instanceof CloudflareApiError) return null;
    throw err;
  }
}

export const clientCertificateRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const status = STATUSES.find((value) => value === c.req.query('status')) ?? 'all';
    const [certificates, hostnames] = await Promise.all([
      cfFetchAll<CfClientCertificate>(ctx.auth, zonePath(ctx, '/client_certificates'), { query: { status, per_page: 50 }, maxPages: 20 }),
      hostnamesOf(ctx),
    ]);
    return c.json({
      zone: { name: ctx.zone.name, plan: ctx.plan },
      certificates: certificates.map(serializeClientCertificate),
      /** null when Cloudflare would not say. */
      hostnames,
    });
  })

  .post('/', jsonBody(CreateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const generated = 'commonName' in body ? await generateKeyAndCsr(body.commonName, body.keyType) : null;
    const csr = generated?.csr ?? ('csr' in body ? body.csr : '');
    const subject = 'commonName' in body ? `"${body.commonName}" (${body.keyType}, key made by FlareHub)` : 'a CSR supplied by the caller';
    const issued = await audited(ctx, actorFrom(c), 'client_certificate.create', `Issued an mTLS client certificate for ${subject}, ${body.validityDays} days`, async () =>
      (await cfFetch<CfClientCertificate>(ctx.auth, zonePath(ctx, '/client_certificates'), {
        method: 'POST', body: { csr, validity_days: body.validityDays },
      })).result);
    // A generated key exists only in this response.
    c.header('Cache-Control', 'no-store');
    return c.json({ certificate: serializeClientCertificate(issued), privateKey: generated?.privateKey ?? null }, 201);
  })

  /** Undoes a revocation that Cloudflare has not finished yet. */
  .post('/:certificateId/reactivate', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const cert = await audited(ctx, actorFrom(c), 'client_certificate.reactivate', `Reactivated mTLS client certificate ${certificateId}`, async () =>
      (await cfFetch<CfClientCertificate>(ctx.auth, zonePath(ctx, `/client_certificates/${certificateId}`), { method: 'PATCH', body: { reactivate: true } })).result);
    return c.json({ certificate: serializeClientCertificate(cert) });
  })

  .delete('/:certificateId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const certificateId = seg('certificateId', c.req.param('certificateId'));
    const current = (await cfFetch<CfClientCertificate>(ctx.auth, zonePath(ctx, `/client_certificates/${certificateId}`))).result;
    const name = current.common_name ?? certificateId;
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Revoking "${name}" locks out every client that presents it, once a WAF rule checks for revoked certificates. Resend with ?confirm=true.`, {
        requiresConfirmation: true,
        commonName: current.common_name ?? null,
      });
    }
    const cert = await audited(ctx, actorFrom(c), 'client_certificate.revoke', `Revoked mTLS client certificate "${name}" (${certificateId})`, async () =>
      (await cfFetch<CfClientCertificate>(ctx.auth, zonePath(ctx, `/client_certificates/${certificateId}`), { method: 'DELETE' })).result);
    return c.json({ certificate: serializeClientCertificate(cert ?? { ...current, status: 'pending_revocation' }) });
  })

  /**
   * Replaces the set of hostnames on which Cloudflare asks for a client certificate. Taking a hostname out needs
   * confirmation: a WAF rule that requires a verified certificate there then blocks every request.
   */
  .put('/hostnames', jsonBody(HostnamesSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const { hostnames } = c.req.valid('json');
    const foreign = foreignHosts(ctx.zone.name, hostnames);
    if (foreign.length) throw new ApiError(400, `Not hostnames of ${ctx.zone.name}: ${foreign.join(', ')}`, { code: 'hostname_foreign', hostnames: foreign });
    const current = await hostnamesOf(ctx);
    const removed = (current ?? []).filter((hostname) => !hostnames.includes(hostname));
    if (removed.length && c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Cloudflare stops asking for client certificates on ${removed.join(', ')}. Resend with ?confirm=true.`, {
        requiresConfirmation: true,
        removed,
      });
    }
    const added = hostnames.filter((hostname) => !(current ?? []).includes(hostname));
    const summary = [added.length && `added ${added.join(', ')}`, removed.length && `removed ${removed.join(', ')}`].filter(Boolean).join('; ') || 'no change';
    const result = await audited(ctx, actorFrom(c), 'client_certificate.hostnames', `mTLS hostnames: ${summary}`, async () =>
      (await cfFetch<{ hostnames?: string[] | null }>(ctx.auth, zonePath(ctx, '/certificate_authorities/hostname_associations'), {
        method: 'PUT', body: { hostnames },
      })).result);
    return c.json({ hostnames: [...(result?.hostnames ?? hostnames)].sort() });
  });
