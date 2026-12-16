import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type Actor, type ZoneContext } from '../services/zone-context';

/**
 * Edge certificates of a zone, like the dashboard's SSL/TLS → Edge Certificates: the certificate packs Cloudflare
 * serves to visitors (Universal, Advanced, custom), their validation state, ordering and removing advanced packs.
 * Mounted at `/api/zones/:zoneId/certificates`.
 */

interface CfCertificate {
  id: string;
  hosts?: string[];
  issuer?: string;
  signature?: string;
  status?: string;
  expires_on?: string;
  uploaded_on?: string;
}

interface CfValidationRecord {
  txt_name?: string;
  txt_value?: string;
  http_url?: string;
  http_body?: string;
  emails?: string[];
}

export interface CfCertificatePack {
  id: string;
  type: string;
  hosts?: string[];
  status: string;
  validation_method?: string;
  validity_days?: number;
  certificate_authority?: string;
  cloudflare_branding?: boolean;
  primary_certificate?: string;
  certificates?: CfCertificate[];
  validation_records?: CfValidationRecord[];
  validation_errors?: Array<{ message?: string }>;
  created_on?: string;
}

/** A pack is one certificate order; visitors are served its primary certificate. */
export function serializePack(pack: CfCertificatePack) {
  const certificates = pack.certificates ?? [];
  const primary = certificates.find((cert) => cert.id === pack.primary_certificate) ?? certificates[0];
  const expiries = certificates.map((cert) => cert.expires_on).filter((value): value is string => Boolean(value)).sort();
  return {
    id: pack.id,
    type: pack.type,
    hosts: pack.hosts ?? primary?.hosts ?? [],
    status: pack.status,
    certificateAuthority: pack.certificate_authority ?? null,
    validationMethod: pack.validation_method ?? null,
    validityDays: pack.validity_days ?? null,
    issuer: primary?.issuer ?? null,
    signature: primary?.signature ?? null,
    // The pack stops working when its last certificate runs out.
    expiresOn: expiries.at(-1) ?? null,
    createdOn: pack.created_on ?? null,
    validationRecords: (pack.validation_records ?? []).map((record) => ({
      txtName: record.txt_name ?? null,
      txtValue: record.txt_value ?? null,
      httpUrl: record.http_url ?? null,
      httpBody: record.http_body ?? null,
      emails: record.emails ?? [],
    })),
    validationErrors: (pack.validation_errors ?? []).map((error) => error.message).filter((message): message is string => Boolean(message)),
    // Universal SSL is switched on and off as a whole (SSL settings); only ordered packs can be removed one by one.
    deletable: pack.type !== 'universal',
  };
}

