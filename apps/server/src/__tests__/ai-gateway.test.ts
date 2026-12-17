import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// AI Gateway against the demo's fake Cloudflare: Northwind has `storefront-assistant` (cache, rate limit, 260 logs
// across Workers AI, OpenAI and Anthropic) and `support-bot` (no authentication, DLP set up in Cloudflare, 120 logs);
// Aurora has one small gateway; Kite has none.
const h = await demoHarness('ai-gateway');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/ai-gateway`;
const gw = (id: string) => `${base(northwind.id)}/gateways/${id}`;

const owner = await h.owner('northwind', 'aurora', 'kite');
// AI Gateway is a Developer Platform product: changes need `platform:write`, which operators do not hold.
const operator = await h.user('operator', { account: northwind.id });
const admin = await h.user('admin', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const { resetAiGatewayFake } = await import('../demo/fake-ai-gateway');

const settings = {
  cacheTtl: 600, cacheInvalidateOnUpdate: true, collectLogs: true, rateLimitingLimit: 50, rateLimitingInterval: 60,
  rateLimitingTechnique: 'fixed', authentication: true, logManagement: 20_000, logManagementStrategy: 'STOP_INSERTING',
};

afterAll(() => {
  // Gateways created or changed here are put back for the next test file.
  resetAiGatewayFake();
  h.cleanup();
});

describe('AI Gateway', () => {
  test('lists gateways with their settings; empty and out-of-scope accounts', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.gateways.map((g: any) => g.id)).toEqual(['storefront-assistant', 'support-bot']);
    expect(res.body.gateways[0]).toMatchObject({
      cacheTtl: 300, rateLimitingLimit: 120, rateLimitingInterval: 60, rateLimitingTechnique: 'sliding', authentication: true,
      collectLogs: true, logManagement: 100_000, logManagementStrategy: 'DELETE_OLDEST', extras: [],
    });
    expect(res.body.gateways[1]).toMatchObject({ authentication: false, cacheTtl: 0, extras: ['dlp'] });
    expect(JSON.stringify(res.body)).not.toContain('profiles');
    expect((await owner.get(base(kite.id))).body).toEqual({ available: true, gateways: [] });
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
    const refused = h.override('GET', /\/ai-gateway\/gateways$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    expect((await owner.get(base(aurora.id))).body).toMatchObject({ available: false, reason: 'permission', gateways: [] });
    refused();
  });

  test('validates a new gateway before Cloudflare sees it', async () => {
    const before = h.writes('/ai-gateway').length;
    const url = `${base(northwind.id)}/gateways`;
    expect((await viewer.post(url, { id: 'x', ...settings })).status).toBe(403);
    expect((await operator.post(url, { id: 'x', ...settings })).status).toBe(403);
    const bad = await admin.post(url, { ...settings, id: 'Bad--Id', authentication: false, rateLimitingLimit: 10, rateLimitingInterval: 0, logManagement: 5 });
    expect(bad.status).toBe(400);
    const issues = Object.fromEntries(bad.body.issues.map((issue: any) => [issue.path, issue]));
    expect(issues.id.params).toEqual({ key: 'gatewayId' });
    expect(issues.authentication.params).toEqual({ key: 'gatewayAuthRequired' });
    expect(issues.logManagement).toMatchObject({ code: 'too_small' });
    expect((await admin.post(url, { ...settings, id: 'ok', rateLimitingLimit: 10, rateLimitingInterval: 0 })).body.issues[0]).toMatchObject({ path: 'rateLimitingInterval', params: { key: 'rateLimitPair' } });
    expect((await admin.post(url, { ...settings, id: 'ok', dlp: {} })).status).toBe(400);
    expect(h.writes('/ai-gateway')).toHaveLength(before);
  });

  test('creates, edits and deletes a gateway, audited', async () => {
    const res = await admin.post(`${base(northwind.id)}/gateways`, { id: 'verify-gw', ...settings });
    expect(res.status).toBe(201);
    expect(res.body.gateway).toMatchObject({ id: 'verify-gw', cacheTtl: 600, authentication: true });
    expect(h.writes('/ai-gateway/gateways').at(-1)).toMatchObject({
      method: 'POST',
      body: { id: 'verify-gw', cache_ttl: 600, cache_invalidate_on_update: true, collect_logs: true, rate_limiting_limit: 50, rate_limiting_interval: 60, authentication: true, log_management: 20_000 },
    });
    expect(h.audits('ai-gateway.gateway.create').at(-1)).toMatchObject({ status: 'ok', summary: 'Created AI Gateway verify-gw: cache 600s, rate limit 50/60s fixed, logs on (keep 20000, STOP_INSERTING), authenticated' });
    expect((await admin.post(`${base(northwind.id)}/gateways`, { id: 'verify-gw', ...settings })).status).toBe(502);

    const edited = await admin.put(gw('verify-gw'), { ...settings, cacheTtl: 0, rateLimitingLimit: 0, rateLimitingInterval: 0 });
    expect(edited.status).toBe(200);
    expect(edited.body.gateway).toMatchObject({ cacheTtl: 0, rateLimitingLimit: 0 });
    expect(h.audits('ai-gateway.gateway.update').at(-1)!.summary).toBe('AI Gateway verify-gw: no cache, no rate limit');
    // Authentication, once on, stays on: refused before Cloudflare is called.
    const writes = h.writes('/ai-gateway').length;
    const locked = await admin.put(gw('verify-gw'), { ...settings, authentication: false });
    expect(locked.status).toBe(400);
    expect(locked.body.issues[0]).toMatchObject({ path: 'authentication', params: { key: 'gatewayAuthLocked' } });
    expect(h.writes('/ai-gateway')).toHaveLength(writes);

    expect((await viewer.del(gw('verify-gw'))).status).toBe(403);
    expect((await admin.del(gw('verify-gw'))).status).toBe(204);
    expect(h.audits('ai-gateway.gateway.delete').at(-1)).toMatchObject({ status: 'ok', summary: 'Deleted AI Gateway verify-gw and its logs' });
    expect((await admin.del(gw('verify-gw'))).status).toBe(404);
  });

  test('saving keeps the features FlareHub does not edit', async () => {
    const current = (await viewer.get(gw('support-bot'))).body.gateway;
    const unchanged = Object.fromEntries(Object.keys(settings).map((key) => [key, current[key]]));
    // Authentication was off (an older gateway): turning it on is allowed.
    const res = await admin.put(gw('support-bot'), { ...unchanged, cacheTtl: 120, authentication: true });
    expect(res.status).toBe(200);
    expect(res.body.gateway).toMatchObject({ cacheTtl: 120, authentication: true, extras: ['dlp'] });
    expect(h.writes('/gateways/support-bot').at(-1)!.body).toMatchObject({ dlp: { enabled: true, action: 'FLAG' }, secret_name_format: 'id', cache_ttl: 120, authentication: true });
    expect(h.audits('ai-gateway.gateway.update').at(-1)!.summary).toBe('AI Gateway support-bot: cache 120s, authenticated');
  });

  test('endpoint URL per provider', async () => {
    const res = await viewer.get(`${gw('storefront-assistant')}/url/anthropic`);
    expect(res.body.url).toBe(`https://gateway.ai.cloudflare.com/v1/${northwind.id}/storefront-assistant/anthropic`);
    expect((await viewer.get(`${gw('storefront-assistant')}/url/Not%20A%20Provider`)).status).toBe(400);
    expect((await viewer.get(`${gw('storefront-assistant')}/url/nonsense`)).status).toBe(502);
    expect((await viewer.get(`${gw('missing')}/url/openai`)).status).toBe(404);
  });

  test('logs page with filters', async () => {
    const all = await viewer.get(`${gw('storefront-assistant')}/logs?perPage=25`);
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ page: 1, perPage: 25, totalCount: 260 });
    expect(all.body.logs).toHaveLength(25);
    const times = all.body.logs.map((log: any) => log.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(new Set(all.body.logs.map((log: any) => log.provider)).size).toBeGreaterThan(1);
    expect(JSON.stringify(all.body)).not.toContain('assistant');

    const filtered = await viewer.get(`${gw('storefront-assistant')}/logs?provider=anthropic&success=true&cached=false&page=2&perPage=10`);
    expect(filtered.body.logs.every((log: any) => log.provider === 'anthropic' && log.success && !log.cached)).toBe(true);
    expect(h.calls.at(-1)!.search).toContain('provider=anthropic');
    expect(h.calls.at(-1)!.search).toContain('order_by_direction=desc');
    const errors = await viewer.get(`${gw('storefront-assistant')}/logs?success=false`);
    expect(errors.body.totalCount).toBeGreaterThan(0);
    expect(errors.body.logs.every((log: any) => !log.success && log.statusCode >= 400)).toBe(true);
    const cached = await viewer.get(`${gw('storefront-assistant')}/logs?cached=true`);
    expect(cached.body.totalCount).toBeGreaterThan(0);
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const recent = await viewer.get(`${gw('storefront-assistant')}/logs?since=${encodeURIComponent(since)}`);
    expect(recent.body.totalCount).toBeLessThan(260);
    expect(recent.body.logs.every((log: any) => log.createdAt >= since)).toBe(true);

    const before = h.calls.length;
    expect((await viewer.get(`${gw('storefront-assistant')}/logs?perPage=500`)).status).toBe(400);
    expect((await viewer.get(`${gw('storefront-assistant')}/logs?since=${encodeURIComponent(since)}&until=${encodeURIComponent('2001-01-01T00:00:00Z')}`)).status).toBe(400);
    expect((await viewer.get(`${gw('storefront-assistant')}/logs?success=perhaps`)).status).toBe(400);
    expect(h.calls.length).toBe(before);
    expect((await viewer.get(`${gw('missing')}/logs`)).status).toBe(404);
  });

  test('log detail leaves bodies out; bodies need write access and are audited without their content', async () => {
    const log = (await viewer.get(`${gw('storefront-assistant')}/logs?success=true&perPage=50`)).body.logs.find((entry: any) => entry.payloadStored);
    const detail = await viewer.get(`${gw('storefront-assistant')}/logs/${log.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.log).toMatchObject({ id: log.id, provider: log.provider });
    expect(detail.body.log.requestSize).toBeGreaterThan(0);
    expect(JSON.stringify(detail.body)).not.toContain('request_head');
    expect(JSON.stringify(detail.body)).not.toContain('content');

    const url = `${gw('storefront-assistant')}/logs/${log.id}/request`;
    expect((await viewer.post(url)).status).toBe(403);
    expect((await operator.post(url)).status).toBe(403);
    const body = await admin.post(url);
    expect(body.status).toBe(200);
    expect(body.headers.get('cache-control')).toBe('no-store');
    expect(body.body).toMatchObject({ part: 'request', truncated: false });
    const prompt = JSON.stringify(body.body.body);
    expect(prompt).toContain(log.model);
    const audit = h.audits('ai-gateway.log.body').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', summary: `Viewed the stored request body of log ${log.id} on AI Gateway storefront-assistant` });
    const said = (body.body.body.messages as Array<{ content: string }>).at(-1)!.content;
    expect(said.length).toBeGreaterThan(10);
    expect(h.audits('ai-gateway.log.body').some((row) => row.summary.includes(said))).toBe(false);
    expect((await admin.post(`${gw('storefront-assistant')}/logs/${log.id}/response`)).body.part).toBe('response');
    expect((await admin.post(`${gw('storefront-assistant')}/logs/${log.id}/headers`)).status).toBe(404);

    const unstored = (await viewer.get(`${gw('storefront-assistant')}/logs?perPage=50&page=2`)).body.logs.find((entry: any) => !entry.payloadStored)
      ?? (await viewer.get(`${gw('storefront-assistant')}/logs?perPage=50&page=3`)).body.logs.find((entry: any) => !entry.payloadStored);
    expect(unstored).toBeTruthy();
    expect((await admin.post(`${gw('storefront-assistant')}/logs/${unstored.id}/request`)).status).toBe(404);
    expect(h.audits('ai-gateway.log.body').at(-1)).toMatchObject({ status: 'error' });
  });
});
