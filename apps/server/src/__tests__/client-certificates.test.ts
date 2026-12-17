import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// mTLS client certificates against the demo's fake Cloudflare: Northwind's Enterprise zone holds two active
// certificates and a revoked one, and asks for them on two hostnames.
const h = await demoHarness('mtls');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const zone = zoneByName('northwind.example');
const base = `/api/zones/${zone.id}/client-certificates`;
const writes = () => h.writes('');

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: zone.id });
const stranger = h.anonymous();
const seeded: Array<{ id: string; commonName: string; status: string }> = [];
/** Calls the fake directly, as Cloudflare answers it (not recorded in `h.calls`). */
const upstream = async (path: string, method = 'GET', body?: unknown) => {
  const response = await dispatch(`https://api.cloudflare.com/client/v4/zones/${zone.id}${path}`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await response.json()) as { result: any }).result;
};
// The fake's state outlives this file (Bun shares modules across test files): put back what the tests change.
const originalHostnames: string[] = (await upstream('/certificate_authorities/hostname_associations')).hostnames ?? [];
const originalStatus = new Map<string, string>((await upstream('/client_certificates?status=all')).map((cert: any) => [cert.id, cert.status]));

afterAll(async () => {
  await upstream('/certificate_authorities/hostname_associations', 'PUT', { hostnames: originalHostnames });
  for (const cert of await upstream('/client_certificates?status=all')) {
    const was = originalStatus.get(cert.id);
    // Cloudflare cannot delete a client certificate: revoking is how the ones issued here go away.
    if (!was && cert.status === 'active') await upstream(`/client_certificates/${cert.id}`, 'DELETE');
    if (was === 'active' && cert.status === 'pending_revocation') await upstream(`/client_certificates/${cert.id}`, 'PATCH', { reactivate: true });
  }
  h.cleanup();
});