const packsPath = (ctx: ZoneContext) => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}/ssl/certificate_packs`;

export const CERTIFICATE_AUTHORITIES = ['google', 'lets_encrypt', 'ssl_com'] as const;

export const HOSTNAME = /^(\*\.)?(?=.{1,253}$)(?!-)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}$/;

const OrderSchema = z
  .object({
    hosts: z.array(z.string().trim().toLowerCase().regex(HOSTNAME, 'Enter hostnames such as example.com or *.example.com')).min(1).max(50),
    certificateAuthority: z.enum(CERTIFICATE_AUTHORITIES).default('google'),
    validationMethod: z.enum(['txt', 'http', 'email']).default('txt'),
    validityDays: z.union([z.literal(14), z.literal(30), z.literal(90), z.literal(365)]).default(90),
    cloudflareBranding: z.boolean().default(false),
  })
  .strict();

/** The hostnames that are neither the zone itself nor below it. */
export function foreignHosts(zoneName: string, hosts: string[]): string[] {
  const zone = zoneName.toLowerCase();
  return hosts.filter((host) => {
    const bare = host.toLowerCase().replace(/^\*\./, '');
    return bare !== zone && !bare.endsWith(`.${zone}`);
  });
}

/** Runs a write against Cloudflare and records it, whether it worked or not. */
export async function audited<T>(ctx: ZoneContext, actor: Actor, action: string, summary: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const entry = { actorUserId: actor.userId, action, targetScope: `zone:${ctx.zone.cfZoneId}`, ip: actor.ip ?? null };
  try {
    const result = await run();
    await recordAudit({ ...entry, summary, status: 'ok', durationMs: Date.now() - started });
    return result;
  } catch (err) {
    await recordAudit({ ...entry, summary: `${summary} — failed`, status: 'error', durationMs: Date.now() - started });
    throw err;
  }
}

export const certificateRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    // `status=all` includes packs still being issued or validated, which is exactly when someone looks here.
    const packs = await cfFetchAll<CfCertificatePack>(ctx.auth, packsPath(ctx), { query: { status: 'all' }, maxPages: 4 });
    // How many advanced certificates the zone may hold. Zero means the paid add-on is missing, which the order
    // form says up front. Not every token can read it, so the list never depends on it.
    let quota: { allocated: number; used: number } | null = null;
    try {
      const { result } = await cfFetch<{ advanced?: { allocated?: number; used?: number } }>(ctx.auth, `${packsPath(ctx)}/quota`);
      if (result?.advanced) quota = { allocated: Number(result.advanced.allocated ?? 0), used: Number(result.advanced.used ?? 0) };
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
    }
    return c.json({
      zone: { name: ctx.zone.name, plan: ctx.plan },
      packs: packs.map(serializePack),
      quota,
    });
  })

  .post('/packs', jsonBody(OrderSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const zoneName = ctx.zone.name.toLowerCase();
    const hosts = [...new Set(body.hosts)];
    const foreign = foreignHosts(zoneName, hosts);
    if (foreign.length) throw new ApiError(400, `Not part of ${zoneName}: ${foreign.join(', ')}`);
    // Cloudflare requires the zone apex on every advanced certificate.
    if (!hosts.includes(zoneName)) throw new ApiError(400, `The certificate must include the zone apex ${zoneName}`);
    // Let's Encrypt has no email validation and issues 90-day certificates only.
    if (body.certificateAuthority === 'lets_encrypt' && (body.validationMethod === 'email' || body.validityDays !== 90)) {
      throw new ApiError(400, "Let's Encrypt certificates are valid for 90 days and validate by TXT or HTTP");
    }

    const pack = await audited(ctx, actorFrom(c), 'certificate.order',
      `Ordered an advanced certificate for ${hosts.join(', ')} from ${body.certificateAuthority}`, async () =>
        (await cfFetch<CfCertificatePack>(ctx.auth, `${packsPath(ctx)}/order`, {
          method: 'POST',
          body: {
            type: 'advanced', hosts, certificate_authority: body.certificateAuthority, validation_method: body.validationMethod,
            validity_days: body.validityDays, cloudflare_branding: body.cloudflareBranding,
          },
        })).result);
    return c.json({ pack: serializePack(pack) }, 201);
  })

  .post('/packs/:packId/revalidate', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const packId = seg('packId', c.req.param('packId'));
    // PATCH without a body restarts validation of a pack that is stuck; it changes nothing on an active one.
    const pack = await audited(ctx, actorFrom(c), 'certificate.revalidate', `Restarted validation of certificate pack ${packId}`, async () =>
      (await cfFetch<CfCertificatePack>(ctx.auth, `${packsPath(ctx)}/${packId}`, { method: 'PATCH', body: {} })).result);
    return c.json({ pack: serializePack(pack) });
  })

  .delete('/packs/:packId', async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const packId = seg('packId', c.req.param('packId'));
    const current = (await cfFetch<CfCertificatePack>(ctx.auth, `${packsPath(ctx)}/${packId}`)).result;
    if (current.type === 'universal') {
      throw new ApiError(400, 'The Universal certificate is removed by turning Universal SSL off, not by deleting it');
    }
    const hosts = (current.hosts ?? []).join(', ');
    // Visitors of these hostnames get a certificate error the moment the pack is gone, unless another one covers them.
    if (c.req.query('confirm') !== 'true') {
      throw new ApiError(409, `Deleting this certificate stops HTTPS for ${hosts || 'its hostnames'} unless another certificate covers them; resend with ?confirm=true.`, {
        requiresConfirmation: true,
        hosts: current.hosts ?? [],
      });
    }
    await audited(ctx, actorFrom(c), 'certificate.delete', `Deleted ${current.type} certificate pack ${packId} (${hosts})`, async () =>
      cfFetch(ctx.auth, `${packsPath(ctx)}/${packId}`, { method: 'DELETE' }));
    return c.json({ ok: true });
  });
