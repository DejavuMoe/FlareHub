import { Hono } from 'hono';
import { z } from 'zod';
import { hasCapability } from '../auth/rbac';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { seg } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { audited } from './certificates';

/**
 * Zone DNS settings: CNAME flattening, multi-provider DNS, the nameservers that serve the zone, their TTL and the SOA
 * record. Mounted at `/api/zones/:zoneId/dns-settings`. DNSSEC has its own route (`/zones/:zoneId/dnssec`).
 */

export interface CfSoa {
  expire?: number;
  min_ttl?: number;
  mname?: string | null;
  refresh?: number;
  retry?: number;
  rname?: string;
  ttl?: number;
}

export interface CfDnsSettings {
  flatten_all_cnames?: boolean;
  foundation_dns?: boolean;
  multi_provider?: boolean;
  ns_ttl?: number;
  secondary_overrides?: boolean;
  soa?: CfSoa;
  zone_mode?: string;
  nameservers?: { type?: string; ns_set?: number; nameserver_set_id?: string };
}

interface CfZoneDetail {
  type?: string;
  name_servers?: string[];
  vanity_name_servers?: string[];
}

export interface CfCustomNameserver {
  ns_name?: string;
  ns_set?: number;
  status?: string;
  zone_tag?: string;
  dns_records?: Array<{ type?: string; value?: string }>;
}

/** An account custom nameserver, with the addresses to register as glue records at the registrar. */
export function serializeCustomNameserver(ns: CfCustomNameserver & { ns_name: string }) {
  return {
    name: ns.ns_name,
    set: ns.ns_set ?? 1,
    status: ns.status ?? null,
    addresses: (ns.dns_records ?? []).map((r) => r.value).filter((v): v is string => typeof v === 'string'),
  };
}

export type CustomNameserver = ReturnType<typeof serializeCustomNameserver>;

