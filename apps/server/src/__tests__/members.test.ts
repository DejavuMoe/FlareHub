import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare account members against the demo's fake Cloudflare: Northwind (six members, one with a zone-scoped
// policy and one pending invitation; an account token, so FlareHub cannot tell its own member), Aurora (three
// members; a user token whose user is the owner) and Kite (only the owner; a Global API Key).
const h = await demoHarness('members');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/members`;
const zoneId = (name: string) => northwind.zones.find((zone) => zone.name === name)!.id;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin');
const accountAdmin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const invited: string[] = [];

afterAll(async () => {
  for (const id of invited) await owner.del(`${base(northwind.id)}/${id}`);
  // Resource groups made for the invitations stay on the fake account otherwise (its state outlives this file).
  const { dispatch } = await import('../demo/router');
  const cf = (method: string, path: string) => dispatch(`https://api.cloudflare.com/client/v4/accounts/${northwind.id}${path}`, {
    method, headers: { Authorization: `Bearer ${northwind.credential.secret}` },
  });
  const groups = (await (await cf('GET', '/iam/resource_groups')).json()).result as Array<{ id: string; name: string }>;
  for (const group of groups) if (group.name.startsWith('FlareHub:')) await cf('DELETE', `/iam/resource_groups/${group.id}`);
  h.cleanup();
});

