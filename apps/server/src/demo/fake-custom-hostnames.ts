import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, page, route, type FakeRequest } from './router';
import { clone, daysAgo, daysAhead, hex, newUuid, nowIso, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Custom hostnames (Cloudflare for SaaS): `/zones/{zone_id}/custom_hostnames` and its fallback origin.
//
// Northwind's main zone serves four SaaS customers: two active, one waiting for validation that moves on to
// issuance, deployment and active as it is read (so a page that polls it watches the certificate arrive) and one
// whose validation timed out. Aurora Studio's zones are not enabled for SaaS and refuse every call. New hostnames
// walk the same path as the pending one; a PATCH with the same validation method starts the walk again. Error
// codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Plan = 'activate' | 'fail' | 'none';

interface SslState {
  id: string;
  status: string;
  method: string;
  type: string;
  certificate_authority: string;
  settings: { min_tls_version?: string; ciphers?: string[] };
  bundle_method: string;
  wildcard: boolean;
  txt_name: string;
  txt_value: string;
  http_url: string;
  http_body: string;
  issuer?: string;
  expires_on?: string;
  validation_errors?: Array<{ message: string }>;
}

interface Hostname {
  id: string;
  hostname: string;
  status: string;
  ssl: SslState;
  ownership_name: string;
  ownership_value: string;
  custom_origin_server?: string;
  custom_origin_sni?: string;
  custom_metadata?: Record<string, unknown>;
  created_at: string;
  verification_errors: string[];
  /** How the hostname moves on as it is read, and how far it got. */
  plan: Plan;
  reads: number;
}

interface FallbackOrigin {
  origin: string;
  status: string;
  created_at: string;
  updated_at: string;
  reads: number;
}

const hostnames = new Map<string, Hostname[]>();
const fallbacks = new Map<string, FallbackOrigin | null>();
onZoneDeleted((zone) => {
  hostnames.delete(zone.id);
  fallbacks.delete(zone.id);
});

const METHODS = ['http', 'txt', 'email'];
const AUTHORITIES = ['google', 'lets_encrypt', 'ssl_com'];
const TLS = ['1.0', '1.1', '1.2', '1.3'];
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const ISSUERS: Record<string, string> = { google: 'Google Trust Services', lets_encrypt: "Let's Encrypt", ssl_com: 'SSL.com' };

/** Reads after which a walking hostname reaches each step. */
const STEPS = { issuance: 3, deployment: 4, active: 5 };

/** Aurora Studio has not enabled Cloudflare for SaaS on its zones. */
const entitled = (zone: DemoZone) => zone.accountKey !== 'aurora';

function requireEntitled(zone: DemoZone): void {
  if (!entitled(zone)) fail(403, 1414, 'Cloudflare for SaaS is not enabled for this zone. Enable custom hostnames on the zone before adding any.');
}

function sslFor(seed: string, hostname: string, method: string, ca: string, settings: SslState['settings'] = {}): SslState {
  return {
    id: uuid(`ch-ssl:${seed}`), status: 'pending_validation', method, type: 'dv', certificate_authority: ca, settings,
    bundle_method: 'ubiquitous', wildcard: hostname.startsWith('*.'),
    txt_name: `_acme-challenge.${hostname.replace(/^\*\./, '')}`, txt_value: hex(`ch-txt:${seed}`, 43),
    http_url: `http://${hostname.replace(/^\*\./, '')}/.well-known/acme-challenge/${hex(`ch-http:${seed}`, 40)}`, http_body: hex(`ch-body:${seed}`, 64),
  };
}

function make(zone: DemoZone, hostname: string, opts: { method: string; ca: string; age: number; plan: Plan; active?: boolean; extra?: Partial<Hostname>; settings?: SslState['settings'] }): Hostname {
  const seed = `${zone.id}:${hostname}`;
  const item: Hostname = {
    id: uuid(`ch:${seed}`), hostname, status: 'pending', ssl: sslFor(seed, hostname, opts.method, opts.ca, opts.settings),
    ownership_name: `_cf-custom-hostname.${hostname.replace(/^\*\./, '')}`, ownership_value: uuid(`ch-own:${seed}`),
    created_at: daysAgo(opts.age), verification_errors: [], plan: opts.plan, reads: 0, ...opts.extra,
  };
  if (opts.active) activate(item, opts.age);
  return item;
}

function activate(item: Hostname, ageDays = 0): void {
  item.status = 'active';
  item.ssl.status = 'active';
  item.ssl.issuer = ISSUERS[item.ssl.certificate_authority] ?? 'Google Trust Services';
  item.ssl.expires_on = daysAhead(90 - Math.min(ageDays % 90, 80));
  item.ssl.validation_errors = undefined;
  item.verification_errors = [];
  item.plan = 'none';
}

function hostnamesOf(zone: DemoZone): Hostname[] {
  let list = hostnames.get(zone.id);
  if (!list) {
    list = [];
    if (zone.name === 'northwind.example') {
      list.push(
        make(zone, 'shop.acme-retail.example', {
          method: 'txt', ca: 'google', age: 120, plan: 'none', active: true, settings: { min_tls_version: '1.2' },
          extra: { custom_metadata: { customer_id: 'acme-1042', tier: 'pro' } },
        }),
        make(zone, 'portal.globex.example', {
          method: 'http', ca: 'lets_encrypt', age: 64, plan: 'none', active: true,
          extra: { custom_origin_server: 'eu-origin.northwind.example', custom_origin_sni: 'eu-origin.northwind.example' },
        }),
        make(zone, 'app.initech.example', { method: 'txt', ca: 'google', age: 0, plan: 'activate' }),
        make(zone, 'checkout.umbrella.example', { method: 'http', ca: 'lets_encrypt', age: 9, plan: 'fail' }),
      );
      const failed = list[3]!;
      failed.ssl.status = 'validation_timed_out';
      failed.ssl.validation_errors = [{ message: `The certificate authority could not find the validation token at ${failed.ssl.http_url} (HTTP 404).` }];
      failed.verification_errors = ['custom hostname does not CNAME to this zone.'];
      failed.plan = 'none';
    }
    hostnames.set(zone.id, list);
  }
  return list;
}

/** One more look at a hostname: a walking one moves a step along. */
function advance(item: Hostname): void {
  if (item.plan === 'none') return;
  item.reads++;
  if (item.plan === 'fail') {
    if (item.reads >= STEPS.issuance) {
      item.ssl.status = 'validation_timed_out';
      item.ssl.validation_errors = [{ message: `The certificate authority could not find the validation token for ${item.hostname}.` }];
      item.verification_errors = ['custom hostname does not CNAME to this zone.'];
      item.plan = 'none';
    }
    return;
  }
  if (item.reads >= STEPS.active) activate(item);
  else if (item.reads >= STEPS.deployment) { item.ssl.status = 'pending_deployment'; item.status = 'active'; }
  else if (item.reads >= STEPS.issuance) item.ssl.status = 'pending_issuance';
}

/** Restarts validation (a new hostname, a PATCH that repeats the method, or a method change). */
function startValidation(item: Hostname, method: string): void {
  const changed = method !== item.ssl.method;
  item.ssl.method = method;
  if (item.ssl.status === 'active' && !changed) return;
  item.ssl.status = 'pending_validation';
  item.ssl.validation_errors = undefined;
  item.verification_errors = [];
  if (item.status !== 'active') item.status = 'pending';
  item.reads = 0;
  // The failed fixture fails again: its customer still has not published the token.
  item.plan = item.hostname === 'checkout.umbrella.example' ? 'fail' : 'activate';
}

function view(item: Hostname): Record<string, unknown> {
  const s = item.ssl;
  const validating = ['pending_validation', 'validation_timed_out', 'initializing'].includes(s.status);
  const record = s.method === 'txt' ? { txt_name: s.txt_name, txt_value: s.txt_value, status: 'pending' }
    : s.method === 'http' ? { http_url: s.http_url, http_body: s.http_body, status: 'pending' }
      : { emails: ['admin', 'administrator', 'hostmaster', 'postmaster', 'webmaster'].map((box) => `${box}@${item.hostname.replace(/^\*\./, '').split('.').slice(-2).join('.')}`), status: 'pending' };
  return clone({
    id: item.id,
    hostname: item.hostname,
    status: item.status,
    created_at: item.created_at,
    ...(item.status !== 'active' ? {
      ownership_verification: { type: 'txt', name: item.ownership_name, value: item.ownership_value },
      ownership_verification_http: { http_url: `http://${item.hostname.replace(/^\*\./, '')}/.well-known/cf-custom-hostname-challenge/${item.id}`, http_body: item.ownership_value },
    } : {}),
    ...(item.verification_errors.length ? { verification_errors: item.verification_errors } : {}),
    ...(item.custom_origin_server ? { custom_origin_server: item.custom_origin_server } : {}),
    ...(item.custom_origin_sni ? { custom_origin_sni: item.custom_origin_sni } : {}),
    ...(item.custom_metadata ? { custom_metadata: item.custom_metadata } : {}),
    ssl: {
      id: s.id, status: s.status, method: s.method, type: s.type, certificate_authority: s.certificate_authority, settings: s.settings,
      bundle_method: s.bundle_method, wildcard: s.wildcard,
      ...(s.issuer && s.status === 'active' ? { issuer: s.issuer, expires_on: s.expires_on } : {}),
      ...(validating ? { validation_records: [record] } : {}),
      ...(s.validation_errors ? { validation_errors: s.validation_errors } : {}),
    },
  });
}

function find(req: FakeRequest): Hostname {
  requireEntitled(req.zone);
  const item = hostnamesOf(req.zone).find((candidate) => candidate.id === req.params.hostnameId);
  if (!item) fail(404, 1436, 'The custom hostname was not found.');
  return item;
}

type Body = Record<string, unknown>;

/** Checks `ssl` the way Cloudflare does; returns the method, authority and settings to store. */
function checkedSsl(raw: unknown): { method: string; ca?: string; settings?: SslState['settings'] } {
  if (!raw || typeof raw !== 'object') fail(400, 1409, 'ssl is required: give at least a validation method and type.');
  const ssl = raw as Body;
  if (!METHODS.includes(String(ssl.method))) fail(400, 1409, 'ssl.method must be http, txt or email.');
  if (ssl.type !== 'dv') fail(400, 1410, 'ssl.type must be dv.');
  if (ssl.certificate_authority === 'digicert') fail(400, 1411, 'DigiCert no longer issues certificates for custom hostnames; choose another authority.');
  if (ssl.certificate_authority !== undefined && !AUTHORITIES.includes(String(ssl.certificate_authority))) fail(400, 1411, 'Unknown certificate_authority.');
  const settings = (ssl.settings && typeof ssl.settings === 'object' ? ssl.settings : undefined) as Body | undefined;
  if (settings?.min_tls_version !== undefined && !TLS.includes(String(settings.min_tls_version))) fail(400, 1412, 'settings.min_tls_version must be 1.0, 1.1, 1.2 or 1.3.');
  if (settings?.ciphers !== undefined && (!Array.isArray(settings.ciphers) || !settings.ciphers.every((cipher) => typeof cipher === 'string' && /^[A-Z0-9_-]+$/.test(cipher)))) {
    fail(400, 1412, 'settings.ciphers must list BoringSSL cipher names.');
  }
  return {
    method: String(ssl.method),
    ...(ssl.certificate_authority ? { ca: String(ssl.certificate_authority) } : {}),
    ...(settings ? { settings: { ...(settings.min_tls_version ? { min_tls_version: String(settings.min_tls_version) } : {}), ...(Array.isArray(settings.ciphers) ? { ciphers: settings.ciphers as string[] } : {}) } } : {}),
  };
}

function checkedOrigin(zone: DemoZone, value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  const origin = String(value).toLowerCase();
  if (!HOST.test(origin) || !(origin === zone.name || origin.endsWith(`.${zone.name}`))) {
    fail(400, 1442, `custom_origin_server must be a hostname of ${zone.name} with a DNS record.`);
  }
  return origin;
}

function checkedMetadata(zone: DemoZone, value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 1443, 'custom_metadata must be an object.');
  if (zone.plan !== 'enterprise') fail(403, 1444, 'custom_metadata needs an Enterprise plan.');
  return value as Record<string, unknown>;
}

