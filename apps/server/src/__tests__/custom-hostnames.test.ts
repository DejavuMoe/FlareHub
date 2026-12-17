import { afterAll, describe, expect, test } from 'bun:test';
import { customHostnamePhase } from '@flarehub/shared';
import { demoHarness } from './harness';

// Custom hostnames against the demo's fake Cloudflare: Northwind's main zone (Enterprise) serves four SaaS customers
// (two active, one pending that becomes active as it is read, one whose validation timed out) behind a fallback
// origin; northwind-shop.example (Business) is SaaS-enabled but empty; Aurora's zones are not enabled for SaaS.
const h = await demoHarness('custom-hostnames');
const { zoneByName } = await import('../demo/data');
const { resetDemoCustomHostnames } = await import('../demo/fake-custom-hostnames');
const zone = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const aurora = zoneByName('aurora-studio.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/custom-hostnames`;

const owner = await h.owner('northwind', 'aurora');
const operator = await h.user('operator', { zone: zone.id });
const viewer = await h.user('viewer', { zone: zone.id });

afterAll(() => {
  for (const id of [zone.id, shop.id, aurora.id]) resetDemoCustomHostnames(id);
  h.cleanup();
});

const writes = () => h.writes('/custom_hostnames');

describe('Custom hostnames', () => {
  test('lists hostnames with their status, validation and quota; searches and pages through Cloudflare', async () => {
    expect((await h.anonymous().get(base(zone.id))).status).toBe(401);
    const res = await viewer.get(base(zone.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, page: 1, perPage: 20, total: 4, totalPages: 1, quota: { allocated: 5000, used: 4 } });
    const byName = Object.fromEntries(res.body.hostnames.map((item: any) => [item.hostname, item]));
    expect(customHostnamePhase(byName['shop.acme-retail.example'])).toBe('active');
    expect(byName['shop.acme-retail.example']).toMatchObject({ ssl: { method: 'txt', certificateAuthority: 'google', minTlsVersion: '1.2', issuer: 'Google Trust Services' }, customMetadata: { customer_id: 'acme-1042' } });
    expect(byName['portal.globex.example']).toMatchObject({ customOriginServer: 'eu-origin.northwind.example', customOriginSni: 'eu-origin.northwind.example' });
    const pending = byName['app.initech.example'];
    expect(customHostnamePhase(pending)).toBe('pending');
    expect(pending.ownershipVerification).toMatchObject({ name: '_cf-custom-hostname.app.initech.example', value: expect.any(String) });
    expect(pending.ssl.validationRecords[0]).toMatchObject({ txtName: '_acme-challenge.app.initech.example', txtValue: expect.any(String) });
    const failed = byName['checkout.umbrella.example'];
    expect(customHostnamePhase(failed)).toBe('failed');
    expect(failed.ssl.validationErrors[0]).toContain('validation token');
    expect(failed.verificationErrors).toEqual(['custom hostname does not CNAME to this zone.']);

    const search = await viewer.get(`${base(zone.id)}?q=globex&page=1`);
    expect(search.body.hostnames.map((item: any) => item.hostname)).toEqual(['portal.globex.example']);
    expect(h.calls.filter((call) => call.path.endsWith('/custom_hostnames')).at(-1)!.search).toContain('hostname.contain=globex');
    expect((await viewer.get(`${base(zone.id)}?page=0`)).status).toBe(400);
  });

  test('a zone without Cloudflare for SaaS reads as unavailable, with the reason', async () => {
    const res = await owner.get(base(aurora.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.reason).toContain('not enabled');
    // A zone-scoped user cannot see another account's zone at all.
    expect((await viewer.get(base(aurora.id))).status).toBe(404);
  });

  test('validates a new hostname before Cloudflare sees it', async () => {
    const before = writes().length;
    const url = base(zone.id);
    expect((await viewer.post(url, { hostname: 'x.customer.example', ssl: { method: 'txt' } })).status).toBe(403);
    const bad = await operator.post(url, { hostname: 'not a host', ssl: { method: 'dns', minTlsVersion: '1.4' }, customOriginServer: '-bad-' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['hostname', 'ssl.method', 'ssl.minTlsVersion', 'customOriginServer']));
    expect((await operator.post(url, { hostname: 'x.customer.example', ssl: { method: 'txt' }, surprise: true })).status).toBe(400);
    expect((await operator.post(url, { hostname: 'x.customer.example', ssl: { method: 'txt', ciphers: ['not a cipher'] } })).status).toBe(400);
    expect(writes()).toHaveLength(before);
  });

  let createdId = '';

  test('adds a hostname for a SaaS customer and follows it until the certificate is issued', async () => {
    const res = await operator.post(base(zone.id), {
      hostname: 'App.NewCustomer.example.', ssl: { method: 'txt', certificateAuthority: 'lets_encrypt', minTlsVersion: '1.2' },
    });
    expect(res.status).toBe(201);
    const created = res.body.hostname;
    createdId = created.id;
    expect(created).toMatchObject({ hostname: 'app.newcustomer.example', status: 'pending', ssl: { status: 'pending_validation', method: 'txt', certificateAuthority: 'lets_encrypt' } });
    expect(created.ownershipVerification.name).toBe('_cf-custom-hostname.app.newcustomer.example');
    expect(writes().at(-1)).toMatchObject({
      method: 'POST', body: { hostname: 'app.newcustomer.example', ssl: { method: 'txt', type: 'dv', certificate_authority: 'lets_encrypt', settings: { min_tls_version: '1.2' } } },
    });
    const audit = h.audits('custom_hostname.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `zone:${zone.id}` });
    expect(audit.summary).toContain('app.newcustomer.example');

    // What the detail view polls while the hostname is pending.
    const seen: string[] = [];
    let hostname = created;
    for (let i = 0; i < 8 && customHostnamePhase(hostname) !== 'active'; i++) {
      hostname = (await viewer.get(`${base(zone.id)}/${createdId}`)).body.hostname;
      seen.push(hostname.ssl.status);
    }
    expect(seen).toEqual(expect.arrayContaining(['pending_validation', 'pending_issuance', 'pending_deployment', 'active']));
    expect(hostname).toMatchObject({ status: 'active', ownershipVerification: null, ssl: { status: 'active', issuer: "Let's Encrypt", validationRecords: [] } });

    const duplicate = await operator.post(base(zone.id), { hostname: 'app.newcustomer.example', ssl: { method: 'http' } });
    expect(duplicate.status).toBe(502);
    expect(duplicate.body.error).toContain('Duplicate custom hostname');
  });

  test('re-validation repeats the validation method; Cloudflare checks the records again', async () => {
    const list = (await viewer.get(base(zone.id))).body.hostnames;
    const failed = list.find((item: any) => item.hostname === 'checkout.umbrella.example');
    expect((await viewer.post(`${base(zone.id)}/${failed.id}/revalidate`)).status).toBe(403);
    const res = await operator.post(`${base(zone.id)}/${failed.id}/revalidate`);
    expect(res.status).toBe(200);
    expect(res.body.hostname.ssl.status).toBe('pending_validation');
    expect(writes().at(-1)).toMatchObject({ method: 'PATCH', body: { ssl: { method: 'http', type: 'dv' } } });
    expect(h.audits('custom_hostname.revalidate').at(-1)!.summary).toContain('checkout.umbrella.example');
  });

  test('edits the custom origin and TLS settings, keeping what the change leaves out', async () => {
    const url = `${base(zone.id)}/${createdId}`;
    expect((await operator.patch(url, {})).status).toBe(400);
    const res = await operator.patch(url, { customOriginServer: 'eu-origin.northwind.example', customOriginSni: ':request_host_header:' });
    expect(res.status).toBe(200);
    expect(res.body.hostname).toMatchObject({ customOriginServer: 'eu-origin.northwind.example', customOriginSni: ':request_host_header:' });
    expect(h.audits('custom_hostname.update').at(-1)!.summary).toContain('origin eu-origin.northwind.example');

    const tls = await operator.patch(url, { ssl: { method: 'txt', minTlsVersion: '1.3' } });
    expect(tls.body.hostname.ssl).toMatchObject({ minTlsVersion: '1.3', certificateAuthority: 'lets_encrypt', status: 'active' });
    expect(writes().at(-1)).toMatchObject({ method: 'PATCH', body: { ssl: { method: 'txt', type: 'dv', certificate_authority: 'lets_encrypt', settings: { min_tls_version: '1.3' } } } });

    // An origin outside the zone is Cloudflare's refusal, passed on.
    const foreign = await operator.patch(url, { customOriginServer: 'origin.elsewhere.example' });
    expect(foreign.status).toBe(502);
    expect(foreign.body.error).toContain('custom_origin_server');
    const cleared = await operator.patch(url, { customOriginServer: null });
    expect(cleared.body.hostname.customOriginServer).toBeNull();
    expect(writes().at(-1)!.body).toEqual({ custom_origin_server: '' });
  });

  test('custom metadata is refused below Enterprise', async () => {
    const res = await owner.post(base(shop.id), { hostname: 'shop.customer.example', ssl: { method: 'http' }, customMetadata: { tier: 'gold' } });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('Enterprise');
    expect(h.audits('custom_hostname.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('fallback origin: read, replace and remove', async () => {
    const url = `${base(zone.id)}/fallback-origin`;
    expect((await viewer.get(url)).body.fallbackOrigin).toMatchObject({ origin: 'saas-fallback.northwind.example', status: 'active' });
    expect((await viewer.put(url, { origin: 'saas.northwind.example' })).status).toBe(403);
    expect((await operator.put(url, { origin: 'not a host' })).status).toBe(400);
    const foreign = await operator.put(url, { origin: 'saas.elsewhere.example' });
    expect(foreign.status).toBe(502);
    const set = await operator.put(url, { origin: 'saas.northwind.example' });
    expect(set.body.fallbackOrigin).toMatchObject({ origin: 'saas.northwind.example', status: 'pending_deployment' });
    expect(h.audits('custom_hostname.fallback_origin.set').at(-1)!.summary).toContain('saas-fallback.northwind.example → saas.northwind.example');
    expect((await operator.del(url)).status).toBe(204);
    expect((await viewer.get(url)).body.fallbackOrigin).toBeNull();
    expect((await operator.del(url)).status).toBe(404);
  });

  test('deletes a hostname', async () => {
    const url = `${base(zone.id)}/${createdId}`;
    expect((await viewer.del(url)).status).toBe(403);
    expect((await operator.del(url)).status).toBe(204);
    expect(h.audits('custom_hostname.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await operator.get(url)).status).toBe(404);
    expect((await viewer.get(base(zone.id))).body.total).toBe(4);
  });
});