describe('account members', () => {
  test('lists the people on the account with their roles or policies', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.selfKnown).toBe(false);
    const byEmail = Object.fromEntries(res.body.members.map((member: any) => [member.email, member]));
    expect(Object.keys(byEmail)).toHaveLength(6);
    expect(byEmail['riley@northwind.example']).toMatchObject({ name: 'Riley Chen', status: 'accepted', kind: 'roles', twoFactor: true, self: false });
    expect(byEmail['riley@northwind.example'].roles.map((role: any) => role.name)).toEqual(['Super Administrator - All Privileges']);
    expect(byEmail['jonas@northwind.example'].twoFactor).toBe(false);
    expect(byEmail['sam@northwind.example']).toMatchObject({ status: 'pending', name: null, userId: null });
    // The contractor's policy is limited to two zones, named from FlareHub's zone cache.
    const contractor = byEmail['dev@pixelwharf.example'];
    expect(contractor.kind).toBe('policies');
    expect(contractor.policies[0].permissionGroups.map((group: any) => group.name)).toEqual(['Domain DNS', 'Domain Cache Purge']);
    expect(contractor.policies[0].resourceGroups[0]).toMatchObject({ account: false, zones: [
      { id: zoneId('northwind-shop.example'), name: 'northwind-shop.example' }, { id: zoneId('northwind-docs.example'), name: 'northwind-docs.example' },
    ] });
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/members` });
    const detail = await viewer.get(`${base(northwind.id)}/${byEmail['priya@northwind.example'].id}`);
    expect(detail.body.member.roles.map((role: any) => role.name)).toEqual(['DNS', 'Analytics']);
    expect((await viewer.get(`${base(northwind.id)}/${'0'.repeat(32)}`)).status).toBe(404);
    // Another account's members are out of reach for an account-scoped user.
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('marks the member behind FlareHub’s own credential', async () => {
    const au = await owner.get(base(aurora.id));
    expect(au.body.selfKnown).toBe(true);
    expect(au.body.members.filter((member: any) => member.self).map((member: any) => member.email)).toEqual(['mara@aurora-studio.example']);
    const kt = await owner.get(base(kite.id));
    expect(kt.body.members).toHaveLength(1);
    expect(kt.body.members[0]).toMatchObject({ email: 'ops@kitelabs.example', self: true });
  });

  test('offers roles, permission groups and the account’s zones to choose from', async () => {
    const res = await viewer.get(`${base(northwind.id)}/options`);
    expect(res.status).toBe(200);
    expect(res.body.roles.map((role: any) => role.name)).toEqual(expect.arrayContaining(['Administrator', 'Administrator Read Only', 'DNS', 'Firewall']));
    expect(res.body.roles.find((role: any) => role.name === 'DNS').permissions.dns).toEqual({ read: true, write: true });
    const zoneLevel = res.body.permissionGroups.filter((group: any) => group.zoneLevel).map((group: any) => group.name);
    expect(zoneLevel).toContain('Domain DNS');
    expect(zoneLevel).not.toContain('Administrator');
    expect(res.body.zones.map((zone: any) => zone.name)).toContain('northwind-shop.example');
  });

  test('validates an invitation before Cloudflare sees it', async () => {
    const before = h.writes('/members').length;
    const url = base(northwind.id);
    const bad = await admin.post(url, { email: 'not an email', kind: 'roles', roles: [] });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['email', 'roles']));
    const both = await admin.post(url, { email: 'x@example.com', kind: 'roles', roles: ['a'.repeat(32)], policies: [{ permissionGroupIds: ['b'.repeat(32)] }] });
    expect(both.body.issues.map((issue: any) => issue.path)).toEqual(['policies']);
    const noGroups = await admin.post(url, { email: 'x@example.com', kind: 'policies', policies: [{ permissionGroupIds: [], zoneIds: [] }] });
    expect(noGroups.body.issues[0]).toMatchObject({ path: 'policies.0.permissionGroupIds', code: 'too_small' });
    expect((await admin.post(url, { email: 'x@example.com', kind: 'roles', roles: ['a'.repeat(32)], surprise: 1 })).status).toBe(400);
    // "Chosen zones" with none chosen never falls back to the whole account.
    const none = await admin.post(url, { email: 'x@example.com', kind: 'policies', policies: [{ permissionGroupIds: ['b'.repeat(32)], scope: 'zones', zoneIds: [] }] });
    expect(none.body.issues[0]).toMatchObject({ path: 'policies.0.zoneIds', code: 'too_small', minimum: 1 });
    // Zones must be zones of this account.
    const foreign = await admin.post(url, { email: 'x@example.com', kind: 'policies', policies: [{ permissionGroupIds: ['b'.repeat(32)], scope: 'zones', zoneIds: [aurora.zones[0]!.id] }] });
    expect(foreign.status).toBe(400);
    expect(foreign.body.issues[0].path).toBe('policies.0.zoneIds');
    expect(h.writes('/members')).toHaveLength(before);
    expect(h.writes('/iam/resource_groups')).toHaveLength(0);
  });

  test('writes need credential:manage, which an account-scoped admin does not hold', async () => {
    const roles = (await owner.get(`${base(northwind.id)}/options`)).body.roles;
    const body = { email: 'nobody@example.com', kind: 'roles', roles: [roles[0].id] };
    const before = h.writes('/members').length;
    expect((await viewer.post(base(northwind.id), body)).status).toBe(403);
    expect((await operator.post(base(northwind.id), body)).status).toBe(403);
    // An account admin may read the members, but inviting one would hand out access beyond FlareHub's own scoping.
    expect((await accountAdmin.get(base(northwind.id))).status).toBe(200);
    expect((await accountAdmin.post(base(northwind.id), body)).status).toBe(403);
    const someone = (await owner.get(base(northwind.id))).body.members[0];
    expect((await operator.del(`${base(northwind.id)}/${someone.id}`)).status).toBe(403);
    expect((await accountAdmin.del(`${base(northwind.id)}/${someone.id}`)).status).toBe(403);
    expect((await accountAdmin.put(`${base(northwind.id)}/${someone.id}`, { kind: 'roles', roles: [roles[0].id] })).status).toBe(403);
    expect(h.writes('/members')).toHaveLength(before);
  });

  test('invites a colleague with roles', async () => {
    const options = (await owner.get(`${base(northwind.id)}/options`)).body;
    const dns = options.roles.find((role: any) => role.name === 'DNS').id;
    const res = await admin.post(base(northwind.id), { email: ' Taylor@Northwind.example ', kind: 'roles', roles: [dns] });
    expect(res.status).toBe(201);
    expect(res.body.member).toMatchObject({ email: 'taylor@northwind.example', status: 'pending', kind: 'roles', roles: [{ id: dns, name: 'DNS' }] });
    invited.push(res.body.member.id);
    expect(h.writes('/members').at(-1)).toMatchObject({ method: 'POST', body: { email: 'taylor@northwind.example', roles: [{ id: dns }] } });
    expect(h.audits('members.invite').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(h.audits('members.invite').at(-1)!.summary).toContain('taylor@northwind.example');
    expect(h.audits('members.invite').at(-1)!.summary).toContain('roles DNS');
    // Cloudflare refuses a second invitation for the same person.
    const again = await admin.post(base(northwind.id), { email: 'taylor@northwind.example', kind: 'roles', roles: [dns] });
    expect(again.status).toBe(502);
    expect(again.body.cfErrors[0].code).toBe(1206);
    expect(h.audits('members.invite').at(-1)).toMatchObject({ status: 'error' });
  });

  test('invites a colleague limited to two zones', async () => {
    const options = (await owner.get(`${base(northwind.id)}/options`)).body;
    const groupId = (name: string) => options.permissionGroups.find((group: any) => group.name === name).id;
    const zones = [zoneId('northwind-cdn.example'), zoneId('northwind-labs.example')];
    const res = await admin.post(base(northwind.id), {
      email: 'casey@agency.example', kind: 'policies', policies: [{ permissionGroupIds: [groupId('Domain DNS'), groupId('Domain Analytics')], scope: 'zones', zoneIds: zones }],
    });
    expect(res.status).toBe(201);
    invited.push(res.body.member.id);
    const policy = res.body.member.policies[0];
    expect(policy).toMatchObject({ access: 'allow' });
    expect(policy.resourceGroups[0].zones.map((zone: any) => zone.name)).toEqual(['northwind-cdn.example', 'northwind-labs.example']);
    // A resource group covering exactly those zones is created first, then referenced by the policy.
    const created = h.writes('/iam/resource_groups').at(-1)!;
    expect(created).toMatchObject({
      method: 'POST',
      body: { scope: { key: `com.cloudflare.api.account.${northwind.id}`, objects: zones.map((id) => ({ key: `com.cloudflare.api.account.zone.${id}` })) } },
    });
    expect(h.writes('/members').at(-1)!.body.policies[0].resource_groups).toEqual([{ id: policy.resourceGroups[0].id }]);
    expect(h.audits('members.invite').at(-1)!.summary).toContain('allow Domain DNS, Domain Analytics on northwind-cdn.example, northwind-labs.example');

    // The same zones again reuse that group; the shop and docs zones reuse the seeded one.
    const groupWrites = h.writes('/iam/resource_groups').length;
    const reuse = await admin.post(base(northwind.id), {
      email: 'drew@agency.example', kind: 'policies', policies: [{ permissionGroupIds: [groupId('Domain DNS')], scope: 'zones', zoneIds: [zoneId('northwind-docs.example'), zoneId('northwind-shop.example')] }],
    });
    expect(reuse.status).toBe(201);
    invited.push(reuse.body.member.id);
    expect(h.writes('/iam/resource_groups')).toHaveLength(groupWrites);

    // An account-wide permission group cannot be limited to zones: Cloudflare refuses, and the group made for it goes.
    const refused = await admin.post(base(northwind.id), {
      email: 'erin@agency.example', kind: 'policies', policies: [{ permissionGroupIds: [groupId('Billing')], scope: 'zones', zoneIds: [zoneId('northwind.example')] }],
    });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('cannot be limited to zones');
    expect(h.writes('/iam/resource_groups').slice(-2).map((call) => call.method)).toEqual(['POST', 'DELETE']);
  });

  test('changes a member’s access, from roles to a zone policy', async () => {
    const id = invited[0]!;
    const options = (await owner.get(`${base(northwind.id)}/options`)).body;
    const readOnly = options.permissionGroups.find((group: any) => group.name === 'Domain Administrator Read Only').id;
    expect((await operator.put(`${base(northwind.id)}/${id}`, { kind: 'roles', roles: [options.roles[0].id] })).status).toBe(403);
    const res = await admin.put(`${base(northwind.id)}/${id}`, { kind: 'policies', policies: [{ permissionGroupIds: [readOnly], zoneIds: [] }] });
    expect(res.status).toBe(200);
    expect(res.body.member).toMatchObject({ kind: 'policies', roles: [] });
    expect(res.body.member.policies[0].resourceGroups[0]).toMatchObject({ account: true });
    expect(h.writes('/members').at(-1)).toMatchObject({ method: 'PUT' });
    expect(h.audits('members.update').at(-1)!.summary).toContain('the whole account');
  });

  test('refuses to change or remove the credential’s own member', async () => {
    const self = (await owner.get(base(aurora.id))).body.members.find((member: any) => member.self);
    const before = h.writes('/members').length;
    const options = (await owner.get(`${base(aurora.id)}/options`)).body;
    const changed = await owner.put(`${base(aurora.id)}/${self.id}`, { kind: 'roles', roles: [options.roles.find((role: any) => role.name === 'Analytics').id] });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('self_member');
    expect((await owner.del(`${base(aurora.id)}/${self.id}`)).status).toBe(409);
    expect(h.writes('/members')).toHaveLength(before);
  });

  test('Cloudflare keeps the last Super Administrator', async () => {
    const riley = (await owner.get(base(northwind.id))).body.members.find((member: any) => member.email === 'riley@northwind.example');
    const res = await admin.del(`${base(northwind.id)}/${riley.id}`);
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('Super Administrator');
    expect(h.audits('members.remove').at(-1)).toMatchObject({ status: 'error' });
  });

  test('removes a member and withdraws an invitation', async () => {
    const id = invited.pop()!;
    expect((await viewer.del(`${base(northwind.id)}/${id}`)).status).toBe(403);
    expect((await admin.del(`${base(northwind.id)}/${id}`)).status).toBe(204);
    expect(h.audits('members.remove').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('members.remove').at(-1)!.summary).toContain('Withdrew the invitation of drew@agency.example');
    expect((await admin.del(`${base(northwind.id)}/${id}`)).status).toBe(404);
  });
});
