import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Zone lifecycle against the demo's fake Cloudflare: zones added to (and removed from) Northwind Trading's account.
// The fake's zone list is shared by the whole test run, so this file only adds and deletes zones of its own.
const h = await demoHarness('zone-lifecycle');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const northwind = accountByKey('northwind');
const main = zoneByName('northwind.example');
const beta = 'zl-beta.example';
const gamma = 'zl-gamma.example';
const zonesBase = `/api/accounts/${northwind.id}/zones`;

const owner = await h.owner('northwind');
const operator = await h.user('operator', { account: northwind.id });

afterAll(() => h.cleanup());

const fakeZoneId = (name: string) => northwind.zones.find((zone) => zone.name === name)?.id;
const cachedZoneNames = () => h.database.sqlite.query<{ name: string }, []>('SELECT DISTINCT name FROM cf_zones ORDER BY name').all().map((r) => r.name);
/** Puts one cached DNS record and its search row in place, as a DNS sync of that zone would. */
function cacheDnsRecord(cfZoneId: string, name: string) {
  h.database.sqlite.run(
    `INSERT INTO cf_dns_records_cache (id, cf_zone_id, cf_record_id, type, name, content, raw_json, synced_at)
     VALUES (?, ?, ?, 'A', ?, '203.0.113.7', '{}', 1)`,
    [`cache-${cfZoneId}`, cfZoneId, `rec-${cfZoneId}`, name]
  );
  h.database.sqlite.run(
    `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content)
     VALUES ('dns', ?, ?, ?, ?, 'A', '203.0.113.7')`,
    [`rec-${cfZoneId}`, northwind.id, cfZoneId, name]
  );
}
const cachedDnsZones = () => h.database.sqlite
  .query<{ cf_zone_id: string }, []>('SELECT DISTINCT cf_zone_id FROM cf_dns_records_cache ORDER BY cf_zone_id').all().map((r) => r.cf_zone_id);
const searchRows = () => h.database.sqlite
  .query<{ row: string }, []>("SELECT asset_type || ':' || title AS row FROM cf_assets_fts ORDER BY row").all().map((r) => r.row);
const credentialId = async () => (await owner.get('/api/credentials')).body.credentials[0].id as string;

