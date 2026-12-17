import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Subscriptions, usage and zone plans against the demo's fake Cloudflare. Northwind: an Enterprise zone (contract),
// one Business, two Pro and three Free zones, plus Workers Paid, Load Balancing and a cancelled Stream subscription.
// Aurora pays its Pro zone yearly; Kite has no pay-as-you-go usage.
const h = await demoHarness('billing');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const labs = zoneByName('northwind-labs.example');
const cdn = zoneByName('northwind-cdn.example');
const apex = zoneByName('northwind.example');
const billing = (accountId: string) => `/api/accounts/${accountId}/billing`;
const plan = (zoneId: string) => `/api/zones/${zoneId}/plan`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const viewer = await h.user('viewer', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const zoneViewer = await h.user('viewer', { zone: labs.id });

// Fake state is shared with the other test files of the run: put every zone back on the plan it started on.
const seeded = new Map([[labs.id, labs.plan], [cdn.id, cdn.plan]]);
afterAll(() => {
  for (const zone of [labs, cdn]) zone.plan = seeded.get(zone.id)!;
  h.cleanup();
});

const cachedPlan = async (zoneId: string) => ((await owner.get('/api/assets/zones')).body.zones as any[]).find((zone) => zone.cfZoneId === zoneId)?.planId;

describe('subscriptions and zone plans (read-only)', () => {
  test('lists account subscriptions, every zone with its plan, and the monthly total', async () => {
    expect((await h.anonymous().get(billing(northwind.id))).status).toBe(401);
    const res = await viewer.get(billing(northwind.id));
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.billingReadable).toBe(true);
    expect(h.calls.some((call) => call.path === `/accounts/${northwind.id}/subscriptions`)).toBe(true);
    // Account products first, then zone plans.
    expect(body.subscriptions.map((s: any) => s.product).slice(0, 3)).toEqual(['Load Balancing', 'Stream', 'Workers Paid']);
    expect(body.subscriptions.find((s: any) => s.product === 'Stream')).toMatchObject({ state: 'Cancelled', zone: null });
    expect(body.subscriptions.find((s: any) => s.zone?.name === 'northwind-shop.example')).toMatchObject({
      product: 'Business Website', ratePlanId: 'business', price: 250, frequency: 'monthly', monthlyPrice: 250, state: 'Paid', contract: false,
    });
    expect(body.subscriptions.find((s: any) => s.zone?.name === 'northwind.example')).toMatchObject({ contract: true, ratePlanId: 'enterprise' });

    expect(body.zones).toHaveLength(northwind.zones.length);
    expect(body.zones.find((z: any) => z.name === 'northwind-labs.example')).toMatchObject({ planId: 'free', price: 0, monthlyPrice: 0, state: null, frequency: null });
    expect(body.zones.find((z: any) => z.name === 'northwind-cdn.example')).toMatchObject({ planId: 'pro', price: 25, monthlyPrice: 25, state: 'Paid' });
    expect(body.zones.find((z: any) => z.name === 'northwind.example')).toMatchObject({ planId: 'enterprise', contract: true });
    expect(body.zones.find((z: any) => z.name === 'northwind-cdn.example').currentPeriodEnd).toBeTruthy();
    // Workers 5 + Load Balancing 5 + Business 250 + two Pro 25: the cancelled Stream and the Enterprise contract are left out.
    expect(body.totals).toEqual({ monthly: 310, currency: 'USD', contracts: 1 });
  });

  test('puts yearly plans on a monthly footing', async () => {
    const res = await owner.get(billing(aurora.id));
    expect(res.body.zones.find((z: any) => z.name === 'aurora-press.example')).toMatchObject({ price: 240, frequency: 'yearly', monthlyPrice: 20 });
    expect(res.body.totals.monthly).toBe(275);
  });

  test('without Billing Read the zones still show their plans and list prices', async () => {
    const restore = h.override('GET', /\/subscriptions$/, () => h.cfError(403, 9109, 'Unauthorized to access requested resource'));
    const res = await owner.get(billing(northwind.id));
    restore();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ billingReadable: false, subscriptions: [] });
    expect(res.body.zones.find((z: any) => z.name === 'northwind-shop.example')).toMatchObject({ price: 250, monthlyPrice: 250, state: null });
    // Business 250 + two Pro 25 from the list prices; the Enterprise zone is a contract.
    expect(res.body.totals).toEqual({ monthly: 300, currency: 'USD', contracts: 1 });
  });

  test('other Cloudflare failures are passed on', async () => {
    const restore = h.override('GET', /\/subscriptions$/, () => h.cfError(500, 10000, 'Internal error'));
    const res = await owner.get(billing(northwind.id));
    restore();
    expect(res.status).toBe(502);
  });

  test('is out of reach for zone-scoped and other-account users', async () => {
    expect((await viewer.get(billing(aurora.id))).status).toBe(404);
    expect((await zoneViewer.get(billing(northwind.id))).status).toBe(404);
  });
});

