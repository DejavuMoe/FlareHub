import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare Registrar against the demo's fake: Northwind registers six domains (one expiring in 5 days with
// auto-renew off, one in 20 days with auto-renew on, one in redemption, one without a FlareHub zone), Aurora one
// (97 days out), Kite none.
const h = await demoHarness('registrar');
const { accountByKey, zoneByName } = await import('../demo/data');
const { ok } = await import('../demo/router');
const { remindExpiringDomains, reminderText } = await import('../services/registrar-reminders');
const { registrarReminderStage, REGISTRAR_REMINDER_DAYS } = await import('@flarehub/shared');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const base = (accountId: string) => `/api/accounts/${accountId}/registrar`;
const domain = (accountId: string, name: string) => `${base(accountId)}/domains/${name}`;
const DAY = 24 * 60 * 60 * 1000;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });        // admin-1
const operator = await h.user('operator', { account: northwind.id });  // operator-2
const viewer = await h.user('viewer', { account: northwind.id });      // viewer-3
const auroraViewer = await h.user('viewer', { account: aurora.id });   // viewer-4
await h.user('viewer', { zone: zoneByName('northwind-labs.example').id }); // viewer-5: one zone, not the account
const disabled = await h.user('viewer', { account: northwind.id });    // viewer-6, disabled below
void disabled;

const userId = (email: string) => h.database.sqlite.query<{ id: string }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id;
expect((await owner.patch(`/api/rbac/users/${userId('viewer-6@harness.test')}/status`, { status: 'disabled' })).status).toBe(200);

/** In-app registrar reminders per recipient email, oldest first. */
function inbox() {
  return h.database.sqlite
    .query<{ email: string; title: string; body: string; link: string }, []>(
      `SELECT u.email, n.title, n.body, n.link FROM in_app_notifications n JOIN users u ON u.id = n.user_id
        WHERE n.type = 'registrar.expiring' ORDER BY n.created_at, n.rowid`
    )
    .all();
}
const titlesFor = (email: string) => inbox().filter((row) => row.email === email).map((row) => row.title);

const changed = new Set<string>();
afterAll(async () => {
  // Fake state is shared across test files: put auto-renew back where the fixture had it.
  for (const name of changed) await owner.patch(domain(northwind.id, name), { autoRenew: name !== 'northwind-labs.example' });
  h.cleanup();
});

