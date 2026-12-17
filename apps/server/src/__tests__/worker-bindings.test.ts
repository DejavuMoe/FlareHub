import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as router from '../demo/router';
import { demoHarness } from './harness';

// The Worker bindings editor, the account's workers.dev subdomain and Durable Objects against the demo's fake
// Cloudflare. Bindings are changed on a throwaway Worker this file creates and deletes; Northwind's and Kite's
// workers.dev subdomains are put back afterwards (fake state is shared by every test file of a run).

// The harness records JSON bodies only: the multipart settings upload is read from the transport's own arguments.
const transport = spyOn(router, 'dispatch');
const h = await demoHarness('worker-bindings');
const { accountByKey } = await import('../demo/data');
const { parseMultipart } = await import('../services/compute');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const A = `/api/accounts/${nw.id}`;
const WORKER = 'bindings-test';
const W = `${A}/workers/${WORKER}`;
const SECRET = 'binding-secret-value-never-returned';
const SECRET_2 = 'rotated-binding-secret-never-returned';

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: nw.id });
const operator = await h.user('operator', { account: nw.id });
const viewer = await h.user('viewer', { account: nw.id });
const auroraAdmin = await h.user('admin', { account: aurora.id });
const allAuditText = () => h.database.sqlite.query<{ summary: string }, []>('SELECT summary FROM audit_logs').all().map((r) => r.summary).join('\n');

/** The `settings` part of the last settings PATCH FlareHub sent for the throwaway Worker. */
async function lastSettingsSent(): Promise<any> {
  const call = [...transport.mock.calls].reverse().find(([input, init]) => init?.method === 'PATCH' && new URL(input).pathname.endsWith(`/workers/scripts/${WORKER}/settings`));
  if (!call) throw new Error('no settings PATCH was sent');
  const request = new Request(call[0], call[1]);
  const parts = parseMultipart(new Uint8Array(await request.arrayBuffer()), request.headers.get('content-type') ?? '');
  return JSON.parse(new TextDecoder().decode(parts.find((part) => part.name === 'settings')!.data));
}

const bindingsOf = async () => (await owner.get(`${W}/settings`)).body.bindings as Array<Record<string, any>>;

beforeAll(async () => {
  await owner.del(W);
  const created = await owner.post(`${A}/workers`, { name: WORKER, enableWorkersDev: false });
  if (created.status !== 201) throw new Error(`could not create ${WORKER}: ${JSON.stringify(created.body)}`);
});

afterAll(async () => {
  await owner.del(W);
  await owner.put(`${A}/workers-subdomain`, { subdomain: 'northwind-trading' });
  await router.dispatch(`https://api.cloudflare.com/client/v4/accounts/${kite.id}/workers/subdomain`, {
    method: 'DELETE', headers: { authorization: `Bearer ${kite.credential.secret}` },
  });
  transport.mockRestore();
  h.cleanup();
});

