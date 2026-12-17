import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Email Sending against the demo's fake Cloudflare: Northwind sends from mail.northwind.example (ready) and has
// just added orders.northwind-shop.example (its DKIM key is not published); Aurora is entitled but sends from
// nowhere; Kite Labs is not entitled. Suppressions: nine on Northwind (one managed by Cloudflare), two on Aurora.
const h = await demoHarness('email-sending');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dnsRecordsOf } = await import('../demo/fake-dns');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const apex = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const zoneBase = (zoneId: string) => `/api/zones/${zoneId}/email-sending`;
const suppressionBase = (accountId: string) => `/api/accounts/${accountId}/email-sending/suppressions`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const apexViewer = await h.user('viewer', { zone: apex.id });
const createdSuppressions: string[] = [];
const createdRecords: Array<{ zone: typeof apex; id: string }> = [];

afterAll(async () => {
  for (const id of createdSuppressions) await owner.del(`${suppressionBase(northwind.id)}/${id}`);
  // Records this file added to the shared fake: the shop's DKIM key and whatever a test subdomain published.
  for (const { zone, id } of createdRecords) {
    const live = dnsRecordsOf(zone);
    const at = live.findIndex((record) => record.id === id);
    if (at >= 0) live.splice(at, 1);
  }
  h.cleanup();
});

const dkimOf = (body: any) => body.dns.records.find((record: any) => record.name.includes('._domainkey.'));

