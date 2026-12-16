import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Capability } from '@flarehub/shared';

const { config } = await import('../config');
const database = await import('../db');
const { createApp } = await import('../app');
const { SESSION_COOKIE_NAME } = await import('../auth/session');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { encryptCredentialSecret } = await import('../cloudflare/credential-store');
const { sha256Hex } = await import('../crypto/vault');
const { driftMonitors, driftRuns } = await import('../db/drift-tables');
const { auditLogs, cfCredentials, cfZones, roles, sessions, userRoleBindings, users } = await import('../db/schema');
const { blueprints, configSnapshots } = await import('../db/workbench-tables');
const { inAppNotifications } = await import('../db/mcp-tables');
const { setWebhookResolver } = await import('../notifications/egress');

const monitorPath = '/api/drift/monitors';
const exportPath = '/api/zones/zone-a/terraform';
const zoneSettings = [
  'ssl', 'always_use_https', 'min_tls_version', 'tls_1_3', 'http3', '0rtt', 'early_hints', 'brotli',
  'automatic_https_rewrites', 'email_obfuscation', 'rocket_loader', 'mirage', 'browser_cache_ttl', 'cache_level',
];
const txtContent = 'literal "quotes" and \\path\n' + '$' + '{var.injected} %{ if true }\b';
const wafExpression = 'http.request.uri.path eq "/query?path=\\\\test"';
let app: ReturnType<typeof createApp>;
let dir: string;
let masterKeyPath: string;
let enableJs: boolean;
let failRead: boolean;
let failSettingWrite: boolean;
let ssl: string;
let requests: string[];

function seedUser(id: string, capabilities: Capability[] = [], scopeType: 'zone' | 'account' = 'zone', scopeId = 'zone-a') {
  const now = Date.now();
  database.db.insert(users).values({
    id, email: id + '@example.test', displayName: id, passwordHash: 'unused', isOwner: id === 'owner',
    createdAt: now, updatedAt: now,
  }).run();
  database.db.insert(sessions).values({
    id, userId: id, tokenHash: sha256Hex(id + '-session'), expiresAt: now + 3_600_000, createdAt: now,
  }).run();
  if (!capabilities.length) return;
  database.db.insert(roles).values({ id, name: id, capabilitiesJson: JSON.stringify(capabilities), createdAt: now }).run();
  database.db.insert(userRoleBindings).values({ id, userId: id, roleId: id, scopeType, scopeId, createdAt: now }).run();
}

function success(result: unknown, info?: unknown) {
  return Response.json({ success: true, result, result_info: info });
}

function failure(status: number, message: string) {
  return Response.json({ success: false, errors: [{ code: 1000, message }] }, { status });
}

