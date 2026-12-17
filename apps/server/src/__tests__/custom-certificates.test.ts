import { afterAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { demoHarness } from './harness';

// Custom certificates against the demo's fake Cloudflare: Northwind's Enterprise zone holds two (one served through
// a Keyless SSL server), its Business shop none yet, and its Free labs zone cannot hold any.
const h = await demoHarness('customcert');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { selfSignedCertificate } = await import('../demo/self-signed');
const { inspectCertificatePair } = await import('../lib/certificate-pem');
const zone = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const labs = zoneByName('northwind-labs.example');
const base = `/api/zones/${zone.id}/custom-certificates`;
const certWrites = () => h.writes('/custom_certificates');
const pair = selfSignedCertificate([zone.name, `*.${zone.name}`]);

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: zone.id });
const stranger = h.anonymous();
/** The certificate uploaded here; the seeded ones are never replaced or deleted. */
let uploaded = '';
/** Calls the fake directly, as Cloudflare answers it (not recorded in `h.calls`). */
const upstream = async (path: string, method = 'GET', body?: unknown) => {
  const response = await dispatch(`https://api.cloudflare.com/client/v4/zones/${zone.id}${path}`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await response.json()) as { result: any }).result;
};
// The fake's state outlives this file (Bun shares modules across test files): put back what the tests change.
const seeded: Array<{ id: string; priority: number }> = (await upstream('/custom_certificates')).map((cert: any) => ({ id: cert.id, priority: cert.priority }));

afterAll(async () => {
  for (const cert of await upstream('/custom_certificates')) {
    if (!seeded.some((item) => item.id === cert.id)) await upstream(`/custom_certificates/${cert.id}`, 'DELETE');
  }
  await upstream('/custom_certificates/prioritize', 'PUT', { certificates: seeded });
  h.cleanup();
});

describe('certificate checks before upload', () => {
  const alpha = selfSignedCertificate(['alpha.com', '*.alpha.com']);
  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (err: any) {
      return { code: err.details?.code, field: err.details?.field };
    }
    return null;
  };

  test('a matching, current pair for the zone passes and reports what it covers', () => {
    const inspected = inspectCertificatePair(alpha.certificate, alpha.privateKey, { zoneName: 'Alpha.com' });
    expect(inspected.hosts).toEqual(['alpha.com', '*.alpha.com']);
    expect(inspected.issuer).toBe('alpha.com');
    expect(Date.parse(inspected.expiresOn)).toBeGreaterThan(Date.now());
  });

  test('each problem names its code and the field at fault', () => {
    const other = selfSignedCertificate(['alpha.com']);
    const expired = selfSignedCertificate(['alpha.com'], { notBefore: new Date('2020-01-01T00:00:00Z'), notAfter: new Date('2021-01-01T00:00:00Z') });
    const foreign = selfSignedCertificate(['other.org']);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }) as string;
    expect(refusal(() => inspectCertificatePair('not a certificate', alpha.privateKey))).toEqual({ code: 'certificate_invalid', field: 'certificate' });
    expect(refusal(() => inspectCertificatePair(alpha.certificate, 'not a key'))).toEqual({ code: 'private_key_invalid', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(alpha.certificate, encrypted))).toEqual({ code: 'private_key_encrypted', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(alpha.certificate, other.privateKey))).toEqual({ code: 'key_mismatch', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(expired.certificate, expired.privateKey))).toEqual({ code: 'certificate_expired', field: 'certificate' });
    expect(refusal(() => inspectCertificatePair(foreign.certificate, foreign.privateKey, { zoneName: 'alpha.com' }))).toEqual({ code: 'certificate_foreign', field: 'certificate' });
    // Without a zone, any hostname will do (certificates presented to origins).
    expect(refusal(() => inspectCertificatePair(foreign.certificate, foreign.privateKey))).toBeNull();
  });

  test('a bundle is read by its leaf, the first certificate', () => {
    const intermediate = selfSignedCertificate(['Demo Intermediate']);
    expect(inspectCertificatePair(alpha.certificate + intermediate.certificate, alpha.privateKey, { zoneName: 'alpha.com' }).hosts)
      .toEqual(['alpha.com', '*.alpha.com']);
  });
});

