import type { DemoAccount, DemoZone } from './data';
import { fail, notFound, page, route, type FakeRequest } from './router';
import { clone, hex, hoursAgo, daysAgo, minutesAgo, newId, nowIso, randInt } from './util';

// ---------------------------------------------------------------------------------------
// Load Balancing (zone load balancers, account pools and monitors, pool health, health events) and standalone
// Health Checks (`/zones/{zone_id}/healthchecks`).
//
// Northwind Trading has the Load Balancing add-on: `northwind.example` runs one load balancer over two pools (one
// with a failing origin) checked by one monitor, and recent health events. Aurora Studio does not have the add-on:
// every Load Balancing call answers 403. Kite Labs has the add-on and nothing in it (empty states).
//
// Health Checks need a paid zone: Free zones answer 403. `northwind.example` has two checks, one of them failing.
//
// Origin health is decided by the address: the addresses in DOWN (and any hostname containing "down" or
// "offline") fail their checks, everything else passes. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

interface LbState {
  pools: Raw[];
  monitors: Raw[];
  /** Load balancers of every zone of the account, each with its `zone_id`. */
  lbs: Raw[];
  events: Raw[];
  previews: Map<string, Raw>;
}

const LB_DENIED = 10450;
const HC_DENIED = 10451;
const INVALID = 10452;
const IN_USE = 10453;

/** Origins that fail their health checks. */
const DOWN = new Set(['198.51.100.22', '198.51.100.24', '192.0.2.250']);
const isDown = (address: string) => DOWN.has(address) || /down|offline/.test(address);

/** A data center per region, as Cloudflare's pool health names them. */
const POPS: Record<string, string> = {
  WNAM: 'San Jose, CA', ENAM: 'Ashburn, VA', WEU: 'Amsterdam, NL', EEU: 'Warsaw, PL', NSAM: 'Bogotá, CO', SSAM: 'São Paulo, BR', OC: 'Sydney, AU',
  ME: 'Dubai, AE', NAF: 'Cairo, EG', SAF: 'Johannesburg, ZA', SAS: 'Mumbai, IN', IN: 'Mumbai, IN', SEAS: 'Singapore, SG', NEAS: 'Tokyo, JP', CHINA: 'Beijing, CN',
};
const DEFAULT_POP_REGIONS = ['WNAM', 'ENAM', 'WEU'];

const stores = new Map<string, LbState>();
const checkStores = new Map<string, Raw[]>();
const checkPreviews = new Map<string, Raw>();

const entitled = (account: DemoAccount) => account.key !== 'aurora';

function denyLb(account: DemoAccount): void {
  if (!entitled(account)) {
    fail(403, LB_DENIED, 'Load Balancing is not enabled for this account. Purchase the Load Balancing add-on in the Cloudflare dashboard to create pools and load balancers.');
  }
}

function origin(name: string, address: string, extra: Raw = {}): Raw {
  return { name, address, weight: 1, enabled: true, port: 0, header: {}, flatten_cname: true, ...extra };
}