describe('Registrar domains', () => {
  test('lists registrations soonest expiry first, paired with FlareHub zones', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.registrations.map((r: any) => r.domainName)).toEqual([
      'northwind-legacy.example', 'northwind-labs.example', 'northwind-shop.example', 'northwind-docs.example', 'northwind.example', 'northwind-brand.example',
    ]);
    const labs = res.body.registrations[1];
    expect(labs).toMatchObject({ status: 'active', autoRenew: false, locked: true, privacyMode: 'redaction' });
    expect(labs.zone).toMatchObject({ cfZoneId: zoneByName('northwind-labs.example').id });
    expect(labs.zone.nameServers.length).toBeGreaterThan(0);
    expect(res.body.registrations.find((r: any) => r.domainName === 'northwind-brand.example')).toMatchObject({ zone: null, privacyMode: 'off' });
    expect(res.body.registrations.find((r: any) => r.domainName === 'northwind-docs.example').locked).toBe(false);
    const call = h.calls.at(-1)!;
    expect(call).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/registrar/registrations` });
    expect(call.search).toContain('sort_by=registry_expires_at');
    expect(call.search).toContain('per_page=50');

    expect((await owner.get(base(accountByKey('kite').id))).body.registrations).toEqual([]);
    // Another account's registrations are out of reach for an account-scoped user.
    expect((await viewer.get(base(aurora.id))).status).toBe(404);
  });

  test('follows the cursor to the last page', async () => {
    const all = (await viewer.get(base(northwind.id))).body.registrations;
    h.override('GET', /\/registrar\/registrations$/, (call) => {
      if (call.search.includes('cursor=')) return undefined;
      // The first page as Cloudflare would cut it after two items; the fake serves the rest from the cursor.
      const raw = (name: string) => ({ domain_name: name, status: 'active', created_at: '2025-01-01T00:00:00Z', expires_at: '2027-01-01T00:00:00Z', auto_renew: true, locked: true, privacy_mode: 'redaction' });
      return ok([raw('page-one-a.example'), raw('page-one-b.example')], { result_info: { count: 2, cursor: Buffer.from('offset:2').toString('base64url'), per_page: 2 } });
    }, { once: true });
    const before = h.calls.length;
    const res = await viewer.get(base(northwind.id));
    expect(h.calls.slice(before).filter((call) => call.path.endsWith('/registrar/registrations'))).toHaveLength(2);
    expect(res.body.registrations.map((r: any) => r.domainName)).toEqual(['page-one-a.example', 'page-one-b.example', ...all.slice(2).map((r: any) => r.domainName)]);
  });

  test('reads one registration and checks the name before Cloudflare sees it', async () => {
    const res = await viewer.get(domain(northwind.id, 'Northwind-Shop.example'));
    expect(res.status).toBe(200);
    expect(res.body.registration).toMatchObject({ domainName: 'northwind-shop.example', autoRenew: true });
    expect((await viewer.get(domain(northwind.id, 'missing.example'))).status).toBe(404);
    const before = h.calls.length;
    expect((await viewer.get(domain(northwind.id, 'not_a_domain'))).status).toBe(400);
    expect(h.calls).toHaveLength(before);
  });

  test('a Cloudflare refusal is shown as is', async () => {
    h.override('GET', /\/registrar\/registrations$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ cfStatus: 403 });
    expect(res.body.error).toContain('Authentication error');
  });
});

describe('auto-renew', () => {
  const labs = domain(northwind.id, 'northwind-labs.example');

  test('needs zone:manage and a valid body; nothing reaches Cloudflare otherwise', async () => {
    const before = h.writes('/registrar').length;
    expect((await viewer.patch(labs, { autoRenew: true })).status).toBe(403);
    expect((await operator.patch(labs, { autoRenew: true })).status).toBe(403);
    expect((await auroraViewer.patch(labs, { autoRenew: true })).status).toBe(404);
    expect((await admin.patch(labs, { autoRenew: 'yes' })).status).toBe(400);
    expect((await admin.patch(labs, {})).status).toBe(400);
    expect((await admin.patch(labs, { autoRenew: true, locked: false })).status).toBe(400);
    expect((await admin.patch(domain(northwind.id, 'bad name'), { autoRenew: true })).status).toBe(400);
    expect(h.writes('/registrar')).toHaveLength(before);
  });

  test('turns auto-renew on and off, audited', async () => {
    changed.add('northwind-labs.example');
    const on = await admin.patch(labs, { autoRenew: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ pending: false, registration: { domainName: 'northwind-labs.example', autoRenew: true } });
    expect(on.body.registration.zone).not.toBeNull();
    expect(h.writes('/registrar').at(-1)).toMatchObject({
      method: 'PATCH', path: `/accounts/${northwind.id}/registrar/registrations/northwind-labs.example`, body: { auto_renew: true },
    });
    const audit = h.audits('registrar.auto_renew').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(audit.summary).toContain('Turned auto-renew on for northwind-labs.example (expires ');
    expect((await viewer.get(labs)).body.registration.autoRenew).toBe(true);

    const off = await admin.patch(labs, { autoRenew: false });
    expect(off.body.registration.autoRenew).toBe(false);
    expect(h.audits('registrar.auto_renew').at(-1)!.summary).toContain('Turned auto-renew off');
    expect((await viewer.get(`${labs}/update-status`)).body).toMatchObject({ state: 'succeeded', completed: true, error: null });
    expect((await admin.patch(domain(northwind.id, 'missing.example'), { autoRenew: true })).status).toBe(404);
  });

  test('a change the registry has yet to confirm is pending; a failed one is an error', async () => {
    const workflow = (state: string, extra: Record<string, unknown> = {}) => h.cfOk({
      state, completed: state === 'succeeded' || state === 'failed', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      context: { domain_name: 'northwind-labs.example' }, links: { self: '/update-status' }, ...extra,
    });
    h.override('PATCH', /\/registrar\/registrations\//, () => workflow('in_progress'), { once: true });
    const pending = await admin.patch(labs, { autoRenew: true });
    expect(pending.body).toMatchObject({ pending: true, registration: { autoRenew: true } });

    h.override('PATCH', /\/registrar\/registrations\//, () => workflow('failed', { error: { code: 'registry_rejected', message: 'Registry rejected the update request.' } }), { once: true });
    const failed = await admin.patch(labs, { autoRenew: true });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain('Registry rejected the update request.');
    expect(h.audits('registrar.auto_renew').at(-1)).toMatchObject({ status: 'error' });
  });
});

describe('expiry reminders', () => {
  const now = Date.now();
  const nw = (role: string) => `${role}@harness.test`;

  test('thresholds are 30 and 7 days', () => {
    expect(REGISTRAR_REMINDER_DAYS).toEqual([30, 7]);
    expect(registrarReminderStage(now + 31 * DAY, now)).toBeNull();
    expect(registrarReminderStage(now + 30 * DAY, now)).toBe(30);
    expect(registrarReminderStage(now + 8 * DAY, now)).toBe(30);
    expect(registrarReminderStage(now + 7 * DAY, now)).toBe(7);
    expect(registrarReminderStage(now + 60_000, now)).toBe(7);
    expect(registrarReminderStage(now - 1, now)).toBeNull();
    expect(registrarReminderStage(null, now)).toBeNull();
  });

  test('reminds of domains within 30 and 7 days, worded by auto-renew, to the people who can see the account', async () => {
    const report = await remindExpiringDomains(now);
    expect(report).toEqual({ accounts: 3, failed: 0, reminded: 2 });
    const owners = inbox().filter((row) => row.email === 'owner@harness.test');
    expect(owners.map((row) => row.title).sort()).toEqual([
      'Domain northwind-labs.example expires in 5 days and will not renew',
      'Domain northwind-shop.example expires in 20 days',
    ]);
    const shop = owners.find((row) => row.title.includes('shop'))!;
    expect(shop.body).toContain('Auto-renew is on');
    expect(shop.link).toBe(`/registrar?account=${northwind.id}&item=northwind-shop.example`);
    const labs = owners.find((row) => row.title.includes('labs'))!;
    expect(labs.body).toContain('Auto-renew is off');
    expect(labs.body).toContain('stops resolving');
    // Account-level readers of Northwind get both; Aurora's reader, a one-zone reader and a disabled user get none.
    for (const email of [nw('admin-1'), nw('operator-2'), nw('viewer-3')]) expect(titlesFor(email)).toHaveLength(2);
    for (const email of [nw('viewer-4'), nw('viewer-5'), nw('viewer-6')]) expect(titlesFor(email)).toEqual([]);
  });

  test('each threshold goes out once per expiry date', async () => {
    expect((await remindExpiringDomains(now + 60_000)).reminded).toBe(0);
    // Labs is still within 7 days a day later: already told. Shop crosses into 7 days after 13 more days.
    expect((await remindExpiringDomains(now + DAY)).reminded).toBe(0);
    expect((await remindExpiringDomains(now + 16 * DAY)).reminded).toBe(1);
    expect(titlesFor('owner@harness.test').at(-1)).toBe('Domain northwind-shop.example expires in 4 days');
    expect(inbox().at(-1)!.body).toContain('If it has not renewed by now');
    expect((await remindExpiringDomains(now + 17 * DAY)).reminded).toBe(0);
  });

  test('a renewed domain is reminded again before its new expiry', async () => {
    const renewed = new Date(now + 400 * DAY).toISOString();
    const stop = h.override('GET', new RegExp(`/accounts/${northwind.id}/registrar/registrations$`), () => ok([
      { domain_name: 'northwind-labs.example', status: 'active', created_at: '2025-01-01T00:00:00Z', expires_at: renewed, auto_renew: false, locked: true, privacy_mode: 'redaction' },
    ], { result_info: { count: 1, cursor: '', per_page: 50 } }));
    try {
      expect((await remindExpiringDomains(now + 380 * DAY)).reminded).toBe(1);
      expect(titlesFor('owner@harness.test').at(-1)).toBe('Domain northwind-labs.example expires in 20 days and will not renew');
    } finally {
      stop();
    }
  });

  test('an account Cloudflare does not answer for is skipped; the others still get their reminders', async () => {
    const stop = h.override('GET', new RegExp(`/accounts/${northwind.id}/registrar/registrations$`), () => h.cfError(403, 10000, 'Authentication error'));
    try {
      const report = await remindExpiringDomains(now + 80 * DAY);
      expect(report).toEqual({ accounts: 2, failed: 1, reminded: 1 });
      expect(titlesFor(nw('viewer-4'))).toEqual(['Domain aurora-studio.example expires in 17 days']);
      expect(titlesFor(nw('viewer-3')).some((title) => title.includes('aurora'))).toBe(false);
    } finally {
      stop();
    }
  });

  test('wording within a day', () => {
    const text = reminderText({
      domainName: 'x.example', status: 'active', createdAt: null, expiresAt: new Date(now + 3 * 60 * 60 * 1000).toISOString(),
      autoRenew: false, locked: true, privacyMode: 'redaction', zone: null,
    }, 7, 'Acme', now);
    expect(text.title).toBe('Domain x.example expires within a day and will not renew');
  });
});
