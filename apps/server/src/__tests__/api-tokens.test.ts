import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare API tokens against the demo's fake Cloudflare: Northwind is reached with an account token (no user),
// Aurora with a user token, Kite with a Global API Key. Each credential's own token is in the list it belongs to.
const h = await demoHarness('api-tokens');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const northwindSecret = northwind.credential.secret;
const base = (accountId: string) => `/api/accounts/${accountId}/api-tokens`;
const zoneId = (name: string) => [...northwind.zones, ...aurora.zones].find((zone) => zone.name === name)!.id;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin');
const operator = await h.user('operator');
const accountAdmin = await h.user('admin', { account: northwind.id });
const created: Array<{ accountId: string; owner: 'account' | 'user'; id: string }> = [];

afterAll(async () => {
  for (const token of created) await owner.del(`${base(token.accountId)}/${token.owner}/${token.id}`);
  // Rolling Northwind's own token changed the demo credential's secret; later test files sign in with it.
  northwind.credential.secret = northwindSecret;
  h.cleanup();
});

const values = (body: unknown) => JSON.stringify(body).match(/cf[au]t_[0-9a-f]{40}|"value"/g) ?? [];
const DNS_WRITE = '4755a26eedb94da69e1066d98aa820be';
const ZONE_READ = 'c8fed203ed3043cba015a93ad1616f1f';
const ACCOUNT_SETTINGS_READ = 'c1fde68c7bcc44588cbb6ddbc16d6480';
const USER_DETAILS_READ = '8acbe5bb0d54464ab867149d7f7cf8ac';