function seed(account: DemoAccount): LbState {
  const state: LbState = { pools: [], monitors: [], lbs: [], events: [], previews: new Map() };
  if (account.key !== 'northwind') return state;
  const apex = account.zones.find((zone) => zone.name === 'northwind.example');
  const monitorId = hex(`lb-monitor:${account.id}:https`);
  state.monitors.push({
    id: monitorId, type: 'https', description: 'Storefront health endpoint', method: 'GET', path: '/healthz', port: null, expected_codes: '200',
    expected_body: 'ok', interval: 60, timeout: 5, retries: 2, consecutive_up: 2, consecutive_down: 2, follow_redirects: false, allow_insecure: false,
    probe_zone: '', header: { Host: ['www.northwind.example'] }, created_on: daysAgo(300), modified_on: daysAgo(42),
  });
  const us = hex(`lb-pool:${account.id}:us-east`);
  const eu = hex(`lb-pool:${account.id}:eu-west`);
  state.pools.push(
    {
      id: us, name: 'us-east', description: 'Ashburn data center', enabled: true, minimum_origins: 1, monitor: monitorId,
      origin_steering: { policy: 'random' }, check_regions: ['ENAM', 'WNAM'], notification_email: 'ops@northwind.example',
      notification_filter: { pool: null, origin: { healthy: false } }, created_on: daysAgo(300), modified_on: daysAgo(30),
      origins: [
        origin('us-web-1', '203.0.113.31', { header: { Host: ['www.northwind.example'] } }),
        origin('us-web-2', '203.0.113.32', { header: { Host: ['www.northwind.example'] }, weight: 0.5 }),
      ],
    },
    {
      id: eu, name: 'eu-west', description: 'Frankfurt colocation', enabled: true, minimum_origins: 1, monitor: monitorId,
      origin_steering: { policy: 'least_outstanding_requests' }, check_regions: ['WEU', 'EEU'], notification_email: '',
      notification_filter: null, created_on: daysAgo(280), modified_on: daysAgo(3),
      origins: [origin('eu-web-1', '198.51.100.21'), origin('eu-web-2', '198.51.100.22')],
    },
  );
  if (apex) {
    state.lbs.push({
      id: hex(`lb:${apex.id}:app`), zone_id: apex.id, zone_name: apex.name, name: `app.${apex.name}`, description: 'Storefront, steered by region',
      enabled: true, proxied: true, ttl: 30, steering_policy: 'geo', default_pools: [us, eu], fallback_pool: eu,
      region_pools: { WEU: [eu, us], EEU: [eu, us], ENAM: [us, eu], WNAM: [us, eu] }, country_pools: { DE: [eu] }, pop_pools: {},
      session_affinity: 'cookie', session_affinity_ttl: 82800,
      session_affinity_attributes: { samesite: 'Lax', secure: 'Always', zero_downtime_failover: 'temporary', drain_duration: 60, headers: [], require_all_headers: false },
      adaptive_routing: { failover_across_pools: true }, location_strategy: { prefer_ecs: 'proximity', mode: 'pop' },
      rules: [{
        name: 'Maintenance page', condition: 'http.request.uri.path contains "/maintenance"', disabled: true, priority: 0, terminates: true,
        fixed_response: { status_code: 503, content_type: 'text/html', message_body: 'Back soon' },
      }],
      networks: ['PUBLIC'], created_on: daysAgo(280), modified_on: daysAgo(3),
    });
  }
  const poolRef = (id: string, name: string, healthy: boolean, changed: boolean) => ({ id, name, healthy, changed, minimum_origins: 1 });
  const originRef = (name: string, address: string, healthy: boolean, changed: boolean, reason?: string) =>
    ({ name, address, ip: address, enabled: true, healthy, changed, ...(reason ? { failure_reason: reason } : {}) });
  state.events.push(
    { id: 9105, timestamp: hoursAgo(3), pool: poolRef(eu, 'eu-west', true, false), origins: [originRef('eu-web-2', '198.51.100.22', false, true, 'HTTP timeout occurred')] },
    { id: 9104, timestamp: hoursAgo(26), pool: poolRef(eu, 'eu-west', true, false), origins: [originRef('eu-web-2', '198.51.100.22', true, true)] },
    { id: 9103, timestamp: hoursAgo(27), pool: poolRef(eu, 'eu-west', true, false), origins: [originRef('eu-web-2', '198.51.100.22', false, true, 'Response code mismatch error (HTTP 502)')] },
    { id: 9102, timestamp: daysAgo(3), pool: poolRef(us, 'us-east', true, true), origins: [originRef('us-web-1', '203.0.113.31', true, true), originRef('us-web-2', '203.0.113.32', true, true)] },
    {
      id: 9101, timestamp: isoMinus(daysAgo(3), 14), pool: poolRef(us, 'us-east', false, true),
      origins: [originRef('us-web-1', '203.0.113.31', false, true, 'TCP connection failed'), originRef('us-web-2', '203.0.113.32', false, true, 'TCP connection failed')],
    },
  );
  return state;
}

function isoMinus(iso: string, minutes: number) {
  return new Date(Date.parse(iso) - minutes * 60_000).toISOString();
}

function stateOf(account: DemoAccount): LbState {
  let state = stores.get(account.id);
  if (!state) {
    state = seed(account);
    stores.set(account.id, state);
  }
  return state;
}