function fallbackOf(zone: DemoZone): FallbackOrigin | null {
  if (!fallbacks.has(zone.id)) {
    fallbacks.set(zone.id, zone.name === 'northwind.example'
      ? { origin: 'saas-fallback.northwind.example', status: 'active', created_at: daysAgo(200), updated_at: daysAgo(31), reads: 0 }
      : null);
  }
  return fallbacks.get(zone.id) ?? null;
}

function fallbackView(origin: FallbackOrigin): Record<string, unknown> {
  // A new fallback origin deploys within a couple of reads.
  if (origin.status === 'pending_deployment' && ++origin.reads >= 2) origin.status = 'active';
  return { origin: origin.origin, status: origin.status, created_at: origin.created_at, updated_at: origin.updated_at, errors: [] };
}

export function registerCustomHostnameRoutes(): void {
  route('GET', '/zones/:zoneId/custom_hostnames', (req) => {
    requireEntitled(req.zone);
    const contains = (req.query.get('hostname.contain') ?? req.query.get('hostname') ?? '').toLowerCase();
    const exact = req.query.get('hostname.exact')?.toLowerCase();
    const id = req.query.get('id');
    const list = hostnamesOf(req.zone)
      .filter((item) => (!contains || item.hostname.includes(contains)) && (!exact || item.hostname === exact) && (!id || item.id === id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const perPage = Math.min(1000, Math.max(5, Number(req.query.get('per_page')) || 20));
    const pageNo = Math.max(1, Number(req.query.get('page')) || 1);
    for (const item of list.slice((pageNo - 1) * perPage, pageNo * perPage)) advance(item);
    return page(list.map(view), req.query, 20);
  });

  route('GET', '/zones/:zoneId/custom_hostnames/quota', (req) => {
    requireEntitled(req.zone);
    const allocated = req.zone.plan === 'enterprise' ? 5000 : 100;
    const used = hostnamesOf(req.zone).length;
    return { allocated, used, hard_cap: allocated * 2, exceeded: used > allocated };
  });

  route('POST', '/zones/:zoneId/custom_hostnames', (req) => {
    requireEntitled(req.zone);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Body;
    const name = typeof body.hostname === 'string' ? body.hostname.trim().toLowerCase() : '';
    if (!HOST.test(name.startsWith('*.') ? name.slice(2) : name)) fail(400, 1401, 'hostname is not a valid hostname.');
    const list = hostnamesOf(req.zone);
    if (list.some((item) => item.hostname === name)) fail(409, 1406, 'Duplicate custom hostname found.');
    const ssl = checkedSsl(body.ssl);
    const origin = checkedOrigin(req.zone, body.custom_origin_server);
    const metadata = checkedMetadata(req.zone, body.custom_metadata);
    const seed = newUuid('custom-hostname');
    const item: Hostname = {
      id: seed, hostname: name, status: 'pending', ssl: sslFor(seed, name, ssl.method, ssl.ca ?? 'google', ssl.settings),
      ownership_name: `_cf-custom-hostname.${name.replace(/^\*\./, '')}`, ownership_value: uuid(`ch-own:${seed}`),
      created_at: nowIso(), verification_errors: [], plan: 'activate', reads: 0,
      ...(origin ? { custom_origin_server: origin } : {}),
      ...(typeof body.custom_origin_sni === 'string' && body.custom_origin_sni ? { custom_origin_sni: body.custom_origin_sni.toLowerCase() } : {}),
      ...(metadata ? { custom_metadata: metadata } : {}),
    };
    list.push(item);
    return view(item);
  });

  route('GET', '/zones/:zoneId/custom_hostnames/fallback_origin', (req) => {
    requireEntitled(req.zone);
    const origin = fallbackOf(req.zone);
    if (!origin) fail(404, 1551, 'No fallback origin is set for this zone.');
    return fallbackView(origin);
  });

  route('PUT', '/zones/:zoneId/custom_hostnames/fallback_origin', (req) => {
    requireEntitled(req.zone);
    const value = typeof req.body?.origin === 'string' ? req.body.origin.trim().toLowerCase() : '';
    if (!HOST.test(value)) fail(400, 1552, 'origin must be a hostname.');
    if (!(value === req.zone.name || value.endsWith(`.${req.zone.name}`))) fail(400, 1553, `The fallback origin must be a proxied DNS record of ${req.zone.name}.`);
    const current = fallbackOf(req.zone);
    const next: FallbackOrigin = { origin: value, status: 'pending_deployment', created_at: current?.created_at ?? nowIso(), updated_at: nowIso(), reads: 0 };
    fallbacks.set(req.zone.id, next);
    return { origin: next.origin, status: next.status, created_at: next.created_at, updated_at: next.updated_at, errors: [] };
  });

  route('DELETE', '/zones/:zoneId/custom_hostnames/fallback_origin', (req) => {
    requireEntitled(req.zone);
    const current = fallbackOf(req.zone);
    if (!current) fail(404, 1551, 'No fallback origin is set for this zone.');
    fallbacks.set(req.zone.id, null);
    return { origin: current.origin, status: 'pending_deletion', created_at: current.created_at, updated_at: nowIso(), errors: [] };
  });

  route('GET', '/zones/:zoneId/custom_hostnames/:hostnameId', (req) => {
    const item = find(req);
    advance(item);
    return view(item);
  });

  route('PATCH', '/zones/:zoneId/custom_hostnames/:hostnameId', (req) => {
    const item = find(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Body;
    if (body.ssl !== undefined) {
      const ssl = checkedSsl(body.ssl);
      if (ssl.ca) item.ssl.certificate_authority = ssl.ca;
      if (ssl.settings) item.ssl.settings = { ...item.ssl.settings, ...ssl.settings };
      startValidation(item, ssl.method);
    }
    if (body.custom_origin_server !== undefined) {
      const origin = checkedOrigin(req.zone, body.custom_origin_server);
      if (origin) item.custom_origin_server = origin;
      else delete item.custom_origin_server;
    }
    if (body.custom_origin_sni !== undefined) {
      if (typeof body.custom_origin_sni === 'string' && body.custom_origin_sni) item.custom_origin_sni = body.custom_origin_sni.toLowerCase();
      else delete item.custom_origin_sni;
    }
    const metadata = checkedMetadata(req.zone, body.custom_metadata);
    if (metadata) item.custom_metadata = Object.keys(metadata).length ? metadata : undefined;
    return view(item);
  });

  route('DELETE', '/zones/:zoneId/custom_hostnames/:hostnameId', (req) => {
    const item = find(req);
    const list = hostnamesOf(req.zone);
    list.splice(list.indexOf(item), 1);
    return { id: item.id };
  });
}

/** Puts a zone's hostnames and fallback origin back to the fixture (tests and the self-check change them). */
export function resetDemoCustomHostnames(zoneId: string): void {
  hostnames.delete(zoneId);
  fallbacks.delete(zoneId);
}
