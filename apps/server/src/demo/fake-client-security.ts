import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, page, route, upstreamFailure } from './router';
import { daysAgo, hex, hoursAgo, minutesAgo, nowIso, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Client-side security (`/page_shield`) and API Shield (`/api_gateway`, `/schema_validation`), read-only apart from
// the client-side security settings.
//
// Entitlements follow Cloudflare's plans: script monitoring on every plan, connections and cookies from Business,
// content security policies and malicious-script detection with the Advanced add-on (northwind.example only).
// API Shield's saved endpoints, schemas and settings answer on every plan; discovery needs the API Shield add-on
// (Enterprise zones). Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Settings {
  enabled: boolean;
  use_cloudflare_reporting_endpoint: boolean;
  use_connection_url_path: boolean;
  updated_at: string;
}

const settings = new Map<string, Settings>();

function settingsOf(zone: DemoZone): Settings {
  let value = settings.get(zone.id);
  if (!value) {
    value = { enabled: zone.name !== 'northwind-labs.example', use_cloudflare_reporting_endpoint: true, use_connection_url_path: false, updated_at: daysAgo(90) };
    settings.set(zone.id, value);
  }
  return value;
}

const advanced = (zone: DemoZone) => zone.name === 'northwind.example';
const business = (zone: DemoZone) => zone.plan === 'business' || zone.plan === 'enterprise';

function seen(_seed: string, index: number) {
  return { added_at: daysAgo(60 + index * 7), first_seen_at: daysAgo(58 + index * 7), last_seen_at: index % 4 === 3 ? daysAgo(index + 3) : hoursAgo(index + 1) };
}

/** Third-party code a storefront or marketing site typically runs, plus the site's own bundles. */
function scriptsOf(zone: DemoZone) {
  const site = `https://${zone.name}`;
  const pages = [`${site}/`, `${site}/checkout`, `${site}/account`];
  const urls = [
    `${site}/assets/app.4f2c91.js`,
    `${site}/assets/vendor.81be0d.js`,
    'https://static.cloudflareinsights.com/beacon.min.js',
    'https://www.googletagmanager.com/gtag/js',
    'https://js.stripe.com/v3/',
    'https://cdn.jsdelivr.net/npm/dayjs@1.11.13/dayjs.min.js',
    'https://widget.intercom.io/widget/x7k2p9',
  ];
  if (zone.plan === 'free') urls.splice(4);
  const list = urls.map((url, index) => {
    const host = new URL(url).host;
    return {
      id: hex(`ps-script:${zone.id}:${url}`), url, host, ...seen(zone.id, index), url_contains_cdn_cgi_path: false,
      first_page_url: pages[index % pages.length], page_urls: pages.slice(0, 1 + (index % pages.length)),
      hash: hex(`ps-hash:${url}`, 64), fetched_at: hoursAgo(index + 2),
      js_integrity_score: advanced(zone) ? 80 + index : null, magecart_score: advanced(zone) ? 85 + index : null,
      malware_score: advanced(zone) ? 90 + index : null, cryptomining_score: advanced(zone) ? 92 : null,
    };
  });
  if (advanced(zone)) {
    // A skimmer injected into the checkout page through a compromised tag.
    list.unshift({
      id: hex(`ps-script:${zone.id}:skimmer`), url: 'https://cdn.analytics-collect.example/c.js?v=3', host: 'cdn.analytics-collect.example',
      added_at: hoursAgo(30), first_seen_at: hoursAgo(30), last_seen_at: minutesAgo(12), url_contains_cdn_cgi_path: false,
      first_page_url: `${site}/checkout`, page_urls: [`${site}/checkout`], hash: hex('ps-hash:skimmer', 64), fetched_at: minutesAgo(40),
      js_integrity_score: 6, magecart_score: 3, malware_score: 12, cryptomining_score: 88,
      ...{ url_reported_malicious: true, domain_reported_malicious: true, malicious_url_categories: ['Magecart'], malicious_domain_categories: ['Malware'] },
    } as (typeof list)[number]);
  }
  return list;
}