const body = (req: FakeRequest): Raw => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const NAME = /^[A-Za-z0-9_-]+$/;
const listedLb = ({ zone_id: _zone, ...rest }: Raw) => clone(rest);

// ---- Pools ------------------------------------------------------------------------------------------------

function findPool(state: LbState, id: string): Raw {
  return state.pools.find((pool) => pool.id === id) ?? notFound('Pool');
}

/** `current` is the pool being changed; PATCH merges the change into it, PUT replaces it. */
function checkPool(state: LbState, input: Raw, current?: Raw, merge = true): Raw {
  const merged = { ...(merge ? current ?? {} : {}), ...input };
  if (typeof merged.name !== 'string' || !NAME.test(merged.name)) fail(400, INVALID, 'name may only contain letters, digits, "-" and "_"');
  if (state.pools.some((pool) => pool !== current && pool.name.toLowerCase() === merged.name.toLowerCase())) fail(400, INVALID, `A pool named ${merged.name} already exists`);
  if (!Array.isArray(merged.origins) || !merged.origins.length) fail(400, INVALID, 'origins must list at least one origin');
  for (const item of merged.origins) {
    if (!item || typeof item.address !== 'string' || !item.address) fail(400, INVALID, 'Every origin needs an address');
    if (item.weight !== undefined && (typeof item.weight !== 'number' || item.weight < 0 || item.weight > 1)) fail(400, INVALID, 'Origin weight must be between 0 and 1');
  }
  const minimum = merged.minimum_origins ?? 1;
  if (!Number.isInteger(minimum) || minimum < 1 || minimum > merged.origins.length) fail(400, INVALID, 'minimum_origins must be between 1 and the number of origins');
  if (merged.monitor && !state.monitors.some((monitor) => monitor.id === merged.monitor)) fail(400, INVALID, 'monitor does not exist');
  return merged;
}

function poolHealth(state: LbState, pool: Raw): Raw {
  const monitor = state.monitors.find((item) => item.id === pool.monitor);
  if (!pool.enabled || !monitor) return { pool_id: pool.id, pop_health: {} };
  const regions: string[] = Array.isArray(pool.check_regions) && pool.check_regions.length ? pool.check_regions : DEFAULT_POP_REGIONS;
  const pops: Raw = {};
  for (const region of regions.filter((item) => POPS[item])) {
    const origins = (pool.origins as Raw[]).filter((item) => item.enabled !== false).map((item) => {
      const healthy = !isDown(item.address);
      const web = String(monitor.type).startsWith('http');
      return {
        [item.address]: {
          healthy,
          failure_reason: healthy ? 'No failures' : web ? 'HTTP timeout occurred' : 'TCP connection failed',
          ...(web ? { response_code: healthy ? Number(String(monitor.expected_codes || '200').replace(/x/gi, '0')) : 0 } : {}),
          rtt: healthy ? `${randInt(`rtt:${region}:${item.address}`, 8, 140)}ms` : '0ms',
        },
      };
    });
    const healthyCount = origins.filter((entry) => Object.values(entry)[0]!.healthy).length;
    pops[POPS[region]!] = { healthy: healthyCount >= (pool.minimum_origins ?? 1), origins };
  }
  return { pool_id: pool.id, pop_health: pops };
}

// ---- Monitors ---------------------------------------------------------------------------------------------

const MONITOR_TYPES = ['http', 'https', 'tcp', 'udp_icmp', 'icmp_ping', 'smtp'];

function checkMonitor(input: Raw, current?: Raw): Raw {
  const merged: Raw = { type: 'http', interval: 60, timeout: 5, retries: 2, ...(current ?? {}), ...input };
  if (!MONITOR_TYPES.includes(merged.type)) fail(400, INVALID, 'type is not a supported monitor type');
  if (merged.type.startsWith('http') && !merged.expected_codes) fail(400, INVALID, 'expected_codes is required for HTTP and HTTPS monitors');
  if (['tcp', 'udp_icmp', 'smtp'].includes(merged.type) && !merged.port) fail(400, INVALID, 'port is required for TCP, UDP and SMTP monitors');
  if (!(merged.interval > merged.timeout * (merged.retries + 1))) fail(400, INVALID, 'interval must be greater than (retries + 1) * timeout');
  return merged;
}

