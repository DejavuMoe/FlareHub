import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Authenticated Origin Pulls with the zone's own certificates, against the demo's fake Cloudflare: Northwind's
// Enterprise zone has zone-level pulls on with one certificate, and one per-hostname certificate tied to two hostnames.
const h = await demoHarness('aop');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { selfSignedCertificate } = await import('../demo/self-signed');
const zone = zoneByName('northwind.example');
const base = `/api/zones/${zone.id}/origin-pulls`;
const cfBase = `/zones/${zone.id}/origin_tls_client_auth`;
const writes = () => h.writes('/origin_tls_client_auth');
/** Reads the fake directly, as Cloudflare answers it (not recorded in `h.calls`). */
const upstream = async (path: string, method = 'GET', body?: unknown) => {
  const response = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await response.json()) as { result: any }).result;
};

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: zone.id });
const stranger = h.anonymous();
const www = `www.${zone.name}`;
let zoneCert: any;
let seededHostCert: any;
let uploadedZoneCert = '';
let uploadedHostCert = '';
// The fake's state outlives this file (Bun shares modules across test files): put back what the tests change.
const original = {
  enabled: (await upstream(`${cfBase}/settings`)).enabled as boolean,
  zone: (await upstream(cfBase)).map((cert: any) => cert.id) as string[],
  host: (await upstream(`${cfBase}/hostnames/certificates`)).map((cert: any) => cert.id) as string[],
  associations: (await upstream(`${cfBase}/hostnames?status=all`)).map((item: any) => item.hostname) as string[],
};

afterAll(async () => {
  await upstream(`${cfBase}/settings`, 'PUT', { enabled: original.enabled });
  const added = (await upstream(`${cfBase}/hostnames?status=all`)).filter((item: any) => !original.associations.includes(item.hostname));
  if (added.length) await upstream(`${cfBase}/hostnames`, 'PUT', { config: added.map((item: any) => ({ hostname: item.hostname, cert_id: item.cert_id, enabled: null })) });
  for (const cert of await upstream(`${cfBase}/hostnames/certificates`)) {
    if (!original.host.includes(cert.id)) await upstream(`${cfBase}/hostnames/certificates/${cert.id}`, 'DELETE');
  }
  for (const cert of await upstream(cfBase)) {
    if (!original.zone.includes(cert.id)) await upstream(`${cfBase}/${cert.id}`, 'DELETE');
  }
  h.cleanup();
});

