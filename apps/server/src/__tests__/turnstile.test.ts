import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Turnstile widgets against the demo's fake Cloudflare: Northwind (three widgets, an Enterprise zone) and Aurora
// (one widget, no Enterprise zone).
const h = await demoHarness('turnstile');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const base = (accountId: string) => `/api/accounts/${accountId}/turnstile`;

const owner = await h.owner('northwind', 'aurora');
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: string[] = [];

afterAll(async () => {
  for (const sitekey of created) await owner.del(`${base(northwind.id)}/widgets/${sitekey}`);
  h.cleanup();
});

const secrets = (body: unknown) => JSON.stringify(body).match(/0x4AAAAAAA[0-9a-f]{24}/g) ?? [];

describe('Turnstile widgets', () => {
  test('lists widgets without their secrets, newest first', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.widgets.map((widget: any) => widget.name)).toEqual(['Checkout fraud check', 'Newsletter signup', 'Storefront sign-in']);
    expect(res.body.widgets[0]).toMatchObject({ mode: 'non-interactive', clearanceLevel: 'jschallenge', ephemeralId: true, region: 'world', domains: ['northwind-shop.example'] });
    expect(secrets(res.body)).toEqual([]);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/challenges/widgets` });
    // The detail never carries the secret either, though Cloudflare's does.
    const detail = await viewer.get(`${base(northwind.id)}/widgets/${res.body.widgets[0].sitekey}`);
    expect(detail.body.widget.name).toBe('Checkout fraud check');
    expect(secrets(detail.body)).toEqual([]);
    expect((await viewer.get(`${base(northwind.id)}/widgets/0x4AAAAAAAmissing`)).status).toBe(404);
    // Another account's widgets are out of reach for an account-scoped user.
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('validates widgets before Cloudflare sees them', async () => {
    const before = h.writes('/challenges/widgets').length;
    const url = `${base(northwind.id)}/widgets`;
    expect((await viewer.post(url, { name: 'x', domains: ['northwind.example'], mode: 'managed' })).status).toBe(403);
    const bad = await operator.post(url, { name: '', domains: ['not a host', '203.0.113.9'], mode: 'loud' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'domains.0', 'mode']));
    const many = await operator.post(url, { name: 'x', domains: Array.from({ length: 11 }, (_, i) => `h${i}.example`), mode: 'managed' });
    expect(many.body.issues[0]).toMatchObject({ path: 'domains', code: 'too_big', maximum: 10 });
    expect((await operator.post(url, { name: 'x', domains: ['northwind.example'], mode: 'managed', surprise: 1 })).status).toBe(400);
    expect(h.writes('/challenges/widgets')).toHaveLength(before);
  });

  test('creates a widget and shows its secret once', async () => {
    const res = await operator.post(`${base(northwind.id)}/widgets`, {
      name: 'Partner portal', domains: ['Portal.Northwind.example', 'portal.northwind.example', '2001:db8::5'], mode: 'invisible', clearanceLevel: 'interactive',
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.widget).toMatchObject({ name: 'Partner portal', domains: ['portal.northwind.example', '2001:db8::5'], mode: 'invisible', clearanceLevel: 'interactive', region: 'world' });
    expect(res.body.secret).toMatch(/^0x4AAAAAAA/);
    created.push(res.body.widget.sitekey);
    expect(h.writes('/challenges/widgets').at(-1)).toMatchObject({
      method: 'POST', body: { name: 'Partner portal', domains: ['portal.northwind.example', '2001:db8::5'], mode: 'invisible', clearance_level: 'interactive', region: 'world' },
    });
    const audit = h.audits('turnstile.widget.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(audit.summary).not.toContain(res.body.secret);
  });

  test('Enterprise-only options are refused by Cloudflare where the account has no Enterprise zone', async () => {
    const refused = await owner.post(`${base(aurora.id)}/widgets`, { name: 'Branded', domains: ['aurora-studio.example'], mode: 'managed', offlabel: true });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('Enterprise');
    expect(h.audits('turnstile.widget.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('updates a widget, keeping options the change leaves out', async () => {
    const sitekey = created[0]!;
    const res = await operator.request('PUT', `${base(northwind.id)}/widgets/${sitekey}`, { name: 'Partner portal', domains: ['portal.northwind.example'], mode: 'managed' });
    expect(res.status).toBe(200);
    expect(res.body.widget).toMatchObject({ mode: 'managed', domains: ['portal.northwind.example'], clearanceLevel: 'interactive' });
    expect(h.writes('/challenges/widgets').at(-1)).toMatchObject({ method: 'PUT', body: { mode: 'managed', clearance_level: 'interactive', bot_fight_mode: false } });
    expect(h.audits('turnstile.widget.update').at(-1)!.summary).toContain('mode managed');
    // The region is fixed at creation.
    expect((await operator.request('PUT', `${base(northwind.id)}/widgets/${sitekey}`, { name: 'x', domains: ['a.example'], mode: 'managed', region: 'china' })).status).toBe(400);
  });

  test('secrets: reveal and rotate need write access, are audited and never cached', async () => {
    const sitekey = created[0]!;
    expect((await viewer.post(`${base(northwind.id)}/widgets/${sitekey}/secret`)).status).toBe(403);
    const shown = await operator.post(`${base(northwind.id)}/widgets/${sitekey}/secret`);
    expect(shown.status).toBe(200);
    expect(shown.headers.get('cache-control')).toBe('no-store');
    expect(h.audits('turnstile.secret.reveal').at(-1)).toMatchObject({ status: 'ok' });

    expect((await viewer.post(`${base(northwind.id)}/widgets/${sitekey}/rotate`, {})).status).toBe(403);
    const rotated = await operator.post(`${base(northwind.id)}/widgets/${sitekey}/rotate`, { invalidateImmediately: true });
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).toMatch(/^0x4AAAAAAA/);
    expect(rotated.body.secret).not.toBe(shown.body.secret);
    expect(h.writes('/rotate_secret').at(-1)).toMatchObject({ method: 'POST', body: { invalidate_immediately: true } });
    expect(h.audits('turnstile.secret.rotate').at(-1)!.summary).toContain('revoked now');
    expect((await operator.post(`${base(northwind.id)}/widgets/${sitekey}/rotate`, {})).status).toBe(200);
    expect(h.audits('turnstile.secret.rotate').at(-1)!.summary).toContain('valid for 2 hours');
  });

  test('deletes a widget', async () => {
    const sitekey = created.pop()!;
    expect((await viewer.del(`${base(northwind.id)}/widgets/${sitekey}`)).status).toBe(403);
    expect((await operator.del(`${base(northwind.id)}/widgets/${sitekey}`)).status).toBe(204);
    expect(h.audits('turnstile.widget.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.get(base(northwind.id))).body.widgets).toHaveLength(3);
    expect((await operator.del(`${base(northwind.id)}/widgets/${sitekey}`)).status).toBe(404);
  });
});
