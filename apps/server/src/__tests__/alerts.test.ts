import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare account alerting against the demo's fake Cloudflare: Northwind (Enterprise; six policies, two webhooks,
// two PagerDuty services, a month of history, one silence), Aurora (Business; one policy) and Kite (Pro; nothing).
const h = await demoHarness('alerts');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/alerts`;
const nw = base(northwind.id);

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });

const created = { policies: [] as string[], webhooks: [] as string[], silences: [] as string[] };
const zoneId = (name: string) => northwind.zones.find((zone) => zone.name === name)!.id;

afterAll(async () => {
  for (const id of created.silences) await owner.del(`${nw}/silences/${id}`);
  for (const id of created.policies) await owner.del(`${nw}/policies/${id}`);
  for (const id of created.webhooks) await owner.del(`${nw}/webhooks/${id}`);
  h.cleanup();
});

const policy = (extra: Record<string, unknown> = {}) => ({
  name: 'Shop certificates', alertType: 'universal_ssl_event_type', filters: { zones: [zoneId('northwind-shop.example')] },
  mechanisms: { email: ['Oncall@Northwind.example'] }, ...extra,
});

describe('Cloudflare alerts: overview', () => {
  test('reads policies, destinations and the catalogue the account can use, without webhook secrets', async () => {
    expect((await h.anonymous().get(nw)).status).toBe(401);
    const res = await viewer.get(nw);
    expect(res.status).toBe(200);
    expect(res.body.policies.map((p: any) => p.name)).toEqual([
      'Certificate renewals', 'Checkout API health', 'HTTP DDoS attacks', 'Maintenance in Frankfurt and Amsterdam', 'Storefront origin errors', 'Workers requests over 10M',
    ]);
    const origin = res.body.policies.find((p: any) => p.name === 'Storefront origin errors');
    expect(origin).toMatchObject({ alertType: 'http_alert_origin_error', enabled: true, filters: { slo: ['99.9'] }, mechanisms: { email: ['oncall@northwind.example'] } });
    expect(origin.mechanisms.webhooks).toHaveLength(1);
    expect(origin.mechanisms.pagerduty).toHaveLength(1);
    expect(res.body.pagerduty.map((s: any) => s.name)).toEqual(['Platform on-call', 'Payments escalation']);
    expect(res.body.eligibility).toEqual({ email: { eligible: true, ready: true }, webhook: { eligible: true, ready: true }, pagerduty: { eligible: true, ready: true } });

    const slack = res.body.webhooks.find((w: any) => w.type === 'slack');
    expect(slack).toMatchObject({ name: 'Ops Slack #incidents', urlPreview: 'https://hooks.slack.com/services/…' });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('nw-bridge-7d1f0c');
    expect(text).not.toContain('q8vX2mJr7kPz1sWd');
    expect(text).not.toContain('"secret"');

    const types = res.body.catalogue.map((t: any) => t.type);
    expect(types).toContain('advanced_ddos_attack_l7_alert');
    const originType = res.body.catalogue.find((t: any) => t.type === 'http_alert_origin_error');
    expect(originType).toMatchObject({ product: 'Origin Monitoring', displayName: 'Origin Error Rate Alert' });
    expect(originType.filters).toEqual([
      { key: 'zones', required: true, multiple: true, values: null },
      { key: 'slo', required: false, multiple: false, values: [{ id: '99.0', label: 'SLO of 99.0%' }, { id: '99.5', label: 'SLO of 99.5%' }, { id: '99.9', label: 'SLO of 99.9%' }] },
    ]);
    // Another account's alerts are out of reach for an account-scoped user.
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('the catalogue and destinations follow the plan: Aurora has one policy, Kite none and no PagerDuty', async () => {
    const auroraView = (await owner.get(base(aurora.id))).body;
    expect(auroraView.policies.map((p: any) => p.name)).toEqual(['Certificate renewals']);
    expect(auroraView.catalogue.map((t: any) => t.type)).not.toContain('advanced_ddos_attack_l7_alert');
    expect(auroraView.catalogue.map((t: any) => t.type)).toContain('http_alert_origin_error');
    const kiteView = (await owner.get(base(kite.id))).body;
    expect(kiteView.policies).toEqual([]);
    expect(kiteView.webhooks).toEqual([]);
    expect(kiteView.eligibility.pagerduty.eligible).toBe(false);
    expect(kiteView.eligibility.webhook.eligible).toBe(true);
    expect(kiteView.catalogue.map((t: any) => t.type)).not.toContain('http_alert_origin_error');
  });
});

describe('Cloudflare alerts: policies', () => {
  test('writes need platform:write on the account', async () => {
    expect((await viewer.post(`${nw}/policies`, policy())).status).toBe(403);
    expect((await operator.post(`${nw}/policies`, policy())).status).toBe(403);
    expect((await operator.request('PATCH', `${nw}/policies/x`, { enabled: false })).status).toBe(403);
  });

  test('validates policies before Cloudflare sees them', async () => {
    const before = h.writes('/alerting/v3/policies').length;
    const bad = await admin.post(`${nw}/policies`, { name: ' ', alertType: 'Not A Type', mechanisms: { email: ['not-an-address'] } });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'alertType', 'mechanisms.email.0']));
    const nowhere = await admin.post(`${nw}/policies`, policy({ mechanisms: {} }));
    expect(nowhere.body.issues).toEqual([expect.objectContaining({ path: 'mechanisms', params: { key: 'noDestination' } })]);
    expect((await admin.post(`${nw}/policies`, policy({ surprise: true }))).status).toBe(400);

    // Checked against the account's catalogue: the alert type must be offered, its filters must suit it.
    const missing = await admin.post(`${nw}/policies`, policy({ filters: {} }));
    expect(missing.body.issues).toEqual([expect.objectContaining({ path: 'filters.zones', params: { key: 'required' } })]);
    const odd = await admin.post(`${nw}/policies`, policy({ alertType: 'http_alert_origin_error', filters: { zones: [zoneId('northwind.example')], slo: ['42'] } }));
    expect(odd.body.issues).toEqual([expect.objectContaining({ path: 'filters.slo', params: { key: 'notOffered' } })]);
    const two = await admin.post(`${nw}/policies`, policy({ alertType: 'http_alert_origin_error', filters: { zones: [zoneId('northwind.example')], slo: ['99.0', '99.9'] } }));
    expect(two.body.issues).toEqual([expect.objectContaining({ path: 'filters.slo', params: { key: 'oneValue' } })]);
    const unoffered = await owner.post(`${base(kite.id)}/policies`, { ...policy(), alertType: 'http_alert_origin_error', filters: {} });
    expect(unoffered.body.issues).toEqual([expect.objectContaining({ path: 'alertType', params: { key: 'notOffered' } })]);
    expect(h.writes('/alerting/v3/policies')).toHaveLength(before);
  });

  test('creates a policy', async () => {
    const res = await admin.post(`${nw}/policies`, policy({ description: 'Certificates of the shop zone' }));
    expect(res.status).toBe(201);
    expect(res.body.policy).toMatchObject({
      name: 'Shop certificates', alertType: 'universal_ssl_event_type', enabled: true, description: 'Certificates of the shop zone',
      filters: { zones: [zoneId('northwind-shop.example')] }, mechanisms: { email: ['oncall@northwind.example'], webhooks: [], pagerduty: [] },
    });
    created.policies.push(res.body.policy.id);
    expect(h.writes('/alerting/v3/policies').at(-1)).toMatchObject({
      method: 'POST',
      body: { name: 'Shop certificates', alert_type: 'universal_ssl_event_type', enabled: true, mechanisms: { email: [{ id: 'oncall@northwind.example' }] } },
    });
    expect(h.audits('alerts.policy.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(h.audits('alerts.policy.create').at(-1)!.summary).toContain('Universal SSL Alert');
  });

  test('a destination Cloudflare refuses comes back as its error, and is audited', async () => {
    const restore = h.override('POST', /\/alerting\/v3\/policies$/, () => h.cfError(403, 17008, 'PagerDuty destinations are not available on this account plan'), { once: true });
    const res = await admin.post(`${nw}/policies`, policy({ name: 'Refused' }));
    restore();
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('PagerDuty destinations are not available');
    expect(h.audits('alerts.policy.create').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 403 });
  });

  test('the switch sends the whole policy back with only enabled changed, keeping the alert interval', async () => {
    const list = (await admin.get(nw)).body.policies;
    const checkout = list.find((p: any) => p.name === 'Checkout API health');
    expect(checkout.alertInterval).toBe('30m');
    const off = await admin.request('PATCH', `${nw}/policies/${checkout.id}`, { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.policy.enabled).toBe(false);
    expect(h.writes(`/policies/${checkout.id}`).at(-1)).toMatchObject({
      method: 'PUT', body: { name: 'Checkout API health', enabled: false, alert_interval: '30m', filters: { status: ['Unhealthy'] }, alert_type: 'health_check_status_notification' },
    });
    expect(h.audits('alerts.policy.disable').at(-1)!.summary).toBe('Disabled alert policy "Checkout API health"');
    expect((await admin.request('PATCH', `${nw}/policies/${checkout.id}`, { enabled: true })).body.policy.enabled).toBe(true);
    expect(h.audits('alerts.policy.enable')).toHaveLength(1);
    expect((await admin.request('PATCH', `${nw}/policies/${checkout.id}`, { enabled: 'yes' })).status).toBe(400);
  });

  test('updates a policy and records what changed', async () => {
    const id = created.policies[0]!;
    const webhooks = (await admin.get(nw)).body.webhooks;
    const res = await admin.put(`${nw}/policies/${id}`, policy({ name: 'Shop certificates (ops)', mechanisms: { email: [], webhooks: [webhooks[0].id] } }));
    expect(res.status).toBe(200);
    expect(res.body.policy).toMatchObject({ name: 'Shop certificates (ops)', mechanisms: { email: [], webhooks: [webhooks[0].id] } });
    expect(h.writes(`/policies/${id}`).at(-1)!.body.mechanisms).toEqual({ webhooks: [{ id: webhooks[0].id }] });
    const summary = h.audits('alerts.policy.update').at(-1)!.summary;
    expect(summary).toContain('name "Shop certificates (ops)"');
    expect(summary).toContain('destinations now 1 webhook');
    expect((await admin.put(`${nw}/policies/missing`, policy())).status).toBe(404);
  });

  test('sends a test alert to every destination and it shows in the history', async () => {
    const id = created.policies[0]!;
    expect((await viewer.post(`${nw}/policies/${id}/test`)).status).toBe(403);
    const res = await admin.post(`${nw}/policies/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ destinations: 1 });
    expect(h.writes(`/policies/${id}/test`)).toHaveLength(1);
    expect(h.audits('alerts.policy.test').at(-1)).toMatchObject({ status: 'ok' });
    const history = (await viewer.get(`${nw}/history?range=24h`)).body;
    expect(history.entries[0]).toMatchObject({ policyId: id, name: 'Shop certificates (ops)', mechanismType: 'webhook' });
  });
});

