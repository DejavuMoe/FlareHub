import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// DNS record scan against the demo's fake Cloudflare: Northwind's newly added (pending, Free) launch zone starts
// with four scanned records waiting for review: its apex A (already in the zone), a www CNAME (clashes with the
// zone's www CNAME), ftp and autodiscover (new). Triggering a scan finds the rest over the next seconds.
const h = await demoHarness('dns-scan');
const { zoneByName } = await import('../demo/data');
const launch = zoneByName('northwind-launch.example');
const base = `/api/zones/${launch.id}/dns/scan`;
const reviews = () => h.writes('/scan/review');
const snapshotCount = () => h.database.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM config_snapshots').get()!.n;

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: launch.id });

afterAll(() => h.cleanup());

type Scanned = { id: string; type: string; name: string; content: string; fit: string; clash?: unknown };
const scanned = async () => (await viewer.get(base)).body.records as Scanned[];
const find = (records: Scanned[], type: string, name: string) => records.find((r) => r.type === type && r.name === name)!;
const zoneRecords = async () => (await owner.get(`/api/zones/${launch.id}/dns`)).body.records as Array<{ id: string; type: string; name: string; content: string }>;

describe('DNS record scan', () => {
  test('lists scanned records with how each fits the zone', async () => {
    expect((await h.anonymous().get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.zone).toEqual({ name: launch.name, plan: 'free' });
    const fit = Object.fromEntries(res.body.records.map((r: Scanned) => [`${r.type} ${r.name}`, r.fit]));
    expect(fit).toEqual({
      [`A ${launch.name}`]: 'exists', [`CNAME www.${launch.name}`]: 'conflict', [`A ftp.${launch.name}`]: 'new', [`CNAME autodiscover.${launch.name}`]: 'new',
    });
    const zoneWww = (await zoneRecords()).find((r) => r.type === 'CNAME' && r.name === `www.${launch.name}`)!;
    expect(find(res.body.records, 'CNAME', `www.${launch.name}`).clash).toEqual({ id: zoneWww.id, type: 'CNAME', name: `www.${launch.name}`, content: launch.name });
  });

  test('a zone outside the viewer scope does not exist for the viewer', async () => {
    expect((await viewer.get(`/api/zones/${zoneByName('northwind-shop.example').id}/dns/scan`)).status).toBe(404);
  });

  test('starting a scan needs dns:write and is audited', async () => {
    expect((await viewer.post(base)).status).toBe(403);
    expect(h.writes('/scan/trigger')).toHaveLength(0);
    const res = await owner.post(base);
    expect(res.status).toBe(202);
    expect(h.writes('/scan/trigger')).toEqual([expect.objectContaining({ method: 'POST', path: `/zones/${launch.id}/dns_records/scan/trigger` })]);
    expect(h.audits('dns.scan')).toEqual([expect.objectContaining({ status: 'ok', summary: `Scan ${launch.name} for common DNS records` })]);
    // The first results of the scan are waiting straight away.
    expect(find(await scanned(), 'MX', launch.name)).toMatchObject({ content: 'mx1.mailhost.example', fit: 'new' });
  });

  test('validates the review and refuses records that are no longer waiting', async () => {
    const ftp = find(await scanned(), 'A', `ftp.${launch.name}`).id;
    expect((await viewer.post(`${base}/review`, { accept: [ftp] })).status).toBe(403);
    expect((await owner.post(`${base}/review`, {})).status).toBe(400);
    expect((await owner.post(`${base}/review`, { accept: [ftp], reject: [ftp] })).status).toBe(400);
    expect((await owner.post(`${base}/review`, { accept: [ftp], extra: true })).status).toBe(400);
    const gone = await owner.post(`${base}/review`, { accept: [ftp], reject: ['s-nope'] });
    expect(gone.status).toBe(409);
    expect(gone.body.missing).toEqual(['s-nope']);
    expect(reviews()).toHaveLength(0);
  });

  test('accepts and rejects in one call, sending the records as Cloudflare listed them', async () => {
    const list = await scanned();
    const ftp = find(list, 'A', `ftp.${launch.name}`);
    const mx = list.find((r) => r.type === 'MX' && r.content === 'mx1.mailhost.example')!;
    const apex = find(list, 'A', launch.name);
    const zoneBefore = await zoneRecords();
    const before = snapshotCount();

    const res = await owner.post(`${base}/review`, { accept: [ftp.id, mx.id], reject: [apex.id] });
    expect(res.status).toBe(200);
    expect(reviews().at(-1)).toMatchObject({ method: 'POST', path: `/zones/${launch.id}/dns_records/scan/review` });
    expect(reviews().at(-1)!.body).toEqual({
      accepts: [
        { type: 'A', name: `ftp.${launch.name}`, content: ftp.content, ttl: 3600, proxied: false },
        { type: 'MX', name: launch.name, content: 'mx1.mailhost.example', ttl: 3600, priority: 10 },
      ],
      rejects: [{ id: apex.id }],
    });
    const accepted = res.body.accepted.map((r: any) => r.id);
    expect(res.body.accepted.map((r: any) => `${r.type} ${r.name}`)).toEqual([`A ftp.${launch.name}`, `MX ${launch.name}`]);
    expect(res.body.rejected).toEqual([apex.id]);
    expect(snapshotCount()).toBe(before + 1);
    const snapshot = h.database.sqlite
      .query<{ snapshot_json: string }, [string]>('SELECT snapshot_json FROM config_snapshots WHERE id = ?')
      .get(res.body.snapshotId)!;
    expect(JSON.parse(snapshot.snapshot_json).state).toEqual(Object.fromEntries(accepted.map((id: string) => [id, null])));
    expect(h.audits('dns.scan.review').at(-1)).toMatchObject({
      status: 'ok',
      summary: `Review scanned records: 2 accepted (A ftp.${launch.name}, MX ${launch.name}), 1 rejected (${launch.name}; snapshot ${res.body.snapshotId})`,
    });
    // The reviewed records left the review list, and the new records are in the local cache straight away.
    const after = await scanned();
    expect(after.some((r) => [ftp.id, mx.id, apex.id].includes(r.id))).toBe(false);
    const ids = (await zoneRecords()).map((r) => r.id).sort();
    expect(ids).toEqual([...zoneBefore.map((r) => r.id), ...accepted].sort());

    // Rolling the snapshot back deletes what was accepted.
    const rollback = await owner.post(`/api/snapshots/${res.body.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect(h.writes('/dns_records/batch').at(-1)!.body.deletes).toEqual(accepted.map((id: string) => ({ id })));
    expect((await zoneRecords()).map((r) => r.id).sort()).toEqual(zoneBefore.map((r) => r.id).sort());
  });

  test('rejecting alone takes no snapshot', async () => {
    const autodiscover = find(await scanned(), 'CNAME', `autodiscover.${launch.name}`).id;
    const before = snapshotCount();
    const res = await owner.post(`${base}/review`, { reject: [autodiscover] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: [], rejected: [autodiscover], snapshotId: null });
    expect(snapshotCount()).toBe(before);
    expect(h.audits('dns.scan.review').at(-1)).toMatchObject({ status: 'ok', summary: `Review scanned records: 0 accepted, 1 rejected (${launch.name})` });
  });

  test('a refused accept leaves no snapshot and is audited as failed', async () => {
    const www = find(await scanned(), 'CNAME', `www.${launch.name}`);
    expect(www.fit).toBe('conflict');
    const before = snapshotCount();
    const res = await owner.post(`${base}/review`, { accept: [www.id] });
    expect(res.status).toBe(502);
    expect(snapshotCount()).toBe(before);
    const last = h.audits('dns.scan.review').at(-1)!;
    expect(last.status).toBe('error');
    expect(last.summary).toContain(`Review scanned records: 1 accepted (CNAME www.${launch.name}), 0 rejected failed (${launch.name})`);
    // Cloudflare's review is all or nothing: the record is still waiting.
    expect((await scanned()).some((r) => r.id === www.id)).toBe(true);
  });
});