function connectionsOf(zone: DemoZone) {
  const site = `https://${zone.name}`;
  const urls = [
    'https://api.stripe.com/v1/payment_intents',
    'https://www.google-analytics.com/g/collect',
    'https://cloudflareinsights.com/cdn-cgi/rum',
    `https://api.${zone.name}/v1/cart`,
    'https://api-iam.intercom.io/messenger/web/ping',
  ];
  const list = urls.map((url, index) => ({
    id: hex(`ps-conn:${zone.id}:${url}`), url, host: new URL(url).host, ...seen(zone.id + 'c', index), url_contains_cdn_cgi_path: url.includes('/cdn-cgi/'),
    first_page_url: index % 2 ? `${site}/` : `${site}/checkout`, page_urls: [`${site}/`, `${site}/checkout`].slice(0, 1 + (index % 2)),
  }));
  if (advanced(zone)) {
    list.unshift({
      id: hex(`ps-conn:${zone.id}:exfil`), url: 'https://collect.analytics-collect.example/p', host: 'collect.analytics-collect.example',
      added_at: hoursAgo(30), first_seen_at: hoursAgo(30), last_seen_at: minutesAgo(12), url_contains_cdn_cgi_path: false,
      first_page_url: `${site}/checkout`, page_urls: [`${site}/checkout`],
      ...{ url_reported_malicious: true, malicious_url_categories: ['Magecart'] },
    } as (typeof list)[number]);
  }
  return list;
}

function cookiesOf(zone: DemoZone) {
  return [
    { name: '__cf_bm', host: zone.name, type: 'first_party', secure_attribute: true, http_only_attribute: true, same_site_attribute: 'none', max_age_attribute: 1800, path_attribute: '/' },
    { name: 'session', host: zone.name, type: 'first_party', secure_attribute: true, http_only_attribute: true, same_site_attribute: 'lax', path_attribute: '/', domain_attribute: '.' + zone.name },
    { name: 'cart_id', host: zone.name, type: 'first_party', secure_attribute: false, http_only_attribute: false, same_site_attribute: 'lax', max_age_attribute: 2_592_000, path_attribute: '/' },
    { name: '_ga', host: zone.name, type: 'first_party', secure_attribute: false, http_only_attribute: false, expires_attribute: new Date(Date.now() + 400 * 86_400_000).toISOString() },
    { name: '__stripe_mid', host: zone.name, type: 'unknown', secure_attribute: true, http_only_attribute: false, same_site_attribute: 'strict' },
  ].map((cookie, index) => ({ id: hex(`ps-cookie:${zone.id}:${cookie.name}`), ...cookie, ...seen(zone.id + 'k', index), page_urls: [`https://${zone.name}/`] }));
}

function policiesOf(zone: DemoZone) {
  return [
    {
      id: hex(`ps-policy:${zone.id}:scripts`), description: 'Checkout: allow known script sources', action: 'allow', enabled: true,
      expression: `http.request.full_uri contains "${zone.name}/checkout"`,
      value: "script-src 'self' https://js.stripe.com https://static.cloudflareinsights.com",
    },
    {
      id: hex(`ps-policy:${zone.id}:report`), description: 'Report everything else', action: 'log', enabled: false,
      expression: `http.host eq "${zone.name}"`, value: "script-src 'self'; connect-src 'self' https://api.stripe.com",
    },
  ];
}

const status = (query: URLSearchParams) => new Set((query.get('status') ?? 'active').split(','));
/** `active`: seen in the last few days; `infrequent` otherwise (the fake has no inactive items). */
const matchesStatus = (item: { last_seen_at: string }, wanted: Set<string>) =>
  wanted.has(Date.now() - Date.parse(item.last_seen_at) < 3 * 86_400_000 ? 'active' : 'infrequent');

