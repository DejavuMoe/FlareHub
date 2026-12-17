import type { Context } from 'hono';
import type { Capability } from '@flarehub/shared';
import { sqlite } from '../db';
import type { cfZones } from '../db/schema';
import type { AuthPrincipal } from '../auth/rbac';
import { canAccessZone } from '../auth/scope';
import type { CfAuth } from '../cloudflare/client';
import { PREFERRED_CREDENTIAL_ORDER, credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import type { RequestPriority } from '../cloudflare/rate-limiter';
import { ApiError } from '../lib/errors';
import { clientIp, type AppEnv } from '../lib/http';

export type ZoneRow = typeof cfZones.$inferSelect;
export type PlanId = 'free' | 'pro' | 'business' | 'enterprise';

/** Everything needed to call Cloudflare on behalf of one zone. */
export interface ZoneContext {
  zone: ZoneRow;
  auth: CfAuth;
  plan: PlanId;
  priority: RequestPriority;
}

/** Who performed a change (recorded on snapshots and audit entries). */
export interface Actor {
  userId: string | null;
  mcpTokenId?: string | null;
  ip?: string | null;
}

export function normalizePlan(planId: string | null | undefined): PlanId {
  const p = (planId ?? '').toLowerCase();
  if (p === 'pro' || p === 'business' || p === 'enterprise') return p;
  return 'free';
}

interface ZoneDbRow {
  id: string;
  credential_id: string;
  cf_account_id: string;
  cf_zone_id: string;
  name: string;
  status: string;
  plan_id: string;
  plan_name: string;
  name_servers_json: string;
  paused: number;
  synced_at: number;
}

function toZoneRow(r: ZoneDbRow): ZoneRow {
  return {
    id: r.id,
    credentialId: r.credential_id,
    cfAccountId: r.cf_account_id,
    cfZoneId: r.cf_zone_id,
    name: r.name,
    status: r.status,
    planId: r.plan_id,
    planName: r.plan_name,
    nameServersJson: r.name_servers_json,
    paused: Boolean(r.paused),
    syncedAt: r.synced_at,
  };
}

/**
 * The cached zone row to operate through. A zone mirrored by several credentials is reached
 * through an active credential first, then through the credential connected first.
 */
export function findZone(cfZoneId: string): ZoneRow | null {
  const row = sqlite
    .query<ZoneDbRow, [string]>(
      `SELECT z.* FROM cf_zones z JOIN cf_credentials c ON c.id = z.credential_id
        WHERE z.cf_zone_id = ?
        ORDER BY ${PREFERRED_CREDENTIAL_ORDER}
        LIMIT 1`
    )
    .get(cfZoneId);
  return row ? toZoneRow(row) : null;
}

/** All distinct cached zones (one row per Cloudflare zone). */
export function listDistinctZones(): ZoneRow[] {
  const rows = sqlite.query<ZoneDbRow, []>(`SELECT * FROM cf_zones ORDER BY name, synced_at DESC`).all();
  const seen = new Map<string, ZoneRow>();
  for (const r of rows) if (!seen.has(r.cf_zone_id)) seen.set(r.cf_zone_id, toZoneRow(r));
  return [...seen.values()];
}

export async function zoneContextFor(zone: ZoneRow, priority: RequestPriority = 'interactive'): Promise<ZoneContext> {
  const cred = await getCredentialRow(zone.credentialId);
  if (!cred) throw new ApiError(404, `No credential available for zone ${zone.name}`);
  return { zone, auth: credentialToAuth(cred), plan: normalizePlan(zone.planId), priority };
}

/**
 * Resolves a zone for a principal and enforces a capability on it. Unknown zones and zones
 * outside the caller's scope both answer 404 when the caller cannot even read the zone, so
 * zone ids of other tenants are not disclosed.
 */
export async function resolveZoneFor(
  principal: AuthPrincipal,
  cfZoneId: string,
  capability: Capability = 'asset:read',
  priority: RequestPriority = 'interactive'
): Promise<ZoneContext> {
  const zone = findZone(cfZoneId);
  if (!zone || !canAccessZone(principal, zone, 'asset:read')) {
    throw new ApiError(404, 'Zone not found or not accessible');
  }
  if (capability !== 'asset:read' && !canAccessZone(principal, zone, capability)) {
    throw new ApiError(403, `Forbidden: missing capability '${capability}' for zone ${zone.name}`);
  }
  return zoneContextFor(zone, priority);
}

/** Route helper: `:zoneId` from the path, resolved for the session principal. */
export function zoneFromRequest(c: Context<AppEnv>, capability: Capability = 'asset:read'): Promise<ZoneContext> {
  const zoneId = c.req.param('zoneId');
  if (!zoneId) throw new ApiError(400, 'Missing zone id');
  return resolveZoneFor(c.get('principal'), zoneId, capability);
}

export function actorFrom(c: Context<AppEnv>): Actor {
  return { userId: c.get('principal')?.userId ?? null, ip: clientIp(c) };
}

/** Capability check on a zone without throwing. */
export function principalCan(principal: AuthPrincipal, zone: ZoneRow, capability: Capability): boolean {
  return canAccessZone(principal, zone, capability);
}