describe('custom certificates', () => {
  test('lists in the order Cloudflare uses them, with the allowance and the Keyless SSL servers', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, quota: 10 });
    const priorities = res.body.certificates.map((cert: any) => cert.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => a - b));
    expect(res.body.certificates.length).toBeGreaterThanOrEqual(2);
    expect(res.body.certificates.map((cert: any) => cert.id)).toEqual([...seeded].sort((a, b) => a.priority - b.priority).map((cert) => cert.id));
    expect(res.body.certificates[0]).toMatchObject({ hosts: [zone.name, `*.${zone.name}`], bundleMethod: 'ubiquitous', status: 'active' });
    expect(Date.parse(res.body.certificates[0].expiresOn)).toBeGreaterThan(Date.now());
    expect(res.body.certificates.some((cert: any) => cert.keylessServer)).toBe(true);
    expect(res.body.keyless).toEqual([expect.objectContaining({ name: expect.any(String), enabled: true, port: expect.any(Number) })]);
  });

  test('a Business zone has an allowance but no Keyless SSL, which is not even asked for', async () => {
    const res = await owner.get(`/api/zones/${shop.id}/custom-certificates`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, quota: 5, certificates: [], keyless: [] });
    expect(h.calls.some((call) => call.path === `/zones/${shop.id}/keyless_certificates`)).toBe(false);
  });

  test('a zone on a plan without custom certificates reads as unavailable, not as an error', async () => {
    const res = await owner.get(`/api/zones/${labs.id}/custom-certificates`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, quota: 0, certificates: [] });

    // Even when Cloudflare refuses the list outright.
    h.override('GET', /\/custom_certificates$/, () => h.cfError(403, 1410, 'Custom certificates require a Business plan'), { once: true });
    expect((await owner.get(`/api/zones/${labs.id}/custom-certificates`)).body).toMatchObject({ available: false, quota: 0, certificates: [] });
  });

  test('a zone outside the viewer scope does not exist for the viewer', async () => {
    expect((await viewer.get(`/api/zones/${shop.id}/custom-certificates`)).status).toBe(404);
  });

  test('uploads only pairs that pass the checks, and never passes the key anywhere but Cloudflare', async () => {
    const before = certWrites().length;
    expect((await viewer.post(base, pair)).status).toBe(403);
    const mismatch = await owner.post(base, { certificate: pair.certificate, privateKey: selfSignedCertificate([zone.name]).privateKey });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toMatchObject({ code: 'key_mismatch', field: 'privateKey' });
    const foreign = selfSignedCertificate(['other.org']);
    expect((await owner.post(base, foreign)).body).toMatchObject({ code: 'certificate_foreign' });
    expect((await owner.post(base, { ...pair, surprise: true })).status).toBe(400);
    expect(certWrites()).toHaveLength(before);

    const res = await owner.post(base, { ...pair, bundleMethod: 'force' });
    expect(res.status).toBe(201);
    expect(res.body.certificate).toMatchObject({ hosts: [zone.name, `*.${zone.name}`], bundleMethod: 'force', issuer: zone.name });
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
    expect(certWrites().at(-1)).toMatchObject({
      method: 'POST', path: `/zones/${zone.id}/custom_certificates`,
      body: { certificate: pair.certificate.trim(), private_key: pair.privateKey.trim(), bundle_method: 'force', type: 'sni_custom' },
    });
    const row = h.audits('custom_certificate.upload').at(-1)!;
    expect(row.status).toBe('ok');
    expect(row.summary).toContain(`${zone.name}, *.${zone.name}`);
    expect(row.summary).not.toContain('PRIVATE');
    uploaded = res.body.certificate.id;
    expect((await owner.get(base)).body.certificates.map((cert: any) => cert.id)).toContain(uploaded);

    h.override('POST', /\/custom_certificates$/, () => h.cfError(400, 1411, 'Quota exceeded'), { once: true });
    expect((await owner.post(base, pair)).status).toBeGreaterThanOrEqual(400);
    expect(h.audits('custom_certificate.upload').at(-1)).toMatchObject({ status: 'error' });

    // The fake refuses uploads on plans without custom certificates, as Cloudflare does.
    const labsPair = selfSignedCertificate([labs.name]);
    const refused = await owner.post(`/api/zones/${labs.id}/custom-certificates`, labsPair);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ cfStatus: 403 });
  });

  test('re-prioritizes with 1 for the certificate used first', async () => {
    const order = [uploaded, ...[...seeded].sort((a, b) => a.priority - b.priority).map((cert) => cert.id)];
    expect((await viewer.put(`${base}/priority`, { order })).status).toBe(403);
    expect((await owner.put(`${base}/priority`, { order: [uploaded, uploaded] })).status).toBe(400);
    const res = await owner.put(`${base}/priority`, { order });
    expect(res.status).toBe(200);
    expect(certWrites().at(-1)).toMatchObject({ method: 'PUT', path: `/zones/${zone.id}/custom_certificates/prioritize` });
    expect(certWrites().at(-1)!.body).toEqual({ certificates: order.map((id, index) => ({ id, priority: index + 1 })) });
    expect(res.body.certificates.map((cert: any) => cert.id)).toEqual(order);
    expect(h.audits('custom_certificate.prioritize')).toHaveLength(1);
    expect((await owner.get(base)).body.certificates.map((cert: any) => cert.id)).toEqual(order);
  });

  test('replaces a certificate with a new pair, or only its bundle method', async () => {
    const before = certWrites().length;
    expect((await owner.patch(`${base}/${uploaded}`, { certificate: pair.certificate })).status).toBe(400);
    expect((await owner.patch(`${base}/${uploaded}`, {})).status).toBe(400);
    expect((await viewer.patch(`${base}/${uploaded}`, { bundleMethod: 'optimal' })).status).toBe(403);
    expect(certWrites()).toHaveLength(before);
    const bundle = await owner.patch(`${base}/${uploaded}`, { bundleMethod: 'optimal' });
    expect(bundle.status).toBe(200);
    expect(bundle.body.certificate).toMatchObject({ id: uploaded, bundleMethod: 'optimal' });
    expect(certWrites().at(-1)!.body).toEqual({ bundle_method: 'optimal' });

    const renewed = selfSignedCertificate([zone.name, `*.${zone.name}`, `www.${zone.name}`]);
    const res = await owner.patch(`${base}/${uploaded}`, renewed);
    expect(res.status).toBe(200);
    // A modern (SNI) certificate comes back under a new id.
    expect(res.body.certificate).toMatchObject({ hosts: [zone.name, `*.${zone.name}`, `www.${zone.name}`] });
    expect(res.body.certificate.id).not.toBe(uploaded);
    expect(certWrites().at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${zone.id}/custom_certificates/${uploaded}` });
    expect(certWrites().at(-1)!.body).toMatchObject({ certificate: renewed.certificate.trim(), private_key: renewed.privateKey.trim() });
    expect(h.audits('custom_certificate.replace').at(-1)).toMatchObject({ status: 'ok' });
    uploaded = res.body.certificate.id;
  });

  test('deletes only after confirmation', async () => {
    const before = certWrites().length;
    expect((await viewer.del(`${base}/${uploaded}?confirm=true`)).status).toBe(403);
    const unconfirmed = await owner.del(`${base}/${uploaded}`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hosts: [zone.name, `*.${zone.name}`, `www.${zone.name}`] });
    expect(certWrites()).toHaveLength(before);
    expect((await owner.del(`${base}/${uploaded}?confirm=true`)).status).toBe(200);
    expect(certWrites().at(-1)).toMatchObject({ method: 'DELETE', path: `/zones/${zone.id}/custom_certificates/${uploaded}` });
    expect((await owner.get(base)).body.certificates.map((cert: any) => cert.id)).not.toContain(uploaded);
    expect(h.audits('custom_certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});
