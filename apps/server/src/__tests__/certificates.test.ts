import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Edge certificates against the demo's fake Cloudflare: Northwind's Business shop (one active and one pending
// advanced pack, quota 10) and its Free labs zone (no Advanced Certificate Manager).
const h = await demoHarness('certificates');
const { zoneByName } = await import('../demo/data');
const shop = zoneByName('northwind-shop.example');
const labs = zoneByName('northwind-labs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/certificates`;
const packWrites = () => h.writes('/ssl/certificate_packs');

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: shop.id });
const stranger = h.anonymous();
let ordered = '';

afterAll(() => h.cleanup());

describe('edge certificates', () => {
  test('lists packs with the primary certificate and the last expiry', async () => {
    expect((await stranger.get(base(shop.id))).status).toBe(401);
    const res = await viewer.get(base(shop.id));
    expect(res.status).toBe(200);
    expect(res.body.zone).toMatchObject({ name: shop.name });
    const universal = res.body.packs.find((pack: any) => pack.type === 'universal');
    expect(universal).toMatchObject({ hosts: [shop.name, `*.${shop.name}`], status: 'active', certificateAuthority: 'lets_encrypt', deletable: false });
    expect(universal.issuer).toBeTruthy();
    expect(universal.expiresOn).toBeTruthy();
    expect(res.body.packs.filter((pack: any) => pack.type === 'advanced')).toHaveLength(2);
    expect(h.calls.filter((call) => call.path.endsWith('/ssl/certificate_packs')).at(-1)!.search).toContain('status=all');
    expect(res.body.quota).toEqual({ allocated: 10, used: 2 });

    // A token that cannot read the quota still gets the list.
    h.override('GET', /\/ssl\/certificate_packs\/quota$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const blind = await viewer.get(base(shop.id));
    expect(blind.status).toBe(200);
    expect(blind.body.quota).toBeNull();
    expect(blind.body.packs.length).toBe(res.body.packs.length);
  });

  test('a zone outside the viewer scope does not exist for the viewer', async () => {
    expect((await viewer.get(base(labs.id))).status).toBe(404);
  });

  test('refuses orders from read-only users and orders that Cloudflare would reject', async () => {
    const before = packWrites().length;
    expect((await viewer.post(`${base(shop.id)}/packs`, { hosts: [shop.name] })).status).toBe(403);
    expect((await owner.post(`${base(shop.id)}/packs`, { hosts: [] })).status).toBe(400);
    expect((await owner.post(`${base(shop.id)}/packs`, { hosts: [shop.name, 'www.other.org'] })).status).toBe(400);
    expect((await owner.post(`${base(shop.id)}/packs`, { hosts: [`www.${shop.name}`] })).status).toBe(400);
    expect((await owner.post(`${base(shop.id)}/packs`, { hosts: [shop.name], certificateAuthority: 'lets_encrypt', validityDays: 365 })).status).toBe(400);
    expect((await owner.post(`${base(shop.id)}/packs`, { hosts: [shop.name], surprise: true })).status).toBe(400);
    expect(packWrites()).toHaveLength(before);
  });

  test('orders an advanced certificate and returns its validation records', async () => {
    const res = await owner.post(`${base(shop.id)}/packs`, { hosts: [shop.name.toUpperCase(), `*.API.${shop.name}`, shop.name], validationMethod: 'txt' });
    expect(res.status).toBe(201);
    expect(res.body.pack).toMatchObject({
      type: 'advanced', status: 'pending_validation', hosts: [shop.name, `*.api.${shop.name}`], deletable: true,
      validationRecords: expect.arrayContaining([expect.objectContaining({ txtName: `_acme-challenge.${shop.name}` })]),
    });
    ordered = res.body.pack.id;
    expect(packWrites().at(-1)).toMatchObject({
      method: 'POST', path: `/zones/${shop.id}/ssl/certificate_packs/order`,
      body: { type: 'advanced', hosts: [shop.name, `*.api.${shop.name}`], certificate_authority: 'google', validation_method: 'txt', validity_days: 90, cloudflare_branding: false },
    });
    expect(h.audits('certificate.order').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.get(base(shop.id))).body.quota).toEqual({ allocated: 10, used: 3 });
  });

  test('Cloudflare refusals come back as errors and are audited', async () => {
    const refused = await owner.post(`${base(labs.id)}/packs`, { hosts: [labs.name] });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toContain('Advanced Certificate Manager');
    expect(h.audits('certificate.order').at(-1)).toMatchObject({ status: 'error' });
  });

  test('restarts validation of a pack', async () => {
    expect((await viewer.post(`${base(shop.id)}/packs/${ordered}/revalidate`)).status).toBe(403);
    const res = await owner.post(`${base(shop.id)}/packs/${ordered}/revalidate`);
    expect(res.status).toBe(200);
    expect(packWrites().at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${shop.id}/ssl/certificate_packs/${ordered}` });
    expect(h.audits('certificate.revalidate').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.post(`${base(shop.id)}/packs/missing/revalidate`)).body).toMatchObject({ cfStatus: 404 });
    expect(h.audits('certificate.revalidate').at(-1)).toMatchObject({ status: 'error' });
  });

  test('deletes an ordered pack only after confirmation, and never the Universal one', async () => {
    const list = (await owner.get(base(shop.id))).body.packs;
    const universal = list.find((pack: any) => pack.type === 'universal').id;
    const before = packWrites().length;
    expect((await viewer.del(`${base(shop.id)}/packs/${ordered}?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base(shop.id)}/packs/${universal}?confirm=true`)).status).toBe(400);
    const unconfirmed = await owner.del(`${base(shop.id)}/packs/${ordered}`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hosts: [shop.name, `*.api.${shop.name}`] });
    expect(packWrites()).toHaveLength(before);

    expect((await owner.del(`${base(shop.id)}/packs/${ordered}?confirm=true`)).status).toBe(200);
    expect(h.audits('certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.get(base(shop.id))).body.packs).toHaveLength(list.length - 1);
  });
});
