import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type { Capability } from '@flarehub/shared';
import { desc, eq } from 'drizzle-orm';
import { demoHarness, type Scope } from './harness';

// Drift monitors and the Terraform export against the demo's fake Cloudflare: Northwind's Free status page zone
// (Bot Fight Mode with JavaScript detections on, SSL "full") and, out of scope for the zone-bound users, Aurora's
// press zone. Changes "made in the Cloudflare dashboard" go straight to the fake, bypassing FlareHub.
const h = await demoHarness('drift-terraform');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { getZoneSettingDirect } = await import('../demo/fake-zone');
const { driftMonitors, driftRuns } = await import('../db/drift-tables');
const { auditLogs, users } = await import('../db/schema');
const { blueprints, configSnapshots } = await import('../db/workbench-tables');
const { inAppNotifications } = await import('../db/mcp-tables');
const { setWebhookResolver } = await import('../notifications/egress');
const db = h.database.db;

const northwind = accountByKey('northwind');
const zoneA = zoneByName('northwind-status.example');
const zoneB = zoneByName('aurora-press.example');
const monitorPath = '/api/drift/monitors';
const exportPath = `/api/zones/${zoneA.id}/terraform`;
const txtContent = 'literal "quotes" and \\path\n' + '$' + '{var.injected} %{ if true }\b';
const wafExpression = 'http.request.uri.path eq "/query?path=\\\\test"';

/** A change made outside FlareHub (the Cloudflare dashboard): straight to the fake, not recorded in `h.calls`. */
async function dashboard(method: string, path: string, body?: unknown) {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: `Bearer ${northwind.credential.secret}`, 'content-type': 'application/json' },
  });
  const envelope = await res.json() as { success: boolean; result: any; errors: unknown[] };
  if (!envelope.success) throw new Error(`${method} ${path}: ${JSON.stringify(envelope.errors)}`);
  return envelope.result;
}
const botPath = `/zones/${zoneA.id}/bot_management`;
const liveEnableJs = async () => (await dashboard('GET', botPath)).enable_js as boolean;

const owner = await h.owner('northwind', 'aurora');
/** A signed-in user holding one custom role with exactly these capabilities. */
async function customUser(label: string, capabilities: Capability[], scope: Exclude<Scope, 'global'>) {
  const role = await owner.post('/api/rbac/roles', { name: `drift-${label}`, capabilities });
  expect(role.status).toBe(201);
  const email = `${label}@drift.test`;
  const binding = 'zone' in scope ? { scopeType: 'zone', scopeId: scope.zone } : { scopeType: 'account', scopeId: scope.account };
  const created = await owner.post('/api/rbac/users', { email, password: 'drift-password-1', bindings: [{ roleId: role.body.role.id, ...binding }] });
  expect(created.status).toBe(201);
  const client = new h.Client();
  expect((await client.post('/api/auth/login', { email, password: 'drift-password-1' })).status).toBe(200);
  return { client, email, id: db.select().from(users).where(eq(users.email, email)).get()!.id };
}
const reader = await customUser('reader', ['asset:read'], { account: northwind.id });
const editor = await customUser('editor', ['asset:read', 'tweaks:write'], { zone: zoneA.id });
const outsider = await customUser('outsider', ['asset:read', 'tweaks:write', 'ssl:write'], { zone: zoneB.id });

const now = Date.now();
db.insert(blueprints).values({
  id: 'test-bp', name: 'Test baseline', tweaksJson: JSON.stringify([{ target: 'enable_js', value: false }]), createdAt: now, updatedAt: now,
}).run();
db.insert(blueprints).values({
  id: 'ssl-bp', name: 'SSL baseline',
  tweaksJson: JSON.stringify([{ target: 'enable_js', value: false }, { target: 'setting:ssl', value: 'strict' }]),
  createdAt: now, updatedAt: now,
}).run();

// The fake is shared by every test file of the run: undo what this file changed in the status zone.
const created: { records: string[]; rulesets: string[] } = { records: [], rulesets: [] };
afterAll(async () => {
  await dashboard('PUT', botPath, { fight_mode: true, enable_js: true });
  for (const id of created.records) await dashboard('DELETE', `/zones/${zoneA.id}/dns_records/${id}`);
  for (const id of created.rulesets) await dashboard('DELETE', `/zones/${zoneA.id}/rulesets/${id}`);
  h.cleanup();
});

