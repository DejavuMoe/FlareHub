import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare's account audit log (version 2) against the demo's fake Cloudflare: 30 days of seeded history per
// account, part of it made with the credential FlareHub holds (Northwind: an account token, Aurora: a user token,
// Kite: a Global API Key), plus every write FlareHub sends to the fake while the test runs.
const h = await demoHarness('cf-audit-logs');
const { accountByKey, zoneByName } = await import('../demo/data');
const { forgetCfAuditIdentities } = await import('../services/cf-audit');
const northwind = accountByKey('northwind');
const kite = accountByKey('kite');
const shop = zoneByName('northwind-shop.example');
const base = (accountId: string) => `/api/accounts/${accountId}/audit-logs`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const viewer = await h.user('viewer', { account: northwind.id });
const zoneViewer = await h.user('viewer', { zone: shop.id });
const auroraViewer = await h.user('viewer', { account: accountByKey('aurora').id });
const createdRecords: string[] = [];

afterAll(async () => {
  for (const id of createdRecords) await owner.del(`/api/zones/${shop.id}/dns/${id}`);
  forgetCfAuditIdentities();
  h.cleanup();
});

const DAY = 86_400_000;
const window = (days = 30) => ({ since: new Date(Date.now() - days * DAY).toISOString(), before: new Date(Date.now() + 60_000).toISOString() });
/** The seeded history only: writes earlier test files sent to the fake in this run are logged as of now. */
const history = (days = 30) => ({ since: new Date(Date.now() - days * DAY).toISOString(), before: new Date(Date.now() - 3_600_000).toISOString() });
const url = (accountId: string, params: Record<string, string | number> = {}) =>
  `${base(accountId)}?${new URLSearchParams(Object.entries({ ...window(), ...params }).map(([k, v]) => [k, String(v)]))}`;
const upstream = () => h.calls.filter((call) => call.path.endsWith('/logs/audit'));
const lastQuery = () => new URLSearchParams(upstream().at(-1)!.search);