describe('authenticated origin pulls with own certificates', () => {
  test('reads every layer without ever passing key material on', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const rawZone = await upstream(cfBase);
    const rawHost = await upstream(`${cfBase}/hostnames/certificates`);
    const rawAssociations = await upstream(`${cfBase}/hostnames?status=all`);
    [zoneCert] = rawZone;
    [seededHostCert] = rawHost;
    // Cloudflare hands the key back on every read: the fake does too.
    expect(zoneCert.private_key).toContain('PRIVATE KEY');

    // One association Cloudflare is done deleting; FlareHub drops it.
    h.override('GET', /\/origin_tls_client_auth\/hostnames$/, () => h.cfOk([
      ...rawAssociations, { ...rawAssociations[0], hostname: `old.${zone.name}`, enabled: null, status: 'deleted' },
    ]), { once: true });
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ global: 'on', zoneLevel: { enabled: true } });
    expect(res.body.zoneCertificates).toEqual(rawZone.map((cert: any) =>
      expect.objectContaining({ id: cert.id, issuer: cert.issuer, serialNumber: cert.serial_number, status: cert.status })));
    expect(res.body.hostnameCertificates.map((cert: any) => cert.id)).toEqual(rawHost.map((cert: any) => cert.id));
    // Deleted associations are dropped; Cloudflare had to be asked for every status to see pending ones.
    const live = rawAssociations.map((association: any) => association.hostname).sort();
    expect(res.body.associations.map((association: any) => association.hostname)).toEqual(live);
    expect(res.body.associations[0]).toMatchObject({ hostname: `api.${zone.name}`, certificateId: seededHostCert.id, enabled: true });
    expect(h.calls.find((call) => call.path === `${cfBase}/hostnames`)?.search).toContain('status=all');
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(res.body)).not.toContain('BEGIN');
  });

  test('switching zone-level origin pulls off needs confirmation', async () => {
    expect((await viewer.put(`${base}/zone-level`, { enabled: false })).status).toBe(403);
    const before = writes().length;
    const unconfirmed = await owner.put(`${base}/zone-level`, { enabled: false });
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.requiresConfirmation).toBe(true);
    expect(writes()).toHaveLength(before);
    expect((await owner.put(`${base}/zone-level?confirm=true`, { enabled: false })).body).toEqual({ zoneLevel: { enabled: false } });
    expect(writes().at(-1)).toMatchObject({ method: 'PUT', path: `${cfBase}/settings`, body: { enabled: false } });
    expect(await upstream(`${cfBase}/settings`)).toEqual({ enabled: false });
    // Switching on carries no risk.
    expect((await owner.put(`${base}/zone-level`, { enabled: true })).status).toBe(200);
    expect(await upstream(`${cfBase}/settings`)).toEqual({ enabled: true });
    expect(h.audits('origin_pulls.zone_level').map((row) => row.summary)).toEqual([
      'Disabled zone-level Authenticated Origin Pulls', 'Enabled zone-level Authenticated Origin Pulls',
    ]);
  });

  test('uploads checked pairs for the zone level and for hostnames; any hostname on the certificate will do', async () => {
    const pair = selfSignedCertificate(['origin-client.internal']);
    const before = writes().length;
    expect((await viewer.post(`${base}/zone-certificates`, pair)).status).toBe(403);
    const mismatch = await owner.post(`${base}/zone-certificates`, { certificate: pair.certificate, privateKey: selfSignedCertificate(['x.internal']).privateKey });
    expect(mismatch.body).toMatchObject({ code: 'key_mismatch', field: 'privateKey' });
    const expired = selfSignedCertificate(['x.internal'], { notBefore: new Date('2020-01-01T00:00:00Z'), notAfter: new Date('2021-01-01T00:00:00Z') });
    expect((await owner.post(`${base}/hostname-certificates`, expired)).body).toMatchObject({ code: 'certificate_expired' });
    expect(writes()).toHaveLength(before);

    const uploadedZone = await owner.post(`${base}/zone-certificates`, pair);
    expect(uploadedZone.status).toBe(201);
    expect(uploadedZone.body.certificate).toMatchObject({ issuer: 'origin-client.internal', status: 'pending_deployment' });
    expect(writes().at(-1)).toMatchObject({ method: 'POST', path: cfBase, body: { certificate: pair.certificate.trim(), private_key: pair.privateKey.trim() } });
    uploadedZoneCert = uploadedZone.body.certificate.id;
    expect((await upstream(cfBase)).map((cert: any) => cert.id)).toContain(uploadedZoneCert);
    const hostCert = await owner.post(`${base}/hostname-certificates`, pair);
    expect(hostCert.status).toBe(201);
    expect(writes().at(-1)).toMatchObject({ method: 'POST', path: `${cfBase}/hostnames/certificates` });
    uploadedHostCert = hostCert.body.certificate.id;
    expect(JSON.stringify([uploadedZone.body, hostCert.body])).not.toContain('PRIVATE KEY');
    expect(h.audits('origin_pulls.zone_certificate.upload')).toHaveLength(1);
    expect(h.audits('origin_pulls.hostname_certificate.upload')[0]!.summary).not.toContain('PRIVATE');

    // Cloudflare refusals are audited as errors.
    h.override('POST', /\/origin_tls_client_auth$/, () => h.cfError(400, 1402, 'Certificate already exists'), { once: true });
    expect((await owner.post(`${base}/zone-certificates`, pair)).status).toBeGreaterThanOrEqual(400);
    expect(h.audits('origin_pulls.zone_certificate.upload').at(-1)).toMatchObject({ status: 'error' });
  });

  test('associates hostnames of the zone only, and asks before a hostname stops presenting its certificate', async () => {
    const put = (body: unknown, confirm = false) => owner.put(`${base}/hostnames${confirm ? '?confirm=true' : ''}`, body);
    const cert = uploadedHostCert;
    const before = writes().length;
    expect((await viewer.put(`${base}/hostnames`, { config: [{ hostname: www, certificateId: cert, enabled: true }] })).status).toBe(403);
    expect((await put({ config: [{ hostname: 'www.beta.org', certificateId: cert, enabled: true }] })).body).toMatchObject({ code: 'hostname_foreign' });
    expect((await put({ config: [{ hostname: `*.${zone.name}`, certificateId: cert, enabled: true }] })).body).toMatchObject({ code: 'hostname_wildcard' });
    expect((await put({ config: [{ hostname: `a.${zone.name}`, certificateId: cert, enabled: true }, { hostname: `a.${zone.name}`, certificateId: seededHostCert.id, enabled: true }] })).status).toBe(400);
    expect(writes()).toHaveLength(before);

    const added = await put({ config: [{ hostname: www.toUpperCase(), certificateId: cert, enabled: true }] });
    expect(added.status).toBe(200);
    expect(writes().at(-1)).toMatchObject({ method: 'PUT', path: `${cfBase}/hostnames` });
    expect(writes().at(-1)!.body).toEqual({ config: [{ hostname: www, cert_id: cert, enabled: true }] });
    expect(added.body.associations).toEqual([expect.objectContaining({ hostname: www, certificateId: cert, enabled: true })]);
    expect(JSON.stringify(added.body)).not.toContain('PRIVATE KEY');

    const off = { config: [{ hostname: www, certificateId: cert, enabled: false }] };
    const writesBefore = writes().length;
    const unconfirmed = await put(off);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hostnames: [www] });
    expect(writes()).toHaveLength(writesBefore);
    expect((await put(off, true)).status).toBe(200);
    expect((await upstream(`${cfBase}/hostnames/${www}`)).enabled).toBe(false);
    expect((await put({ config: [{ hostname: www, certificateId: cert, enabled: null }] }, true)).status).toBe(200);
    expect((await upstream(`${cfBase}/hostnames?status=all`)).some((association: any) => association.hostname === www)).toBe(false);
    expect(h.audits('origin_pulls.hostnames').map((row) => row.summary).at(-1)).toBe(`Per-hostname origin pulls: ${www} removed`);
  });

  test('a certificate in use is not deleted; others only after confirmation', async () => {
    const before = writes().filter((call) => call.method === 'DELETE').length;
    const usedFor = (await upstream(`${cfBase}/hostnames?status=all`))
      .filter((association: any) => association.cert_id === seededHostCert.id).map((association: any) => association.hostname);
    expect(usedFor.length).toBeGreaterThan(0);
    const inUse = await owner.del(`${base}/hostname-certificates/${seededHostCert.id}?confirm=true`);
    expect(inUse.status).toBe(409);
    expect(inUse.body).toMatchObject({ code: 'certificate_in_use', hostnames: usedFor });
    expect((await owner.del(`${base}/hostname-certificates/${uploadedHostCert}`)).body.requiresConfirmation).toBe(true);
    expect((await viewer.del(`${base}/hostname-certificates/${uploadedHostCert}?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base}/hostname-certificates/${uploadedHostCert}?confirm=true`)).status).toBe(200);
    expect((await owner.del(`${base}/zone-certificates/${uploadedZoneCert}`)).status).toBe(409);
    expect((await viewer.del(`${base}/zone-certificates/${uploadedZoneCert}?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base}/zone-certificates/${uploadedZoneCert}?confirm=true`)).status).toBe(200);
    expect(writes().filter((call) => call.method === 'DELETE').slice(before).map((call) => call.path)).toEqual([
      `${cfBase}/hostnames/certificates/${uploadedHostCert}`, `${cfBase}/${uploadedZoneCert}`,
    ]);
    const zoneCerts = (await upstream(cfBase)).map((cert: any) => cert.id);
    expect(zoneCerts).not.toContain(uploadedZoneCert);
    expect(zoneCerts).toContain(zoneCert.id);
    expect((await upstream(`${cfBase}/hostnames/certificates`)).map((cert: any) => cert.id)).not.toContain(uploadedHostCert);
    expect(h.audits('origin_pulls.hostname_certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('origin_pulls.zone_certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});
