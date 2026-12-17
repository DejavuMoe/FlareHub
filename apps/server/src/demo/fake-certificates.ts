import { X509Certificate, createPrivateKey } from 'node:crypto';
import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { FakeError, fail, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

/**
 * Certificates a customer brings to Cloudflare: custom edge certificates, Keyless SSL servers, the client
 * certificates of Authenticated Origin Pulls (zone-level and per-hostname), and mTLS client certificates issued by
 * the managed CA with the hostnames that ask for them.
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

// ---- Authenticated Origin Pulls with the zone's own certificates ----------------------------------------------
type ClientCertificate = Record<string, any> & { id: string };
type Association = { hostname: string; cert_id: string; enabled: boolean | null; status: string; created_at: string; updated_at: string };
interface OriginPulls { enabled: boolean; zone: ClientCertificate[]; hostname: ClientCertificate[]; associations: Association[] }
const originPullStore = new Map<string, OriginPulls>();
/** Cloudflare hands both back on every read; FlareHub must drop them. */
const DEMO_PEM = { certificate: '-----BEGIN CERTIFICATE-----\n(demo certificate)\n-----END CERTIFICATE-----', private_key: '-----BEGIN PRIVATE KEY-----\n(demo key)\n-----END PRIVATE KEY-----' };

function seededClient(zone: DemoZone, kind: string, issuer: string, left: number): ClientCertificate {
  return {
    id: uuid(hex(`client-cert:${zone.id}:${kind}`)), ...DEMO_PEM, issuer, signature: 'ECDSAWithSHA256',
    serial_number: hex(`serial:${zone.id}:${kind}`, 16), status: 'active', expires_on: inDays(left), uploaded_on: daysAgo(200),
  };
}

function originPullsOf(zone: DemoZone): OriginPulls {
  let state = originPullStore.get(zone.id);
  if (!state) {
    state = { enabled: false, zone: [], hostname: [], associations: [] };
    if (zone.name === 'northwind.example') {
      state.enabled = true;
      state.zone.push(seededClient(zone, 'zone', 'Northwind Internal CA', 160));
      const hostCert = seededClient(zone, 'api', 'Northwind Internal CA', 25);
      state.hostname.push(hostCert);
      state.associations.push(
        { hostname: `api.${zone.name}`, cert_id: hostCert.id, enabled: true, status: 'active', created_at: daysAgo(200), updated_at: daysAgo(40) },
        { hostname: `legacy.${zone.name}`, cert_id: hostCert.id, enabled: false, status: 'active', created_at: daysAgo(200), updated_at: daysAgo(90) },
      );
    }
    originPullStore.set(zone.id, state);
  }
  return state;
}

function uploadClient(req: FakeRequest): ClientCertificate {
  const parsed = parsePair(req.body?.certificate, req.body?.private_key);
  return {
    id: uuid(newId('client-cert')), certificate: String(req.body.certificate), private_key: String(req.body.private_key),
    issuer: parsed.issuer, signature: parsed.signature, serial_number: hex(newId('serial'), 16), status: 'pending_deployment',
    expires_on: parsed.expires_on, uploaded_on: nowIso(),
  };
}

const associationView = (state: OriginPulls, association: Association) => {
  const cert = state.hostname.find((item) => item.id === association.cert_id);
  return { ...association, cert_status: cert?.status ?? 'deleted', expires_on: cert?.expires_on, issuer: cert?.issuer, ...DEMO_PEM };
};

function registerOriginPullRoutes(): void {
  route('GET', '/zones/:zoneId/origin_tls_client_auth/settings', (req) => ({ enabled: originPullsOf(req.zone).enabled }));
  route('PUT', '/zones/:zoneId/origin_tls_client_auth/settings', (req) => {
    if (typeof req.body?.enabled !== 'boolean') fail(400, 1001, 'enabled must be a boolean');
    originPullsOf(req.zone).enabled = req.body.enabled;
    return { enabled: req.body.enabled };
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth', (req) => page(clone(originPullsOf(req.zone).zone), req.query));
  route('POST', '/zones/:zoneId/origin_tls_client_auth', (req) => {
    const cert = uploadClient(req);
    originPullsOf(req.zone).zone.push(cert);
    return clone(cert);
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth/:certificateId', (req) =>
    clone(originPullsOf(req.zone).zone.find((cert) => cert.id === req.params.certificateId) ?? fail(404, 1401, 'Certificate not found')));
  route('DELETE', '/zones/:zoneId/origin_tls_client_auth/:certificateId', (req) => {
    const list = originPullsOf(req.zone).zone;
    const cert = list.find((item) => item.id === req.params.certificateId) ?? fail(404, 1401, 'Certificate not found');
    list.splice(list.indexOf(cert), 1);
    return { ...clone(cert), status: 'pending_deletion' };
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth/hostnames/certificates', (req) => page(clone(originPullsOf(req.zone).hostname), req.query));
  route('POST', '/zones/:zoneId/origin_tls_client_auth/hostnames/certificates', (req) => {
    const cert = uploadClient(req);
    originPullsOf(req.zone).hostname.push(cert);
    return clone(cert);
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth/hostnames/certificates/:certificateId', (req) =>
    clone(originPullsOf(req.zone).hostname.find((cert) => cert.id === req.params.certificateId) ?? fail(404, 1401, 'Certificate not found')));
  route('DELETE', '/zones/:zoneId/origin_tls_client_auth/hostnames/certificates/:certificateId', (req) => {
    const state = originPullsOf(req.zone);
    const cert = state.hostname.find((item) => item.id === req.params.certificateId) ?? fail(404, 1401, 'Certificate not found');
    if (state.associations.some((association) => association.cert_id === cert.id)) fail(400, 1406, 'The certificate is still associated with hostnames');
    state.hostname.splice(state.hostname.indexOf(cert), 1);
    return { ...clone(cert), status: 'pending_deletion' };
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth/hostnames', (req) => {
    const state = originPullsOf(req.zone);
    // Like Cloudflare: only active associations unless asked for more.
    const wanted = req.query.get('status') ?? 'active';
    const list = state.associations.filter((association) => wanted === 'all' || wanted.split(',').includes(association.status));
    return page(list.map((association) => associationView(state, association)), req.query);
  });
  route('GET', '/zones/:zoneId/origin_tls_client_auth/hostnames/:hostname', (req) => {
    const state = originPullsOf(req.zone);
    const association = state.associations.find((item) => item.hostname === req.params.hostname) ?? fail(404, 1407, 'Hostname is not associated');
    return associationView(state, association);
  });
  route('PUT', '/zones/:zoneId/origin_tls_client_auth/hostnames', (req) => {
    const state = originPullsOf(req.zone);
    const config: any[] = Array.isArray(req.body?.config) ? req.body.config : fail(400, 1001, 'config is required');
    const touched: Association[] = [];
    for (const entry of config) {
      const hostname = String(entry?.hostname ?? '');
      if (!state.hostname.some((cert) => cert.id === entry?.cert_id)) fail(404, 1401, `Certificate ${entry?.cert_id} not found`);
      if (state.associations.filter((item) => item.cert_id === entry.cert_id).length >= 100) fail(400, 1408, 'A certificate takes at most 100 hostnames');
      const existing = state.associations.find((item) => item.hostname === hostname);
      if (entry.enabled === null) {
        if (existing) {
          state.associations.splice(state.associations.indexOf(existing), 1);
          touched.push({ ...existing, enabled: null, status: 'pending_deletion', updated_at: nowIso() });
        }
        continue;
      }
      const next: Association = existing ?? { hostname, cert_id: entry.cert_id, enabled: null, status: 'active', created_at: nowIso(), updated_at: nowIso() };
      Object.assign(next, { cert_id: entry.cert_id, enabled: Boolean(entry.enabled), updated_at: nowIso() });
      if (!existing) state.associations.push(next);
      touched.push(next);
    }
    return touched.map((association) => associationView(state, association));
  });
}

// ---- mTLS client certificates (Cloudflare managed CA) ------------------------------------------------------------
type ClientCertificateRecord = Record<string, any> & { id: string; status: string; revokedAt?: number };
interface Mtls { certificates: ClientCertificateRecord[]; hostnames: string[] }
const mtlsStore = new Map<string, Mtls>();
const MANAGED_CA = { id: 'b2c3d4e5-cafe-4c1a-9e01-0123456789ab', name: 'Cloudflare Managed CA for northwind' };
/** Revocation takes Cloudflare a while; the demo finishes it after a minute, so "undo" can be tried. */
const REVOCATION_MS = 60_000;

/** The common name of a PEM CSR, read straight from its DER: the value after the id-at-commonName OID. */
function commonNameOf(csr: string): string | null {
  const body = csr.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bytes = Buffer.from(body, 'base64');
  const at = bytes.indexOf(Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]));
  if (at < 0) return null;
  const length = bytes[at + 6] ?? 0;
  return bytes.subarray(at + 7, at + 7 + length).toString('utf8') || null;
}

function issued(_zone: DemoZone, id: string, commonName: string, ageDays: number, validityDays: number, extra: Record<string, unknown> = {}): ClientCertificateRecord {
  const issuedOn = new Date(Date.now() - ageDays * 86_400_000);
  return {
    id, common_name: commonName, organization: 'Northwind Trading', organizational_unit: 'Platform', country: 'DE', state: 'Berlin', location: 'Berlin',
    certificate: `-----BEGIN CERTIFICATE-----\n${Buffer.from(`demo client certificate ${id}`).toString('base64')}\n-----END CERTIFICATE-----\n`,
    certificate_authority: MANAGED_CA, signature: 'SHA256WithRSA', ski: hex(`ski:${id}`, 40), serial_number: hex(`serial:${id}`, 40),
    fingerprint_sha256: hex(`fingerprint:${id}`, 64), issued_on: issuedOn.toISOString(),
    expires_on: new Date(issuedOn.getTime() + validityDays * 86_400_000).toISOString(), validity_days: validityDays, status: 'active', ...extra,
  };
}

function mtlsOf(zone: DemoZone): Mtls {
  let state = mtlsStore.get(zone.id);
  if (!state) {
    state = { certificates: [], hostnames: [] };
    if (zone.name === 'northwind.example') {
      state.certificates.push(
        issued(zone, uuid(hex(`mtls:${zone.id}:1`)), 'payments-terminal-01', 65, 365),
        // About to run out: the list has to make it stand out.
        issued(zone, uuid(hex(`mtls:${zone.id}:2`)), 'ci-runner.build', 345, 365),
        issued(zone, uuid(hex(`mtls:${zone.id}:3`)), 'laptop-riley', 400, 3650, { status: 'revoked' }),
      );
      state.hostnames = [`api.${zone.name}`, `partners.${zone.name}`];
    }
    mtlsStore.set(zone.id, state);
  }
  for (const cert of state.certificates) {
    if (cert.status === 'pending_revocation' && cert.revokedAt && Date.now() - cert.revokedAt > REVOCATION_MS) cert.status = 'revoked';
  }
  return state;
}

const clientView = ({ revokedAt: _revokedAt, ...cert }: ClientCertificateRecord) => clone(cert);
const findClient = (req: FakeRequest) => mtlsOf(req.zone).certificates.find((cert) => cert.id === req.params.certificateId)
  ?? fail(404, 1440, 'Client certificate not found');

function registerMtlsRoutes(): void {
  route('GET', '/zones/:zoneId/client_certificates', (req) => {
    const status = req.query.get('status') ?? 'all';
    const list = mtlsOf(req.zone).certificates.filter((cert) => status === 'all' || cert.status === status);
    return page(list.map(clientView), req.query);
  });
  route('GET', '/zones/:zoneId/client_certificates/:certificateId', (req) => clientView(findClient(req)));
  route('POST', '/zones/:zoneId/client_certificates', (req) => {
    const state = mtlsOf(req.zone);
    const csr = typeof req.body?.csr === 'string' ? req.body.csr : '';
    if (!csr.includes('BEGIN CERTIFICATE REQUEST')) fail(400, 1441, 'The CSR could not be parsed');
    const days = Number(req.body?.validity_days);
    if (!Number.isInteger(days) || days < 1 || days > 5475) fail(400, 1442, 'validity_days must be between 1 and 5475');
    if (state.certificates.filter((cert) => cert.status === 'active').length >= 100) fail(400, 1445, 'The zone already has 100 active client certificates');
    const cert = issued(req.zone, uuid(newId('mtls')), commonNameOf(csr) ?? 'unnamed', 0, days, { csr });
    state.certificates.unshift(cert);
    return clientView(cert);
  });
  route('PATCH', '/zones/:zoneId/client_certificates/:certificateId', (req) => {
    const cert = findClient(req);
    if (req.body?.reactivate !== true) fail(400, 1443, 'Only reactivate is supported');
    if (cert.status !== 'pending_revocation') fail(400, 1444, `A ${cert.status} certificate cannot be reactivated`);
    cert.status = 'active';
    delete cert.revokedAt;
    return clientView(cert);
  });
  route('DELETE', '/zones/:zoneId/client_certificates/:certificateId', (req) => {
    const cert = findClient(req);
    if (cert.status === 'revoked') fail(400, 1446, 'The certificate is already revoked');
    cert.status = 'pending_revocation';
    cert.revokedAt = Date.now();
    return clientView(cert);
  });
  route('GET', '/zones/:zoneId/certificate_authorities/hostname_associations', (req) => {
    const hostnames = mtlsOf(req.zone).hostnames;
    return { hostnames: hostnames.length ? [...hostnames] : null };
  });
  route('PUT', '/zones/:zoneId/certificate_authorities/hostname_associations', (req) => {
    const state = mtlsOf(req.zone);
    const hostnames: unknown[] = Array.isArray(req.body?.hostnames) ? req.body.hostnames : fail(400, 1001, 'hostnames is required');
    const zone = req.zone.name;
    for (const hostname of hostnames) {
      const name = String(hostname).toLowerCase();
      if (name !== zone && !name.endsWith(`.${zone}`)) fail(400, 1447, `${name} is not a hostname of ${zone}`);
    }
    state.hostnames = [...new Set(hostnames.map((hostname) => String(hostname).toLowerCase()))];
    return { hostnames: state.hostnames.length ? [...state.hostnames] : null };
  });
}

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

  registerOriginPullRoutes();
  registerMtlsRoutes();

  onZoneDeleted((zone) => {
    customStore.delete(zone.id);
    originPullStore.delete(zone.id);
    mtlsStore.delete(zone.id);
  });
}