describe('API tokens', () => {
  test('tells which credential, and which token, FlareHub reaches each account with', async () => {
    const nw = await owner.get(base(northwind.id));
    expect(nw.status).toBe(200);
    expect(nw.body).toMatchObject({ credential: { authType: 'account_token', tokenId: northwind.credential.tokenId, tokenOwner: 'account', name: northwind.credential.name }, userTokens: false });
    expect((await owner.get(base(aurora.id))).body).toMatchObject({ credential: { authType: 'user_token', tokenId: aurora.credential.tokenId, tokenOwner: 'user' }, userTokens: true });
    // A Global API Key is no token.
    expect((await owner.get(base(kite.id))).body).toMatchObject({ credential: { authType: 'global_key', tokenId: null, tokenOwner: null }, userTokens: true });
  });

  test('lists tokens without their values, with readable policies', async () => {
    const res = await admin.get(`${base(northwind.id)}/account`);
    expect(res.status).toBe(200);
    expect(res.body.tokens.map((token: any) => token.name)).toEqual([
      'CI deploy (office network only)', 'Grafana analytics (read-only)', 'Storefront DNS editor', 'FlareHub — Northwind Trading', 'Legacy deploy bot',
    ]);
    expect(values(res.body)).toEqual([]);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/tokens` });
    expect(h.calls.at(-1)!.search).toContain('include_expired=true');
    const byName = (name: string) => res.body.tokens.find((token: any) => token.name === name);
    expect(byName('Storefront DNS editor').policies).toEqual([{
      id: expect.any(String), effect: 'allow', permissionGroups: [{ id: DNS_WRITE, name: 'DNS Write' }, { id: ZONE_READ, name: 'Zone Read' }],
      resources: [{ kind: 'zone', id: zoneId('northwind.example'), name: 'northwind.example' }, { kind: 'zone', id: zoneId('northwind-shop.example'), name: 'northwind-shop.example' }],
    }]);
    expect(byName('FlareHub — Northwind Trading').policies[1].resources).toEqual([{ kind: 'accountZones', accountId: northwind.id, name: 'Northwind Trading' }]);
    expect(byName('Grafana analytics (read-only)').expiresOn).toBeTruthy();
    expect(byName('Legacy deploy bot').status).toBe('disabled');
    expect(byName('CI deploy (office network only)')).toMatchObject({ ipIn: ['203.0.113.0/24', '2001:db8:4e57::/48'], ipNotIn: ['203.0.113.66/32'], hint: expect.stringMatching(/^cfat…[0-9a-f]{4}$/) });

    // An account token has no user behind it: no user tokens, and Cloudflare is not asked.
    const before = h.calls.length;
    const none = await admin.get(`${base(northwind.id)}/user`);
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('no_user');
    expect(h.calls).toHaveLength(before);

    const auroraUser = await admin.get(`${base(aurora.id)}/user`);
    expect(auroraUser.body.tokens.map((token: any) => token.name)).toEqual(['Terraform (laptop)', 'FlareHub — Aurora Studio']);
    expect(auroraUser.body.tokens[1].policies[0].resources[0]).toMatchObject({ kind: 'user' });
    expect(auroraUser.body.tokens[0].policies[0].resources).toEqual([{ kind: 'allZones' }]);
    expect((await admin.get(`${base(kite.id)}/account`)).body.tokens).toEqual([]);
    expect((await admin.get(`${base(kite.id)}/user`)).body.tokens[0].policies[0].resources).toEqual([{ kind: 'allAccounts' }]);
  });

  test('only credential managers see tokens', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    expect((await operator.get(`${base(northwind.id)}/account`)).status).toBe(403);
    expect((await operator.get(base(northwind.id))).status).toBe(403);
    // credential:manage is global-only: an admin of one account does not hold it.
    expect((await accountAdmin.get(`${base(northwind.id)}/account`)).status).toBe(403);
    expect((await admin.get(`${base(northwind.id)}/team`)).status).toBe(404);
  });

  test('lists permission groups by scope; account tokens cannot hold user permissions', async () => {
    const account = await admin.get(`${base(northwind.id)}/account/permission-groups`);
    expect(account.status).toBe(200);
    const find = (groups: any[], name: string) => groups.find((group) => group.name === name);
    expect(find(account.body.groups, 'DNS Write')).toEqual({ id: DNS_WRITE, name: 'DNS Write', scope: 'zone', category: 'dns_and_zones', selectable: true });
    expect(find(account.body.groups, 'Account Settings Read')).toMatchObject({ scope: 'account' });
    expect(find(account.body.groups, 'Workers R2 Storage Bucket Item Write')).toMatchObject({ scope: 'other' });
    expect(find(account.body.groups, 'Billing Write')).toMatchObject({ selectable: false });
    expect(find(account.body.groups, 'API Tokens Write')).toBeUndefined();
    const user = await admin.get(`${base(aurora.id)}/user/permission-groups`);
    expect(find(user.body.groups, 'API Tokens Write')).toMatchObject({ scope: 'user' });
  });

  test('validates a token before Cloudflare sees it', async () => {
    const before = h.writes('/tokens').length;
    const url = `${base(northwind.id)}/account`;
    const dns = { name: 'DNS', policies: [{ permissionGroupIds: [DNS_WRITE], resources: { kind: 'allZones' } }] };
    expect((await operator.post(url, dns)).status).toBe(403);
    const bad = await admin.post(url, { name: '', policies: [], ipIn: ['not an ip'], expiresOn: '2020-01-01T00:00:00Z' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'policies', 'ipIn.0', 'expiresOn']));
    expect(bad.body.issues.find((issue: any) => issue.path === 'expiresOn').params.key).toBe('tokenExpiry');
    expect((await admin.post(url, { ...dns, surprise: 1 })).status).toBe(400);
    expect((await admin.post(url, { ...dns, policies: [{ permissionGroupIds: [DNS_WRITE], resources: { kind: 'zones', zoneIds: ['nope'] } }] })).status).toBe(400);

    // Permissions that do not fit the resources, zones of another account, user permissions on an account token.
    const misfit = await admin.post(url, { name: 'x', policies: [
      { permissionGroupIds: [DNS_WRITE], resources: { kind: 'account' } },
      { permissionGroupIds: [ZONE_READ], resources: { kind: 'zones', zoneIds: [zoneId('aurora-studio.example')] } },
      { permissionGroupIds: [ACCOUNT_SETTINGS_READ], resources: { kind: 'user' } },
      { permissionGroupIds: ['0'.repeat(32)], resources: { kind: 'account' } },
    ] });
    expect(misfit.status).toBe(400);
    expect(misfit.body.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'policies.0.permissionGroupIds', params: { key: 'tokenScope' } }),
      expect.objectContaining({ path: 'policies.1.resources.zoneIds.0' }),
      expect.objectContaining({ path: 'policies.2.resources', params: { key: 'tokenScope' } }),
      expect.objectContaining({ path: 'policies.3.permissionGroupIds' }),
    ]));
    expect(h.writes('/tokens')).toHaveLength(before);
  });

  let dnsToken: { id: string; value: string };

  test('creates a DNS-only token and shows its value once', async () => {
    const res = await admin.post(`${base(northwind.id)}/account`, {
      name: 'Storefront DNS (FlareHub)', expiresOn: new Date(Date.now() + 30 * 86_400_000).toISOString(), ipIn: ['198.51.100.7', '2001:db8::/32'],
      policies: [{ permissionGroupIds: [DNS_WRITE], resources: { kind: 'zones', zoneIds: [zoneId('northwind.example'), zoneId('northwind-shop.example')] } }],
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.value).toMatch(/^cfat_[0-9a-f]{40}$/);
    expect(res.body.token).toMatchObject({ name: 'Storefront DNS (FlareHub)', status: 'active', ipIn: ['198.51.100.7/32', '2001:db8::/32'] });
    expect(res.body.token.policies[0].resources.map((resource: any) => resource.name)).toEqual(['northwind.example', 'northwind-shop.example']);
    dnsToken = { id: res.body.token.id, value: res.body.value };
    created.push({ accountId: northwind.id, owner: 'account', id: dnsToken.id });
    expect(h.writes('/tokens').at(-1)).toMatchObject({
      method: 'POST', path: `/accounts/${northwind.id}/tokens`,
      body: {
        name: 'Storefront DNS (FlareHub)', condition: { request_ip: { in: ['198.51.100.7/32', '2001:db8::/32'] } },
        policies: [{ effect: 'allow', permission_groups: [{ id: DNS_WRITE }], resources: {
          [`com.cloudflare.api.account.zone.${zoneId('northwind.example')}`]: '*', [`com.cloudflare.api.account.zone.${zoneId('northwind-shop.example')}`]: '*',
        } }],
      },
    });
    const audit = h.audits('api_token.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(audit.summary).toContain('DNS Write on zones northwind.example, northwind-shop.example');
    expect(audit.summary).not.toContain(dnsToken.value);
    const listed = await admin.get(`${base(northwind.id)}/account`);
    expect(listed.body.tokens[0].name).toBe('Storefront DNS (FlareHub)');
    expect(values(listed.body)).toEqual([]);
  });

  test('creates a user token scoped to the user and the account', async () => {
    const res = await admin.post(`${base(aurora.id)}/user`, { name: 'Profile reader', policies: [
      { permissionGroupIds: [USER_DETAILS_READ], resources: { kind: 'user' } },
      { permissionGroupIds: [ACCOUNT_SETTINGS_READ], resources: { kind: 'account' } },
    ] });
    expect(res.status).toBe(201);
    expect(res.body.value).toMatch(/^cfut_/);
    created.push({ accountId: aurora.id, owner: 'user', id: res.body.token.id });
    expect(h.writes('/user/tokens').at(-1)!.body.policies.map((policy: any) => Object.keys(policy.resources)[0]))
      .toEqual([expect.stringMatching(/^com\.cloudflare\.api\.user\.[0-9a-f]{32}$/), `com.cloudflare.api.account.${aurora.id}`]);
  });

  test('Cloudflare refusing the credential is said plainly', async () => {
    h.override('GET', /\/tokens$/, () => h.cfError(403, 9109, 'Unauthorized to access requested resource'), { once: true });
    const refused = await admin.get(`${base(northwind.id)}/account`);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'cf_token_refused', cfStatus: 403 });
    expect(refused.body.error).toContain('Account API Tokens');
    h.override('POST', /\/tokens$/, () => h.cfError(403, 9109, 'Unauthorized to access requested resource'), { once: true });
    const write = await admin.post(`${base(northwind.id)}/account`, { name: 'x', policies: [{ permissionGroupIds: [DNS_WRITE], resources: { kind: 'allZones' } }] });
    expect(write.status).toBe(403);
    expect(h.audits('api_token.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('disables and enables a token, keeping its policies; FlareHub\'s own token stays on', async () => {
    const url = `${base(northwind.id)}/account/${dnsToken.id}`;
    expect((await operator.patch(url, { status: 'disabled' })).status).toBe(403);
    expect((await admin.patch(url, { status: 'expired' })).status).toBe(400);
    const off = await admin.patch(url, { status: 'disabled' });
    expect(off.status).toBe(200);
    expect(off.body.token.status).toBe('disabled');
    expect(h.writes('/tokens').at(-1)).toMatchObject({
      method: 'PUT', body: { status: 'disabled', name: 'Storefront DNS (FlareHub)', condition: { request_ip: { in: ['198.51.100.7/32', '2001:db8::/32'] } },
        policies: [{ id: expect.any(String), permission_groups: [{ id: DNS_WRITE }] }] },
    });
    expect(h.audits('api_token.status').at(-1)!.summary).toBe("Disabled account API token 'Storefront DNS (FlareHub)'");
    expect((await admin.patch(url, { status: 'active' })).body.token.status).toBe('active');

    const before = h.writes('/tokens').length;
    const own = await admin.patch(`${base(northwind.id)}/account/${northwind.credential.tokenId}`, { status: 'disabled' });
    expect(own.status).toBe(409);
    expect(own.body.code).toBe('token_in_use');
    expect(h.writes('/tokens')).toHaveLength(before);
  });

  test('rolls a token: a new value, shown once; FlareHub\'s own token names the credential to update', async () => {
    const rolled = await admin.post(`${base(northwind.id)}/account/${dnsToken.id}/roll`);
    expect(rolled.status).toBe(200);
    expect(rolled.headers.get('cache-control')).toBe('no-store');
    expect(rolled.body.value).toMatch(/^cfat_/);
    expect(rolled.body.value).not.toBe(dnsToken.value);
    expect(rolled.body.credential).toBeNull();
    expect(h.writes('/value').at(-1)).toMatchObject({ method: 'PUT', path: `/accounts/${northwind.id}/tokens/${dnsToken.id}/value` });
    // The old value stops working at once.
    const stale = await owner.post('/api/credentials', { name: 'stale', authType: 'account_token', secret: dnsToken.value, accountIdHint: northwind.id });
    expect(stale.status).toBe(400);
    dnsToken.value = rolled.body.value;

    const credentialId = (await owner.get(base(northwind.id))).body.credential.id;
    const own = await admin.post(`${base(northwind.id)}/account/${northwind.credential.tokenId}/roll`);
    expect(own.status).toBe(200);
    expect(own.body.credential).toEqual({ id: credentialId, name: northwind.credential.name });
    expect(h.audits('api_token.roll').at(-1)!.summary).toContain(`used by FlareHub credential '${northwind.credential.name}'`);
    // The credential still holds the old value until the page stores the new one through the vault.
    const updated = await owner.patch(`/api/credentials/${credentialId}`, { secret: own.body.value });
    expect(updated.status).toBe(200);
    expect(updated.body.credential.status).toBe('active');
    expect((await owner.get(base(northwind.id))).body.credential.tokenId).toBe(northwind.credential.tokenId);
  });

  test('deletes a token; FlareHub\'s own token only when its name is typed', async () => {
    const own = `${base(northwind.id)}/account/${northwind.credential.tokenId}`;
    const before = h.writes('/tokens').length;
    expect((await admin.del(own)).status).toBe(409);
    expect((await admin.del(`${own}?confirm=FlareHub`)).body.code).toBe('token_in_use');
    expect(h.writes('/tokens')).toHaveLength(before);

    const extra = await admin.post(`${base(northwind.id)}/account`, { name: 'Short-lived', policies: [{ permissionGroupIds: [ZONE_READ], resources: { kind: 'allZones' } }] });
    const url = `${base(northwind.id)}/account/${extra.body.token.id}`;
    expect((await operator.del(url)).status).toBe(403);
    expect((await admin.del(url)).status).toBe(204);
    expect(h.audits('api_token.delete').at(-1)).toMatchObject({ status: 'ok', summary: "Deleted account API token 'Short-lived'" });
    expect((await admin.del(url)).status).toBe(404);
  });

  test('a DNS-only token stored through the vault does not take over from the credential connected first', async () => {
    const before = (await owner.get(base(northwind.id))).body.credential;
    const stored = await owner.post('/api/credentials', { name: 'Storefront DNS (FlareHub)', authType: 'account_token', secret: dnsToken.value, accountIdHint: northwind.id });
    expect(stored.status).toBe(201);
    expect(stored.body.credential).toMatchObject({ authType: 'account_token', status: 'active', accountIdHint: northwind.id });
    expect(stored.body.verification).toMatchObject({ valid: true, tokenId: dnsToken.id });
    // FlareHub keeps reaching Northwind through the credential connected first, so token management still works.
    const context = await owner.get(base(northwind.id));
    expect(context.body.credential.id).toBe(before.id);
    expect(context.body.credential.id).not.toBe(stored.body.credential.id);
    expect((await owner.get(`${base(northwind.id)}/account`)).status).toBe(200);
    expect((await owner.del(`/api/credentials/${stored.body.credential.id}`)).status).toBe(200);
    expect((await owner.get(`${base(northwind.id)}/account`)).status).toBe(200);
  });
});