describe('billable usage', () => {
  test('sums the daily records of the current billing period by service', async () => {
    const res = await viewer.get(`${billing(northwind.id)}/usage`);
    expect(res.status).toBe(200);
    const usage = res.body.usage;
    expect(usage).toMatchObject({ available: true, reason: null, currency: 'USD' });
    expect(usage.lines.map((line: any) => line.service).sort()).toEqual(['R2 Storage', 'Workers KV Reads', 'Workers Standard CPU Time', 'Workers Standard Requests']);
    const requests = usage.lines.find((line: any) => line.service === 'Workers Standard Requests');
    expect(requests).toMatchObject({ family: 'Workers', unit: 'Requests' });
    expect(requests.quantity).toBeGreaterThan(10_000_000);
    expect(requests.cost).toBeGreaterThan(0);
    // KV reads stay inside what the plan includes.
    expect(usage.lines.find((line: any) => line.service === 'Workers KV Reads').cost).toBe(0);
    expect(usage.total).toBeCloseTo(usage.lines.reduce((sum: number, line: any) => sum + line.cost, 0), 2);
    expect(usage.from < usage.to).toBe(true);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/billable-usage`, search: '' });
  });

  test('an account without usage has an empty period', async () => {
    const usage = (await owner.get(`${billing(kite.id)}/usage`)).body.usage;
    expect(usage).toMatchObject({ available: true, lines: [], total: 0 });
  });

  test('no usage data is a state, not an error', async () => {
    const restore = h.override('GET', /\/billable-usage$/, () => h.cfError(403, 9109, 'Unauthorized to access requested resource'));
    const denied = (await owner.get(`${billing(northwind.id)}/usage`)).body.usage;
    restore();
    expect(denied).toMatchObject({ available: false, reason: 'permission', lines: [] });
    const again = h.override('GET', /\/billable-usage$/, () => h.cfError(400, 1002, 'Account is not covered'));
    const uncovered = (await owner.get(`${billing(northwind.id)}/usage`)).body.usage;
    again();
    expect(uncovered).toMatchObject({ available: false, reason: 'unavailable' });
    expect(uncovered.message).toContain('not covered');
  });
});

describe('zone plan change', () => {
  test('lists the plans a zone can move to, the current one marked', async () => {
    const res = await zoneViewer.get(plan(labs.id));
    expect(res.status).toBe(200);
    expect(res.body.plans.map((p: any) => [p.planId, p.price, p.current, p.canSubscribe])).toEqual([
      ['free', 0, true, true], ['pro', 25, false, true], ['business', 250, false, true], ['enterprise', 0, false, false],
    ]);
    // A contract zone changes plan through its account team.
    const contract = (await owner.get(plan(apex.id))).body.plans;
    expect(contract.every((p: any) => !p.canSubscribe)).toBe(true);
  });

  test('validates and authorizes before Cloudflare is asked', async () => {
    const before = h.writes('/subscription').length;
    expect((await viewer.put(plan(labs.id), { planId: 'pro', confirm: labs.name })).status).toBe(403);
    expect((await operator.put(plan(labs.id), { planId: 'pro', confirm: labs.name })).status).toBe(403);
    expect((await zoneViewer.put(plan(labs.id), { planId: 'pro', confirm: labs.name })).status).toBe(403);
    const bad = await owner.put(plan(labs.id), { planId: 'platinum', confirm: '' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['planId', 'confirm']));
    const mismatch = await owner.put(plan(labs.id), { planId: 'pro', confirm: 'northwind.example' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.issues[0]).toMatchObject({ path: 'confirm' });
    expect((await owner.put(plan(labs.id), { planId: 'free', confirm: labs.name })).status).toBe(409);
    const enterprise = await owner.put(plan(labs.id), { planId: 'enterprise', confirm: labs.name });
    expect(enterprise.status).toBe(409);
    expect(enterprise.body.error).toContain('not self-serve');
    expect((await owner.put(plan(apex.id), { planId: 'business', confirm: apex.name })).status).toBe(409);
    expect(h.writes('/subscription')).toHaveLength(before);
  });

  test('a Free zone moves up: a subscription is created and the cached plan follows', async () => {
    const res = await owner.put(plan(labs.id), { planId: 'pro', confirm: 'Northwind-Labs.example' });
    expect(res.status).toBe(200);
    expect(res.body.zone).toEqual({ planId: 'pro', planName: 'Pro Website' });
    expect(res.body.subscription).toMatchObject({ ratePlanId: 'pro', price: 25, frequency: 'monthly', state: 'Paid' });
    expect(h.writes('/subscription').at(-1)).toMatchObject({ method: 'POST', path: `/zones/${labs.id}/subscription`, body: { rate_plan: { id: 'pro' }, frequency: 'monthly' } });
    expect(await cachedPlan(labs.id)).toBe('pro');
    const search = await owner.get('/api/assets/search?q=northwind-labs');
    expect(search.body.results.find((r: any) => r.type === 'zone').subtitle).toContain('Pro Website');
    const audit = h.audits('zone.plan.change').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `zone:${labs.id}` });
    expect(audit.summary).toBe('Changed the plan of northwind-labs.example from Free Website to Pro Website (USD 25/monthly)');
    // The account overview sees it too.
    expect((await owner.get(billing(northwind.id))).body.totals.monthly).toBe(335);
  });

  test('a paid zone changes plan in place, and back to Free ends its subscription', async () => {
    const up = await owner.put(plan(cdn.id), { planId: 'business', confirm: cdn.name });
    expect(up.status).toBe(200);
    expect(h.writes('/subscription').at(-1)).toMatchObject({ method: 'PUT', body: { rate_plan: { id: 'business' } } });
    expect(await cachedPlan(cdn.id)).toBe('business');
    expect((await owner.put(plan(cdn.id), { planId: 'pro', confirm: cdn.name })).status).toBe(200);
    expect(await cachedPlan(cdn.id)).toBe('pro');

    const down = await owner.put(plan(labs.id), { planId: 'free', confirm: labs.name });
    expect(down.status).toBe(200);
    expect(down.body.zone.planId).toBe('free');
    expect(h.writes('/subscription').at(-1)).toMatchObject({ method: 'PUT', body: { rate_plan: { id: 'free' } } });
    expect(await cachedPlan(labs.id)).toBe('free');
    expect(h.audits('zone.plan.change').at(-1)!.summary).toContain('to Free Website (no charge)');
  });

  test('Cloudflare refusals are passed on and audited', async () => {
    h.override('POST', /\/subscription$/, () => h.cfError(400, 1210, 'A payment method is required to subscribe'), { once: true });
    const res = await owner.put(plan(labs.id), { planId: 'business', confirm: labs.name });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('payment method');
    expect(h.audits('zone.plan.change').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 400 });
    expect(await cachedPlan(labs.id)).toBe('free');
  });
});