function request(method: string, path: string, body?: unknown, user: string | null = 'owner') {
  const headers = new Headers();
  if (user) headers.set('Cookie', SESSION_COOKIE_NAME + '=' + user + '-session');
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function createMonitor(cfZoneId = 'zone-a', blueprintId = 'test-bp', alertOnDrift = true) {
  const response = await request('POST', monitorPath, { cfZoneId, blueprintId, alertOnDrift, name: 'Baseline', intervalMinutes: 15 });
  expect(response.status).toBe(201);
  const { monitor } = await response.json() as { monitor: typeof driftMonitors.$inferSelect };
  return monitor;
}

describe('drift monitors and Terraform export', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flarehub-drift-'));
    masterKeyPath = config.masterKeyPath;
    config.masterKeyPath = join(dir, 'master.key');
    database.openDatabase(join(dir, 'test.db'));
    database.initDatabase();
    cfRateLimiter.reset();
    enableJs = true;
    failRead = false;
    failSettingWrite = false;
    ssl = 'flexible';
    requests = [];

    seedUser('owner');
    seedUser('reader', ['asset:read'], 'account', 'account-a');
    seedUser('editor', ['asset:read', 'tweaks:write']);
    seedUser('outsider', ['asset:read', 'tweaks:write', 'ssl:write'], 'zone', 'zone-b');
    const now = Date.now();
    database.db.insert(cfCredentials).values({
      id: 'drift-credential', name: 'Test token', authType: 'user_token',
      encryptedSecret: encryptCredentialSecret('drift-credential', 'test-cloudflare-secret'),
      createdAt: now, updatedAt: now,
    }).run();
    database.db.insert(cfZones).values(['a', 'b'].map((suffix) => ({
      id: 'db-zone-' + suffix, credentialId: 'drift-credential', cfZoneId: 'zone-' + suffix,
      cfAccountId: 'account-' + suffix, name: suffix + '.example.test', status: 'active', syncedAt: now,
    }))).run();
    database.db.insert(blueprints).values({
      id: 'test-bp', name: 'Test baseline', tweaksJson: JSON.stringify([{ target: 'enable_js', value: false }]),
      createdAt: now, updatedAt: now,
    }).run();
    database.db.insert(blueprints).values({
      id: 'ssl-bp', name: 'SSL baseline',
      tweaksJson: JSON.stringify([{ target: 'enable_js', value: false }, { target: 'setting:ssl', value: 'strict' }]),
      createdAt: now, updatedAt: now,
    }).run();

    setCloudflareFetch(async (input, init) => {
      const { pathname, searchParams } = new URL(input);
      const [, , , , zone, ...segments] = pathname.split('/');
      const path = segments.join('/');
      const method = init?.method ?? 'GET';
      requests.push(method + ' ' + zone + '/' + path);
      if (path === 'bot_management') {
        if (failRead) return failure(502, 'Bot config unavailable: test-cloudflare-secret');
        if (method === 'PUT') enableJs = JSON.parse(String(init?.body)).enable_js;
        return success({ fight_mode: false, enable_js: enableJs, using_latest_model: true });
      }
      if (path === 'dns_records') return success([
        { id: 'txt-1', name: 'text.a.example.test', type: 'TXT', content: txtContent, ttl: 3600, proxied: false },
        { id: 'mx-1', name: 'a.example.test', type: 'MX', content: 'mx.example.test', ttl: 300, priority: 10, comment: 'Mail' },
        { id: 'a-1', name: 'a.example.test', type: 'A', content: '192.0.2.1', ttl: 1, proxied: true },
        { id: 'caa-1', name: 'a.example.test', type: 'CAA', content: '0 issue "example.test"', ttl: 300,
          data: { flags: 0, tag: 'issue', value: 'example.test' } },
      ], { total_pages: 1 });
      if (path === 'settings') {
        return success(zoneSettings.map((id) => ({ id, value: id === 'ssl' ? ssl : id === 'browser_cache_ttl' ? 300 : 'on' })));
      }
      if (path === 'settings/ech') return success({ id: 'ech', value: 'on' });
      if (path === 'settings/ssl') {
        if (method === 'PATCH' && failSettingWrite) return failure(500, 'Settings write failed');
        if (method === 'PATCH') ssl = JSON.parse(String(init?.body)).value;
        return success({ id: 'ssl', value: ssl });
      }
      if (path === 'rulesets') {
        if (searchParams.get('cursor') === 'page-2') return success([
          { id: 'cache-ruleset', name: 'Cache Rules', kind: 'zone', phase: 'http_request_cache_settings' },
          { id: 'managed-ruleset', name: 'Managed Rules', kind: 'managed', phase: 'http_request_firewall_managed' },
        ]);
        return success([{ id: 'waf-ruleset', name: 'WAF "main"', kind: 'zone', phase: 'http_request_firewall_custom' }],
          { cursors: { after: 'page-2' } });
      }
      if (path === 'rulesets/phases/http_request_firewall_custom/entrypoint') return success({
        id: 'waf-ruleset', description: 'Zone WAF', rules: [
          { id: 'waf-rule', last_updated: 'not-an-attribute', action: 'block', enabled: true, expression: wafExpression },
        ],
      });
      if (path === 'rulesets/phases/http_request_cache_settings/entrypoint') return success({
        id: 'cache-ruleset', rules: [
          { id: 'cache-rule', action: 'set_cache_settings', enabled: false, expression: 'true',
            action_parameters: {
              cache: true, edge_ttl: { mode: 'override_origin', default: 3600 },
              cache_key: { custom_key: { header: { contains: { for: ['test-value'] } } } },
            } },
        ],
      });
      return failure(404, 'Unexpected test request ' + path);
    });
    app = createApp();
  });

  afterEach(() => {
    setCloudflareFetch();
    cfRateLimiter.reset();
    database.sqlite.close();
    config.masterKeyPath = masterKeyPath;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
    }
  });

  test('creates a monitor, saves exact drift, and notifies scoped users and subscribed webhooks', async () => {
    const webhook = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    // example.test does not exist; give it a public address so the webhook destination check passes.
    setWebhookResolver(async () => ['203.0.113.10']);
    try {
      for (const events of [['approval.pending'], ['approval.pending', 'drift.detected']]) {
        const response = await request('POST', '/api/notifications/channels', {
          name: 'Drift webhook', type: 'webhook', events, config: { webhookUrl: 'https://example.test/drift' },
        });
        expect(response.status).toBe(201);
      }
      const monitor = await createMonitor();
      expect(monitor).toMatchObject({ lastStatus: 'never', intervalMinutes: 15, lastCheckedAt: null });
      const path = monitorPath + '/' + monitor.id;
      expect((await request('POST', path + '/check')).status).toBe(200);
      const { runs } = await (await request('GET', path + '/runs')).json() as { runs: Array<Record<string, unknown>> };
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: 'drifted', driftCount: 1, notified: true,
        diff: [{ target: 'enable_js', expected: false, actual: true }],
      });
      expect(database.db.select().from(driftRuns).get()?.diffJson).toBe(JSON.stringify(runs[0]!.diff));
      expect(database.db.select().from(driftMonitors).get()).toMatchObject({
        lastStatus: 'drifted', lastDriftCount: 1, lastCheckedAt: runs[0]!.createdAt,
      });
      const notifications = database.db.select().from(inAppNotifications).all();
      expect(notifications.map((n) => n.userId).sort()).toEqual(['editor', 'owner', 'reader']);
      expect(notifications[0]).toMatchObject({ type: 'drift.detected', body: 'enable_js: true (expected false)' });
      expect(webhook).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(webhook.mock.calls[0]?.[1]?.body))).toMatchObject({
        event: 'drift.detected', body: 'enable_js: true (expected false)',
      });
    } finally {
      webhook.mockRestore();
      setWebhookResolver();
    }
  });

  test('reconciles the changed target through a pre-write snapshot, audit, and live verification', async () => {
    const monitor = await createMonitor('zone-a', 'test-bp', false);
    const path = monitorPath + '/' + monitor.id;
    const response = await request('POST', path + '/reconcile', undefined, 'editor');
    expect(response.status).toBe(200);
    const snapshot = database.db.select().from(configSnapshots).get()!;
    const audit = database.db.select().from(auditLogs).get()!;
    expect(await response.json()).toMatchObject({
      applied: [{ target: 'enable_js', changed: true, before: true, after: false, snapshotId: snapshot.id }],
      errors: [], run: { status: 'clean', driftCount: 0, notified: false },
    });
    expect(enableJs).toBe(false);
    expect(JSON.parse(snapshot.snapshotJson).state).toMatchObject({ enable_js: true });
    expect(snapshot.triggerAuditId).toBe(audit.id);
    expect(audit).toMatchObject({ actorUserId: 'editor', action: 'drift.reconcile', targetScope: 'zone:zone-a', status: 'ok' });
    expect(requests.at(-1)).toBe('GET zone-a/bot_management');
    expect(database.db.select().from(driftMonitors).get()?.lastStatus).toBe('clean');
    expect(await (await request('POST', path + '/reconcile', undefined, 'editor')).json()).toMatchObject({ applied: [] });
    expect(database.db.select().from(configSnapshots).all()).toHaveLength(1);
  });

  test('records an upstream read failure and does not announce drift for an unknown value', async () => {
    failRead = true;
    const monitor = await createMonitor();
    const response = await request('POST', monitorPath + '/' + monitor.id + '/check');
    expect(await response.json()).toMatchObject({
      run: { status: 'error', driftCount: 0, diff: [], notified: false,
        errorMessage: expect.stringContaining('Bot config unavailable') },
    });
    expect(database.db.select().from(driftRuns).get()?.errorMessage).not.toContain('test-cloudflare-secret');
    expect(database.db.select().from(inAppNotifications).all()).toHaveLength(0);
  });

  test('keeps successful changes and verifies remaining drift after a later write fails', async () => {
    failSettingWrite = true;
    const monitor = await createMonitor('zone-a', 'ssl-bp', false);
    const response = await request('POST', monitorPath + '/' + monitor.id + '/reconcile');
    expect(await response.json()).toMatchObject({
      applied: [{ target: 'enable_js', changed: true }],
      errors: [{ target: 'setting:ssl', error: expect.stringContaining('Settings write failed') }],
      run: { status: 'drifted', driftCount: 1, diff: [{ target: 'setting:ssl', expected: 'strict', actual: 'flexible' }] },
    });
    expect(database.db.select().from(configSnapshots).all()).toHaveLength(1);
    expect(database.db.select().from(auditLogs).all().map((row) => row.status)).toEqual(['ok', 'error']);
  });

  test('enforces account and zone scopes for monitor operations, writes, and Terraform export', async () => {
    const visible = await createMonitor('zone-a', 'ssl-bp');
    const hidden = await createMonitor('zone-b');
    const list = await request('GET', monitorPath, undefined, 'reader');
    expect(await list.json()).toMatchObject({ monitors: [{ id: visible.id }] });
    expect((await request('GET', monitorPath, undefined, null)).status).toBe(401);
    const hiddenPath = monitorPath + '/' + hidden.id;
    expect((await request('GET', hiddenPath + '/runs', undefined, 'editor')).status).toBe(404);
    expect((await request('POST', hiddenPath + '/check', undefined, 'editor')).status).toBe(404);
    expect((await request('PATCH', hiddenPath, { enabled: false }, 'editor')).status).toBe(404);
    expect((await request('DELETE', hiddenPath, undefined, 'editor')).status).toBe(404);
    expect((await request('GET', exportPath, undefined, 'outsider')).status).toBe(404);
    expect((await request('POST', monitorPath, { name: 'Denied', cfZoneId: 'zone-b', blueprintId: 'test-bp' }, 'editor')).status).toBe(404);
    const path = monitorPath + '/' + visible.id;
    expect((await request('POST', path + '/reconcile', undefined, 'reader')).status).toBe(403);
    expect((await request('POST', path + '/reconcile', undefined, 'editor')).status).toBe(403);
    expect(requests).toEqual([]);

    await request('POST', path + '/check');
    const patch = await request('PATCH', path, { name: 'Updated', enabled: false, blueprintId: 'test-bp' }, 'editor');
    expect(await patch.json()).toMatchObject({ monitor: { name: 'Updated', enabled: false, lastStatus: 'never', lastCheckedAt: null } });
    expect((await request('DELETE', path, undefined, 'editor')).status).toBe(204);
    expect((await request('GET', path + '/runs')).status).toBe(404);
    expect(database.db.select().from(driftRuns).all()).toHaveLength(0);
  });

  test('exports four provider sections and escapes literals in Terraform templates', async () => {
    const response = await request('GET', exportPath, undefined, 'reader');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { hcl, resourceCount, sections, generatedAt } = await response.json() as {
      hcl: string; resourceCount: number; sections: string[]; generatedAt: number;
    };
    expect(sections).toEqual(['dns', 'settings', 'bot_management', 'rulesets']);
    expect(generatedAt).toBeGreaterThan(0);
    expect(resourceCount).toBe(22);
    expect(hcl.match(/^resource /gm)).toHaveLength(resourceCount);
    expect(hcl).toContain('resource "cloudflare_dns_record" "dns_txt-1"');
    expect(hcl).toContain('content = "literal \\"quotes\\" and \\\\path\\n' + '$$' + '{var.injected} %%{ if true }\\u0008"');
    expect(hcl).toContain('priority = 10');
    expect(hcl).toContain('comment = "Mail"');
    expect(hcl).toContain('proxied = true');
    expect(hcl).toContain('data = {\n    flags = 0\n    tag = "issue"');
    expect(hcl).not.toContain('0 issue');
    expect(hcl).toContain('setting_id = "ech"');
    expect(hcl).toContain('setting_id = "ssl"\n  value = "flexible"');
    expect(hcl).toContain('resource "cloudflare_bot_management" "bots"');
    expect(hcl).toContain('fight_mode = false\n  enable_js = true');
    expect(hcl).not.toContain('using_latest_model');
    expect(hcl).toContain('resource "cloudflare_ruleset" "http_request_firewall_custom"');
    expect(hcl).toContain('expression = ' + JSON.stringify(wafExpression));
    expect(hcl).toContain('action_parameters = {\n        cache = true');
    expect(hcl).toContain('"for" = [');
    expect(hcl).toContain('enabled = false');
    expect(hcl).not.toContain('last_updated');
    expect(hcl).not.toContain('http_request_firewall_managed');
  });

  test('reads only selected Terraform sections and rejects invalid selectors', async () => {
    const response = await request('GET', exportPath + '?include=bot_management,bot_management');
    expect(await response.json()).toMatchObject({ resourceCount: 1, sections: ['bot_management'] });
    expect(requests).toEqual(['GET zone-a/bot_management']);
    expect((await request('GET', exportPath + '?include=dns,unknown')).status).toBe(400);
    expect((await request('GET', exportPath + '?include=')).status).toBe(400);
    expect(requests).toEqual(['GET zone-a/bot_management']);
  });
});
