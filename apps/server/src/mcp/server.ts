import { BREAKDOWN_DIMENSIONS, BREAKDOWN_RANGES, parseBreakdownFilter, planAllows } from '@flarehub/shared';
import { isIP } from 'node:net';
import { desc } from 'drizzle-orm';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hasCapability } from '../auth/rbac';
import { canAccessAccount, canAccessZone, resolveScopeFilter } from '../auth/scope';
import { cfFetchAll, CloudflareApiError } from '../cloudflare/client';
import { db, sqlite } from '../db';
import { cfAccounts, cfZones } from '../db/schema';
import { buildFtsQuery } from '../routes/assets';
import { serializePack, type CfCertificatePack } from '../routes/certificates';
import { serializeOriginCertificate, type CfOriginCertificate } from '../routes/origin-ca';
import { serializeCustomCertificate, type CfCustomCertificate } from '../routes/custom-certificates';
import {
  serializeClientAuthCertificate, serializeHostnameAssociation, type CfClientAuthCertificate, type CfHostnameAssociation,
} from '../routes/origin-pulls';
import { serializeClientCertificate, type CfClientCertificate } from '../routes/client-certificates';
import { serializeDnsSettings, type CfDnsSettings } from '../routes/dns-settings';
import { ACCESS_RULES_PATH, mergeAccessRules } from '../services/access-rules';
import { buildBotOverview } from '../services/bot-management';
import {
  LOCKDOWN_LIMITS, LOCKDOWNS_PATH, UA_RULE_LIMITS, UA_RULES_PATH, serializeLockdown, serializeUaRule, type LockdownView, type UaRuleView,
} from '../services/firewall-tools';
import { DDOS_PHASE, buildDdosOverview, ddosRulesetOf } from '../services/http-ddos';
import { MANAGED_PHASE, buildOverview, managedRulesetsOf } from '../services/managed-waf';
import { EVENT_FILTERS, EVENT_RANGES, EventFiltersSchema, eventsPlanNote, readSecurityEvents, type EventRange } from '../services/security-events';
import { getHttpBreakdown } from '../services/http-breakdown';
import { normalizePlan } from '../services/zone-context';
import { HOLD_PATH, SECURITY_TXT_PATH, serializeHold, serializeSecurityTxt } from '../services/zone-protection';
import { CHECKS_PATH, DETECTIONS_PATH, DETECTION_FIELDS, customDetectionsAvailable, serializeDetection, type Detection } from '../services/leaked-credentials';
import {
  CLIENT_LIST_PLANS, PAGE_SHIELD_PATH, notEntitled, serializeConnection, serializeCookie, serializePolicy, serializeScript,
} from '../services/client-security';
import { API_SHIELD_LIMITS, serializeDiscovered, serializeOperation, serializeSchema } from '../services/api-shield';
import { pageShieldState, variantsState } from '../services/zone-resources';
import { SPEED_PATH, serializeAvailability, serializePage } from '../services/observatory';
import { findDnsRecords, guardOperation, guardRead, resolveAccount, resolveZone, type Operation } from './guardrails';
import { serializeWidget } from '../services/turnstile';
import { inspectOpenApi, methods, rawInput, rawOperation, searchOpenApi } from './openapi';
import { McpError, resourceId, type McpIdentity } from './tokens';

const zoneId = { zone_id: resourceId };
const reason = z.string().trim().max(1000).optional();
const dnsRecord = z.object({
  type: z.enum(['A', 'AAAA', 'CAA', 'CNAME', 'HTTPS', 'MX', 'NS', 'PTR', 'SRV', 'SVCB', 'TXT']),
  name: z.string().trim().min(1).max(253), content: z.string().min(1).max(4096),
  ttl: z.number().int().min(1).max(86400).optional(), proxied: z.boolean().optional(),
  priority: z.number().int().min(0).max(65535).optional(), comment: z.string().max(500).optional(),
}).strict();

function requireRead(identity: McpIdentity, capability: 'asset:read' | 'openapi:read') {
  if (!hasCapability(identity.principal, capability)) throw new McpError(403, `Missing capability: ${capability}`);
}

function visibleZones(identity: McpIdentity, accountId?: string) {
  const zones = db.select().from(cfZones).orderBy(desc(cfZones.syncedAt)).all()
    .filter((row) => (!accountId || accountId === row.cfAccountId) && canAccessZone(identity.principal, row));
  const seen = new Set<string>();
  return zones.filter((zone) => {
    if (seen.has(zone.cfZoneId)) return false;
    seen.add(zone.cfZoneId);
    return true;
  });
}

function listAccounts(identity: McpIdentity) {
  requireRead(identity, 'asset:read');
  const parentAccounts = new Set(visibleZones(identity).map(({ cfAccountId }) => cfAccountId));
  const accounts = new Map<string, string>();
  for (const row of db.select().from(cfAccounts).orderBy(desc(cfAccounts.syncedAt)).all()) {
    if (!accounts.has(row.cfAccountId) && canAccessAccount(identity.principal, row.cfAccountId, parentAccounts)) {
      accounts.set(row.cfAccountId, row.name);
    }
  }
  return { accounts: [...accounts].map(([cfAccountId, name]) => ({ cfAccountId, name })) };
}

