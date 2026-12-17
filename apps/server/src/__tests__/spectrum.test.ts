import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Spectrum against the demo's fake Cloudflare: Northwind's apex (Enterprise) has an SSH app with two direct origins
// and a Minecraft port range behind an origin hostname; Kite's Pro zone has none and may only proxy SSH and
// Minecraft; Aurora is not entitled.
const h = await demoHarness('spectrum');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const apex = zoneByName('northwind.example');
const kite = zoneByName('kitelabs.example');
const aurora = zoneByName('aurora-press.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/spectrum`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { zone: apex.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: Array<{ zoneId: string; id: string }> = [];

afterAll(async () => {
  for (const { zoneId, id } of created) await owner.del(`${base(zoneId)}/apps/${id}`);
  h.cleanup();
});

const GAME = {
  dnsName: 'game.northwind.example', transport: 'udp', edgePorts: '27015-27020', originKind: 'direct', originAddresses: ['192.0.2.50', '2001:db8::50'], originPorts: '27015-27020',
  proxyProtocol: 'simple',
};

describe('Spectrum applications', () => {
  test('lists apps with protocol, origin and edge settings, and the plan presets', async () => {
    expect((await h.anonymous().get(base(apex.id))).status).toBe(401);
    const res = await viewer.get(base(apex.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.apps.map((app: any) => app.dnsName)).toEqual(['play.northwind.example', 'ssh.northwind.example']);
    const [minecraft, ssh] = res.body.apps;
    expect(ssh).toMatchObject({
      protocol: 'tcp/22', transport: 'tcp', edgePorts: '22', ipFirewall: true, argoSmartRouting: false, edgeIps: { type: 'dynamic', connectivity: 'all' },
      origin: { kind: 'direct', addresses: ['192.0.2.10', '192.0.2.11'], ports: '22' },
    });
    expect(minecraft).toMatchObject({ edgePorts: '25565-25575', argoSmartRouting: true, origin: { kind: 'dns', name: 'mc-origin.northwind.example', ports: '25565-25575' }, edgeIps: { connectivity: 'ipv4' } });
    expect(res.body.presets.map((preset: any) => preset.name)).toEqual(['ssh', 'minecraft', 'rdp']);
    expect((await owner.get(base(kite.id))).body).toMatchObject({ available: true, apps: [], presets: [{ name: 'ssh' }, { name: 'minecraft' }] });
  });

  test('a zone without Spectrum answers unavailable with the reason', async () => {
    const res = await owner.get(base(aurora.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false });
    expect(res.body.message).toContain('not enabled');
  });

  test('validates ports, origins and transport options before Cloudflare sees them', async () => {
    const before = h.writes('/spectrum').length;
    const url = `${base(apex.id)}/apps`;
    expect((await viewer.post(url, GAME)).status).toBe(403);
    expect((await operator.post(url, GAME)).status).toBe(403);
    const ports = await admin.post(url, { ...GAME, edgePorts: '70000', originPorts: '30-20' });
    expect(ports.status).toBe(400);
    expect(ports.body.issues.map((issue: any) => [issue.path, issue.params?.key])).toEqual(expect.arrayContaining([['edgePorts', 'portRange'], ['originPorts', 'portRange']]));
    const width = await admin.post(url, { ...GAME, originPorts: '27015-27016' });
    expect(width.body.issues[0]).toMatchObject({ path: 'originPorts', params: { key: 'rangeSize' } });
    const udp = await admin.post(url, { ...GAME, ipFirewall: true, tls: 'full', proxyProtocol: 'v2' });
    expect(udp.body.issues.map((issue: any) => issue.path).sort()).toEqual(['ipFirewall', 'proxyProtocol', 'tls']);
    const origin = await admin.post(url, { ...GAME, originKind: 'dns', originName: 'not a host' });
    expect(origin.body.issues[0]).toMatchObject({ path: 'originName', params: { key: 'hostname' } });
    expect((await admin.post(url, { ...GAME, originAddresses: ['300.1.1.1'] })).status).toBe(400);
    expect(h.writes('/spectrum')).toHaveLength(before);
  });

  test('creates, edits and deletes an app', async () => {
    const res = await admin.post(`${base(apex.id)}/apps`, GAME);
    expect(res.status).toBe(201);
    expect(res.body.app).toMatchObject({ protocol: 'udp/27015-27020', proxyProtocol: 'simple', origin: { kind: 'direct', addresses: ['192.0.2.50', '2001:db8::50'], ports: '27015-27020' } });
    const id = res.body.app.id;
    created.push({ zoneId: apex.id, id });
    expect(h.writes('/spectrum/apps').at(-1)).toMatchObject({
      method: 'POST',
      body: {
        protocol: 'udp/27015-27020', dns: { type: 'CNAME', name: 'game.northwind.example' }, edge_ips: { type: 'dynamic', connectivity: 'all' },
        origin_direct: ['udp://192.0.2.50:27015-27020', 'udp://[2001:db8::50]:27015-27020'], proxy_protocol: 'simple', traffic_type: 'direct',
      },
    });
    expect(h.audits('spectrum.app.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });

    const edited = await admin.put(`${base(apex.id)}/apps/${id}`, {
      ...GAME, transport: 'tcp', edgePorts: '2222', originKind: 'dns', originName: 'origin.northwind.example', originPorts: '22', proxyProtocol: 'v1', ipFirewall: true, argoSmartRouting: true,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.app).toMatchObject({ protocol: 'tcp/2222', origin: { kind: 'dns', name: 'origin.northwind.example', ports: '22' }, ipFirewall: true, argoSmartRouting: true });
    const sent = h.writes(`/spectrum/apps/${id}`).at(-1)!;
    expect(sent).toMatchObject({ method: 'PUT', body: { origin_dns: { name: 'origin.northwind.example', type: '' }, origin_port: 22 } });
    expect((sent.body as any).origin_direct).toBeUndefined();

    // A port another app of the same name listens on is Cloudflare's to refuse.
    const clash = await admin.post(`${base(apex.id)}/apps`, { ...GAME, dnsName: 'ssh.northwind.example', transport: 'tcp', edgePorts: '22', originPorts: '22', proxyProtocol: 'off' });
    expect(clash.status).toBe(502);
    expect(clash.body.error).toContain('already listens');

    expect((await admin.del(`${base(apex.id)}/apps/${id}`)).status).toBe(204);
    created.pop();
    expect(h.audits('spectrum.app.delete').at(-1)!.summary).toContain('game.northwind.example tcp/2222');
    expect((await admin.del(`${base(apex.id)}/apps/${id}`)).status).toBe(404);
  });

  test('a Pro zone may proxy SSH but not other ports', async () => {
    const ssh = await owner.post(`${base(kite.id)}/apps`, {
      dnsName: 'ssh.kitelabs.example', transport: 'tcp', edgePorts: '22', originKind: 'direct', originAddresses: ['198.51.100.20'], originPorts: '22',
    });
    expect(ssh.status).toBe(201);
    created.push({ zoneId: kite.id, id: ssh.body.app.id });
    const refused = await owner.post(`${base(kite.id)}/apps`, {
      dnsName: 'db.kitelabs.example', transport: 'tcp', edgePorts: '5432', originKind: 'direct', originAddresses: ['198.51.100.20'], originPorts: '5432',
    });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('not available on the pro plan');
    expect(h.audits('spectrum.app.create').at(-1)).toMatchObject({ status: 'error' });
  });
});
