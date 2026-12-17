import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The core suite closes its singleton SQLite connection. Run this suite with its own module graph.
if (process.env.FLAREHUB_MCP_TEST_ISOLATED !== '1') {
  test('MCP gateway and approvals integration suite', async () => {
    const result = Bun.spawnSync([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, FLAREHUB_MCP_TEST_ISOLATED: '1' }, timeout: 20_000,
    });
    if (!result.success) throw new Error(`${result.stdout.toString()}\n${result.stderr.toString()}`);
    expect(result.exitCode).toBe(0);
  }, 25_000);
} else {
  const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-mcp-test-'));
  process.env.FLAREHUB_DATA_DIR = dataDir;
  process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
  delete process.env.FLAREHUB_DB_PATH;
  delete process.env.FLAREHUB_MASTER_KEY;
  delete process.env.FLAREHUB_MASTER_KEY_FILE;

  const { createApp } = await import('../app');
  const { initDatabase, sqlite } = await import('../db');
  const { sha256Hex } = await import('../crypto/vault');
  const { encryptCredentialSecret } = await import('../cloudflare/credential-store');
  const { setCloudflareFetch } = await import('../cloudflare/client');
  const { answerSecurityEvents } = await import('../demo/fake-security-events');
  const realFetch = globalThis.fetch;
  const cfCalls: Array<{ method: string; path: string; body?: unknown }> = [];
  const deliveries: Array<{ method: string; body: any }> = [];
  let pollUpdate: unknown;
  let app: ReturnType<typeof createApp>;

  function seedUser(id: string, role: string, scopeType = 'global', scopeId: string | null = null) {
    const now = Date.now();
    sqlite.run('INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, `${id}@example.test`, id, 'unused', now, now]);
    sqlite.run('INSERT INTO user_role_bindings VALUES (?, ?, ?, ?, ?, ?)', [`binding-${id}`, id, role, scopeType, scopeId, now]);
    sqlite.run('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
      [`session-${id}`, id, sha256Hex(`cookie-${id}`), now + 3_600_000, now]);
  }

  beforeAll(() => {
    initDatabase();
    seedUser('admin', 'role_admin');
    seedUser('viewer', 'role_viewer');
    seedUser('scoped-viewer', 'role_viewer', 'zone', 'zone-a');
    seedUser('operator', 'role_operator', 'account', 'account-a');
    seedUser('other-approver', 'role_admin', 'zone', 'zone-b');
    const now = Date.now();
    sqlite.run('INSERT INTO cf_credentials (id, name, auth_type, encrypted_secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['credential', 'fixture', 'user_token', encryptCredentialSecret('credential', 'fake-cloudflare-secret'), now, now]);
    for (const suffix of ['a', 'b']) {
      sqlite.run('INSERT INTO cf_accounts VALUES (?, ?, ?, ?, ?)', [`account-row-${suffix}`, 'credential', `account-${suffix}`, `Account ${suffix}`, now]);
      sqlite.run('INSERT INTO cf_zones (id, credential_id, cf_account_id, cf_zone_id, name, status, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [`zone-row-${suffix}`, 'credential', `account-${suffix}`, `zone-${suffix}`, `${suffix}.example.test`, 'active', now]);
      sqlite.run('INSERT INTO cf_assets_fts VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['dns', `dns-${suffix}`, `account-${suffix}`, `zone-${suffix}`, `www.${suffix}.example.test`, 'A', 'test dns']);
    }
    setCloudflareFetch(async (input, init) => {
      const path = new URL(input).pathname.replace('/client/v4', '');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      cfCalls.push({ method, path, body });
      if (path === '/graphql') {
        if (body.query.includes('httpRequestsAdaptiveGroups')) {
          return Response.json({ data: { viewer: { zones: [{
            total: [{ count: 10, sum: { edgeResponseBytes: 2000, visits: 3 } }],
            country: [{ count: 10, sum: { edgeResponseBytes: 2000, visits: 3 }, dimensions: { clientCountryName: 'US' } }],
          }] } }, errors: null });
        }
        const zone = { id: body.variables.zoneTag, name: 'a.example.test', accountKey: 'northwind', plan: 'free', status: 'active', paused: false, flaky: false } as any;
        return Response.json(answerSecurityEvents(zone, body.query, body.variables));
      }
      if (path.endsWith('/secondary_dns/incoming')) return Response.json({ success: false, errors: [{ code: 1003, message: 'Not a secondary zone' }] }, { status: 404 });
      if (path.endsWith('/failure')) return Response.json({ success: false, errors: [{ code: 1000, message: 'Rejected' }] }, { status: 400 });
      if (path.endsWith('/page_shield/policies') || path.endsWith('/api_gateway/discovery/operations') || path.includes('/cache/cache_reserve')) {
        return Response.json({ success: false, errors: [{ code: 1403, message: 'Not entitled' }] }, { status: 403 });
      }
      const result = path.endsWith('/dns_records') && method === 'GET' ? []
        : path.endsWith('/settings/http3') ? { id: 'http3', value: 'off', editable: true }
        : path.endsWith('/argo/smart_routing') ? { id: 'smart_routing', value: 'off', editable: false }
        : path.endsWith('/speed_api/availabilities') ? { quota: { remainingTests: 7, quotasPerPlan: { value: { free: 10 } }, remainingSchedules: 1, scheduleQuotasPerPlan: { value: { free: 1 } } },
          regions: [{ value: 'us-central1', label: 'Iowa, USA' }], regionsPerPlan: { free: [{ value: 'us-central1', label: 'Iowa, USA' }] } }
        : path.endsWith('/speed_api/pages') ? [{ url: 'a.example.test', region: { value: 'us-central1', label: 'Iowa, USA' }, scheduleFrequency: 'WEEKLY',
          tests: [{ id: 't1', date: '2026-12-16T00:00:00Z', url: 'a.example.test', region: { value: 'us-central1', label: 'Iowa, USA' },
            mobileReport: { state: 'COMPLETE', performanceScore: 71, lcp: 2400 }, desktopReport: { state: 'FAILED', error: { code: 'NOT_REACHABLE', detail: 'down' } } }] }]
        : path.endsWith('/client_certificates') ? [{ id: 'mtls-1', common_name: 'device-1', status: 'active', certificate: 'CLIENT-PEM', expires_on: '2027-02-01T00:00:00Z' }]
        : path.endsWith('/certificate_authorities/hostname_associations') ? { hostnames: ['api.a.example.test'] }
        : path.endsWith('/secondary_dns/outgoing/status') ? 'Enabled'
        : path.endsWith('/secondary_dns/outgoing') ? { id: 'out-1', peers: ['peer-1'], soa_serial: 2026121602, last_transferred_time: '2026-12-16T10:00:00Z' }
        : path.endsWith('/dns_records/scan/review') ? [{ id: 'scan-1', type: 'MX', name: 'a.example.test', content: 'mx1.mail.test', ttl: 3600, priority: 10, meta: { auto_added: true } }]
        : path.endsWith('/dns_settings') ? { flatten_all_cnames: true, multi_provider: false, ns_ttl: 3600, nameservers: { type: 'cloudflare.standard' }, soa: { rname: 'dns.cloudflare.com', ttl: 3600 } }
        : path.endsWith('/dnssec') ? { status: 'active', ds: 'a.example.test. 3600 IN DS 1 13 2 AB', dnssec_use_nsec3: true }
        : path.endsWith('/origin_tls_client_auth') ? [{ id: 'zone-cert', issuer: 'Own CA', status: 'active', private_key: 'PRIVATE-KEY-MATERIAL', certificate: 'PEM' }]
        : path.endsWith('/origin_tls_client_auth/hostnames/certificates') ? [{ id: 'host-cert', issuer: 'Own CA', status: 'active', private_key: 'PRIVATE-KEY-MATERIAL' }]
        : path.endsWith('/origin_tls_client_auth/hostnames') ? [
            { hostname: 'api.a.example.test', cert_id: 'host-cert', enabled: true, status: 'active' },
            { hostname: 'old.a.example.test', cert_id: 'host-cert', enabled: null, status: 'deleted' }]
        : path.endsWith('/custom_certificates') ? [
            { id: 'custom-2', hosts: ['b.a.example.test'], status: 'active', priority: 2, expires_on: '2027-05-01T00:00:00Z' },
            { id: 'custom-1', hosts: ['a.example.test'], status: 'active', priority: 1, expires_on: '2027-04-01T00:00:00Z' }]
        : path === '/certificates' ? [{ id: 'origin-1', hostnames: ['a.example.test'], request_type: 'origin-ecc', requested_validity: 365, expires_on: '2027-03-01 00:00:00 +0000 UTC', certificate: 'PEM' }]
        : path.endsWith('/ssl/certificate_packs') ? [{ id: 'pack-1', type: 'universal', status: 'active', hosts: ['a.example.test', '*.a.example.test'],
            certificates: [{ id: 'cert-1', issuer: 'Test CA', expires_on: '2027-03-01T00:00:00Z' }] }]
        : path.endsWith('/rulesets/phases/http_request_firewall_managed/entrypoint') ? { id: 'entrypoint', rules: [
            { id: 'skip-rule', action: 'skip', expression: '(ip.src eq 192.0.2.1)', description: 'Office', action_parameters: { ruleset: 'current' } },
            { id: 'execute-rule', action: 'execute', expression: 'true', action_parameters: { id: '77454fe2d30c4220b5701f6fdfb893ba' } }] }
        : path.endsWith('/rulesets/phases/ddos_l7/entrypoint') ? { id: 'ddos-entrypoint', rules: [
            { id: 'ddos-rule', action: 'execute', expression: 'true', description: 'Calmer', action_parameters: { id: '4d21379b4f9f4bb088e0729962c8b3cf',
              overrides: { sensitivity_level: 'low', action: 'managed_challenge', rules: [{ id: 'fdfdac75430c4c47a959592f0aa5e68a', sensitivity_level: 'eoff' }] } } }] }
        : path.endsWith('/rulesets') ? [
            { id: '4d21379b4f9f4bb088e0729962c8b3cf', name: 'DDoS L7 ruleset', kind: 'managed', phase: 'ddos_l7' },
            { id: '77454fe2d30c4220b5701f6fdfb893ba', name: 'Cloudflare Free Managed Ruleset', kind: 'managed', phase: 'http_request_firewall_managed' },
            { id: 'efb7b8c949ac4650a09736fc376e9aee', name: 'Cloudflare Managed Ruleset', kind: 'managed', phase: 'http_request_firewall_managed' },
            { id: 'entrypoint', name: 'default', kind: 'zone', phase: 'http_request_firewall_managed' }]
        : path.endsWith('/bot_management') ? { fight_mode: true, enable_js: true, ai_bots_protection: 'block', using_latest_model: true,
            stale_zone_configuration: { sbfm_definitely_automated: 'block', optimize_wordpress: null } }
        : path.endsWith('/settings/max_upload') ? { id: 'max_upload', value: 100, editable: false }
        : path.endsWith('/firewall/access_rules/rules') ? [
            { id: 'acl-zone', mode: 'block', notes: 'Scraper', configuration: { target: 'ip', value: '192.0.2.9' }, scope: { id: 'zone-a', type: 'zone' }, created_on: '2026-12-01T00:00:00Z' },
            { id: 'acl-account', mode: 'whitelist', configuration: { target: 'asn', value: 'AS64496' }, scope: { id: 'account-a', type: 'organization' } }]
        : path.endsWith('/firewall/ua_rules') ? [
            { id: 'ua-1', mode: 'block', description: 'Scraper', paused: false, configuration: { target: 'ua', value: 'BadBot/1.0' } }]
        : path.endsWith('/firewall/lockdowns') ? [
            { id: 'lock-1', description: 'Admin', paused: true, priority: 2, urls: ['a.example.test/admin/*'],
              configurations: [{ target: 'ip', value: '192.0.2.7' }, { target: 'ip_range', value: '198.51.100.0/24' }], created_on: '2026-12-01T00:00:00Z' }]
        : path.endsWith('/hold') ? { hold: false, hold_after: '2099-01-01T00:00:00Z', include_subdomains: true }
        : path.endsWith('/security-center/securitytxt') ? { enabled: true, contact: ['mailto:security@a.example.test'], expires: '2020-01-01T00:00:00Z',
            policy: ['https://a.example.test/policy'], preferred_languages: 'en' }
        : path.endsWith('/leaked-credential-checks') ? { enabled: true }
        : path.endsWith('/page_shield') ? { enabled: true, use_cloudflare_reporting_endpoint: false, use_connection_url_path: true, updated_at: '2026-12-01T00:00:00Z' }
        : path.endsWith('/page_shield/scripts') ? [
            { id: 'script-1', url: 'https://cdn.bad.test/x.js', host: 'cdn.bad.test', url_reported_malicious: true, malicious_url_categories: ['Magecart'], magecart_score: 4 },
            { url: 'https://no-id.test/a.js' }]
        : path.endsWith('/api_gateway/operations') ? [{ operation_id: 'op-1', method: 'POST', host: 'api.a.example.test', endpoint: '/login',
            features: { schema_info: { active_schema: { id: 'sch-1', name: 'api.yaml' }, mitigation_action: 'block' } } }]
        : path.endsWith('/schema_validation/schemas') ? [{ schema_id: 'sch-1', name: 'api.yaml', kind: 'openapi_v3', validation_enabled: true, source: 'openapi: 3.0.3' }]
        : path.endsWith('/schema_validation/settings') ? { validation_default_mitigation_action: 'block', validation_override_mitigation_action: null }
        : path.endsWith('/api_gateway/configuration') ? { auth_id_characteristics: [{ type: 'header', name: 'x-api-client' }, { type: 'bogus' }] }
        : path.endsWith('/leaked-credential-checks/detections') ? [
            { id: 'detect-1', username: 'lookup_json_string(http.request.body.raw, "email")', password: '' }, { username: 'no id' },
            { id: 'detect-2', username: 'http.request.body.form["user"][0]', password: 'http.request.body.form["pass"][0]' }]
        : { id: 'record', name: 'www.a.example.test', type: 'A', content: '192.0.2.1' };
      return Response.json({ success: true, result });
    });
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
    app = createApp();
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    setCloudflareFetch();
    sqlite.close();
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may hold WAL handles briefly (EBUSY); the temp dir is harmless.
    }
  });

  function request(method: string, path: string, user?: string, body?: unknown, headers?: Record<string, string>) {
    return app.request(`http://localhost:3456${path}`, {
      method, headers: { ...(user && { Cookie: `flarehub_session=cookie-${user}` }), ...headers,
        ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function token(user: string, options: Record<string, unknown> = {}) {
    const response = await request('POST', '/api/mcp/tokens', user, { name: 'Test MCP', ...options });
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return await response.json() as { token: string; id: string; tokenPrefix: string };
  }

  function rpc(bearer: string, method: string, params: object) {
    return request('POST', '/mcp', undefined, { jsonrpc: '2.0', id: 1, method, params },
      { Authorization: `Bearer ${bearer}`, Accept: 'application/json, text/event-stream' });
  }

  async function call(bearer: string, name: string, args: object = {}) {
    const response = await rpc(bearer, 'tools/call', { name, arguments: args });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.result).toBeDefined();
    return body.result;
  }

  async function queueDelete(bearer: string, record = 'record') {
    const result = await call(bearer, 'cf_api_execute', { account_id: 'account-a', operation_id: 'delete_dns_record',
      params: { zone_id: 'zone-a', dns_record_id: record }, reason: 'Remove stale record' });
    expect(result.structuredContent.status).toBe('pending_approval');
    return result.structuredContent.approvalId as string;
  }

  const status = (id: string) => sqlite.query<{ status: string }, [string]>('SELECT status FROM approval_requests WHERE id = ?').get(id)?.status;
  const writes = () => cfCalls.filter(({ method }) => method !== 'GET');

  describe('MCP tokens and boundaries', () => {
    test('rejects a Viewer write token and scopes outside live bindings', async () => {
      expect((await request('POST', '/api/mcp/tokens', 'viewer', { name: 'write', maxRiskLevel: 'L2' })).status).toBe(403);
      expect((await request('POST', '/api/mcp/tokens', 'operator', { name: 'outside',
        scopes: [{ scopeType: 'zone', scopeId: 'zone-b' }] })).status).toBe(403);
      expect((await request('POST', '/api/mcp/tokens', 'operator', { name: 'admin', maxRiskLevel: 'L2',
        capabilities: ['approval:decide'] })).status).toBe(403);
    });

    test('authenticates stateless MCP, reads L0 in scope and revokes the bearer', async () => {
      const row = await token('scoped-viewer');
      expect(row.token).toMatch(/^fhmcp_/);
      const persisted = sqlite.query<{ token_hash: string }, [string]>('SELECT token_hash FROM mcp_tokens WHERE id = ?').get(row.id);
      expect(persisted?.token_hash).toBe(sha256Hex(row.token));
      const listed = await request('GET', '/api/mcp/tokens', 'scoped-viewer');
      expect(await listed.text()).not.toContain(row.token);

      const handshake = await rpc(row.token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(handshake.status).toBe(200);
      expect((await handshake.json() as any).result.serverInfo.name).toBe('flarehub');
      const discovered = await rpc(row.token, 'tools/list', {});
      expect((await discovered.json() as any).result.tools).toHaveLength(33);
      expect((await call(row.token, 'list_zones')).structuredContent.zones.map((zone: any) => zone.cfZoneId)).toEqual(['zone-a']);
      expect((await call(row.token, 'list_accounts')).structuredContent.accounts.map((account: any) => account.cfAccountId)).toEqual(['account-a']);
      expect((await call(row.token, 'search_assets', { query: 'test dns' })).structuredContent.results.map((asset: any) => asset.id)).toEqual(['dns-a']);
      expect((await call(row.token, 'get_zone_plan_limits', { zone_id: 'zone-a' })).structuredContent.settings).toEqual([
        { id: 'max_upload', value: 100, editable: false }, { id: 'http3', value: 'off', editable: true },
      ]);
      expect((await call(row.token, 'get_zone_plan_limits', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'list_edge_certificates', { zone_id: 'zone-a' })).structuredContent.packs).toEqual([
        expect.objectContaining({ id: 'pack-1', type: 'universal', issuer: 'Test CA', expiresOn: '2027-03-01T00:00:00Z', deletable: false }),
      ]);
      expect((await call(row.token, 'list_edge_certificates', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'list_origin_certificates', { zone_id: 'zone-a' })).structuredContent.certificates).toEqual([
        { id: 'origin-1', hostnames: ['a.example.test'], expiresOn: '2027-03-01T00:00:00.000Z', keyType: 'ecc', validityDays: 365 },
      ]);
      expect((await call(row.token, 'list_origin_certificates', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'list_custom_certificates', { zone_id: 'zone-a' })).structuredContent.certificates.map((cert: any) => cert.id))
        .toEqual(['custom-1', 'custom-2']);
      expect((await call(row.token, 'list_custom_certificates', { zone_id: 'zone-b' })).isError).toBe(true);
      const pulls = (await call(row.token, 'list_origin_pull_certificates', { zone_id: 'zone-a' })).structuredContent;
      expect(pulls.zoneCertificates.map((cert: any) => cert.id)).toEqual(['zone-cert']);
      expect(pulls.associations).toEqual([expect.objectContaining({ hostname: 'api.a.example.test', certificateId: 'host-cert', enabled: true })]);
      expect(JSON.stringify(pulls)).not.toContain('PRIVATE-KEY-MATERIAL');
      expect(cfCalls.some((c) => c.path.endsWith('/origin_tls_client_auth/hostnames'))).toBe(true);
      expect((await call(row.token, 'list_origin_pull_certificates', { zone_id: 'zone-b' })).isError).toBe(true);
      const mtls = (await call(row.token, 'list_client_certificates', { zone_id: 'zone-a' })).structuredContent;
      expect(mtls).toMatchObject({ hostnames: ['api.a.example.test'], certificates: [expect.objectContaining({ id: 'mtls-1', commonName: 'device-1', status: 'active' })] });
      expect(JSON.stringify(mtls)).not.toContain('CLIENT-PEM');
      expect((await call(row.token, 'list_client_certificates', { zone_id: 'zone-b' })).isError).toBe(true);
      const dns = (await call(row.token, 'get_dns_settings', { zone_id: 'zone-a' })).structuredContent;
      expect(dns).toMatchObject({
        settings: { flattenAllCnames: true, nsTtl: 3600, nameservers: { type: 'cloudflare.standard' }, soa: { rname: 'dns.cloudflare.com', ttl: 3600 } },
        dnssec: { status: 'active', nsec3: true, multiSigner: false },
      });
      expect((await call(row.token, 'get_dns_settings', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'list_scanned_dns_records', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test',
        records: [{ id: 'scan-1', type: 'MX', name: 'a.example.test', content: 'mx1.mail.test', ttl: 3600, priority: 10 }],
      });
      expect((await call(row.token, 'list_scanned_dns_records', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'get_zone_transfers', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test',
        incoming: null,
        outgoing: { peers: ['peer-1'], status: 'Enabled', soaSerial: 2026121602, lastTransferredAt: '2026-12-16T10:00:00Z' },
      });
      expect((await call(row.token, 'get_zone_transfers', { zone_id: 'zone-b' })).isError).toBe(true);
      const waf = (await call(row.token, 'get_managed_waf', { zone_id: 'zone-a' })).structuredContent;
      expect(waf).toMatchObject({
        zone: 'a.example.test', plan: 'free', otherRules: 0,
        rulesets: [
          { id: '77454fe2d30c4220b5701f6fdfb893ba', name: 'Cloudflare Free Managed Ruleset', available: true, deprecated: false },
          { id: 'efb7b8c949ac4650a09736fc376e9aee', name: 'Cloudflare Managed Ruleset', available: false, deprecated: false },
        ],
        deployments: [{ rulesetId: '77454fe2d30c4220b5701f6fdfb893ba', name: 'Cloudflare Free Managed Ruleset', enabled: true, position: 2, owasp: null }],
        exceptions: [{ description: 'Office', skip: { kind: 'all' }, position: 1, ineffective: false }],
      });
      expect(JSON.stringify(waf)).not.toContain('execute-rule');
      expect((await call(row.token, 'get_managed_waf', { zone_id: 'zone-b' })).isError).toBe(true);
      const ddos = (await call(row.token, 'get_http_ddos', { zone_id: 'zone-a' })).structuredContent;
      expect(ddos).toEqual({
        zone: 'a.example.test', plan: 'free', ruleset: { id: '4d21379b4f9f4bb088e0729962c8b3cf', name: 'DDoS L7 ruleset' }, maxOverrides: 1, otherRules: 0,
        overrides: [{
          description: 'Calmer', expression: 'true', enabled: true, position: 1, ineffective: false,
          overrides: { sensitivity_level: 'low', action: 'managed_challenge', categories: [], rules: [{ id: 'fdfdac75430c4c47a959592f0aa5e68a', sensitivity_level: 'eoff' }] },
        }],
      });
      expect((await call(row.token, 'get_http_ddos', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'get_bot_management', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free', variant: 'fight_mode', usingLatestModel: true,
        settings: { fight_mode: true, enable_js: true, ai_bots_protection: 'block' }, stale: { sbfm_definitely_automated: 'block' },
      });
      expect((await call(row.token, 'get_bot_management', { zone_id: 'zone-b' })).isError).toBe(true);
      const events = (await call(row.token, 'get_security_events', { zone_id: 'zone-a', range: '7d', filters: { action: 'block' }, events: 2 })).structuredContent;
      expect(events).toMatchObject({ zone: 'a.example.test', plan: 'free', available: true, basis: 'sample', range: '7d', filters: { action: 'block' } });
      expect(events.note).toContain('estimated from sampled events');
      expect(events.total).toBeGreaterThan(0);
      expect(events.events).toHaveLength(2);
      expect(events.events.every((event: { action: string }) => event.action === 'block')).toBe(true);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'mcp.get_security_events' AND status = 'ok'").get()).toEqual({ n: 1 });
      expect((await call(row.token, 'get_security_events', { zone_id: 'zone-a', filters: { country: 'Atlantis' } })).isError).toBe(true);
      expect((await call(row.token, 'get_security_events', { zone_id: 'zone-b' })).isError).toBe(true);
      // A zone-scoped token sees the rules the zone's list reports, account ones included, but never reads the account.
      const aclMark = cfCalls.length;
      expect((await call(row.token, 'list_access_rules', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free', rules: [
          { id: 'acl-zone', mode: 'block', target: 'ip', value: '192.0.2.9', notes: 'Scraper', scope: 'zone', createdOn: '2026-12-01T00:00:00Z', modifiedOn: null },
          { id: 'acl-account', mode: 'whitelist', target: 'asn', value: 'AS64496', notes: '', scope: 'account', createdOn: null, modifiedOn: null },
        ],
      });
      expect(cfCalls.slice(aclMark).map((call) => call.path)).toEqual(['/zones/zone-a/firewall/access_rules/rules']);
      expect((await call(row.token, 'list_access_rules', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'list_user_agent_rules', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free', limit: 10,
        rules: [{ id: 'ua-1', mode: 'block', userAgent: 'BadBot/1.0', description: 'Scraper', paused: false }],
      });
      expect((await call(row.token, 'list_zone_lockdowns', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free', limit: 0,
        rules: [{ id: 'lock-1', description: 'Admin', urls: ['a.example.test/admin/*'], addresses: ['192.0.2.7', '198.51.100.0/24'], priority: 2, paused: true,
          createdOn: '2026-12-01T00:00:00Z', modifiedOn: null }],
      });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('mcp.list_user_agent_rules', 'mcp.list_zone_lockdowns') AND status = 'ok'").get()).toEqual({ n: 2 });
      expect((await call(row.token, 'list_zone_lockdowns', { zone_id: 'zone-b' })).isError).toBe(true);
      // A hold released until a future time reads as released, whatever `hold` says.
      expect((await call(row.token, 'get_zone_hold', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free', available: false, state: 'released', includeSubdomains: true, releasedUntil: '2099-01-01T00:00:00.000Z',
      });
      expect((await call(row.token, 'get_security_txt', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', url: 'https://a.example.test/.well-known/security.txt',
        securityTxt: { enabled: true, contact: ['mailto:security@a.example.test'], expires: '2020-01-01T00:00:00Z', encryption: [], acknowledgments: [],
          canonical: [], policy: ['https://a.example.test/policy'], hiring: [], preferredLanguages: 'en', expired: true },
      });
      expect((await call(row.token, 'get_security_txt', { zone_id: 'zone-b' })).isError).toBe(true);
      // A Free zone reads the switch and the fields it has; custom detection locations are not even asked for.
      const leakedMark = cfCalls.length;
      const leaked = (await call(row.token, 'get_leaked_credential_checks', { zone_id: 'zone-a' })).structuredContent;
      expect(leaked).toMatchObject({ zone: 'a.example.test', plan: 'free', enabled: true, customAvailable: false, detections: null });
      expect(leaked.fields.map((item: { available: boolean }) => item.available)).toEqual([true, false, false, false, false]);
      expect(cfCalls.slice(leakedMark).map((call) => call.path)).toEqual(['/zones/zone-a/leaked-credential-checks']);
      sqlite.run("UPDATE cf_zones SET plan_id = 'enterprise' WHERE cf_zone_id = 'zone-a'");
      try {
        const custom = (await call(row.token, 'get_leaked_credential_checks', { zone_id: 'zone-a' })).structuredContent;
        // Password expressions stay behind the MCP read redaction.
        expect(custom).toMatchObject({ plan: 'enterprise', customAvailable: true, detections: [
          { id: 'detect-1', username: 'lookup_json_string(http.request.body.raw, "email")' },
          { id: 'detect-2', username: 'http.request.body.form["user"][0]' }] });
        expect(JSON.stringify(custom)).not.toContain('pass"][0]');
        expect(custom.fields.every((item: { available: boolean }) => item.available)).toBe(true);
      } finally {
        sqlite.run("UPDATE cf_zones SET plan_id = 'free' WHERE cf_zone_id = 'zone-a'");
      }
      expect((await call(row.token, 'get_leaked_credential_checks', { zone_id: 'zone-b' })).isError).toBe(true);
      // Client-side security on a Free zone: scripts only; connections and cookies are not asked for; policies are not entitled.
      const clientMark = cfCalls.length;
      const clientSide = (await call(row.token, 'get_client_side_security', { zone_id: 'zone-a' })).structuredContent;
      expect(clientSide).toMatchObject({
        zone: 'a.example.test', plan: 'free', settings: { enabled: true, useCloudflareReportingEndpoint: false, useConnectionUrlPath: true },
        scripts: { available: true, items: [{ id: 'script-1', host: 'cdn.bad.test', malicious: ['Magecart'], score: 4 }] },
        connections: { available: false, reason: 'plan', minPlan: 'business' },
        cookies: { available: false, reason: 'plan', minPlan: 'business' },
        policies: { available: false, reason: 'not_entitled' },
      });
      expect(cfCalls.slice(clientMark).map((call) => call.path).sort()).toEqual([
        '/zones/zone-a/page_shield', '/zones/zone-a/page_shield/policies', '/zones/zone-a/page_shield/scripts',
      ]);
      const apiShield = (await call(row.token, 'get_api_shield', { zone_id: 'zone-a' })).structuredContent;
      expect(apiShield).toMatchObject({
        zone: 'a.example.test', plan: 'free', limits: { endpoints: 100, schemas: 5 },
        operations: { available: true, items: [{ id: 'op-1', method: 'POST', endpoint: '/login', schema: { name: 'api.yaml', action: 'block' } }] },
        discovery: { available: false, reason: 'not_entitled' },
        schemas: { available: true, items: [{ id: 'sch-1', name: 'api.yaml', validationEnabled: true }] },
        validation: { defaultAction: 'block', override: null },
        sessionIdentifiers: [{ type: 'header', name: 'x-api-client' }],
      });
      // Schema sources are not fetched: they can run to megabytes.
      expect(cfCalls.find((call) => call.path.endsWith('/schema_validation/schemas'))).toBeDefined();
      expect(JSON.stringify(apiShield)).not.toContain('openapi: 3.0.3');
      const cacheMark = cfCalls.length;
      expect((await call(row.token, 'get_cache_performance', { zone_id: 'zone-a' })).structuredContent).toEqual({
        zone: 'a.example.test', plan: 'free',
        cacheReserve: { available: false, reason: 'not_entitled' },
        regionalTieredCache: { available: false, reason: 'plan', minPlan: 'enterprise' },
        argoSmartRouting: { available: true, value: 'off', editable: false },
        variants: { available: false, reason: 'plan', minPlan: 'enterprise' },
      });
      // Enterprise-only features are not asked for below Enterprise.
      expect(cfCalls.slice(cacheMark).map((call) => call.path).sort()).toEqual([
        '/zones/zone-a/argo/smart_routing', '/zones/zone-a/cache/cache_reserve', '/zones/zone-a/cache/cache_reserve_clear',
      ]);
      expect((await call(row.token, 'get_cache_performance', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'get_speed_tests', { zone_id: 'zone-a' })).structuredContent).toMatchObject({
        zone: 'a.example.test', plan: 'free',
        tests: { remaining: 7, perPlan: 10 }, schedules: { remaining: 1, perPlan: 1 },
        regions: [{ value: 'us-central1', label: 'Iowa, USA', available: true }],
        pages: [{ url: 'a.example.test', frequency: 'WEEKLY', latest: { id: 't1', mobile: { state: 'COMPLETE', performanceScore: 71, lcp: 2400 },
          desktop: { state: 'FAILED', error: { code: 'NOT_REACHABLE', detail: 'down' } } } }],
      });
      expect((await call(row.token, 'get_http_breakdown', { zone_id: 'zone-a', filter: 'country:US' })).structuredContent).toMatchObject({
        zone: 'a.example.test', range: '24h', filter: { dimension: 'country', value: 'US' },
        total: { requests: 10, bytes: 2000, visits: 3 }, breakdowns: { country: [{ value: 'US', requests: 10 }], host: [] },
      });
      expect((await call(row.token, 'get_http_breakdown', { zone_id: 'zone-a', filter: 'planet:mars' })).isError).toBe(true);
      expect((await call(row.token, 'get_http_breakdown', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'get_client_side_security', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await call(row.token, 'get_api_shield', { zone_id: 'zone-b' })).isError).toBe(true);
      expect((await request('DELETE', `/api/mcp/tokens/${row.id}`, 'viewer')).status).toBe(404);
      expect((await request('DELETE', `/api/mcp/tokens/${row.id}`, 'scoped-viewer')).status).toBe(204);
      expect((await rpc(row.token, 'tools/list', {})).status).toBe(401);
    });

    test('intersects a token with live scopes and capabilities after an RBAC change', async () => {
      const row = await token('operator', { maxRiskLevel: 'L1', autoApproveL1: true });
      sqlite.run("UPDATE user_role_bindings SET role_id = 'role_viewer', scope_type = 'zone', scope_id = 'zone-a' WHERE user_id = 'operator'");
      try {
        expect((await call(row.token, 'list_zones')).structuredContent.zones).toHaveLength(1);
        const before = writes().length;
        expect((await call(row.token, 'purge_zone_cache', { zone_id: 'zone-a', url: 'https://www.a.example.test/item' })).isError).toBe(true);
        expect(writes()).toHaveLength(before);
      } finally {
        sqlite.run("UPDATE user_role_bindings SET role_id = 'role_operator', scope_type = 'account', scope_id = 'account-a' WHERE user_id = 'operator'");
      }
    });
  });

  describe('Tiered operations and decisions', () => {
    test('auto-approves only eligible L1 writes and queues L1 with auto-approval disabled', async () => {
      const explicit = await token('operator', { maxRiskLevel: 'L1' });
      const automatic = await token('operator', { maxRiskLevel: 'L1', autoApproveL1: true });
      const initialWrites = writes().length;
      const args = { zone_id: 'zone-a', url: 'https://www.a.example.test/item' };
      expect((await call(explicit.token, 'purge_zone_cache', args)).structuredContent.status).toBe('pending_approval');
      expect(writes()).toHaveLength(initialWrites);
      expect((await call(automatic.token, 'purge_zone_cache', args)).structuredContent.status).toBe('executed');
      expect(writes().at(-1)).toMatchObject({ method: 'POST', body: { files: [args.url] } });
      const record = { type: 'A', name: 'www', content: '192.0.2.1' };
      expect((await call(automatic.token, 'upsert_dns_record', { zone_id: 'zone-a', record })).structuredContent.status).toBe('executed');
      expect(writes().at(-1)).toMatchObject({ method: 'POST', body: { name: 'www.a.example.test' } });
      expect((await call(automatic.token, 'apply_power_tweak', { zone_id: 'zone-a', setting: 'http3', value: true })).structuredContent.status).toBe('executed');
      expect((await call(automatic.token, 'purge_zone_cache', { zone_id: 'zone-a', purge_everything: true, reason: 'test' })).isError).toBe(true);
    });

    test('searches the OpenAPI fallback, cuts off mismatched scope, and intercepts L2 with a dry run', async () => {
      const row = await token('admin', { maxRiskLevel: 'L2', allowRawOpenapi: true, autoApproveL1: true,
        scopes: [{ scopeType: 'account', scopeId: 'account-a' }] });
      // The workbench seeds the installed OpenAPI index, so search hits it; ids missing from the
      // index (delete_dns_record below) still resolve through the built-in fallback.
      expect((await call(row.token, 'cf_api_search', { query: 'delete dns', method: 'DELETE' })).structuredContent.operations)
        .toContainEqual(expect.objectContaining({ operation_id: 'dns-records-for-a-zone-delete-dns-record' }));
      expect((await call(row.token, 'cf_api_inspect', { operation_id: 'delete_dns_record' })).structuredContent.operation.spec.parameters).toHaveLength(2);
      expect((await call(row.token, 'cf_api_execute', { account_id: 'account-a', operation_id: 'get_zone', params: { zone_id: 'zone-b' } })).isError).toBe(true);
      const before = writes().length;
      const id = await queueDelete(row.token);
      expect(writes()).toHaveLength(before);
      const detail = await request('GET', `/api/approvals/${id}`, 'admin');
      const approval = await detail.json() as any;
      expect(approval).toMatchObject({ status: 'pending', riskLevel: 'L2', reason: 'Remove stale record', dryRunDiff: {
        method: 'DELETE', beforeAvailable: true, before: { content: '192.0.2.1' }, after: null,
      } });
      expect(approval.requestPayloadJson).toBeUndefined();
      expect((await request('POST', `/api/approvals/${id}/approve`, 'viewer')).status).toBe(403);
      expect((await request('POST', `/api/approvals/${id}/approve`, 'other-approver')).status).toBe(403);
      const inbox = await request('GET', '/api/notifications/inbox', 'admin');
      const notification = (await inbox.json() as any).notifications.find((entry: any) => entry.link === `/approvals/${id}`);
      expect(notification).toBeDefined();
      expect((await request('POST', `/api/notifications/inbox/${notification.id}/read`, 'viewer')).status).toBe(404);
      expect((await request('POST', `/api/notifications/inbox/${notification.id}/read`, 'admin')).status).toBe(204);

      const decisions = await Promise.all([request('POST', `/api/approvals/${id}/approve`, 'admin'),
        request('POST', `/api/approvals/${id}/approve`, 'admin')]);
      expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(status(id)).toBe('executed');
      expect(writes()).toHaveLength(before + 1);
      expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: '/zones/zone-a/dns_records/record' });
      expect(sqlite.query('SELECT id FROM audit_logs WHERE actor_mcp_token_id = ? AND action = ? AND status = ?')
        .get(row.id, 'mcp.cf_api_execute DELETE', 'ok')).not.toBeNull();
    });

    test('uses the installed OpenAPI FTS index and denies stale, expired, or rejected operations', async () => {
      // openapi_operations / openapi_operations_fts are created and seeded by initDatabase().
      sqlite.exec(`INSERT INTO openapi_operations (operation_id, method, path, tag, summary, risk_level, spec_json)
          VALUES ('from_index', 'GET', '/zones/{zone_id}', 'Zones', 'Indexed resource', 'L0', '{}');
        INSERT INTO openapi_operations_fts (operation_id, summary) VALUES ('from_index', 'Indexed resource');`);
      const row = await token('admin', { maxRiskLevel: 'L2', allowRawOpenapi: true });
      expect((await call(row.token, 'cf_api_search', { query: 'Indexed', tag: 'zones', method: 'GET' })).structuredContent.operations)
        .toContainEqual(expect.objectContaining({ operation_id: 'from_index' }));
      expect((await call(row.token, 'cf_api_execute', { account_id: 'account-a', operation_id: 'from_index',
        params: { zone_id: 'zone-a' } })).structuredContent.status).toBe('executed');
      const failed = await queueDelete(row.token, 'failure');
      const result = await request('POST', `/api/approvals/${failed}/approve`, 'admin');
      expect((await result.json() as any).status).toBe('failed');
      const before = writes().length;
      const rejected = await queueDelete(row.token);
      expect((await request('POST', `/api/approvals/${rejected}/reject`, 'admin')).status).toBe(200);
      expect(status(rejected)).toBe('rejected');
      const expired = await queueDelete(row.token);
      sqlite.run('UPDATE approval_requests SET expires_at = 0 WHERE id = ?', [expired]);
      expect((await request('POST', `/api/approvals/${expired}/approve`, 'admin')).status).toBe(410);
      const interrupted = await queueDelete(row.token);
      sqlite.run("UPDATE approval_requests SET status = 'approved', decided_at = ? WHERE id = ?", [Date.now() - 180_000, interrupted]);
      expect((await request('GET', `/api/approvals/${interrupted}`, 'admin')).status).toBe(200);
      expect(status(interrupted)).toBe('failed');
      const revoked = await queueDelete(row.token);
      await request('DELETE', `/api/mcp/tokens/${row.id}`, 'admin');
      expect((await request('POST', `/api/approvals/${revoked}/approve`, 'admin')).status).toBe(200);
      expect(status(revoked)).toBe('failed');
      expect(writes()).toHaveLength(before);
    });
  });

  describe('Interactive approvals', () => {
    const telegramConfig = { botToken: '1234:mockTelegramToken', chatId: '-10', secret: 'webhook-secret' };
    function update(userId: number, id: string, chat = -10) {
      return { update_id: 1, callback_query: { id: 'callback', from: { id: userId }, data: `approve:${id}`, message: { chat: { id: chat } } } };
    }
    async function channel(type: 'telegram' | 'feishu', config: object) {
      const response = await request('POST', '/api/notifications/channels', 'admin', { type, name: type, config });
      expect(response.status).toBe(201);
      const result = await response.json() as any;
      expect(result.configEnc).toBeUndefined();
      return result.id as string;
    }

    test('Telegram webhook requires a valid provider secret, a binding and live approval rights', async () => {
      const id = await channel('telegram', telegramConfig);
      const path = `/api/webhooks/telegram/${id}`;
      const headers = { 'X-Telegram-Bot-Api-Secret-Token': telegramConfig.secret };
      const encrypted = sqlite.query<{ config_enc: string }, [string]>('SELECT config_enc FROM notification_channels WHERE id = ?').get(id);
      expect(encrypted?.config_enc).toMatch(/^enc:v1:/);
      expect(encrypted?.config_enc).not.toContain(telegramConfig.botToken);
      const row = await token('admin', { maxRiskLevel: 'L2', allowRawOpenapi: true });
      const approval = await queueDelete(row.token);
      expect(deliveries.filter(({ method }) => method === 'sendMessage').at(-1)?.body.reply_markup.inline_keyboard[0])
        .toEqual([{ text: 'Approve', callback_data: `approve:${approval}` }, { text: 'Reject', callback_data: `reject:${approval}` }]);
      const before = writes().length;
      expect((await request('POST', path, undefined, update(101, approval))).status).toBe(401);
      expect((await request('POST', path, undefined, update(101, approval), headers)).status).toBe(403);
      expect((await request('POST', '/api/notifications/im-bindings', 'admin', { userId: 'viewer', platform: 'telegram', externalUserId: '102' })).status).toBe(201);
      expect((await request('POST', path, undefined, update(102, approval), headers)).status).toBe(403);
      expect(writes()).toHaveLength(before);
      expect((await request('POST', '/api/notifications/im-bindings', 'admin', { userId: 'admin', platform: 'telegram', externalUserId: '101' })).status).toBe(201);
      expect((await request('POST', path, undefined, update(101, approval), headers)).status).toBe(200);
      expect(writes()).toHaveLength(before + 1);
      expect(status(approval)).toBe('executed');
      expect((await request('DELETE', `/api/notifications/channels/${id}`, 'admin')).status).toBe(204);
    });

    test('Telegram long polling handles a bound approver without an inbound webhook', async () => {
      const row = await token('admin', { maxRiskLevel: 'L2', allowRawOpenapi: true });
      const approval = await queueDelete(row.token);
      expect((await request('POST', '/api/notifications/im-bindings', 'admin', { userId: 'admin', platform: 'telegram', externalUserId: '103' })).status).toBe(201);
      pollUpdate = update(103, approval, -20);
      const id = await channel('telegram', { ...telegramConfig, chatId: '-20', longPolling: true });
      try {
        for (let attempt = 0; status(approval) !== 'executed' && attempt < 20; attempt++) await delay(10);
        expect(status(approval)).toBe('executed');
        expect(deliveries.some(({ method }) => method === 'getUpdates')).toBe(true);
      } finally {
        expect((await request('PATCH', `/api/notifications/channels/${id}`, 'admin', { enabled: false })).status).toBe(200);
      }
    });

    test('Feishu validates the app and open_id and submits a decision from an interactive card', async () => {
      const settings = { appId: 'cli_app', appSecret: 'app-secret', chatId: 'oc_chat', secret: 'verify-secret' };
      const id = await channel('feishu', settings);
      const path = `/api/webhooks/feishu/${id}`;
      const row = await token('admin', { maxRiskLevel: 'L2', allowRawOpenapi: true });
      const approval = await queueDelete(row.token);
      const card = JSON.parse(deliveries.filter(({ method }) => method === 'messages').at(-1)?.body.content);
      expect(card.body.elements[1].behaviors[0].value.decision).toBe(`approve:${approval}`);
      const callback = { schema: '2.0', header: { app_id: settings.appId, token: settings.secret, event_type: 'card.action.trigger' },
        event: { operator: { open_id: 'ou_admin' }, action: { value: { decision: `reject:${approval}` } } } };
      expect((await request('POST', path, undefined, { ...callback, header: { ...callback.header, token: 'forged' } })).status).toBe(401);
      expect((await request('POST', path, undefined, callback)).status).toBe(403);
      expect((await request('POST', '/api/notifications/im-bindings', 'admin', { userId: 'admin', platform: 'feishu', externalUserId: 'ou_admin' })).status).toBe(201);
      expect((await request('POST', path, undefined, callback)).status).toBe(200);
      expect(status(approval)).toBe('rejected');
    });
  });
}