export async function listCustomNameservers(auth: ZoneContext['auth'], cfAccountId: string, priority: ZoneContext['priority']): Promise<CustomNameserver[]> {
  const { result } = await cfFetch<CfCustomNameserver[]>(auth, `/accounts/${seg('accountId', cfAccountId)}/custom_ns`, { priority });
  return (Array.isArray(result) ? result : [])
    .filter((ns): ns is CfCustomNameserver & { ns_name: string } => typeof ns.ns_name === 'string')
    .map(serializeCustomNameserver)
    .sort((a, b) => a.set - b.set || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------------------
// Zone transfers (Secondary DNS), read only
// ---------------------------------------------------------------------------------------

interface CfTransferConfig {
  id?: string;
  name?: string;
  peers?: string[];
  soa_serial?: number;
  auto_refresh_seconds?: number;
  checked_time?: string;
  created_time?: string;
  modified_time?: string;
  last_transferred_time?: string;
}

interface CfPeer {
  id: string;
  name?: string;
  ip?: string;
  port?: number;
  ixfr_enable?: boolean;
  tsig_id?: string | null;
}

interface CfTsig {
  id: string;
  name?: string;
  algo?: string;
  secret?: string;
}

/** A peer as the overview shows it: its TSIG key by name and algorithm only, never the secret. */
interface TransferPeer {
  id: string;
  name: string | null;
  ip: string | null;
  port: number | null;
  ixfr: boolean;
  tsig: { name: string | null; algorithm: string | null } | null;
}

type Read<T> = { value: T | null; denied: boolean };

/** A transfer read: not configured (any other 4xx) is null, a token without access is `denied`. */
async function readOptional<T>(run: () => Promise<T>): Promise<Read<T>> {
  try {
    return { value: await run(), denied: false };
  } catch (err) {
    if (!(err instanceof CloudflareApiError) || err.status >= 500 || err.status === 429) throw err;
    return { value: null, denied: err.status === 401 || err.status === 403 };
  }
}

async function readTransfers(ctx: ZoneContext) {
  const get = <T>(path: string) => readOptional(async () => (await cfFetch<T>(ctx.auth, path, { priority: ctx.priority })).result);
  const [incoming, outgoing, status] = await Promise.all([
    get<CfTransferConfig>(zonePath(ctx, '/secondary_dns/incoming')),
    get<CfTransferConfig>(zonePath(ctx, '/secondary_dns/outgoing')),
    get<string>(zonePath(ctx, '/secondary_dns/outgoing/status')),
  ]);
  const peerIds = [...new Set([...(incoming.value?.peers ?? []), ...(outgoing.value?.peers ?? [])])];
  const account = `/accounts/${seg('accountId', ctx.zone.cfAccountId)}/secondary_dns`;
  const peers = peerIds.length ? await get<CfPeer[]>(`${account}/peers`) : { value: [], denied: false };
  const tsigIds = new Set((peers.value ?? []).filter((p) => peerIds.includes(p.id) && p.tsig_id).map((p) => p.tsig_id!));
  const tsigs = tsigIds.size ? await get<CfTsig[]>(`${account}/tsigs`) : { value: [], denied: false };
  const tsigById = new Map((tsigs.value ?? []).map((k) => [k.id, k]));
  const peerById = new Map((peers.value ?? []).map((p) => [p.id, p]));
  const resolve = (ids: string[] = []): TransferPeer[] => ids.map((id) => {
    const peer = peerById.get(id);
    const key = peer?.tsig_id ? tsigById.get(peer.tsig_id) : undefined;
    return {
      id,
      name: peer?.name ?? null,
      ip: peer?.ip ?? null,
      port: peer?.port ?? null,
      ixfr: peer?.ixfr_enable ?? false,
      tsig: peer?.tsig_id ? { name: key?.name ?? null, algorithm: key?.algo ?? null } : null,
    };
  });
  return {
    incoming: incoming.value && {
      peers: resolve(incoming.value.peers),
      autoRefreshSeconds: incoming.value.auto_refresh_seconds ?? null,
      soaSerial: incoming.value.soa_serial ?? null,
      checkedAt: incoming.value.checked_time ?? null,
      modifiedAt: incoming.value.modified_time ?? null,
    },
    outgoing: outgoing.value && {
      peers: resolve(outgoing.value.peers),
      status: typeof status.value === 'string' ? status.value : null,
      soaSerial: outgoing.value.soa_serial ?? null,
      checkedAt: outgoing.value.checked_time ?? null,
      lastTransferredAt: outgoing.value.last_transferred_time ?? null,
    },
    /** Some of it could not be read with this token. */
    denied: incoming.denied || outgoing.denied || peers.denied || tsigs.denied,
  };
}

export function serializeDnsSettings(settings: CfDnsSettings) {
  const soa = settings.soa ?? {};
  return {
    flattenAllCnames: settings.flatten_all_cnames ?? false,
    multiProvider: settings.multi_provider ?? false,
    nsTtl: settings.ns_ttl ?? 86400,
    secondaryOverrides: settings.secondary_overrides ?? false,
    foundationDns: settings.foundation_dns ?? false,
    zoneMode: settings.zone_mode ?? 'standard',
    nameservers: { type: settings.nameservers?.type ?? 'cloudflare.standard', nsSet: settings.nameservers?.ns_set ?? null },
    soa: {
      mname: soa.mname ?? null,
      rname: soa.rname ?? null,
      refresh: soa.refresh ?? null,
      retry: soa.retry ?? null,
      expire: soa.expire ?? null,
      minTtl: soa.min_ttl ?? null,
      ttl: soa.ttl ?? null,
    },
  };
}

export type DnsSettings = ReturnType<typeof serializeDnsSettings>;

const zonePath = (ctx: ZoneContext, sub: string) => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}${sub}`;

/** A DNS name; the SOA `rname` is one too, with the mailbox's local part as its first label. */
const DNS_NAME = /^(?=.{1,253}\.?$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{1,63}\.?$/i;
const dnsName = z.string().trim().toLowerCase().regex(DNS_NAME, 'Enter a DNS name, such as ns1.example.com');
const seconds = (min: number, max: number) => z.number().int().min(min).max(max);

const SoaSchema = z.object({
  mname: dnsName.nullable(),
  rname: dnsName,
  refresh: seconds(600, 86400),
  retry: seconds(600, 86400),
  expire: seconds(86400, 2419200),
  minTtl: seconds(60, 86400),
  ttl: seconds(300, 86400),
}).partial().strict();

const NAMESERVER_TYPES = ['cloudflare.standard', 'cloudflare.advanced', 'custom.account', 'custom.zone'] as const;

const PatchSchema = z.object({
  flattenAllCnames: z.boolean().optional(),
  multiProvider: z.boolean().optional(),
  secondaryOverrides: z.boolean().optional(),
  nsTtl: seconds(30, 86400).optional(),
  soa: SoaSchema.optional(),
  nameservers: z.object({ type: z.enum(NAMESERVER_TYPES), nsSet: z.number().int().min(1).max(5).optional() }).strict().optional(),
}).strict().refine((body) => Object.keys(body).length > 0, 'Nothing to change');

const SOA_FIELDS: Array<[keyof DnsSettings['soa'], keyof CfSoa]> = [
  ['mname', 'mname'], ['rname', 'rname'], ['refresh', 'refresh'], ['retry', 'retry'], ['expire', 'expire'], ['minTtl', 'min_ttl'], ['ttl', 'ttl'],
];

const nameserversLabel = (value: DnsSettings['nameservers']) => value.type + (value.type === 'custom.account' && value.nsSet ? ` set ${value.nsSet}` : '');

/** The Cloudflare patch for what actually changes, and a line per change for the audit log. */
function diffSettings(current: DnsSettings, wanted: z.infer<typeof PatchSchema>) {
  const body: Record<string, unknown> = {};
  const changes: string[] = [];
  const flag = (key: 'flattenAllCnames' | 'multiProvider' | 'secondaryOverrides', field: string) => {
    const next = wanted[key];
    if (next === undefined || next === current[key]) return;
    body[field] = next;
    changes.push(`${field} ${current[key]} → ${next}`);
  };
  flag('flattenAllCnames', 'flatten_all_cnames');
  flag('multiProvider', 'multi_provider');
  flag('secondaryOverrides', 'secondary_overrides');
  if (wanted.nsTtl !== undefined && wanted.nsTtl !== current.nsTtl) {
    body.ns_ttl = wanted.nsTtl;
    changes.push(`ns_ttl ${current.nsTtl} → ${wanted.nsTtl}`);
  }
  if (wanted.soa) {
    // Cloudflare is sent the whole record, so a partial edit cannot reset the fields it leaves out.
    const soa: CfSoa = {};
    let changed = false;
    for (const [key, field] of SOA_FIELDS) {
      const next = wanted.soa[key];
      const value = next === undefined ? current.soa[key] : next;
      if (value !== null) (soa as Record<string, unknown>)[field] = value;
      else if (key === 'mname') soa.mname = null;
      if (next !== undefined && next !== current.soa[key]) {
        changed = true;
        changes.push(`soa.${field} ${current.soa[key] ?? 'default'} → ${next ?? 'default'}`);
      }
    }
    if (changed) body.soa = soa;
  }
  if (wanted.nameservers) {
    const next = { type: wanted.nameservers.type, nsSet: wanted.nameservers.type === 'custom.account' ? wanted.nameservers.nsSet ?? 1 : null };
    if (next.type !== current.nameservers.type || next.nsSet !== current.nameservers.nsSet) {
      body.nameservers = next.type === 'custom.account' ? { type: next.type, ns_set: next.nsSet } : { type: next.type };
      changes.push(`nameservers ${nameserversLabel(current.nameservers)} → ${nameserversLabel(next)}`);
    }
  }
  return { body, changes };
}

async function readSettings(ctx: ZoneContext) {
  return serializeDnsSettings((await cfFetch<CfDnsSettings>(ctx.auth, zonePath(ctx, '/dns_settings'), { priority: ctx.priority })).result);
}

export const dnsSettingsRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const settings = await readSettings(ctx);
    // The zone's assigned nameservers and its setup type; best effort, the settings never wait on them.
    let zone: CfZoneDetail = {};
    try {
      zone = (await cfFetch<CfZoneDetail>(ctx.auth, zonePath(ctx, ''), { priority: ctx.priority })).result ?? {};
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
    }
    // Account custom nameserver sets the zone could switch to. Needs account access the token may not have.
    let customNameservers: CustomNameserver[] | null = null;
    try {
      customNameservers = await listCustomNameservers(ctx.auth, ctx.zone.cfAccountId, ctx.priority);
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
    }
    return c.json({
      zone: { name: ctx.zone.name, plan: ctx.plan, type: zone.type ?? 'full', accountId: ctx.zone.cfAccountId },
      // Custom nameservers belong to the account: changing them needs DNS write access on the account, not the zone.
      canManageNameservers: hasCapability(c.get('principal'), 'dns:write', { cfAccountId: ctx.zone.cfAccountId }),
      settings,
      nameServers: zone.name_servers ?? [],
      vanityNameServers: zone.vanity_name_servers ?? [],
      customNameservers,
    });
  })

  .get('/transfers', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await readTransfers(ctx));
  })

  .patch('/', jsonBody(PatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'dns:write');
    const wanted = c.req.valid('json');
    const current = await readSettings(ctx);
    const { body, changes } = diffSettings(current, wanted);
    if (!changes.length) return c.json({ settings: current, changed: false });
    if (body.nameservers && c.req.query('confirm') !== 'true') {
      throw new ApiError(409, 'Switching nameservers changes which servers answer for the zone; the registrar must point at the new ones first or the zone stops resolving. Resend with ?confirm=true.', {
        requiresConfirmation: true,
      });
    }
    const result = await audited(ctx, actorFrom(c), 'dns_settings.update', `DNS settings: ${changes.join('; ')}`, async () =>
      (await cfFetch<CfDnsSettings>(ctx.auth, zonePath(ctx, '/dns_settings'), { method: 'PATCH', body, priority: ctx.priority })).result);
    return c.json({ settings: serializeDnsSettings(result), changed: true });
  });
