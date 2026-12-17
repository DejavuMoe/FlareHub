import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Secrets Store against the demo's fake Cloudflare: Northwind (one store, five secrets), Aurora (one store, one secret)
// and Kite (no store).
const h = await demoHarness('secrets-store');
const { accountByKey } = await import('../demo/data');
const { fakeSecretValue, resetFakeSecretsStore } = await import('../demo/fake-secrets-store');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/secrets-store`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: string[] = [];
let storeId = '';
const secretsUrl = () => `${base(northwind.id)}/stores/${storeId}/secrets`;

afterAll(async () => {
  for (const id of created) await owner.del(`${secretsUrl()}/${id}`);
  // Kite Labs has no store in the demo; the one created here goes again.
  resetFakeSecretsStore(kite);
  h.cleanup();
});

const VALUE = 'sk_live_value-that-must-never-be-echoed';
const ROTATED = 'sk_live_rotated-value-never-echoed';

describe('Secrets Store', () => {
  test('lists stores and secrets, never values; Kite has no store', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const overview = await viewer.get(base(northwind.id));
    expect(overview.status).toBe(200);
    expect(overview.body).toMatchObject({ available: true, quota: { used: 5, limit: 100 } });
    expect(overview.body.stores).toHaveLength(1);
    expect(overview.body.stores[0].name).toBe('default_secrets_store');
    storeId = overview.body.stores[0].id;

    const res = await viewer.get(secretsUrl());
    expect(res.status).toBe(200);
    expect(res.body.secrets.map((secret: any) => secret.name)).toEqual(['OPENAI_API_KEY', 'ORDERS_DB_PASSWORD', 'PARTNER_WEBHOOK_SIGNING_KEY', 'SENDGRID_API_KEY', 'STRIPE_API_KEY']);
    expect(res.body.secrets[0]).toMatchObject({ scopes: ['ai_gateway', 'workers'], comment: 'Used through AI Gateway', status: 'active', storeId });
    expect(res.body.secrets.find((s: any) => s.name === 'SENDGRID_API_KEY').scopes).toBeNull();
    const stripe = fakeSecretValue(northwind, 'STRIPE_API_KEY')!;
    expect(JSON.stringify(res.body)).not.toContain(stripe);
    expect(JSON.stringify(res.body)).not.toMatch(/"value"/);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/secrets_store/stores/${storeId}/secrets` });

    expect((await viewer.get(`${base(northwind.id)}/stores/0123456789abcdef0123456789abcdef/secrets`)).status).toBe(404);
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
    expect((await owner.get(base(kite.id))).body).toEqual({ available: true, stores: [], quota: { used: 0, limit: 100 } });
  });

  test('an account Cloudflare refuses Secrets Store to answers "unavailable"', async () => {
    h.override('GET', /\/secrets_store\/stores$/, () => h.cfError(403, 10000, 'Secrets Store is not enabled for this account'), { once: true });
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, message: expect.stringContaining('not enabled') });
  });

  test('a store is created where there is none; Cloudflare allows one per account', async () => {
    expect((await owner.post(`${base(kite.id)}/stores`, { name: '' })).status).toBe(400);
    const res = await owner.post(`${base(kite.id)}/stores`, { name: 'kite_secrets' });
    expect(res.status).toBe(201);
    expect(res.body.store.name).toBe('kite_secrets');
    expect(h.audits('secrets_store.store.create').at(-1)).toMatchObject({ status: 'ok', summary: 'Created secrets store kite_secrets' });
    const second = await owner.post(`${base(kite.id)}/stores`, { name: 'another' });
    expect(second.status).toBe(502);
    expect(second.body.error).toContain('maximum');
  });

  test('validates secrets before Cloudflare sees them', async () => {
    const before = h.writes('/secrets_store').length;
    const secret = { name: 'NEW_KEY', value: VALUE, scopes: ['workers'] };
    expect((await viewer.post(secretsUrl(), secret)).status).toBe(403);
    expect((await operator.post(secretsUrl(), secret)).status).toBe(403);
    const bad = await admin.post(secretsUrl(), { name: '', value: '', scopes: ['email'] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'value', 'scopes.0']));
    expect((await admin.post(secretsUrl(), { ...secret, scopes: [] })).body.issues[0]).toMatchObject({ path: 'scopes', code: 'too_small' });
    const big = await admin.post(secretsUrl(), { ...secret, value: '界'.repeat(22_000) });
    expect(big.body.issues[0]).toMatchObject({ path: 'value', params: { key: 'tooBig' } });
    expect(JSON.stringify(bad.body)).not.toContain(VALUE);
    expect((await admin.request('PATCH', `${secretsUrl()}/x`, {})).body.issues[0]).toMatchObject({ params: { key: 'nothingToUpdate' } });
    expect(h.writes('/secrets_store')).toHaveLength(before);
  });

  test('creates a secret; its value reaches Cloudflare and nothing else', async () => {
    const res = await admin.post(secretsUrl(), { name: 'PAYMENTS_WEBHOOK_KEY', value: VALUE, scopes: ['workers', 'workers', 'ai_gateway'], comment: 'Webhook signing' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.secret).toMatchObject({ name: 'PAYMENTS_WEBHOOK_KEY', scopes: ['workers', 'ai_gateway'], comment: 'Webhook signing', status: 'active' });
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
    created.push(res.body.secret.id);
    expect(h.writes('/secrets').at(-1)).toMatchObject({ method: 'POST', body: [{ name: 'PAYMENTS_WEBHOOK_KEY', value: VALUE, scopes: ['workers', 'ai_gateway'], comment: 'Webhook signing' }] });
    expect(fakeSecretValue(northwind, 'PAYMENTS_WEBHOOK_KEY')).toBe(VALUE);
    const audit = h.audits('secrets_store.secret.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', summary: 'Created secret PAYMENTS_WEBHOOK_KEY for workers, ai_gateway' });
    expect(audit.summary).not.toContain(VALUE);

    // A refusal that quotes the request back must not leak the value.
    h.override('POST', /\/secrets$/, () => h.cfError(400, 1099, `rejected secret value ${VALUE}`), { once: true });
    const echoed = await admin.post(secretsUrl(), { name: 'ECHO', value: VALUE, scopes: ['workers'] });
    expect(echoed.status).toBe(502);
    expect(JSON.stringify(echoed.body)).not.toContain(VALUE);
    expect(h.audits('secrets_store.secret.create').at(-1)).toMatchObject({ status: 'error' });
    expect(h.audits('secrets_store.secret.create').at(-1)!.summary).not.toContain(VALUE);
    const duplicate = await admin.post(secretsUrl(), { name: 'PAYMENTS_WEBHOOK_KEY', value: 'other-value', scopes: ['workers'] });
    expect(duplicate.status).toBe(502);
    expect(duplicate.body.error).toContain('already exists');
  });

  test('edits the comment and scopes, and rotates the value in place', async () => {
    const id = created[0]!;
    expect((await viewer.request('PATCH', `${secretsUrl()}/${id}`, { comment: 'x' })).status).toBe(403);
    const edited = await admin.request('PATCH', `${secretsUrl()}/${id}`, { comment: '', scopes: ['workers'] });
    expect(edited.status).toBe(200);
    expect(edited.body.secret).toMatchObject({ comment: null, scopes: ['workers'] });
    expect(h.writes('/secrets/').at(-1)).toMatchObject({ method: 'PATCH', body: { comment: '', scopes: ['workers'] } });
    expect(h.audits('secrets_store.secret.update').at(-1)!.summary).toBe('Secret PAYMENTS_WEBHOOK_KEY: comment cleared; scopes workers, ai_gateway → workers');

    expect((await viewer.post(`${secretsUrl()}/${id}/rotate`, { value: ROTATED })).status).toBe(403);
    expect((await admin.post(`${secretsUrl()}/${id}/rotate`, { value: '' })).status).toBe(400);
    const rotated = await admin.post(`${secretsUrl()}/${id}/rotate`, { value: ROTATED });
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(rotated.body)).not.toContain(ROTATED);
    expect(h.writes('/secrets/').at(-1)).toMatchObject({ method: 'PATCH', body: { value: ROTATED } });
    expect(fakeSecretValue(northwind, 'PAYMENTS_WEBHOOK_KEY')).toBe(ROTATED);
    const audit = h.audits('secrets_store.secret.rotate').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', summary: 'Replaced the value of secret PAYMENTS_WEBHOOK_KEY' });
    expect(audit.summary).not.toContain(ROTATED);
  });

  test('copies a secret under a new name, value included', async () => {
    const id = created[0]!;
    const copy = await admin.post(`${secretsUrl()}/${id}/copy`, { name: 'PAYMENTS_WEBHOOK_KEY_NEXT', scopes: ['workers'] });
    expect(copy.status).toBe(201);
    expect(copy.body.secret).toMatchObject({ name: 'PAYMENTS_WEBHOOK_KEY_NEXT', scopes: ['workers'] });
    created.push(copy.body.secret.id);
    expect(h.writes('/duplicate').at(-1)).toMatchObject({ method: 'POST', body: { name: 'PAYMENTS_WEBHOOK_KEY_NEXT', scopes: ['workers'] } });
    expect(fakeSecretValue(northwind, 'PAYMENTS_WEBHOOK_KEY_NEXT')).toBe(ROTATED);
    expect(h.audits('secrets_store.secret.duplicate').at(-1)!.summary).toBe('Copied secret PAYMENTS_WEBHOOK_KEY to PAYMENTS_WEBHOOK_KEY_NEXT');
  });

  test('deletes a secret', async () => {
    const id = created.pop()!;
    expect((await viewer.del(`${secretsUrl()}/${id}`)).status).toBe(403);
    expect((await admin.del(`${secretsUrl()}/${id}`)).status).toBe(204);
    expect(h.audits('secrets_store.secret.delete').at(-1)!.summary).toContain('PAYMENTS_WEBHOOK_KEY_NEXT');
    expect((await admin.del(`${secretsUrl()}/${id}`)).status).toBe(404);
    expect((await viewer.get(base(northwind.id))).body.quota).toEqual({ used: 6, limit: 100 });
  });
});