function newestFirst<T extends { last_seen_at: string; url_reported_malicious?: boolean }>(items: T[], query: URLSearchParams): T[] {
  const malicious = query.get('prioritize_malicious') === 'true';
  return [...items].sort((a, b) => (malicious ? Number(Boolean(b.url_reported_malicious)) - Number(Boolean(a.url_reported_malicious)) : 0)
    || Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at));
}

// ---- API Shield ----

const OPERATIONS: Record<string, Array<[string, string, string]>> = {
  'northwind.example': [
    ['GET', 'api.northwind.example', '/v1/orders'],
    ['POST', 'api.northwind.example', '/v1/orders'],
    ['GET', 'api.northwind.example', '/v1/orders/{var1}'],
    ['PATCH', 'api.northwind.example', '/v1/orders/{var1}'],
    ['GET', 'api.northwind.example', '/v1/products'],
    ['GET', 'api.northwind.example', '/v1/products/{var1}'],
    ['POST', 'api.northwind.example', '/v1/auth/login'],
    ['POST', 'api.northwind.example', '/v1/auth/refresh'],
  ],
  'northwind-shop.example': [
    ['GET', 'shop.northwind-shop.example', '/api/cart'],
    ['POST', 'shop.northwind-shop.example', '/api/cart/items'],
    ['POST', 'shop.northwind-shop.example', '/api/checkout'],
  ],
};

const DISCOVERED: Array<[string, string, string[], number]> = [
  ['DELETE', '/v1/orders/{var1}', ['ML', 'SessionIdentifier'], 41.5],
  ['GET', '/v1/customers/{var1}', ['ML'], 1288],
  ['POST', '/v1/customers/{var1}/addresses', ['SessionIdentifier'], 96],
  ['GET', '/v2/orders', ['ML', 'LabelDiscovery'], 312.75],
  ['GET', '/internal/debug/vars', ['ML'], 3],
];

const SCHEMA_NAME = 'orders-api.yaml';

function operationsOf(zone: DemoZone) {
  return (OPERATIONS[zone.name] ?? []).map(([method, host, endpoint], index) => {
    const validated = zone.name === 'northwind.example' && endpoint.startsWith('/v1/orders');
    return {
      operation_id: uuid(`apig-op:${zone.id}:${method}:${endpoint}`), method, host, endpoint, last_updated: daysAgo(20 - index),
      features: validated ? {
        schema_info: { active_schema: { id: uuid(`apig-schema:${zone.id}`), name: SCHEMA_NAME, created_at: daysAgo(40) }, mitigation_action: method === 'GET' ? 'log' : 'block' },
      } : {},
    };
  });
}

function discoveredOf(zone: DemoZone) {
  const host = 'api.' + zone.name;
  return DISCOVERED.map(([method, endpoint, origin, requests], index) => ({
    id: uuid(`apig-disc:${zone.id}:${method}:${endpoint}`), method, host, endpoint, origin, state: index === 4 ? 'ignored' : 'review',
    last_updated: hoursAgo(index * 5 + 2), features: { traffic_stats: { requests, period_seconds: 3600, last_updated: hoursAgo(1) } },
  }));
}

interface Schema {
  schema_id: string;
  name: string;
  kind: string;
  validation_enabled: boolean;
  created_at: string;
  source: string;
}

function schemasOf(zone: DemoZone): Schema[] {
  if (zone.name !== 'northwind.example') return [];
  return [
    { schema_id: uuid(`apig-schema:${zone.id}`), name: SCHEMA_NAME, kind: 'openapi_v3', validation_enabled: true, created_at: daysAgo(40), source: 'openapi: 3.0.3\n' },
    { schema_id: uuid(`apig-schema:${zone.id}:draft`), name: 'products-api-draft.json', kind: 'openapi_v3', validation_enabled: false, created_at: daysAgo(6), source: '{}' },
  ];
}

