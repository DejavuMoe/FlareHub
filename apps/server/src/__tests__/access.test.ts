import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Zero Trust Access against the demo's fake Cloudflare: Northwind (an organization with seven apps, four reusable
// policies, three groups, three service tokens and three identity providers), Kite (no Zero Trust organization).
const h = await demoHarness('access');
const { accountByKey } = await import('../demo/data');
const { resetAccessState } = await import('../demo/fake-access');
const northwind = accountByKey('northwind');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/access`;
const nw = base(northwind.id);

const owner = await h.owner('northwind', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });

afterAll(() => {
  resetAccessState();
  h.cleanup();
});

/** Secret values the fake seeds or mints: GitHub / Azure client secrets, SCIM secrets, 64-hex service token secrets. */
const leaks = (body: unknown) => {
  const text = JSON.stringify(body);
  return [/ghsecret_/, /azsecret_/, /scim_[0-9a-f]{24}/, /"client_?[sS]ecret"/, /[0-9a-f]{64}(?![0-9a-f])/].filter((pattern) => pattern.test(text)).map(String);
};

describe('Access organization', () => {
  test('shows the team domain; an account without Zero Trust is explained, not an error', async () => {
    expect((await h.anonymous().get(nw)).status).toBe(401);
    const res = await viewer.get(nw);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, organization: { authDomain: 'northwind.cloudflareaccess.com', name: 'Northwind Trading', loginDesign: { backgroundColor: '#0b1f3a' } } });
    const none = await owner.get(base(kite.id));
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ available: false, reason: 'no_organization' });
    expect(none.body.message).toContain('Zero Trust organization');
    // Other Access calls on such an account pass Cloudflare's refusal through.
    expect((await owner.get(`${base(kite.id)}/apps`)).status).toBe(502);
    // Another account is out of reach for an account-scoped user.
    expect((await viewer.get(base(kite.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('edits the login page, keeping the other settings', async () => {
    const body = { name: 'Northwind', loginDesign: { backgroundColor: '#112233', textColor: '#fff', headerText: 'Welcome', footerText: '' } };
    expect((await operator.request('PUT', `${nw}/organization`, body)).status).toBe(403);
    const bad = await admin.request('PUT', `${nw}/organization`, { ...body, loginDesign: { backgroundColor: 'blue' } });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0]).toMatchObject({ path: 'loginDesign.backgroundColor', format: 'hexColor' });
    const res = await admin.request('PUT', `${nw}/organization`, body);
    expect(res.status).toBe(200);
    expect(res.body.organization).toMatchObject({ name: 'Northwind', loginDesign: { backgroundColor: '#112233', textColor: '#fff', headerText: 'Welcome', footerText: null } });
    expect(h.writes('/access/organizations').at(-1)).toMatchObject({
      method: 'PUT', body: { name: 'Northwind', auth_domain: 'northwind.cloudflareaccess.com', session_duration: '24h', login_design: { background_color: '#112233', header_text: 'Welcome' } },
    });
    expect(h.writes('/access/organizations').at(-1)!.body.login_design.footer_text).toBeUndefined();
    expect(h.audits('access.organization.update').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
  });
});

describe('Access applications', () => {
  let created = '';

  test('lists apps of every type with their policies in precedence order', async () => {
    const res = await viewer.get(`${nw}/apps`);
    expect(res.status).toBe(200);
    const apps = res.body.apps as any[];
    expect(apps.map((app) => app.type).sort()).toEqual(['app_launcher', 'bookmark', 'saas', 'self_hosted', 'self_hosted', 'ssh', 'warp']);
    const admin = apps.find((app) => app.name === 'Admin console');
    expect(admin).toMatchObject({
      destinations: ['admin.northwind.example', 'northwind-shop.example/admin'], otherDestinations: 1, sessionDuration: '8h', autoRedirectToIdentity: true,
      cors: { allowedOrigins: ['https://northwind.example'], allowedMethods: ['GET', 'POST'], allowCredentials: true, maxAge: 600 },
    });
    expect(admin.policies.map((policy: any) => [policy.name, policy.precedence, policy.reusable])).toEqual([['Block embargoed countries', 1, true], ['Employees', 2, true]]);
    const bastion = apps.find((app) => app.type === 'ssh');
    expect(bastion.policies[0]).toMatchObject({ name: 'On-call engineers', reusable: false });
    expect(bastion.policies[0].groups).toHaveLength(1);
    expect(apps.find((app) => app.type === 'saas').saas).toMatchObject({ authType: 'saml', spEntityId: 'https://hr.example.com/saml/northwind' });
    expect(apps.find((app) => app.type === 'bookmark')).toMatchObject({ domain: 'https://status.northwind.example', destinations: [] });
  });

  test('validates apps before Cloudflare sees them', async () => {
    const before = h.writes('/access/apps').length;
    const url = `${nw}/apps`;
    const good = { type: 'self_hosted', name: 'Wiki', destinations: ['wiki.northwind.example'] };
    expect((await operator.post(url, good)).status).toBe(403);
    const bad = await admin.post(url, { type: 'self_hosted', name: '', destinations: ['not a host'], sessionDuration: 'a day', autoRedirectToIdentity: true, allowedIdps: [] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'destinations.0', 'sessionDuration', 'allowedIdps']));
    expect(bad.body.issues.find((issue: any) => issue.path === 'sessionDuration')).toMatchObject({ code: 'invalid_format', format: 'accessDuration' });
    expect((await admin.post(url, { ...good, policies: ['a', 'a'] })).body.issues[0]).toMatchObject({ path: 'policies.1', params: { key: 'duplicate' } });
    // SaaS apps are not created here.
    expect((await admin.post(url, { type: 'saas', name: 'x' })).status).toBe(400);
    expect(h.writes('/access/apps')).toHaveLength(before);
  });

  test('creates a self-hosted app with reusable policies attached', async () => {
    const policies = (await viewer.get(`${nw}/policies`)).body.policies as any[];
    const employees = policies.find((policy) => policy.name === 'Employees').id;
    const embargo = policies.find((policy) => policy.name === 'Block embargoed countries').id;
    const idps = (await viewer.get(`${nw}/identity-providers`)).body.identityProviders as any[];
    const github = idps.find((idp) => idp.type === 'github').id;
    const res = await admin.post(`${nw}/apps`, {
      type: 'self_hosted', name: 'Wiki', destinations: ['Wiki.Northwind.example', 'northwind.example/wiki'], sessionDuration: '12h',
      allowedIdps: [github], autoRedirectToIdentity: true, appLauncherVisible: false, policies: [embargo, employees],
      cors: { allowedOrigins: ['https://northwind.example'], allowedMethods: ['GET'], allowCredentials: true, maxAge: 300 },
    });
    expect(res.status).toBe(201);
    created = res.body.app.id;
    expect(res.body.app).toMatchObject({ name: 'Wiki', domain: 'wiki.northwind.example', destinations: ['wiki.northwind.example', 'northwind.example/wiki'], appLauncherVisible: false });
    expect(res.body.app.policies.map((policy: any) => policy.id)).toEqual([embargo, employees]);
    expect(h.writes('/access/apps').at(-1)).toMatchObject({
      method: 'POST',
      body: {
        type: 'self_hosted', domain: 'wiki.northwind.example', destinations: [{ type: 'public', uri: 'wiki.northwind.example' }, { type: 'public', uri: 'northwind.example/wiki' }],
        session_duration: '12h', allowed_idps: [github], auto_redirect_to_identity: true, policies: [{ id: embargo, precedence: 1 }, { id: employees, precedence: 2 }],
        cors_headers: { allowed_origins: ['https://northwind.example'], allowed_methods: ['GET'], allow_credentials: true, max_age: 300 },
      },
    });
    expect(h.audits('access.app.create').at(-1)!.summary).toContain('Wiki (self_hosted) for wiki.northwind.example');
    // The reusable policy now counts the app.
    const after = (await viewer.get(`${nw}/policies`)).body.policies.find((policy: any) => policy.id === employees);
    expect(after.appCount).toBe(policies.find((policy) => policy.id === employees).appCount + 1);
  });

  test('reorders policies and edits an app, keeping what FlareHub does not edit', async () => {
    const current = (await viewer.get(`${nw}/apps`)).body.apps.find((app: any) => app.name === 'Admin console');
    const reversed = [...current.policies].reverse().map((policy: any) => policy.id);
    expect((await operator.request('PUT', `${nw}/apps/${current.id}/policies`, { policies: reversed })).status).toBe(403);
    const reordered = await admin.request('PUT', `${nw}/apps/${current.id}/policies`, { policies: reversed });
    expect(reordered.status).toBe(200);
    expect(reordered.body.app.policies.map((policy: any) => policy.name)).toEqual(['Employees', 'Block embargoed countries']);
    const sent = h.writes(`/access/apps/${current.id}`).at(-1)!;
    expect(sent.body).toMatchObject({ same_site_cookie_attribute: 'lax', http_only_cookie_attribute: true, cors_headers: { max_age: 600 } });
    expect(sent.body.destinations).toContainEqual({ type: 'private', cidr: '10.20.0.0/16', port_range: '443' });
    expect(sent.body.id).toBeUndefined();
    expect(h.audits('access.app.policies').at(-1)!.summary).toContain('Employees > Block embargoed countries');

    const edited = await admin.request('PUT', `${nw}/apps/${current.id}`, {
      type: 'self_hosted', name: 'Admin console', destinations: ['admin.northwind.example'], sessionDuration: '4h', allowedIdps: current.allowedIdps,
      autoRedirectToIdentity: true, policies: reversed, cors: null,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.app).toMatchObject({ destinations: ['admin.northwind.example'], otherDestinations: 1, sessionDuration: '4h', cors: null });
    const put = h.writes(`/access/apps/${current.id}`).at(-1)!.body;
    expect(put.cors_headers).toBeUndefined();
    expect(put.same_site_cookie_attribute).toBe('lax');
    // The type is fixed.
    expect((await admin.request('PUT', `${nw}/apps/${current.id}`, { type: 'bookmark', name: 'x', domain: 'https://x.example' })).status).toBe(400);
  });

  test('a SaaS app keeps its SAML setup when its sign-in settings change', async () => {
    const saas = (await viewer.get(`${nw}/apps`)).body.apps.find((app: any) => app.type === 'saas');
    const res = await admin.request('PUT', `${nw}/apps/${saas.id}`, {
      type: 'saas', name: 'Northwind HR', allowedIdps: [], autoRedirectToIdentity: false, policies: saas.policies.map((policy: any) => policy.id),
    });
    expect(res.status).toBe(200);
    expect(res.body.app.saas).toMatchObject({ authType: 'saml', consumerServiceUrl: 'https://hr.example.com/saml/acs' });
    expect(h.writes(`/access/apps/${saas.id}`).at(-1)!.body.saas_app.sp_entity_id).toBe('https://hr.example.com/saml/northwind');
  });

  test('creates, edits and deletes a bookmark', async () => {
    const res = await admin.post(`${nw}/apps`, { type: 'bookmark', name: 'Handbook', domain: 'https://handbook.northwind.example' });
    expect(res.status).toBe(201);
    expect(res.body.app).toMatchObject({ type: 'bookmark', domain: 'https://handbook.northwind.example', appLauncherVisible: true });
    const edited = await admin.request('PUT', `${nw}/apps/${res.body.app.id}`, { type: 'bookmark', name: 'Handbook', domain: 'https://handbook.northwind.example/v2', appLauncherVisible: false });
    expect(edited.body.app).toMatchObject({ domain: 'https://handbook.northwind.example/v2', appLauncherVisible: false });
    expect((await viewer.del(`${nw}/apps/${res.body.app.id}`)).status).toBe(403);
    expect((await admin.del(`${nw}/apps/${res.body.app.id}`)).status).toBe(204);
    expect(h.audits('access.app.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.del(`${nw}/apps/${res.body.app.id}`)).status).toBe(404);
    expect((await admin.del(`${nw}/apps/${created}`)).status).toBe(204);
  });
});

describe('Access policies and groups', () => {
  test('lists reusable policies and groups with their rules', async () => {
    const policies = (await viewer.get(`${nw}/policies`)).body.policies as any[];
    expect(policies.map((policy) => policy.name)).toEqual(['Employees', 'Engineering only', 'Machine access', 'Block embargoed countries']);
    expect(policies[0]).toMatchObject({ decision: 'allow', include: [{ type: 'emailDomain', domain: 'northwind.example' }], exclude: [{ type: 'group' }] });
    expect(policies[2]).toMatchObject({ decision: 'non_identity', include: [{ type: 'serviceToken' }, { type: 'serviceToken' }] });
    const groups = (await viewer.get(`${nw}/groups`)).body.groups as any[];
    expect(groups.map((group) => group.name)).toEqual(['Engineering', 'Contractors', 'Office networks']);
    expect(groups[0].include[0]).toMatchObject({ type: 'githubOrganization', name: 'northwind-trading', team: 'engineering' });
    expect(groups[2].include).toEqual([{ type: 'ip', ip: '203.0.113.0/24' }, { type: 'ip', ip: '2001:db8:1200::/48' }]);
  });

  test('validates rules before Cloudflare sees them', async () => {
    const before = h.writes('/access/policies').length;
    const bad = await admin.post(`${nw}/policies`, {
      name: 'x', decision: 'allow', include: [{ type: 'email', email: 'not-an-email' }, { type: 'ip', ip: '10.0.0.0/33' }, { type: 'country', countryCode: 'XYZ' }],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(['include.0.email', 'include.1.ip', 'include.2.countryCode']);
    expect((await admin.post(`${nw}/policies`, { name: 'x', decision: 'allow', include: [] })).body.issues[0]).toMatchObject({ path: 'include', code: 'too_small' });
    const service = await admin.post(`${nw}/policies`, { name: 'x', decision: 'non_identity', include: [{ type: 'email', email: 'a@b.example' }] });
    expect(service.body.issues[0]).toMatchObject({ path: 'include.0', params: { key: 'notOffered' } });
    expect((await operator.post(`${nw}/policies`, { name: 'x', decision: 'allow', include: [{ type: 'everyone' }] })).status).toBe(403);
    expect(h.writes('/access/policies')).toHaveLength(before);
  });

  test('creates, edits and deletes a policy and a group; Cloudflare refuses deleting one in use', async () => {
    const group = await admin.post(`${nw}/groups`, {
      name: 'SRE', include: [{ type: 'email', email: 'Ops@Northwind.example' }, { type: 'ip', ip: '198.51.100.7' }], require: [{ type: 'country', countryCode: 'us' }],
    });
    expect(group.status).toBe(201);
    expect(h.writes('/access/groups').at(-1)!.body).toEqual({
      name: 'SRE', include: [{ email: { email: 'ops@northwind.example' } }, { ip: { ip: '198.51.100.7/32' } }], exclude: [], require: [{ geo: { country_code: 'US' } }],
    });
    const groupId = group.body.group.id;
    const policy = await admin.post(`${nw}/policies`, {
      name: 'SRE break-glass', decision: 'allow', include: [{ type: 'group', id: groupId }], sessionDuration: '1h',
      purposeJustificationRequired: true, purposeJustificationPrompt: 'Ticket number?',
    });
    expect(policy.status).toBe(201);
    expect(policy.body.policy).toMatchObject({ sessionDuration: '1h', purposeJustificationRequired: true, purposeJustificationPrompt: 'Ticket number?', appCount: 0 });
    const policyId = policy.body.policy.id;
    expect(h.audits('access.policy.create').at(-1)!.summary).toBe('Created Access policy SRE break-glass (allow, 1 rules)');

    // The group is in use by the policy: Cloudflare refuses to delete it.
    const refused = await admin.del(`${nw}/groups/${groupId}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('referenced');
    expect(h.audits('access.group.delete').at(-1)).toMatchObject({ status: 'error' });

    const edited = await admin.request('PUT', `${nw}/policies/${policyId}`, { name: 'SRE break-glass', decision: 'deny', include: [{ type: 'everyone' }] });
    expect(edited.body.policy).toMatchObject({ decision: 'deny', include: [{ type: 'everyone' }], sessionDuration: null, purposeJustificationRequired: false });
    const renamed = await admin.request('PUT', `${nw}/groups/${groupId}`, { name: 'Site reliability', include: [{ type: 'everyone' }] });
    expect(renamed.body.group).toMatchObject({ name: 'Site reliability', include: [{ type: 'everyone' }], require: [] });

    // A policy attached to an app cannot go.
    const employees = (await viewer.get(`${nw}/policies`)).body.policies.find((item: any) => item.name === 'Employees');
    expect((await admin.del(`${nw}/policies/${employees.id}`)).status).toBe(502);
    expect((await viewer.del(`${nw}/policies/${policyId}`)).status).toBe(403);
    expect((await admin.del(`${nw}/policies/${policyId}`)).status).toBe(204);
    expect((await admin.del(`${nw}/groups/${groupId}`)).status).toBe(204);
    expect(h.audits('access.group.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

describe('Access service tokens', () => {
  test('lists tokens without secrets, flagging expiry', async () => {
    const res = await viewer.get(`${nw}/service-tokens`);
    expect(res.status).toBe(200);
    const tokens = res.body.tokens as any[];
    expect(tokens.map((token) => token.name)).toEqual(['CI deploy', 'Uptime probe', 'Legacy backup job']);
    expect(tokens[0].clientId).toMatch(/\.access$/);
    expect(Date.parse(tokens[1].expiresAt) - Date.now()).toBeLessThan(11 * 86_400_000);
    expect(Date.parse(tokens[2].expiresAt)).toBeLessThan(Date.now());
    expect(leaks(res.body)).toEqual([]);
  });

  test('creates a token and shows its secret once; rotates and refreshes it; deletes it', async () => {
    expect((await operator.post(`${nw}/service-tokens`, { name: 'x' })).status).toBe(403);
    expect((await admin.post(`${nw}/service-tokens`, { name: 'x', duration: 'a year' })).body.issues[0]).toMatchObject({ path: 'duration', format: 'accessDuration' });
    const created = await admin.post(`${nw}/service-tokens`, { name: 'Deploy bot', duration: '720h' });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    expect(created.body.clientSecret).toMatch(/^[0-9a-f]{64}$/);
    const id = created.body.token.id;
    expect(h.audits('access.token.create').at(-1)!.summary).not.toContain(created.body.clientSecret);
    expect(leaks((await viewer.get(`${nw}/service-tokens`)).body)).toEqual([]);

    const rotated = await admin.post(`${nw}/service-tokens/${id}/rotate`, { graceHours: 24 });
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get('cache-control')).toBe('no-store');
    expect(rotated.body.clientSecret).not.toBe(created.body.clientSecret);
    const sent = h.writes(`/service_tokens/${id}/rotate`).at(-1)!.body;
    expect(Date.parse(sent.previous_client_secret_expires_at) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(h.audits('access.token.rotate').at(-1)!.summary).toContain('valid for 24 h');
    await admin.post(`${nw}/service-tokens/${id}/rotate`, {});
    expect(h.writes(`/service_tokens/${id}/rotate`).at(-1)!.body).toEqual({});
    expect(h.audits('access.token.rotate').at(-1)!.summary).toContain('revoked now');

    const expired = (await viewer.get(`${nw}/service-tokens`)).body.tokens.find((token: any) => token.name === 'Legacy backup job');
    const refreshed = await admin.post(`${nw}/service-tokens/${expired.id}/refresh`);
    expect(refreshed.status).toBe(200);
    expect(Date.parse(refreshed.body.token.expiresAt)).toBeGreaterThan(Date.now() + 300 * 86_400_000);
    expect(leaks(refreshed.body)).toEqual([]);

    const renamed = await admin.request('PUT', `${nw}/service-tokens/${id}`, { name: 'Deploy robot' });
    expect(renamed.body.token.name).toBe('Deploy robot');
    expect((await viewer.del(`${nw}/service-tokens/${id}`)).status).toBe(403);
    expect((await admin.del(`${nw}/service-tokens/${id}`)).status).toBe(204);
    expect(h.audits('access.token.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

describe('Access identity providers', () => {
  test('lists providers without their client or SCIM secrets', async () => {
    const res = await viewer.get(`${nw}/identity-providers`);
    expect(res.status).toBe(200);
    const idps = res.body.identityProviders as any[];
    expect(idps.map((idp) => idp.type)).toEqual(['onetimepin', 'github', 'azureAD']);
    expect(idps[2]).toMatchObject({ hasClientSecret: true, scimEnabled: true, config: { supportGroups: true } });
    expect(idps[2].config.directoryId).toBeTruthy();
    expect(leaks(res.body)).toEqual([]);
  });

  test('adds, edits and deletes an OIDC provider; the secret is write-only', async () => {
    const url = `${nw}/identity-providers`;
    const oidc = { type: 'oidc', name: 'Keycloak', clientId: 'flarehub', authUrl: 'https://sso.northwind.example/auth', tokenUrl: 'https://sso.northwind.example/token', certsUrl: 'https://sso.northwind.example/certs', scopes: ['openid', 'email'] };
    expect((await operator.post(url, { ...oidc, clientSecret: 's3cret-value' })).status).toBe(403);
    const missing = await admin.post(url, { ...oidc, authUrl: 'http://insecure.example' });
    expect(missing.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['authUrl', 'clientSecret']));
    const created = await admin.post(url, { ...oidc, clientSecret: 's3cret-value', pkceEnabled: true });
    expect(created.status).toBe(201);
    expect(created.body.identityProvider).toMatchObject({ type: 'oidc', hasClientSecret: true, config: { clientId: 'flarehub', pkceEnabled: true, scopes: ['openid', 'email'] } });
    expect(JSON.stringify(created.body)).not.toContain('s3cret-value');
    const id = created.body.identityProvider.id;
    expect(h.writes('/access/identity_providers').at(-1)!.body.config).toMatchObject({ client_secret: 's3cret-value', auth_url: 'https://sso.northwind.example/auth' });
    expect(h.audits('access.idp.create').at(-1)!.summary).not.toContain('s3cret');

    // Edited without a new secret: the stored one goes back unchanged.
    const edited = await admin.request('PUT', `${url}/${id}`, { ...oidc, name: 'Keycloak SSO' });
    expect(edited.status).toBe(200);
    expect(edited.body.identityProvider.name).toBe('Keycloak SSO');
    expect(h.writes(`/identity_providers/${id}`).at(-1)!.body.config.client_secret).toBe('s3cret-value');
    expect(JSON.stringify(edited.body)).not.toContain('s3cret-value');
    await admin.request('PUT', `${url}/${id}`, { ...oidc, clientSecret: 'n3w-secret' });
    expect(h.writes(`/identity_providers/${id}`).at(-1)!.body.config.client_secret).toBe('n3w-secret');
    expect(h.audits('access.idp.update').at(-1)!.summary).toContain('new client secret');
    expect((await admin.request('PUT', `${url}/${id}`, { type: 'github', name: 'x', clientId: 'y' })).status).toBe(400);

    expect((await admin.del(`${url}/${id}`)).status).toBe(204);
    expect(h.audits('access.idp.delete').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('editing Azure AD keeps its SCIM settings and its secret', async () => {
    const azure = (await viewer.get(`${nw}/identity-providers`)).body.identityProviders.find((idp: any) => idp.type === 'azureAD');
    const res = await admin.request('PUT', `${nw}/identity-providers/${azure.id}`, {
      type: 'azureAD', name: 'Azure AD', clientId: azure.config.clientId, directoryId: azure.config.directoryId, supportGroups: false,
    });
    expect(res.status).toBe(200);
    expect(res.body.identityProvider).toMatchObject({ name: 'Azure AD', scimEnabled: true, config: { supportGroups: false } });
    const sent = h.writes(`/identity_providers/${azure.id}`).at(-1)!.body;
    expect(sent.config.client_secret).toMatch(/^azsecret_/);
    expect(sent.scim_config).toMatchObject({ enabled: true, user_deprovision: true });
    expect(sent.scim_config.secret).toBeUndefined();
    expect(leaks(res.body)).toEqual([]);
  });
});
