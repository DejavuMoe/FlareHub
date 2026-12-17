import type { Registration, RegistrationUpdate, RegistrationZone, RegistrarWorkflow } from '@flarehub/shared';
import { REGISTRAR_PRIVACY_MODES, REGISTRAR_WORKFLOW_STATES, REGISTRATION_STATUSES } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare Registrar (`/accounts/{account_id}/registrar/registrations`). Cloudflare's API reads a registration's
 * expiry, auto-renew, transfer lock and WHOIS privacy, and changes only auto-renew; registrant contacts and name
 * servers are not part of the resource. Each registration is paired with the FlareHub zone of the same name in the
 * same account, whose assigned name servers stand in for the domain's.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

/** The account's zones by name, from the local cache (several credentials may cache the same zone). */
function zonesByName(cfAccountId: string): Map<string, RegistrationZone> {
  const rows = sqlite
    .query<{ cf_zone_id: string; name: string; status: string; name_servers_json: string }, [string]>(
      'SELECT cf_zone_id, name, status, name_servers_json FROM cf_zones WHERE cf_account_id = ? ORDER BY synced_at DESC'
    )
    .all(cfAccountId);
  const zones = new Map<string, RegistrationZone>();
  for (const row of rows) {
    const name = row.name.toLowerCase();
    if (zones.has(name)) continue;
    let nameServers: string[] = [];
    try {
      const parsed = JSON.parse(row.name_servers_json) as unknown;
      if (Array.isArray(parsed)) nameServers = parsed.filter((ns): ns is string => typeof ns === 'string');
    } catch {
      // A malformed cache row: no name servers to show.
    }
    zones.set(name, { cfZoneId: row.cf_zone_id, status: row.status, nameServers });
  }
  return zones;
}

export function serializeRegistration(raw: unknown, zones: Map<string, RegistrationZone> = new Map()): Registration | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const domainName = str(r.domain_name)?.toLowerCase();
  if (!domainName) return null;
  return {
    domainName,
    status: oneOf(REGISTRATION_STATUSES, r.status, 'active'),
    createdAt: str(r.created_at),
    expiresAt: str(r.expires_at),
    autoRenew: r.auto_renew === true,
    locked: r.locked === true,
    privacyMode: oneOf(REGISTRAR_PRIVACY_MODES, r.privacy_mode, 'off'),
    zone: zones.get(domainName) ?? null,
  };
}

function serializeWorkflow(raw: unknown, secret: string): RegistrarWorkflow {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Raw;
  const error = r.error && typeof r.error === 'object' ? str((r.error as Raw).message) : null;
  return {
    state: oneOf(REGISTRAR_WORKFLOW_STATES, r.state, 'pending'),
    completed: r.completed === true,
    error: error ? sanitizeUpstreamMessage(error, [secret]) : null,
  };
}

const registrationsPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/registrar/registrations${suffix}`);
const registrationPath = (ctx: AccountContext, domain: string, suffix = '') =>
  registrationsPath(ctx, `/${encodeURIComponent(domain)}${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
/** Cloudflare's maximum page size for Registrar lists. */
const PER_PAGE = 50;
const MAX_PAGES = 40;

/** Every registration of the account (cursor pagination), soonest expiry first. */
export async function listRegistrations(ctx: AccountContext): Promise<Registration[]> {
  const zones = zonesByName(ctx.cfAccountId);
  const registrations: Registration[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, registrationsPath(ctx), {
      priority: ctx.priority, query: { per_page: PER_PAGE, sort_by: 'registry_expires_at', direction: 'asc', cursor: cursor || undefined },
    });
    const batch = Array.isArray(res.result) ? res.result : [];
    registrations.push(...batch.map((raw) => serializeRegistration(raw, zones)).filter((item): item is Registration => item !== null));
    const next = (res.result_info as { cursor?: unknown } | undefined)?.cursor;
    if (typeof next !== 'string' || !next || next === cursor || !batch.length) break;
    cursor = next;
  }
  return registrations;
}

const notFound = (domain: string) => new ApiError(404, `${domain} is not registered with Cloudflare in this account`);

export async function getRegistration(ctx: AccountContext, domain: string): Promise<Registration> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, registrationPath(ctx, domain), { priority: ctx.priority });
    const registration = serializeRegistration(res.result, zonesByName(ctx.cfAccountId));
    if (registration) return registration;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw notFound(domain);
    throw err;
  }
  throw notFound(domain);
}

/**
 * Turns auto-renew on or off. Cloudflare holds the request while the registry confirms; when that takes longer the
 * workflow is still running and the result says `pending` (poll `getUpdateStatus`). A failed workflow is an error.
 */
export async function setAutoRenew(ctx: AccountContext, actor: Actor, domain: string, autoRenew: boolean): Promise<RegistrationUpdate> {
  const current = await getRegistration(ctx, domain);
  const expiry = current.expiresAt ? ` (expires ${current.expiresAt.slice(0, 10)})` : '';
  return auditedWrite(
    {
      actor, action: 'registrar.auto_renew', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Turned auto-renew ${autoRenew ? 'on' : 'off'} for ${current.domainName}${expiry}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, registrationPath(ctx, current.domainName), {
        priority: ctx.priority, method: 'PATCH', body: { auto_renew: autoRenew },
      });
      const workflow = serializeWorkflow(res.result, ctx.auth.secret);
      if (workflow.state === 'failed') throw new ApiError(502, `Cloudflare could not change auto-renew for ${current.domainName}: ${workflow.error ?? 'the registry refused the update'}`);
      const context = res.result && typeof res.result === 'object' ? (res.result as Raw).context : null;
      const returned = context && typeof context === 'object' ? (context as Raw).registration : null;
      const registration = serializeRegistration(returned, zonesByName(ctx.cfAccountId)) ?? { ...current, autoRenew };
      return { registration, pending: !workflow.completed };
    }
  );
}

/** Where the last change of a registration stands. */
export async function getUpdateStatus(ctx: AccountContext, domain: string): Promise<RegistrarWorkflow> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, registrationPath(ctx, domain, '/update-status'), { priority: ctx.priority });
    return serializeWorkflow(res.result, ctx.auth.secret);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `No change of ${domain} is on record`);
    throw err;
  }
}
