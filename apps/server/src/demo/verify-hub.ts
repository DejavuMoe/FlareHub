import { EGRESS_IP, OWNER, SHARED_IPS } from './data';
import { createVerifyContext, type VerifyContext } from './verify-lib';
import { verifyDevProducts } from './verify-dev-products';
import { verifyAiProducts } from './verify-ai-products';
import { verifyMedia } from './verify-media';
import { verifyAccess } from './verify-access';
import { verifyGateway } from './verify-gateway';

/** One JSON-RPC call against the MCP endpoint, like an external agent would make it. */
async function mcp(ctx: VerifyContext, token: string, method: string, params: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await ctx.request(
    'POST',
    '/mcp',
    { jsonrpc: '2.0', id: 1, method, params },
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'User-Agent': 'demo-verify/1.0' } }
  );
  return { status: res.status, body: res.body };
}

/**
 * FlareHub-side area: session, assets, credentials, cross-zone DNS tools, blueprints and bulk
 * jobs, drift monitors, audit log, MCP tokens and approvals, notifications, RBAC, rule
 * templates, account lists and the OpenAPI explorer. Throwaway objects are removed again.
 */
export async function verifyHub(ctx: VerifyContext): Promise<void> {
  // ---- Session, assets, credentials ---------------------------------------------------------------
  const status = await ctx.get('/api/auth/status');
  ctx.check(status && status.needsBootstrap !== true, 'the instance is bootstrapped', JSON.stringify(status).slice(0, 160));
  ctx.check(status?.sso?.oidc?.name === 'Northwind SSO', 'the sign-in page offers the demo identity provider', JSON.stringify(status?.sso));
  await ctx.get('/api/auth/passkeys');
  for (const q of ['northwind', 'shop', SHARED_IPS.lb, 'zzz-no-match']) await ctx.get(`/api/assets/search?q=${encodeURIComponent(q)}`);

  const credentials: any[] = (await ctx.get('/api/credentials'))?.credentials ?? [];
  ctx.check(credentials.filter((c) => c.status === 'active').length === 3, 'three active credentials', credentials.map((c) => `${c.name}:${c.status}`).join(', '));
  ctx.check(credentials.some((c) => c.authType === 'global_key'), 'one credential is a Global API Key', credentials.map((c) => c.authType).join(','));
  const egress = await ctx.get('/api/credentials/egress-ip');
  ctx.check(egress?.ipv4 === EGRESS_IP.ipv4, 'the egress address comes from the documentation range', JSON.stringify(egress).slice(0, 120));
  for (const credential of credentials.filter((c) => c.status === 'active')) {
    const verified = await ctx.send('POST', `/api/credentials/${credential.id}/verify`);
    ctx.check(verified?.verification?.valid === true, `${credential.name}: verification`, JSON.stringify(verified).slice(0, 160));
    await ctx.send('POST', `/api/credentials/${credential.id}/sync`);
  }
  const first = credentials.find((c) => c.status === 'active');
  if (first) {
    await ctx.send('PATCH', `/api/credentials/${first.id}`, { name: `${first.name} (verify)` });
    await ctx.send('PATCH', `/api/credentials/${first.id}`, { name: first.name });
  }
  ctx.check(((await ctx.get('/api/assets/zones'))?.zones ?? []).length === ctx.zones.length, 'a credential sync keeps the zone list');

  // ---- Cross-zone DNS: reverse search and bulk replace (there and back) -----------------------------------
  const shared = await ctx.get(`/api/dns/reverse-search?q=${SHARED_IPS.lb}`);
  ctx.check((shared?.zones ?? []).length >= 3, 'the shared load balancer address spans several zones', `zones ${(shared?.zones ?? []).length}`);
  await ctx.get(`/api/dns/reverse-search?q=${encodeURIComponent('cfargotunnel.com')}&mode=contains`);
  const moved = '198.51.100.25';
  const preview = await ctx.send('POST', '/api/dns/bulk-replace/preview', { find: SHARED_IPS.legacy, replace: moved, mode: 'exact' });
  ctx.check(JSON.stringify(preview ?? {}).includes(SHARED_IPS.legacy), 'bulk replace preview lists the records', JSON.stringify(preview).slice(0, 200));
  await ctx.send('POST', '/api/dns/bulk-replace/execute', { find: SHARED_IPS.legacy, replace: moved, mode: 'exact' });
  const during = await ctx.get(`/api/dns/reverse-search?q=${moved}`);
  ctx.check((during?.total ?? 0) > 0, 'bulk replace rewrites the records', JSON.stringify(during).slice(0, 160));
  await ctx.send('POST', '/api/dns/bulk-replace/execute', { find: moved, replace: SHARED_IPS.legacy, mode: 'exact' });
  const restored = await ctx.get(`/api/dns/reverse-search?q=${moved}`);
  ctx.check((restored?.total ?? 0) === 0, 'the second bulk replace restores the fixture', JSON.stringify(restored).slice(0, 160));

  // ---- Blueprints and bulk jobs -----------------------------------------------------------------------------
  const blueprints: any[] = (await ctx.get('/api/blueprints'))?.blueprints ?? [];
  ctx.check(blueprints.length === 3, 'three blueprints', blueprints.map((b) => b.name).join(', '));
  await ctx.get('/api/blueprints/targets');
  for (const blueprint of blueprints) await ctx.get(`/api/blueprints/${blueprint.id}`);
  const baseline = blueprints.find((b) => b.name === 'Baseline security');
  const zoneIds = [ctx.zone('northwind-cdn.example').cfZoneId, ctx.zone('kitelabs.example').cfZoneId];
  if (baseline) {
    const dryRun = await ctx.send('POST', `/api/blueprints/${baseline.id}/dry-run`, { zoneIds });
    ctx.check(dryRun?.summary, 'blueprint dry run summarises the plan', JSON.stringify(dryRun).slice(0, 200));
    // Applying the baseline to a zone that already has it changes nothing but runs a real job.
    const applied = await ctx.send('POST', `/api/blueprints/${baseline.id}/apply`, { zoneIds: [zoneIds[0]] }, { expect: [200, 202] });
    ctx.check(applied?.jobId, 'blueprint apply queues a job', JSON.stringify(applied).slice(0, 160));
    if (applied?.jobId) {
      let job: any = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        job = await ctx.get(`/api/bulk-jobs/${applied.jobId}`);
        const state = job?.job?.status ?? job?.status;
        if (state && !['queued', 'running'].includes(state)) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const state = job?.job?.status ?? job?.status;
      ctx.check(state && !['queued', 'running'].includes(state), 'the bulk job finishes', `status ${state}`);
    }
    const copy = await ctx.send(
      'POST',
      '/api/blueprints',
      { name: 'Verify blueprint', description: 'throwaway', items: baseline.items.slice(0, 2).map((i: any) => ({ target: i.target, value: i.value })) },
      { expect: [200, 201] }
    );
    const copyId = copy?.blueprint?.id;
    if (copyId) {
      await ctx.send('PUT', `/api/blueprints/${copyId}`, { name: 'Verify blueprint (edited)', description: 'throwaway', items: [{ target: 'setting:always_use_https', value: 'on' }] });
      await ctx.send('POST', `/api/blueprints/${copyId}/dry-run`, { zoneIds });
      await ctx.send('DELETE', `/api/blueprints/${copyId}`);
    }
    ctx.check(copyId, 'blueprint create returns an id', JSON.stringify(copy).slice(0, 160));
  }

  // ---- Rule packs: the built-in packs are listed; on the Free labs zone one pack's cache rule is applied, applied again
  // without a write and removed; a polish item is refused by plan; a throwaway pack is refused when invalid, imported
  // and deleted.
  const packs: any[] = (await ctx.get('/api/rule-packs'))?.packs ?? [];
  ctx.check(packs.filter((pack) => pack.source === 'builtin').length === 4, 'four built-in rule packs', packs.map((pack) => pack.id).join(', '));
  const labsPacks = `/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/rule-packs`;
  const wordpress = await ctx.get(`${labsPacks}/wordpress-basics/preview`);
  ctx.check(wordpress?.items?.find((item: any) => item.id === 'polish')?.blockedBy === 'plan', 'a Pro-only pack item is blocked on a Free zone', JSON.stringify(wordpress?.items?.map((item: any) => item.status)));
  const packApplied = await ctx.send('POST', `${labsPacks}/static-assets-caching/apply`, { items: ['cache-static-assets'] });
  ctx.check(packApplied?.summary && packApplied.summary.failed === 0 && packApplied.summary.skipped === 0, 'a rule pack item is applied', JSON.stringify(packApplied?.summary));
  const packAgain = await ctx.send('POST', `${labsPacks}/static-assets-caching/apply`, { items: ['cache-static-assets'] });
  ctx.check(packAgain?.summary?.unchanged === 1, 'applying a rule pack again changes nothing', JSON.stringify(packAgain?.summary));
  const packRemoved = await ctx.send('DELETE', `${labsPacks}/static-assets-caching/rules`, {});
  ctx.check(packRemoved?.removed?.length === 1, "a rule pack's rules are removed again", JSON.stringify(packRemoved).slice(0, 160));
  const verifyPack = {
    schemaVersion: 1, id: 'verify-pack', name: 'Verify pack', description: 'throwaway', author: 'verify', version: '1.0.0',
    items: [{ id: 'brotli', kind: 'setting', title: 'Brotli', explain: 'throwaway', setting: 'brotli', value: 'on' }],
  };
  await ctx.send('POST', '/api/rule-packs', { pack: { ...verifyPack, homepage: 'ftp://example.com' } }, { expect: 400 });
  const importedPack = await ctx.send('POST', '/api/rule-packs', { pack: verifyPack, replace: true }, { expect: [200, 201] });
  ctx.check(importedPack?.pack?.source === 'imported', 'a rule pack is imported', JSON.stringify(importedPack).slice(0, 160));
  await ctx.send('DELETE', '/api/rule-packs/verify-pack', undefined, { expect: 204 });

  // ---- Drift monitors -------------------------------------------------------------------------------------------
  const monitors: any[] = (await ctx.get('/api/drift/monitors'))?.monitors ?? [];
  const states = monitors.map((m) => m.lastStatus ?? 'never').sort().join(',');
  ctx.check(monitors.some((m) => m.lastStatus === 'clean') && monitors.some((m) => m.lastStatus === 'drifted'), 'one clean and one drifted monitor', states);
  for (const monitor of monitors) {
    const runs = (await ctx.get(`/api/drift/monitors/${monitor.id}/runs?limit=20`))?.runs ?? [];
    if (monitor.lastStatus === 'drifted') ctx.check(runs.length >= 2, `${monitor.name}: drift history`, `runs ${runs.length}`);
  }
  if (baseline) {
    const created = await ctx.send(
      'POST',
      '/api/drift/monitors',
      { name: 'Verify monitor', blueprintId: baseline.id, cfZoneId: ctx.zone('northwind-cdn.example').cfZoneId, intervalMinutes: 1440 },
      { expect: [200, 201] }
    );
    const monitorId = created?.monitor?.id;
    if (monitorId) {
      const run = await ctx.send('POST', `/api/drift/monitors/${monitorId}/check`);
      ctx.check(run?.run?.status, 'a manual drift check records a run', JSON.stringify(run).slice(0, 160));
      await ctx.send('PATCH', `/api/drift/monitors/${monitorId}`, { enabled: false, alertOnDrift: false, intervalMinutes: 720 });
      await ctx.get(`/api/drift/monitors/${monitorId}/runs`);
      await ctx.send('DELETE', `/api/drift/monitors/${monitorId}`);
    }
    ctx.check(monitorId, 'drift monitor create returns an id', JSON.stringify(created).slice(0, 160));
  }

  // ---- Audit log ---------------------------------------------------------------------------------------------------
  // Earlier verification runs add pages of owner activity on top: read the whole last week.
  const weekAgo = Date.now() - 7 * 86_400_000;
  const entries: any[] = [];
  for (let pageNo = 1; pageNo <= 40; pageNo++) {
    const audit = await ctx.get(`/api/audit?page=${pageNo}&pageSize=200`);
    const batch: any[] = audit?.entries ?? [];
    entries.push(...batch);
    if (batch.length < 200 || batch[batch.length - 1].createdAt < weekAgo) break;
  }
  const actors = new Set(entries.filter((e) => e.createdAt >= weekAgo).map((e) => e.actorEmail ?? 'anonymous'));
  ctx.check(actors.size >= 4, 'the last 7 days of audit come from several users', [...actors].join(', '));
  ctx.check(((await ctx.get('/api/audit?status=denied'))?.total ?? 0) > 0, 'the audit log has denied entries');
  ctx.check(((await ctx.get('/api/audit?status=error'))?.total ?? 0) > 0, 'the audit log has error entries');
  await ctx.get('/api/audit?page=2&pageSize=25');
  await ctx.get('/api/audit?action=dns&pageSize=25');
  await ctx.get('/api/audit?action=zzz-no-match');

  // ---- MCP tokens and approvals ---------------------------------------------------------------------------------------
  const tokens: any[] = (await ctx.get('/api/mcp/tokens'))?.tokens ?? [];
  ctx.check(tokens.filter((t) => !t.revokedAt).length >= 2, 'two MCP tokens', tokens.map((t) => t.name).join(', '));
  const approvals: any[] = (await ctx.get('/api/approvals'))?.approvals ?? [];
  const byStatus = (wanted: string) => approvals.filter((a) => a.status === wanted).length;
  ctx.check(byStatus('pending') >= 1, 'pending approvals exist', approvals.map((a) => a.status).join(','));
  ctx.check(byStatus('executed') >= 1 && byStatus('rejected') >= 1, 'decided approvals exist', approvals.map((a) => a.status).join(','));
  await ctx.get('/api/approvals?status=pending');
  for (const approval of approvals) await ctx.get(`/api/approvals/${approval.id}`);

  const token = await ctx.send('POST', '/api/mcp/tokens', { name: 'Verify token', maxRiskLevel: 'L0' }, { expect: [200, 201] });
  ctx.check(typeof token?.token === 'string' && token.token.startsWith('fhmcp_'), 'MCP token create returns the secret once', JSON.stringify(token).slice(0, 80));
  if (token?.token) {
    const tools = await mcp(ctx, token.token, 'tools/list', {});
    ctx.check(tools.status === 200 && (tools.body?.result?.tools ?? []).length > 5, 'MCP lists its tools', `status ${tools.status} ${JSON.stringify(tools.body).slice(0, 160)}`);
    const zones = await mcp(ctx, token.token, 'tools/call', { name: 'list_zones', arguments: {} });
    ctx.check(zones.status === 200 && zones.body?.result && !zones.body.result.isError, 'an MCP read tool answers', `status ${zones.status} ${JSON.stringify(zones.body).slice(0, 200)}`);
    // A read-only token cannot queue a write.
    const write = await mcp(ctx, token.token, 'tools/call', {
      name: 'upsert_dns_record',
      arguments: { zone_id: ctx.zone('northwind-labs.example').cfZoneId, record: { type: 'TXT', name: 'verify-mcp', content: 'nope', ttl: 300 } },
    });
    const queued = write.body?.result?.structuredContent?.status === 'pending_approval';
    ctx.check(!queued, 'a read-only MCP token cannot request a write', JSON.stringify(write.body).slice(0, 200));
    await ctx.send('DELETE', `/api/mcp/tokens/${token.id}`);
    const revoked = await mcp(ctx, token.token, 'tools/list', {});
    ctx.check(revoked.status === 401 || revoked.status === 403, 'a revoked MCP token is refused', `status ${revoked.status}`);
  }

  // Personal access tokens (the flarehub CLI): a bearer on the REST API, without the session cookie.
  const pat = await ctx.send('POST', '/api/access-tokens', { name: 'Verify CLI', expiresInDays: 1 }, { expect: 201 });
  ctx.check(typeof pat?.token === 'string' && pat.token.startsWith('fhpat_'), 'an access token is created with its secret', '');
  if (pat?.token) {
    const bearer = (method: string, path: string, body?: unknown) => fetch(`${ctx.baseUrl}${path}`, {
      method, headers: { Authorization: `Bearer ${pat.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const me = await bearer('GET', '/api/auth/me');
    ctx.check(me.status === 200 && (await me.json())?.accessToken?.id === pat.id, 'the API accepts an access token', `status ${me.status}`);
    const minted = await bearer('POST', '/api/access-tokens', { name: 'child', expiresInDays: 1 });
    ctx.check(minted.status === 403, 'an access token cannot create another', `status ${minted.status}`);
    await ctx.send('DELETE', `/api/access-tokens/${pat.id}`);
    const after = await bearer('GET', '/api/assets/zones');
    ctx.check(after.status === 401, 'a revoked access token is refused', `status ${after.status}`);
  }

  // ---- Notifications ---------------------------------------------------------------------------------------------------------
  const channels: any[] = (await ctx.get('/api/notifications/channels'))?.channels ?? [];
  ctx.check(channels.length === 3 && channels.some((c) => !c.enabled), 'three channels, one disabled', channels.map((c) => `${c.name}:${c.enabled}`).join(', '));
  await ctx.get('/api/notifications/im-bindings');
  const inbox: any[] = (await ctx.get('/api/notifications/inbox?limit=100'))?.notifications ?? [];
  ctx.check(inbox.some((n) => !n.readAt) && inbox.some((n) => n.readAt), 'the inbox has read and unread items', `${inbox.length} items, ${inbox.filter((n) => !n.readAt).length} unread`);
  await ctx.get('/api/notifications/inbox?limit=5&offset=5');
  const channel = await ctx.send(
    'POST',
    '/api/notifications/channels',
    { name: 'Verify webhook', type: 'webhook', events: ['drift.detected'], config: { webhookUrl: 'https://hooks.northwind.example/flarehub/verify' } },
    { expect: [200, 201] }
  );
  if (channel?.id) {
    const before = (await ctx.request('GET', '/__demo/stats')).body?.deliveredWebhooks ?? 0;
    await ctx.send('POST', `/api/notifications/channels/${channel.id}/test`);
    const after = (await ctx.request('GET', '/__demo/stats')).body?.deliveredWebhooks ?? 0;
    ctx.check(after === before + 1, 'a channel test is delivered to the local stub, not the network', `deliveries ${before} -> ${after}`);
    await ctx.send('PATCH', `/api/notifications/channels/${channel.id}`, { enabled: false });
    await ctx.send('DELETE', `/api/notifications/channels/${channel.id}`);
  }
  ctx.check(channel?.id, 'notification channel create returns an id', JSON.stringify(channel).slice(0, 160));

  // ---- RBAC ----------------------------------------------------------------------------------------------------------------------
  const users: any[] = (await ctx.get('/api/rbac/users'))?.users ?? [];
  const roles: any[] = (await ctx.get('/api/rbac/roles'))?.roles ?? [];
  ctx.check(users.length === 6 && users.filter((u) => u.status === 'disabled').length === 1, 'six users, one disabled', users.map((u) => `${u.email}:${u.status}`).join(', '));
  ctx.check(users.some((u) => u.email === OWNER.email && u.isOwner), 'the owner account is listed');
  ctx.check(roles.filter((r) => !r.isBuiltin).length === 1, 'one custom role', roles.map((r) => r.name).join(', '));
  const scopes = new Set(users.flatMap((u) => (u.bindings ?? []).map((b: any) => b.scopeType)));
  ctx.check(['global', 'account', 'zone'].every((s) => scopes.has(s)), 'role bindings cover global, account and zone scopes', [...scopes].join(','));
  // Representative write: edit a role (create, edit, delete a throwaway one).
  for (const stale of roles.filter((r) => /^Verify role/.test(r.name))) await ctx.request('DELETE', `/api/rbac/roles/${stale.id}`);
  const role = await ctx.send('POST', '/api/rbac/roles', { name: 'Verify role', description: 'throwaway', capabilities: ['asset:read'] }, { expect: [200, 201] });
  const roleId = role?.role?.id;
  if (roleId) {
    await ctx.send('PUT', `/api/rbac/roles/${roleId}`, { name: 'Verify role (edited)', description: 'throwaway, edited', capabilities: ['asset:read', 'dns:write', 'cache:purge'] });
    const edited = ((await ctx.get('/api/rbac/roles'))?.roles ?? []).find((r: any) => r.id === roleId);
    ctx.check(edited?.name === 'Verify role (edited)' && edited.capabilities.length === 3, 'a role edit is stored', JSON.stringify(edited).slice(0, 200));
    await ctx.send('DELETE', `/api/rbac/roles/${roleId}`);
  }
  ctx.check(roleId, 'role create returns an id', JSON.stringify(role).slice(0, 160));
  // Re-saving a user's bindings as they are must be accepted.
  const scoped = users.find((u) => (u.bindings ?? []).some((b: any) => b.scopeType === 'zone'));
  if (scoped) {
    await ctx.send('PUT', `/api/rbac/users/${scoped.id}/bindings`, {
      bindings: scoped.bindings.map((b: any) => ({ roleId: b.roleId, scopeType: b.scopeType, ...(b.scopeId ? { scopeId: b.scopeId } : {}) })),
    });
  }

  // Scoped users only see (and change) their part of the fixture.
  const signIn = async (email: string) => {
    const client = createVerifyContext(ctx.baseUrl);
    const login = await client.request('POST', '/api/auth/login', { email, password: OWNER.password });
    return { client, status: login.status };
  };
  const jordan = await signIn('jordan@northwind.example');
  const jordanAccounts = (await jordan.client.request('GET', '/api/assets/accounts')).body?.accounts ?? [];
  ctx.check(jordan.status === 200 && jordanAccounts.length === 1 && jordanAccounts[0].name === 'Northwind Trading', 'the account-scoped operator sees one account', `login ${jordan.status}, accounts ${jordanAccounts.length}`);
  const casey = await signIn('casey@aurora-studio.example');
  const caseyZones: any[] = (await casey.client.request('GET', '/api/assets/zones')).body?.zones ?? [];
  ctx.check(casey.status === 200 && caseyZones.length === 2, 'the zone-scoped viewer sees two zones', `login ${casey.status}, zones ${caseyZones.map((z) => z.name).join(',')}`);
  if (caseyZones[0]) {
    const read = await casey.client.request('GET', `/api/zones/${caseyZones[0].cfZoneId}/dns`);
    const write = await casey.client.request('POST', `/api/zones/${caseyZones[0].cfZoneId}/dns`, { type: 'TXT', name: `verify-denied.${caseyZones[0].name}`, content: 'nope', ttl: 300 });
    const foreign = await casey.client.request('GET', `/api/zones/${ctx.zone('northwind.example').cfZoneId}/dns`);
    ctx.check(read.status === 200 && write.status === 403 && foreign.status >= 400, 'a viewer can read its zones but not write or leave its scope', `read ${read.status}, write ${write.status}, foreign ${foreign.status}`);
  }
  const sam = await signIn('sam@northwind.example');
  ctx.check(sam.status >= 400, 'a disabled user cannot sign in', `login ${sam.status}`);

  // ---- Rule templates and account lists ------------------------------------------------------------------------------------------------
  const templates: any[] = (await ctx.get('/api/rules/templates'))?.templates ?? [];
  ctx.check(templates.length >= 4, 'rule templates are seeded', `got ${templates.length}`);
  for (const template of templates.slice(0, 3)) await ctx.get(`/api/rules/templates/${template.id}`);
  const exported = await ctx.get('/api/rules/templates/export');
  ctx.check(JSON.stringify(exported ?? {}).length > 200, 'rule templates export');
  if (templates[0]) await ctx.get(`/api/rules/templates/export?ids=${templates[0].id}`);
  const template = await ctx.send(
    'POST',
    '/api/rules/templates',
    {
      name: 'Verify template',
      description: 'throwaway',
      phase: 'http_request_firewall_custom',
      category: 'Security',
      tags: ['verify'],
      rule: { description: 'verify', expression: '(http.request.uri.path eq "/verify")', action: 'block' },
    },
    { expect: [200, 201] }
  );
  const templateId = template?.template?.id;
  if (templateId) {
    await ctx.send('PUT', `/api/rules/templates/${templateId}`, {
      name: 'Verify template (edited)',
      description: 'throwaway',
      phase: 'http_request_firewall_custom',
      category: 'Security',
      tags: ['verify'],
      rule: { description: 'verify', expression: '(http.request.uri.path eq "/verify-2")', action: 'managed_challenge' },
    });
    await ctx.send('DELETE', `/api/rules/templates/${templateId}`);
  }
  ctx.check(templateId, 'rule template create returns an id', JSON.stringify(template).slice(0, 160));
  // Live events: the stream opens with `ready`; the global job list answers.
  const stream = new AbortController();
  const opened = await (async () => {
    const timer = setTimeout(() => stream.abort(), 5_000);
    try {
      const res = await fetch(`${ctx.baseUrl}/api/events`, { headers: { Cookie: ctx.cookie() }, signal: stream.signal });
      if (res.status !== 200 || !res.headers.get('content-type')?.includes('text/event-stream')) return `HTTP ${res.status}`;
      const reader = res.body!.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      return new TextDecoder().decode(value);
    } catch (err) {
      return String(err);
    } finally {
      clearTimeout(timer);
      stream.abort();
    }
  })();
  ctx.check(opened.includes('event: ready'), 'the live event stream opens', opened.slice(0, 120));
  const jobList = await ctx.get('/api/bulk-jobs');
  ctx.check(Array.isArray(jobList?.jobs), 'the global bulk job list answers', JSON.stringify(jobList).slice(0, 160));
  await ctx.get('/api/bulk-jobs?status=bogus', { expect: 400 });

  // Web Analytics: every account reads; on Northwind a host site is added, gets a rule refused, and is deleted, and a
  // rule is added to and removed from the apex site.
  for (const account of ctx.accounts) {
    const rum = `/api/accounts/${account.cfAccountId}/web-analytics`;
    const overview = await ctx.get(rum);
    ctx.check(Array.isArray(overview?.sites) && Array.isArray(overview?.zones), `${account.name}: Web Analytics sites`, JSON.stringify(overview).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;
    const apex = overview.sites.find((site: any) => site.name === 'northwind.example');
    ctx.check(apex?.autoInstall && apex.rules?.length > 0 && apex.snippet?.includes('cloudflareinsights'), 'the Northwind apex has an injected Web Analytics site with rules', JSON.stringify(apex).slice(0, 160));
    const added = await ctx.send('POST', `${rum}/sites`, { kind: 'host', host: 'verify.example.org' }, { expect: 201 });
    const tag = added?.site?.siteTag;
    ctx.check(tag && added.site.autoInstall === false, 'a host Web Analytics site is added', JSON.stringify(added).slice(0, 160));
    if (tag) {
      await ctx.send('POST', `${rum}/sites/${tag}/rules`, { host: 'verify.example.org', paths: ['*'] }, { expect: 400 });
      await ctx.send('PATCH', `${rum}/sites/${tag}`, { enabled: false }, { expect: 400 });
      await ctx.send('DELETE', `${rum}/sites/${tag}`, undefined, { expect: 204 });
    }
    if (apex) {
      const rule = (await ctx.send('POST', `${rum}/sites/${apex.siteTag}/rules`, { host: 'northwind.example', paths: ['/verify/*'], inclusive: false }, { expect: 201 }))?.rule;
      ctx.check(rule?.id && rule.inclusive === false, 'a Web Analytics rule is added', JSON.stringify(rule).slice(0, 160));
      if (rule?.id) await ctx.send('DELETE', `${rum}/sites/${apex.siteTag}/rules/${rule.id}`, undefined, { expect: 204 });
    }
  }
  // Turnstile: every account lists its widgets without secrets; on Northwind a widget is created (its secret shown
  // once), edited, its secret rotated and revealed, and deleted; Enterprise-only options are refused on Aurora.
  for (const account of ctx.accounts) {
    const ts = `/api/accounts/${account.cfAccountId}/turnstile`;
    const listed = await ctx.get(ts);
    ctx.check(Array.isArray(listed?.widgets) && !JSON.stringify(listed).includes('"secret"'), `${account.name}: Turnstile widgets, without secrets`, JSON.stringify(listed).slice(0, 160));
    if (account.name === 'Aurora Studio') {
      await ctx.send('POST', `${ts}/widgets`, { name: 'verify', domains: ['aurora-studio.example'], mode: 'managed', offlabel: true }, { expect: 502 });
      continue;
    }
    if (account.name !== 'Northwind Trading') continue;
    await ctx.send('POST', `${ts}/widgets`, { name: 'verify', domains: ['not a host'], mode: 'managed' }, { expect: 400 });
    const created = await ctx.send('POST', `${ts}/widgets`, { name: 'verify widget', domains: ['verify.northwind.example'], mode: 'invisible' }, { expect: 201 });
    const sitekey = created?.widget?.sitekey;
    ctx.check(sitekey && created.secret, 'a Turnstile widget is created with its secret', JSON.stringify(created?.widget).slice(0, 160));
    if (!sitekey) continue;
    const edited = await ctx.send('PUT', `${ts}/widgets/${sitekey}`, { name: 'verify widget', domains: ['verify.northwind.example'], mode: 'managed' });
    ctx.check(edited?.widget?.mode === 'managed', 'a Turnstile widget is edited', JSON.stringify(edited).slice(0, 160));
    const rotated = await ctx.send('POST', `${ts}/widgets/${sitekey}/rotate`, { invalidateImmediately: true });
    const shown = await ctx.send('POST', `${ts}/widgets/${sitekey}/secret`);
    ctx.check(rotated?.secret && rotated.secret !== created.secret && shown?.secret === rotated.secret, 'a rotated Turnstile secret replaces the old one', '');
    await ctx.send('DELETE', `${ts}/widgets/${sitekey}`, undefined, { expect: 204 });
  }
  // Logpush (account): every account lists its jobs with redacted destinations; Kite Labs, without an Enterprise
  // zone, is refused the audit log but may push Workers trace events (created and deleted again).
  for (const account of ctx.accounts) {
    const lp = `/api/accounts/${account.cfAccountId}/logpush`;
    const listed = await ctx.get(lp);
    ctx.check(Array.isArray(listed?.jobs) && !/secret-access-key=(?!REDACTED)/.test(JSON.stringify(listed)), `${account.name}: account Logpush jobs, redacted`, JSON.stringify(listed).slice(0, 160));
    if (account.name !== 'Kite Labs') continue;
    const destination = `r2://kite-verify/traces/{DATE}?account-id=${account.cfAccountId}&access-key-id=verifykey&secret-access-key=verifysecretvalue`;
    await ctx.send('POST', `${lp}/jobs`, { dataset: 'audit_logs', destination, fields: ['ActionType', 'When'] }, { expect: 502 });
    const job = (await ctx.send('POST', `${lp}/jobs`, { dataset: 'workers_trace_events', destination, fields: ['ScriptName', 'Outcome'], enabled: false }, { expect: 201 }))?.job;
    ctx.check(job?.id && !JSON.stringify(job).includes('verifysecretvalue'), 'an account Logpush job is created, its destination redacted', JSON.stringify(job).slice(0, 160));
    if (job?.id) await ctx.send('DELETE', `${lp}/jobs/${job.id}`, undefined, { expect: 204 });
  }
  // Registrar: every account lists its registered domains; Northwind's has one expiring within a week without
  // auto-renew, paired with its zone. Auto-renew is turned on and back off there; a malformed change is refused.
  for (const account of ctx.accounts) {
    const registrar = `/api/accounts/${account.cfAccountId}/registrar`;
    const listed = await ctx.get(registrar);
    ctx.check(Array.isArray(listed?.registrations), `${account.name}: Registrar domains`, JSON.stringify(listed).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;
    const labs = listed.registrations.find((item: any) => item.domainName === 'northwind-labs.example');
    ctx.check(labs?.autoRenew === false && labs.zone?.cfZoneId, 'a Northwind domain expires soon without auto-renew', JSON.stringify(labs).slice(0, 160));
    await ctx.send('PATCH', `${registrar}/domains/northwind-labs.example`, { autoRenew: 'yes' }, { expect: 400 });
    const on = await ctx.send('PATCH', `${registrar}/domains/northwind-labs.example`, { autoRenew: true });
    ctx.check(on?.registration?.autoRenew === true && on.pending === false, 'Registrar auto-renew is turned on', JSON.stringify(on).slice(0, 160));
    await ctx.send('PATCH', `${registrar}/domains/northwind-labs.example`, { autoRenew: false });
  }
  // R2 usage, Sippy and multipart uploads: every account reads its month-to-date usage with the free tier; Northwind
  // reads Sippy on its assets bucket, enables it on its logs bucket from GCS and disables it again, and uploads a file
  // in parts (one part, which may be small as the last one) that it then deletes, and aborts a second upload twice.
  // Kite Labs (Global API Key) needs a dedicated R2 upload token first: it creates one, which makes parts available,
  // and removes it again.
  for (const account of ctx.accounts) {
    const ops = `/api/accounts/${account.cfAccountId}/r2-ops`;
    const usage = await ctx.get(`${ops}/usage`);
    ctx.check(usage?.freeTier?.classAOperations === 1_000_000 && Array.isArray(usage.buckets), `${account.name}: R2 usage with the free tier`, JSON.stringify(usage).slice(0, 160));
    const support = await ctx.get(`${ops}/multipart`);
    if (account.name === 'Kite Labs') {
      ctx.check(support?.available === false && support.reason === 'global_key_needs_token', 'a Global API Key needs an R2 upload token to upload in parts', JSON.stringify(support));
      const created = await ctx.send('POST', `${ops}/upload-token`, {}, { expect: 201 });
      ctx.check(created?.uploadToken?.permission === 'Workers R2 Storage Bucket Item Write' && !JSON.stringify(created).includes('value'), 'Kite Labs creates its R2 upload token, value kept server-side', JSON.stringify(created).slice(0, 160));
      const after = await ctx.get(`${ops}/multipart`);
      ctx.check(after?.available === true && after.via === 'upload_token', 'the upload token makes parts available', JSON.stringify(after));
      await ctx.send('DELETE', `${ops}/upload-token`);
    }
    if (account.name !== 'Northwind Trading') continue;
    ctx.check(usage.operations?.classB > 0 && usage.storage?.standard?.published?.payloadBytes > 0, 'Northwind has R2 operations and storage this month', JSON.stringify(usage.operations).slice(0, 160));
    const sippy = await ctx.get(`${ops}/buckets/northwind-assets/sippy`);
    ctx.check(sippy?.sippy?.enabled === true && sippy.sippy.source?.provider === 'aws', 'Sippy migrates northwind-assets from S3', JSON.stringify(sippy).slice(0, 160));
    await ctx.send('PUT', `${ops}/buckets/northwind-logs/sippy`, { source: { provider: 'aws', bucket: 'x', region: 'nowhere' }, destination: { mode: 'flarehub' } }, { expect: 400 });
    const enabled = await ctx.send('PUT', `${ops}/buckets/northwind-logs/sippy`, {
      source: { provider: 'gcs', bucket: 'verify-old-logs', clientEmail: 'verify@northwind.iam.gserviceaccount.com', privateKey: '-----BEGIN PRIVATE KEY-----\\nverify\\n-----END PRIVATE KEY-----' },
      destination: { mode: 'flarehub' },
    });
    ctx.check(enabled?.sippy?.enabled === true && !JSON.stringify(enabled).includes('PRIVATE'), 'Sippy is enabled from GCS without echoing the key', JSON.stringify(enabled).slice(0, 160));
    await ctx.send('DELETE', `${ops}/buckets/northwind-logs/sippy`);
    const incomplete = await ctx.get(`${ops}/buckets/northwind-backups/uploads`);
    ctx.check(incomplete?.uploads?.length >= 1, 'northwind-backups has an interrupted multipart upload', JSON.stringify(incomplete).slice(0, 160));
    const key = 'verify/multipart.bin';
    const upload = (await ctx.send('POST', `${ops}/buckets/northwind-logs/uploads`, { key, size: 64 }, { expect: 201 }))?.upload;
    if (upload?.uploadId) {
      const id = encodeURIComponent(upload.uploadId);
      const part = (await ctx.send('PUT', `${ops}/buckets/northwind-logs/uploads/${id}/parts/1?key=${encodeURIComponent(key)}`, undefined, {
        rawBody: new Uint8Array(64).fill(7), headers: { 'Content-Type': 'application/octet-stream' },
      }))?.part;
      const done = await ctx.send('POST', `${ops}/buckets/northwind-logs/uploads/${id}/complete`, { key, parts: [{ partNumber: 1, etag: part?.etag ?? '' }] });
      ctx.check(done?.completed?.parts === 1, 'a file is uploaded to R2 in parts', JSON.stringify(done).slice(0, 160));
      await ctx.send('DELETE', `/api/accounts/${account.cfAccountId}/r2/northwind-logs/objects/${encodeURIComponent(key)}`);
    }
    const second = (await ctx.send('POST', `${ops}/buckets/northwind-logs/uploads`, { key, size: 64 }, { expect: 201 }))?.upload;
    if (second?.uploadId) {
      const abort = `${ops}/buckets/northwind-logs/uploads/${encodeURIComponent(second.uploadId)}?key=${encodeURIComponent(key)}`;
      await ctx.send('DELETE', abort);
      const again = await ctx.send('DELETE', abort);
      ctx.check(again?.alreadyGone === true, 'aborting a multipart upload twice is safe', JSON.stringify(again));
    }
  }
  // Cloudflare alerts: every account reads its policies, destinations and history without webhook secrets; on
  // Northwind a webhook and a policy are created, the policy switched off and on, tested, silenced, and both deleted.
  for (const account of ctx.accounts) {
    const al = `/api/accounts/${account.cfAccountId}/alerts`;
    const overview = await ctx.get(al);
    ctx.check(Array.isArray(overview?.policies) && overview.catalogue?.length > 0 && !JSON.stringify(overview).includes('"secret"'),
      `${account.name}: Cloudflare alert policies and catalogue, without secrets`, JSON.stringify(overview).slice(0, 160));
    const history = await ctx.get(`${al}/history?range=30d`);
    ctx.check(Array.isArray(history?.entries) && typeof history.totalCount === 'number', `${account.name}: Cloudflare alert history`, JSON.stringify(history).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;
    ctx.check(overview.policies.length >= 5 && history.totalCount > 0, 'Northwind has alert policies and a month of alert history', `${overview.policies.length} / ${history.totalCount}`);
    await ctx.send('POST', `${al}/webhooks`, { name: 'verify', url: 'http://verify.northwind.example/hook' }, { expect: 400 });
    const hook = (await ctx.send('POST', `${al}/webhooks`, { name: 'verify hook', url: 'https://verify.northwind.example/hooks/cf', secret: 'verify-secret' }, { expect: 201 }))?.webhook;
    ctx.check(hook?.id && !JSON.stringify(hook).includes('verify-secret'), 'an alert webhook is created without echoing its secret', JSON.stringify(hook).slice(0, 160));
    const zone = ctx.zones.find((z) => z.name === 'northwind.example');
    const created = (await ctx.send('POST', `${al}/policies`, {
      name: 'verify policy', alertType: 'universal_ssl_event_type', filters: { zones: [zone?.cfZoneId] }, mechanisms: { email: ['verify@northwind.example'], webhooks: hook?.id ? [hook.id] : [] },
    }, { expect: 201 }))?.policy;
    ctx.check(created?.id && created.enabled === true, 'an alert policy is created', JSON.stringify(created).slice(0, 160));
    if (created?.id) {
      const off = await ctx.send('PATCH', `${al}/policies/${created.id}`, { enabled: false });
      ctx.check(off?.policy?.enabled === false, 'an alert policy is switched off', JSON.stringify(off).slice(0, 160));
      await ctx.send('PATCH', `${al}/policies/${created.id}`, { enabled: true });
      const tested = await ctx.send('POST', `${al}/policies/${created.id}/test`);
      ctx.check(tested?.destinations === 2, 'a test alert goes to both destinations', JSON.stringify(tested));
      const silenced = await ctx.send('POST', `${al}/silences`, {
        policyId: created.id, startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3_600_000).toISOString(),
      }, { expect: 201 });
      const silence = (silenced?.silences ?? []).find((s: any) => s.policyId === created.id);
      ctx.check(silence?.id, 'an alert policy is silenced for an hour', JSON.stringify(silenced).slice(0, 160));
      if (silence?.id) await ctx.send('DELETE', `${al}/silences/${silence.id}`, undefined, { expect: 204 });
      await ctx.send('DELETE', `${al}/policies/${created.id}`, undefined, { expect: 204 });
    }
    if (hook?.id) await ctx.send('DELETE', `${al}/webhooks/${hook.id}`, undefined, { expect: 204 });
  }
  // Subscriptions & usage: every account reads its subscriptions, zone plans and usage; a Free Northwind zone moves to
  // Pro and back (the cached plan follows both ways), and the Enterprise plan is refused as not self-serve.
  for (const account of ctx.accounts) {
    const bill = `/api/accounts/${account.cfAccountId}/billing`;
    const overview = await ctx.get(bill);
    ctx.check(overview?.billingReadable && overview.zones?.length === ctx.zones.filter((z) => z.cfAccountId === account.cfAccountId).length && overview.totals?.monthly > 0,
      `${account.name}: subscriptions and zone plans`, JSON.stringify(overview?.totals).slice(0, 160));
    const usage = (await ctx.get(`${bill}/usage`))?.usage;
    ctx.check(usage?.available === true && Array.isArray(usage.lines), `${account.name}: billable usage`, JSON.stringify(usage).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;
    const labs = ctx.zone('northwind-labs.example');
    const plans = (await ctx.get(`/api/zones/${labs.cfZoneId}/plan`))?.plans ?? [];
    ctx.check(plans.find((p: any) => p.current)?.planId === 'free', 'northwind-labs is on the Free plan', JSON.stringify(plans).slice(0, 160));
    await ctx.send('PUT', `/api/zones/${labs.cfZoneId}/plan`, { planId: 'pro', confirm: 'northwind.example' }, { expect: 400 });
    await ctx.send('PUT', `/api/zones/${labs.cfZoneId}/plan`, { planId: 'enterprise', confirm: labs.name }, { expect: 409 });
    const up = await ctx.send('PUT', `/api/zones/${labs.cfZoneId}/plan`, { planId: 'pro', confirm: labs.name });
    const cached = async () => ((await ctx.get('/api/assets/zones'))?.zones ?? []).find((z: any) => z.cfZoneId === labs.cfZoneId)?.planId;
    ctx.check(up?.zone?.planId === 'pro' && (await cached()) === 'pro', 'a Free zone moves to Pro', JSON.stringify(up).slice(0, 160));
    const down = await ctx.send('PUT', `/api/zones/${labs.cfZoneId}/plan`, { planId: 'free', confirm: labs.name });
    ctx.check(down?.zone?.planId === 'free' && (await cached()) === 'free', 'the zone is back on the Free plan', JSON.stringify(down).slice(0, 160));
  }
  // Cloudflare audit log: every account reads 30 days of it, its credential's entries marked as made via FlareHub;
  // on Northwind it pages, the Turnstile changes just made link to their FlareHub audit entries, bad filters are
  // refused and the view exports as CSV.
  const auditSpan = new URLSearchParams({ since: new Date(Date.now() - 30 * 86_400_000).toISOString(), before: new Date(Date.now() + 60_000).toISOString() });
  for (const account of ctx.accounts) {
    const logs = `/api/accounts/${account.cfAccountId}/audit-logs`;
    const listed = await ctx.get(`${logs}?${auditSpan}`);
    ctx.check(listed?.entries?.length > 0 && listed.identity?.known, `${account.name}: Cloudflare audit log`, JSON.stringify(listed).slice(0, 160));
    ctx.check(listed?.entries?.some((entry: any) => entry.viaFlareHub), `${account.name}: Cloudflare audit entries made via FlareHub are marked`, '');
    if (account.name !== 'Northwind Trading') continue;
    const next = listed?.cursor ? await ctx.get(`${logs}?${auditSpan}&cursor=${encodeURIComponent(listed.cursor)}`) : null;
    ctx.check(next?.entries?.length && !next.entries.some((entry: any) => listed.entries.some((seen: any) => seen.id === entry.id)), 'the Cloudflare audit log pages with a cursor', '');
    const ours = await ctx.get(`${logs}?${auditSpan}&via=flarehub&limit=20`);
    ctx.check(ours?.entries?.some((entry: any) => entry.match?.action?.startsWith('turnstile.')), 'Cloudflare audit entries link to their FlareHub audit entries', JSON.stringify(ours?.entries?.[0]).slice(0, 160));
    await ctx.get(`${logs}?${auditSpan}&actionType=login`, { expect: 400 });
    const exported = await ctx.request('GET', `${logs}/export?${auditSpan}`);
    ctx.check(exported.status === 200 && String(exported.body).includes('time,actor,actorContext'), 'the Cloudflare audit log exports as CSV', String(exported.status));
  }
  await verifyGateway(ctx);
  // Account members: every account lists the people on it; the credential's own member is marked (and protected) on
  // Aurora and Kite; on Northwind a colleague is invited limited to two zones, moved to a role, and removed again.
  for (const account of ctx.accounts) {
    const members = `/api/accounts/${account.cfAccountId}/members`;
    const listed = await ctx.get(members);
    ctx.check(Array.isArray(listed?.members) && listed.members.length > 0, `${account.name}: account members`, JSON.stringify(listed).slice(0, 160));
    const self = listed?.members?.find((member: any) => member.self);
    if (account.name !== 'Northwind Trading') {
      ctx.check(self, `${account.name}: the credential's own member is marked`, JSON.stringify(listed?.members?.map((member: any) => member.email)));
      if (self) await ctx.send('DELETE', `${members}/${self.id}`, undefined, { expect: 409 });
      continue;
    }
    const options = await ctx.get(`${members}/options`);
    const dns = options?.permissionGroups?.find((group: any) => group.name === 'Domain DNS');
    const role = options?.roles?.find((item: any) => item.name === 'Administrator Read Only');
    const zones = (options?.zones ?? []).slice(0, 2).map((zone: any) => zone.id);
    ctx.check(dns && role && zones.length === 2, 'member roles, permission groups and zones to choose from', JSON.stringify(options).slice(0, 160));
    if (!dns || !role || zones.length !== 2) continue;
    await ctx.send('POST', members, { email: 'not an email', kind: 'roles', roles: [] }, { expect: 400 });
    const invited = await ctx.send('POST', members, { email: 'verify@agency.example', kind: 'policies', policies: [{ permissionGroupIds: [dns.id], scope: 'zones', zoneIds: zones }] }, { expect: 201 });
    const id = invited?.member?.id;
    ctx.check(id && invited.member.status === 'pending' && invited.member.policies?.[0]?.resourceGroups?.[0]?.zones?.length === 2, 'a member is invited, limited to two zones', JSON.stringify(invited).slice(0, 200));
    if (!id) continue;
    await ctx.send('POST', members, { email: 'verify@agency.example', kind: 'roles', roles: [role.id] }, { expect: 502 });
    const moved = await ctx.send('PUT', `${members}/${id}`, { kind: 'roles', roles: [role.id] });
    ctx.check(moved?.member?.kind === 'roles' && moved.member.roles?.[0]?.id === role.id, 'a member is moved from a policy to a role', JSON.stringify(moved).slice(0, 160));
    await ctx.send('DELETE', `${members}/${id}`, undefined, { expect: 204 });
  }
  // Hyperdrive, Vectorize and Secrets Store.
  await verifyDevProducts(ctx);
  // Cloudflare Images and Stream.
  await verifyMedia(ctx);
  for (const account of ctx.accounts) {
    const base = `/api/accounts/${account.cfAccountId}/rules/lists`;
    const overview = await ctx.get(base);
    const lists = overview?.lists ?? [];
    const waf = `/api/accounts/${account.cfAccountId}/rules/waf`;
    const wafOverview = await ctx.get(waf);
    if (account.name !== 'Northwind Trading') {
      ctx.check(wafOverview?.available === false && wafOverview.rulesets?.length === 0, `${account.name} has no account WAF without an Enterprise zone`, JSON.stringify(wafOverview).slice(0, 160));
      continue;
    }
    ctx.check(lists.length > 0 && overview?.plan === 'enterprise', 'Northwind has account lists on an Enterprise plan', `got ${lists.length}, ${overview?.plan}`);
    const created = await ctx.send('POST', base, { name: 'verify_list', kind: 'ip', description: 'throwaway' }, { expect: [201] });
    const listId = created?.list?.id;
    ctx.check(listId, 'list create returns an id', JSON.stringify(created).slice(0, 160));
    if (!listId) continue;
    const added = await ctx.send('POST', `${base}/${listId}/items`, { items: [{ ip: '192.0.2.10', comment: 'verify' }] });
    ctx.check(added?.operation?.status === 'completed', 'list item add completes', JSON.stringify(added).slice(0, 160));
    const items = (await ctx.get(`${base}/${listId}/items`))?.items ?? [];
    ctx.check(items.length === 1 && items[0]?.ip === '192.0.2.10', 'an added list item is listed', JSON.stringify(items).slice(0, 160));
    if (items[0]) await ctx.send('DELETE', `${base}/${listId}/items`, { ids: [items[0].id] });
    await ctx.send('DELETE', `${base}/${listId}`);

    const redirects = `/api/accounts/${account.cfAccountId}/rules/redirects`;
    const before = await ctx.get(redirects);
    ctx.check(before?.limit === 50 && before?.rules?.length > 0, 'Northwind has bulk redirect rules with the Enterprise limit', JSON.stringify(before).slice(0, 160));
    const rule = (await ctx.send('POST', redirects, { list: 'campaign_vanity_urls', description: 'verify', enabled: false }, { expect: [201] }))?.rule;
    ctx.check(rule?.id && rule.enabled === false, 'bulk redirect rule create returns the rule', JSON.stringify(rule).slice(0, 160));
    if (rule?.id) {
      const toggled = (await ctx.send('PATCH', `${redirects}/${rule.id}`, { enabled: true }))?.rule;
      ctx.check(toggled?.id === rule.id && toggled.enabled, 'a toggled bulk redirect rule keeps its id', JSON.stringify(toggled).slice(0, 160));
      await ctx.send('DELETE', `${redirects}/${rule.id}`);
    }

    ctx.check(wafOverview?.available && wafOverview.rulesets?.length >= 2 && wafOverview.deployments?.length >= 1,
      'Northwind has account WAF rulesets and a deployment', JSON.stringify(wafOverview).slice(0, 160));
    const custom = (await ctx.send('POST', `${waf}/rulesets`, { name: 'verify ruleset', description: 'throwaway' }, { expect: [201] }))?.ruleset;
    ctx.check(custom?.id && custom.rules.length === 0, 'an account custom ruleset is created empty', JSON.stringify(custom).slice(0, 160));
    if (custom?.id) {
      const rules = `${waf}/rulesets/${custom.id}/rules`;
      const created = await ctx.send('POST', rules, { rule: { description: 'verify', expression: '(http.request.uri.path eq "/verify")', action: 'block' } }, { expect: [201] });
      ctx.check(created?.rule?.id && created.quota?.used === 1, 'a rule is added to the account ruleset', JSON.stringify(created).slice(0, 160));
      if (created?.rule?.id) {
        const off = await ctx.send('PATCH', `${rules}/${created.rule.id}`, { rule: { enabled: false } });
        ctx.check(off?.rule?.enabled === false, 'an account ruleset rule turns off', JSON.stringify(off).slice(0, 160));
      }
      const deployed = (await ctx.send('POST', `${waf}/deployments`, { rulesetId: custom.id, zones: ['northwind.example'] }, { expect: [201] }))?.deployment;
      ctx.check(deployed?.scope?.zones?.[0] === 'northwind.example', 'the ruleset deploys to the named Enterprise zone', JSON.stringify(deployed).slice(0, 160));
      await ctx.send('DELETE', `${waf}/rulesets/${custom.id}`, undefined, { expect: [409] });
      if (deployed?.id) await ctx.send('DELETE', `${waf}/deployments/${deployed.id}`);
      await ctx.send('DELETE', `${waf}/rulesets/${custom.id}`);
      const after = await ctx.get(waf);
      ctx.check(after?.rulesets?.length === wafOverview.rulesets.length && after.deployments.length === wafOverview.deployments.length,
        'the account WAF is back as it was', JSON.stringify(after).slice(0, 160));
    }
  }

  // ---- Cloudflare API tokens ------------------------------------------------------------------------------------------------------------
  // Every account names the credential FlareHub uses and lists its tokens without values; on Northwind a DNS-only token
  // is created (its value shown once), disabled and enabled, rolled and deleted, and FlareHub's own token stays on.
  for (const account of ctx.accounts) {
    const at = `/api/accounts/${account.cfAccountId}/api-tokens`;
    const context = await ctx.get(at);
    ctx.check(context?.credential?.authType && (context.credential.authType === 'global_key') === (context.credential.tokenId === null),
      `${account.name}: API tokens know FlareHub's own token`, JSON.stringify(context).slice(0, 160));
    const listed = await ctx.get(`${at}/account`);
    ctx.check(Array.isArray(listed?.tokens) && !/"value"|cf[au]t_[0-9a-f]{40}/.test(JSON.stringify(listed)), `${account.name}: account API tokens, without values`, JSON.stringify(listed).slice(0, 160));
    if (context?.userTokens) await ctx.get(`${at}/user`);
    else await ctx.get(`${at}/user`, { expect: 409 });
    if (account.name !== 'Northwind Trading') continue;
    const groups: any[] = (await ctx.get(`${at}/account/permission-groups`))?.groups ?? [];
    const dnsWrite = groups.find((group) => group.name === 'DNS Write');
    ctx.check(dnsWrite?.scope === 'zone', 'the permission group catalogue has DNS Write for zones', JSON.stringify(dnsWrite));
    if (!dnsWrite) continue;
    await ctx.send('POST', `${at}/account`, { name: 'verify', policies: [{ permissionGroupIds: [dnsWrite.id], resources: { kind: 'account' } }] }, { expect: 400 });
    const made = await ctx.send('POST', `${at}/account`, {
      name: 'verify DNS token', policies: [{ permissionGroupIds: [dnsWrite.id], resources: { kind: 'zones', zoneIds: [ctx.zone('northwind.example').cfZoneId] } }],
    }, { expect: 201 });
    const id = made?.token?.id;
    ctx.check(id && /^cfat_/.test(made.value ?? ''), 'a DNS-only API token is created with its value', JSON.stringify(made?.token).slice(0, 160));
    if (!id) continue;
    const off = await ctx.send('PATCH', `${at}/account/${id}`, { status: 'disabled' });
    const on = await ctx.send('PATCH', `${at}/account/${id}`, { status: 'active' });
    ctx.check(off?.token?.status === 'disabled' && on?.token?.status === 'active', 'an API token is disabled and enabled again', '');
    const rolled = await ctx.send('POST', `${at}/account/${id}/roll`);
    ctx.check(rolled?.value && rolled.value !== made.value && rolled.credential === null, 'a rolled API token gets a new value', '');
    await ctx.send('DELETE', `${at}/account/${id}`, undefined, { expect: 204 });
    if (context?.credential?.tokenId) {
      await ctx.send('PATCH', `${at}/account/${context.credential.tokenId}`, { status: 'disabled' }, { expect: 409 });
      await ctx.send('DELETE', `${at}/account/${context.credential.tokenId}`, undefined, { expect: 409 });
    }
  }

  // ---- OpenAPI explorer (offline schema) --------------------------------------------------------------------------------------------------
  const meta = await ctx.get('/api/openapi/meta');
  ctx.check((meta?.operationCount ?? 0) > 50, 'the OpenAPI index is loaded', `operations ${meta?.operationCount}`);
  const search = await ctx.get('/api/openapi/search?q=dns&limit=10');
  ctx.check((search?.results ?? []).length > 0, 'OpenAPI search finds DNS operations');
  await ctx.get('/api/openapi/search?method=GET&limit=5&offset=5');
  await ctx.get('/api/openapi/search?q=zzz-no-match');
  const operation = (search?.results ?? []).find((r: any) => r.operationId === 'dnssec-dnssec-details') ?? (search?.results ?? [])[0];
  if (operation) {
    await ctx.get(`/api/openapi/operations/${encodeURIComponent(operation.operationId)}`);
    const executed = await ctx.send('POST', '/api/openapi/execute', { operationId: 'dnssec-dnssec-details', zoneId: ctx.zone('northwind.example').cfZoneId });
    ctx.check(JSON.stringify(executed ?? {}).includes('status'), 'a read operation executes against the fake API', JSON.stringify(executed).slice(0, 200));
  }
  const synced = await ctx.send('POST', '/api/openapi/sync');
  ctx.check((synced?.operationCount ?? 0) > 50, 'schema sync works offline', JSON.stringify(synced).slice(0, 160));
  await verifyAiProducts(ctx);
  await verifyAccess(ctx);
}
