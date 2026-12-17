import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness, type UpstreamCall } from './harness';

// Developer platform and network reads / writes against the demo's fake Cloudflare: Northwind's Workers
// (storefront-api with vars, secrets and storage bindings), Pages projects, KV namespaces (feature-flags
// for paging, edge-config for slashed and binary values), D1 (orders-db), R2, tunnels and Email Routing.
// Aurora Studio is the "other account".
const h = await demoHarness('devnet');
const { accountByKey, catalogFor, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { redactBinding } = await import('../services/dev-platform');
const { assertReadOnlySql, KV_PREVIEW_LIMIT_BYTES } = await import('../services/storage');
const { validateIngress, redactUrlCredentials } = await import('../services/network');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const apex = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const catalog = catalogFor(nw);
const office = catalog.tunnels.find((t) => t.name === 'nw-office-gateway')!.id;
const legacy = catalog.tunnels.find((t) => t.name === 'nw-legacy-dc')!.id;
const flags = catalog.kv.find((n) => n.title === 'feature-flags')!.id;
const edgeConfig = catalog.kv.find((n) => n.title === 'edge-config')!.id;
const ordersDb = catalog.d1.find((d) => d.name === 'orders-db')!.uuid;
const A = `/api/accounts/${nw.id}`;
const TUNNEL_SECRET = 'tunnel-secret-AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const WORKER_SECRET = 'worker-secret-value-should-never-leak';
const PAGES_SECRET = 'pages-secret-value-should-never-leak';

/** Reads (or writes) the demo fake directly, bypassing FlareHub and the recorded calls. */
async function upstream(method: string, path: string, body?: unknown, account = nw): Promise<any> {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${account.credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return res.headers.get('content-type')?.includes('json') ? res.json() : new Uint8Array(await res.arrayBuffer());
}
const mark = () => h.calls.length;
const callsSince = (at: number) => h.calls.slice(at);
const query = (call: UpstreamCall) => new URLSearchParams(call.search);

/**
 * Passes matching calls to the fake and edits its answer: Cloudflare may return secret material the
 * demo leaves out (tunnel secrets, secret binding values), and FlareHub must never forward it.
 */
function augment(pattern: RegExp, edit: (result: any) => any) {
  h.override('GET', pattern, async (call) => {
    const envelope = await upstream('GET', `${call.path}${call.search}`);
    if (!envelope.success) return undefined;
    return Response.json({ ...envelope, result: edit(envelope.result) });
  });
}
augment(/\/cfd_tunnel$/, (list: any[]) =>
  list.map((t) => ({
    ...t,
    credentials_file: { AccountTag: nw.id, TunnelID: t.id, TunnelSecret: TUNNEL_SECRET },
    token: TUNNEL_SECRET,
    tunnel_secret: TUNNEL_SECRET,
    metadata: { secret: TUNNEL_SECRET },
  }))
);
augment(/\/workers\/scripts\/storefront-api\/settings$/, (settings) => ({
  ...settings,
  bindings: [
    ...settings.bindings.map((b: any) => (b.type === 'secret_text' ? { ...b, text: WORKER_SECRET } : b)),
    { name: 'SIGNING_KEY', type: 'secret_key', algorithm: { name: 'HMAC' }, key_base64: WORKER_SECRET, usages: ['sign'] },
  ],
}));
const withPagesSecrets = (envVars: Record<string, any> = {}) =>
  Object.fromEntries(Object.entries(envVars).map(([k, v]) => [k, v.type === 'secret_text' ? { ...v, value: PAGES_SECRET } : v]));
augment(/\/pages\/projects$/, (projects: any[]) =>
  projects.map((p) => ({ ...p, deployment_configs: { ...p.deployment_configs, production: { ...p.deployment_configs?.production, env_vars: withPagesSecrets(p.deployment_configs?.production?.env_vars) } } }))
);
augment(/\/pages\/projects\/[^/]+\/deployments$/, (deployments: any[]) =>
  deployments.map((d) => ({ ...d, env_vars: { STRIPE_KEY: { type: 'secret_text', value: PAGES_SECRET } } }))
);

// A value over the preview cap, seeded straight into the fake (no FlareHub write, no audit row).
await upstream('PUT', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/big`, 'x'.repeat(100 * 1024));
const legacyConfig = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${legacy}/configurations`)).result.config;

const owner = await h.owner('northwind', 'aurora');
const viewer = await h.user('viewer');
const accountOperator = await h.user('operator', { account: nw.id });
const zoneOperator = await h.user('operator', { zone: apex.id });

afterAll(async () => {
  // Leave the shared fake as it was for the suites that run after this one.
  for (const key of ['big', 'meta']) await upstream('DELETE', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/${key}`);
  await upstream('PUT', `/accounts/${nw.id}/cfd_tunnel/${legacy}/configurations`, { config: legacyConfig });
  h.cleanup();
});

describe('dev/network setup', () => {
  test('routes require a session', async () => {
    const anon = h.anonymous();
    expect((await anon.get(`${A}/workers`)).status).toBe(401);
    expect((await anon.get(`${A}/tunnels`)).status).toBe(401);
    expect((await anon.get(`/api/zones/${apex.id}/email-routing`)).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------------------
describe('workers', () => {
  test('lists worker scripts for an account', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/workers/scripts`)).result as any[];
    const res = await viewer.get(`${A}/workers`);
    expect(res.status).toBe(200);
    expect(res.body.scripts.map((s: any) => s.id)).toEqual(raw.map((s) => s.id));
    const storefront = raw.find((s) => s.id === 'storefront-api');
    expect(res.body.scripts.find((s: any) => s.id === 'storefront-api')).toMatchObject({
      handlers: storefront.handlers,
      usageModel: storefront.usage_model,
      routes: storefront.routes.map((r: any) => ({ id: r.id, pattern: r.pattern })),
    });
  });

  test('worker settings expose vars and binding names but never secret values', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/workers/scripts/storefront-api/settings`)).result;
    const res = await viewer.get(`${A}/workers/storefront-api/settings`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(WORKER_SECRET);
    expect(res.body.vars).toEqual(
      raw.bindings
        .filter((b: any) => b.type === 'plain_text' || b.type === 'json')
        .map((b: any) => ({ name: b.name, type: b.type, value: b.type === 'json' ? b.json : b.text }))
    );
    expect(res.body.secrets).toEqual([
      ...raw.bindings.filter((b: any) => b.type === 'secret_text').map((b: any) => ({ name: b.name, type: 'secret_text' })),
      { name: 'SIGNING_KEY', type: 'secret_key' },
    ]);
    const byName = Object.fromEntries(res.body.bindings.map((b: any) => [b.name, b]));
    const secret = raw.bindings.find((b: any) => b.type === 'secret_text').name;
    expect(byName[secret]).toEqual({ name: secret, type: 'secret_text', redacted: true });
    expect(byName.SIGNING_KEY).toEqual({ name: 'SIGNING_KEY', type: 'secret_key', redacted: true });
    expect(byName.SESSIONS).toMatchObject({ type: 'kv_namespace', namespace_id: catalog.kv.find((n) => n.title === 'storefront-sessions')!.id });
    expect(byName.DB).toMatchObject({ type: 'd1', id: ordersDb });
    expect(res.body.compatibilityFlags).toEqual(raw.compatibility_flags);
  });

  test('redactBinding drops secret-looking fields on non-secret bindings', () => {
    expect(redactBinding({ name: 'X', type: 'service', service: 'svc', api_token: 'leak' })).toEqual({ name: 'X', type: 'service', service: 'svc' });
  });

  test('unknown worker surfaces a sanitized Cloudflare error', async () => {
    const res = await viewer.get(`${A}/workers/missing/settings`);
    expect(res.status).toBe(502);
    expect(res.body.cfStatus).toBe(404);
  });

  test('zone worker routes are zone scoped', async () => {
    const raw = (await upstream('GET', `/zones/${apex.id}/workers/routes`)).result as any[];
    expect(raw.length).toBeGreaterThan(0);
    const res = await zoneOperator.get(`/api/zones/${apex.id}/workers/routes`);
    expect(res.status).toBe(200);
    expect(res.body.routes).toEqual(raw.map((r) => ({ id: r.id, pattern: r.pattern, script: r.script })));
    expect((await zoneOperator.get(`/api/zones/${shop.id}/workers/routes`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------
describe('pages', () => {
  test('lists projects with env var names and secret values withheld', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/pages/projects`)).result as any[];
    const docs = raw.find((p) => p.name === 'northwind-docs');
    const res = await viewer.get(`${A}/pages?perPage=25`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(PAGES_SECRET);
    const project = res.body.projects.find((p: any) => p.name === 'northwind-docs');
    expect(project).toMatchObject({
      subdomain: docs.subdomain,
      productionBranch: docs.production_branch,
      source: { type: 'github', owner: docs.source.config.owner, repoName: docs.source.config.repo_name },
    });
    expect(project.envVars.production).toEqual(
      Object.entries(docs.deployment_configs.production.env_vars).map(([name, v]: [string, any]) =>
        v.type === 'secret_text' ? { name, type: 'secret_text', redacted: true } : { name, type: v.type, value: v.value }
      )
    );
    expect(project.envVars.production.some((v: any) => v.redacted)).toBe(true);
    expect(res.body.resultInfo).toMatchObject({ page: 1, totalCount: raw.length });
  });

  test('lists deployments for a project', async () => {
    const [latest] = (await upstream('GET', `/accounts/${nw.id}/pages/projects/northwind-docs/deployments?per_page=10`)).result;
    const at = mark();
    const res = await viewer.get(`${A}/pages/northwind-docs/deployments?page=1&perPage=10`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(PAGES_SECRET);
    expect(res.body.deployments[0]).toMatchObject({
      id: latest.id,
      environment: latest.environment,
      latestStage: { status: latest.latest_stage.status },
      trigger: { branch: latest.deployment_trigger.metadata.branch, commitHash: latest.deployment_trigger.metadata.commit_hash },
    });
    const call = callsSince(at).find((c) => c.path.endsWith('/deployments'))!;
    expect(query(call).get('per_page')).toBe('10');
  });
});