describe('zone lifecycle', () => {
  test('adds a zone, returns its name servers and mirrors it locally', async () => {
    expect((await operator.post(zonesBase, { name: beta })).status).toBe(403);
    expect((await owner.post(zonesBase, { name: 'not a domain' })).status).toBe(400);
    expect(h.writes('/zones')).toHaveLength(0);

    const res = await owner.post(zonesBase, { name: beta.toUpperCase(), type: 'full' });
    expect(res.status).toBe(201);
    const created = northwind.zones.find((zone) => zone.name === beta)!;
    expect(created).toBeDefined();
    expect(res.body.zone).toMatchObject({ name: beta, status: 'pending', nameServers: created.nameServers });
    expect(h.writes().find((c) => c.method === 'POST' && c.path === '/zones')!.body).toEqual({ name: beta, type: 'full', account: { id: northwind.id } });
    expect(cachedZoneNames()).toContain(beta);
    expect(h.audits('zone.create').at(-1)).toMatchObject({ status: 'ok' });

    const dup = await owner.post(zonesBase, { name: beta });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    expect(dup.body.error).toContain('already exists');
    expect(h.audits('zone.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('reads zone details, pauses and re-runs the activation check', async () => {
    const zoneId = fakeZoneId(beta)!;
    const details = await operator.get(`/api/zones/${zoneId}/details`);
    expect(details.status).toBe(200);
    expect(details.body.zone).toMatchObject({ originalNameServers: ['ns1.registrar-dns.example', 'ns2.registrar-dns.example'], plan: { name: 'Free Website' } });

    expect((await operator.patch(`/api/zones/${zoneId}`, { paused: true })).status).toBe(403);
    const paused = await owner.patch(`/api/zones/${zoneId}`, { paused: true });
    expect(paused.status).toBe(200);
    expect(paused.body.zone.paused).toBe(true);
    expect(h.writes(`/zones/${zoneId}`).at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${zoneId}`, body: { paused: true } });
    expect(northwind.zones.find((zone) => zone.id === zoneId)!.paused).toBe(true);
    const cached = h.database.sqlite.query<{ paused: number }, [string]>('SELECT paused FROM cf_zones WHERE cf_zone_id = ?').get(zoneId);
    expect(cached!.paused).toBe(1);

    expect((await owner.put(`/api/zones/${zoneId}/activation-check`)).status).toBe(200);
    expect(h.writes().some((c) => c.method === 'PUT' && c.path === `/zones/${zoneId}/activation_check`)).toBe(true);
  });

  test('deleting requires the zone name as confirmation', async () => {
    const zoneId = fakeZoneId(beta)!;
    expect((await owner.del(`/api/zones/${zoneId}`)).status).toBe(400);
    expect((await operator.del(`/api/zones/${zoneId}?confirm=${beta}`)).status).toBe(403);
    expect(h.writes().some((c) => c.method === 'DELETE')).toBe(false);
    cacheDnsRecord(zoneId, `www.${beta}`);
    cacheDnsRecord(main.id, `www.${main.name}`);
    expect(searchRows()).toEqual(expect.arrayContaining([`zone:${beta}`, `dns:www.${beta}`]));

    const res = await owner.del(`/api/zones/${zoneId}?confirm=${beta}`);
    expect(res.status).toBe(200);
    expect(h.writes().at(-1)).toMatchObject({ method: 'DELETE', path: `/zones/${zoneId}` });
    expect(fakeZoneId(beta)).toBeUndefined();
    expect(cachedZoneNames()).not.toContain(beta);
    expect(h.audits('zone.delete')).toEqual([expect.objectContaining({ status: 'ok' })]);
    // The deleted zone leaves nothing to find; the other zone keeps its cache.
    expect(cachedDnsZones()).not.toContain(zoneId);
    expect(cachedDnsZones()).toContain(main.id);
    expect(searchRows().filter((row) => row.includes(beta))).toEqual([]);
    expect(searchRows()).toEqual(expect.arrayContaining([`account:${northwind.name}`, `dns:www.${main.name}`, `zone:${main.name}`]));
  });
});

describe('credential update', () => {
  test('renames a credential and verifies a replacement secret before storing it', async () => {
    const id = await credentialId();
    expect((await operator.patch(`/api/credentials/${id}`, { name: 'Nope' })).status).toBe(403);
    expect((await owner.patch(`/api/credentials/${id}`, {})).status).toBe(400);

    const renamed = await owner.patch(`/api/credentials/${id}`, { name: 'Primary account' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.credential.name).toBe('Primary account');

    const rejected = await owner.patch(`/api/credentials/${id}`, { secret: 'not-the-right-token-123' });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.body)).not.toContain('not-the-right-token-123');
    // The old secret still works.
    expect((await owner.post(`/api/credentials/${id}/verify`)).body.verification.valid).toBe(true);

    const rotated = await owner.patch(`/api/credentials/${id}`, { secret: northwind.credential.secret });
    expect(rotated.status).toBe(200);
    expect(rotated.body.credential.status).toBe('active');
    expect(h.audits('credential.update').map((row) => row.status)).toEqual(['ok', 'error', 'ok']);
  });
});

describe('cached data of zones that are gone', () => {
  test('a zone removed at Cloudflare loses its DNS cache and search rows on the next sync', async () => {
    const created = await owner.post(zonesBase, { name: gamma, type: 'full' });
    expect(created.status).toBe(201);
    const zoneId = fakeZoneId(gamma)!;
    cacheDnsRecord(zoneId, `www.${gamma}`);
    expect(cachedDnsZones()).toEqual(expect.arrayContaining([main.id, zoneId]));

    // Someone deletes the zone in the Cloudflare dashboard, outside FlareHub.
    const removed = await dispatch(`https://api.cloudflare.com/client/v4/zones/${zoneId}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${northwind.credential.secret}` },
    });
    expect(removed.status).toBe(200);
    expect(fakeZoneId(gamma)).toBeUndefined();

    expect((await owner.post(`/api/credentials/${await credentialId()}/sync`)).status).toBe(200);
    expect(cachedDnsZones()).not.toContain(zoneId);
    expect(cachedDnsZones()).toContain(main.id);
    expect(cachedZoneNames()).not.toContain(gamma);
    expect(searchRows().filter((row) => row.includes(gamma))).toEqual([]);
    expect(searchRows()).toEqual(expect.arrayContaining([`account:${northwind.name}`, `dns:www.${main.name}`, `zone:${main.name}`]));
  });

  test('deleting a credential removes the DNS cache and search rows of its zones', async () => {
    expect((await owner.del(`/api/credentials/${await credentialId()}`)).status).toBeLessThan(300);
    expect(cachedDnsZones()).toEqual([]);
    expect(searchRows()).toEqual([]);
  });
});