function searchAssets(identity: McpIdentity, query: string, limit: number) {
  requireRead(identity, 'asset:read');
  const terms = buildFtsQuery(query);
  if (!terms) return { results: [] };
  const scope = resolveScopeFilter(identity.principal);
  const scopedAccounts = scope.all ? [] : scope.accountIds;
  const scopedZones = scope.all ? [] : scope.zoneIds;
  const visibleAccounts = scope.all ? [] : [...scopedAccounts, ...visibleZones(identity).map((zone) => zone.cfAccountId)];
  const results = sqlite.query(`
    WITH hits AS MATERIALIZED (
      SELECT asset_type AS type, asset_id AS id, cf_account_id AS cfAccountId, cf_zone_id AS cfZoneId,
             title, subtitle, bm25(cf_assets_fts) AS rank
      FROM cf_assets_fts WHERE cf_assets_fts MATCH ?1 AND (
        ?2 = 1 OR (asset_type = 'account' AND cf_account_id IN (SELECT value FROM json_each(?3)))
        OR (asset_type <> 'account' AND (cf_account_id IN (SELECT value FROM json_each(?4))
                                        OR cf_zone_id IN (SELECT value FROM json_each(?5))))
      )
    )
    SELECT type, id, cfAccountId, cfZoneId, title, subtitle, MIN(rank) AS rank FROM hits
    GROUP BY type, CASE type WHEN 'account' THEN cfAccountId WHEN 'zone' THEN cfZoneId ELSE id END
    ORDER BY rank LIMIT ?6
  `).all(terms, scope.all ? 1 : 0, JSON.stringify(visibleAccounts), JSON.stringify(scopedAccounts), JSON.stringify(scopedZones), limit);
  return { results };
}

function operationForAccount(cfAccountId: string, operation: Omit<Operation, 'cfZoneId' | 'cfAccountId' | 'credentialId'>): Operation {
  const account = resolveAccount(cfAccountId);
  return { ...operation, kind: 'account_read', cfAccountId: account.cfAccountId, credentialId: account.credentialId };
}

function operationForZone(zone: ReturnType<typeof resolveZone>, operation: Omit<Operation, 'cfZoneId' | 'cfAccountId' | 'credentialId'>): Operation {
  return { ...operation, cfZoneId: zone.cfZoneId, cfAccountId: zone.cfAccountId, credentialId: zone.credentialId };
}

function zoneHostname(name: string, zoneName: string) {
  return name === zoneName || name.endsWith(`.${zoneName}`);
}

async function reply(work: () => unknown) {
  try {
    const value = await work() as Record<string, unknown>;
    return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
  } catch (err) {
    const message = err instanceof CloudflareApiError || err instanceof McpError || err instanceof z.ZodError
      ? err.message : 'Could not complete the MCP tool call';
    return { isError: true, content: [{ type: 'text' as const, text: message }] };
  }
}