describe('Cloudflare account audit log', () => {
  test('lists the account\'s entries newest first, marking those made with FlareHub\'s credential', async () => {
    expect((await h.anonymous().get(url(northwind.id))).status).toBe(401);
    const res = await viewer.get(url(northwind.id, history()));
    expect(res.status).toBe(200);
    expect(upstream().at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/logs/audit` });
    expect(lastQuery().get('direction')).toBe('desc');
    expect(lastQuery().get('limit')).toBe('50');
    const { entries, identity, cursor } = res.body;
    expect(identity).toEqual({ credentialName: northwind.credential.name, kind: 'api_token', known: true });
    expect(entries).toHaveLength(50);
    expect(cursor).toEqual(expect.any(String));
    const times = entries.map((entry: any) => Date.parse(entry.time));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const ours = entries.filter((entry: any) => entry.viaFlareHub);
    expect(ours.length).toBeGreaterThan(0);
    for (const entry of ours) expect(entry.actor.tokenId).toBe(northwind.credential.tokenId);
    // Another token (Terraform CI) and people in the dashboard are not FlareHub.
    for (const entry of entries.filter((e: any) => !e.viaFlareHub)) expect(entry.actor.tokenId).not.toBe(northwind.credential.tokenId);
    expect(entries.some((e: any) => e.actor.tokenName === 'Terraform CI' && !e.viaFlareHub)).toBe(true);
    expect(entries[0]).toMatchObject({ id: expect.any(String), action: { type: expect.any(String) }, raw: { method: expect.any(String) } });
    expect(JSON.stringify(entries)).not.toContain('"request"');
  });

  test('pages with the cursor until the window is exhausted', async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: any = await viewer.get(url(northwind.id, { ...history(), limit: 60, ...(cursor ? { cursor } : {}) }));
      expect(res.status).toBe(200);
      for (const entry of res.body.entries) {
        expect(seen.has(entry.id)).toBe(false);
        seen.add(entry.id);
      }
      cursor = res.body.cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(cursor).toBeNull();
    expect(pages).toBeGreaterThan(1);
    expect(seen.size).toBeGreaterThan(100);
    // A one-day window holds fewer entries than thirty days.
    const days = await viewer.get(url(northwind.id, { ...history(3), limit: 200 }));
    expect(days.body.entries.length).toBeLessThan(seen.size);
    for (const entry of days.body.entries) {
      expect(Date.parse(entry.time)).toBeGreaterThan(Date.now() - 3 * DAY - 5_000);
      expect(Date.parse(entry.time)).toBeLessThan(Date.now() - 3_600_000);
    }
  });

  test('filters reach Cloudflare as its query parameters', async () => {
    const deletes = await viewer.get(url(northwind.id, { actionType: 'delete', zoneName: 'Northwind-Shop.example', limit: 200 }));
    expect(deletes.status).toBe(200);
    expect(lastQuery().get('action_type')).toBe('delete');
    expect(lastQuery().get('zone_name')).toBe('northwind-shop.example');
    for (const entry of deletes.body.entries) expect(entry).toMatchObject({ action: { type: 'delete' }, zone: { name: 'northwind-shop.example' } });

    const failures = await viewer.get(url(northwind.id, { result: 'failure', limit: 200 }));
    expect(failures.body.entries.length).toBeGreaterThan(0);
    for (const entry of failures.body.entries) expect(entry.action.result).toBe('failure');

    const riley = await viewer.get(url(northwind.id, { actorEmail: 'Riley@Northwind.example', limit: 200 }));
    expect(lastQuery().get('actor_email')).toBe('riley@northwind.example');
    expect(riley.body.entries.length).toBeGreaterThan(0);
    for (const entry of riley.body.entries) expect(entry.actor.email).toBe('riley@northwind.example');

    const ours = await viewer.get(url(northwind.id, { via: 'flarehub', limit: 200 }));
    expect(lastQuery().get('actor_token_id')).toBe(northwind.credential.tokenId);
    expect(ours.body.entries.length).toBeGreaterThan(0);
    expect(ours.body.entries.every((entry: any) => entry.viaFlareHub)).toBe(true);
  });

  test('a Global API Key is recognised by its email in the api_key context, not in the dashboard', async () => {
    const res = await owner.get(url(kite.id, { ...history(), limit: 200 }));
    expect(res.status).toBe(200);
    expect(res.body.identity).toMatchObject({ kind: 'api_key', known: true });
    const ops = res.body.entries.filter((entry: any) => entry.actor.email === kite.credential.email);
    expect(ops.some((entry: any) => entry.actor.context === 'dash' && !entry.viaFlareHub)).toBe(true);
    expect(ops.some((entry: any) => entry.actor.context === 'api_key' && entry.viaFlareHub)).toBe(true);
    await owner.get(url(kite.id, { via: 'flarehub' }));
    expect(lastQuery().get('actor_email')).toBe(kite.credential.email);
    expect(lastQuery().get('actor_context')).toBe('api_key');
    // Asking for FlareHub's entries by somebody else's email selects nothing, without asking Cloudflare.
    const before = upstream().length;
    const none = await owner.get(url(kite.id, { via: 'flarehub', actorEmail: 'lee@kitelabs.example' }));
    expect(none.body).toMatchObject({ entries: [], cursor: null });
    expect(upstream()).toHaveLength(before);
  });

  test('a change made through FlareHub is linked to its FlareHub audit entry', async () => {
    const created = await owner.post(`/api/zones/${shop.id}/dns`, { type: 'TXT', name: `cf-audit.${shop.name}`, content: 'linked' });
    expect(created.status).toBe(201);
    createdRecords.push(created.body.record.id);
    const flarehub = h.database.sqlite
      .query<{ id: string; targetScope: string }, []>("SELECT id, target_scope AS targetScope FROM audit_logs WHERE action = 'dns.create' ORDER BY created_at DESC LIMIT 1")
      .get()!;
    expect(flarehub.targetScope).toBe(`zone:${shop.id}`);
    const res = await viewer.get(url(northwind.id, { via: 'flarehub', zoneName: shop.name, ...window(1) }));
    const latest = res.body.entries[0];
    expect(latest).toMatchObject({ viaFlareHub: true, action: { type: 'create' }, zone: { id: shop.id }, raw: { method: 'POST' } });
    expect(latest.match).toMatchObject({ id: flarehub.id, action: 'dns.create', status: 'ok', actorEmail: 'owner@harness.test' });
    expect(Math.abs(latest.match.deltaMs)).toBeLessThan(120_000);
    // Seeded history from before FlareHub existed has nothing to link to.
    const old = await viewer.get(url(northwind.id, { via: 'flarehub', since: new Date(Date.now() - 30 * DAY).toISOString(), before: new Date(Date.now() - 2 * DAY).toISOString() }));
    expect(old.body.entries.length).toBeGreaterThan(0);
    expect(old.body.entries.every((entry: any) => entry.match === null)).toBe(true);
  });

  test('validates the query before Cloudflare sees it', async () => {
    const before = upstream().length;
    const { since, before: end } = window();
    expect((await viewer.get(`${base(northwind.id)}?before=${end}`)).status).toBe(400);
    expect((await viewer.get(`${base(northwind.id)}?since=${end}&before=${since}`)).status).toBe(400);
    expect((await viewer.get(url(northwind.id, { actionType: 'login' }))).status).toBe(400);
    expect((await viewer.get(url(northwind.id, { actorEmail: 'not an email' }))).status).toBe(400);
    expect((await viewer.get(url(northwind.id, { zoneName: 'not a zone' }))).status).toBe(400);
    expect((await viewer.get(url(northwind.id, { limit: 500 }))).status).toBe(400);
    expect((await viewer.get(url(northwind.id, { surprise: 1 }))).status).toBe(400);
    expect(upstream()).toHaveLength(before);
  });

  test('needs read access to the account itself: a role on one of its zones is not enough', async () => {
    const before = upstream().length;
    expect((await zoneViewer.get(url(northwind.id))).status).toBe(404);
    expect((await auroraViewer.get(url(northwind.id))).status).toBe(404);
    expect((await zoneViewer.get(`${base(northwind.id)}/export?${new URLSearchParams(window())}`)).status).toBe(404);
    expect(upstream()).toHaveLength(before);
  });

  test('without the token id nothing is marked, and FlareHub-only views are refused', async () => {
    forgetCfAuditIdentities();
    const restore = h.override('GET', /\/tokens\/verify$/, () => h.cfError(403, 9109, 'Unauthorized to access requested resource'));
    try {
      const res = await viewer.get(url(northwind.id));
      expect(res.status).toBe(200);
      expect(res.body.identity).toMatchObject({ kind: 'api_token', known: false });
      expect(res.body.entries.some((entry: any) => entry.viaFlareHub)).toBe(false);
      const refused = await viewer.get(url(northwind.id, { via: 'flarehub' }));
      expect(refused.status).toBe(422);
    } finally {
      restore();
      forgetCfAuditIdentities();
    }
  });

  test('Cloudflare refusals pass through', async () => {
    h.override('GET', /\/logs\/audit$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await viewer.get(url(northwind.id));
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ cfStatus: 403, error: expect.stringContaining('Authentication error') });
  });

  test('exports the filtered view as CSV or JSON, audited', async () => {
    const res = await viewer.get(`${base(northwind.id)}/export?${new URLSearchParams({ ...window(), via: 'flarehub' })}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const lines = String(res.body).replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('time,actor,actorContext,actorIp,tokenName,action,description,result,product,resourceType,resourceId,zone,viaFlareHub,flarehubEntry,method,uri,statusCode,rayId,id');
    expect(lines.length - 1).toBe(Number(res.headers.get('x-total-count')));
    expect(lines.slice(1).every((line) => line.includes(',true,'))).toBe(true);
    expect(h.audits('cf-audit.export').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });

    const json = await viewer.get(`${base(northwind.id)}/export?${new URLSearchParams({ ...window(), format: 'json', actionType: 'update' })}`);
    expect(json.status).toBe(200);
    expect(json.body.truncated).toBe(false);
    expect(json.body.entries.length).toBeGreaterThan(0);
    expect(json.body.entries.every((entry: any) => entry.action.type === 'update')).toBe(true);
  });
});