describe('sending subdomains', () => {
  test('lists the subdomains of a zone with each required record checked against the zone', async () => {
    expect((await h.anonymous().get(zoneBase(apex.id))).status).toBe(401);
    const ready = await apexViewer.get(zoneBase(apex.id));
    expect(ready.status).toBe(200);
    expect(ready.body.available).toBe(true);
    expect(ready.body.dnsCheckedAt).toBeString();
    expect(ready.body.subdomains).toHaveLength(1);
    const [mail] = ready.body.subdomains;
    expect(mail).toMatchObject({ name: 'mail.northwind.example', enabled: true, dkimSelector: 'cf-bounce', returnPathDomain: 'cf-bounce.mail.northwind.example', previewEnabled: true });
    expect(mail.dns.status).toBe('ready');
    expect(mail.dns.records.map((record: any) => `${record.type} ${record.name}`)).toEqual([
      'MX cf-bounce.mail.northwind.example', 'TXT cf-bounce.mail.northwind.example',
      'TXT cf-bounce._domainkey.mail.northwind.example', 'TXT _dmarc.mail.northwind.example',
    ]);
    expect(mail.dns.records.every((record: any) => record.state === 'present' && record.current.length === 1)).toBe(true);

    const pending = await viewer.get(zoneBase(shop.id));
    const [orders] = pending.body.subdomains;
    expect(orders.name).toBe('orders.northwind-shop.example');
    expect(orders.dns.status).toBe('misconfigured');
    expect(orders.dns.records.filter((record: any) => record.state === 'missing').map((record: any) => record.name)).toEqual(['cf-bounce._domainkey.orders.northwind-shop.example']);
    expect(orders.dns.issues).toEqual([expect.objectContaining({ code: 'dkim.missing', record: expect.objectContaining({ type: 'TXT', name: 'cf-bounce._domainkey.orders.northwind-shop.example' }) })]);

    // A binding on one zone reaches nothing else.
    expect((await apexViewer.get(zoneBase(shop.id))).status).toBe(404);
  });

  test('says so when the account is not entitled, and shows an entitled account without subdomains as empty', async () => {
    const none = await owner.get(zoneBase(zoneByName('kitelabs.example').id));
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ available: false });
    expect(none.body.message).toContain('not enabled');
    expect((await owner.get(zoneBase(zoneByName('aurora-studio.example').id))).body).toEqual({ available: true, subdomains: [], dnsCheckedAt: null });
  });

  test('validates names before Cloudflare sees them', async () => {
    const before = h.writes('/email/sending').length;
    const url = `${zoneBase(apex.id)}/subdomains`;
    expect((await viewer.post(url, { name: 'news.northwind.example' })).status).toBe(403);
    const bad = await operator.post(url, { name: 'not a host' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0]).toMatchObject({ path: 'name', params: { key: 'hostname' } });
    const foreign = await operator.post(url, { name: 'mail.aurora-studio.example' });
    expect(foreign.status).toBe(400);
    expect(foreign.body.issues[0]).toMatchObject({ path: 'name', params: { key: 'notInZone' } });
    expect((await operator.post(url, { name: 'news.northwind.example', extra: true })).status).toBe(400);
    expect((await operator.patch(`${url}/x`, {})).status).toBe(400);
    expect(h.writes('/email/sending')).toHaveLength(before);
  });

  test('previews what a new subdomain would publish, writing nothing', async () => {
    const before = h.writes('/dns_records').length;
    const res = await viewer.post(`${zoneBase(apex.id)}/preview`, { name: 'News.Northwind.example.' });
    expect(res.status).toBe(200);
    expect(res.body.records).toHaveLength(4);
    expect(res.body.records.every((record: any) => record.state === 'missing')).toBe(true);
    expect(res.body.issues.map((issue: any) => issue.code)).toEqual(['mx.missing', 'spf.missing', 'dkim.missing', 'dmarc.missing']);
    expect([...h.calls].reverse().find((call) => call.path.endsWith('/preview'))).toMatchObject({ method: 'POST', path: `/zones/${apex.id}/email/sending/subdomains/preview`, body: { name: 'news.northwind.example' } });
    const taken = await viewer.post(`${zoneBase(apex.id)}/preview`, { name: 'mail.northwind.example' });
    expect(taken.body.issues).toEqual([expect.objectContaining({ code: 'sending_subdomain.conflict', conflictingSubdomain: 'mail.northwind.example' })]);
    expect(h.writes('/dns_records')).toHaveLength(before);
  });

  test('adds the missing records through the DNS write path, then lets Cloudflare lock them', async () => {
    const orders = (await operator.get(zoneBase(shop.id))).body.subdomains[0];
    const url = `${zoneBase(shop.id)}/subdomains/${orders.tag}`;
    expect((await viewer.post(`${url}/dns/missing`)).status).toBe(403);

    const added = await operator.post(`${url}/dns/missing`);
    expect(added.status).toBe(200);
    expect(added.body.created).toBe(1);
    expect(added.body.snapshotId).toBeString();
    expect(dkimOf(added.body)).toMatchObject({ state: 'present' });
    // Present but added by hand, so Cloudflare's lock is not on it yet.
    expect(added.body.dns.status).toBe('unlocked');
    const post = h.writes(`/zones/${shop.id}/dns_records`).at(-1)!;
    expect(JSON.stringify(post.body)).toContain('cf-bounce._domainkey.orders.northwind-shop.example');
    createdRecords.push({ zone: shop, id: dkimOf(added.body).current[0].id });
    const audit = h.audits('dns.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `zone:${shop.id}` });
    expect(audit.summary).toContain('Add 1 missing Email Sending record for orders.northwind-shop.example');
    expect(audit.summary).toContain(`snapshot ${added.body.snapshotId}`);

    // Nothing left to add: no DNS write at all.
    const writes = h.writes('/dns_records').length;
    expect((await operator.post(`${url}/dns/missing`)).body).toMatchObject({ created: 0, snapshotId: null });
    expect(h.writes('/dns_records')).toHaveLength(writes);

    const repaired = await operator.post(`${url}/dns/repair`);
    expect(repaired.status).toBe(200);
    expect(repaired.body.dns.status).toBe('ready');
    expect(h.writes(`/email/sending/subdomains/${orders.tag}/dns`).at(-1)).toMatchObject({ method: 'POST' });
    expect(h.audits('email_sending.dns.repair').at(-1)).toMatchObject({ status: 'ok' });
    expect((await operator.get(zoneBase(shop.id))).body.subdomains[0].dns.status).toBe('ready');
  });

  test('a stale DNS cache is noticed and re-read', async () => {
    const mail = (await viewer.get(zoneBase(apex.id))).body.subdomains[0];
    // Someone removes the DMARC record outside FlareHub; Cloudflare's status sees it at once.
    const live = dnsRecordsOf(apex);
    const at = live.findIndex((record) => record.name === '_dmarc.mail.northwind.example');
    const [removed] = live.splice(at, 1);
    try {
      const res = await viewer.get(zoneBase(apex.id));
      const dmarc = res.body.subdomains[0].dns.records.find((record: any) => record.name === '_dmarc.mail.northwind.example');
      expect(dmarc.state).toBe('missing');
      expect(res.body.subdomains[0].dns.status).toBe('misconfigured');
      expect(mail.dns.status).toBe('ready');
    } finally {
      live.splice(at, 0, removed!);
      await viewer.get(`${zoneBase(apex.id)}?refresh=true`);
    }
  });

  test('creates, configures and stops a sending subdomain', async () => {
    const url = `${zoneBase(apex.id)}/subdomains`;
    const created = await operator.post(url, { name: 'news.northwind.example' });
    expect(created.status).toBe(201);
    expect(created.body.subdomain).toMatchObject({ name: 'news.northwind.example', enabled: true, returnPathDomain: 'cf-bounce.news.northwind.example' });
    expect(h.audits('email_sending.subdomain.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });
    const tag = created.body.subdomain.tag;
    // Cloudflare published the records, and the cache was re-read to show them.
    const listed = (await viewer.get(zoneBase(apex.id))).body.subdomains.find((sub: any) => sub.tag === tag);
    expect(listed.dns.status).toBe('ready');
    expect(listed.dns.records.every((record: any) => record.state === 'present')).toBe(true);

    const patched = await operator.patch(`${url}/${tag}`, { previewEnabled: false, dropSuppressedRecipients: true });
    expect(patched.status).toBe(200);
    expect(patched.body.subdomain).toMatchObject({ previewEnabled: false, dropSuppressedRecipients: true });
    expect(h.writes(`/subdomains/${tag}`).at(-1)).toMatchObject({ method: 'PATCH', body: { preview_enabled: false, drop_suppressed_recipients: true } });
    expect(h.audits('email_sending.subdomain.update').at(-1)!.summary).toBe('Email Sending on news.northwind.example: activity preview off; drop suppressed recipients on');

    // Already sending: Cloudflare's refusal comes through, and is audited.
    const again = await operator.post(url, { name: 'news.northwind.example' });
    expect(again.status).toBe(502);
    expect(again.body.error).toContain('already enabled');
    expect(h.audits('email_sending.subdomain.create').at(-1)).toMatchObject({ status: 'error' });

    expect((await viewer.del(`${url}/${tag}`)).status).toBe(403);
    expect((await operator.del(`${url}/${tag}`)).status).toBe(204);
    expect(h.audits('email_sending.subdomain.delete').at(-1)!.summary).toContain('Stopped Email Sending on news.northwind.example');
    expect((await viewer.get(zoneBase(apex.id))).body.subdomains.map((sub: any) => sub.name)).toEqual(['mail.northwind.example']);
    expect(dnsRecordsOf(apex).some((record) => record.name.endsWith('news.northwind.example'))).toBe(false);
    expect((await operator.del(`${url}/${tag}`)).status).toBe(404);
  });

  test('counts complaints over the last seven days', async () => {
    const mail = (await viewer.get(zoneBase(apex.id))).body.subdomains[0];
    const res = await viewer.get(`${zoneBase(apex.id)}/subdomains/${mail.tag}/complaints`);
    expect(res.status).toBe(200);
    expect(res.body.complaints).toBe(3);
    expect(Date.parse(res.body.endAt) - Date.parse(res.body.startAt)).toBe(7 * 86_400_000);
    expect((await viewer.get(`${zoneBase(apex.id)}/subdomains/${'0'.repeat(32)}/complaints`)).status).toBe(404);
  });
});

describe('suppressions', () => {
  test('lists the account suppressions newest first, searched and filtered by Cloudflare', async () => {
    const res = await viewer.get(suppressionBase(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, truncated: false });
    expect(res.body.suppressions).toHaveLength(9);
    expect(res.body.suppressions[0]).toMatchObject({
      email: 'm.okafor@customer-mail.example', reason: 'complaint', scope: { type: 'sending_domain', value: 'orders.northwind-shop.example' }, readOnly: false,
    });
    expect(res.body.suppressions.find((row: any) => row.reason === 'policy')).toMatchObject({ readOnly: true, expiresAt: null });
    expect(res.body.suppressions.find((row: any) => row.reason === 'soft_bounce').expiresAt).toBeString();

    const searched = await viewer.get(`${suppressionBase(northwind.id)}?search=customer-mail&reason=complaint&scope=account`);
    expect(searched.body.suppressions.map((row: any) => row.email)).toEqual(['k.tanaka@customer-mail.example']);
    expect(h.calls.at(-1)!.search).toContain('search=customer-mail');
    expect((await viewer.get(`${suppressionBase(northwind.id)}?reason=bounced`)).status).toBe(400);

    expect((await owner.get(suppressionBase(kite.id))).body).toMatchObject({ available: false });
    expect((await owner.get(suppressionBase(aurora.id))).body.suppressions).toHaveLength(2);
    // Suppressions belong to the account: a zone binding does not reach them, nor does another account.
    expect((await apexViewer.get(suppressionBase(northwind.id))).status).toBe(404);
    expect((await viewer.get(suppressionBase(aurora.id))).status).toBe(404);
  });

  test('validates suppressions before Cloudflare sees them', async () => {
    const before = h.writes('/suppressions').length;
    const url = suppressionBase(northwind.id);
    expect((await viewer.post(url, { email: 'x@example.org' })).status).toBe(403);
    const bad = await operator.post(url, { email: 'not-an-address', scope: { type: 'sending_domain', value: 'not a domain' } });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['email', 'scope.value']));
    expect((await operator.post(url, { email: 'x@example.org', note: 'n'.repeat(1001) })).status).toBe(400);
    expect((await operator.post(url, { email: 'x@example.org', expiresAt: 'tomorrow' })).status).toBe(400);
    expect((await operator.patch(`${url}/some-id`, {})).status).toBe(400);
    expect(h.writes('/suppressions')).toHaveLength(before);
  });

  test('adds, edits and lifts a suppression', async () => {
    const url = suppressionBase(northwind.id);
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const created = await operator.post(url, {
      email: ' Former.Customer@Example.org ', scope: { type: 'sending_domain', value: 'Mail.Northwind.example' }, note: 'Asked by phone to stop all mail', expiresAt,
    });
    expect(created.status).toBe(201);
    expect(created.body.suppression).toMatchObject({
      email: 'former.customer@example.org', reason: 'manual', scope: { type: 'sending_domain', value: 'mail.northwind.example' }, note: 'Asked by phone to stop all mail', readOnly: false,
    });
    const id = created.body.suppression.id;
    createdSuppressions.push(id);
    expect(h.writes('/suppressions').at(-1)).toMatchObject({
      method: 'POST', body: { email: 'former.customer@example.org', scope: { type: 'sending_domain', value: 'mail.northwind.example' }, expires_at: expiresAt },
    });
    expect(h.audits('email_sending.suppression.create').at(-1)).toMatchObject({
      status: 'ok', targetScope: `account:${northwind.id}`, summary: `Suppressed former.customer@example.org for mail.northwind.example until ${expiresAt.slice(0, 10)}`,
    });
    // Cloudflare answers an address already suppressed in that scope with the existing entry.
    expect((await operator.post(url, { email: 'former.customer@example.org', scope: { type: 'sending_domain', value: 'mail.northwind.example' } })).body.suppression.id).toBe(id);

    const edited = await operator.patch(`${url}/${id}`, { note: '', expiresAt: null });
    expect(edited.status).toBe(200);
    expect(edited.body.suppression).toMatchObject({ note: null, expiresAt: null });
    expect(h.audits('email_sending.suppression.update').at(-1)!.summary).toBe('Suppression of former.customer@example.org: note cleared; now permanent');

    expect((await viewer.del(`${url}/${id}`)).status).toBe(403);
    expect((await operator.del(`${url}/${id}`)).status).toBe(204);
    createdSuppressions.pop();
    expect(h.audits('email_sending.suppression.delete').at(-1)!.summary).toBe('Lifted the suppression of former.customer@example.org (manual, mail.northwind.example)');
    expect((await operator.del(`${url}/${id}`)).status).toBe(404);
  });

  test('entries Cloudflare manages are refused before any write', async () => {
    const url = suppressionBase(northwind.id);
    const policy = (await viewer.get(url)).body.suppressions.find((row: any) => row.readOnly);
    const before = h.writes('/suppressions').length;
    const refused = await operator.del(`${url}/${policy.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('Cloudflare manages');
    expect((await operator.patch(`${url}/${policy.id}`, { note: 'x' })).status).toBe(409);
    expect(h.writes('/suppressions')).toHaveLength(before);
  });

  test('Cloudflare errors come through and are audited', async () => {
    const restore = h.override('POST', /\/email\/sending\/suppressions$/, () => h.cfError(429, 0, 'Too many suppression writes'), { once: true });
    try {
      const res = await operator.post(suppressionBase(northwind.id), { email: 'busy@example.org' });
      expect(res.status).toBe(502);
      expect(res.body.error).toContain('Too many suppression writes');
      expect(h.audits('email_sending.suppression.create').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 429 });
    } finally {
      restore();
    }
  });
});