// ---- Load balancers ---------------------------------------------------------------------------------------

const STEERING = ['', 'off', 'geo', 'random', 'dynamic_latency', 'proximity', 'least_outstanding_requests', 'least_connections'];
const AFFINITY = ['none', 'cookie', 'ip_cookie', 'header'];

function checkLb(state: LbState, zone: DemoZone, input: Raw, current?: Raw): Raw {
  const merged = { ...(current ?? {}), ...input };
  const name = typeof merged.name === 'string' ? merged.name.toLowerCase() : '';
  if (!name || (name !== zone.name && !name.endsWith(`.${zone.name}`))) fail(400, INVALID, `name must be ${zone.name} or one of its subdomains`);
  if (state.lbs.some((lb) => lb !== current && lb.zone_id === zone.id && lb.name === name)) fail(400, INVALID, `A load balancer named ${name} already exists`);
  if (!Array.isArray(merged.default_pools) || !merged.default_pools.length) fail(400, INVALID, 'default_pools must list at least one pool');
  if (!merged.fallback_pool) fail(400, INVALID, 'fallback_pool is required');
  const ids = [...merged.default_pools, merged.fallback_pool, ...Object.values((merged.region_pools ?? {}) as Record<string, string[]>).flat()];
  const unknown = ids.find((id) => !state.pools.some((pool) => pool.id === id));
  if (unknown) fail(400, INVALID, `Pool ${unknown} does not exist`);
  if (merged.steering_policy !== undefined && !STEERING.includes(merged.steering_policy)) fail(400, INVALID, 'Unknown steering_policy');
  if (merged.session_affinity !== undefined && !AFFINITY.includes(merged.session_affinity)) fail(400, INVALID, 'Unknown session_affinity');
  return { ...merged, name };
}

function findLb(state: LbState, zone: DemoZone, id: string): Raw {
  return state.lbs.find((lb) => lb.id === id && lb.zone_id === zone.id) ?? notFound('Load balancer');
}

// ---- Health checks ----------------------------------------------------------------------------------------

const CHECK_TYPES = ['HTTP', 'HTTPS', 'TCP'];

function denyChecks(zone: DemoZone): void {
  if (zone.plan === 'free') fail(403, HC_DENIED, 'Health Checks are not available on the Free plan. Upgrade the zone to Pro or higher to use them.');
}

function checkStatus(check: Raw): Raw {
  if (check.suspended) return { ...check, status: 'suspended', failure_reason: '' };
  const down = isDown(check.address);
  return {
    ...check,
    status: down ? 'unhealthy' : 'healthy',
    failure_reason: down ? (check.type === 'TCP' ? 'TCP connection failed' : 'Response timeout; no response within 5 seconds') : '',
  };
}

function checksOf(zone: DemoZone): Raw[] {
  let checks = checkStores.get(zone.id);
  if (!checks) {
    checks = [];
    if (zone.name === 'northwind.example') {
      const base = { consecutive_fails: 1, consecutive_successes: 1, retries: 2, timeout: 5, suspended: false, tcp_config: null };
      checks.push(
        checkStatus({
          ...base, id: hex(`hc:${zone.id}:api`), name: 'origin-api', description: 'API origin behind api.northwind.example', address: 'api-origin.northwind.example',
          type: 'HTTPS', check_regions: ['WNAM', 'WEU'], interval: 60, created_on: daysAgo(200), modified_on: daysAgo(12),
          http_config: { method: 'GET', path: '/status', port: 443, expected_codes: ['200'], expected_body: '', follow_redirects: false, allow_insecure: false, header: { Host: ['api.northwind.example'] } },
        }),
        checkStatus({
          ...base, id: hex(`hc:${zone.id}:billing`), name: 'legacy-billing', description: 'Old billing server, to be retired', address: '198.51.100.24',
          type: 'HTTP', check_regions: ['ENAM'], interval: 120, consecutive_fails: 2, created_on: daysAgo(500), modified_on: minutesAgo(40),
          http_config: { method: 'GET', path: '/health', port: 80, expected_codes: ['200', '204'], expected_body: '', follow_redirects: false, allow_insecure: false, header: null },
        }),
      );
    }
    checkStores.set(zone.id, checks);
  }
  return checks;
}

