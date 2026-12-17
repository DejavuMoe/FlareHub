import { afterAll, describe, expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { demoHarness, type Harness } from './harness';

// The MCP gateway, its guardrails and the approval flows against the demo's fake Cloudflare. Northwind's Free labs
// zone is the zone of a zone-scoped viewer (plan gating), its Enterprise apex zone carries the rich fixtures (keys,
// PEMs, password expressions, overrides), its Business shop is outside the scoped viewer's zone, and Aurora is
// another account.
const h = await demoHarness('mcp');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { sha256Hex } = await import('../crypto/vault');
const { sqlite } = h.database;

const northwind = accountByKey('northwind');
const labs = zoneByName('northwind-labs.example');
const main = zoneByName('northwind.example');
const shop = zoneByName('northwind-shop.example');
const launch = zoneByName('northwind-launch.example');
const aurora = zoneByName('aurora-studio.example');

/** Reads the fake directly (not recorded in `h.calls`): the upstream truth a tool's answer is checked against. */
async function upstream(path: string, init: RequestInit = {}): Promise<any> {
  const response = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init, headers: { Authorization: `Bearer ${northwind.credential.secret}`, 'Content-Type': 'application/json' },
  });
  return ((await response.json()) as { result: unknown }).result;
}

// Provider requests of the notification channels (Telegram, Feishu) never leave the test.
const realFetch = globalThis.fetch;
const deliveries: Array<{ method: string; body: any }> = [];
let pollUpdate: unknown;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input.toString());
  const method = url.pathname.split('/').at(-1)!;
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  deliveries.push({ method, body });
  if (method === 'getUpdates') {
    if (pollUpdate) {
      const result = [pollUpdate];
      pollUpdate = undefined;
      return Response.json({ ok: true, result });
    }
    await delay(100, undefined, { signal: init?.signal ?? undefined });
    return Response.json({ ok: true, result: [] });
  }
  if (url.hostname === 'open.feishu.cn') return Response.json({ code: 0, tenant_access_token: 'mock-token' });
  if (url.hostname === 'api.telegram.org') return Response.json({ ok: true, result: {} });
  throw new Error('Unexpected provider request');
}, { preconnect: realFetch.preconnect });

const owner = await h.owner('northwind', 'aurora');
const admin = await h.user('admin');
const viewer = await h.user('viewer');
const scopedViewer = await h.user('viewer', { zone: labs.id });
const operator = await h.user('operator', { account: northwind.id });
const otherApprover = await h.user('admin', { zone: shop.id });
const mcp = h.anonymous();
const userId = async (client: InstanceType<Harness['Client']>) => (await client.get('/api/auth/me')).body.user.userId as string;
const ids = { admin: await userId(admin), viewer: await userId(viewer), operator: await userId(operator) };

afterAll(() => {
  globalThis.fetch = realFetch;
  h.cleanup();
});

async function token(client: InstanceType<Harness['Client']>, options: Record<string, unknown> = {}) {
  const response = await client.post('/api/mcp/tokens', { name: 'Test MCP', ...options });
  expect(response.status).toBe(201);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return response.body as { token: string; id: string; tokenPrefix: string };
}