describe('Cloudflare alerts: destinations', () => {
  test('validates webhooks before Cloudflare sees them', async () => {
    const before = h.writes('/destinations/webhooks').length;
    expect((await viewer.post(`${nw}/webhooks`, { name: 'x', url: 'https://hooks.example/x' })).status).toBe(403);
    const bad = await admin.post(`${nw}/webhooks`, { name: '', url: 'http://ops.northwind.example/hook' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'name' }), expect.objectContaining({ path: 'url', params: { key: 'httpsUrl' } }),
    ]));
    expect((await admin.post(`${nw}/webhooks`, { name: 'x', url: 'https://user:pw@ops.northwind.example/hook' })).status).toBe(400);
    expect(h.writes('/destinations/webhooks')).toHaveLength(before);
  });

  test('creates a webhook; the secret goes to Cloudflare once and never comes back', async () => {
    const res = await admin.post(`${nw}/webhooks`, { name: 'Incident bot', url: 'https://bot.northwind.example/cf/alerts?token=abc123', secret: 'very-secret-value' });
    expect(res.status).toBe(201);
    expect(res.body.webhook).toMatchObject({ name: 'Incident bot', type: 'generic', urlPreview: 'https://bot.northwind.example/cf/…' });
    expect(JSON.stringify(res.body)).not.toContain('very-secret-value');
    expect(JSON.stringify(res.body)).not.toContain('abc123');
    created.webhooks.push(res.body.webhook.id);
    expect(h.writes('/destinations/webhooks').at(-1)).toMatchObject({ method: 'POST', body: { secret: 'very-secret-value' } });
    const audit = h.audits('alerts.webhook.create').at(-1)!;
    expect(audit.summary).toBe('Created alert webhook "Incident bot" to bot.northwind.example with a secret');
    expect(JSON.stringify((await viewer.get(nw)).body)).not.toContain('very-secret-value');
  });

  test('a webhook Cloudflare cannot reach is refused with its message', async () => {
    const res = await admin.post(`${nw}/webhooks`, { name: 'Dead end', url: 'https://unreachable.northwind.example/hook' });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('Failed to send a test message');
    expect(h.audits('alerts.webhook.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('renames a webhook; URL and secret stay fixed', async () => {
    const id = created.webhooks[0]!;
    expect((await admin.put(`${nw}/webhooks/${id}`, { name: 'Incident bot v2', url: 'https://x.example' })).status).toBe(400);
    const res = await admin.put(`${nw}/webhooks/${id}`, { name: 'Incident bot v2' });
    expect(res.status).toBe(200);
    expect(res.body.webhook.name).toBe('Incident bot v2');
    expect(h.writes(`/destinations/webhooks/${id}`).at(-1)).toMatchObject({ method: 'PUT', body: { name: 'Incident bot v2' } });
    expect(h.audits('alerts.webhook.rename').at(-1)!.summary).toBe('Renamed alert webhook "Incident bot" to "Incident bot v2"');
  });

  test('a webhook still used by a policy cannot be deleted; an unused one can', async () => {
    const inUse = (await admin.get(nw)).body.webhooks.find((w: any) => w.name === 'Ops Slack #incidents');
    const refused = await admin.del(`${nw}/webhooks/${inUse.id}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('used by');
    const id = created.webhooks.pop()!;
    expect((await viewer.del(`${nw}/webhooks/${id}`)).status).toBe(403);
    expect((await admin.del(`${nw}/webhooks/${id}`)).status).toBe(204);
    expect(h.audits('alerts.webhook.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.del(`${nw}/webhooks/${id}`)).status).toBe(404);
  });

  test('disconnects PagerDuty, and says so when nothing is connected', async () => {
    expect((await owner.del(`${base(aurora.id)}/pagerduty`)).status).toBe(409);
    expect((await viewer.del(`${nw}/pagerduty`)).status).toBe(403);
    // Answered here so the fake keeps its services for the rest of the run.
    const restore = h.override('DELETE', /\/destinations\/pagerduty$/, () => h.cfOk(null), { once: true });
    expect((await admin.del(`${nw}/pagerduty`)).status).toBe(204);
    restore();
    expect(h.writes('/destinations/pagerduty').at(-1)).toMatchObject({ method: 'DELETE' });
    expect(h.audits('alerts.pagerduty.disconnect').at(-1)!.summary).toContain('Platform on-call, Payments escalation');
  });
});

describe('Cloudflare alerts: history and silences', () => {
  test('reads the history in pages within a time range', async () => {
    const month = await viewer.get(`${nw}/history?range=30d&perPage=10`);
    expect(month.status).toBe(200);
    expect(month.body.entries).toHaveLength(10);
    expect(month.body.totalCount).toBeGreaterThan(20);
    const sent = month.body.entries.map((entry: any) => entry.sent);
    expect(sent).toEqual([...sent].sort().reverse());
    const call = h.calls.at(-1)!;
    expect(call.path).toBe(`/accounts/${northwind.id}/alerting/v3/history`);
    const query = new URLSearchParams(call.search);
    expect(query.get('per_page')).toBe('10');
    expect(Date.parse(query.get('before')!) - Date.parse(query.get('since')!)).toBe(30 * 86_400_000);
    const second = await viewer.get(`${nw}/history?range=30d&perPage=10&page=2`);
    expect(second.body.page).toBe(2);
    expect(second.body.entries[0].id).not.toBe(month.body.entries[0].id);
    const day = await viewer.get(`${nw}/history?range=24h`);
    expect(day.body.totalCount).toBeLessThan(month.body.totalCount);
    expect((await viewer.get(`${nw}/history?range=1y`)).status).toBe(400);
    expect((await viewer.get(`${nw}/history?perPage=2`)).status).toBe(400);
    expect((await viewer.get(`${base(kite.id)}/history`)).status).toBeGreaterThanOrEqual(403);
    expect((await owner.get(`${base(kite.id)}/history`)).body).toEqual({ entries: [], page: 1, perPage: 25, totalCount: 0 });
  });

  test('silences a policy for a while and ends the silence', async () => {
    const listed = (await viewer.get(`${nw}/silences`)).body.silences;
    expect(listed).toHaveLength(1);
    const policyId = created.policies[0]!;
    const start = new Date(Date.now() + 60_000).toISOString();
    const end = new Date(Date.now() + 3_600_000).toISOString();

    expect((await viewer.post(`${nw}/silences`, { policyId, startTime: start, endTime: end })).status).toBe(403);
    const backwards = await admin.post(`${nw}/silences`, { policyId, startTime: end, endTime: start });
    expect(backwards.body.issues).toEqual([expect.objectContaining({ path: 'endTime', params: { key: 'endAfterStart' } })]);
    expect(h.writes('/alerting/v3/silences')).toHaveLength(0);
    const past = await admin.post(`${nw}/silences`, { policyId, startTime: '2020-01-01T00:00:00Z', endTime: '2020-01-02T00:00:00Z' });
    expect(past.status).toBe(502);
    expect(past.body.error).toContain('end_time must be in the future');

    const res = await admin.post(`${nw}/silences`, { policyId, startTime: start, endTime: end });
    expect(res.status).toBe(201);
    const silence = res.body.silences.find((entry: any) => entry.policyId === policyId);
    expect(silence).toMatchObject({ startTime: start, endTime: end });
    created.silences.push(silence.id);
    expect(h.writes('/alerting/v3/silences').at(-1)).toMatchObject({ method: 'POST', body: [{ policy_id: policyId, start_time: start, end_time: end }] });
    expect(h.audits('alerts.silence.create').at(-1)!.summary).toContain('Shop certificates (ops)');

    expect((await admin.del(`${nw}/silences/${created.silences.pop()}`)).status).toBe(204);
    expect(h.audits('alerts.silence.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await viewer.get(`${nw}/silences`)).body.silences).toHaveLength(1);
    expect((await admin.del(`${nw}/silences/missing`)).status).toBe(404);
  });

  test('deletes a policy', async () => {
    const id = created.policies.pop()!;
    expect((await viewer.del(`${nw}/policies/${id}`)).status).toBe(403);
    expect((await admin.del(`${nw}/policies/${id}`)).status).toBe(204);
    expect(h.audits('alerts.policy.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.get(nw)).body.policies).toHaveLength(6);
    expect((await admin.del(`${nw}/policies/${id}`)).status).toBe(404);
  });
});
