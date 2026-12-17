import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Zero Trust Gateway against the demo's fake Cloudflare: Northwind (12 rules, 4 lists, 2 locations, TLS decryption on),
// Aurora (Zero Trust without policies) and Kite Labs (no Zero Trust at all).
const h = await demoHarness('gateway');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const kite = accountByKey('kite');
const aurora = accountByKey('aurora');
const base = (accountId: string) => `/api/accounts/${accountId}/gateway`;
const gw = base(northwind.id);

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });

const created = { rules: [] as string[], lists: [] as string[], locations: [] as string[] };
let dnsOrder: string[] = [];

afterAll(async () => {
  for (const id of created.rules) await owner.del(`${gw}/rules/${id}`);
  for (const id of created.lists) await owner.del(`${gw}/lists/${id}`);
  for (const id of created.locations) await owner.del(`${gw}/locations/${id}`);
  if (dnsOrder.length) await owner.post(`${gw}/rules/reorder`, { filter: 'dns', ids: dnsOrder });
  await owner.patch(`${gw}/settings`, { tlsDecrypt: true, blockPage: { name: 'Northwind IT' } });
  h.cleanup();
});

const ruleNamed = async (name: string) => ((await viewer.get(`${gw}/rules`)).body.rules as any[]).find((rule) => rule.name === name);

describe('Gateway availability', () => {
  test('an account with Zero Trust is available; one without is a calm state, not an error', async () => {
    expect((await h.anonymous().get(gw)).status).toBe(401);
    const status = await viewer.get(gw);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ available: true, providerName: 'Cloudflare' });
    expect(status.body.gatewayTag).toMatch(/^[0-9a-f]{32}$/);
    const refused = await owner.get(base(kite.id));
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ available: false, reason: 'unavailable' });
    expect(refused.body.message).toContain('Zero Trust');
    // An account-scoped user does not reach another account's Gateway.
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });
});