export function registerClientSecurityRoutes(): void {
  const base = '/zones/:zoneId/page_shield';
  route('GET', base, (req) => {
    if (req.zone.flaky) upstreamFailure();
    return { ...settingsOf(req.zone) };
  });
  route('PUT', base, (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = settingsOf(req.zone);
    for (const key of ['enabled', 'use_cloudflare_reporting_endpoint', 'use_connection_url_path'] as const) {
      if (key in body) {
        if (typeof body[key] !== 'boolean') fail(400, 1001, `${key} must be a boolean`);
        current[key] = body[key];
      }
    }
    current.updated_at = nowIso();
    return { ...current };
  });

  route('GET', base + '/scripts', (req) => {
    const wanted = status(req.query);
    return page(newestFirst(scriptsOf(req.zone), req.query).filter((item) => matchesStatus(item, wanted)), req.query);
  });
  route('GET', base + '/scripts/:scriptId', (req) => {
    const found = scriptsOf(req.zone).find((item) => item.id === req.params.scriptId);
    if (!found) fail(404, 1404, 'Script not found');
    return found;
  });
  const needsBusiness = (zone: DemoZone, what: string) => {
    if (!business(zone)) fail(403, 1403, `${what} monitoring is not available on this zone's plan`);
  };
  route('GET', base + '/connections', (req) => {
    needsBusiness(req.zone, 'Connection');
    const wanted = status(req.query);
    return page(newestFirst(connectionsOf(req.zone), req.query).filter((item) => matchesStatus(item, wanted)), req.query);
  });
  route('GET', base + '/connections/:connectionId', (req) => {
    needsBusiness(req.zone, 'Connection');
    const found = connectionsOf(req.zone).find((item) => item.id === req.params.connectionId);
    if (!found) fail(404, 1404, 'Connection not found');
    return found;
  });
  route('GET', base + '/cookies', (req) => {
    needsBusiness(req.zone, 'Cookie');
    return page(newestFirst(cookiesOf(req.zone), req.query), req.query);
  });
  route('GET', base + '/cookies/:cookieId', (req) => {
    needsBusiness(req.zone, 'Cookie');
    const found = cookiesOf(req.zone).find((item) => item.id === req.params.cookieId);
    if (!found) fail(404, 1404, 'Cookie not found');
    return found;
  });
  route('GET', base + '/policies', (req) => {
    if (!advanced(req.zone)) fail(403, 1403, 'Content security policies need Client-Side Security Advanced');
    return policiesOf(req.zone);
  });

  route('GET', '/zones/:zoneId/api_gateway/operations', (req) => {
    if (req.zone.flaky) upstreamFailure();
    return page(operationsOf(req.zone), req.query);
  });
  route('GET', '/zones/:zoneId/api_gateway/discovery/operations', (req) => {
    if (req.zone.plan !== 'enterprise') fail(403, 10403, 'API Discovery requires the API Shield add-on');
    const state = req.query.get('state');
    const list = discoveredOf(req.zone).filter((item) => !state || item.state === state)
      .sort((a, b) => b.features.traffic_stats.requests - a.features.traffic_stats.requests);
    return page(list, req.query);
  });
  route('GET', '/zones/:zoneId/api_gateway/configuration', (req) => ({
    auth_id_characteristics: req.zone.name === 'northwind.example'
      ? [{ type: 'header', name: 'authorization' }, { type: 'cookie', name: 'session' }]
      : [],
  }));
  route('GET', '/zones/:zoneId/schema_validation/schemas', (req) => {
    const omit = req.query.get('omit_source') === 'true';
    return page(schemasOf(req.zone).map(({ source, ...rest }) => (omit ? rest : { ...rest, source })), req.query);
  });
  route('GET', '/zones/:zoneId/schema_validation/settings', (req) => ({
    validation_default_mitigation_action: req.zone.name === 'northwind.example' ? 'log' : 'none',
    validation_override_mitigation_action: null,
  }));

  onZoneDeleted((zone) => { settings.delete(zone.id); });
}