describe('mTLS client certificates', () => {
  test('lists certificates of every status by default, and filters on request', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.hostnames).toEqual([`api.${zone.name}`, `partners.${zone.name}`]);
    seeded.push(...res.body.certificates);
    expect(seeded.length).toBeGreaterThanOrEqual(2);
    expect(seeded.filter((cert) => cert.status === 'active').length).toBeGreaterThan(0);
    expect(seeded.filter((cert) => cert.status === 'revoked').length).toBeGreaterThan(0);
    expect(res.body.certificates[0].pem).toContain('BEGIN CERTIFICATE');
    expect(h.calls.find((call) => call.path.endsWith('/client_certificates'))?.search).toContain('status=all');
    const revoked = seeded.filter((cert) => cert.status === 'revoked').map((cert) => cert.id);
    expect((await viewer.get(`${base}?status=revoked`)).body.certificates.map((cert: any) => cert.id)).toEqual(revoked);
    // Anything else falls back to every status.
    expect((await viewer.get(`${base}?status=bogus`)).body.certificates).toHaveLength(seeded.length);
  });

  test('issues with a key made here (returned once) or with the caller\'s own CSR', async () => {
    const before = writes().length;
    expect((await viewer.post(base, { commonName: 'device-7', validityDays: 365 })).status).toBe(403);
    expect((await owner.post(base, { commonName: 'device-7', validityDays: 0 })).status).toBe(400);
    expect((await owner.post(base, { commonName: 'device-7', validityDays: 5476 })).status).toBe(400);
    expect((await owner.post(base, { commonName: 'device-7', csr: '-----BEGIN CERTIFICATE REQUEST-----', validityDays: 365 })).status).toBe(400);
    expect((await owner.post(base, { csr: 'not a csr', validityDays: 365 })).status).toBe(400);
    expect(writes()).toHaveLength(before);

    const res = await owner.post(base, { commonName: 'device-7', keyType: 'ecc', validityDays: 730 });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.privateKey).toContain('BEGIN PRIVATE KEY');
    // The fake's managed CA reads the common name out of the CSR, as Cloudflare does.
    expect(res.body.certificate).toMatchObject({ commonName: 'device-7', status: 'active', validityDays: 730 });
    expect(res.body.certificate.pem).toContain('BEGIN CERTIFICATE');
    const sent = writes().at(-1)!;
    expect(sent).toMatchObject({ method: 'POST', path: `/zones/${zone.id}/client_certificates`, body: { validity_days: 730 } });
    expect(sent.body.csr).toContain('BEGIN CERTIFICATE REQUEST');
    // The common name is in the CSR, the key is not anywhere but in the response.
    expect(Buffer.from(sent.body.csr.replace(/-----[^-]+-----|\s/g, ''), 'base64').toString('latin1')).toContain('device-7');
    expect(JSON.stringify(sent.body)).not.toContain('PRIVATE KEY');
    const row = h.audits('client_certificate.create').at(-1)!;
    expect(row).toMatchObject({ status: 'ok' });
    expect(row.summary).toContain('device-7');
    expect(row.summary).not.toContain('PRIVATE');
    expect((await viewer.get(base)).body.certificates.some((cert: any) => cert.id === res.body.certificate.id)).toBe(true);

    const own = await owner.post(base, { csr: '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----', validityDays: 90 });
    expect(own.status).toBe(201);
    expect(own.body.privateKey).toBeNull();
    expect(writes().at(-1)!.body).toMatchObject({ csr: expect.stringContaining('MIIB'), validity_days: 90 });
  });

  test('revokes after confirmation, and can undo a revocation still in progress', async () => {
    const target = seeded.find((cert) => cert.status === 'active')!;
    const before = writes().length;
    expect((await viewer.del(`${base}/${target.id}?confirm=true`)).status).toBe(403);
    const unconfirmed = await owner.del(`${base}/${target.id}`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, commonName: target.commonName });
    expect(writes()).toHaveLength(before);
    expect((await owner.del(`${base}/${target.id}?confirm=true`)).body.certificate.status).toBe('pending_revocation');
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: `/zones/${zone.id}/client_certificates/${target.id}` });
    expect((await viewer.post(`${base}/${target.id}/reactivate`, {})).status).toBe(403);
    expect((await owner.post(`${base}/${target.id}/reactivate`, {})).body.certificate.status).toBe('active');
    expect(writes().at(-1)).toMatchObject({ method: 'PATCH', body: { reactivate: true } });
    expect(h.audits('client_certificate.revoke')[0]!.summary).toContain(target.commonName);
    expect(h.audits('client_certificate.reactivate').at(-1)).toMatchObject({ status: 'ok' });

    // Cloudflare refuses to reactivate a certificate that is not being revoked; the refusal is audited.
    const refused = await owner.post(`${base}/${target.id}/reactivate`, {});
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(h.audits('client_certificate.reactivate').at(-1)).toMatchObject({ status: 'error' });
  });

  test('hostnames: only the zone\'s, and taking one away needs confirmation', async () => {
    const put = (list: string[], confirm = false) => owner.put(`${base}/hostnames${confirm ? '?confirm=true' : ''}`, { hostnames: list });
    const api = `api.${zone.name}`;
    const partners = `partners.${zone.name}`;
    const www = `www.${zone.name}`;
    const before = writes().length;
    expect((await viewer.put(`${base}/hostnames`, { hostnames: [api, partners, www] })).status).toBe(403);
    expect((await put([api, 'www.beta.org'])).body).toMatchObject({ code: 'hostname_foreign', hostnames: ['www.beta.org'] });
    expect((await put([api, api])).status).toBe(400);
    expect(writes()).toHaveLength(before);

    const added = await put([api, partners, www.toUpperCase()]);
    expect(added.body).toEqual({ hostnames: [api, partners, www] });
    expect(writes().at(-1)).toMatchObject({ method: 'PUT', path: `/zones/${zone.id}/certificate_authorities/hostname_associations`, body: { hostnames: [api, partners, www] } });
    expect(h.audits('client_certificate.hostnames').at(-1)!.summary).toBe(`mTLS hostnames: added ${www}`);

    const writesBefore = writes().length;
    const removing = await put([www]);
    expect(removing.status).toBe(409);
    expect(removing.body).toMatchObject({ requiresConfirmation: true, removed: [api, partners] });
    expect(writes()).toHaveLength(writesBefore);
    expect((await viewer.get(base)).body.hostnames).toEqual([api, partners, www]);

    expect((await put([], true)).body).toEqual({ hostnames: [] });
    expect(writes().at(-1)!.body).toEqual({ hostnames: [] });
    expect(h.audits('client_certificate.hostnames').at(-1)!.summary).toBe(`mTLS hostnames: removed ${api}, ${partners}, ${www}`);
    expect((await viewer.get(base)).body.hostnames).toEqual([]);
  });
});
