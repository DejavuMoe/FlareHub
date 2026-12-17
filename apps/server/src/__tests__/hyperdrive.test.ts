import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Hyperdrive against the demo's fake Cloudflare: Northwind (a public Postgres origin and a MySQL origin behind
// Access), Aurora (one config) and Kite (none, Workers Free).
const h = await demoHarness('hyperdrive');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/hyperdrive`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: string[] = [];

afterAll(async () => {
  for (const id of created) await owner.del(`${base(northwind.id)}/configs/${id}`);
  h.cleanup();
});

const PASSWORD = 'pa55-word-never-echoed';
const ACCESS_SECRET = 'access-client-secret-never-echoed';
const valid = {
  name: 'billing-db', scheme: 'postgres', database: 'billing', user: 'billing_app', password: PASSWORD,
  kind: 'public', host: 'billing-db.northwind.example', port: 5432, cachingDisabled: false, maxAge: 90, staleWhileRevalidate: 10,
};

describe('Hyperdrive', () => {
  test('lists configurations without write-only values; Kite has none', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.configs.map((config: any) => config.name)).toEqual(['orders-db', 'warehouse-replica']);
    expect(res.body.configs[0]).toMatchObject({
      origin: { kind: 'public', scheme: 'postgres', host: 'orders-db.northwind.example', port: 5432, database: 'orders', user: 'orders_app' },
      caching: { disabled: false, maxAge: 120, staleWhileRevalidate: 30 }, originConnectionLimit: 60, mtls: null,
    });
    expect(res.body.configs[1]).toMatchObject({
      origin: { kind: 'access', scheme: 'mysql', host: 'mysql.warehouse.northwind.example', port: null },
      caching: { disabled: true }, mtls: { sslmode: 'VERIFY_IDENTITY' },
    });
    expect(res.body.configs[1].origin.accessClientId).toEndWith('.access');
    expect(JSON.stringify(res.body)).not.toMatch(/password|access_client_secret|accessClientSecret/i);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/hyperdrive/configs` });

    const detail = await viewer.get(`${base(northwind.id)}/configs/${res.body.configs[0].id}`);
    expect(detail.body.config.name).toBe('orders-db');
    expect((await viewer.get(`${base(northwind.id)}/configs/0123456789abcdef0123456789abcdef`)).status).toBe(404);
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
    expect((await owner.get(base(kite.id))).body).toEqual({ available: true, configs: [] });
  });

  test('an account Cloudflare refuses Hyperdrive to answers "unavailable", not an error', async () => {
    h.override('GET', /\/hyperdrive\/configs$/, () => h.cfError(403, 10000, 'Hyperdrive is not enabled for this account'), { once: true });
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, message: expect.stringContaining('not enabled') });
  });

  test('validates configurations before Cloudflare sees them', async () => {
    const before = h.writes('/hyperdrive').length;
    const url = `${base(northwind.id)}/configs`;
    expect((await viewer.post(url, valid)).status).toBe(403);
    // Operators run DNS and rules; Developer Platform changes need platform:write.
    expect((await operator.post(url, valid)).status).toBe(403);
    const bad = await admin.post(url, { ...valid, name: ' ', host: 'not a host', port: 70000, password: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'port']));
    const missing = await admin.post(url, { ...valid, password: undefined, host: 'not a host' });
    expect(missing.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['password', 'host']));
    const access = await admin.post(url, { ...valid, kind: 'access', port: undefined });
    expect(access.body.issues.map((issue: any) => issue.path).sort()).toEqual(['accessClientId', 'accessClientSecret']);
    expect((await admin.post(url, { ...valid, maxAge: 4000 })).body.issues[0]).toMatchObject({ path: 'maxAge', code: 'too_big', maximum: 3600 });
    expect((await admin.post(url, { ...valid, originConnectionLimit: 2 })).status).toBe(400);
    expect((await admin.post(url, { ...valid, kind: 'vpc' })).status).toBe(400);
    expect((await admin.post(url, { ...valid, surprise: 1 })).status).toBe(400);
    expect(h.writes('/hyperdrive')).toHaveLength(before);
  });

  test('creates a configuration; the password goes to Cloudflare and nowhere else', async () => {
    const res = await admin.post(`${base(northwind.id)}/configs`, valid);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.config).toMatchObject({ name: 'billing-db', origin: { kind: 'public', host: 'billing-db.northwind.example', port: 5432 }, caching: { disabled: false, maxAge: 90, staleWhileRevalidate: 10 } });
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    created.push(res.body.config.id);
    expect(h.writes('/hyperdrive/configs').at(-1)).toMatchObject({
      method: 'POST',
      body: { name: 'billing-db', origin: { scheme: 'postgres', database: 'billing', user: 'billing_app', password: PASSWORD, host: 'billing-db.northwind.example', port: 5432 }, caching: { disabled: false, max_age: 90, stale_while_revalidate: 10 } },
    });
    const audit = h.audits('hyperdrive.config.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(audit.summary).toContain('billing-db.northwind.example:5432/billing');
    expect(audit.summary).not.toContain(PASSWORD);
  });

  test('Cloudflare refusals pass through without repeating the password', async () => {
    const unreachable = await admin.post(`${base(northwind.id)}/configs`, { ...valid, name: 'nowhere', host: 'db.nowhere.invalid' });
    expect(unreachable.status).toBe(502);
    expect(unreachable.body.error).toContain('Failed to connect');
    // An upstream message that quotes the request back must not leak the password into the answer or the audit log.
    h.override('POST', /\/hyperdrive\/configs$/, () => h.cfError(400, 2099, `authentication failed for user billing_app with password ${PASSWORD}`), { once: true });
    const echoed = await admin.post(`${base(northwind.id)}/configs`, { ...valid, name: 'echo' });
    expect(echoed.status).toBe(502);
    expect(JSON.stringify(echoed.body)).not.toContain(PASSWORD);
    const audit = h.audits('hyperdrive.config.create').at(-1)!;
    expect(audit.status).toBe('error');
    expect(audit.summary).not.toContain(PASSWORD);
    // Workers Free holds Kite Labs to 20 origin connections.
    const capped = await owner.post(`${base(kite.id)}/configs`, { ...valid, host: 'db.kitelabs.example', originConnectionLimit: 50 });
    expect(capped.status).toBe(502);
    expect(capped.body.error).toContain('Workers Free');
  });

  test('edits send only what changed; an empty password keeps the current one', async () => {
    const id = created[0]!;
    const url = `${base(northwind.id)}/configs/${id}`;
    expect((await viewer.request('PATCH', url, { ...valid, password: '' })).status).toBe(403);
    const caching = await admin.request('PATCH', url, { ...valid, password: '', cachingDisabled: true, maxAge: undefined, staleWhileRevalidate: undefined });
    expect(caching.status).toBe(200);
    expect(caching.body.config.caching).toEqual({ disabled: true, maxAge: null, staleWhileRevalidate: null });
    const sent = h.writes('/hyperdrive/configs').at(-1)!;
    expect(sent).toMatchObject({ method: 'PATCH', body: { caching: { disabled: true }, origin: { scheme: 'postgres', database: 'billing', user: 'billing_app' } } });
    expect(sent.body.origin).not.toHaveProperty('password');
    expect(sent.body.origin).not.toHaveProperty('host');
    expect(sent.body).not.toHaveProperty('name');
    expect(h.audits('hyperdrive.config.update').at(-1)!.summary).toBe('Hyperdrive billing-db: caching off');

    const moved = await admin.request('PATCH', url, { ...valid, password: 'n3w-pa55word', host: 'billing-primary.northwind.example', port: 6432 });
    expect(moved.body.config.origin).toMatchObject({ host: 'billing-primary.northwind.example', port: 6432 });
    expect(h.writes('/hyperdrive/configs').at(-1)!.body.origin).toMatchObject({ password: 'n3w-pa55word', host: 'billing-primary.northwind.example', port: 6432 });
    const summary = h.audits('hyperdrive.config.update').at(-1)!.summary;
    expect(summary).toContain('password changed');
    expect(summary).toContain('billing-primary.northwind.example:6432');
    expect(summary).not.toContain('n3w-pa55word');
    expect(JSON.stringify(moved.body)).not.toContain('n3w-pa55word');

    // Moving to an Access origin replaces the whole location, so its client secret has to be typed again.
    const before = h.writes('/hyperdrive').length;
    const noSecret = await admin.request('PATCH', url, { ...valid, password: '', kind: 'access', host: 'pg.internal.northwind.example', accessClientId: 'abc.access', port: undefined });
    expect(noSecret.status).toBe(400);
    expect(noSecret.body.issues[0]).toMatchObject({ path: 'accessClientSecret', params: { key: 'required' } });
    expect(h.writes('/hyperdrive')).toHaveLength(before);
    const access = await admin.request('PATCH', url, {
      ...valid, password: '', kind: 'access', host: 'pg.internal.northwind.example', accessClientId: 'abc.access', accessClientSecret: ACCESS_SECRET, port: undefined,
    });
    expect(access.body.config.origin).toMatchObject({ kind: 'access', host: 'pg.internal.northwind.example', accessClientId: 'abc.access', port: null });
    expect(JSON.stringify(access.body)).not.toContain(ACCESS_SECRET);
    expect(h.audits('hyperdrive.config.update').at(-1)!.summary).not.toContain(ACCESS_SECRET);
  });

  test('restarts the connection pool and deletes a configuration', async () => {
    const id = created.pop()!;
    const url = `${base(northwind.id)}/configs/${id}`;
    expect((await operator.post(`${url}/restart`)).status).toBe(403);
    const restarted = await admin.post(`${url}/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.body.config.restartedOn).toBeTruthy();
    expect(h.audits('hyperdrive.config.restart').at(-1)).toMatchObject({ status: 'ok' });
    expect((await viewer.del(url)).status).toBe(403);
    expect((await admin.del(url)).status).toBe(204);
    expect(h.audits('hyperdrive.config.delete').at(-1)!.summary).toContain('billing-db');
    expect((await owner.get(base(northwind.id))).body.configs).toHaveLength(2);
    expect((await admin.del(url)).status).toBe(404);
  });
});
