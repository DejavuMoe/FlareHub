import { afterAll, describe, expect, test } from 'bun:test';
import { isCidr } from '@flarehub/shared';
import { demoHarness } from './harness';

// Tunnel, private network and Email Routing operations against the demo's fake Cloudflare:
// Northwind's tunnels (nw-office-gateway publishes hostnames of northwind.example and owns private
// routes; nw-warehouse-edge owns another route), Aurora's two-replica NAS tunnel, Email Routing on
// northwind.example (rules, a Worker-owned rule, catch-all) and northwind-shop.example (own mail
// records, Email Routing off).
const h = await demoHarness('netops');
const { accountByKey, catalogFor, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { restoreWithheld } = await import('../services/network');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const apex = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const studio = zoneByName('aurora-studio.example');
const tunnelOf = (key: 'northwind' | 'aurora', name: string) => catalogFor(accountByKey(key)).tunnels.find((t) => t.name === name)!.id;
const office = tunnelOf('northwind', 'nw-office-gateway');
const warehouse = tunnelOf('northwind', 'nw-warehouse-edge');
const nas = tunnelOf('aurora', 'aurora-studio-nas');
const target = `${office}.cfargotunnel.com`;
const tunnels = `/api/accounts/${nw.id}/tunnels`;
const SVC_SECRET = 'svc-Pa55word-xyz';
const TUNNEL_SECRET = 'tunnel-secret-AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const CONNECTOR_TOKEN = 'eyJhIjoiZGVtbyIsInQiOiJ0dW4iLCJzIjoiU0VDUkVUIn0-connector-token';

/** Reads (or writes) the demo fake directly, bypassing FlareHub and the recorded calls. */
async function upstream(method: string, path: string, body?: unknown, account = nw): Promise<any> {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${account.credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}
const ingressOf = async (tunnelId = office) =>
  (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${tunnelId}/configurations`)).result.config.ingress as Array<Record<string, any>>;
const recordsNamed = async (zoneId: string, name: string) =>
  (await upstream('GET', `/zones/${zoneId}/dns_records?name=${name}`)).result as Array<Record<string, any>>;
const mark = () => h.calls.length;
const callsSince = (at: number) => h.calls.slice(at);
const writesSince = (at: number) => callsSince(at).filter((c) => c.method !== 'GET');
const query = (call: { search: string }) => new URLSearchParams(call.search);
const allAuditText = () =>
  h.database.sqlite.query<{ summary: string }, []>('SELECT summary FROM audit_logs').all().map((r) => r.summary).join('\n');

// Cloudflare attaches the tunnel secret and connector token to some tunnel objects (creation in
// particular); FlareHub must never forward them. The demo fake leaves them out, so add them.
const withSecrets = (tunnel: Record<string, unknown>) => ({
  ...tunnel,
  credentials_file: { AccountTag: nw.id, TunnelID: tunnel.id, TunnelSecret: TUNNEL_SECRET },
  token: CONNECTOR_TOKEN,
  tunnel_secret: TUNNEL_SECRET,
});
h.override('*', /\/cfd_tunnel$/, async (call) => {
  const envelope = await upstream(call.method, `${call.path}${call.search}`, call.body);
  if (!envelope.success) return undefined;
  const result = Array.isArray(envelope.result) ? envelope.result.map(withSecrets) : withSecrets(envelope.result);
  return Response.json({ ...envelope, result });
});

// The office tunnel's configuration is put back afterwards for the other suites sharing the fake.
const originalConfig = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${office}/configurations`)).result.config;

const owner = await h.owner('northwind', 'aurora');
const viewer = await h.user('viewer');
const accountOperator = await h.user('operator', { account: nw.id });
const zoneOperator = await h.user('operator', { zone: apex.id });
const shopOperator = await h.user('operator', { zone: shop.id });

afterAll(async () => {
  await upstream('PUT', `/accounts/${nw.id}/cfd_tunnel/${office}/configurations`, { config: originalConfig });
  h.cleanup();
});

// ---------------------------------------------------------------------------------------
// Tunnels
// ---------------------------------------------------------------------------------------
describe('tunnel lifecycle', () => {
  let createdId = '';

  test('creates a remotely managed tunnel without leaking credentials', async () => {
    const at = mark();
    const res = await owner.post(tunnels, { name: '  edge-1 ' });
    expect(res.status).toBe(201);
    createdId = res.body.tunnel.id;
    expect(res.body.tunnel).toMatchObject({ name: 'edge-1', configSrc: 'cloudflare', connectorCount: 0 });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(TUNNEL_SECRET);
    expect(text).not.toContain(CONNECTOR_TOKEN);
    const call = callsSince(at).find((c) => c.method === 'POST' && c.path === `/accounts/${nw.id}/cfd_tunnel`)!;
    expect(call.body).toEqual({ name: 'edge-1', config_src: 'cloudflare' });
    expect(h.audits('tunnel.create')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `account:${nw.id}` })]);
    expect((await owner.post(tunnels, { name: '' })).status).toBe(400);
  });

  test('lists tunnels with connector counts and asks Cloudflare to hide deleted ones', async () => {
    const at = mark();
    const res = await viewer.get(tunnels);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(TUNNEL_SECRET);
    expect(text).not.toContain(CONNECTOR_TOKEN);
    expect(res.body.tunnels.find((t: any) => t.id === office)).toMatchObject({ name: 'nw-office-gateway', status: 'healthy', configSrc: 'cloudflare', connectorCount: 1 });
    expect(res.body.tunnels.find((t: any) => t.id === tunnelOf('northwind', 'nw-legacy-dc'))).toMatchObject({ status: 'inactive', connectorCount: 0 });
    expect(query(callsSince(at)[0]!).get('is_deleted')).toBe('false');

    await viewer.get(`${tunnels}?deleted=true`);
    expect(query(callsSince(at).at(-1)!).has('is_deleted')).toBe(false);
  });

  test('renames a tunnel', async () => {
    const at = mark();
    const res = await accountOperator.patch(`${tunnels}/${createdId}`, { name: 'edge-renamed' });
    expect(res.status).toBe(200);
    expect(res.body.tunnel.name).toBe('edge-renamed');
    expect(writesSince(at)).toEqual([expect.objectContaining({ method: 'PATCH', body: { name: 'edge-renamed' } })]);
    expect(h.audits('tunnel.rename').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('reveals the connector token on demand without writing it to the audit log', async () => {
    const token = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${office}/token`)).result;
    const res = await owner.post(`${tunnels}/${office}/token`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.audits('tunnel.token.reveal')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `account:${nw.id}` })]);
    expect(allAuditText()).not.toContain(token);

    const at = mark();
    expect((await viewer.post(`${tunnels}/${office}/token`)).status).toBe(403);
    expect(callsSince(at).filter((c) => c.path.endsWith('/token'))).toHaveLength(0);
  });

  test('lists connectors and cleans up a single connector', async () => {
    const base = `/api/accounts/${aurora.id}/tunnels/${nas}`;
    const raw = (await upstream('GET', `/accounts/${aurora.id}/cfd_tunnel/${nas}/connections`, undefined, aurora)).result as any[];
    expect(raw).toHaveLength(2);
    const res = await viewer.get(`${base}/connectors`);
    expect(res.status).toBe(200);
    expect(res.body.connectors).toEqual(
      raw.map((c) => ({
        id: c.id, version: c.version, arch: c.arch, runAt: c.run_at, configVersion: c.config_version, features: c.features,
        connections: c.conns.map((conn: any) => expect.objectContaining({ id: conn.id, coloName: conn.colo_name, originIp: conn.origin_ip, openedAt: conn.opened_at })),
      }))
    );
    const config = (await upstream('GET', `/accounts/${aurora.id}/cfd_tunnel/${nas}/configurations`, undefined, aurora)).result;
    expect(res.body.connectors[0].configVersion).toBe(config.version);

    expect((await owner.del(`${base}/connections?clientId=not-a-uuid`)).status).toBe(400);
    const [keep, remove] = raw.map((c) => c.id);
    const at = mark();
    const cleaned = await owner.del(`${base}/connections?clientId=${remove}`);
    expect(cleaned.status).toBe(200);
    const call = writesSince(at)[0]!;
    expect(call).toMatchObject({ method: 'DELETE', path: `/accounts/${aurora.id}/cfd_tunnel/${nas}/connections` });
    expect(query(call).get('client_id')).toBe(remove);
    const left = (await upstream('GET', `/accounts/${aurora.id}/cfd_tunnel/${nas}/connections`, undefined, aurora)).result;
    expect(left.map((c: any) => c.id)).toEqual([keep]);
    expect(h.audits('tunnel.connections.cleanup').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${aurora.id}` });
  });

  test('delete fails while connections exist; cleanup removes them first', async () => {
    const refused = await owner.del(`${tunnels}/${office}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('active connections');
    expect(h.audits('tunnel.delete').at(-1)).toMatchObject({ status: 'error' });

    const at = mark();
    const res = await owner.del(`${tunnels}/${createdId}?cleanup=true`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: createdId, deleted: true, cleanedUp: true });
    expect(writesSince(at).map((c) => `${c.method} ${c.path}`)).toEqual([
      `DELETE /accounts/${nw.id}/cfd_tunnel/${createdId}/connections`,
      `DELETE /accounts/${nw.id}/cfd_tunnel/${createdId}`,
    ]);
    expect(h.audits('tunnel.delete').at(-1)).toMatchObject({ status: 'ok' });

    // Deleted tunnels only show up on request.
    expect((await viewer.get(tunnels)).body.tunnels.some((t: any) => t.id === createdId)).toBe(false);
    const all = await viewer.get(`${tunnels}?deleted=true`);
    expect(all.body.tunnels.find((t: any) => t.id === createdId).deletedAt).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------
// Public hostnames
// ---------------------------------------------------------------------------------------
describe('public hostnames', () => {
  const ingress = `${tunnels}/${office}/ingress`;

  test('a credentialed origin is added through the raw configuration', async () => {
    const current = await ingressOf();
    const res = await owner.put(`${tunnels}/${office}/config`, {
      config: {
        ...originalConfig,
        ingress: [
          ...current.slice(0, -1),
          { hostname: `secure.${apex.name}`, service: `https://svc:${SVC_SECRET}@internal.local:8443`, originRequest: { noTLSVerify: true } },
          current.at(-1),
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SVC_SECRET);
  });

  test('adds a hostname before the catch-all and creates the proxied CNAME', async () => {
    const before = await ingressOf();
    const { version } = (await viewer.get(`${tunnels}/${office}/config`)).body;
    const at = mark();
    const res = await accountOperator.post(ingress, {
      version,
      rule: { hostname: `New.${apex.name}`, service: 'http://localhost:3000', originRequest: { noTLSVerify: true, httpHostHeader: 'internal.local', connectTimeout: 30 } },
      dns: { zoneId: apex.id },
    });
    expect(res.status).toBe(201);
    expect(res.body.dns).toMatchObject({ hostname: `new.${apex.name}`, zoneName: apex.name, status: 'created' });
    // Credentials of other rules never leave the server …
    expect(JSON.stringify(res.body)).not.toContain(SVC_SECRET);
    // … but were written back to Cloudflare untouched.
    const after = await ingressOf();
    expect(after.map((r) => r.hostname ?? '*')).toEqual([...before.slice(0, -1).map((r) => r.hostname), `new.${apex.name}`, '*']);
    expect(after.find((r) => r.hostname === `secure.${apex.name}`)!.service).toContain(SVC_SECRET);
    expect(after.at(-2)).toEqual({
      hostname: `new.${apex.name}`,
      service: 'http://localhost:3000',
      originRequest: { noTLSVerify: true, httpHostHeader: 'internal.local', connectTimeout: 30 },
    });
    const config = (await upstream('GET', `/accounts/${nw.id}/cfd_tunnel/${office}/configurations`)).result.config;
    expect(config['warp-routing']).toEqual(originalConfig['warp-routing']);

    const batch = writesSince(at).find((c) => c.path === `/zones/${apex.id}/dns_records/batch`)!;
    expect(batch.body.posts).toEqual([expect.objectContaining({ type: 'CNAME', name: `new.${apex.name}`, content: target, proxied: true })]);
    expect(h.audits('tunnel.hostname.add').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(h.audits('dns.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });
    expect(h.audits('tunnel.config.prewrite').length).toBeGreaterThan(0);
    expect(allAuditText()).not.toContain(SVC_SECRET);
  });

  test('repoints an existing CNAME, refuses to clobber A records and rejects duplicates', async () => {
    const [support] = (await recordsNamed(apex.id, `support.${apex.name}`)).filter((r) => r.type === 'CNAME');
    const updated = await owner.post(ingress, { rule: { hostname: `support.${apex.name}`, service: 'http://localhost:4000' }, dns: { zoneId: apex.id } });
    expect(updated.status).toBe(201);
    expect(updated.body.dns).toMatchObject({ status: 'updated', previousContent: support!.content, recordId: support!.id });
    expect((await recordsNamed(apex.id, `support.${apex.name}`)).find((r) => r.id === support!.id)).toMatchObject({ content: target, proxied: true });

    const at = mark();
    const conflict = await owner.post(ingress, { rule: { hostname: `vpn.${apex.name}`, service: 'http://localhost:5000' }, dns: { zoneId: apex.id } });
    expect(conflict.status).toBe(201);
    expect(conflict.body.dns).toMatchObject({ status: 'conflict' });
    expect(writesSince(at).filter((c) => c.path.includes('/dns_records'))).toHaveLength(0);

    const dup = await owner.post(ingress, { rule: { hostname: `vpn.${apex.name}`, service: 'http://localhost:6000' } });
    expect(dup.status).toBe(409);
  });

  test('edits restore redacted credentials and keep other rules intact', async () => {
    const config = await viewer.get(`${tunnels}/${office}/config`);
    const shown = config.body.config.ingress as Array<Record<string, any>>;
    const secureIndex = shown.findIndex((r) => r.hostname === `secure.${apex.name}`);
    expect(shown[secureIndex]!.service).toBe('https://[REDACTED]@internal.local:8443');

    // Edit the credentialed rule: service shown redacted, only the origin settings change.
    const res = await owner.put(`${ingress}/${secureIndex}`, {
      version: config.body.version,
      rule: { hostname: `secure.${apex.name}`, service: shown[secureIndex]!.service, originRequest: { noTLSVerify: false, originServerName: 'internal.local' } },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SVC_SECRET);
    expect((await ingressOf())[secureIndex]).toEqual({
      hostname: `secure.${apex.name}`,
      service: `https://svc:${SVC_SECRET}@internal.local:8443`,
      originRequest: { noTLSVerify: false, originServerName: 'internal.local' },
    });

    // A stale version is refused before anything is written.
    const at = mark();
    const stale = await owner.put(`${ingress}/${secureIndex}`, {
      version: config.body.version,
      rule: { hostname: `secure.${apex.name}`, service: 'http://localhost:1' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('config_changed');
    expect(writesSince(at)).toHaveLength(0);

    // Unrelated garbage with the marker is still refused.
    const bad = await owner.put(`${ingress}/${secureIndex}`, { rule: { hostname: `secure.${apex.name}`, service: 'https://other:[REDACTED]@elsewhere.local' } });
    expect(bad.status).toBe(422);
  });

  test('renaming a hostname moves its DNS route', async () => {
    const index = (await ingressOf()).findIndex((r) => r.hostname === `new.${apex.name}`);
    const res = await owner.put(`${ingress}/${index}`, {
      rule: { hostname: `renamed.${apex.name}`, service: 'http://localhost:3000' },
      dns: { zoneId: apex.id },
      previousDns: { zoneId: apex.id },
    });
    expect(res.status).toBe(200);
    expect(res.body.dns.map((d: any) => [d.hostname, d.status])).toEqual([
      [`new.${apex.name}`, 'deleted'],
      [`renamed.${apex.name}`, 'created'],
    ]);
    expect(await recordsNamed(apex.id, `renamed.${apex.name}`)).toEqual([expect.objectContaining({ type: 'CNAME', content: target })]);
    expect(await recordsNamed(apex.id, `new.${apex.name}`)).toEqual([]);
  });

  test('moves a hostname and updates the catch-all service', async () => {
    const before = (await ingressOf()).map((r) => r.hostname ?? '*');
    const moved = await owner.post(`${ingress}/0/move`, { to: 2 });
    expect(moved.status).toBe(200);
    const after = (await ingressOf()).map((r) => r.hostname ?? '*');
    expect(after[2]).toBe(before[0]);
    expect(after.at(-1)).toBe('*');

    const catchAll = await owner.put(`${ingress}/catch-all`, { service: 'http_status:503' });
    expect(catchAll.status).toBe(200);
    expect((await ingressOf()).at(-1)).toEqual({ service: 'http_status:503' });
    expect((await owner.put(`${ingress}/catch-all`, { service: 'ftp://nope' })).status).toBe(422);
  });

  test('deleting a hostname removes its CNAME only when it points to this tunnel', async () => {
    const index = (await ingressOf()).findIndex((r) => r.hostname === `renamed.${apex.name}`);
    const at = mark();
    const res = await owner.del(`${ingress}/${index}?dnsZoneId=${apex.id}`);
    expect(res.status).toBe(200);
    expect(res.body.removed).toMatchObject({ hostname: `renamed.${apex.name}` });
    expect(res.body.dns).toMatchObject({ status: 'deleted' });
    expect((await ingressOf()).some((r) => r.hostname === `renamed.${apex.name}`)).toBe(false);
    const batch = writesSince(at).find((c) => c.path === `/zones/${apex.id}/dns_records/batch`)!;
    expect(batch.body.deletes).toHaveLength(1);
    expect(h.audits('dns.delete').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });

    // vpn has an A record, not a tunnel CNAME: nothing is deleted in DNS.
    const vpnRecords = await recordsNamed(apex.id, `vpn.${apex.name}`);
    const vpn = (await ingressOf()).findIndex((r) => r.hostname === `vpn.${apex.name}`);
    const skipped = await owner.del(`${ingress}/${vpn}?dnsZoneId=${apex.id}`);
    expect(skipped.body.dns).toMatchObject({ status: 'skipped' });
    expect(await recordsNamed(apex.id, `vpn.${apex.name}`)).toEqual(vpnRecords);
    expect((await owner.del(`${ingress}/99`)).status).toBe(404);
  });

  test('reports the DNS route of every hostname', async () => {
    const res = await viewer.get(`${tunnels}/${office}/hostname-dns`);
    expect(res.status).toBe(200);
    expect(res.body.target).toBe(target);
    const byHost = Object.fromEntries(res.body.routes.map((r: any) => [r.hostname, r.status]));
    expect(byHost[`intranet.${apex.name}`]).toBe('routed');
    expect(byHost['ssh.northwind-labs.example']).toBe('routed');
    expect(byHost[`support.${apex.name}`]).toBe('routed');
    expect(byHost[`secure.${apex.name}`]).toBe('missing');
  });

  test('DNS zone must be writable, in the tunnel account and contain the hostname', async () => {
    const at = mark();
    const otherAccount = await owner.post(ingress, { rule: { hostname: `x.${studio.name}`, service: 'http://localhost:1' }, dns: { zoneId: studio.id } });
    expect(otherAccount.status).toBe(400);
    const outside = await owner.post(ingress, { rule: { hostname: `x.${shop.name}`, service: 'http://localhost:1' }, dns: { zoneId: apex.id } });
    expect(outside.status).toBe(400);
    // A zone operator of the tunnel's account cannot even reach the account's tunnels.
    expect((await zoneOperator.post(ingress, { rule: { hostname: `z.${apex.name}`, service: 'http://localhost:1' }, dns: { zoneId: apex.id } })).status).toBe(404);
    expect(writesSince(at)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------
// Private networks
// ---------------------------------------------------------------------------------------
describe('private networks', () => {
  test('CIDR validation', () => {
    for (const ok of ['10.0.0.0/8', '192.168.1.10/32', '2001:db8::/32', '::/0', 'fd00::1/128']) expect({ ok, valid: isCidr(ok) }).toEqual({ ok, valid: true });
    for (const bad of ['10.0.0.0', '10.0.0.256/8', '10.0.0.0/33', '2001:db8::/129', 'example.com/24', '1:2:3:4:5:6:7:8:9/64', '1:2:3/64', '1::2::3/64']) {
      expect({ bad, valid: isCidr(bad) }).toEqual({ bad, valid: false });
    }
  });

  test('lists, adds, updates and deletes tunnel routes', async () => {
    const routes = `${tunnels}/${office}/routes`;
    const raw = (await upstream('GET', `/accounts/${nw.id}/teamnet/routes?tunnel_id=${office}`)).result as any[];
    expect(raw.length).toBeGreaterThan(0);
    const list = await viewer.get(routes);
    expect(list.status).toBe(200);
    expect(list.body.routes).toEqual(raw.map((r) => expect.objectContaining({ id: r.id, network: r.network, tunnelId: office, virtualNetworkId: r.virtual_network_id })));
    expect(query(h.calls.at(-1)!).get('tunnel_id')).toBe(office);

    const vnets = await viewer.get(`/api/accounts/${nw.id}/virtual-networks`);
    const defaultVnet = vnets.body.virtualNetworks.find((v: any) => v.isDefault);
    expect(defaultVnet).toMatchObject({ name: 'default' });
    expect(vnets.body.virtualNetworks.length).toBeGreaterThan(1);

    expect((await owner.post(routes, { network: '10.0.0.0' })).status).toBe(400);
    const at = mark();
    const created = await owner.post(routes, { network: '192.168.50.0/24', comment: 'lab', virtualNetworkId: defaultVnet.id });
    expect(created.status).toBe(201);
    expect(writesSince(at)[0]!.body).toEqual({ network: '192.168.50.0/24', tunnel_id: office, comment: 'lab', virtual_network_id: defaultVnet.id });

    const id = created.body.route.id;
    const patched = await owner.patch(`${routes}/${id}`, { comment: 'lab network' });
    expect(patched.status).toBe(200);
    expect(patched.body.route.comment).toBe('lab network');

    // A route of another tunnel cannot be removed through this one.
    const [foreign] = (await upstream('GET', `/accounts/${nw.id}/teamnet/routes?tunnel_id=${warehouse}`)).result;
    expect((await owner.del(`${routes}/${foreign.id}`)).status).toBe(404);
    expect((await upstream('GET', `/accounts/${nw.id}/teamnet/routes/${foreign.id}`)).success).toBe(true);

    const deleted = await owner.del(`${routes}/${id}`);
    expect(deleted.status).toBe(200);
    expect((await upstream('GET', `/accounts/${nw.id}/teamnet/routes/${id}`)).success).toBe(false);
    for (const action of ['tunnel.route.create', 'tunnel.route.update', 'tunnel.route.delete']) {
      expect(h.audits(action)).toEqual([expect.objectContaining({ status: 'ok', targetScope: `account:${nw.id}` })]);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------------------
describe('email routing operations', () => {
  const email = (zoneId: string) => `/api/zones/${zoneId}/email-routing`;

  test('compares the required DNS records with the live zone', async () => {
    // The shop runs its own mail server: no routing MX, a foreign SPF, no routing DKIM, its own MX hosts.
    const res = await viewer.get(`${email(shop.id)}/dns`);
    expect(res.status).toBe(200);
    const state = Object.fromEntries(res.body.records.map((r: any) => [`${r.type} ${r.name} ${r.content.replace(/"/g, '').slice(0, 20)}`, r.state]));
    expect(state).toEqual({
      [`MX ${shop.name} route1.mx.cloudflare`]: 'missing',
      [`MX ${shop.name} route2.mx.cloudflare`]: 'missing',
      [`MX ${shop.name} route3.mx.cloudflare`]: 'missing',
      [`TXT ${shop.name} v=spf1 include:_spf.`]: 'mismatch',
      [`TXT cf2024-1._domainkey.${shop.name} v=DKIM1; k=rsa; p=MI`]: 'missing',
    });
    const [liveSpf] = (await recordsNamed(shop.id, shop.name)).filter((r) => r.type === 'TXT' && r.content.includes('v=spf1'));
    const spf = res.body.records.find((r: any) => r.type === 'TXT' && r.content.includes('v=spf1'));
    expect(spf.current).toEqual([expect.objectContaining({ id: liveSpf!.id })]);
    const liveMx = (await recordsNamed(shop.id, shop.name)).filter((r) => r.type === 'MX');
    expect(res.body.extra.map((r: any) => r.content).sort()).toEqual(liveMx.map((r) => r.content).sort());

    // Where Email Routing is on, every record is in place.
    const routed = await viewer.get(`${email(apex.id)}/dns`);
    expect(routed.body.records.map((r: any) => r.state)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  });

  test('enables and disables Email Routing through the DNS endpoint', async () => {
    const at = mark();
    const enabled = await shopOperator.post(`${email(shop.id)}/enable`);
    expect(enabled.status).toBe(200);
    expect(enabled.body.settings).toMatchObject({ enabled: true, status: 'ready', supportSubaddress: false });
    const disabled = await shopOperator.post(`${email(shop.id)}/disable`);
    expect(disabled.body.settings).toMatchObject({ enabled: false });
    expect(writesSince(at).map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', `/zones/${shop.id}/email/routing/dns`, { name: shop.name }],
      ['DELETE', `/zones/${shop.id}/email/routing/dns`, { name: shop.name }],
    ]);
    expect(h.audits('email_routing.enable')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `zone:${shop.id}` })]);
    expect(h.audits('email_routing.disable')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `zone:${shop.id}` })]);

    expect((await shopOperator.post(`${email(shop.id)}/dns`)).status).toBe(200);
    expect((await shopOperator.post(`${email(shop.id)}/dns/unlock`)).status).toBe(200);
    const sub = await shopOperator.patch(`${email(shop.id)}/settings`, { supportSubaddress: true });
    expect(sub.body.settings.supportSubaddress).toBe(true);
    expect(h.calls.at(-1)!.body).toEqual({ support_subaddress: true });
    // A zone operator of another zone does not see this one.
    expect((await zoneOperator.post(`${email(shop.id)}/disable`)).status).toBe(404);
  });

  test('reads and updates the catch-all rule', async () => {
    const read = await viewer.get(`${email(apex.id)}/catch-all`);
    // Copied before the matcher below: a matcher must not see (or touch) what gets written back.
    const original = structuredClone(read.body.rule);
    expect(read.body.rule).toMatchObject({ enabled: true, actions: [{ type: 'forward', value: [expect.stringContaining('@')] }] });

    expect((await owner.put(`${email(apex.id)}/catch-all`, { enabled: true, action: { type: 'forward', value: [] } })).status).toBe(400);
    const at = mark();
    const res = await zoneOperator.put(`${email(apex.id)}/catch-all`, { enabled: false, action: { type: 'drop' } });
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ enabled: false, actions: [{ type: 'drop', value: [] }] });
    expect(writesSince(at)[0]!.body).toEqual({ enabled: false, matchers: [{ type: 'all' }], actions: [{ type: 'drop' }] });
    expect(h.audits('email_routing.catch_all.update').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });

    // Cloudflare refuses an unverified destination; the refusal is audited.
    const unverified = await zoneOperator.put(`${email(apex.id)}/catch-all`, { enabled: true, action: { type: 'forward', value: ['nobody@unverified.example'] } });
    expect(unverified.status).toBe(502);
    expect(unverified.body.cfStatus).toBe(400);
    expect(h.audits('email_routing.catch_all.update').at(-1)).toMatchObject({ status: 'error' });

    const restored = await zoneOperator.put(`${email(apex.id)}/catch-all`, { enabled: true, name: original.name, action: original.actions[0] });
    expect(restored.body.rule).toMatchObject({ enabled: true, actions: original.actions });
  });

  test('toggles a rule in place; Worker-owned rules are refused', async () => {
    const list = await viewer.get(email(apex.id));
    const rule = list.body.rules.find((r: any) => r.enabled && r.source !== 'wrangler' && r.actions[0].type === 'forward');
    const wrangler = list.body.rules.find((r: any) => r.source === 'wrangler');
    expect(wrangler).toBeDefined();

    const at = mark();
    const res = await zoneOperator.patch(`${email(apex.id)}/rules/${rule.id}`, { enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ id: rule.id, enabled: false, matchers: rule.matchers });
    expect(writesSince(at)[0]!.body).toEqual({
      actions: rule.actions,
      matchers: [{ type: 'literal', field: 'to', value: rule.matchers[0].value }],
      enabled: false,
      name: rule.name,
      priority: rule.priority,
    });
    expect((await zoneOperator.patch(`${email(apex.id)}/rules/${wrangler.id}`, { enabled: false })).status).toBe(409);
    expect((await zoneOperator.patch(`${email(apex.id)}/rules/${rule.id}`, { enabled: true })).body.rule.enabled).toBe(true);
  });

  test('adds and deletes destination addresses', async () => {
    const addresses = `/api/accounts/${nw.id}/email-routing/addresses`;
    expect((await owner.post(addresses, { email: 'not-an-email' })).status).toBe(400);
    const at = mark();
    const created = await accountOperator.post(addresses, { email: 'new@example.org' });
    expect(created.status).toBe(201);
    expect(created.body.address).toMatchObject({ email: 'new@example.org', verified: null });
    expect(writesSince(at)[0]).toMatchObject({ method: 'POST', path: `/accounts/${nw.id}/email/routing/addresses`, body: { email: 'new@example.org' } });

    const id = created.body.address.id;
    const deleted = await accountOperator.del(`${addresses}/${id}`);
    expect(deleted.status).toBe(200);
    expect((await viewer.get(addresses)).body.addresses.some((a: any) => a.id === id)).toBe(false);
    expect(h.audits('email_routing.address.create')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `account:${nw.id}` })]);
    expect(h.audits('email_routing.address.delete')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `account:${nw.id}` })]);

    // Zone-scoped operators manage their zone's rules but not account-level addresses.
    expect((await zoneOperator.post(addresses, { email: 'z@example.org' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// Capability denial
// ---------------------------------------------------------------------------------------
describe('capability denial without dns:write', () => {
  test('viewers cannot change tunnels, routes or Email Routing', async () => {
    const [route] = (await upstream('GET', `/accounts/${nw.id}/teamnet/routes?tunnel_id=${office}`)).result;
    const [address] = (await upstream('GET', `/accounts/${nw.id}/email/routing/addresses`)).result;
    const [rule] = (await upstream('GET', `/zones/${apex.id}/email/routing/rules`)).result;
    const t = `${tunnels}/${office}`;
    const e = `/api/zones/${apex.id}/email-routing`;
    const at = mark();
    const attempts: Array<[string, Promise<{ status: number }>]> = [
      ['create tunnel', viewer.post(tunnels, { name: 'x' })],
      ['rename tunnel', viewer.patch(t, { name: 'x' })],
      ['delete tunnel', viewer.del(`${t}?cleanup=true`)],
      ['token', viewer.post(`${t}/token`)],
      ['cleanup', viewer.del(`${t}/connections`)],
      ['add hostname', viewer.post(`${t}/ingress`, { rule: { hostname: `v.${apex.name}`, service: 'http://localhost:1' } })],
      ['edit hostname', viewer.put(`${t}/ingress/0`, { rule: { hostname: `v.${apex.name}`, service: 'http://localhost:1' } })],
      ['delete hostname', viewer.del(`${t}/ingress/0`)],
      ['move hostname', viewer.post(`${t}/ingress/0/move`, { to: 1 })],
      ['catch-all', viewer.put(`${t}/ingress/catch-all`, { service: 'http_status:404' })],
      ['add route', viewer.post(`${t}/routes`, { network: '10.1.0.0/16' })],
      ['delete route', viewer.del(`${t}/routes/${route.id}`)],
      ['add address', viewer.post(`/api/accounts/${nw.id}/email-routing/addresses`, { email: 'v@example.org' })],
      ['delete address', viewer.del(`/api/accounts/${nw.id}/email-routing/addresses/${address.id}`)],
      ['enable', viewer.post(`${e}/enable`)],
      ['disable', viewer.post(`${e}/disable`)],
      ['repair dns', viewer.post(`${e}/dns`)],
      ['settings', viewer.patch(`${e}/settings`, { supportSubaddress: false })],
      ['catch-all rule', viewer.put(`${e}/catch-all`, { enabled: false, action: { type: 'drop' } })],
      ['toggle rule', viewer.patch(`${e}/rules/${rule.id}`, { enabled: true })],
    ];
    for (const [name, pending] of attempts) {
      expect({ name, status: (await pending).status }).toEqual({ name, status: 403 });
    }
    expect(writesSince(at)).toHaveLength(0);
  });

  test('zone-scoped users cannot reach tunnels; operators of another account see nothing', async () => {
    expect((await zoneOperator.get(`${tunnels}/${office}/connectors`)).status).toBe(404);
    expect((await accountOperator.post(`/api/accounts/${aurora.id}/tunnels`, { name: 'x' })).status).toBe(404);
  });

  test('restoreWithheld only restores values that match the stored secret', () => {
    const real = { service: 'https://u:p@h', originRequest: { proxyAddress: 'http://a:b@proxy', api_key: 'k' } };
    expect(restoreWithheld({ service: 'https://[REDACTED]@h', originRequest: { proxyAddress: 'http://[REDACTED]@proxy' } }, real)).toEqual({
      service: 'https://u:p@h',
      originRequest: { proxyAddress: 'http://a:b@proxy', api_key: 'k' },
    });
    expect(restoreWithheld({ service: 'https://[REDACTED]@other' }, real)).toEqual({ service: 'https://[REDACTED]@other' });
  });
});