// ---------------------------------------------------------------------------------------
// KV
// ---------------------------------------------------------------------------------------
describe('kv', () => {
  const values = (ns: string) => `${A}/kv/${ns}/values`;

  test('lists namespaces', async () => {
    const res = await viewer.get(`${A}/kv`);
    expect(res.status).toBe(200);
    expect(res.body.namespaces).toEqual(catalog.kv.map((n) => ({ id: n.id, title: n.title, supportsUrlEncoding: true })));
  });

  test('lists keys with prefix and cursor pagination', async () => {
    const all = ((await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${flags}/keys`)).result as any[]).map((k) => k.name);
    expect(all.length).toBeGreaterThan(10);
    const first = await viewer.get(`${A}/kv/${flags}/keys?limit=10`);
    expect(first.status).toBe(200);
    expect(first.body.keys.map((k: any) => k.name)).toEqual(all.slice(0, 10));
    expect(first.body.cursor).toEqual(expect.any(String));
    const second = await viewer.get(`${A}/kv/${flags}/keys?limit=10&cursor=${first.body.cursor}`);
    expect(second.body.keys.map((k: any) => k.name)).toEqual(all.slice(10));
    expect(second.body.cursor).toBeNull();
    const prefixed = await viewer.get(`${A}/kv/${flags}/keys?prefix=kill-switch:order`);
    expect(prefixed.body.keys).toEqual([{ name: 'kill-switch:order-webhooks', expiration: null, metadata: { runbook: expect.stringContaining('https://') } }]);
  });

  test('reads a text value, including keys with slashes', async () => {
    const raw = await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/robots.txt`);
    const res = await viewer.get(`${values(edgeConfig)}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ key: 'robots.txt', encoding: 'utf8', value: new TextDecoder().decode(raw), truncated: false, size: raw.byteLength });
    const key = 'config/redirects.json';
    const nested = await viewer.get(`${values(edgeConfig)}/${encodeURIComponent(key)}`);
    expect(nested.status).toBe(200);
    expect(nested.body).toMatchObject({ key, value: new TextDecoder().decode(await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/${encodeURIComponent(key)}`)) });
  });

  test('caps large value previews at 64 KB', async () => {
    const res = await viewer.get(`${values(edgeConfig)}/big`);
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.value.length).toBe(KV_PREVIEW_LIMIT_BYTES);
    expect(res.body.size).toBe(100 * 1024);
  });

  test('binary values are returned as base64 and missing keys answer 404', async () => {
    const key = encodeURIComponent('assets/pixel.png');
    const raw = await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/${key}`);
    const res = await viewer.get(`${values(edgeConfig)}/${key}`);
    expect(res.body.encoding).toBe('base64');
    expect(Buffer.from(res.body.value, 'base64')).toEqual(Buffer.from(raw));
    expect((await viewer.get(`${values(edgeConfig)}/nope`)).status).toBe(404);
  });

  test('viewer and operator cannot write KV; owner writes and deletes with audit', async () => {
    const at = mark();
    expect((await viewer.put(`${values(edgeConfig)}/new`, { value: 'v' })).status).toBe(403);
    expect((await viewer.del(`${values(edgeConfig)}/robots.txt`)).status).toBe(403);
    expect((await accountOperator.put(`${values(edgeConfig)}/new`, { value: 'v' })).status).toBe(403);
    expect(callsSince(at).filter((c) => c.method !== 'GET')).toHaveLength(0);

    const put = await owner.put(`${values(edgeConfig)}/new`, { value: 'fresh value', expirationTtl: 120 });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ key: 'new', bytes: 11 });
    // A plain value goes up as the raw body (not a form); the TTL as a query parameter.
    const putCall = callsSince(at).find((c) => c.method === 'PUT')!;
    expect(putCall.body).toBe('fresh value');
    expect(query(putCall).get('expiration_ttl')).toBe('120');
    const stored = await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/new`);
    expect(new TextDecoder().decode(stored)).toBe('fresh value');

    // With metadata the value goes up as a form, which the fake stores with the metadata.
    const withMeta = await owner.put(`${values(edgeConfig)}/meta`, { value: 'm', metadata: { a: 1 } });
    expect(withMeta.status).toBe(200);
    const keys = (await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/keys?prefix=meta`)).result;
    expect(keys).toEqual([{ name: 'meta', metadata: { a: 1 } }]);

    const del = await owner.del(`${values(edgeConfig)}/new`);
    expect(del.status).toBe(200);
    expect((await upstream('GET', `/accounts/${nw.id}/storage/kv/namespaces/${edgeConfig}/values/new`)).success).toBe(false);

    expect(h.audits('kv.put').map((r) => [r.status, r.targetScope])).toEqual([
      ['ok', `account:${nw.id}`],
      ['ok', `account:${nw.id}`],
    ]);
    expect(h.audits('kv.delete')).toHaveLength(1);
  });

  test('rejects dot-segment keys and short TTLs', async () => {
    const at = mark();
    // Dot segments are collapsed by URL normalization before routing; control characters are refused.
    expect((await owner.put(`${values(edgeConfig)}/%2E%2E`, { value: 'x' })).status).toBe(404);
    expect((await owner.put(`${values(edgeConfig)}/a%01b`, { value: 'x' })).status).toBe(400);
    expect((await owner.get(`${values(edgeConfig)}/a%0Ab`)).status).toBe(400);
    expect(callsSince(at).filter((c) => c.path.includes('/values/'))).toHaveLength(0);
    expect((await owner.put(`${values(edgeConfig)}/k`, { value: 'x', expirationTtl: 5 })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------------------
describe('d1', () => {
  const d1 = `${A}/d1/${ordersDb}`;

  test('lists databases', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/d1/database`)).result as any[];
    const res = await viewer.get(`${A}/d1`);
    expect(res.status).toBe(200);
    expect(res.body.databases).toEqual(
      raw.map((d) => ({ uuid: d.uuid, name: d.name, version: d.version, createdAt: d.created_at, fileSize: d.file_size, numTables: d.num_tables }))
    );
  });

  test('lists tables through the fixed sqlite_master query', async () => {
    const at = mark();
    const res = await viewer.get(`${d1}/tables`);
    expect(res.status).toBe(200);
    const names = res.body.tables.map((t: any) => t.name);
    expect(names).toContain('customers');
    // Cloudflare's internal tables stay hidden.
    expect(names.some((n: string) => n.startsWith('_cf_'))).toBe(false);
    const call = callsSince(at).find((c) => c.path.endsWith('/query'))!;
    expect(call.method).toBe('POST');
    expect(call.body.sql).toContain('FROM sqlite_master');
  });

  test('runs read-only queries', async () => {
    const sql = 'SELECT id, email FROM customers WHERE id > ?;';
    const [expected] = (await upstream('POST', `/accounts/${nw.id}/d1/database/${ordersDb}/query`, { sql, params: [0] })).result;
    const res = await viewer.post(`${d1}/query`, { sql, params: [0] });
    expect(res.status).toBe(200);
    expect(res.body.columns).toEqual(['id', 'email']);
    expect(res.body.rows).toHaveLength(expected.results.length);
    expect(res.body.rows.length).toBeGreaterThan(0);
    expect(res.body.meta).toMatchObject({ rowsWritten: 0 });
    expect(h.audits('d1.query').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
  });

  test('blocks mutating and multi-statement SQL before reaching Cloudflare', async () => {
    const blocked = [
      'DROP TABLE customers',
      'DELETE FROM customers',
      "INSERT INTO customers (email) VALUES ('x@example.com')",
      'UPDATE customers SET email = NULL',
      'SELECT 1; DROP TABLE customers',
      'SELECT * FROM customers; DELETE FROM customers;',
      'WITH x AS (SELECT 1) DELETE FROM customers',
      "REPLACE INTO customers VALUES (1, 'a')",
      'PRAGMA user_version = 7',
      'PRAGMA writable_schema',
      "ATTACH DATABASE 'x.db' AS x",
      'CREATE TABLE t (a)',
      'VACUUM',
      'SELECT 1 /* unterminated',
      "SELECT 'unterminated",
      // Quoted identifiers flush against a keyword must not hide it from the word-boundary guard.
      'WITH x AS (SELECT 1) REPLACE INTO"customers" VALUES (1)',
      'WITH x AS (SELECT 1) INSERT INTO"customers" VALUES (1)',
      'WITH x AS (SELECT 1) REPLACE INTO`customers` VALUES (1)',
      'WITH x AS (SELECT 1) REPLACE INTO[customers] VALUES (1)',
      "WITH x AS (SELECT 1) REPLACE INTO'customers' VALUES (1)",
      'WITH x AS (SELECT 1) DELETE FROM"customers"',
      'SELECT 1 FROM"t"UNION SELECT 1;DELETE FROM"customers"',
    ];
    const at = mark();
    for (const sql of blocked) {
      const res = await viewer.post(`${d1}/query`, { sql });
      expect({ sql, status: res.status }).toEqual({ sql, status: 400 });
    }
    expect(callsSince(at).filter((c) => c.path.endsWith('/query'))).toHaveLength(0);
    expect(h.audits('d1.query').filter((r) => r.status === 'denied').length).toBe(blocked.length);
  });

  test('SQL guard keeps keyword boundaries when literals touch keywords', () => {
    for (const sql of [
      'WITH x AS (SELECT 1) REPLACE INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1) INSERT INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1)REPLACE/**/INTO"users" VALUES (1)',
    ]) {
      expect(() => assertReadOnlySql(sql)).toThrow(/data-modifying keyword/);
    }
    expect(() => assertReadOnlySql(`SELECT"id"FROM"users"WHERE"email"='a'`)).not.toThrow();
  });

  test('SQL guard allows read-only forms and keywords inside literals', () => {
    for (const sql of [
      'select * from users',
      '  SELECT 1;  ',
      "SELECT 'DROP TABLE users; --' AS s",
      'SELECT replace(email, \'a\', \'b\') FROM "delete"',
      'WITH recent AS (SELECT * FROM posts) SELECT * FROM recent',
      'EXPLAIN QUERY PLAN SELECT * FROM users',
      "PRAGMA table_info('users')",
      'PRAGMA user_version',
      '-- comment\nSELECT 1',
    ]) {
      expect(() => assertReadOnlySql(sql)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------
describe('r2', () => {
  test('lists buckets and custom domains', async () => {
    const { buckets } = (await upstream('GET', `/accounts/${nw.id}/r2/buckets`)).result;
    const res = await viewer.get(`${A}/r2`);
    expect(res.status).toBe(200);
    expect(res.body.buckets.map((b: any) => b.name)).toEqual(buckets.map((b: any) => b.name));
    const assets = buckets.find((b: any) => b.name === 'northwind-assets');
    expect(res.body.buckets.find((b: any) => b.name === 'northwind-assets')).toMatchObject({ location: assets.location, storageClass: assets.storage_class });
    expect(res.body.cursor).toBeNull();

    const { domains } = (await upstream('GET', `/accounts/${nw.id}/r2/buckets/northwind-assets/domains/custom`)).result;
    const res2 = await viewer.get(`${A}/r2/northwind-assets/domains`);
    expect(res2.status).toBe(200);
    expect(res2.body.domains).toEqual(
      domains.map((d: any) => ({
        domain: d.domain, enabled: d.enabled, ownershipStatus: d.status.ownership, sslStatus: d.status.ssl, minTls: d.minTLS, zoneId: d.zoneId, zoneName: d.zoneName,
      }))
    );
  });
});

// ---------------------------------------------------------------------------------------
// Tunnels
// ---------------------------------------------------------------------------------------
describe('tunnels', () => {
  const config = `${A}/tunnels/${legacy}/config`;

  test('lists tunnels without credentials, tokens or secrets', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${office}`)).result;
    const at = mark();
    const res = await viewer.get(`${A}/tunnels`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(TUNNEL_SECRET);
    expect(text).not.toMatch(/credentials_file|tunnel_secret|"token"/);
    expect(res.body.tunnels.find((t: any) => t.id === office)).toMatchObject({
      name: 'nw-office-gateway',
      status: raw.status,
      createdAt: raw.created_at,
      connections: raw.connections.map((c: any) => expect.objectContaining({ id: c.id, coloName: c.colo_name, clientVersion: c.client_version })),
    });
    expect(query(callsSince(at)[0]!).get('is_deleted')).toBe('false');
  });

  test('reads tunnel configuration', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${office}/configurations`)).result;
    const res = await viewer.get(`${A}/tunnels/${office}/config`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tunnelId: office, version: raw.version });
    expect(res.body.config.ingress).toHaveLength(raw.config.ingress.length);
  });

  test('ingress validation requires a trailing catch-all', () => {
    expect(() => validateIngress([{ hostname: 'a.alpha.com', service: 'http://localhost:1' }, { service: 'http_status:404' }])).not.toThrow();
    expect(() => validateIngress([{ hostname: 'a.alpha.com', service: 'http://localhost:1' }])).toThrow();
    expect(() => validateIngress([{ service: 'http_status:404' }, { hostname: 'a.alpha.com', service: 'http://localhost:1' }])).toThrow();
    expect(() => validateIngress([{ hostname: 'a.alpha.com', path: '/x', service: 'http_status:404' }])).toThrow();
    expect(() => validateIngress([{ hostname: 'bad host', service: 'ftp://x' }, { service: 'http_status:404' }])).toThrow();
  });

  test('rejects ingress without catch-all and denies viewers', async () => {
    const at = mark();
    const bad = await owner.put(config, { config: { ingress: [{ hostname: `app.${apex.name}`, service: 'http://localhost:8080' }] } });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_ingress');
    expect(bad.body.issues.join(' ')).toContain('catch-all');

    const denied = await viewer.put(config, { config: { ingress: [{ service: 'http_status:404' }] } });
    expect(denied.status).toBe(403);
    expect(callsSince(at).filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  test('account operator updates ingress with a pre-write audit entry', async () => {
    const before = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${legacy}/configurations`)).result;
    const next = {
      config: {
        ingress: [
          { hostname: `app.${apex.name}`, service: 'http://localhost:8080' },
          { hostname: `ssh.${apex.name}`, service: 'ssh://localhost:22' },
          { service: 'http_status:404' },
        ],
      },
    };
    const res = await accountOperator.put(config, next);
    expect(res.status).toBe(200);
    expect(res.body.before.version).toBe(before.version);
    expect(res.body.after.version).toBe(before.version + 1);
    expect(res.body.after.config.ingress).toHaveLength(3);
    expect((await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${legacy}/configurations`)).result.config.ingress).toEqual(next.config.ingress);

    // The pre-write entry holds the routing as it was (only the catch-all), not the new rules.
    const pre = h.audits('tunnel.config.prewrite');
    expect(pre).toHaveLength(1);
    expect(pre[0]!.summary).toContain(`* → ${before.config.ingress.at(-1).service}`);
    expect(pre[0]!.summary).not.toContain(`ssh.${apex.name}`);
    const upd = h.audits('tunnel.config.update');
    expect(upd.at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(upd.at(-1)!.summary).toContain(res.body.preWriteAuditId);
  });

  test('credentials embedded in ingress service URLs are redacted in responses and audit logs', async () => {
    expect(redactUrlCredentials('https://user:secret@internal.local')).toBe('https://[REDACTED]@internal.local');
    expect(redactUrlCredentials('http_status:404')).toBe('http_status:404');

    const SVC_SECRET = 'svc-Pa55word-xyz';
    const RAW_AT_SECRET = 'raw@at-secret-pw';
    const withCreds = {
      config: {
        ingress: [
          { hostname: `app.${apex.name}`, service: `https://svc-user:${SVC_SECRET}@internal.local:8443` },
          { hostname: `legacy.${apex.name}`, service: `http://admin:${RAW_AT_SECRET}@legacy.local/path` },
          { service: 'http_status:404' },
        ],
        originRequest: { proxyAddress: `http://proxy:${SVC_SECRET}@proxy.local:3128` },
      },
    };
    const put = await owner.put(config, withCreds);
    expect(put.status).toBe(200);
    // Cloudflare received the real credentials …
    const stored = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${legacy}/configurations`)).result.config;
    expect(stored.ingress[0].service).toContain(SVC_SECRET);
    // … but the API response never echoes them.
    const text = JSON.stringify(put.body);
    expect(text).not.toContain(SVC_SECRET);
    expect(text).not.toContain('raw@at');
    expect(put.body.after.config.ingress.map((r: any) => r.service)).toEqual([
      'https://[REDACTED]@internal.local:8443',
      'http://[REDACTED]@legacy.local/path',
      'http_status:404',
    ]);
    expect(put.body.after.config.originRequest.proxyAddress).toBe('http://[REDACTED]@proxy.local:3128');

    const read = await viewer.get(config);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain(SVC_SECRET);
    expect(JSON.stringify(read.body)).not.toContain('raw@at');
    expect(read.body.config.ingress[0].service).toBe('https://[REDACTED]@internal.local:8443');

    // The next write captures the credentialed config in its pre-write audit entry.
    const plain = { config: { ingress: [{ hostname: `app.${apex.name}`, service: 'http://localhost:8080' }, { service: 'http_status:404' }] } };
    expect((await owner.put(config, plain)).status).toBe(200);
    const pre = h.audits('tunnel.config.prewrite').at(-1)!;
    expect(pre.summary).toContain(`app.${apex.name} → https://[REDACTED]@internal.local:8443`);
    const allSummaries = h.database.sqlite
      .query<{ summary: string }, []>(`SELECT summary FROM audit_logs WHERE action LIKE 'tunnel.%'`)
      .all()
      .map((r) => r.summary)
      .join(' | ');
    expect(allSummaries).toContain('[REDACTED]@');
    expect(allSummaries).not.toContain(SVC_SECRET);
    expect(allSummaries).not.toContain('raw@at');

    // Writing back a redacted config would replace the real credentials with the marker.
    const at = mark();
    const echoed = await owner.put(config, {
      config: { ingress: [{ hostname: `app.${apex.name}`, service: 'https://[REDACTED]@internal.local:8443' }, { service: 'http_status:404' }] },
    });
    expect(echoed.status).toBe(422);
    expect(echoed.body.issues.join(' ')).toContain('redacted');
    expect(callsSince(at).filter((c) => c.method === 'PUT')).toHaveLength(0);

    // The marker is rejected anywhere in the config, not only in ingress services.
    const nested = await owner.put(config, {
      config: {
        ingress: [{ hostname: `app.${apex.name}`, service: 'http://localhost:8080' }, { service: 'http_status:404' }],
        originRequest: { proxyAddress: 'http://[REDACTED]@proxy.local:3128' },
        'warp-routing': { enabled: true, note: '[REDACTED]' },
      },
    });
    expect(nested.status).toBe(422);
    expect(nested.body.issues).toEqual([expect.stringContaining('config.originRequest.proxyAddress'), expect.stringContaining('config.warp-routing.note')]);
    expect(callsSince(at).filter((c) => c.method === 'PUT')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------------------
describe('email routing', () => {
  const email = `/api/zones/${apex.id}/email-routing`;

  test('reads settings and rules for a zone', async () => {
    const rules = (await upstream('GET', `/zones/${apex.id}/email/routing/rules`)).result as any[];
    const res = await zoneOperator.get(email);
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ enabled: true, status: 'ready', name: apex.name });
    expect(res.body.rules.map((r: any) => r.id)).toEqual(rules.map((r) => r.id));
    expect(res.body.rules[0]).toMatchObject({
      id: rules[0].id,
      matchers: rules[0].matchers,
      actions: rules[0].actions,
    });
  });

  test('rule CRUD is audited and zone scoped', async () => {
    const addresses = (await upstream('GET', `/accounts/${nw.id}/email/routing/addresses`)).result as any[];
    const verified = addresses.find((a) => a.verified).email;
    const input = {
      name: 'Sales',
      matchers: [{ type: 'literal', field: 'to', value: `sales@${apex.name}` }],
      actions: [{ type: 'forward', value: [verified] }],
    };
    const created = await zoneOperator.post(`${email}/rules`, input);
    expect(created.status).toBe(201);
    const id = created.body.rule.id;
    expect(created.body.rule).toMatchObject({ name: 'Sales', enabled: true, actions: input.actions });

    const updated = await zoneOperator.put(`${email}/rules/${id}`, { ...input, enabled: false, actions: [{ type: 'drop' }] });
    expect(updated.status).toBe(200);
    expect(updated.body.rule).toMatchObject({ enabled: false, actions: [{ type: 'drop', value: [] }] });

    const deleted = await zoneOperator.del(`${email}/rules/${id}`);
    expect(deleted.status).toBe(200);
    expect((await upstream('GET', `/zones/${apex.id}/email/routing/rules/${id}`)).success).toBe(false);

    for (const action of ['email_routing.rule.create', 'email_routing.rule.update', 'email_routing.rule.delete']) {
      expect(h.audits(action)).toEqual([expect.objectContaining({ status: 'ok', targetScope: `zone:${apex.id}` })]);
    }

    // The shop is outside the operator's scope: not even visible.
    expect((await zoneOperator.get(`/api/zones/${shop.id}/email-routing`)).status).toBe(404);
    expect((await zoneOperator.post(`/api/zones/${shop.id}/email-routing/rules`, input)).status).toBe(404);
  });

  test('viewer cannot change rules and invalid rules are rejected', async () => {
    const [rule] = (await upstream('GET', `/zones/${apex.id}/email/routing/rules`)).result;
    const at = mark();
    const input = { matchers: [{ type: 'literal', field: 'to', value: `x@${apex.name}` }], actions: [{ type: 'drop' }] };
    expect((await viewer.post(`${email}/rules`, input)).status).toBe(403);
    expect((await viewer.del(`${email}/rules/${rule.id}`)).status).toBe(403);
    expect((await owner.post(`${email}/rules`, { matchers: [], actions: [{ type: 'drop' }] })).status).toBe(400);
    expect((await owner.post(`${email}/rules`, { matchers: [{ type: 'literal', field: 'to', value: 'not-an-email' }], actions: [{ type: 'drop' }] })).status).toBe(400);
    expect(callsSince(at).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('lists destination addresses for an account', async () => {
    const raw = (await upstream('GET', `/accounts/${nw.id}/email/routing/addresses`)).result as any[];
    const res = await viewer.get(`${A}/email-routing/addresses`);
    expect(res.status).toBe(200);
    expect(res.body.addresses).toEqual(raw.map((a) => ({ id: a.id, email: a.email, verified: a.verified, created: a.created, modified: a.modified })));
    expect(res.body.addresses.some((a: any) => a.verified === null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// RBAC scoping
// ---------------------------------------------------------------------------------------
describe('account scoping', () => {
  const B = `/api/accounts/${aurora.id}`;

  test('account-scoped operator sees only its own account', async () => {
    expect((await accountOperator.get(`${A}/workers`)).status).toBe(200);
    for (const path of ['workers', 'kv', 'd1', 'r2', 'tunnels', 'pages', 'email-routing/addresses']) {
      expect({ path, status: (await accountOperator.get(`${B}/${path}`)).status }).toEqual({ path, status: 404 });
    }
    const nas = catalogFor(aurora).tunnels[0]!.id;
    expect((await accountOperator.put(`${B}/tunnels/${nas}/config`, { config: { ingress: [{ service: 'http_status:404' }] } })).status).toBe(404);
  });

  test('zone-scoped users cannot reach account-level resources', async () => {
    for (const path of ['workers', 'kv', 'd1', 'r2', 'tunnels']) {
      expect({ path, status: (await zoneOperator.get(`${A}/${path}`)).status }).toEqual({ path, status: 404 });
    }
  });

  test('unknown accounts answer 404 without calling Cloudflare', async () => {
    const at = mark();
    expect((await owner.get('/api/accounts/acc-unknown/workers')).status).toBe(404);
    expect(callsSince(at)).toHaveLength(0);
  });

  test('global viewer reads every account', async () => {
    expect((await viewer.get(`${B}/tunnels`)).status).toBe(200);
  });
});