describe('Gateway rules', () => {
  test('lists every rule in precedence order, with its settings', async () => {
    const res = await viewer.get(`${gw}/rules`);
    expect(res.status).toBe(200);
    const rules = res.body.rules as any[];
    const count = (filter: string) => rules.filter((rule) => rule.filter === filter).length;
    expect([count('dns'), count('l4'), count('http')]).toEqual([5, 3, 4]);
    expect(rules.map((rule) => rule.precedence)).toEqual([...rules.map((rule) => rule.precedence)].sort((a, b) => a - b));
    expect(rules[0]).toMatchObject({ name: 'Block security threats', action: 'block', enabled: true, settings: { blockPageEnabled: true, blockReason: expect.any(String) } });
    expect(rules.find((rule) => rule.name === 'Block social networks').enabled).toBe(false);
    expect(rules.find((rule) => rule.name === 'Do not inspect banking')).toMatchObject({ filter: 'http', action: 'off' });
    expect(rules.find((rule) => rule.name === 'Send the legacy ERP on-premises').settings.l4override).toEqual({ ip: '10.20.0.15', port: 8443 });
    expect(rules.find((rule) => rule.name === 'Isolate newly seen domains').otherSettings).toEqual(['biso_admin_controls']);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/gateway/rules` });
  });

  test('validates rules before Cloudflare sees them', async () => {
    const before = h.writes('/gateway/rules').length;
    const url = `${gw}/rules`;
    const issues = async (body: unknown) => ((await admin.post(url, body)).body.issues as any[]).map((issue) => issue.path);
    expect(await issues({ name: '', filter: 'dns', action: 'isolate', traffic: 'any(dns.domains[*] == "x.example")' })).toEqual(expect.arrayContaining(['name', 'action']));
    expect(await issues({ name: 'Nothing', filter: 'dns', action: 'block' })).toEqual(['traffic']);
    expect(await issues({ name: 'Override', filter: 'dns', action: 'override', traffic: 'dns.fqdn == "a.example"' })).toEqual(['settings.overrideIps']);
    expect(await issues({ name: 'L4', filter: 'l4', action: 'l4_override', traffic: 'net.dst.port == 22' })).toEqual(['settings.l4override.ip']);
    expect(await issues({ name: 'Bad IP', filter: 'dns', action: 'override', traffic: 'dns.fqdn == "a.example"', settings: { overrideIps: ['300.1.1.1'] } }))
      .toEqual(['settings.overrideIps.0']);
    expect((await admin.post(url, { name: 'x', filter: 'egress', action: 'egress', traffic: 'net.dst.port == 1' })).status).toBe(400);
    expect(h.writes('/gateway/rules')).toHaveLength(before);
  });

  test('writes need zone:manage: viewers and operators are refused', async () => {
    const body = { name: 'Refused', filter: 'dns', action: 'block', traffic: 'dns.fqdn == "refused.example"' };
    expect((await viewer.post(`${gw}/rules`, body)).status).toBe(403);
    expect((await operator.post(`${gw}/rules`, body)).status).toBe(403);
    const rule = await ruleNamed('Block gambling');
    expect((await operator.patch(`${gw}/rules/${rule.id}`, { enabled: false })).status).toBe(403);
    expect((await operator.del(`${gw}/rules/${rule.id}`)).status).toBe(403);
  });

  test('creates a rule after every other rule and audits it', async () => {
    const res = await admin.post(`${gw}/rules`, {
      name: 'Block lottery sites', filter: 'dns', action: 'block', traffic: 'any(dns.domains[*] == "lottery.example")',
      settings: { blockPageEnabled: true, blockReason: 'Gambling is not allowed', overrideIps: ['192.0.2.1'] },
    });
    expect(res.status).toBe(201);
    created.rules.push(res.body.rule.id);
    expect(res.body.rule).toMatchObject({ name: 'Block lottery sites', filter: 'dns', enabled: true, precedence: 13000, settings: { blockPageEnabled: true, blockReason: 'Gambling is not allowed' } });
    // Settings of another action are dropped.
    expect(h.writes('/gateway/rules').at(-1)).toMatchObject({
      method: 'POST', body: { filters: ['dns'], precedence: 13000, rule_settings: { block_page_enabled: true, block_reason: 'Gambling is not allowed' } },
    });
    expect(h.writes('/gateway/rules').at(-1)!.body.rule_settings.override_ips).toBeUndefined();
    expect(h.audits('gateway.rule.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}`, summary: expect.stringContaining('DNS Gateway rule "Block lottery sites"') });
  });

  test('an edit keeps identity, device posture and settings it does not own; the filter is fixed', async () => {
    const ssh = await ruleNamed('Allow SSH to bastions');
    const res = await admin.put(`${gw}/rules/${ssh.id}`, { name: ssh.name, filter: 'l4', action: 'allow', traffic: 'net.dst.port == 22', description: 'Any host' });
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ traffic: 'net.dst.port == 22', identity: ssh.identity, precedence: ssh.precedence });
    expect(h.audits('gateway.rule.update').at(-1)!.summary).toContain('traffic expression');
    await admin.put(`${gw}/rules/${ssh.id}`, { name: ssh.name, filter: 'l4', action: 'allow', traffic: ssh.traffic, description: '' });

    const isolate = await ruleNamed('Isolate newly seen domains');
    const renamed = await admin.put(`${gw}/rules/${isolate.id}`, { name: 'Isolate new domains', filter: 'http', action: 'isolate', traffic: isolate.traffic });
    expect(renamed.body.rule.otherSettings).toEqual(['biso_admin_controls']);
    expect(h.writes(`/gateway/rules/${isolate.id}`).at(-1)!.body.rule_settings.biso_admin_controls).toMatchObject({ version: 'v2', copy: 'remote_only' });
    await admin.put(`${gw}/rules/${isolate.id}`, { name: isolate.name, filter: 'http', action: 'isolate', traffic: isolate.traffic });

    const lottery = created.rules[0]!;
    const allow = await admin.put(`${gw}/rules/${lottery}`, { name: 'Block lottery sites', filter: 'dns', action: 'allow', traffic: 'any(dns.domains[*] == "lottery.example")', settings: { blockReason: 'x' } });
    expect(allow.status).toBe(200);
    expect(allow.body.rule.settings).toEqual({});
    expect((await admin.put(`${gw}/rules/${lottery}`, { name: 'x', filter: 'http', action: 'block', traffic: 'http.request.host == "a.example"' })).status).toBe(400);
  });

  test('Cloudflare refusals pass through: unknown lists and fields of another filter', async () => {
    const missingList = await admin.post(`${gw}/rules`, { name: 'Ghost list', filter: 'dns', action: 'block', traffic: 'any(dns.domains[*] in $00000000-0000-4000-a000-000000000000)' });
    expect(missingList.status).toBe(502);
    expect(missingList.body.error).toContain('does not exist');
    const wrongField = await admin.post(`${gw}/rules`, { name: 'Wrong field', filter: 'dns', action: 'block', traffic: 'http.request.host == "a.example"' });
    expect(wrongField.status).toBe(502);
    expect(h.audits('gateway.rule.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('toggles a rule', async () => {
    const rule = await ruleNamed('Block social networks');
    const on = await admin.patch(`${gw}/rules/${rule.id}`, { enabled: true });
    expect(on.body.rule.enabled).toBe(true);
    expect(h.writes(`/gateway/rules/${rule.id}`).at(-1)).toMatchObject({ method: 'PATCH', body: { enabled: true } });
    expect(h.audits('gateway.rule.toggle').at(-1)!.summary).toBe('Enabled DNS Gateway rule "Block social networks"');
    expect((await admin.patch(`${gw}/rules/${rule.id}`, { enabled: 'yes' })).status).toBe(400);
    await admin.patch(`${gw}/rules/${rule.id}`, { enabled: false });
    expect((await admin.patch(`${gw}/rules/00000000-0000-4000-a000-00000000dead`, { enabled: true })).status).toBe(404);
  });

  test('reorders one filter with the precedence values it already has; the other filters stay put', async () => {
    const rules = (await viewer.get(`${gw}/rules`)).body.rules as any[];
    const dns = rules.filter((rule) => rule.filter === 'dns');
    dnsOrder = dns.map((rule) => rule.id);
    const http = rules.filter((rule) => rule.filter === 'http').map((rule) => [rule.id, rule.precedence]);
    const reversed = [...dnsOrder].reverse();
    const res = await admin.post(`${gw}/rules/reorder`, { filter: 'dns', ids: reversed });
    expect(res.status).toBe(200);
    const after = res.body.rules as any[];
    expect(after.filter((rule) => rule.filter === 'dns').map((rule) => rule.id)).toEqual(reversed);
    expect(after.filter((rule) => rule.filter === 'dns').map((rule) => rule.precedence)).toEqual(dns.map((rule) => rule.precedence));
    expect(after.filter((rule) => rule.filter === 'http').map((rule) => [rule.id, rule.precedence])).toEqual(http);
    const sent = h.writes('/gateway/rules').at(-1)!;
    expect(sent.method).toBe('PATCH');
    expect(sent.body.every((change: any) => Object.keys(change).sort().join() === 'id,precedence')).toBe(true);
    expect(h.audits('gateway.rule.reorder').at(-1)).toMatchObject({ status: 'ok' });
    // A view that misses a rule is stale.
    expect((await admin.post(`${gw}/rules/reorder`, { filter: 'dns', ids: reversed.slice(1) })).status).toBe(409);
    expect((await admin.post(`${gw}/rules/reorder`, { filter: 'dns', ids: [reversed[0], reversed[0]] })).status).toBe(400);
    await admin.post(`${gw}/rules/reorder`, { filter: 'dns', ids: dnsOrder });
  });

  test('deletes a rule', async () => {
    const id = created.rules.pop()!;
    expect((await viewer.del(`${gw}/rules/${id}`)).status).toBe(403);
    expect((await admin.del(`${gw}/rules/${id}`)).status).toBe(204);
    expect(h.audits('gateway.rule.delete').at(-1)!.summary).toContain('Block lottery sites');
    expect((await admin.del(`${gw}/rules/${id}`)).status).toBe(404);
  });

  test('the catalogue separates applications from their types', async () => {
    const res = await viewer.get(`${gw}/catalog`);
    expect(res.status).toBe(200);
    expect(res.body.categories.find((category: any) => category.id === 21).subcategories.map((sub: any) => sub.name)).toContain('Phishing');
    expect(res.body.applications.find((item: any) => item.name === 'Dropbox')).toEqual({ id: 505, name: 'Dropbox', typeId: 4 });
    expect(res.body.applicationTypes.map((item: any) => item.name)).toContain('File Sharing');
  });
});