const rpc = (bearer: string, method: string, params: object) =>
  mcp.request('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${bearer}`, Accept: 'application/json, text/event-stream' });

async function call(bearer: string, name: string, args: object = {}) {
  const response = await rpc(bearer, 'tools/call', { name, arguments: args });
  expect(response.status).toBe(200);
  expect(response.body.result).toBeDefined();
  return response.body.result;
}

/** A fresh DNS record in the labs zone, created straight in the fake, so every approval deletes its own record. */
let records = 0;
async function freshRecord() {
  const created = await upstream(`/zones/${labs.id}/dns_records`, {
    method: 'POST', body: JSON.stringify({ type: 'A', name: `mcp-approval-${++records}`, content: '192.0.2.1', ttl: 1, proxied: false }),
  });
  return created.id as string;
}

async function queueDelete(bearer: string, record?: string) {
  const result = await call(bearer, 'cf_api_execute', { account_id: northwind.id, operation_id: 'delete_dns_record',
    params: { zone_id: labs.id, dns_record_id: record ?? await freshRecord() }, reason: 'Remove stale record' });
  expect(result.structuredContent.status).toBe('pending_approval');
  return result.structuredContent.approvalId as string;
}

const status = (id: string) => sqlite.query<{ status: string }, [string]>('SELECT status FROM approval_requests WHERE id = ?').get(id)?.status;
const writes = () => h.calls.filter(({ method, path }) => method !== 'GET' && path !== '/graphql');
const pathsSince = (mark: number, zoneId: string) => h.calls.slice(mark).map((c) => c.path.replace(`/zones/${zoneId}`, '')).sort();
const tokenAudits = (tokenId: string, action: string) => sqlite
  .query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM audit_logs WHERE actor_mcp_token_id = ? AND action = ? AND status = 'ok'").get(tokenId, action)!.n;

/** Every tool that reads one zone. */
const ZONE_TOOLS = [
  'get_zone_plan_limits', 'list_edge_certificates', 'list_origin_certificates', 'list_custom_certificates', 'list_origin_pull_certificates',
  'list_client_certificates', 'get_dns_settings', 'list_scanned_dns_records', 'get_zone_transfers', 'get_managed_waf', 'get_http_ddos',
  'get_bot_management', 'get_security_events', 'get_http_breakdown', 'list_access_rules', 'list_user_agent_rules', 'list_zone_lockdowns',
  'get_zone_hold', 'get_security_txt', 'get_leaked_credential_checks', 'get_client_side_security', 'get_api_shield', 'get_speed_tests',
  'get_cache_performance',
];

describe('MCP tokens and boundaries', () => {
  test('rejects a Viewer write token and scopes outside live bindings', async () => {
    expect((await viewer.post('/api/mcp/tokens', { name: 'write', maxRiskLevel: 'L2' })).status).toBe(403);
    expect((await operator.post('/api/mcp/tokens', { name: 'outside', scopes: [{ scopeType: 'zone', scopeId: aurora.id }] })).status).toBe(403);
    expect((await operator.post('/api/mcp/tokens', { name: 'admin', maxRiskLevel: 'L2', capabilities: ['approval:decide'] })).status).toBe(403);
  });

  test('authenticates stateless MCP, lists only scoped resources and revokes the bearer', async () => {
    const row = await token(scopedViewer);
    expect(row.token).toMatch(/^fhmcp_/);
    expect(sqlite.query<{ token_hash: string }, [string]>('SELECT token_hash FROM mcp_tokens WHERE id = ?').get(row.id)?.token_hash).toBe(sha256Hex(row.token));
    const listed = await scopedViewer.get('/api/mcp/tokens');
    expect(JSON.stringify(listed.body)).not.toContain(row.token);

    const handshake = await rpc(row.token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(handshake.status).toBe(200);
    expect(handshake.body.result.serverInfo.name).toBe('flarehub');
    expect((await rpc(row.token, 'tools/list', {})).body.result.tools).toHaveLength(34);
    expect((await call(row.token, 'list_zones')).structuredContent.zones.map((zone: any) => zone.cfZoneId)).toEqual([labs.id]);
    expect((await call(row.token, 'list_accounts')).structuredContent.accounts.map((account: any) => account.cfAccountId)).toEqual([northwind.id]);
    // The owner's reverse search brings every zone's DNS records into the local index first.
    expect((await owner.get('/api/dns/reverse-search?q=192.0.2')).status).toBe(200);
    const indexed = sqlite.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM cf_assets_fts WHERE asset_type = 'dns' AND cf_zone_id = ?");
    expect(indexed.get(shop.id)!.n).toBeGreaterThan(0);
    expect(indexed.get(labs.id)!.n).toBeGreaterThan(0);
    const found = (await call(row.token, 'search_assets', { query: 'northwind', limit: 100 })).structuredContent.results;
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((asset: any) => asset.cfZoneId === labs.id || (asset.type === 'account' && asset.cfAccountId === northwind.id))).toBe(true);
    expect(found.some((asset: any) => asset.type === 'dns')).toBe(true);

  });

  test('every zone tool refuses a zone outside the token scope without calling Cloudflare', async () => {
    const row = await token(scopedViewer);
    const mark = h.calls.length;
    for (const tool of ZONE_TOOLS) {
      const result = await call(row.token, tool, { zone_id: shop.id });
      expect({ tool, isError: result.isError }).toEqual({ tool, isError: true });
    }
    expect(h.calls.slice(mark).filter((c) => c.path.includes(shop.id))).toHaveLength(0);
    // Revocation is the owner's: another user cannot, the owner can, and the bearer stops working.
    expect((await viewer.del(`/api/mcp/tokens/${row.id}`)).status).toBe(404);
    expect((await scopedViewer.del(`/api/mcp/tokens/${row.id}`)).status).toBe(204);
    expect((await rpc(row.token, 'tools/list', {})).status).toBe(401);
  });

  test('account tools read the account in scope and nothing else', async () => {
    const scoped = await token(operator);
    const mark = h.calls.length;
    const widgets = (await call(scoped.token, 'list_turnstile_widgets', { account_id: northwind.id })).structuredContent.widgets;
    const raw = await upstream(`/accounts/${northwind.id}/challenges/widgets`);
    expect(widgets.map((widget: any) => [widget.sitekey, widget.name, widget.mode])).toEqual(raw.map((widget: any) => [widget.sitekey, widget.name, widget.mode]));
    expect(JSON.stringify(widgets)).not.toMatch(/secret/i);
    expect(tokenAudits(scoped.id, 'mcp.list_turnstile_widgets')).toBe(1);
    // A zone-scoped token reaches no account-level resources, and an unknown account is unavailable; neither asks Cloudflare.
    const zoneOnly = await token(scopedViewer);
    const before = h.calls.length;
    expect((await call(zoneOnly.token, 'list_turnstile_widgets', { account_id: northwind.id })).isError).toBe(true);
    expect((await call(scoped.token, 'list_turnstile_widgets', { account_id: aurora.accountId })).isError).toBe(true);
    expect(h.calls.length).toBe(before);
    expect(h.calls.slice(mark).every((c) => c.path.startsWith(`/accounts/${northwind.id}/`))).toBe(true);
  });

  test('reads a Free zone: plan gating decides what is asked upstream', async () => {
    const row = await token(scopedViewer);
    const plan = (await call(row.token, 'get_zone_plan_limits', { zone_id: labs.id })).structuredContent;
    const [maxUpload, http3] = await Promise.all(['max_upload', 'http3'].map((id) => upstream(`/zones/${labs.id}/settings/${id}`)));
    expect(plan).toEqual({ plan: { id: 'free', name: 'Free Website' }, settings: [
      { id: 'max_upload', value: maxUpload.value, editable: maxUpload.editable }, { id: 'http3', value: http3.value, editable: http3.editable },
    ] });

    const packs = (await call(row.token, 'list_edge_certificates', { zone_id: labs.id })).structuredContent.packs;
    const rawPacks = await upstream(`/zones/${labs.id}/ssl/certificate_packs?status=all`);
    expect(packs.map((pack: any) => pack.id)).toEqual(rawPacks.map((pack: any) => pack.id));
    expect(packs.find((pack: any) => pack.type === 'universal')).toMatchObject({ deletable: false, issuer: expect.any(String), expiresOn: expect.any(String) });
    expect(h.calls.filter((c) => c.path.endsWith('/ssl/certificate_packs')).at(-1)!.search).toContain('status=all');

    // Neither direction of zone transfers is set up: both null, and the outgoing status is not asked for.
    let mark = h.calls.length;
    expect((await call(row.token, 'get_zone_transfers', { zone_id: labs.id })).structuredContent).toEqual({ zone: labs.name, incoming: null, outgoing: null });
    expect(pathsSince(mark, labs.id)).toEqual(['/secondary_dns/incoming', '/secondary_dns/outgoing']);

    const waf = (await call(row.token, 'get_managed_waf', { zone_id: labs.id })).structuredContent;
    expect(waf).toMatchObject({ zone: labs.name, plan: 'free', otherRules: 0, exceptions: [] });
    expect(waf.rulesets.filter((set: any) => set.available).map((set: any) => set.id)).toEqual(['77454fe2d30c4220b5701f6fdfb893ba']);
    expect(waf.rulesets.find((set: any) => set.id === 'efb7b8c949ac4650a09736fc376e9aee')).toMatchObject({ available: false, deprecated: false });
    expect(waf.deployments).toEqual([expect.objectContaining({ rulesetId: '77454fe2d30c4220b5701f6fdfb893ba', name: 'Cloudflare Free Managed Ruleset', enabled: true, owasp: null })]);
    expect(waf.deployments[0].ruleId).toBeUndefined();

    expect((await call(row.token, 'get_http_ddos', { zone_id: labs.id })).structuredContent).toMatchObject({
      zone: labs.name, plan: 'free', ruleset: { id: '4d21379b4f9f4bb088e0729962c8b3cf', name: 'DDoS L7 ruleset' }, maxOverrides: 1, otherRules: 0,
    });

    const rawBots = await upstream(`/zones/${labs.id}/bot_management`);
    const bots = (await call(row.token, 'get_bot_management', { zone_id: labs.id })).structuredContent;
    expect(bots).toMatchObject({ zone: labs.name, plan: 'free', variant: 'fight_mode', usingLatestModel: rawBots.using_latest_model });
    expect(bots.settings).toMatchObject({ fight_mode: rawBots.fight_mode, enable_js: rawBots.enable_js, ai_bots_protection: rawBots.ai_bots_protection });
    expect(bots.stale).toEqual(Object.fromEntries(Object.entries(rawBots.stale_zone_configuration).filter(([, value]) => value != null)));

    const events = (await call(row.token, 'get_security_events', { zone_id: labs.id, range: '7d', filters: { action: 'block' }, events: 2 })).structuredContent;
    expect(events).toMatchObject({ zone: labs.name, plan: 'free', available: true, basis: 'sample', range: '7d', filters: { action: 'block' } });
    expect(events.note).toContain('estimated from sampled events');
    expect(events.total).toBeGreaterThan(0);
    expect(events.events).toHaveLength(2);
    expect(events.events.every((event: { action: string }) => event.action === 'block')).toBe(true);
    expect(tokenAudits(row.id, 'mcp.get_security_events')).toBe(1);
    expect((await call(row.token, 'get_security_events', { zone_id: labs.id, filters: { country: 'Atlantis' } })).isError).toBe(true);

    // A zone-scoped token sees the rules the zone's list reports, account ones included, but never reads the account.
    mark = h.calls.length;
    const rules = (await call(row.token, 'list_access_rules', { zone_id: labs.id })).structuredContent.rules;
    const rawRules = await upstream(`/zones/${labs.id}/firewall/access_rules/rules`);
    expect(rules.map((rule: any) => rule.id)).toEqual(rawRules.map((rule: any) => rule.id));
    expect(rules.some((rule: any) => rule.scope === 'account')).toBe(true);
    expect(h.calls.slice(mark).map((c) => c.path)).toEqual([`/zones/${labs.id}/firewall/access_rules/rules`]);

    const ua = (await call(row.token, 'list_user_agent_rules', { zone_id: labs.id })).structuredContent;
    const rawUa = await upstream(`/zones/${labs.id}/firewall/ua_rules`);
    expect(ua).toMatchObject({ zone: labs.name, plan: 'free', limit: 10 });
    expect(ua.rules).toEqual(rawUa.map((rule: any) => ({
      id: rule.id, mode: rule.mode, userAgent: rule.configuration.value, description: rule.description ?? '', paused: rule.paused,
    })));
    expect((await call(row.token, 'list_zone_lockdowns', { zone_id: labs.id })).structuredContent).toMatchObject({ zone: labs.name, plan: 'free', limit: 0 });
    expect(tokenAudits(row.id, 'mcp.list_user_agent_rules') + tokenAudits(row.id, 'mcp.list_zone_lockdowns')).toBe(2);

    expect((await call(row.token, 'get_zone_hold', { zone_id: labs.id })).structuredContent).toMatchObject({ zone: labs.name, plan: 'free', available: false });
    // A hold released until a future time reads as released, whatever `hold` says.
    h.override('GET', /\/hold$/, () => h.cfOk({ hold: false, hold_after: '2099-01-01T00:00:00Z', include_subdomains: true }), { once: true });
    expect((await call(row.token, 'get_zone_hold', { zone_id: labs.id })).structuredContent).toEqual({
      zone: labs.name, plan: 'free', available: false, state: 'released', includeSubdomains: true, releasedUntil: '2099-01-01T00:00:00.000Z',
    });

    expect((await call(row.token, 'get_security_txt', { zone_id: labs.id })).structuredContent).toEqual({
      zone: labs.name, url: `https://${labs.name}/.well-known/security.txt`, securityTxt: null,
    });
    h.override('GET', /\/security-center\/securitytxt$/, () => h.cfOk({ enabled: true, contact: [`mailto:security@${labs.name}`], expires: '2020-01-01T00:00:00Z' }), { once: true });
    expect((await call(row.token, 'get_security_txt', { zone_id: labs.id })).structuredContent.securityTxt).toMatchObject({ contact: [`mailto:security@${labs.name}`], expired: true });

    // A Free zone reads the switch and the fields it has; custom detection locations are not even asked for.
    mark = h.calls.length;
    const leaked = (await call(row.token, 'get_leaked_credential_checks', { zone_id: labs.id })).structuredContent;
    expect(leaked).toMatchObject({ zone: labs.name, plan: 'free', customAvailable: false, detections: null });
    expect(leaked.enabled).toBe(Boolean((await upstream(`/zones/${labs.id}/leaked-credential-checks`)).enabled));
    expect(leaked.fields.map((item: { available: boolean }) => item.available)).toEqual([true, false, false, false, false]);
    expect(h.calls.slice(mark).map((c) => c.path)).toEqual([`/zones/${labs.id}/leaked-credential-checks`]);

    // Client-side security on a Free zone: scripts only; connections and cookies are not asked for; policies are not entitled.
    mark = h.calls.length;
    const clientSide = (await call(row.token, 'get_client_side_security', { zone_id: labs.id })).structuredContent;
    const scriptsCall = h.calls.slice(mark).find((c) => c.path.endsWith('/page_shield/scripts'))!;
    expect(new URLSearchParams(scriptsCall.search).get('status')).toBe('active,infrequent');
    const rawScripts = await upstream(`/zones/${labs.id}/page_shield/scripts${scriptsCall.search}`);
    expect(clientSide).toMatchObject({
      zone: labs.name, plan: 'free', settings: { enabled: expect.any(Boolean) },
      connections: { available: false, reason: 'plan', minPlan: 'business' },
      cookies: { available: false, reason: 'plan', minPlan: 'business' },
      policies: { available: false, reason: 'not_entitled' },
    });
    expect(clientSide.scripts.available).toBe(true);
    expect(clientSide.scripts.items.map((item: any) => item.url).sort()).toEqual(rawScripts.map((item: any) => item.url).sort());
    expect(pathsSince(mark, labs.id)).toEqual(['/page_shield', '/page_shield/policies', '/page_shield/scripts']);

    const apiShield = (await call(row.token, 'get_api_shield', { zone_id: labs.id })).structuredContent;
    expect(apiShield).toMatchObject({ zone: labs.name, plan: 'free', limits: { endpoints: 100, schemas: 5 }, discovery: { available: false, reason: 'not_entitled' } });

    mark = h.calls.length;
    expect((await call(row.token, 'get_cache_performance', { zone_id: labs.id })).structuredContent).toEqual({
      zone: labs.name, plan: 'free',
      cacheReserve: { available: false, reason: 'not_entitled' },
      regionalTieredCache: { available: false, reason: 'plan', minPlan: 'enterprise' },
      argoSmartRouting: { available: true, value: 'off', editable: false },
      variants: { available: false, reason: 'plan', minPlan: 'enterprise' },
    });
    // Enterprise-only features are not asked for below Enterprise.
    expect(pathsSince(mark, labs.id)).toEqual(['/argo/smart_routing', '/cache/cache_reserve', '/cache/cache_reserve_clear']);

    const speed = (await call(row.token, 'get_speed_tests', { zone_id: labs.id })).structuredContent;
    const availability = await upstream(`/zones/${labs.id}/speed_api/availabilities`);
    expect(speed).toMatchObject({
      zone: labs.name, plan: 'free',
      tests: { remaining: availability.quota.remainingTests, perPlan: availability.quota.quotasPerPlan.value.free },
      schedules: { remaining: availability.quota.remainingSchedules, perPlan: availability.quota.scheduleQuotasPerPlan.value.free },
    });
    const freeRegions = new Set(availability.regionsPerPlan.free.map((region: any) => region.value));
    expect(speed.regions.length).toBe(availability.regions.length);
    expect(speed.regions.every((region: any) => region.available === freeRegions.has(region.value))).toBe(true);

    const breakdown = (await call(row.token, 'get_http_breakdown', { zone_id: labs.id, filter: 'country:US' })).structuredContent;
    expect(breakdown).toMatchObject({ zone: labs.name, range: '24h', filter: { dimension: 'country', value: 'US' } });
    expect(breakdown.total.requests).toBeGreaterThan(0);
    expect(breakdown.breakdowns.country.every((item: any) => item.value === 'US')).toBe(true);
    expect((await call(row.token, 'get_http_breakdown', { zone_id: labs.id, filter: 'planet:mars' })).isError).toBe(true);
  });

  test('reads an Enterprise zone without leaking keys, certificates or password expressions', async () => {
    const row = await token(viewer);

    const origin = (await call(row.token, 'list_origin_certificates', { zone_id: main.id })).structuredContent;
    const rawOrigin = await upstream(`/certificates?zone_id=${main.id}`);
    expect(origin.certificates.map((cert: any) => cert.hostnames)).toEqual(rawOrigin.map((cert: any) => cert.hostnames));
    expect(origin.certificates[0]).toMatchObject({ keyType: 'ecc', validityDays: rawOrigin[0].requested_validity, expiresOn: expect.stringMatching(/Z$/) });
    expect(JSON.stringify(origin)).not.toContain('BEGIN CERTIFICATE');

    const custom = (await call(row.token, 'list_custom_certificates', { zone_id: main.id })).structuredContent.certificates;
    const rawCustom = (await upstream(`/zones/${main.id}/custom_certificates`)).sort((a: any, b: any) => a.priority - b.priority);
    expect(custom.map((cert: any) => cert.hosts)).toEqual(rawCustom.map((cert: any) => cert.hosts));
    expect(custom.map((cert: any) => cert.priority)).toEqual(rawCustom.map((cert: any) => cert.priority));

    // Cloudflare hands key material back on read; a deleted association is dropped.
    const rawAssociations = await upstream(`/zones/${main.id}/origin_tls_client_auth/hostnames?status=all`);
    h.override('GET', /\/origin_tls_client_auth\/hostnames$/, () =>
      h.cfOk([...rawAssociations, { hostname: `old.${main.name}`, cert_id: rawAssociations[0].cert_id, enabled: null, status: 'deleted' }]), { once: true });
    const pulls = (await call(row.token, 'list_origin_pull_certificates', { zone_id: main.id })).structuredContent;
    expect(JSON.stringify(await upstream(`/zones/${main.id}/origin_tls_client_auth`))).toContain('PRIVATE KEY');
    expect(pulls.zoneCertificates).toHaveLength((await upstream(`/zones/${main.id}/origin_tls_client_auth`)).length);
    expect(pulls.associations.map((item: any) => item.hostname)).toEqual(rawAssociations.map((item: any) => item.hostname));
    expect(pulls.associations[0]).toMatchObject({ hostname: rawAssociations[0].hostname, enabled: rawAssociations[0].enabled });
    expect(JSON.stringify(pulls)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(pulls)).not.toContain('BEGIN CERTIFICATE');
    expect(h.calls.filter((c) => c.path.endsWith('/origin_tls_client_auth/hostnames')).at(-1)!.search).toContain('status=all');

    const mtls = (await call(row.token, 'list_client_certificates', { zone_id: main.id })).structuredContent;
    const rawMtls = await upstream(`/zones/${main.id}/client_certificates?status=all`);
    // Another suite may have cleared the associations; Cloudflare then answers `hostnames: null`.
    expect(mtls.hostnames).toEqual((await upstream(`/zones/${main.id}/certificate_authorities/hostname_associations`)).hostnames ?? []);
    expect(mtls.certificates.map((cert: any) => [cert.id, cert.commonName, cert.status])).toEqual(rawMtls.map((cert: any) => [cert.id, cert.common_name, cert.status]));
    expect(JSON.stringify(rawMtls)).toContain('BEGIN CERTIFICATE');
    expect(JSON.stringify(mtls)).not.toContain('BEGIN CERTIFICATE');

    const dns = (await call(row.token, 'get_dns_settings', { zone_id: main.id })).structuredContent;
    const [rawDns, rawDnssec] = await Promise.all([upstream(`/zones/${main.id}/dns_settings`), upstream(`/zones/${main.id}/dnssec`)]);
    expect(dns).toMatchObject({
      zone: main.name,
      settings: { flattenAllCnames: rawDns.flatten_all_cnames, nsTtl: rawDns.ns_ttl, nameservers: { type: rawDns.nameservers.type }, soa: { rname: rawDns.soa.rname, ttl: rawDns.soa.ttl } },
      dnssec: { status: rawDnssec.status, nsec3: rawDnssec.dnssec_use_nsec3 ?? false, multiSigner: rawDnssec.dnssec_multi_signer ?? false },
    });

    // Scan results wait for review on the newly added launch zone; their metadata is not passed on.
    const scanned = (await call(row.token, 'list_scanned_dns_records', { zone_id: launch.id })).structuredContent;
    const rawScanned = await upstream(`/zones/${launch.id}/dns_records/scan/review`);
    expect(rawScanned.length).toBeGreaterThan(0);
    expect(scanned).toEqual({
      zone: launch.name,
      records: rawScanned.map((r: any) => ({ id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl,
        ...(r.proxied != null ? { proxied: r.proxied } : {}), ...(r.priority != null ? { priority: r.priority } : {}) })),
    });

    // The apex is a primary for other providers (outgoing) but not a secondary (incoming answers 404).
    const rawOutgoing = await upstream(`/zones/${main.id}/secondary_dns/outgoing`);
    expect((await call(row.token, 'get_zone_transfers', { zone_id: main.id })).structuredContent).toEqual({
      zone: main.name, incoming: null,
      outgoing: { peers: rawOutgoing.peers, status: await upstream(`/zones/${main.id}/secondary_dns/outgoing/status`),
        soaSerial: rawOutgoing.soa_serial, lastTransferredAt: rawOutgoing.last_transferred_time },
    });

    // Exceptions come before the deployments they skip; rule ids stay inside FlareHub.
    const entrypoint = await upstream(`/zones/${main.id}/rulesets/phases/http_request_firewall_managed/entrypoint`);
    const waf = (await call(row.token, 'get_managed_waf', { zone_id: main.id })).structuredContent;
    expect(waf.rulesets.every((set: any) => set.available)).toBe(true);
    expect(waf.exceptions.length).toBeGreaterThan(0);
    expect(waf.exceptions[0]).toMatchObject({ description: entrypoint.rules[0].description, position: 1, skip: expect.any(Object) });
    expect(waf.deployments.find((d: any) => d.owasp)?.owasp).toMatchObject({ paranoiaLevel: expect.any(Number), scoreThreshold: expect.any(Number) });
    for (const rule of entrypoint.rules) expect(JSON.stringify(waf)).not.toContain(rule.id);

    const ddosEntrypoint = await upstream(`/zones/${main.id}/rulesets/phases/ddos_l7/entrypoint`);
    const ddos = (await call(row.token, 'get_http_ddos', { zone_id: main.id })).structuredContent;
    expect(ddos).toMatchObject({ zone: main.name, plan: 'enterprise', ruleset: { id: '4d21379b4f9f4bb088e0729962c8b3cf' }, otherRules: 0 });
    expect(ddos.overrides.map((o: any) => [o.description, o.position])).toEqual(ddosEntrypoint.rules.map((r: any, i: number) => [r.description, i + 1]));
    expect(ddos.overrides.map((o: any) => o.overrides.sensitivity_level)).toEqual(ddosEntrypoint.rules.map((r: any) => r.action_parameters.overrides.sensitivity_level));
    expect(ddos.overrides.some((o: any) => o.ineffective)).toBe(true);
    expect(ddos.overrides.every((o: any) => o.ruleId === undefined)).toBe(true);

    const lockdowns = (await call(row.token, 'list_zone_lockdowns', { zone_id: main.id })).structuredContent;
    const rawLockdowns = await upstream(`/zones/${main.id}/firewall/lockdowns`);
    expect(lockdowns).toMatchObject({ zone: main.name, plan: 'enterprise', limit: 200 });
    expect(lockdowns.rules.map((rule: any) => [rule.urls, rule.addresses, rule.paused])).toEqual(
      rawLockdowns.map((rule: any) => [rule.urls, rule.configurations.map((c: any) => c.value), rule.paused]));

    const txt = (await call(row.token, 'get_security_txt', { zone_id: main.id })).structuredContent.securityTxt;
    const rawTxt = await upstream(`/zones/${main.id}/security-center/securitytxt`);
    expect(txt).toMatchObject({ enabled: rawTxt.enabled, contact: rawTxt.contact, expires: rawTxt.expires, expired: Date.parse(rawTxt.expires) <= Date.now() });

    // Enterprise reads the custom detection locations; password expressions stay behind the MCP read redaction.
    const rawDetections = await upstream(`/zones/${main.id}/leaked-credential-checks/detections`);
    const passwords = rawDetections.map((item: any) => item.password).filter(Boolean);
    expect(passwords.length).toBeGreaterThan(0);
    const leaked = (await call(row.token, 'get_leaked_credential_checks', { zone_id: main.id })).structuredContent;
    expect(leaked).toMatchObject({ plan: 'enterprise', customAvailable: true,
      detections: rawDetections.map((item: any) => ({ id: item.id, username: item.username })) });
    expect(leaked.fields.every((item: { available: boolean }) => item.available)).toBe(true);
    for (const password of passwords) expect(JSON.stringify(leaked)).not.toContain(password);

    const clientSide = (await call(row.token, 'get_client_side_security', { zone_id: main.id })).structuredContent;
    expect(clientSide).toMatchObject({ plan: 'enterprise', connections: { available: true }, cookies: { available: true }, policies: { available: true } });
    // Malicious scripts come first, with their categories and score.
    expect(clientSide.scripts.items[0]).toMatchObject({ malicious: expect.arrayContaining([expect.any(String)]), score: expect.any(Number) });

    // Schema sources are not fetched: they can run to megabytes.
    const rawSchemas = await upstream(`/zones/${main.id}/schema_validation/schemas`);
    const apiShield = (await call(row.token, 'get_api_shield', { zone_id: main.id })).structuredContent;
    expect(apiShield.schemas.items.map((item: any) => item.name)).toEqual(rawSchemas.map((item: any) => item.name));
    expect(apiShield.operations.available).toBe(true);
    expect(apiShield.discovery.available).toBe(true);
    expect(h.calls.filter((c) => c.path.endsWith('/schema_validation/schemas')).at(-1)!.search).toContain('omit_source=true');
    expect(JSON.stringify(apiShield)).not.toContain(rawSchemas[0].source.trim());

    const mark = h.calls.length;
    expect((await call(row.token, 'get_cache_performance', { zone_id: main.id })).structuredContent).toMatchObject({
      plan: 'enterprise', cacheReserve: { available: true }, regionalTieredCache: { available: true }, variants: { available: true },
    });
    expect(pathsSince(mark, main.id)).toEqual(['/argo/smart_routing', '/cache/cache_reserve', '/cache/cache_reserve_clear', '/cache/regional_tiered_cache', '/cache/variants']);

    const rawPages = await upstream(`/zones/${main.id}/speed_api/pages`);
    const speed = (await call(row.token, 'get_speed_tests', { zone_id: main.id })).structuredContent;
    expect(speed.pages.map((page: any) => [page.url, page.frequency ?? null, page.latest?.id])).toEqual(
      rawPages.map((page: any) => [page.url, page.scheduleFrequency ?? null, page.tests[0]?.id]));
    expect(speed.pages[0].latest.mobile).toMatchObject({ state: rawPages[0].tests[0].mobileReport.state, performanceScore: rawPages[0].tests[0].mobileReport.performanceScore });
  });

  test('intersects a token with live scopes and capabilities after an RBAC change', async () => {
    const row = await token(operator, { maxRiskLevel: 'L1', autoApproveL1: true });
    sqlite.run('UPDATE user_role_bindings SET role_id = ?, scope_type = ?, scope_id = ? WHERE user_id = ?', [BUILTIN_ROLE_IDS.VIEWER, 'zone', labs.id, ids.operator]);
    try {
      expect((await call(row.token, 'list_zones')).structuredContent.zones).toHaveLength(1);
      const before = writes().length;
      expect((await call(row.token, 'purge_zone_cache', { zone_id: labs.id, url: `https://www.${labs.name}/item` })).isError).toBe(true);
      expect(writes()).toHaveLength(before);
    } finally {
      sqlite.run('UPDATE user_role_bindings SET role_id = ?, scope_type = ?, scope_id = ? WHERE user_id = ?', [BUILTIN_ROLE_IDS.OPERATOR, 'account', northwind.id, ids.operator]);
    }
  });
});

describe('Tiered operations and decisions', () => {
  test('auto-approves only eligible L1 writes and queues L1 with auto-approval disabled', async () => {
    const explicit = await token(operator, { maxRiskLevel: 'L1' });
    const automatic = await token(operator, { maxRiskLevel: 'L1', autoApproveL1: true });
    const initialWrites = writes().length;
    const args = { zone_id: labs.id, url: `https://www.${labs.name}/item` };
    expect((await call(explicit.token, 'purge_zone_cache', args)).structuredContent.status).toBe('pending_approval');
    expect(writes()).toHaveLength(initialWrites);
    expect((await call(automatic.token, 'purge_zone_cache', args)).structuredContent.status).toBe('executed');
    expect(writes().at(-1)).toMatchObject({ method: 'POST', path: `/zones/${labs.id}/purge_cache`, body: { files: [args.url] } });
    const record = { type: 'A', name: 'mcp-upsert', content: '192.0.2.1' };
    expect((await call(automatic.token, 'upsert_dns_record', { zone_id: labs.id, record })).structuredContent.status).toBe('executed');
    expect(writes().at(-1)).toMatchObject({ method: 'POST', path: `/zones/${labs.id}/dns_records`, body: { name: `mcp-upsert.${labs.name}` } });
    expect((await upstream(`/zones/${labs.id}/dns_records?name=mcp-upsert.${labs.name}`))).toEqual([expect.objectContaining({ type: 'A', content: '192.0.2.1' })]);
    // Same value as now, so the demo zone keeps its setting.
    const http3 = (await upstream(`/zones/${labs.id}/settings/http3`)).value === 'on';
    expect((await call(automatic.token, 'apply_power_tweak', { zone_id: labs.id, setting: 'http3', value: http3 })).structuredContent.status).toBe('executed');
    expect(writes().at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${labs.id}/settings/http3`, body: { value: http3 ? 'on' : 'off' } });
    expect((await call(automatic.token, 'purge_zone_cache', { zone_id: labs.id, purge_everything: true, reason: 'test' })).isError).toBe(true);
  });

  test('searches the OpenAPI fallback, cuts off mismatched scope, and intercepts L2 with a dry run', async () => {
    const row = await token(admin, { maxRiskLevel: 'L2', allowRawOpenapi: true, autoApproveL1: true,
      scopes: [{ scopeType: 'account', scopeId: northwind.id }] });
    // Index-agnostic: search must find the operation whatever the installed index holds, and the short
    // built-in id (delete_dns_record) resolves whether or not the index has it.
    expect((await call(row.token, 'cf_api_search', { query: 'delete dns', method: 'DELETE' })).structuredContent.operations)
      .toContainEqual(expect.objectContaining({ operation_id: 'dns-records-for-a-zone-delete-dns-record' }));
    expect((await call(row.token, 'cf_api_inspect', { operation_id: 'delete_dns_record' })).structuredContent.operation.spec.parameters).toHaveLength(2);
    expect((await call(row.token, 'cf_api_execute', { account_id: northwind.id, operation_id: 'get_zone', params: { zone_id: aurora.id } })).isError).toBe(true);
    const before = writes().length;
    const record = await freshRecord();
    const id = await queueDelete(row.token, record);
    expect(writes()).toHaveLength(before);
    const approval = (await admin.get(`/api/approvals/${id}`)).body;
    expect(approval).toMatchObject({ status: 'pending', riskLevel: 'L2', reason: 'Remove stale record', dryRunDiff: {
      method: 'DELETE', beforeAvailable: true, before: { content: '192.0.2.1' }, after: null,
    } });
    expect(approval.requestPayloadJson).toBeUndefined();
    expect((await viewer.post(`/api/approvals/${id}/approve`)).status).toBe(403);
    expect((await otherApprover.post(`/api/approvals/${id}/approve`)).status).toBe(403);
    const notification = (await admin.get('/api/notifications/inbox')).body.notifications.find((entry: any) => entry.link === `/approvals/${id}`);
    expect(notification).toBeDefined();
    expect((await viewer.post(`/api/notifications/inbox/${notification.id}/read`)).status).toBe(404);
    expect((await admin.post(`/api/notifications/inbox/${notification.id}/read`)).status).toBe(204);

    const decisions = await Promise.all([admin.post(`/api/approvals/${id}/approve`), admin.post(`/api/approvals/${id}/approve`)]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(status(id)).toBe('executed');
    expect(writes()).toHaveLength(before + 1);
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: `/zones/${labs.id}/dns_records/${record}` });
    expect((await upstream(`/zones/${labs.id}/dns_records`)).some((r: any) => r.id === record)).toBe(false);
    expect(sqlite.query('SELECT id FROM audit_logs WHERE actor_mcp_token_id = ? AND action = ? AND status = ?')
      .get(row.id, 'mcp.cf_api_execute DELETE', 'ok')).not.toBeNull();
  });

  test('uses the installed OpenAPI FTS index and denies stale, expired, or rejected operations', async () => {
    // openapi_operations / openapi_operations_fts are created and seeded by initDatabase().
    sqlite.exec(`INSERT INTO openapi_operations (operation_id, method, path, tag, summary, risk_level, spec_json)
        VALUES ('from_index', 'GET', '/zones/{zone_id}', 'Zones', 'Indexed resource', 'L0', '{}');
      INSERT INTO openapi_operations_fts (operation_id, summary) VALUES ('from_index', 'Indexed resource');`);
    const row = await token(admin, { maxRiskLevel: 'L2', allowRawOpenapi: true });
    expect((await call(row.token, 'cf_api_search', { query: 'Indexed', tag: 'zones', method: 'GET' })).structuredContent.operations)
      .toContainEqual(expect.objectContaining({ operation_id: 'from_index' }));
    const indexed = await call(row.token, 'cf_api_execute', { account_id: northwind.id, operation_id: 'from_index', params: { zone_id: labs.id } });
    expect(indexed.structuredContent).toMatchObject({ status: 'executed', result: { id: labs.id, name: labs.name } });

    // Cloudflare refuses the delete: the approval fails.
    const refusedRecord = await freshRecord();
    const failed = await queueDelete(row.token, refusedRecord);
    h.override('DELETE', new RegExp(`/dns_records/${refusedRecord}$`), () => h.cfError(400, 1000, 'Rejected'), { once: true });
    expect((await admin.post(`/api/approvals/${failed}/approve`)).body.status).toBe('failed');
    expect(h.audits('mcp.cf_api_execute DELETE').at(-1)).toMatchObject({ status: 'error', cfStatusCode: 400 });

    const before = writes().length;
    const rejected = await queueDelete(row.token);
    expect((await admin.post(`/api/approvals/${rejected}/reject`)).status).toBe(200);
    expect(status(rejected)).toBe('rejected');
    const expired = await queueDelete(row.token);
    sqlite.run('UPDATE approval_requests SET expires_at = 0 WHERE id = ?', [expired]);
    expect((await admin.post(`/api/approvals/${expired}/approve`)).status).toBe(410);
    const interrupted = await queueDelete(row.token);
    sqlite.run("UPDATE approval_requests SET status = 'approved', decided_at = ? WHERE id = ?", [Date.now() - 180_000, interrupted]);
    expect((await admin.get(`/api/approvals/${interrupted}`)).status).toBe(200);
    expect(status(interrupted)).toBe('failed');
    const revoked = await queueDelete(row.token);
    await admin.del(`/api/mcp/tokens/${row.id}`);
    expect((await admin.post(`/api/approvals/${revoked}/approve`)).status).toBe(200);
    expect(status(revoked)).toBe('failed');
    expect(writes()).toHaveLength(before);
  });
});

describe('Interactive approvals', () => {
  const telegramConfig = { botToken: '1234:mockTelegramToken', chatId: '-10', secret: 'webhook-secret' };
  const update = (userId: number, id: string, chat = -10) =>
    ({ update_id: 1, callback_query: { id: 'callback', from: { id: userId }, data: `approve:${id}`, message: { chat: { id: chat } } } });

  async function channel(type: 'telegram' | 'feishu', config: object) {
    const response = await admin.post('/api/notifications/channels', { type, name: type, config });
    expect(response.status).toBe(201);
    expect(response.body.configEnc).toBeUndefined();
    return response.body.id as string;
  }

  test('Telegram webhook requires a valid provider secret, a binding and live approval rights', async () => {
    const id = await channel('telegram', telegramConfig);
    const path = `/api/webhooks/telegram/${id}`;
    const headers = { 'X-Telegram-Bot-Api-Secret-Token': telegramConfig.secret };
    const encrypted = sqlite.query<{ config_enc: string }, [string]>('SELECT config_enc FROM notification_channels WHERE id = ?').get(id);
    expect(encrypted?.config_enc).toMatch(/^enc:v1:/);
    expect(encrypted?.config_enc).not.toContain(telegramConfig.botToken);
    const row = await token(admin, { maxRiskLevel: 'L2', allowRawOpenapi: true });
    const approval = await queueDelete(row.token);
    expect(deliveries.filter(({ method }) => method === 'sendMessage').at(-1)?.body.reply_markup.inline_keyboard[0])
      .toEqual([{ text: 'Approve', callback_data: `approve:${approval}` }, { text: 'Reject', callback_data: `reject:${approval}` }]);
    const before = writes().length;
    expect((await mcp.post(path, update(101, approval))).status).toBe(401);
    expect((await mcp.request('POST', path, update(101, approval), headers)).status).toBe(403);
    expect((await admin.post('/api/notifications/im-bindings', { userId: ids.viewer, platform: 'telegram', externalUserId: '102' })).status).toBe(201);
    expect((await mcp.request('POST', path, update(102, approval), headers)).status).toBe(403);
    expect(writes()).toHaveLength(before);
    expect((await admin.post('/api/notifications/im-bindings', { userId: ids.admin, platform: 'telegram', externalUserId: '101' })).status).toBe(201);
    expect((await mcp.request('POST', path, update(101, approval), headers)).status).toBe(200);
    expect(writes()).toHaveLength(before + 1);
    expect(status(approval)).toBe('executed');
    expect((await admin.del(`/api/notifications/channels/${id}`)).status).toBe(204);
  });

  test('Telegram long polling handles a bound approver without an inbound webhook', async () => {
    const row = await token(admin, { maxRiskLevel: 'L2', allowRawOpenapi: true });
    const approval = await queueDelete(row.token);
    expect((await admin.post('/api/notifications/im-bindings', { userId: ids.admin, platform: 'telegram', externalUserId: '103' })).status).toBe(201);
    pollUpdate = update(103, approval, -20);
    const id = await channel('telegram', { ...telegramConfig, chatId: '-20', longPolling: true });
    try {
      for (let attempt = 0; status(approval) !== 'executed' && attempt < 50; attempt++) await delay(10);
      expect(status(approval)).toBe('executed');
      expect(deliveries.some(({ method }) => method === 'getUpdates')).toBe(true);
    } finally {
      expect((await admin.patch(`/api/notifications/channels/${id}`, { enabled: false })).status).toBe(200);
    }
  });

  test('Feishu validates the app and open_id and submits a decision from an interactive card', async () => {
    const settings = { appId: 'cli_app', appSecret: 'app-secret', chatId: 'oc_chat', secret: 'verify-secret' };
    const id = await channel('feishu', settings);
    const path = `/api/webhooks/feishu/${id}`;
    const row = await token(admin, { maxRiskLevel: 'L2', allowRawOpenapi: true });
    const approval = await queueDelete(row.token);
    const card = JSON.parse(deliveries.filter(({ method }) => method === 'messages').at(-1)?.body.content);
    expect(card.body.elements[1].behaviors[0].value.decision).toBe(`approve:${approval}`);
    const callback = { schema: '2.0', header: { app_id: settings.appId, token: settings.secret, event_type: 'card.action.trigger' },
      event: { operator: { open_id: 'ou_admin' }, action: { value: { decision: `reject:${approval}` } } } };
    expect((await mcp.post(path, { ...callback, header: { ...callback.header, token: 'forged' } })).status).toBe(401);
    expect((await mcp.post(path, callback)).status).toBe(403);
    expect((await admin.post('/api/notifications/im-bindings', { userId: ids.admin, platform: 'feishu', externalUserId: 'ou_admin' })).status).toBe(201);
    expect((await mcp.post(path, callback)).status).toBe(200);
    expect(status(approval)).toBe('rejected');
  });
});