export function createMcpServer(identity: McpIdentity) {
  const server = new McpServer({ name: 'flarehub', version: '0.1.0' });
  server.registerTool('list_accounts', { description: 'List accounts visible to this token', inputSchema: {} },
    () => reply(() => listAccounts(identity)));
  server.registerTool('list_zones', { description: 'List zones visible to this token', inputSchema: { account_id: resourceId.optional() } },
    ({ account_id }) => reply(() => {
      requireRead(identity, 'asset:read');
      const zones = visibleZones(identity, account_id).map(({ cfZoneId, cfAccountId, name, status, planId, planName }) =>
        ({ cfZoneId, cfAccountId, name, status, planId, planName }));
      return { zones };
    }));
  server.registerTool('list_turnstile_widgets', {
    description: 'List the Turnstile widgets of an account: sitekey, hosts, mode, pre-clearance level, region and Enterprise options. Secrets are never returned',
    inputSchema: { account_id: resourceId },
  }, ({ account_id }) => reply(async () => {
    const { result } = await guardOperation(identity, operationForAccount(account_id, {
      kind: 'account_read', tool: 'list_turnstile_widgets', method: 'GET', path: `/accounts/${account_id}/challenges/widgets`,
      query: { per_page: 50, order: 'created_on', direction: 'desc' },
    }));
    const widgets = (Array.isArray(result) ? result : []).map(serializeWidget).filter((widget) => widget !== null);
    return { widgets };
  }));
  server.registerTool('search_assets', { description: 'Search visible accounts, zones and DNS records',
    inputSchema: { query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(100).default(20) } },
    ({ query, limit }) => reply(() => searchAssets(identity, query, limit)));
  server.registerTool('get_zone_plan_limits', { description: 'Read the zone plan, maximum upload size and HTTP/3 editability', inputSchema: zoneId },
    ({ zone_id }) => reply(async () => {
      const zone = resolveZone(zone_id);
      const settings = await Promise.all(['max_upload', 'http3'].map(async (id) => {
        const { result } = await guardOperation(identity, operationForZone(zone, {
          kind: 'zone_read', method: 'GET', path: `/zones/${zone_id}/settings/${id}`,
        }));
        const current = z.object({ value: z.union([z.number(), z.string()]), editable: z.boolean().optional() }).parse(result);
        return { id, ...current };
      }));
      return { plan: { id: zone.planId, name: zone.planName }, settings };
    }));
  server.registerTool('list_edge_certificates', {
    description: 'List the edge certificate packs of a zone (Universal, advanced, custom): hostnames, status, authority, expiry and pending validation records',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_edge_certificates', method: 'GET',
      path: `/zones/${zone_id}/ssl/certificate_packs`, query: { status: 'all', per_page: 50 },
    }));
    return { zone: zone.name, packs: z.array(z.looseObject({ id: z.string(), type: z.string(), status: z.string() })).parse(result)
      .map((pack) => serializePack(pack as CfCertificatePack)) };
  }));
  server.registerTool('list_origin_certificates', {
    description: 'List the Origin CA certificates issued for a zone (installed on origin servers for Full (strict)): hostnames, key type and expiry',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_origin_certificates', method: 'GET', path: '/certificates', query: { zone_id, per_page: 50 },
    }));
    return { zone: zone.name, certificates: z.array(z.looseObject({ id: z.string() })).parse(result)
      .map((cert) => serializeOriginCertificate(cert as CfOriginCertificate)) };
  }));
  server.registerTool('list_custom_certificates', {
    description: 'List the custom (uploaded) edge certificates of a zone in the order Cloudflare uses them: hostnames, issuer, status and expiry',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_custom_certificates', method: 'GET', path: `/zones/${zone_id}/custom_certificates`, query: { per_page: 50 },
    }));
    const certificates = z.array(z.looseObject({ id: z.string() })).parse(result) as CfCustomCertificate[];
    return { zone: zone.name, certificates: certificates.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity)).map(serializeCustomCertificate) };
  }));
  server.registerTool('list_origin_pull_certificates', {
    description: "List the zone's own Authenticated Origin Pulls client certificates (zone-level and per-hostname) and which hostnames use which certificate. Never returns key material.",
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const read = async (path: string, query: Record<string, string | number> = { per_page: 50 }) => {
      const { result } = await guardOperation(identity, operationForZone(zone, {
        kind: 'zone_read', tool: 'list_origin_pull_certificates', method: 'GET', path: `/zones/${zone_id}/origin_tls_client_auth${path}`, query,
      }));
      return z.array(z.looseObject({})).parse(result);
    };
    const zoneCertificates = await read('') as unknown as CfClientAuthCertificate[];
    const hostnameCertificates = await read('/hostnames/certificates') as unknown as CfClientAuthCertificate[];
    const associations = await read('/hostnames', { per_page: 100, status: 'all' }) as unknown as CfHostnameAssociation[];
    return {
      zone: zone.name,
      zoneCertificates: zoneCertificates.filter((cert) => cert.status !== 'deleted').map(serializeClientAuthCertificate),
      hostnameCertificates: hostnameCertificates.filter((cert) => cert.status !== 'deleted').map(serializeClientAuthCertificate),
      associations: associations.filter((association) => association.status !== 'deleted').map(serializeHostnameAssociation),
    };
  }));
  server.registerTool('list_client_certificates', {
    description: 'List the mTLS client certificates the Cloudflare managed CA issued for a zone (common name, status, expiry) and the hostnames on which Cloudflare asks clients for one',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result: certificates } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_client_certificates', method: 'GET', path: `/zones/${zone_id}/client_certificates`, query: { status: 'all', per_page: 50 },
    }));
    const { result: associations } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_client_certificates', method: 'GET', path: `/zones/${zone_id}/certificate_authorities/hostname_associations`,
    }));
    const list = z.array(z.looseObject({ id: z.string() })).parse(certificates) as CfClientCertificate[];
    const hostnames = z.looseObject({ hostnames: z.array(z.string()).nullish() }).nullish().parse(associations)?.hostnames ?? [];
    return {
      zone: zone.name,
      hostnames,
      certificates: list.map(serializeClientCertificate).map(({ pem: _pem, ...cert }) => cert),
    };
  }));
  server.registerTool('get_dns_settings', {
    description: 'Read a zone\'s DNS settings (CNAME flattening, multi-provider DNS, nameserver type and TTL, SOA record) and its DNSSEC status',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result: settings } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'get_dns_settings', method: 'GET', path: `/zones/${zone_id}/dns_settings`,
    }));
    const { result: dnssec } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'get_dns_settings', method: 'GET', path: `/zones/${zone_id}/dnssec`,
    }));
    const signing = z.looseObject({
      status: z.string().nullish(), ds: z.string().nullish(),
      dnssec_multi_signer: z.boolean().nullish(), dnssec_presigned: z.boolean().nullish(), dnssec_use_nsec3: z.boolean().nullish(),
    }).nullish().parse(dnssec);
    return {
      zone: zone.name,
      settings: serializeDnsSettings(z.looseObject({}).parse(settings) as CfDnsSettings),
      dnssec: {
        status: signing?.status ?? 'disabled',
        ds: signing?.ds ?? null,
        multiSigner: signing?.dnssec_multi_signer ?? false,
        presigned: signing?.dnssec_presigned ?? false,
        nsec3: signing?.dnssec_use_nsec3 ?? false,
      },
    };
  }));
  server.registerTool('list_scanned_dns_records', {
    description: 'List DNS records found by the zone\'s record scan that are still waiting to be accepted into the zone or rejected',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'list_scanned_dns_records', method: 'GET', path: `/zones/${zone_id}/dns_records/scan/review`,
    }));
    const records = z.array(z.looseObject({
      id: z.string(), type: z.string(), name: z.string(), content: z.string().nullish(),
      ttl: z.number().nullish(), proxied: z.boolean().nullish(), priority: z.number().nullish(),
    })).catch([]).parse(result);
    return {
      zone: zone.name,
      records: records.map((r) => ({
        id: r.id, type: r.type, name: r.name, content: r.content ?? '', ttl: r.ttl ?? 1,
        ...(r.proxied != null ? { proxied: r.proxied } : {}), ...(r.priority != null ? { priority: r.priority } : {}),
      })),
    };
  }));
  server.registerTool('get_zone_transfers', {
    description: 'Read a zone\'s Secondary DNS zone transfers: incoming (the zone is a secondary of another provider) and outgoing (other providers copy it), with peer ids, SOA serial and status. null means not set up.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const read = async (path: string) => {
      try {
        return (await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool: 'get_zone_transfers', method: 'GET', path }))).result;
      } catch (err) {
        // Not configured comes back as a Cloudflare 4xx; anything else (scope, approval, outage) stays an error.
        if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500 && err.status !== 429) return null;
        throw err;
      }
    };
    const config = z.looseObject({
      peers: z.array(z.string()).nullish(), soa_serial: z.number().nullish(), auto_refresh_seconds: z.number().nullish(),
      checked_time: z.string().nullish(), last_transferred_time: z.string().nullish(),
    }).nullish();
    const incoming = config.catch(null).parse(await read(`/zones/${zone_id}/secondary_dns/incoming`));
    const outgoing = config.catch(null).parse(await read(`/zones/${zone_id}/secondary_dns/outgoing`));
    const status = outgoing ? await read(`/zones/${zone_id}/secondary_dns/outgoing/status`) : null;
    return {
      zone: zone.name,
      incoming: incoming ? {
        peers: incoming.peers ?? [], soaSerial: incoming.soa_serial ?? null, autoRefreshSeconds: incoming.auto_refresh_seconds ?? null,
        checkedAt: incoming.checked_time ?? null,
      } : null,
      outgoing: outgoing ? {
        peers: outgoing.peers ?? [], status: typeof status === 'string' ? status : null, soaSerial: outgoing.soa_serial ?? null,
        lastTransferredAt: outgoing.last_transferred_time ?? null,
      } : null,
    };
  }));
  server.registerTool('get_managed_waf', {
    description: 'Read a zone\'s WAF managed rules: the managed rulesets it can deploy, the deployed ones with their scope and overrides (OWASP: paranoia level, anomaly score threshold, action), and the exceptions that skip them. Exceptions only affect deployments listed after them.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const read = (path: string) => guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool: 'get_managed_waf', method: 'GET', path }));
    type Entrypoint = { id?: string; rules?: Array<Record<string, unknown>> };
    let entrypoint: Entrypoint | null = null;
    try {
      entrypoint = (await read(`/zones/${zone_id}/rulesets/phases/${MANAGED_PHASE}/entrypoint`)).result as Entrypoint;
    } catch (err) {
      // No entry point yet: nothing deployed.
      if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
    }
    const plan = normalizePlan(zone.planId);
    const listed = managedRulesetsOf(plan, (await read(`/zones/${zone_id}/rulesets`)).result);
    const overview = buildOverview(plan, { id: entrypoint?.id ?? null, rules: Array.isArray(entrypoint?.rules) ? entrypoint.rules : [] }, listed);
    return {
      zone: zone.name,
      plan,
      rulesets: overview.rulesets.map(({ id, name, available, deprecated }) => ({ id, name, available, deprecated })),
      deployments: overview.deployments.map(({ ruleId: _ruleId, ...deployment }) => deployment),
      exceptions: overview.exceptions.map(({ ruleId: _ruleId, ...exception }) => exception),
      otherRules: overview.otherRules,
    };
  }));
  server.registerTool('get_http_ddos', {
    description: 'Read a zone\'s HTTP DDoS Attack Protection overrides. Protection is always on; each override sets a sensitivity level (default = high, medium, low, eoff = essentially off) and an action for the whole ruleset, for tags and for single rules (rule beats tag beats ruleset). Without Enterprise and Advanced DDoS Protection a zone has at most one override, for all requests.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const read = (path: string) => guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool: 'get_http_ddos', method: 'GET', path }));
    type Entrypoint = { id?: string; rules?: Array<Record<string, unknown>> };
    let entrypoint: Entrypoint | null = null;
    try {
      entrypoint = (await read(`/zones/${zone_id}/rulesets/phases/${DDOS_PHASE}/entrypoint`)).result as Entrypoint;
    } catch (err) {
      // No entry point yet: Cloudflare's defaults apply.
      if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
    }
    const plan = normalizePlan(zone.planId);
    const managed = ddosRulesetOf((await read(`/zones/${zone_id}/rulesets`)).result);
    const overview = buildDdosOverview(plan, { id: entrypoint?.id ?? null, rules: Array.isArray(entrypoint?.rules) ? entrypoint.rules : [] }, managed);
    return {
      zone: zone.name,
      plan,
      ruleset: { id: overview.managed.id, name: overview.managed.name },
      maxOverrides: overview.maxOverrides,
      overrides: overview.overrides.map(({ ruleId: _ruleId, ...override }) => override),
      otherRules: overview.otherRules,
    };
  }));
  server.registerTool('get_bot_management', {
    description: 'Read a zone\'s bot protection: which product it has (fight_mode = Bot Fight Mode, sbfm_pro / sbfm_biz = Super Bot Fight Mode, enterprise = Bot Management), the settings Cloudflare reports for it (Super Bot Fight Mode actions, JavaScript detections, AI crawler blocking, managed robots.txt and its AI policies), and settings left active by an earlier plan.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const res = await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool: 'get_bot_management', method: 'GET', path: `/zones/${zone_id}/bot_management` }));
    const plan = normalizePlan(zone.planId);
    return { zone: zone.name, plan, ...buildBotOverview(plan, res.result) };
  }));
  server.registerTool('get_security_events', {
    description: 'Read a zone\'s security events: what WAF rules, rate limiting, bot and DDoS protection did to requests over the last 1h, 24h, 7d or 30d. Returns the total, a series per action class (block, challenge, other), the top actions, services (source), rules, countries, hosts, paths, IPs, ASNs and user agents, and the most recent sampled events. Each filter matches one field exactly (country = two-letter code, asn = number, ray = Ray ID). Where the plan lacks exact counts (Free), counts are estimated from sampled events (basis = sample).',
    inputSchema: {
      ...zoneId,
      range: z.enum(Object.keys(EVENT_RANGES) as [EventRange, ...EventRange[]]).default('24h'),
      filters: z.object(Object.fromEntries(Object.keys(EVENT_FILTERS).map((key) => [key, z.string().max(2048).optional()]))).strict().optional(),
      events: z.number().int().min(0).max(50).default(10).describe('How many recent single events to return'),
    },
  }, ({ zone_id, range, filters, events }) => reply(async () => {
    const parsed = EventFiltersSchema.safeParse(filters ?? {});
    if (!parsed.success) throw new McpError(400, parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const overview = await guardRead(identity,
      operationForZone(zone, { kind: 'zone_read', tool: 'get_security_events', method: 'POST', path: '/graphql' }),
      (auth) => readSecurityEvents({ zone, auth, plan, priority: 'interactive' }, { range, filters: parsed.data }));
    const note = eventsPlanNote(plan, overview);
    return { zone: zone.name, plan, ...overview, events: overview.events.slice(0, events), ...(note ? { note } : {}) };
  }));
  server.registerTool('get_http_breakdown', {
    description: 'Read the top values of a zone\'s HTTP traffic over the last 24h or 7d, from end-user requests only: by country (two-letter code, T1 = Tor), host, path, edge status code, cache status (hit, miss, dynamic, expired, revalidated, bypass …) and data center (IATA code). Each row has requests, bytes and visits; counts are Cloudflare estimates from sampled requests. filter narrows every breakdown to one value, written dimension:value (country:US, status:404, host:www.example.com, path:/login, cache:miss, colo:FRA).',
    inputSchema: {
      ...zoneId,
      range: z.enum(BREAKDOWN_RANGES).default('24h'),
      filter: z.string().max(600).optional(),
    },
  }, ({ zone_id, range, filter }) => reply(async () => {
    const parsed = filter ? parseBreakdownFilter(filter) : null;
    if (filter && !parsed) throw new McpError(400, 'filter: use dimension:value, with dimension one of ' + BREAKDOWN_DIMENSIONS.join(', '));
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const breakdown = await guardRead(identity,
      operationForZone(zone, { kind: 'zone_read', tool: 'get_http_breakdown', method: 'POST', path: '/graphql' }),
      (auth) => getHttpBreakdown({ zone, auth, plan, priority: 'interactive' }, range, parsed));
    return { zone: zone.name, plan, ...breakdown };
  }));
  server.registerTool('list_access_rules', {
    description: 'List the IP access rules that apply to a zone: each allows (whitelist), challenges (challenge, js_challenge, managed_challenge) or blocks requests from one IPv4 or IPv6 address, IP range, ASN or country (T1 = Tor). scope says where a rule lives: zone (this zone only), account (every zone of the account; included when this token can read the account) or user. Only the action and the notes of a rule can change. Blocking a country needs the Enterprise plan.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const withAccount = hasCapability(identity.principal, 'asset:read', { cfAccountId: zone.cfAccountId });
    const rules = await guardRead(identity,
      operationForZone(zone, { kind: 'zone_read', tool: 'list_access_rules', method: 'GET', path: `/zones/${zone_id}${ACCESS_RULES_PATH}` }),
      async (auth) => {
        const own = await cfFetchAll(auth, `/zones/${zone_id}${ACCESS_RULES_PATH}`, { priority: 'interactive' });
        let account: unknown[] = [];
        if (withAccount) {
          try {
            account = await cfFetchAll(auth, `/accounts/${zone.cfAccountId}${ACCESS_RULES_PATH}`, { priority: 'interactive' });
          } catch (err) {
            // A credential without account access still lists the zone's rules.
            if (!(err instanceof CloudflareApiError)) throw err;
          }
        }
        return mergeAccessRules(own, account);
      });
    return { zone: zone.name, plan: normalizePlan(zone.planId), rules };
  }));
  server.registerTool('list_user_agent_rules', {
    description: 'List the zone\'s User Agent Blocking rules: each blocks or challenges (managed_challenge, js_challenge = non-interactive, challenge = interactive) requests whose User-Agent header equals userAgent exactly (no wildcards). Paused rules do nothing. limit is how many rules the zone\'s plan allows. Cloudflare recommends custom rules for new work.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const path = `/zones/${zone_id}${UA_RULES_PATH}`;
    const raw = await guardRead(identity, operationForZone(zone, { kind: 'zone_read', tool: 'list_user_agent_rules', method: 'GET', path }),
      (auth) => cfFetchAll(auth, path, { priority: 'interactive' }));
    const plan = normalizePlan(zone.planId);
    const rules = raw.map(serializeUaRule).filter((rule): rule is UaRuleView => rule !== null);
    return { zone: zone.name, plan, limit: UA_RULE_LIMITS[plan], rules };
  }));
  server.registerTool('list_zone_lockdowns', {
    description: 'List the zone\'s Zone Lockdown rules: requests to the listed URLs (wildcards *) are blocked with error 1106 unless they come from one of the allowed IP addresses or ranges. A lower priority number is evaluated first; paused rules do nothing. Zone Lockdown needs a paid plan; limit is how many rules the plan allows. Cloudflare recommends custom rules for new work.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const path = `/zones/${zone_id}${LOCKDOWNS_PATH}`;
    const raw = await guardRead(identity, operationForZone(zone, { kind: 'zone_read', tool: 'list_zone_lockdowns', method: 'GET', path }),
      (auth) => cfFetchAll(auth, path, { priority: 'interactive' }));
    const plan = normalizePlan(zone.planId);
    const rules = raw.map(serializeLockdown).filter((rule): rule is LockdownView => rule !== null);
    return { zone: zone.name, plan, limit: LOCKDOWN_LIMITS[plan], rules };
  }));
  server.registerTool('get_zone_hold', {
    description: 'Read the zone\'s zone hold (Enterprise): while on, nobody else in the organisation can add this hostname to another Cloudflare account, and with includeSubdomains its subdomains and SSL for SaaS custom hostnames are blocked too. state is on, off, or released (turned off until releasedUntil, when Cloudflare turns it back on).',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'get_zone_hold', method: 'GET', path: `/zones/${zone_id}${HOLD_PATH}`,
    }));
    const plan = normalizePlan(zone.planId);
    return { zone: zone.name, plan, available: plan === 'enterprise', ...serializeHold(result) };
  }));
  server.registerTool('get_security_txt', {
    description: 'Read the zone\'s security.txt (RFC 9116), which Cloudflare serves at /.well-known/security.txt while enabled: contacts for reporting vulnerabilities, expiry, encryption key, policy, acknowledgments, hiring and preferred languages. securityTxt is null when none is configured; expired tells whether the file has gone stale.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'get_security_txt', method: 'GET', path: `/zones/${zone_id}${SECURITY_TXT_PATH}`,
    }));
    const file = serializeSecurityTxt(result);
    return {
      zone: zone.name,
      url: `https://${zone.name}/.well-known/security.txt`,
      securityTxt: file && { ...file, expired: Date.parse(file.expires) <= Date.now() },
    };
  }));
  server.registerTool('get_leaked_credential_checks', {
    description: 'Read leaked credentials detection: whether Cloudflare checks login credentials against known breaches, the request fields it sets for rules (with the plan each needs and whether this zone has it), and the custom detection locations (Enterprise): ruleset expressions that find the username in a request (password expressions are withheld, like every value under a key that names a password). detections is null where custom locations are not available.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const { result } = await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool: 'get_leaked_credential_checks', method: 'GET', path: `/zones/${zone_id}${CHECKS_PATH}`,
    }));
    // MCP reads redact every key that names a password, so only the username expression of a detection comes through.
    let detections: Array<{ id: string; username: string }> | null = null;
    if (customDetectionsAvailable(plan)) {
      try {
        const list = await guardOperation(identity, operationForZone(zone, {
          kind: 'zone_read', tool: 'get_leaked_credential_checks', method: 'GET', path: `/zones/${zone_id}${DETECTIONS_PATH}`,
        }));
        detections = (Array.isArray(list.result) ? list.result : []).map(serializeDetection)
          .filter((item): item is Detection => item !== null)
          .map((item) => ({ id: item.id, username: item.username }));
      } catch (err) {
        // An Enterprise zone without the entitlement answers 403: the switch still reads.
        if (!(err instanceof CloudflareApiError && (err.status === 403 || err.status === 404))) throw err;
      }
    }
    return {
      zone: zone.name,
      plan,
      enabled: Boolean((result as { enabled?: boolean } | null)?.enabled),
      fields: DETECTION_FIELDS.map((item) => ({ ...item, available: planAllows(plan, item.minPlan) })),
      customAvailable: customDetectionsAvailable(plan),
      detections,
    };
  }));
  /** A list read through the guardrails: the newest items, or why the zone does not have the list. */
  async function guardedList<T>(zone: ReturnType<typeof resolveZone>, tool: string, path: string, query: Operation['query'],
    serialize: (value: unknown) => T | null) {
    try {
      const { result } = await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool, method: 'GET', path: `/zones/${zone.cfZoneId}${path}`, query }));
      return { available: true as const, items: (Array.isArray(result) ? result : []).map(serialize).filter((item): item is T => item !== null) };
    } catch (err) {
      if (notEntitled(err)) return { available: false as const, reason: 'not_entitled' as const };
      throw err;
    }
  }
  const MCP_LIST = 25;
  server.registerTool('get_client_side_security', {
    description: `Read client-side security (formerly Page Shield): whether it is on, and what Cloudflare has seen load in visitors' browsers: scripts (every plan), the connections they open and the cookies the site sets (Business and up), and content security policies (the Advanced add-on, which also reports malicious scripts with their categories and a 1-99 score where lower is more suspicious). Each list holds up to ${MCP_LIST} items, malicious first, then newest; a list the zone does not have says why (plan, with the plan it needs, or not_entitled). settings is null when the zone cannot use client-side security at all.`,
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const tool = 'get_client_side_security';
    let settings: ReturnType<typeof pageShieldState> | null = null;
    try {
      const { result } = await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool, method: 'GET', path: `/zones/${zone_id}${PAGE_SHIELD_PATH}` }));
      settings = pageShieldState(result);
    } catch (err) {
      if (!notEntitled(err)) throw err;
    }
    const monitor = { per_page: MCP_LIST, order_by: 'last_seen_at', direction: 'desc', prioritize_malicious: true, status: 'active,infrequent' };
    const byPlan = <T>(minPlan: 'free' | 'business', read: () => Promise<T>) =>
      planAllows(plan, minPlan) ? read() : Promise.resolve({ available: false as const, reason: 'plan' as const, minPlan });
    const unavailable = { available: false as const, reason: 'not_entitled' as const };
    const [scripts, connections, cookies, policies] = settings ? await Promise.all([
      byPlan(CLIENT_LIST_PLANS.scripts, () => guardedList(zone, tool, PAGE_SHIELD_PATH + '/scripts', monitor, serializeScript)),
      byPlan(CLIENT_LIST_PLANS.connections, () => guardedList(zone, tool, PAGE_SHIELD_PATH + '/connections', monitor, serializeConnection)),
      byPlan(CLIENT_LIST_PLANS.cookies, () => guardedList(zone, tool, PAGE_SHIELD_PATH + '/cookies',
        { per_page: MCP_LIST, order_by: 'last_seen_at', direction: 'desc' }, serializeCookie)),
      guardedList(zone, tool, PAGE_SHIELD_PATH + '/policies', undefined, serializePolicy),
    ]) : [unavailable, unavailable, unavailable, unavailable];
    return {
      zone: zone.name,
      plan,
      settings: settings && { enabled: settings.enabled, useCloudflareReportingEndpoint: settings.use_cloudflare_reporting_endpoint, useConnectionUrlPath: settings.use_connection_url_path },
      scripts, connections, cookies, policies,
    };
  }));
  server.registerTool('get_api_shield', {
    description: `Read API Shield: the API endpoints saved in Endpoint Management (method, host, path, and the schema that validates each with its action), the endpoints API Discovery found that wait for review (with their average traffic; needs the API Shield add-on), the uploaded OpenAPI schemas (names only), the default action for requests that fail schema validation, the session identifiers that tell API clients apart, and the plan's limits on saved endpoints and enabled schemas. Each list holds up to ${MCP_LIST} items; a part the zone does not have is marked not_entitled (lists) or null.`,
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const tool = 'get_api_shield';
    const optional = async <T>(path: string, read: (result: unknown) => T): Promise<T | null> => {
      try {
        const { result } = await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool, method: 'GET', path: `/zones/${zone_id}${path}` }));
        return read(result);
      } catch (err) {
        if (notEntitled(err)) return null;
        throw err;
      }
    };
    const [operations, discovery, schemas, validation, sessionIdentifiers] = await Promise.all([
      guardedList(zone, tool, '/api_gateway/operations', { per_page: MCP_LIST, order: 'host', direction: 'asc', feature: 'schema_info' }, serializeOperation),
      guardedList(zone, tool, '/api_gateway/discovery/operations', { per_page: MCP_LIST, state: 'review', order: 'traffic_stats.requests', direction: 'desc' }, serializeDiscovered),
      guardedList(zone, tool, '/schema_validation/schemas', { per_page: MCP_LIST, omit_source: true }, serializeSchema),
      optional('/schema_validation/settings', (result) => {
        const raw = (result ?? {}) as Record<string, unknown>;
        return { defaultAction: raw.validation_default_mitigation_action ?? 'none', override: raw.validation_override_mitigation_action ?? null };
      }),
      optional('/api_gateway/configuration', (result) => {
        const list = ((result ?? {}) as { auth_id_characteristics?: unknown }).auth_id_characteristics;
        return (Array.isArray(list) ? list : []).filter((item): item is { type: string; name: string } =>
          Boolean(item) && typeof item.type === 'string' && typeof item.name === 'string').map(({ type, name }) => ({ type, name }));
      }),
    ]);
    return { zone: zone.name, plan, limits: API_SHIELD_LIMITS[plan], operations, discovery, schemas, validation, sessionIdentifiers };
  }));
  server.registerTool('get_speed_tests', {
    description: 'Read the zone\'s Observatory speed tests: the pages tested (address without scheme, test region, and DAILY or WEEKLY while on a schedule) with their latest Lighthouse run for mobile and desktop (performance score 0-100; FCP, LCP, TBT, Speed Index, TTI and TTFB in milliseconds; CLS unitless; a failed run carries its error code), the tests and schedules left in the plan\'s quota, and the test regions with whether the plan includes each.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const tool = 'get_speed_tests';
    const read = async (path: string) => (await guardOperation(identity, operationForZone(zone, {
      kind: 'zone_read', tool, method: 'GET', path: `/zones/${zone_id}${SPEED_PATH}${path}`,
    }))).result;
    const [availability, pages] = await Promise.all([read('/availabilities'), read('/pages')]);
    return {
      zone: zone.name,
      plan,
      ...serializeAvailability(availability, plan),
      pages: (Array.isArray(pages) ? pages : []).map(serializePage).filter(Boolean),
    };
  }));
  server.registerTool('get_cache_performance', {
    description: 'Read the zone\'s cache add-ons: Cache Reserve (on or off, and the latest clear of everything it holds), Regional Tiered Cache (Enterprise), Argo Smart Routing (a paid add-on; editable false means the zone does not have it) and cache variants (Enterprise: for each file extension, the image types Cloudflare may serve instead). A feature the zone does not have is available false, with reason plan (and the plan it needs) or not_entitled.',
    inputSchema: zoneId,
  }, ({ zone_id }) => reply(async () => {
    const zone = resolveZone(zone_id);
    const plan = normalizePlan(zone.planId);
    const tool = 'get_cache_performance';
    const read = async (path: string) => {
      try {
        const { result } = await guardOperation(identity, operationForZone(zone, { kind: 'zone_read', tool, method: 'GET', path: `/zones/${zone_id}${path}` }));
        return { ok: true as const, result: (result ?? {}) as { value?: unknown; editable?: boolean; state?: string; start_ts?: string; end_ts?: string } };
      } catch (err) {
        if (notEntitled(err)) return { ok: false as const };
        throw err;
      }
    };
    const unavailable = { available: false as const, reason: 'not_entitled' as const };
    const enterpriseOnly = { available: false as const, reason: 'plan' as const, minPlan: 'enterprise' as const };
    const onOff = async (path: string) => {
      const res = await read(path);
      return res.ok ? { available: true as const, value: String(res.result.value ?? 'off'), editable: res.result.editable !== false } : unavailable;
    };
    const [reserve, clear, regionalTieredCache, argoSmartRouting, variants] = await Promise.all([
      onOff('/cache/cache_reserve'),
      read('/cache/cache_reserve_clear'),
      plan === 'enterprise' ? onOff('/cache/regional_tiered_cache') : enterpriseOnly,
      onOff('/argo/smart_routing'),
      plan === 'enterprise'
        ? read('/cache/variants').then((res) => ({ available: true as const, value: res.ok ? variantsState(res.result.value) : null }))
        : enterpriseOnly,
    ]);
    const lastClear = clear.ok && clear.result.state
      ? { state: clear.result.state, startedAt: clear.result.start_ts ?? null, endedAt: clear.result.end_ts ?? null }
      : null;
    return {
      zone: zone.name,
      plan,
      cacheReserve: reserve.available ? { ...reserve, lastClear } : reserve,
      regionalTieredCache,
      argoSmartRouting,
      variants,
    };
  }));
  server.registerTool('upsert_dns_record', { description: 'Create or update a single scoped DNS record',
    inputSchema: { ...zoneId, record_id: resourceId.optional(), record: dnsRecord, reason } },
    ({ zone_id, record_id, record, reason: why }) => reply(async () => {
      const zone = resolveZone(zone_id);
      const zoneName = zone.name.toLowerCase();
      const inputName = record.name.toLowerCase().replace(/\.$/, '');
      const name = inputName === '@' ? zoneName : inputName.includes('.') ? inputName : `${inputName}.${zoneName}`;
      if (!zoneHostname(name, zoneName) || !/^(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(name)) {
        throw new McpError(400, 'DNS name must belong to the target zone');
      }
      if ((record.type === 'A' && isIP(record.content) !== 4) || (record.type === 'AAAA' && isIP(record.content) !== 6)) {
        throw new McpError(400, 'DNS record content must match its IP address family');
      }
      const path = `/zones/${zone_id}/dns_records`;
      const operation = operationForZone(zone, { kind: 'dns', method: 'POST', path, reason: why, body: { ...record, name } });
      if (!record_id) {
        const records = await findDnsRecords(identity, operation, { 'name.exact': name, type: record.type });
        const matching = records.filter((item) => item?.name?.toLowerCase() === name && item.type === record.type);
        if (matching.length > 1) throw new McpError(409, 'Multiple DNS records match. Specify record_id.');
        if (matching[0]) record_id = resourceId.parse(matching[0].id);
      }
      if (record_id) {
        operation.method = 'PATCH';
        operation.path = operation.previewPath = `${path}/${record_id}`;
      }
      return guardOperation(identity, operation);
    }));
  server.registerTool('purge_zone_cache', { description: 'Purge one URL or request approval to purge an entire zone',
    inputSchema: { ...zoneId, url: z.string().url().max(2048).optional(), purge_everything: z.boolean().optional(), reason } },
    ({ zone_id, url, purge_everything, reason: why }) => reply(() => {
      const zone = resolveZone(zone_id);
      if (Boolean(url) === Boolean(purge_everything)) throw new McpError(400, 'Specify one URL or purge_everything');
      if (url) {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash ||
          !zoneHostname(parsed.hostname, zone.name.toLowerCase())) throw new McpError(400, 'Purge URL must belong to the zone');
      }
      return guardOperation(identity, operationForZone(zone, { kind: 'cache', method: 'POST',
        path: `/zones/${zone_id}/purge_cache`, reason: why, body: url ? { files: [url] } : { purge_everything: true } }));
    }));
  server.registerTool('apply_power_tweak', { description: 'Set ECH, HTTP/3, or JavaScript detections',
    inputSchema: { ...zoneId, setting: z.enum(['enable_js', 'ech', 'http3']), value: z.boolean(), reason } },
    ({ zone_id, setting, value, reason: why }) => reply(() => {
      const zone = resolveZone(zone_id);
      const bot = setting === 'enable_js';
      const path = `/zones/${zone_id}/${bot ? 'bot_management' : `settings/${setting}`}`;
      return guardOperation(identity, operationForZone(zone, { kind: 'tweak', method: bot ? 'PUT' : 'PATCH', path,
        previewPath: path, reason: why, body: bot ? { enable_js: value } : { value: value ? 'on' : 'off' } }));
    }));
  server.registerTool('cf_api_search', { description: 'Search Cloudflare OpenAPI operations',
    inputSchema: { query: z.string().trim().min(1).max(200), tag: z.string().max(100).optional(), method: z.enum(methods).optional() } },
    ({ query, tag, method }) => reply(() => {
      requireRead(identity, 'openapi:read');
      return { operations: searchOpenApi(query, tag, method) };
    }));
  server.registerTool('cf_api_inspect', { description: 'Inspect Cloudflare OpenAPI parameters and request schema',
    inputSchema: { operation_id: rawInput.operation_id } },
    ({ operation_id }) => reply(() => {
      requireRead(identity, 'openapi:read');
      return { operation: inspectOpenApi(operation_id) };
    }));
  server.registerTool('cf_api_execute', { description: 'Execute a scoped Cloudflare operation by ID. Raw writes require approval.', inputSchema: rawInput },
    (input) => reply(() => guardOperation(identity, rawOperation(input))));
  return server;
}
