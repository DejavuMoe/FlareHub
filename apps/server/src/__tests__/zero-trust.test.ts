import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Zero Trust networking basics against the demo's fake Cloudflare: Northwind (three virtual networks, 25 WARP
// devices, an enrollment policy), Aurora (two devices, no enrollment policy) and Kite Labs (no Zero Trust
// organization).
const h = await demoHarness('zero-trust');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const zt = (accountId: string) => `/api/accounts/${accountId}/zero-trust`;
const vnets = (accountId: string) => `/api/accounts/${accountId}/virtual-networks`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const operator = await h.user('operator', { account: northwind.id });
const admin = await h.user('admin', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const createdVnets: string[] = [];
const revokedDevices: string[] = [];
let originalDefault = '';

afterAll(async () => {
  if (originalDefault) await owner.patch(`${vnets(northwind.id)}/${originalDefault}`, { isDefault: true });
  for (const id of createdVnets) await owner.del(`${vnets(northwind.id)}/${id}`);
  if (revokedDevices.length) await owner.post(`${zt(northwind.id)}/devices/unrevoke`, { deviceIds: revokedDevices });
  await owner.patch(`${zt(northwind.id)}/device-profile`, { switchLocked: true, allowUpdates: true });
  h.cleanup();
});

describe('virtual networks', () => {
  test('lists networks with the routes each holds, the default first', async () => {
    const res = await viewer.get(vnets(northwind.id));
    expect(res.status).toBe(200);
    const list = res.body.virtualNetworks;
    expect(list.map((v: any) => v.name)).toEqual(['default', 'staging-lab', 'warehouse']);
    expect(list.map((v: any) => v.routeCount)).toEqual([3, 0, 1]);
    expect(list[0].isDefault).toBe(true);
    originalDefault = list[0].id;
    const routes = await viewer.get(`${vnets(northwind.id)}/${list[2].id}/routes`);
    expect(routes.body.routes.map((r: any) => r.network)).toEqual(['192.168.40.0/22']);
    expect((await viewer.get(`${vnets(northwind.id)}/00000000-0000-4000-a000-000000000000/routes`)).status).toBe(404);
  });

  test('validates and authorizes writes before Cloudflare sees them', async () => {
    const before = h.writes('/teamnet/virtual_networks').length;
    expect((await viewer.post(vnets(northwind.id), { name: 'x' })).status).toBe(403);
    const bad = await operator.post(vnets(northwind.id), { name: '  ', comment: 'x'.repeat(257), surprise: true });
    expect(bad.status).toBe(400);
    expect((await operator.post(vnets(northwind.id), { name: '' })).body.issues[0]).toMatchObject({ path: 'name' });
    expect((await operator.patch(`${vnets(northwind.id)}/${originalDefault}`, {})).status).toBe(400);
    // A network stops being the default only when another one becomes it.
    expect((await operator.patch(`${vnets(northwind.id)}/${originalDefault}`, { isDefault: false })).status).toBe(400);
    expect(h.writes('/teamnet/virtual_networks')).toHaveLength(before);
    expect((await owner.get(vnets(aurora.id))).status).toBe(200);
    expect((await viewer.get(vnets(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('creates, renames and makes a network the default', async () => {
    const res = await operator.post(vnets(northwind.id), { name: 'qa-lab', comment: '  QA bench  ' });
    expect(res.status).toBe(201);
    expect(res.body.virtualNetwork).toMatchObject({ name: 'qa-lab', comment: 'QA bench', isDefault: false, routeCount: 0 });
    const id = res.body.virtualNetwork.id;
    createdVnets.push(id);
    expect(h.writes('/teamnet/virtual_networks').at(-1)).toMatchObject({ method: 'POST', body: { name: 'qa-lab', comment: 'QA bench', is_default_network: false } });
    expect(h.audits('tunnel.vnet.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });

    const taken = await operator.post(vnets(northwind.id), { name: 'qa-lab' });
    expect(taken.status).toBe(502);
    expect(taken.body.error).toContain('already exists');

    const renamed = await operator.patch(`${vnets(northwind.id)}/${id}`, { name: 'qa-bench', comment: '' });
    expect(renamed.body.virtualNetwork).toMatchObject({ name: 'qa-bench', comment: null });
    expect(h.audits('tunnel.vnet.update').at(-1)!.summary).toContain('renamed to qa-bench');

    const made = await operator.patch(`${vnets(northwind.id)}/${id}`, { isDefault: true });
    expect(made.body.virtualNetwork.isDefault).toBe(true);
    expect(h.writes('/teamnet/virtual_networks').at(-1)!.body).toEqual({ is_default_network: true });
    const list = (await viewer.get(vnets(northwind.id))).body.virtualNetworks;
    expect(list.filter((v: any) => v.isDefault).map((v: any) => v.id)).toEqual([id]);
    // Routes created without a network still count against the old default by id.
    expect(list.find((v: any) => v.id === originalDefault).routeCount).toBe(3);
    expect((await operator.patch(`${vnets(northwind.id)}/${originalDefault}`, { isDefault: true })).status).toBe(200);
  });

  test('a network still in use is refused, with the routes that hold it', async () => {
    const warehouse = (await viewer.get(vnets(northwind.id))).body.virtualNetworks.find((v: any) => v.name === 'warehouse');
    const refused = await operator.del(`${vnets(northwind.id)}/${warehouse.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'vnet_in_use', routes: [expect.objectContaining({ network: '192.168.40.0/22' })] });
    expect(refused.body.cfErrors[0].message).toContain('in use');
    expect(h.audits('tunnel.vnet.delete').at(-1)).toMatchObject({ status: 'error' });

    const defaultRefused = await operator.del(`${vnets(northwind.id)}/${originalDefault}`);
    expect(defaultRefused.status).toBe(409);
    expect(defaultRefused.body.code).toBe('vnet_default');
  });

  test('deletes an unused network', async () => {
    const id = createdVnets.pop()!;
    expect((await viewer.del(`${vnets(northwind.id)}/${id}`)).status).toBe(403);
    const res = await operator.del(`${vnets(northwind.id)}/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id, deleted: true });
    expect(h.audits('tunnel.vnet.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await operator.del(`${vnets(northwind.id)}/${id}`)).status).toBe(404);
    expect((await viewer.get(vnets(northwind.id))).body.virtualNetworks).toHaveLength(3);
  });
});

describe('Zero Trust organization', () => {
  test('tells whether Zero Trust is set up', async () => {
    expect((await viewer.get(zt(northwind.id))).body.organization).toEqual({
      available: true, name: 'Northwind Trading', authDomain: 'northwind.cloudflareaccess.com', teamName: 'northwind',
    });
    const none = await owner.get(zt(kite.id));
    expect(none.status).toBe(200);
    expect(none.body.organization).toMatchObject({ available: false, reason: 'not_set_up' });
    // Devices themselves are refused by Cloudflare there.
    expect((await owner.get(`${zt(kite.id)}/devices`)).status).toBe(502);
  });

  test('a credential that may not read Zero Trust is told apart', async () => {
    const restore = h.override('GET', /\/access\/organizations$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await owner.get(zt(northwind.id));
    restore();
    expect(res.body.organization).toMatchObject({ available: false, reason: 'no_permission' });
  });
});

describe('devices', () => {
  test('lists every device with search, filters and cursor pages', async () => {
    expect((await h.anonymous().get(`${zt(northwind.id)}/devices`)).status).toBe(401);
    const first = await viewer.get(`${zt(northwind.id)}/devices?sort=name&order=asc&perPage=10`);
    expect(first.status).toBe(200);
    expect(first.body.devices).toHaveLength(10);
    expect(first.body.totalCount).toBe(25);
    expect(first.body.cursor).toBeString();
    expect(h.calls.at(-1)!.search).toContain('active_registrations=include');
    const pages = [first.body.devices];
    let cursor = first.body.cursor;
    while (cursor) {
      const next = await viewer.get(`${zt(northwind.id)}/devices?sort=name&order=asc&perPage=10&cursor=${encodeURIComponent(cursor)}`);
      pages.push(next.body.devices);
      cursor = next.body.cursor;
    }
    const all = pages.flat();
    expect(all).toHaveLength(25);
    expect(new Set(all.map((d: any) => d.deviceType))).toEqual(new Set(['windows', 'mac', 'linux', 'ios', 'android', 'chromeos']));
    const revoked = all.filter((d: any) => d.revoked);
    expect(revoked.map((d: any) => d.name)).toEqual(['NW-LT-007']);
    const stale = all.find((d: any) => d.name === 'NW-LT-014');
    expect(Date.now() - Date.parse(stale.lastSeenAt)).toBeGreaterThan(59 * 86_400_000);
    expect(all.find((d: any) => d.name === 'NW-MB-003')).toMatchObject({ userEmail: 'sam@northwind.example', clientVersion: '2026.11.512.0', profileName: 'Default', activeRegistrations: 1 });

    const found = await viewer.get(`${zt(northwind.id)}/devices?search=riley`);
    expect(found.body.devices.map((d: any) => d.name).sort()).toEqual(['NW-LT-001', 'Riley iPhone']);
    const onlyRevoked = await viewer.get(`${zt(northwind.id)}/devices?status=revoked`);
    expect(onlyRevoked.body.devices.map((d: any) => d.name)).toEqual(['NW-LT-007']);
    expect((await viewer.get(`${zt(northwind.id)}/devices?status=lost`)).status).toBe(400);
    expect((await viewer.get(`${zt(northwind.id)}/devices?perPage=500`)).status).toBe(400);
  });

  test('a device detail carries its registrations', async () => {
    const kiosk = (await viewer.get(`${zt(northwind.id)}/devices?search=KIOSK`)).body.devices[0];
    expect(kiosk.multiuser).toBe(true);
    const res = await viewer.get(`${zt(northwind.id)}/devices/${kiosk.id}`);
    expect(res.status).toBe(200);
    expect(res.body.device).toMatchObject({ name: 'NW-KIOSK-01', model: 'ThinkPad T14 Gen 4', manufacturer: 'Lenovo' });
    expect(res.body.device.serialNumber).toBeString();
    expect(res.body.registrations.map((r: any) => r.userEmail).sort()).toEqual(['frontdesk@northwind.example', 'jamie@northwind.example']);
    expect(res.body.registrations[0]).toMatchObject({ profileName: 'Default', profileIsDefault: true, registrationType: 'warp' });
    expect(res.body.registrations[0].virtualIpv4).toMatch(/^100\.96\./);
    expect(JSON.stringify(res.body)).not.toContain('"key"');
    expect((await viewer.get(`${zt(northwind.id)}/devices/no-such-device`)).status).toBe(404);
  });

  test('revoking needs zone:manage and is checked first', async () => {
    const before = h.writes('/devices/').length;
    const url = `${zt(northwind.id)}/devices/revoke`;
    expect((await viewer.post(url, { deviceIds: ['a'] })).status).toBe(403);
    expect((await operator.post(url, { deviceIds: ['a'] })).status).toBe(403);
    expect((await admin.post(url, { deviceIds: [] })).status).toBe(400);
    expect((await admin.post(url, { deviceIds: ['../etc'] })).status).toBe(400);
    expect((await admin.post(url, { deviceIds: Array.from({ length: 51 }, (_, i) => `d${i}`) })).status).toBe(400);
    expect(h.writes('/devices/')).toHaveLength(before);
  });

  test('revokes and unrevokes devices, one audit entry each', async () => {
    const list = (await viewer.get(`${zt(northwind.id)}/devices?sort=name&order=asc&search=NW-MB`)).body.devices;
    const ids = list.slice(0, 2).map((d: any) => d.id);
    const res = await admin.post(`${zt(northwind.id)}/devices/revoke`, { deviceIds: [...ids, 'missing-device'] });
    expect(res.status).toBe(200);
    revokedDevices.push(...ids);
    expect(res.body.revoked).toEqual(ids);
    expect(res.body.failed).toEqual([expect.objectContaining({ id: 'missing-device', error: 'Device not found' })]);
    expect(h.writes('/revoke').slice(-2).map((call) => call.path)).toEqual(ids.map((id: string) => `/accounts/${northwind.id}/devices/physical-devices/${id}/revoke`));
    expect(h.audits('zero_trust.device.revoke').slice(-2).map((row) => row.summary)).toEqual([
      `Revoked WARP device ${list[0].name} (${list[0].userEmail})`, `Revoked WARP device ${list[1].name} (${list[1].userEmail})`,
    ]);
    const after = await viewer.get(`${zt(northwind.id)}/devices/${ids[0]}`);
    expect(after.body.device.revoked).toBe(true);
    expect(after.body.registrations[0].revokedAt).toBeString();

    const back = await admin.post(`${zt(northwind.id)}/devices/unrevoke`, { deviceIds: ids });
    expect(back.body.unrevoked).toEqual(ids);
    revokedDevices.length = 0;
    expect(h.writes('/registrations/unrevoke').at(-2)!.search).toBe(`?id=${after.body.registrations[0].id}`);
    expect(h.audits('zero_trust.device.unrevoke').at(-1)!.summary).toContain('1 registration');
    expect((await viewer.get(`${zt(northwind.id)}/devices/${ids[0]}`)).body.device.revoked).toBe(false);
  });

  test('a batch where every device fails is an error', async () => {
    const res = await admin.post(`${zt(northwind.id)}/devices/revoke`, { deviceIds: ['missing-a', 'missing-b'] });
    expect(res.status).toBe(404);
  });

  test('Cloudflare refusals pass through', async () => {
    const id = (await viewer.get(`${zt(northwind.id)}/devices?search=NW-LT-024`)).body.devices[0].id;
    const restore = h.override('POST', /\/physical-devices\/[^/]+\/revoke$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await admin.post(`${zt(northwind.id)}/devices/revoke`, { deviceIds: [id] });
    restore();
    expect(res.status).toBe(502);
    expect(res.body.cfErrors[0]).toMatchObject({ code: 10000 });
    expect(h.audits('zero_trust.device.revoke').at(-1)).toMatchObject({ status: 'error' });
  });
});

describe('enrollment and the default device profile', () => {
  test('enrollment permissions come from the warp Access application, in precedence order', async () => {
    const res = await viewer.get(`${zt(northwind.id)}/enrollment`);
    expect(res.status).toBe(200);
    const { enrollment } = res.body;
    expect(enrollment.appId).toBeString();
    expect(enrollment.policies.map((p: any) => p.name)).toEqual(['Northwind staff', 'Contractors on managed laptops']);
    expect(enrollment.policies[0]).toMatchObject({
      decision: 'allow', include: [{ kind: 'email_domain', value: 'northwind.example' }], exclude: [{ kind: 'email', value: 'taylor@northwind.example' }],
    });
    expect(enrollment.policies[1].require[0].kind).toBe('device_posture');
    const none = await owner.get(`${zt(aurora.id)}/enrollment`);
    expect(none.body.enrollment).toEqual({ appId: null, sessionDuration: null, policies: [] });
  });

  test('shows the default profile and changes its main toggles', async () => {
    const res = await viewer.get(`${zt(northwind.id)}/device-profile`);
    expect(res.body.profile).toMatchObject({
      switchLocked: true, allowedToLeave: false, allowUpdates: true, autoConnect: 900, splitTunnelMode: 'exclude', splitTunnelCount: 17, fallbackDomainCount: 15,
    });
    expect((await operator.patch(`${zt(northwind.id)}/device-profile`, { switchLocked: false })).status).toBe(403);
    expect((await admin.patch(`${zt(northwind.id)}/device-profile`, {})).status).toBe(400);
    expect((await admin.patch(`${zt(northwind.id)}/device-profile`, { autoConnect: 0 })).status).toBe(400);
    const changed = await admin.patch(`${zt(northwind.id)}/device-profile`, { switchLocked: false, allowUpdates: false });
    expect(changed.status).toBe(200);
    expect(changed.body.profile).toMatchObject({ switchLocked: false, allowUpdates: false, autoConnect: 900 });
    expect(h.writes('/devices/policy').at(-1)).toMatchObject({ method: 'PATCH', body: { switch_locked: false, allow_updates: false } });
    expect(h.audits('zero_trust.device_profile.update').at(-1)!.summary).toBe('Default device profile: switch_locked off, allow_updates off');
  });
});
