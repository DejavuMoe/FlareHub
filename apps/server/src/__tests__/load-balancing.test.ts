import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Load Balancing and Health Checks against the demo's fake Cloudflare. Northwind has the add-on: app.northwind.example
// balances over us-east (healthy) and eu-west (eu-web-2 fails its checks), both checked by one HTTPS monitor, with a
// few recent health events. Aurora lacks the add-on (403); Kite has it and nothing in it. Health Checks: two on
// northwind.example (legacy-billing fails), refused on Free zones.
const h = await demoHarness('load-balancing');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const apex = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const labs = zoneByName('northwind-labs.example');
const zoneBase = (zoneId: string) => `/api/zones/${zoneId}/load-balancing`;
const accountBase = (accountId: string) => `/api/accounts/${accountId}/load-balancing`;
const checksBase = (zoneId: string) => `/api/zones/${zoneId}/health-checks`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const apexViewer = await h.user('viewer', { zone: apex.id });
const created = { lbs: [] as string[], pools: [] as string[], monitors: [] as string[], checks: [] as string[] };

afterAll(async () => {
  for (const id of created.lbs) await owner.del(`${zoneBase(apex.id)}/load-balancers/${id}`);
  for (const id of created.pools) await owner.del(`${accountBase(northwind.id)}/pools/${id}`);
  for (const id of created.monitors) await owner.del(`${accountBase(northwind.id)}/monitors/${id}`);
  for (const id of created.checks) await owner.del(`${checksBase(apex.id)}/${id}`);
  h.cleanup();
});

const origin = (name: string, address: string, extra: Record<string, unknown> = {}) => ({ name, address, ...extra });

describe('load balancers of a zone', () => {
  test('lists the load balancers with the pools they use and their health', async () => {
    expect((await h.anonymous().get(zoneBase(apex.id))).status).toBe(401);
    const res = await apexViewer.get(zoneBase(apex.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, accountId: northwind.id });
    expect(res.body.loadBalancers).toHaveLength(1);
    const lb = res.body.loadBalancers[0];
    expect(lb).toMatchObject({
      name: 'app.northwind.example', proxied: true, steeringPolicy: 'geo', sessionAffinity: 'cookie', failoverAcrossPools: true,
      countryPools: { DE: [expect.any(String)] }, rules: [{ name: 'Maintenance page', disabled: true }],
      sessionAffinityAttributes: { samesite: 'Lax', secure: 'Always', zeroDowntimeFailover: 'temporary', drainDuration: 60 },
    });
    const pools = Object.fromEntries(res.body.pools.map((pool: any) => [pool.name, pool]));
    expect(Object.keys(pools).sort()).toEqual(['eu-west', 'us-east']);
    expect(pools['us-east'].health.state).toBe('healthy');
    expect(pools['us-east'].origins[0].hostHeader).toBe('www.northwind.example');
    expect(pools['eu-west'].health.state).toBe('degraded');
    const failing = pools['eu-west'].health.origins.find((o: any) => o.address === '198.51.100.22');
    expect(failing).toMatchObject({ state: 'unhealthy', failureReason: 'HTTP timeout occurred', healthyPops: 0, pops: 2 });
    expect(pools['eu-west'].health.pops.map((pop: any) => pop.name)).toEqual(['Amsterdam, NL', 'Warsaw, PL']);
    expect(h.calls.some((call) => call.path === `/accounts/${northwind.id}/load_balancers/pools/${pools['eu-west'].id}/health`)).toBe(true);

    // A zone binding reaches its own zone only; other zones of Northwind have no load balancers.
    expect((await apexViewer.get(zoneBase(shop.id))).status).toBe(404);
    expect((await viewer.get(zoneBase(shop.id))).body).toEqual({ available: true, accountId: northwind.id, loadBalancers: [], pools: [] });
    // Kite has the add-on and nothing in it.
    expect((await owner.get(zoneBase(zoneByName('kitelabs.example').id))).body).toMatchObject({ available: true, loadBalancers: [], pools: [] });
  });

  test('an account without the add-on is answered as unavailable, with Cloudflare\'s reason', async () => {
    const res = await owner.get(zoneBase(zoneByName('aurora-studio.example').id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.message).toContain('Load Balancing is not enabled');
    const account = await owner.get(accountBase(aurora.id));
    expect(account.body).toMatchObject({ available: false });
  });

  test('recent health events of the zone\'s pools, newest first', async () => {
    const res = await apexViewer.get(`${zoneBase(apex.id)}/events`);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.events.length).toBeGreaterThanOrEqual(5);
    const [latest] = res.body.events;
    expect(latest).toMatchObject({ poolName: 'eu-west', poolHealthy: null, origins: [{ name: 'eu-web-2', healthy: false, changed: true, failureReason: 'HTTP timeout occurred' }] });
    expect(res.body.events.find((event: any) => event.poolHealthy === false)).toMatchObject({ poolName: 'us-east' });
    const times = res.body.events.map((event: any) => event.timestamp);
    expect([...times].sort().reverse()).toEqual(times);
    expect(h.calls.at(-1)?.path).toBe('/user/load_balancing_analytics/events');
    // No load balancers, no events to look for.
    expect((await viewer.get(`${zoneBase(shop.id)}/events`)).body).toEqual({ available: true, events: [] });
  });

  test('Cloudflare failures come through as errors', async () => {
    const restore = h.override('GET', /\/load_balancers$/, () => h.cfError(500, 1000, 'upstream broke'));
    try {
      const res = await viewer.get(zoneBase(apex.id));
      expect(res.status).toBe(502);
      expect(res.body.error).toContain('upstream broke');
    } finally {
      restore();
    }
  });
});