describe('Gateway lists', () => {
  test('lists and reads lists with their items', async () => {
    const lists = (await viewer.get(`${gw}/lists`)).body.lists as any[];
    expect(lists.map((list) => list.type).sort()).toEqual(['DOMAIN', 'EMAIL', 'IP', 'URL']);
    const corp = lists.find((list) => list.name === 'Corporate domains');
    expect(corp.count).toBe(4);
    const detail = await viewer.get(`${gw}/lists/${corp.id}`);
    expect(detail.body.items.map((item: any) => item.value)).toContain('northwind.example');
    expect(h.calls.at(-1)!.path).toBe(`/accounts/${northwind.id}/gateway/lists/${corp.id}/items`);
  });

  test('creates a list, checking each item against the type', async () => {
    const bad = await admin.post(`${gw}/lists`, { name: 'Partners', type: 'DOMAIN', items: [{ value: 'partner.example' }, { value: 'not a domain' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues).toEqual([expect.objectContaining({ path: 'items.1.value', params: { key: 'gwListValue', type: 'DOMAIN' } })]);
    expect((await operator.post(`${gw}/lists`, { name: 'Partners', type: 'DOMAIN' })).status).toBe(403);
    const res = await admin.post(`${gw}/lists`, { name: 'Partners', type: 'DOMAIN', items: [{ value: 'Partner.Example' }, { value: 'partner.example' }, { value: 'supplier.example' }] });
    expect(res.status).toBe(201);
    created.lists.push(res.body.list.id);
    expect(res.body.list).toMatchObject({ name: 'Partners', type: 'DOMAIN', count: 2 });
  });

  test('appends and removes items; values of another type are refused', async () => {
    const id = created.lists[0]!;
    const res = await admin.patch(`${gw}/lists/${id}/items`, { append: [{ value: 'vendor.example', description: 'Logistics' }], remove: ['supplier.example'] });
    expect(res.status).toBe(200);
    expect(res.body.items.map((item: any) => item.value).sort()).toEqual(['partner.example', 'vendor.example']);
    expect(h.writes(`/gateway/lists/${id}`).at(-1)).toMatchObject({ method: 'PATCH', body: { append: [{ value: 'vendor.example', description: 'Logistics' }], remove: ['supplier.example'] } });
    expect(h.audits('gateway.list.items').at(-1)!.summary).toBe('Gateway list "Partners": added 1, removed 1 item(s)');
    const wrong = await admin.patch(`${gw}/lists/${id}/items`, { append: [{ value: '10.0.0.1/8x' }] });
    expect(wrong.status).toBe(400);
    expect(wrong.body.issues[0].path).toBe('append.0.value');
    expect((await admin.patch(`${gw}/lists/${id}/items`, {})).status).toBe(400);
  });

  test('renames a list, keeping its items', async () => {
    const id = created.lists[0]!;
    const res = await admin.put(`${gw}/lists/${id}`, { name: 'Partner domains', description: 'Trusted partners' });
    expect(res.body.list).toMatchObject({ name: 'Partner domains', count: 2 });
    expect(h.writes(`/gateway/lists/${id}`).at(-1)!.body.items).toHaveLength(2);
  });

  test('a list a rule uses cannot be deleted; an unused one can', async () => {
    const corp = ((await viewer.get(`${gw}/lists`)).body.lists as any[]).find((list) => list.name === 'Corporate domains');
    const refused = await admin.del(`${gw}/lists/${corp.id}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('Allow corporate domains');
    const id = created.lists.pop()!;
    expect((await admin.del(`${gw}/lists/${id}`)).status).toBe(204);
    expect(h.audits('gateway.list.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

describe('Gateway locations', () => {
  test('lists locations with their DNS endpoints', async () => {
    const locations = (await viewer.get(`${gw}/locations`)).body.locations as any[];
    expect(locations.map((location) => location.name)).toEqual(['Default location', 'HQ — Seattle']);
    const hq = locations[1];
    expect(hq).toMatchObject({ networks: ['203.0.113.0/26', '198.51.100.17'], ecsSupport: true, ipv4Destination: '172.64.36.1' });
    expect(hq.dohUrl).toBe(`https://${hq.dohSubdomain}.cloudflare-gateway.com/dns-query`);
    expect(hq.dotHost).toBe(`${hq.dohSubdomain}.cloudflare-gateway.com`);
    expect(hq.ipv6Destination).toMatch(/^2a06:98c1:54::/);
  });

  test('creates, edits and deletes a location; the default cannot be deleted', async () => {
    const wide = await admin.post(`${gw}/locations`, { name: 'Warehouse', networks: ['192.0.2.0/16'] });
    expect(wide.status).toBe(400);
    expect(wide.body.issues[0]).toMatchObject({ path: 'networks.0', params: { key: 'gwNetwork' } });
    expect((await operator.post(`${gw}/locations`, { name: 'Warehouse' })).status).toBe(403);
    const res = await admin.post(`${gw}/locations`, { name: 'Warehouse', networks: ['192.0.2.0/24'], ecsSupport: true });
    expect(res.status).toBe(201);
    created.locations.push(res.body.location.id);
    expect(res.body.location).toMatchObject({ name: 'Warehouse', networks: ['192.0.2.0/24'], clientDefault: false, ecsSupport: true });
    expect(res.body.location.dohSubdomain).toBeTruthy();
    const edited = await admin.put(`${gw}/locations/${res.body.location.id}`, { name: 'Warehouse — Tacoma', networks: ['192.0.2.0/25'], ecsSupport: false });
    expect(edited.body.location).toMatchObject({ name: 'Warehouse — Tacoma', networks: ['192.0.2.0/25'], ecsSupport: false });
    // Endpoints are kept as they were.
    expect(h.writes(`/gateway/locations/${res.body.location.id}`).at(-1)!.body.endpoints).toMatchObject({ doh: { enabled: true } });
    expect(h.audits('gateway.location.update').at(-1)!.summary).toContain('networks 192.0.2.0/25');

    const fallback = ((await viewer.get(`${gw}/locations`)).body.locations as any[]).find((location) => location.clientDefault);
    expect((await admin.del(`${gw}/locations/${fallback.id}`)).status).toBe(502);
    expect((await admin.del(`${gw}/locations/${created.locations.pop()}`)).status).toBe(204);
    expect(h.audits('gateway.location.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

describe('Gateway settings', () => {
  test('reads the main toggles and keeps the rest read-only', async () => {
    const res = await viewer.get(`${gw}/settings`);
    expect(res.body.settings).toMatchObject({
      tlsDecrypt: true, activityLog: true, protocolDetection: true, browserIsolation: { urlBrowserIsolationEnabled: true, nonIdentityEnabled: false },
      blockPage: { enabled: true, name: 'Northwind IT', mailtoAddress: 'it@northwind.example' },
    });
    expect(res.body.settings.other.map((entry: any) => entry.key)).toEqual(['antivirus', 'body_scanning', 'extended_email_matching', 'fips']);
  });

  test('changes a setting with one PATCH of its collection, keeping the rest of it', async () => {
    expect((await operator.patch(`${gw}/settings`, { activityLog: false })).status).toBe(403);
    expect((await admin.patch(`${gw}/settings`, {})).status).toBe(400);
    expect((await admin.patch(`${gw}/settings`, { blockPage: { backgroundColor: 'red' } })).status).toBe(400);
    const res = await admin.patch(`${gw}/settings`, { blockPage: { name: 'Northwind Security' } });
    expect(res.body.settings.blockPage).toMatchObject({ name: 'Northwind Security', mailtoAddress: 'it@northwind.example', enabled: true });
    expect(h.writes('/gateway/configuration').at(-1)!.body).toEqual({ settings: { block_page: expect.objectContaining({ name: 'Northwind Security', header_text: 'This site is blocked' }) } });
    // Cloudflare refuses clientless isolation without TLS decryption.
    const refused = await admin.patch(`${gw}/settings`, { tlsDecrypt: false });
    expect(refused.status).toBe(502);
    expect(h.audits('gateway.settings.update').at(-1)).toMatchObject({ status: 'error' });
    const off = await admin.patch(`${gw}/settings`, { tlsDecrypt: false, browserIsolation: { urlBrowserIsolationEnabled: false } });
    expect(off.body.settings).toMatchObject({ tlsDecrypt: false, browserIsolation: { urlBrowserIsolationEnabled: false } });
    const restored = await admin.patch(`${gw}/settings`, { tlsDecrypt: true, browserIsolation: { urlBrowserIsolationEnabled: true }, blockPage: { name: 'Northwind IT' } });
    expect(restored.body.settings).toMatchObject({ tlsDecrypt: true, browserIsolation: { urlBrowserIsolationEnabled: true }, blockPage: { name: 'Northwind IT' } });
  });
});