async function createMonitor(cfZoneId = zoneA.id, blueprintId = 'test-bp', alertOnDrift = true) {
  const response = await owner.post(monitorPath, { cfZoneId, blueprintId, alertOnDrift, name: 'Baseline', intervalMinutes: 15 });
  expect(response.status).toBe(201);
  return response.body.monitor as typeof driftMonitors.$inferSelect;
}
const snapshots = () => db.select().from(configSnapshots).all();
const notificationCount = () => db.select().from(inAppNotifications).all().length;
const lastAuditRowid = () => h.database.sqlite.query<{ n: number }, []>('SELECT COALESCE(MAX(rowid), 0) AS n FROM audit_logs').get()!.n;

describe('drift monitors and Terraform export', () => {
  test('creates a monitor, saves exact drift, and notifies scoped users and subscribed webhooks', async () => {
    expect(await liveEnableJs()).toBe(true);
    const webhook = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    // example.test does not exist; give it a public address so the webhook destination check passes.
    setWebhookResolver(async () => ['203.0.113.10']);
    try {
      for (const events of [['approval.pending'], ['approval.pending', 'drift.detected']]) {
        const response = await owner.post('/api/notifications/channels', {
          name: 'Drift webhook', type: 'webhook', events, config: { webhookUrl: 'https://example.test/drift' },
        });
        expect(response.status).toBe(201);
      }
      const monitor = await createMonitor();
      expect(monitor).toMatchObject({ lastStatus: 'never', intervalMinutes: 15, lastCheckedAt: null });
      const path = `${monitorPath}/${monitor.id}`;
      expect((await owner.post(`${path}/check`)).status).toBe(200);
      const { runs } = (await owner.get(`${path}/runs`)).body as { runs: Array<Record<string, unknown>> };
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: 'drifted', driftCount: 1, notified: true,
        diff: [{ target: 'enable_js', expected: false, actual: true }],
      });
      expect(db.select().from(driftRuns).where(eq(driftRuns.monitorId, monitor.id)).get()?.diffJson).toBe(JSON.stringify(runs[0]!.diff));
      expect(db.select().from(driftMonitors).where(eq(driftMonitors.id, monitor.id)).get()).toMatchObject({
        lastStatus: 'drifted', lastDriftCount: 1, lastCheckedAt: runs[0]!.createdAt,
      });
      // Everyone whose scope covers the zone, and nobody else (the outsider is bound to another account's zone).
      const notified = db.select({ email: users.email, type: inAppNotifications.type, body: inAppNotifications.body })
        .from(inAppNotifications).innerJoin(users, eq(users.id, inAppNotifications.userId)).all();
      expect(notified.map((n) => n.email).sort()).toEqual([editor.email, 'owner@harness.test', reader.email].sort());
      expect(notified[0]).toMatchObject({ type: 'drift.detected', body: 'enable_js: true (expected false)' });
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
    const monitor = await createMonitor(zoneA.id, 'test-bp', false);
    const path = `${monitorPath}/${monitor.id}`;
    const before = snapshots().length;
    const response = await editor.client.post(`${path}/reconcile`);
    expect(response.status).toBe(200);
    expect(snapshots()).toHaveLength(before + 1);
    const snapshot = db.select().from(configSnapshots).orderBy(desc(configSnapshots.createdAt)).get()!;
    const audit = db.select().from(auditLogs).where(eq(auditLogs.action, 'drift.reconcile')).orderBy(desc(auditLogs.createdAt)).get()!;
    expect(response.body).toMatchObject({
      applied: [{ target: 'enable_js', changed: true, before: true, after: false, snapshotId: snapshot.id }],
      errors: [], run: { status: 'clean', driftCount: 0, notified: false },
    });
    // Turning JavaScript detections off on a Bot Fight Mode zone turns Bot Fight Mode off with it.
    expect(h.writes(botPath).at(-1)).toMatchObject({ method: 'PUT', body: { fight_mode: false, enable_js: false } });
    expect(await liveEnableJs()).toBe(false);
    expect(JSON.parse(snapshot.snapshotJson).state).toMatchObject({ enable_js: true });
    expect(snapshot.triggerAuditId).toBe(audit.id);
    expect(audit).toMatchObject({ actorUserId: editor.id, action: 'drift.reconcile', targetScope: `zone:${zoneA.id}`, status: 'ok' });
    // Verified live after the write.
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: botPath });
    expect(db.select().from(driftMonitors).where(eq(driftMonitors.id, monitor.id)).get()?.lastStatus).toBe('clean');
    expect((await editor.client.post(`${path}/reconcile`)).body).toMatchObject({ applied: [] });
    expect(snapshots()).toHaveLength(before + 1);

    // Someone turns Bot Fight Mode and JavaScript detections back on in the dashboard.
    await dashboard('PUT', botPath, { fight_mode: true, enable_js: true });
  });

  test('records an upstream read failure and does not announce drift for an unknown value', async () => {
    const notifications = notificationCount();
    // Not `once`: the client may retry a 5xx read.
    const restore = h.override('GET', /\/bot_management$/, () => h.cfError(502, 1000, `Bot config unavailable: ${northwind.credential.secret}`));
    try {
      const monitor = await createMonitor();
      const response = await owner.post(`${monitorPath}/${monitor.id}/check`);
      expect(response.body).toMatchObject({
        run: { status: 'error', driftCount: 0, diff: [], notified: false, errorMessage: expect.stringContaining('Bot config unavailable') },
      });
      expect(db.select().from(driftRuns).where(eq(driftRuns.monitorId, monitor.id)).get()?.errorMessage).not.toContain(northwind.credential.secret);
    } finally {
      restore();
    }
    expect(notificationCount()).toBe(notifications);
  });

  test('keeps successful changes and verifies remaining drift after a later write fails', async () => {
    const ssl = getZoneSettingDirect(zoneA.id, 'ssl');
    expect(ssl).not.toBe('strict');
    expect(await liveEnableJs()).toBe(true);
    const before = snapshots().length;
    const audited = lastAuditRowid();
    const restore = h.override('PATCH', /\/settings\/ssl$/, () => h.cfError(500, 1000, 'Settings write failed'));
    try {
      const monitor = await createMonitor(zoneA.id, 'ssl-bp', false);
      const response = await owner.post(`${monitorPath}/${monitor.id}/reconcile`);
      expect(response.body).toMatchObject({
        applied: [{ target: 'enable_js', changed: true }],
        errors: [{ target: 'setting:ssl', error: expect.stringContaining('Settings write failed') }],
        run: { status: 'drifted', driftCount: 1, diff: [{ target: 'setting:ssl', expected: 'strict', actual: ssl }] },
      });
    } finally {
      restore();
    }
    expect(snapshots()).toHaveLength(before + 1);
    expect(await liveEnableJs()).toBe(false);
    expect(getZoneSettingDirect(zoneA.id, 'ssl')).toBe(ssl);
    const statuses = h.database.sqlite.query<{ status: string }, [number]>('SELECT status FROM audit_logs WHERE rowid > ? ORDER BY rowid').all(audited);
    expect(statuses.map((row) => row.status)).toEqual(['ok', 'error']);
    await dashboard('PUT', botPath, { fight_mode: true, enable_js: true });
  });

  test('enforces account and zone scopes for monitor operations, writes, and Terraform export', async () => {
    const before = h.calls.length;
    const visible = await createMonitor(zoneA.id, 'ssl-bp');
    const hidden = await createMonitor(zoneB.id);
    const listed = (await reader.client.get(monitorPath)).body.monitors as Array<{ id: string; cfZoneId: string }>;
    expect(listed.map((m) => m.id)).toContain(visible.id);
    expect(listed.every((m) => m.cfZoneId === zoneA.id)).toBe(true);
    expect((await owner.get(monitorPath)).body.monitors.map((m: { id: string }) => m.id)).toContain(hidden.id);
    expect((await h.anonymous().get(monitorPath)).status).toBe(401);
    const hiddenPath = `${monitorPath}/${hidden.id}`;
    expect((await editor.client.get(`${hiddenPath}/runs`)).status).toBe(404);
    expect((await editor.client.post(`${hiddenPath}/check`)).status).toBe(404);
    expect((await editor.client.patch(hiddenPath, { enabled: false })).status).toBe(404);
    expect((await editor.client.del(hiddenPath)).status).toBe(404);
    expect((await outsider.client.get(exportPath)).status).toBe(404);
    expect((await editor.client.post(monitorPath, { name: 'Denied', cfZoneId: zoneB.id, blueprintId: 'test-bp' })).status).toBe(404);
    const path = `${monitorPath}/${visible.id}`;
    expect((await reader.client.post(`${path}/reconcile`)).status).toBe(403);
    // The SSL baseline needs ssl:write as well.
    expect((await editor.client.post(`${path}/reconcile`)).status).toBe(403);
    expect(h.calls).toHaveLength(before);

    await owner.post(`${path}/check`);
    const patch = await editor.client.patch(path, { name: 'Updated', enabled: false, blueprintId: 'test-bp' });
    expect(patch.body).toMatchObject({ monitor: { name: 'Updated', enabled: false, lastStatus: 'never', lastCheckedAt: null } });
    expect((await editor.client.del(path)).status).toBe(204);
    expect((await owner.get(`${path}/runs`)).status).toBe(404);
    expect(db.select().from(driftRuns).where(eq(driftRuns.monitorId, visible.id)).all()).toHaveLength(0);
  });

  test('exports four provider sections and escapes literals in Terraform templates', async () => {
    // Dashboard edits that exercise the escaping: odd TXT content, a commented MX, a WAF rule with backslashes and a
    // disabled cache rule whose cache key has a `for` key.
    const txt = await dashboard('POST', `/zones/${zoneA.id}/dns_records`, { type: 'TXT', name: `text.${zoneA.name}`, content: txtContent, ttl: 3600 });
    const mx = await dashboard('POST', `/zones/${zoneA.id}/dns_records`, { type: 'MX', name: zoneA.name, content: `mx.${zoneA.name}`, ttl: 300, priority: 10, comment: 'Mail' });
    created.records.push(txt.id, mx.id);
    const waf = await dashboard('PUT', `/zones/${zoneA.id}/rulesets/phases/http_request_firewall_custom/entrypoint`, {
      description: 'Zone WAF', rules: [{ action: 'block', enabled: true, expression: wafExpression }],
    });
    const cache = await dashboard('PUT', `/zones/${zoneA.id}/rulesets/phases/http_request_cache_settings/entrypoint`, {
      rules: [{
        action: 'set_cache_settings', enabled: false, expression: 'true',
        action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 3600 }, cache_key: { custom_key: { header: { contains: { for: ['test-value'] } } } } },
      }],
    });
    created.rulesets.push(waf.id, cache.id);
    const records = (await dashboard('GET', `/zones/${zoneA.id}/dns_records?per_page=500`)) as unknown[];

    // The ruleset list is paginated by cursor: an empty first page still leads to the rest.
    h.override('GET', /\/rulesets$/, (call) => call.search.includes('cursor=')
      ? undefined
      : Response.json({ success: true, errors: [], messages: [], result: [], result_info: { cursors: { after: 'page-2' } } }));
    const response = await reader.client.get(exportPath);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { hcl, resourceCount, sections, generatedAt } = response.body as { hcl: string; resourceCount: number; sections: string[]; generatedAt: number };
    expect(h.calls.filter((c) => c.path === `/zones/${zoneA.id}/rulesets`).map((c) => c.search)).toEqual(['', '?cursor=page-2']);
    expect(sections).toEqual(['dns', 'settings', 'bot_management', 'rulesets']);
    expect(generatedAt).toBeGreaterThan(0);
    expect(hcl.match(/^resource /gm)).toHaveLength(resourceCount);
    expect(hcl.match(/^resource "cloudflare_dns_record" /gm)).toHaveLength(records.length);
    expect(hcl.match(/^resource "cloudflare_zone_setting" /gm)).toHaveLength(15);
    expect(hcl.match(/^resource "cloudflare_ruleset" /gm)).toHaveLength(2);
    expect(resourceCount).toBe(records.length + 15 + 1 + 2);
    expect(hcl).toContain(`resource "cloudflare_dns_record" "dns_${txt.id}"`);
    expect(hcl).toContain('content = "literal \\"quotes\\" and \\\\path\\n' + '$$' + '{var.injected} %%{ if true }\\u0008"');
    expect(hcl).toContain('priority = 10');
    expect(hcl).toContain('comment = "Mail"');
    expect(hcl).toContain('proxied = true');
    expect(hcl).toContain('data = {\n    flags = 0\n    tag = "issue"');
    expect(hcl).not.toContain('0 issue');
    expect(hcl).toContain('setting_id = "ech"');
    expect(hcl).toContain(`setting_id = "ssl"\n  value = "${getZoneSettingDirect(zoneA.id, 'ssl')}"`);
    expect(hcl).toContain('resource "cloudflare_bot_management" "bots"');
    expect(hcl).toContain('fight_mode = true\n  enable_js = true');
    expect(hcl).not.toContain('using_latest_model');
    expect(hcl).toContain('resource "cloudflare_ruleset" "http_request_firewall_custom"');
    expect(hcl).toContain('description = "Zone WAF"');
    expect(hcl).toContain('expression = ' + JSON.stringify(wafExpression));
    expect(hcl).toContain('action_parameters = {\n        cache = true');
    expect(hcl).toContain('"for" = [');
    expect(hcl).toContain('enabled = false');
    expect(hcl).not.toContain('last_updated');
    // Managed rulesets are listed too, but only the zone's own entry points are exported.
    expect(hcl).not.toContain('http_request_firewall_managed');
  });

  test('reads only selected Terraform sections and rejects invalid selectors', async () => {
    const before = h.calls.length;
    const response = await owner.get(`${exportPath}?include=bot_management,bot_management`);
    expect(response.body).toMatchObject({ resourceCount: 1, sections: ['bot_management'] });
    expect(h.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${botPath}`]);
    expect((await owner.get(`${exportPath}?include=dns,unknown`)).status).toBe(400);
    expect((await owner.get(`${exportPath}?include=`)).status).toBe(400);
    expect(h.calls).toHaveLength(before + 1);
  });
});