describe('pools and monitors of the account', () => {
  test('lists every pool with its health and the monitors', async () => {
    const res = await viewer.get(accountBase(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.pools.map((pool: any) => pool.name)).toEqual(['eu-west', 'us-east']);
    expect(res.body.pools[0]).toMatchObject({ originSteering: 'least_outstanding_requests', notifyPool: 'all', notifyOrigin: 'all', checkRegions: ['WEU', 'EEU'] });
    expect(res.body.pools[1]).toMatchObject({ notificationEmail: 'ops@northwind.example', notifyOrigin: 'unhealthy' });
    expect(res.body.monitors).toHaveLength(1);
    expect(res.body.monitors[0]).toMatchObject({ type: 'https', path: '/healthz', expectedCodes: '200', headers: [{ name: 'Host', value: 'www.northwind.example' }] });
    // Pools belong to the account: a zone binding does not reach them.
    expect((await apexViewer.get(accountBase(northwind.id))).status).toBe(404);
    expect((await viewer.get(accountBase(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('validates pools and monitors before Cloudflare sees them', async () => {
    const before = h.writes('/load_balancers').length;
    const url = `${accountBase(northwind.id)}/pools`;
    const good = { name: 'p1', origins: [origin('a', '192.0.2.1')] };
    expect((await viewer.post(url, good)).status).toBe(403);
    // Operators run DNS, not the account's shared infrastructure.
    expect((await operator.post(url, good)).status).toBe(403);
    const bad = await admin.post(url, {
      name: 'has space', origins: [origin('a', 'not a host'), origin('A', '192.0.2.2', { weight: 2 })], minimumOrigins: 3,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'origins.0.address', 'origins.1.weight']));
    const dupe = await admin.post(url, { name: 'p1', origins: [origin('a', '192.0.2.1'), origin('A', '192.0.2.2')], minimumOrigins: 3 });
    expect(dupe.body.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'origins.1.name', params: { key: 'duplicate' } }),
      expect.objectContaining({ path: 'minimumOrigins', params: { key: 'lbMinimumOrigins', count: 2 } }),
    ]));
    expect((await admin.post(url, { ...good, surprise: true })).status).toBe(400);
    const monitor = await admin.post(`${accountBase(northwind.id)}/monitors`, { type: 'tcp', interval: 10, timeout: 5, retries: 2 });
    expect(monitor.body.issues.map((issue: any) => issue.params?.key)).toEqual(expect.arrayContaining(['required', 'lbInterval']));
    expect(h.writes('/load_balancers')).toHaveLength(before);
  });

  test('a monitor preview tries settings against the pools that use it', async () => {
    const monitors = (await viewer.get(accountBase(northwind.id))).body.monitors;
    const url = `${accountBase(northwind.id)}/monitors/${monitors[0].id}/preview`;
    expect((await viewer.post(url, { type: 'https', path: '/healthz' })).status).toBe(403);
    const started = await admin.post(url, { type: 'https', path: '/missing', expectedCodes: '200' });
    expect(started.status).toBe(200);
    expect(Object.values(started.body.pools).sort()).toEqual(['eu-west', 'us-east']);
    const result = await admin.get(`${accountBase(northwind.id)}/previews/${started.body.previewId}`);
    expect(result.body.done).toBe(true);
    expect(result.body.pools.every((pool: any) => pool.healthy === false)).toBe(true);
    expect(result.body.pools[0].origins[0]).toMatchObject({ state: 'unhealthy', responseCode: 404 });
    expect(h.audits('load_balancing.monitor.update')).toHaveLength(0);
  });
});

describe('creating a two-origin load balancer and seeing its health', () => {
  const state = { monitor: '', pool: '', lb: '' };

  test('a monitor, then a pool with two origins checked by it', async () => {
    const monitor = await admin.post(`${accountBase(northwind.id)}/monitors`, {
      type: 'http', path: '/ping', expectedCodes: '2xx', interval: 30, timeout: 4, retries: 1, headers: [{ name: 'Host', value: 'shop.northwind.example' }],
    });
    expect(monitor.status).toBe(201);
    state.monitor = monitor.body.monitor.id;
    created.monitors.push(state.monitor);
    expect(h.writes('/load_balancers/monitors').at(-1)?.body).toMatchObject({ type: 'http', path: '/ping', expected_codes: '2xx', header: { Host: ['shop.northwind.example'] } });

    const pool = await admin.post(`${accountBase(northwind.id)}/pools`, {
      name: 'shop-pool', monitorId: state.monitor, notifyOrigin: 'none',
      origins: [origin('shop-1', '192.0.2.11', { hostHeader: 'Shop.Northwind.example' }), origin('shop-2', 'shop-offline.northwind.example', { weight: 0.333 })],
    });
    expect(pool.status).toBe(201);
    state.pool = pool.body.pool.id;
    created.pools.push(state.pool);
    expect(pool.body.pool.origins.map((o: any) => [o.name, o.weight, o.hostHeader])).toEqual([['shop-1', 1, 'shop.northwind.example'], ['shop-2', 0.33, '']]);
    expect(h.writes('/load_balancers/pools').at(-1)?.body).toMatchObject({
      monitor: state.monitor, notification_filter: { pool: null, origin: { disable: true } },
      origins: [{ name: 'shop-1', header: { Host: ['shop.northwind.example'] } }, { name: 'shop-2', header: {} }],
    });
    expect(h.audits('load_balancing.pool.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });

    const health = await viewer.get(`${accountBase(northwind.id)}/pools/${state.pool}/health`);
    expect(health.body.health.state).toBe('degraded');
  });

  test('the load balancer, on a hostname of the zone', async () => {
    const url = `${zoneBase(apex.id)}/load-balancers`;
    const input = { name: 'Shop.northwind.example', defaultPools: [state.pool], fallbackPool: state.pool, steeringPolicy: 'random' };
    expect((await apexViewer.post(url, input)).status).toBe(403);
    const outside = await operator.post(url, { ...input, name: 'shop.example.org' });
    expect(outside.status).toBe(400);
    expect(outside.body.issues[0]).toMatchObject({ path: 'name', params: { key: 'notInZone' } });
    const twice = await operator.post(url, { ...input, defaultPools: [state.pool, state.pool] });
    expect(twice.body.issues[0]).toMatchObject({ path: 'defaultPools.1', params: { key: 'duplicate' } });

    const res = await operator.post(url, input);
    expect(res.status).toBe(201);
    state.lb = res.body.loadBalancer.id;
    created.lbs.push(state.lb);
    expect(res.body.loadBalancer).toMatchObject({ name: 'shop.northwind.example', proxied: true, steeringPolicy: 'random', defaultPools: [state.pool] });
    expect(h.writes(`/zones/${apex.id}/load_balancers`).at(-1)?.body).toMatchObject({ steering_policy: 'random', adaptive_routing: { failover_across_pools: false } });
    expect(h.audits('load_balancing.lb.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });

    const overview = await apexViewer.get(zoneBase(apex.id));
    expect(overview.body.loadBalancers.map((lb: any) => lb.name)).toEqual(['app.northwind.example', 'shop.northwind.example']);
    const shopPool = overview.body.pools.find((pool: any) => pool.id === state.pool);
    expect(shopPool.health.origins.map((o: any) => [o.address, o.state])).toEqual([['192.0.2.11', 'healthy'], ['shop-offline.northwind.example', 'unhealthy']]);
  });

  test('turning it off and editing it keep what the form does not cover', async () => {
    const url = `${zoneBase(apex.id)}/load-balancers`;
    const lbs = (await viewer.get(zoneBase(apex.id))).body.loadBalancers;
    const app = lbs.find((lb: any) => lb.name === 'app.northwind.example');
    const off = await operator.patch(`${url}/${app.id}`, { enabled: false });
    expect(off.body.loadBalancer.enabled).toBe(false);
    expect(h.audits('load_balancing.lb.update').at(-1)?.summary).toBe('Disabled load balancer app.northwind.example');
    await operator.patch(`${url}/${app.id}`, { enabled: true });

    const edited = await operator.put(`${url}/${app.id}`, {
      name: app.name, description: app.description, defaultPools: app.defaultPools, fallbackPool: app.fallbackPool, steeringPolicy: 'dynamic_latency',
      proxied: true, sessionAffinity: 'cookie', sessionAffinityTtl: 3600, failoverAcrossPools: true, regionPools: app.regionPools,
      sessionAffinityAttributes: app.sessionAffinityAttributes,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.loadBalancer).toMatchObject({ steeringPolicy: 'dynamic_latency', sessionAffinityTtl: 3600, countryPools: app.countryPools, rules: app.rules });
    const sent = h.writes(`/load_balancers/${app.id}`).at(-1)!;
    expect(sent.method).toBe('PATCH');
    expect(sent.body).not.toHaveProperty('country_pools');
    expect(sent.body).not.toHaveProperty('rules');
    expect(h.audits('load_balancing.lb.update').at(-1)?.summary).toContain('steering dynamic_latency');
    // Put the fixture back as it was.
    await operator.put(`${url}/${app.id}`, {
      name: app.name, description: app.description, defaultPools: app.defaultPools, fallbackPool: app.fallbackPool, steeringPolicy: 'geo',
      proxied: true, sessionAffinity: 'cookie', sessionAffinityTtl: app.sessionAffinityTtl, failoverAcrossPools: true, regionPools: app.regionPools,
      sessionAffinityAttributes: app.sessionAffinityAttributes,
    });
  });

  test('a pool in use cannot be deleted; once free, it can', async () => {
    const refused = await admin.del(`${accountBase(northwind.id)}/pools/${state.pool}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('shop.northwind.example');
    expect(h.audits('load_balancing.pool.delete').at(-1)).toMatchObject({ status: 'error' });
    const inUse = await admin.del(`${accountBase(northwind.id)}/monitors/${state.monitor}`);
    expect(inUse.status).toBe(502);

    expect((await operator.del(`${zoneBase(apex.id)}/load-balancers/${state.lb}`)).status).toBe(204);
    created.lbs.splice(created.lbs.indexOf(state.lb), 1);
    expect((await admin.del(`${accountBase(northwind.id)}/pools/${state.pool}`)).status).toBe(204);
    created.pools.splice(created.pools.indexOf(state.pool), 1);
    expect((await admin.del(`${accountBase(northwind.id)}/monitors/${state.monitor}`)).status).toBe(204);
    created.monitors.splice(created.monitors.indexOf(state.monitor), 1);
    expect(h.audits('load_balancing.lb.delete').at(-1)).toMatchObject({ status: 'ok', summary: 'Deleted load balancer shop.northwind.example' });
    expect((await viewer.get(accountBase(northwind.id))).body.pools.map((pool: any) => pool.name)).toEqual(['eu-west', 'us-east']);
  });
});

describe('health checks', () => {
  const input = { name: 'web-origin', address: '192.0.2.40', type: 'HTTPS', path: '/up', checkRegions: ['WEU', 'ENAM'], expectedCodes: ['200', '3xx'] };

  test('lists the checks with their status and failure reason', async () => {
    const res = await apexViewer.get(checksBase(apex.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.checks.map((check: any) => [check.name, check.status])).toEqual([['legacy-billing', 'unhealthy'], ['origin-api', 'healthy']]);
    expect(res.body.checks[0]).toMatchObject({ failureReason: expect.stringContaining('timeout'), checkRegions: ['ENAM'], expectedCodes: ['200', '204'], port: 80 });
    expect(res.body.checks[1]).toMatchObject({ type: 'HTTPS', headers: [{ name: 'Host', value: 'api.northwind.example' }], checkRegions: ['WNAM', 'WEU'] });
    const free = await owner.get(checksBase(labs.id));
    expect(free.body).toMatchObject({ available: false, message: expect.stringContaining('Free plan') });
  });

  test('validates before Cloudflare sees them', async () => {
    const before = h.writes('/healthchecks').length;
    expect((await apexViewer.post(checksBase(apex.id), input)).status).toBe(403);
    const bad = await operator.post(checksBase(apex.id), { name: 'bad name', address: 'not an address', type: 'HTTP', path: 'up', interval: 5, expectedCodes: ['abc'] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'address', 'interval', 'expectedCodes.0', 'path']));
    expect(h.writes('/healthchecks')).toHaveLength(before);
  });

  test('creates, pauses, edits and deletes a check', async () => {
    const res = await operator.post(checksBase(apex.id), input);
    expect(res.status).toBe(201);
    const id = res.body.check.id;
    created.checks.push(id);
    expect(res.body.check).toMatchObject({ status: 'healthy', type: 'HTTPS', port: 443, expectedCodes: ['200', '3xx'] });
    expect(h.writes('/healthchecks').at(-1)?.body).toMatchObject({ http_config: { port: 443, path: '/up', expected_codes: ['200', '3xx'] }, tcp_config: null });

    const paused = await operator.patch(`${checksBase(apex.id)}/${id}`, { suspended: true });
    expect(paused.body.check).toMatchObject({ suspended: true, status: 'suspended' });
    expect(h.writes('/healthchecks').at(-1)).toMatchObject({ method: 'PATCH', body: { name: 'web-origin', address: '192.0.2.40', suspended: true } });

    const edited = await operator.put(`${checksBase(apex.id)}/${id}`, { ...input, type: 'TCP', port: 8443, address: 'db-down.northwind.example' });
    expect(edited.body.check).toMatchObject({ type: 'TCP', port: 8443, status: 'unhealthy', failureReason: 'TCP connection failed', suspended: false });
    expect(h.audits('health_check.update').at(-1)?.summary).toContain('type TCP');

    expect((await operator.del(`${checksBase(apex.id)}/${id}`)).status).toBe(204);
    created.checks.splice(created.checks.indexOf(id), 1);
    expect(h.audits('health_check.delete').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });
  });

  test('a preview runs the form once without saving it', async () => {
    expect((await apexViewer.post(`${checksBase(apex.id)}/preview`, input)).status).toBe(403);
    const started = await operator.post(`${checksBase(apex.id)}/preview`, { ...input, address: '192.0.2.250' });
    expect(started.status).toBe(201);
    const result = await operator.get(`${checksBase(apex.id)}/preview/${started.body.check.id}`);
    expect(result.body.check).toMatchObject({ status: 'unhealthy', failureReason: expect.any(String) });
    expect((await operator.del(`${checksBase(apex.id)}/preview/${started.body.check.id}`)).status).toBe(204);
    expect((await operator.get(`${checksBase(apex.id)}/preview/${started.body.check.id}`)).status).toBe(404);
    expect((await apexViewer.get(checksBase(apex.id))).body.checks).toHaveLength(2);
    expect(h.audits('health_check.create').filter((row) => row.summary.includes('192.0.2.250'))).toHaveLength(0);
  });
});
