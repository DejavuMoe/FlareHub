import { afterAll, describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { demoHarness } from './harness';

// Origin CA certificates against the demo's fake Cloudflare: one account-wide collection, listed per zone. Northwind's
// Business shop holds an RSA and an ECC certificate, its Enterprise zone one more.
const h = await demoHarness('originca');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const shop = zoneByName('northwind-shop.example');
const main = zoneByName('northwind.example');
const base = `/api/zones/${shop.id}/origin-certificates`;
const certWrites = () => h.writes('/certificates');
/** Reads the fake directly, as Cloudflare answers it (not recorded in `h.calls`). */
const upstream = async (path: string) => {
  const response = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}` },
  });
  return ((await response.json()) as { result: any }).result;
};

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: shop.id });
const stranger = h.anonymous();
let seeded: any[] = [];
/** Certificates issued here: revoked again at the end, the seeded ones are never touched. */
const issued: string[] = [];
// The fake's state outlives this file (Bun shares modules across test files): put back what the tests change.
afterAll(async () => {
  for (const id of issued) {
    await dispatch(`https://api.cloudflare.com/client/v4/certificates/${id}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}` },
    });
  }
  h.cleanup();
});

describe('Origin CA certificates', () => {
  test('lists the certificates of the zone with ISO expiry and never the certificate body', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(h.calls.at(-1)).toMatchObject({ path: '/certificates', search: expect.stringContaining(`zone_id=${shop.id}`) });
    seeded = await upstream(`/certificates?zone_id=${shop.id}`);
    expect(seeded.length).toBeGreaterThan(0);
    // Origin CA prints times the way Go does; FlareHub answers in ISO.
    expect(res.body.certificates).toEqual(seeded.map((cert) => ({
      id: cert.id,
      hostnames: cert.hostnames,
      expiresOn: `${cert.expires_on.slice(0, 10)}T${cert.expires_on.slice(11, 19)}.000Z`,
      keyType: cert.request_type === 'origin-ecc' ? 'ecc' : 'rsa',
      validityDays: cert.requested_validity,
    })));
    expect(seeded.some((cert) => cert.request_type === 'origin-ecc') && seeded.some((cert) => cert.request_type === 'origin-rsa')).toBe(true);
    expect(seeded[0].expires_on).toMatch(/ \+0000 UTC$/);
    expect(JSON.stringify(res.body)).not.toContain('BEGIN CERTIFICATE');
    // Another zone's certificates are not in this zone's list.
    const mainIds = (await upstream(`/certificates?zone_id=${main.id}`)).map((cert: any) => cert.id);
    expect(mainIds.length).toBeGreaterThan(0);
    expect(res.body.certificates.some((cert: any) => mainIds.includes(cert.id))).toBe(false);
  });

  test('issues a certificate with a key pair made here, and returns the key once', async () => {
    const before = certWrites().length;
    expect((await viewer.post(base, { hostnames: [shop.name] })).status).toBe(403);
    expect((await owner.post(base, { hostnames: [] })).status).toBe(400);
    expect((await owner.post(base, { hostnames: [shop.name, 'beta.org'] })).status).toBe(400);
    expect((await owner.post(base, { hostnames: [shop.name], validityDays: 100 })).status).toBe(400);
    expect(certWrites()).toHaveLength(before);

    const wildcard = `*.${shop.name}`;
    const res = await owner.post(base, { hostnames: [wildcard.toUpperCase(), shop.name], keyType: 'ecc', validityDays: 365 });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.certificate).toMatchObject({ hostnames: [wildcard, shop.name], keyType: 'ecc', validityDays: 365 });
    expect(Math.abs(Date.parse(res.body.certificate.expiresOn) - (Date.now() + 365 * 86_400_000))).toBeLessThan(86_400_000);
    expect(res.body.pem).toContain('BEGIN CERTIFICATE');
    expect(res.body.privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+-----END PRIVATE KEY-----\n$/);
    const sent = certWrites().at(-1)!;
    expect(sent).toMatchObject({ method: 'POST', path: '/certificates', body: { hostnames: [wildcard, shop.name], request_type: 'origin-ecc', requested_validity: 365 } });
    expect(sent.body.csr).toMatch(/^-----BEGIN CERTIFICATE REQUEST-----/);
    // The key goes to the caller and nowhere else: not upstream, not into the audit log.
    expect(JSON.stringify(sent.body)).not.toContain('PRIVATE KEY');
    const row = h.audits('origin_certificate.create').at(-1)!;
    expect(row).toMatchObject({ status: 'ok' });
    expect(row.summary).not.toContain('PRIVATE');
    issued.push(res.body.certificate.id);
    expect((await viewer.get(base)).body.certificates.map((cert: any) => cert.id)).toContain(res.body.certificate.id);

    const rsa = await owner.post(base, { hostnames: [`api.${shop.name}`] });
    expect(rsa.status).toBe(201);
    issued.push(rsa.body.certificate.id);
    expect(certWrites().at(-1)!.body).toMatchObject({ request_type: 'origin-rsa', requested_validity: 5475 });

    h.override('POST', /^\/certificates$/, () => h.cfError(400, 1009, 'Hostname is not allowed'), { once: true });
    expect((await owner.post(base, { hostnames: [`refused.${shop.name}`] })).status).toBeGreaterThanOrEqual(400);
    expect(h.audits('origin_certificate.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('a certificate Cloudflare issues without its body is an error, not a silent success', async () => {
    h.override('POST', /^\/certificates$/, (call) => h.cfOk({ id: 'no-body', hostnames: call.body.hostnames, request_type: 'origin-rsa' }), { once: true });
    const res = await owner.post(base, { hostnames: [`nobody.${shop.name}`] });
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
  });

  test('the generated request is signed by the generated key', async () => {
    const { generateKeyAndCsr } = await import('../lib/csr');
    for (const type of ['ecc', 'rsa'] as const) {
      const { csr, privateKey } = await generateKeyAndCsr('alpha.com', type);
      const der = Buffer.from(csr.replace(/-----[^-]+-----|\s/g, ''), 'base64');
      // Reads one DER element at `at`: where its content starts and where the element ends.
      const element = (at: number) => {
        const long = der[at + 1]! & 0x80;
        const header = long ? 2 + (der[at + 1]! & 0x7f) : 2;
        const length = long ? der.readUIntBE(at + 2, der[at + 1]! & 0x7f) : der[at + 1]!;
        return { start: at + header, end: at + header + length };
      };
      const request = element(0);
      expect(request.end).toBe(der.length);
      const info = element(request.start);
      const algorithm = element(info.end);
      const bits = element(algorithm.end);
      expect(bits.end).toBe(der.length);
      const signed = der.subarray(request.start, info.end);
      expect(signed.includes(Buffer.from('alpha.com'))).toBe(true);
      const key = createPrivateKey(privateKey);
      // The request's own signature (after the unused-bits byte) verifies against the key it carries.
      expect(verify('sha256', signed, createPublicKey(key), der.subarray(bits.start + 1, bits.end))).toBe(true);
      // The public key inside the request is the one that belongs to the private key.
      expect(der.includes(createPublicKey(key).export({ type: 'spki', format: 'der' }))).toBe(true);
    }
  });

  test('revokes only after confirmation and only certificates of this zone', async () => {
    const target = (await viewer.get(base)).body.certificates.find((cert: any) => cert.id === issued[0]);
    const other = (await upstream(`/certificates?zone_id=${main.id}`))[0];
    const before = certWrites().length;
    expect((await viewer.del(`${base}/${target.id}?confirm=true`)).status).toBe(403);
    // Certificate ids are account-wide: the Enterprise zone's certificate is not reachable through the shop.
    expect((await owner.del(`${base}/${other.id}?confirm=true`)).status).toBe(404);
    const unconfirmed = await owner.del(`${base}/${target.id}`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hostnames: target.hostnames });
    expect(certWrites()).toHaveLength(before);

    expect((await owner.del(`${base}/${target.id}?confirm=true`)).status).toBe(200);
    expect(certWrites().at(-1)).toMatchObject({ method: 'DELETE', path: `/certificates/${target.id}` });
    expect((await viewer.get(base)).body.certificates.map((cert: any) => cert.id)).not.toContain(target.id);
    expect((await upstream(`/certificates?zone_id=${main.id}`)).map((cert: any) => cert.id)).toContain(other.id);
    expect((await viewer.get(base)).body.certificates.map((cert: any) => cert.id)).toEqual(expect.arrayContaining(seeded.map((cert) => cert.id)));
    issued.shift();
    expect(h.audits('origin_certificate.revoke').at(-1)).toMatchObject({ status: 'ok' });
  });
});
