import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { cfFetch } from '../cloudflare/client';
import { PREFERRED_CREDENTIAL_ORDER } from '../cloudflare/credential-store';
import { purgeOrphanedAssets, syncCredentialAssets } from '../cloudflare/sync';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { log } from '../lib/log';

/**
 * Zone lifecycle, like the dashboard's "Add a domain" flow and the zone Overview page:
 * create, inspect (name servers / activation), pause, re-run the activation check, delete.
 * Mounted at `/api`.
 */

const ZONE_NAME = /^(?=.{1,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

const CreateZoneSchema = z.object({
  name: z.string().trim().toLowerCase().regex(ZONE_NAME, 'Enter a domain name such as example.com'),
  type: z.enum(['full', 'partial', 'secondary']).default('full'),
});
const EditZoneSchema = z.object({ paused: z.boolean() });

interface CfZoneDetails {
  id: string;
  name: string;
  status: string;
  paused: boolean;
  type: string;
  name_servers?: string[];
  original_name_servers?: string[] | null;
  original_registrar?: string | null;
  original_dnshost?: string | null;
  activated_on?: string | null;
  created_on?: string;
  modified_on?: string;
  development_mode?: number;
  verification_key?: string;
  plan?: { id?: string; name?: string };
  account?: { id?: string; name?: string };
}

function credentialForAccount(cfAccountId: string): string | null {
  const row = sqlite
    .query<{ credential_id: string }, [string]>(
      `SELECT a.credential_id FROM cf_accounts a JOIN cf_credentials c ON c.id = a.credential_id
        WHERE a.cf_account_id = ? ORDER BY ${PREFERRED_CREDENTIAL_ORDER} LIMIT 1`
    )
    .get(cfAccountId);
  return row?.credential_id ?? null;
}

/** Refreshes the local mirror after a lifecycle change; failures are logged, not surfaced (the change already happened). */
async function resync(credentialId: string | null): Promise<void> {
  if (!credentialId) return;
  try {
    await syncCredentialAssets(credentialId);
  } catch (err) {
    log.warn('asset sync after zone change failed:', err instanceof Error ? err.message : err);
  }
}

function details(raw: CfZoneDetails) {
  return {
    cfZoneId: raw.id,
    name: raw.name,
    status: raw.status,
    paused: raw.paused,
    type: raw.type,
    nameServers: raw.name_servers ?? [],
    originalNameServers: raw.original_name_servers ?? [],
    originalRegistrar: raw.original_registrar ?? null,
    originalDnsHost: raw.original_dnshost ?? null,
    activatedOn: raw.activated_on ?? null,
    createdOn: raw.created_on ?? null,
    developmentMode: raw.development_mode ?? 0,
    verificationKey: raw.verification_key ?? null,
    plan: { id: raw.plan?.id ?? null, name: raw.plan?.name ?? null },
    account: { id: raw.account?.id ?? null, name: raw.account?.name ?? null },
  };
}

// Mounted at `/api`: auth is applied per route (a bare `.use()` here would answer every unknown /api path with 401).
export const zoneLifecycleRoutes = new Hono<AppEnv>()
  .post('/accounts/:accountId/zones', requireAuth, jsonBody(CreateZoneSchema), async (c) => {
    const ctx = await accountFromRequest(c, 'zone:manage');
    const body = c.req.valid('json');
    const actor = actorFrom(c);
    let created: CfZoneDetails;
    try {
      created = (await cfFetch<CfZoneDetails>(ctx.auth, '/zones', {
        method: 'POST',
        body: { name: body.name, type: body.type, account: { id: ctx.cfAccountId } },
      })).result;
    } catch (err) {
      await recordAudit({
        actorUserId: actor.userId, action: 'zone.create', targetScope: `account:${ctx.cfAccountId}`,
        summary: `Add ${body.name} (${body.type}) — failed`, status: 'error', ip: actor.ip ?? null,
      });
      throw err;
    }
    await recordAudit({
      actorUserId: actor.userId, action: 'zone.create', targetScope: `zone:${created.id}`,
      summary: `Added ${created.name} (${body.type}) to account ${ctx.name}`, status: 'ok', ip: actor.ip ?? null,
    });
    await resync(credentialForAccount(ctx.cfAccountId));
    return c.json({ zone: details(created) }, 201);
  })

  .get('/zones/:zoneId/details', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c);
    const { result: raw } = await cfFetch<CfZoneDetails>(ctx.auth, `/zones/${seg('zoneId', ctx.zone.cfZoneId)}`);
    return c.json({ zone: details(raw) });
  })

  .patch('/zones/:zoneId', requireAuth, jsonBody(EditZoneSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const { paused } = c.req.valid('json');
    const actor = actorFrom(c);
    const { result: raw } = await cfFetch<CfZoneDetails>(ctx.auth, `/zones/${seg('zoneId', ctx.zone.cfZoneId)}`, {
      method: 'PATCH', body: { paused },
    });
    sqlite.run('UPDATE cf_zones SET paused = ? WHERE cf_zone_id = ?', [raw.paused ? 1 : 0, ctx.zone.cfZoneId]);
    await recordAudit({
      actorUserId: actor.userId, action: paused ? 'zone.pause' : 'zone.unpause', targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${paused ? 'Paused' : 'Resumed'} Cloudflare on ${ctx.zone.name}`, status: 'ok', ip: actor.ip ?? null,
    });
    return c.json({ zone: details(raw) });
  })

  .put('/zones/:zoneId/activation-check', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const actor = actorFrom(c);
    await cfFetch(ctx.auth, `/zones/${seg('zoneId', ctx.zone.cfZoneId)}/activation_check`, { method: 'PUT' });
    await recordAudit({
      actorUserId: actor.userId, action: 'zone.activation_check', targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `Re-ran the activation check for ${ctx.zone.name}`, status: 'ok', ip: actor.ip ?? null,
    });
    return c.json({ ok: true });
  })

  .delete('/zones/:zoneId', requireAuth, async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const actor = actorFrom(c);
    if (c.req.query('confirm') !== ctx.zone.name) {
      throw new ApiError(400, 'Pass ?confirm=<zone name> to delete a zone');
    }
    await cfFetch(ctx.auth, `/zones/${seg('zoneId', ctx.zone.cfZoneId)}`, { method: 'DELETE' });
    sqlite.run('DELETE FROM cf_zones WHERE cf_zone_id = ?', [ctx.zone.cfZoneId]);
    purgeOrphanedAssets();
    await recordAudit({
      actorUserId: actor.userId, action: 'zone.delete', targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `Deleted ${ctx.zone.name} from Cloudflare`, status: 'ok', ip: actor.ip ?? null,
    });
    await resync(ctx.zone.credentialId);
    return c.json({ ok: true });
  });