describe('Worker bindings', () => {
  test('only platform:write on the account may change bindings; nothing reaches Cloudflare otherwise', async () => {
    const before = h.writes('/settings').length;
    const queue = { type: 'queue', name: 'ORDERS', queueName: 'order-events' };
    expect((await h.anonymous().put(`${W}/bindings`, queue)).status).toBe(401);
    expect((await viewer.put(`${W}/bindings`, queue)).status).toBe(403);
    // Operators run DNS and rules; Developer Platform changes need platform:write.
    expect((await operator.put(`${W}/bindings`, queue)).status).toBe(403);
    expect((await operator.del(`${W}/bindings/ORDERS`)).status).toBe(403);
    // Another account's admin does not even learn the account exists.
    expect((await auroraAdmin.put(`${W}/bindings`, queue)).status).toBe(404);
    expect((await auroraAdmin.get(`${A}/workers-binding-resources`)).status).toBe(404);
    expect(h.writes('/settings').length).toBe(before);
  });

  test('validates bindings before Cloudflare sees them', async () => {
    const before = h.writes('/settings').length;
    const issues = async (body: unknown) => {
      const res = await admin.put(`${W}/bindings`, body);
      expect(res.status).toBe(400);
      return (res.body.issues ?? []).map((issue: any) => issue.path);
    };
    expect(await issues({ type: 'queue', name: '1-bad', queueName: 'order-events' })).toEqual(['name']);
    expect(await issues({ type: 'queue', name: 'ORDERS' })).toEqual(['queueName']);
    expect(await issues({ type: 'json', name: 'CONFIG', json: '{nope' })).toEqual(['json']);
    expect(await issues({ type: 'secret_text', name: 'TOKEN' })).toEqual(['text']);
    expect(await issues({ type: 'durable_object_namespace', name: 'CARTS', className: 'not a class' })).toEqual(['className']);
    expect(await issues({ type: 'service', name: 'AUTH', service: 'Edge Auth' })).toEqual(['service']);
    expect(await issues({ type: 'r2_bucket', name: 'MEDIA', bucketName: 'northwind-assets', jurisdiction: 'mars' })).toEqual(['jurisdiction']);
    expect((await admin.put(`${W}/bindings`, { type: 'mtls_certificate', name: 'CERT', certificate_id: 'x' })).status).toBe(400);
    expect((await admin.put(`${W}/bindings`, { type: 'ai', name: 'AI', surprise: 1 })).status).toBe(400);
    expect(h.writes('/settings').length).toBe(before);
  });

  test('adds a Queue binding: a new version, an audit row, and the queue lists the Worker as a producer', async () => {
    const res = await admin.put(`${W}/bindings`, { type: 'queue', name: 'ORDERS', queueName: 'order-events' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.bindings).toContainEqual({ type: 'queue', name: 'ORDERS', queue_name: 'order-events' });
    const sent = await lastSettingsSent();
    expect(sent).toEqual({ bindings: [{ type: 'queue', name: 'ORDERS', queue_name: 'order-events' }], annotations: { 'workers/message': 'Added Queue binding ORDERS → order-events' } });

    const versions = (await owner.get(`${W}/versions?page=1&perPage=10`)).body.versions;
    expect(versions[0].message).toBe('Added Queue binding ORDERS → order-events');
    const deployments = (await owner.get(`${W}/deployments`)).body.deployments;
    expect(deployments[0].versions).toEqual([{ versionId: versions[0].id, percentage: 100 }]);
    expect(h.audits('workers.binding.create').at(-1)).toMatchObject({
      status: 'ok', targetScope: `account:${nw.id}`, summary: `Added Queue binding ORDERS → order-events to ${WORKER} (Northwind Trading)`,
    });

    const queue = (await owner.get(`${A}/queues`)).body.queues.find((q: any) => q.name === 'order-events');
    expect(queue.producers).toContainEqual({ type: 'worker', name: WORKER });
  });

  test('adds every common binding type, keeping the bindings it does not touch', async () => {
    const resources = (await owner.get(`${A}/workers-binding-resources`)).body;
    const kv = resources.kv.items[0];
    const d1 = resources.d1.items[0];
    const hyperdrive = resources.hyperdrive.items[0];
    const vectorize = resources.vectorize.items[0];
    const secret = resources.secrets.items[0];
    const inputs = [
      { type: 'kv_namespace', name: 'CACHE', namespaceId: kv.id },
      { type: 'd1', name: 'DB', databaseId: d1.id },
      { type: 'r2_bucket', name: 'MEDIA', bucketName: resources.r2.items[0].name, jurisdiction: 'eu' },
      { type: 'durable_object_namespace', name: 'CARTS', className: 'CartSession', scriptName: 'storefront-api' },
      { type: 'service', name: 'AUTH', service: 'edge-auth', entrypoint: 'Verifier' },
      { type: 'hyperdrive', name: 'PG', id: hyperdrive.id },
      { type: 'vectorize', name: 'SEARCH', indexName: vectorize.name },
      { type: 'ai', name: 'AI' },
      { type: 'analytics_engine', name: 'EVENTS', dataset: 'storefront_events' },
      { type: 'secrets_store_secret', name: 'STRIPE', storeId: secret.storeId, secretName: secret.name },
      { type: 'plain_text', name: 'REGION', text: 'eu' },
      { type: 'json', name: 'LIMITS', json: '{"burst":10}' },
      { type: 'secret_text', name: 'TOKEN', text: SECRET },
      { type: 'browser', name: 'BROWSER' },
      { type: 'version_metadata', name: 'VERSION' },
    ];
    for (const input of inputs) {
      const res = await admin.put(`${W}/bindings`, input);
      expect(res.status, `${input.type}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    // The last upload sent every earlier binding as `inherit` and only the new one in full.
    const sent = await lastSettingsSent();
    expect(sent.bindings.slice(0, -1).every((b: any) => b.type === 'inherit' && Object.keys(b).length === 2)).toBe(true);
    expect(sent.bindings.at(-1)).toEqual({ type: 'version_metadata', name: 'VERSION' });

    const bindings = await bindingsOf();
    expect(bindings.map((b) => b.name)).toEqual(['ORDERS', ...inputs.map((input) => input.name)]);
    expect(bindings.find((b) => b.name === 'DB')).toEqual({ type: 'd1', name: 'DB', id: d1.id });
    expect(bindings.find((b) => b.name === 'MEDIA')).toMatchObject({ bucket_name: resources.r2.items[0].name, jurisdiction: 'eu' });
    expect(bindings.find((b) => b.name === 'CARTS')).toMatchObject({ class_name: 'CartSession', script_name: 'storefront-api' });
    expect(bindings.find((b) => b.name === 'LIMITS')).toMatchObject({ json: { burst: 10 } });
    expect(bindings.find((b) => b.name === 'TOKEN')).toEqual({ type: 'secret_text', name: 'TOKEN', redacted: true });
    expect(JSON.stringify(bindings)).not.toContain(SECRET);
    expect(allAuditText()).not.toContain(SECRET);
    expect(allAuditText()).toContain(`Added secret binding TOKEN to ${WORKER}`);
  });

  test('edits: a secret renamed without a value is inherited under its new name; clashes and unknown names are refused', async () => {
    const renamed = await admin.put(`${W}/bindings`, { type: 'secret_text', name: 'API_TOKEN', previousName: 'TOKEN' });
    expect(renamed.status).toBe(200);
    const sent = await lastSettingsSent();
    expect(sent.bindings).toContainEqual({ type: 'inherit', name: 'API_TOKEN', old_name: 'TOKEN' });
    expect(renamed.body.bindings.find((b: any) => b.name === 'API_TOKEN')).toEqual({ type: 'secret_text', name: 'API_TOKEN', redacted: true });
    expect(renamed.body.bindings.some((b: any) => b.name === 'TOKEN')).toBe(false);

    const rotated = await admin.put(`${W}/bindings`, { type: 'secret_text', name: 'API_TOKEN', previousName: 'API_TOKEN', text: SECRET_2 });
    expect(rotated.status).toBe(200);
    expect((await lastSettingsSent()).bindings).toContainEqual({ type: 'secret_text', name: 'API_TOKEN', text: SECRET_2 });
    expect(JSON.stringify(rotated.body)).not.toContain(SECRET_2);

    const moved = await admin.put(`${W}/bindings`, { type: 'queue', name: 'ORDERS', previousName: 'ORDERS', queueName: 'order-events-dlq' });
    expect(moved.status).toBe(200);
    expect(moved.body.bindings.find((b: any) => b.name === 'ORDERS')).toEqual({ type: 'queue', name: 'ORDERS', queue_name: 'order-events-dlq' });
    expect(h.audits('workers.binding.update').at(-1)!.summary).toBe(`Updated Queue binding ORDERS → order-events-dlq on ${WORKER} (Northwind Trading)`);

    const before = h.writes('/settings').length;
    expect((await admin.put(`${W}/bindings`, { type: 'ai', name: 'AI' })).status).toBe(409);
    expect((await admin.put(`${W}/bindings`, { type: 'plain_text', name: 'REGION', previousName: 'LIMITS', text: 'x' })).status).toBe(409);
    expect((await admin.put(`${W}/bindings`, { type: 'ai', name: 'AI2', previousName: 'NOPE' })).status).toBe(404);
    // A variable cannot become a secret without a value.
    expect((await admin.put(`${W}/bindings`, { type: 'secret_text', name: 'REGION', previousName: 'REGION' })).status).toBe(400);
    expect(h.writes('/settings').length).toBe(before);
  });

  test('bindings FlareHub cannot edit are shown, kept, and refused', async () => {
    const restore = h.override('GET', new RegExp(`/workers/scripts/${WORKER}/settings$`), () => h.cfOk({
      bindings: [{ type: 'wasm_module', name: 'WASM', part: 'module.wasm' }, { type: 'ai', name: 'AI' }],
    }));
    try {
      expect((await viewer.get(`${W}/settings`)).body.bindings[0]).toMatchObject({ type: 'wasm_module', name: 'WASM' });
      expect((await admin.put(`${W}/bindings`, { type: 'plain_text', name: 'WASM', previousName: 'WASM', text: 'x' })).status).toBe(409);
      expect((await admin.del(`${W}/bindings/WASM`)).status).toBe(409);
    } finally {
      restore();
    }
  });

  test("Cloudflare's refusal is passed through and audited", async () => {
    const res = await admin.put(`${W}/bindings`, { type: 'queue', name: 'GHOST', queueName: 'no-such-queue' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('does not exist');
    expect(h.audits('workers.binding.create').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 400 });
    expect((await bindingsOf()).some((b) => b.name === 'GHOST')).toBe(false);
  });

  test('removes a binding and keeps the others', async () => {
    const count = (await bindingsOf()).length;
    const res = await admin.del(`${W}/bindings/ORDERS`);
    expect(res.status).toBe(200);
    expect(res.body.bindings.length).toBe(count - 1);
    expect(res.body.bindings.some((b: any) => b.name === 'ORDERS')).toBe(false);
    expect((await lastSettingsSent()).bindings.every((b: any) => b.type === 'inherit')).toBe(true);
    expect(h.audits('workers.binding.delete').at(-1)!.summary).toBe(`Removed Queue binding ORDERS from ${WORKER} (Northwind Trading)`);
    expect((await admin.del(`${W}/bindings/ORDERS`)).status).toBe(404);
  });
});

describe('binding resources', () => {
  test("lists the account's resources for the pickers; an unreadable product does not fail the others", async () => {
    const res = await viewer.get(`${A}/workers-binding-resources`);
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.kv.items.map((ns: any) => ns.title)).toContain('storefront-sessions');
    expect(body.queues.items.map((q: any) => q.name)).toContain('order-events');
    expect(body.workers.items.map((w: any) => w.name)).toContain('storefront-api');
    expect(body.durableObjects.items.map((ns: any) => ns.className).sort()).toEqual(['CartSession', 'DeliveryLedger', 'RateLimiter']);
    for (const key of ['d1', 'r2', 'hyperdrive', 'vectorize', 'secrets']) expect(body[key].available, key).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/"(value|password|text)"/);

    h.override('GET', /\/vectorize\/v2\/indexes$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const partial = (await viewer.get(`${A}/workers-binding-resources`)).body;
    expect(partial.vectorize).toEqual({ available: false, message: expect.stringContaining('Authentication error') });
    expect(partial.kv.available).toBe(true);

    const empty = (await owner.get(`/api/accounts/${kite.id}/workers-binding-resources`)).body;
    expect(empty.workers).toEqual({ available: true, items: [] });
    expect(empty.durableObjects).toEqual({ available: true, items: [] });
  });
});

describe('account workers.dev subdomain', () => {
  const S = `${A}/workers-subdomain`;

  test('validates, refuses a subdomain another account holds, and changes it', async () => {
    expect((await viewer.get(S)).body).toEqual({ subdomain: 'northwind-trading' });
    const before = h.writes('/workers/subdomain').length;
    expect((await viewer.put(S, { subdomain: 'northwind-shop' })).status).toBe(403);
    expect((await operator.put(S, { subdomain: 'northwind-shop' })).status).toBe(403);
    const bad = await admin.put(S, { subdomain: '-bad-' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0].path).toBe('subdomain');
    expect((await admin.put(S, { subdomain: 'a'.repeat(64) })).status).toBe(400);
    expect(h.writes('/workers/subdomain').length).toBe(before);

    const taken = await admin.put(S, { subdomain: 'aurora-studio' });
    expect(taken.status).toBe(502);
    expect(taken.body.error).toContain('unavailable');
    expect(h.audits('workers.account_subdomain.update').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 409 });

    const changed = await admin.put(S, { subdomain: 'Northwind-Shop' });
    expect(changed.status).toBe(200);
    expect(changed.body).toEqual({ subdomain: 'northwind-shop' });
    expect(h.calls.at(-1)).toMatchObject({ method: 'PUT', path: `/accounts/${nw.id}/workers/subdomain`, body: { subdomain: 'northwind-shop' } });
    expect((await viewer.get(S)).body).toEqual({ subdomain: 'northwind-shop' });
    expect(h.audits('workers.account_subdomain.update').at(-1)).toMatchObject({
      status: 'ok', summary: 'Set the workers.dev subdomain of Northwind Trading to northwind-shop.workers.dev',
    });
  });

  test('an account without one registers its first subdomain', async () => {
    const K = `/api/accounts/${kite.id}/workers-subdomain`;
    expect((await owner.get(K)).body).toEqual({ subdomain: null });
    expect((await owner.put(K, { subdomain: 'kite-labs-demo' })).body).toEqual({ subdomain: 'kite-labs-demo' });
    expect((await owner.get(K)).body).toEqual({ subdomain: 'kite-labs-demo' });
  });
});

describe('Durable Objects', () => {
  const D = `${A}/durable-objects/namespaces`;

  test('lists namespaces with their class, Worker and storage backend', async () => {
    const res = await viewer.get(D);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, hasMore: false, totalCount: 3 });
    expect(res.body.namespaces).toContainEqual(expect.objectContaining({ name: 'storefront-api_CartSession', className: 'CartSession', scriptName: 'storefront-api', useSqlite: true }));
    expect(res.body.namespaces).toContainEqual(expect.objectContaining({ className: 'DeliveryLedger', useSqlite: false }));
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${nw.id}/workers/durable_objects/namespaces`, search: '?page=1&per_page=100' });
    expect((await owner.get(`/api/accounts/${kite.id}/durable-objects/namespaces`)).body.namespaces).toEqual([]);
    expect((await auroraAdmin.get(D)).status).toBe(404);
  });

  test('pages through the objects of a namespace with the cursor', async () => {
    const carts = (await viewer.get(D)).body.namespaces.find((ns: any) => ns.className === 'CartSession');
    const ids = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: any = await viewer.get(`${D}/${carts.id}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.status).toBe(200);
      for (const object of res.body.objects) {
        expect(object.id).toMatch(/^[0-9a-f]{64}$/);
        expect(typeof object.hasStoredData).toBe('boolean');
        ids.add(object.id);
      }
      cursor = res.body.cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(ids.size).toBe(2437);

    const first = await viewer.get(`${D}/${carts.id}/objects`);
    expect(first.body.objects.length).toBe(100);
    expect(first.body.cursor).toBeString();
    const before = h.calls.length;
    expect((await viewer.get(`${D}/${carts.id}/objects?limit=5`)).status).toBe(400);
    expect(h.calls.length).toBe(before);
    expect((await viewer.get(`${D}/0123456789abcdef0123456789abcdef/objects`)).status).toBe(404);
    const empty = (await viewer.get(D)).body.namespaces.find((ns: any) => ns.className === 'RateLimiter');
    expect((await viewer.get(`${D}/${empty.id}/objects`)).body).toEqual({ objects: [], cursor: null });
  });
});
