import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// DNS settings against the demo's fake Cloudflare: Northwind's Enterprise zone (SOA and NS TTL are editable, it
// sends zone transfers to two peers) and the account's custom nameserver set 1 (ns1/ns2.northwind-dns.example).
const h = await demoHarness('dns-settings');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const main = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const base = `/api/zones/${main.id}/dns-settings`;
const accountBase = `/api/accounts/${northwind.id}/dns/custom-nameservers`;
const patches = () => h.writes('/dns_settings');

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: main.id });
// A zone binding can edit the zone's DNS but not the account's nameservers.
const operator = await h.user('operator', { zone: main.id });

afterAll(async () => {
  // The fake is shared by every test file of the run: put the zone back as it was seeded.
  await owner.request('PATCH', `${base}?confirm=true`, {
    flattenAllCnames: false, nsTtl: 86400, nameservers: { type: 'cloudflare.standard' }, soa: { rname: 'dns.cloudflare.com', ttl: 3600 },
  });
  h.cleanup();
});

describe('DNS settings', () => {
  test('reads the settings with the assigned nameservers and the account custom nameserver sets', async () => {
    expect((await h.anonymous().get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.zone).toEqual({ name: main.name, plan: 'enterprise', type: 'full', accountId: northwind.id });
    expect(res.body.canManageNameservers).toBe(false);
    expect((await owner.get(base)).body.canManageNameservers).toBe(true);
    expect((await operator.get(base)).body.canManageNameservers).toBe(false);
    expect(res.body.settings).toMatchObject({
      flattenAllCnames: false, multiProvider: false, nsTtl: 86400, nameservers: { type: 'cloudflare.standard', nsSet: null },
      soa: { mname: null, rname: 'dns.cloudflare.com', refresh: 10000, retry: 2400, expire: 604800, minTtl: 1800, ttl: 3600 },
    });
    expect(res.body.nameServers).toEqual(main.nameServers);
    expect(res.body.customNameservers).toEqual([
      { name: 'ns1.northwind-dns.example', set: 1, status: 'verified', addresses: ['198.51.100.53', '2001:db8::53'] },
      { name: 'ns2.northwind-dns.example', set: 1, status: 'verified', addresses: ['198.51.100.54', '2001:db8::54'] },
    ]);

    // A token without account access still gets the settings.
    h.override('GET', /\/custom_ns$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const limited = await viewer.get(base);
    expect(limited.status).toBe(200);
    expect(limited.body.customNameservers).toBeNull();
  });

  test('a zone outside the viewer scope does not exist for the viewer', async () => {
    expect((await viewer.get(`/api/zones/${shop.id}/dns-settings`)).status).toBe(404);
  });

  test('changes only what differs, validates ranges and needs dns:write', async () => {
    expect((await viewer.patch(base, { flattenAllCnames: true })).status).toBe(403);
    expect((await owner.patch(base, {})).status).toBe(400);
    expect((await owner.patch(base, { nsTtl: 10 })).status).toBe(400);
    expect((await owner.patch(base, { soa: { refresh: 100 } })).status).toBe(400);
    expect((await owner.patch(base, { soa: { rname: 'not an email' } })).status).toBe(400);
    expect((await owner.patch(base, { zoneMode: 'dns_only' })).status).toBe(400);
    expect(patches()).toHaveLength(0);

    const same = await owner.patch(base, { flattenAllCnames: false, nsTtl: 86400 });
    expect(same.body.changed).toBe(false);
    expect(patches()).toHaveLength(0);

    const res = await owner.patch(base, { flattenAllCnames: true, multiProvider: false, nsTtl: 3600 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ changed: true, settings: { flattenAllCnames: true, nsTtl: 3600 } });
    expect(patches().at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${main.id}/dns_settings`, body: { flatten_all_cnames: true, ns_ttl: 3600 } });
    expect(patches().at(-1)!.body).toEqual({ flatten_all_cnames: true, ns_ttl: 3600 });
    expect(h.audits('dns_settings.update').at(-1)).toMatchObject({ status: 'ok', summary: 'DNS settings: flatten_all_cnames false → true; ns_ttl 86400 → 3600' });
  });

  test('Cloudflare refusals come back as errors and are audited', async () => {
    // A Pro zone cannot change its nameserver TTL (an Enterprise feature).
    const cdn = zoneByName('northwind-cdn.example');
    const refused = await owner.patch(`/api/zones/${cdn.id}/dns-settings`, { nsTtl: 3600 });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toContain('Enterprise');
    expect(h.audits('dns_settings.update').at(-1)).toMatchObject({ status: 'error' });
  });

  test('sends the whole SOA record when one field changes', async () => {
    const res = await owner.patch(base, { soa: { rname: `hostmaster.${main.name}`, ttl: 7200 } });
    expect(res.status).toBe(200);
    expect(patches().at(-1)!.body).toEqual({
      soa: { mname: null, rname: `hostmaster.${main.name}`, refresh: 10000, retry: 2400, expire: 604800, min_ttl: 1800, ttl: 7200 },
    });
    expect(res.body.settings.soa).toMatchObject({ rname: `hostmaster.${main.name}`, ttl: 7200, refresh: 10000 });
    expect(h.audits('dns_settings.update').at(-1)!.summary)
      .toBe(`DNS settings: soa.rname dns.cloudflare.com → hostmaster.${main.name}; soa.ttl 3600 → 7200`);
  });

  test('switching nameservers needs confirmation', async () => {
    const before = patches().length;
    const ask = await owner.patch(base, { nameservers: { type: 'custom.account', nsSet: 1 } });
    expect(ask.status).toBe(409);
    expect(ask.body.requiresConfirmation).toBe(true);
    expect(patches()).toHaveLength(before);
    const res = await owner.request('PATCH', `${base}?confirm=true`, { nameservers: { type: 'custom.account', nsSet: 1 } });
    expect(res.status).toBe(200);
    expect(res.body.settings.nameservers).toEqual({ type: 'custom.account', nsSet: 1 });
    expect(patches().at(-1)!.body).toEqual({ nameservers: { type: 'custom.account', ns_set: 1 } });
    expect(h.audits('dns_settings.update').at(-1)!.summary).toBe('DNS settings: nameservers cloudflare.standard → custom.account set 1');
    // The same choice again changes nothing and so needs no confirmation.
    expect((await owner.patch(base, { nameservers: { type: 'custom.account', nsSet: 1 } })).body.changed).toBe(false);
  });

  test('account custom nameservers need DNS write access on the account', async () => {
    const host = `ns3.${main.name}`;
    expect((await viewer.post(accountBase, { name: host, set: 2 })).status).toBe(404);
    // A zone binding does not reach the account at all (404, so account ids are not disclosed).
    expect((await operator.post(accountBase, { name: host, set: 2 })).status).toBe(404);
    expect((await operator.del(`${accountBase}/ns1.northwind-dns.example`)).status).toBe(404);
    expect((await owner.post(accountBase, { name: 'not a host', set: 2 })).status).toBe(400);
    expect((await owner.post(accountBase, { name: host, set: 6 })).status).toBe(400);
    expect(h.writes('/custom_ns')).toHaveLength(0);

    const created = await owner.post(accountBase, { name: `NS3.${main.name}.`, set: 2 });
    expect(created.status).toBe(201);
    expect(h.writes('/custom_ns').at(-1)).toMatchObject({ method: 'POST', path: `/accounts/${northwind.id}/custom_ns`, body: { ns_name: host, ns_set: 2 } });
    expect(h.writes('/custom_ns').at(-1)!.body).toEqual({ ns_name: host, ns_set: 2 });
    expect(created.body.nameserver).toMatchObject({ name: host, set: 2, status: 'verified' });
    expect(created.body.nameserver.addresses).toEqual([expect.stringMatching(/^198\.51\.100\.\d+$/), expect.stringMatching(/^2001:db8::/)]);
    expect(h.audits('dns.custom_ns.create').at(-1)).toMatchObject({ status: 'ok', summary: `Add custom nameserver ${host} (set 2) to ${northwind.name}` });
    // Cloudflare refuses a duplicate name.
    expect((await owner.post(accountBase, { name: host, set: 2 })).status).toBe(502);
    expect(h.audits('dns.custom_ns.create').at(-1)).toMatchObject({ status: 'error' });

    const listed = await owner.get(accountBase);
    expect(listed.body.nameservers.map((ns: any) => `${ns.set}:${ns.name}`))
      .toEqual(['1:ns1.northwind-dns.example', '1:ns2.northwind-dns.example', `2:${host}`]);
    const removed = await owner.del(`${accountBase}/${host}`);
    expect(removed.status).toBe(200);
    expect(h.writes('/custom_ns').at(-1)).toMatchObject({ method: 'DELETE', path: `/accounts/${northwind.id}/custom_ns/${host}` });
    expect(h.audits('dns.custom_ns.delete').at(-1)).toMatchObject({ status: 'ok', summary: `Remove custom nameserver ${host} from ${northwind.name}` });
  });

  test('reads zone transfers with peer names but never a TSIG secret', async () => {
    const res = await viewer.get(`${base}/transfers`);
    expect(res.status).toBe(200);
    expect(res.body.incoming).toBeNull();
    expect(res.body.denied).toBe(false);
    expect(res.body.outgoing).toMatchObject({ status: 'Enabled', soaSerial: 2026121602 });
    expect(res.body.outgoing.checkedAt).toBeTruthy();
    expect(res.body.outgoing.lastTransferredAt).toBeTruthy();
    expect(res.body.outgoing.peers).toEqual([
      { id: expect.any(String), name: 'backup-secondary', ip: '198.51.100.153', port: 53, ixfr: true, tsig: { name: 'northwind-xfr.', algorithm: 'hmac-sha256.' } },
      { id: expect.any(String), name: 'monitoring-probe', ip: '203.0.113.153', port: 5353, ixfr: false, tsig: null },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/secret/i);

    // A peer that no longer exists in the account is still listed, by id only.
    h.override('GET', /\/secondary_dns\/peers$/, () => h.cfOk([]), { once: true });
    const gone = await viewer.get(`${base}/transfers`);
    expect(gone.body.outgoing.peers).toEqual(res.body.outgoing.peers.map((peer: any) => ({ id: peer.id, name: null, ip: null, port: null, ixfr: false, tsig: null })));

    // A zone that sends no transfers: nothing to resolve, so the account's peers and keys are not read.
    const before = h.calls.length;
    const off = await owner.get(`/api/zones/${shop.id}/dns-settings/transfers`);
    expect(off.body).toEqual({ incoming: null, outgoing: null, denied: false });
    expect(h.calls.slice(before).some((c) => c.path.includes('/secondary_dns/peers') || c.path.includes('/tsigs'))).toBe(false);
  });
});