function validCheck(input: Raw): Raw {
  if (typeof input.name !== 'string' || !NAME.test(input.name)) fail(400, INVALID, 'name may only contain letters, digits, "-" and "_"');
  if (typeof input.address !== 'string' || !input.address) fail(400, INVALID, 'address is required');
  const type = String(input.type ?? 'HTTP').toUpperCase();
  if (!CHECK_TYPES.includes(type)) fail(400, INVALID, 'type must be HTTP, HTTPS or TCP');
  if (input.interval !== undefined && (input.interval < 15 || input.interval > 3600)) fail(400, INVALID, 'interval must be between 15 and 3600 seconds');
  return {
    description: '', check_regions: null, interval: 60, timeout: 5, retries: 2, consecutive_fails: 1, consecutive_successes: 1, suspended: false,
    http_config: null, tcp_config: null, ...input, type,
  };
}

function findCheck(zone: DemoZone, id: string): Raw {
  return checksOf(zone).find((check) => check.id === id) ?? notFound('Health check');
}

export function registerLoadBalancingRoutes(): void {
  // ---- Zone load balancers ----
  route('GET', '/zones/:zoneId/load_balancers', (req) => {
    denyLb(req.account);
    const lbs = stateOf(req.account).lbs.filter((lb) => lb.zone_id === req.zone.id).map(listedLb);
    return page(lbs, req.query, 25);
  });
  route('POST', '/zones/:zoneId/load_balancers', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const lb = checkLb(state, req.zone, body(req));
    const created = {
      enabled: true, proxied: false, steering_policy: '', session_affinity: 'none', region_pools: {}, country_pools: {}, pop_pools: {}, rules: [], networks: ['PUBLIC'],
      ...lb, id: newId('lb'), zone_id: req.zone.id, zone_name: req.zone.name, created_on: nowIso(), modified_on: nowIso(),
    };
    state.lbs.push(created);
    return listedLb(created);
  });
  route('GET', '/zones/:zoneId/load_balancers/:lbId', (req) => {
    denyLb(req.account);
    return listedLb(findLb(stateOf(req.account), req.zone, req.params.lbId!));
  });
  route(['PUT', 'PATCH'], '/zones/:zoneId/load_balancers/:lbId', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = findLb(state, req.zone, req.params.lbId!);
    const input = body(req);
    const next = req.method === 'PATCH' ? checkLb(state, req.zone, input, current) : checkLb(state, req.zone, { ...input, id: current.id });
    Object.assign(current, next, { modified_on: nowIso() });
    return listedLb(current);
  });
  route('DELETE', '/zones/:zoneId/load_balancers/:lbId', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = findLb(state, req.zone, req.params.lbId!);
    state.lbs.splice(state.lbs.indexOf(current), 1);
    return { id: current.id };
  });

  // ---- Account pools ----
  route('GET', '/accounts/:accountId/load_balancers/pools', (req) => {
    denyLb(req.account);
    let pools = stateOf(req.account).pools;
    const monitor = req.query.get('monitor');
    if (monitor) pools = pools.filter((pool) => pool.monitor === monitor);
    return page(clone(pools), req.query, 25);
  });
  route('POST', '/accounts/:accountId/load_balancers/pools', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const input = checkPool(state, body(req));
    const created = {
      description: '', enabled: true, minimum_origins: 1, monitor: null, origin_steering: { policy: 'random' }, check_regions: null, notification_email: '',
      notification_filter: null, ...input, origins: (input.origins as Raw[]).map((item) => origin(item.name ?? item.address, item.address, item)),
      id: newId('lb-pool'), created_on: nowIso(), modified_on: nowIso(),
    };
    state.pools.push(created);
    return clone(created);
  });
  route('GET', '/accounts/:accountId/load_balancers/pools/:poolId', (req) => {
    denyLb(req.account);
    return clone(findPool(stateOf(req.account), req.params.poolId!));
  });
  route(['PUT', 'PATCH'], '/accounts/:accountId/load_balancers/pools/:poolId', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = findPool(state, req.params.poolId!);
    const input = body(req);
    const next = checkPool(state, req.method === 'PATCH' ? input : { ...input, id: current.id, created_on: current.created_on }, current, req.method === 'PATCH');
    if (Array.isArray(input.origins)) next.origins = (input.origins as Raw[]).map((item) => origin(item.name ?? item.address, item.address, item));
    if (next.enabled === false && current.enabled !== false) next.disabled_at = nowIso();
    if (next.enabled === true) delete next.disabled_at;
    for (const key of Object.keys(current)) if (!(key in next)) delete current[key];
    Object.assign(current, next, { modified_on: nowIso() });
    return clone(current);
  });
  route('DELETE', '/accounts/:accountId/load_balancers/pools/:poolId', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = findPool(state, req.params.poolId!);
    const user = state.lbs.find((lb) => lb.default_pools?.includes(current.id) || lb.fallback_pool === current.id
      || Object.values((lb.region_pools ?? {}) as Record<string, string[]>).flat().includes(current.id));
    if (user) fail(400, IN_USE, `Pool ${current.name} is referenced by load balancer ${user.name}; remove it from the load balancer first`);
    state.pools.splice(state.pools.indexOf(current), 1);
    return { id: current.id };
  });
  route('GET', '/accounts/:accountId/load_balancers/pools/:poolId/health', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    return poolHealth(state, findPool(state, req.params.poolId!));
  });

  // ---- Account monitors ----
  route('GET', '/accounts/:accountId/load_balancers/monitors', (req) => {
    denyLb(req.account);
    return page(clone(stateOf(req.account).monitors), req.query, 25);
  });
  route('POST', '/accounts/:accountId/load_balancers/monitors', (req) => {
    denyLb(req.account);
    const created = { ...checkMonitor(body(req)), id: newId('lb-monitor'), created_on: nowIso(), modified_on: nowIso() };
    stateOf(req.account).monitors.push(created);
    return clone(created);
  });
  route('GET', '/accounts/:accountId/load_balancers/monitors/:monitorId', (req) => {
    denyLb(req.account);
    return clone(stateOf(req.account).monitors.find((item) => item.id === req.params.monitorId) ?? notFound('Monitor'));
  });
  route(['PUT', 'PATCH'], '/accounts/:accountId/load_balancers/monitors/:monitorId', (req) => {
    denyLb(req.account);
    const current = stateOf(req.account).monitors.find((item) => item.id === req.params.monitorId) ?? notFound('Monitor');
    Object.assign(current, checkMonitor(body(req), req.method === 'PATCH' ? current : undefined), { id: current.id, modified_on: nowIso() });
    return clone(current);
  });
  route('DELETE', '/accounts/:accountId/load_balancers/monitors/:monitorId', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = state.monitors.find((item) => item.id === req.params.monitorId) ?? notFound('Monitor');
    const user = state.pools.find((pool) => pool.monitor === current.id);
    if (user) fail(400, IN_USE, `Monitor is referenced by pool ${user.name}; detach it from the pool first`);
    state.monitors.splice(state.monitors.indexOf(current), 1);
    return { id: current.id };
  });
  route('POST', '/accounts/:accountId/load_balancers/monitors/:monitorId/preview', (req) => {
    denyLb(req.account);
    const state = stateOf(req.account);
    const current = state.monitors.find((item) => item.id === req.params.monitorId) ?? notFound('Monitor');
    const monitor: Raw = { ...checkMonitor(body(req), current), id: current.id };
    const pools = state.pools.filter((pool) => pool.monitor === current.id && pool.enabled !== false);
    const previewId = newId('lb-preview');
    // The preview tries the submitted settings: a path that does not exist on the origins fails everywhere.
    const missingPath = String(monitor.path ?? '').includes('missing');
    const result: Raw = {};
    for (const pool of pools) {
      const origins = (pool.origins as Raw[]).filter((item) => item.enabled !== false).map((item) => {
        const healthy = !missingPath && !isDown(item.address);
        return { [item.address]: { healthy, failure_reason: healthy ? 'No failures' : missingPath ? 'Response code mismatch error (HTTP 404)' : 'HTTP timeout occurred', response_code: healthy ? 200 : missingPath ? 404 : 0, rtt: healthy ? `${randInt(`preview:${item.address}`, 10, 90)}ms` : '0ms' } };
      });
      result[pool.id] = { healthy: origins.filter((entry) => Object.values(entry)[0]!.healthy).length >= (pool.minimum_origins ?? 1), origins };
    }
    state.previews.set(previewId, result);
    return { preview_id: previewId, pools: Object.fromEntries(pools.map((pool) => [pool.id, pool.name])) };
  });
  route('GET', '/accounts/:accountId/load_balancers/preview/:previewId', (req) => {
    denyLb(req.account);
    return clone(stateOf(req.account).previews.get(req.params.previewId!) ?? notFound('Preview'));
  });

  // ---- Health events (kept under the user) ----
  route('GET', '/user/load_balancing_analytics/events', (req) => {
    const since = req.query.get('since');
    const poolId = req.query.get('pool_id');
    const events = entitled(req.account) ? stateOf(req.account).events : [];
    const filtered = events.filter((event) => (!since || event.timestamp >= since) && (!poolId || event.pool?.id === poolId))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return page(clone(filtered), req.query, 25);
  });

  // ---- Zone health checks ----
  route('GET', '/zones/:zoneId/healthchecks', (req) => {
    denyChecks(req.zone);
    return page(clone(checksOf(req.zone)), req.query, 25);
  });
  route('POST', '/zones/:zoneId/healthchecks', (req) => {
    denyChecks(req.zone);
    const checks = checksOf(req.zone);
    const input = validCheck(body(req));
    if (checks.some((check) => check.name === input.name)) fail(400, INVALID, `A health check named ${input.name} already exists`);
    const created = checkStatus({ ...input, id: newId('healthcheck'), created_on: nowIso(), modified_on: nowIso() });
    checks.push(created);
    return clone(created);
  });
  route('POST', '/zones/:zoneId/healthchecks/preview', (req) => {
    denyChecks(req.zone);
    const created = checkStatus({ ...validCheck(body(req)), id: newId('healthcheck-preview'), created_on: nowIso(), modified_on: nowIso() });
    checkPreviews.set(`${req.zone.id}:${created.id}`, created);
    return clone({ ...created, status: 'unknown', failure_reason: '' });
  });
  route('GET', '/zones/:zoneId/healthchecks/preview/:checkId', (req) => {
    denyChecks(req.zone);
    return clone(checkPreviews.get(`${req.zone.id}:${req.params.checkId}`) ?? notFound('Health check preview'));
  });
  route('DELETE', '/zones/:zoneId/healthchecks/preview/:checkId', (req) => {
    denyChecks(req.zone);
    const key = `${req.zone.id}:${req.params.checkId}`;
    if (!checkPreviews.delete(key)) notFound('Health check preview');
    return { id: req.params.checkId };
  });
  route('GET', '/zones/:zoneId/healthchecks/:checkId', (req) => {
    denyChecks(req.zone);
    return clone(findCheck(req.zone, req.params.checkId!));
  });
  route(['PUT', 'PATCH'], '/zones/:zoneId/healthchecks/:checkId', (req) => {
    denyChecks(req.zone);
    const checks = checksOf(req.zone);
    const current = findCheck(req.zone, req.params.checkId!);
    const input = body(req);
    const next = validCheck(req.method === 'PATCH' ? { ...current, ...input } : input);
    if (checks.some((check) => check !== current && check.name === next.name)) fail(400, INVALID, `A health check named ${next.name} already exists`);
    Object.assign(current, checkStatus({ ...next, id: current.id, created_on: current.created_on, modified_on: nowIso() }));
    return clone(current);
  });
  route('DELETE', '/zones/:zoneId/healthchecks/:checkId', (req) => {
    denyChecks(req.zone);
    const checks = checksOf(req.zone);
    const current = findCheck(req.zone, req.params.checkId!);
    checks.splice(checks.indexOf(current), 1);
    return { id: current.id };
  });
}
