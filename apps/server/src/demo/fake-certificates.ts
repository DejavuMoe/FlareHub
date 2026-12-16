import { X509Certificate, createPrivateKey } from 'node:crypto';
import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { FakeError, fail, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

/**
 * Certificates a customer brings to Cloudflare: custom edge certificates and Keyless SSL servers.
 * Uploads are parsed like Cloudflare does, so a certificate that does not match its key is refused.
 */

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
/** Custom certificate ids are UUIDs. */
const uuid = (hexId: string) => hexId.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

type CustomCertificate = Record<string, any> & { id: string; type: string; priority: number };
const customStore = new Map<string, CustomCertificate[]>();
const QUOTA: Record<string, number> = { free: 0, pro: 0, business: 5, enterprise: 10 };

function seededCustom(zone: DemoZone, n: number, hosts: string[], issuer: string, left: number, extra: Record<string, unknown> = {}): CustomCertificate {
  return {
    id: uuid(hex(`custom-cert:${zone.id}:${n}`)),
    zone_id: zone.id, type: 'sni_custom', hosts, issuer, signature: 'SHA256WithRSA', status: 'active', bundle_method: 'ubiquitous',
    priority: n, expires_on: inDays(left), uploaded_on: daysAgo(365 - left > 0 ? 365 - left : 30), modified_on: daysAgo(30), ...extra,
  };
}

function customOf(zone: DemoZone): CustomCertificate[] {
  let list = customStore.get(zone.id);
  if (!list) {
    list = [];
    if (zone.name === 'northwind.example') {
      list.push(seededCustom(zone, 1, [zone.name, `*.${zone.name}`], 'Demo Commercial CA G2', 210, { geo_restrictions: { label: 'us' } }));
      // Runs out soon: the list has to make it stand out.
      list.push(seededCustom(zone, 2, [`api.${zone.name}`], 'Demo Commercial CA G2', 12, { keyless_server: { name: 'hsm-frankfurt', host: `keyless.${zone.name}` } }));
    }
    customStore.set(zone.id, list);
  }
  return list;
}

function keylessOf(zone: DemoZone) {
  if (zone.name !== 'northwind.example') return [];
  return [{
    id: hex(`keyless:${zone.id}`), name: 'hsm-frankfurt', host: `keyless.${zone.name}`, port: 2407, status: 'active', enabled: true,
    permissions: ['#ssl:read', '#ssl:edit'], created_on: daysAgo(400), modified_on: daysAgo(90),
  }];
}

/** Reads an uploaded pair the way Cloudflare does: a certificate, a key that belongs to it, not expired. */
function parsePair(certificate: unknown, privateKey: unknown) {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(String(certificate ?? ''));
  } catch {
    fail(400, 1212, 'The certificate could not be parsed');
  }
  try {
    if (!cert.checkPrivateKey(createPrivateKey(String(privateKey ?? '')))) fail(400, 1213, 'The certificate and private key do not match');
  } catch (err) {
    if (err instanceof FakeError) throw err;
    fail(400, 1214, 'The private key could not be parsed');
  }
  if (cert.validToDate.getTime() < Date.now()) fail(400, 1215, 'The certificate has expired');
  const hosts = (cert.subjectAltName ?? '').split(/,\s*/).filter((entry) => entry.startsWith('DNS:')).map((entry) => entry.slice(4));
  return {
    hosts,
    issuer: /CN=([^\n]+)/.exec(cert.issuer)?.[1] ?? cert.issuer,
    signature: cert.publicKey.asymmetricKeyType === 'ec' ? 'ECDSAWithSHA256' : 'SHA256WithRSA',
    expires_on: cert.validToDate.toISOString(),
  };
}

const view = ({ type: _type, ...cert }: CustomCertificate) => clone(cert);
const findCustom = (req: FakeRequest) => customOf(req.zone).find((cert) => cert.id === req.params.certificateId)
  ?? fail(404, 1101, 'Custom certificate not found');

export function registerCertificateRoutes(): void {
  route('GET', '/zones/:zoneId/custom_certificates', (req) =>
    page([...customOf(req.zone)].sort((a, b) => a.priority - b.priority).map(view), req.query));
  route('GET', '/zones/:zoneId/custom_certificates/:certificateId', (req) => view(findCustom(req)));
  route('POST', '/zones/:zoneId/custom_certificates', (req) => {
    const zone = req.zone;
    const list = customOf(zone);
    if (!QUOTA[zone.plan]) fail(403, 1410, 'Custom certificates require a Business or Enterprise plan');
    if (list.length >= QUOTA[zone.plan]!) fail(400, 1411, `The zone already holds its ${QUOTA[zone.plan]} custom certificates`);
    const parsed = parsePair(req.body?.certificate, req.body?.private_key);
    const cert: CustomCertificate = {
      id: uuid(newId('custom-cert')),
      zone_id: zone.id, type: String(req.body?.type ?? 'legacy_custom'), ...parsed, status: 'active',
      bundle_method: String(req.body?.bundle_method ?? 'ubiquitous'),
      ...(req.body?.geo_restrictions ? { geo_restrictions: req.body.geo_restrictions } : {}),
      priority: Math.max(0, ...list.map((item) => item.priority)) + 1, uploaded_on: nowIso(), modified_on: nowIso(),
    };
    list.push(cert);
    return view(cert);
  });
  route('PATCH', '/zones/:zoneId/custom_certificates/:certificateId', (req) => {
    const list = customOf(req.zone);
    const cert = findCustom(req);
    if (req.body?.bundle_method) cert.bundle_method = String(req.body.bundle_method);
    if (req.body?.certificate) {
      Object.assign(cert, parsePair(req.body.certificate, req.body.private_key), { uploaded_on: nowIso() });
      // Like Cloudflare: replacing a modern (SNI) certificate makes a new resource.
      if (cert.type === 'sni_custom') {
        const renewed = { ...cert, id: uuid(newId('custom-cert')), modified_on: nowIso() };
        list.splice(list.indexOf(cert), 1, renewed);
        return view(renewed);
      }
    }
    cert.modified_on = nowIso();
    return view(cert);
  });
  route('PUT', '/zones/:zoneId/custom_certificates/prioritize', (req) => {
    const list = customOf(req.zone);
    for (const entry of Array.isArray(req.body?.certificates) ? req.body.certificates : []) {
      const cert = list.find((item) => item.id === entry?.id) ?? fail(404, 1101, `Custom certificate ${entry?.id} not found`);
      cert.priority = Number(entry.priority);
    }
    return [...list].sort((a, b) => a.priority - b.priority).map(view);
  });
  route('DELETE', '/zones/:zoneId/custom_certificates/:certificateId', (req) => {
    const list = customOf(req.zone);
    const cert = findCustom(req);
    list.splice(list.indexOf(cert), 1);
    return { id: cert.id };
  });
  route('GET', '/zones/:zoneId/keyless_certificates', (req) => {
    if (req.zone.plan !== 'enterprise') fail(403, 1405, 'Keyless SSL requires an Enterprise plan');
    return page(keylessOf(req.zone), req.query);
  });

  onZoneDeleted((zone) => { customStore.delete(zone.id); });
}
