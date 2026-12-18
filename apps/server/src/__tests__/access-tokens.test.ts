import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Personal access tokens: `Authorization: Bearer fhpat_…` on the REST API, as the CLI uses it.
const h = await demoHarness('access-tokens');
const { zoneByName } = await import('../demo/data');
const zone = zoneByName('northwind.example');

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: zone.id });

afterAll(() => h.cleanup());

const bearer = (token: string) => {
  const client = h.anonymous();
  const send = (method: string, path: string, body?: unknown) => client.request(method, path, body, { authorization: `Bearer ${token}` });
  return {
    get: (path: string) => send('GET', path),
    post: (path: string, body: unknown = {}) => send('POST', path, body),
    patch: (path: string, body: unknown = {}) => send('PATCH', path, body),
    del: (path: string) => send('DELETE', path),
  };
};

async function mint(client: typeof owner, name: string, expiresInDays: number | null = 30) {
  const res = await client.post('/api/access-tokens', { name, expiresInDays });
  expect(res.status).toBe(201);
  return res.body as { id: string; token: string; tokenPrefix: string; expiresAt: number | null };
}

describe('personal access tokens', () => {
  test('are created once, listed without their secret and audited', async () => {
    const res = await owner.post('/api/access-tokens', { name: 'laptop CLI', expiresInDays: 30 });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.token).toMatch(/^fhpat_[A-Za-z0-9_-]{43}$/);
    expect(res.body.tokenPrefix).toBe(res.body.token.slice(0, 12));
    expect(res.body.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const list = await owner.get('/api/access-tokens');
    expect(list.body.tokens.map((token: any) => token.name)).toContain('laptop CLI');
    expect(JSON.stringify(list.body)).not.toContain(res.body.token);
    expect(JSON.stringify(list.body)).not.toContain('tokenHash');
    // Only the hash is stored.
    const stored = h.database.sqlite.query<{ token_hash: string }, [string]>('SELECT token_hash FROM personal_access_tokens WHERE id = ?').get(res.body.id);
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.audits('auth.access_token.create').at(-1)?.summary).toContain('"laptop CLI"');
    expect(h.audits('auth.access_token.create').at(-1)?.summary).not.toContain(res.body.token);
    // Another user sees only their own.
    expect((await viewer.get('/api/access-tokens')).body.tokens).toEqual([]);
  });

  test('validate their input', async () => {
    expect((await owner.post('/api/access-tokens', { name: '', expiresInDays: 30 })).status).toBe(400);
    expect((await owner.post('/api/access-tokens', { name: 'x', expiresInDays: 0 })).status).toBe(400);
    expect((await owner.post('/api/access-tokens', { name: 'x', scopes: ['admin'] })).status).toBe(400);
    expect((await h.anonymous().post('/api/access-tokens', { name: 'x' })).status).toBe(401);
    const forever = await mint(owner, 'no expiry', null);
    expect(forever.expiresAt).toBeNull();
  });

  test('authenticate the REST API as their user', async () => {
    const { token, id } = await mint(owner, 'whoami');
    const me = await bearer(token).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner@harness.test');
    expect(me.body.accessToken).toMatchObject({ id, name: 'whoami' });
    expect((await bearer(token).get('/api/assets/zones')).body.zones.map((z: any) => z.name)).toContain('northwind.example');
    const used = h.database.sqlite.query<{ last_used_at: number | null }, [string]>('SELECT last_used_at FROM personal_access_tokens WHERE id = ?').get(id);
    expect(used?.last_used_at).toBeGreaterThan(0);
    // A cookie session has no token to report.
    expect((await owner.get('/api/auth/me')).body.accessToken).toBeUndefined();
  });

  test('refuse unknown, malformed, revoked and expired tokens', async () => {
    const unknown = await bearer(`fhpat_${'A'.repeat(43)}`).get('/api/auth/me');
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe('token_invalid');
    expect(unknown.headers.get('www-authenticate')).toBe('Bearer');
    expect((await bearer('fhpat_short').get('/api/assets/zones')).status).toBe(401);
    // An MCP token is not a REST token.
    expect((await bearer(`fhmcp_${'A'.repeat(43)}`).get('/api/assets/zones')).status).toBe(401);

    const expiring = await mint(owner, 'expiring');
    h.database.sqlite.run('UPDATE personal_access_tokens SET expires_at = ? WHERE id = ?', [Date.now() - 1, expiring.id]);
    expect((await bearer(expiring.token).get('/api/auth/me')).status).toBe(401);
    expect((await owner.get('/api/access-tokens')).body.tokens.map((token: any) => token.id)).not.toContain(expiring.id);
  });

  test('cannot mint tokens or change sign-in factors', async () => {
    const { token } = await mint(owner, 'restricted');
    const api = bearer(token);
    const again = await api.post('/api/access-tokens', { name: 'child', expiresInDays: 1 });
    expect(again.status).toBe(403);
    expect(again.body.code).toBe('session_required');
    expect((await api.post('/api/mcp/tokens', { name: 'agent' })).status).toBe(403);
    expect((await api.post('/api/auth/password', { currentPassword: 'harness-password-1', newPassword: 'another-password-2' })).status).toBe(403);
    expect((await api.post('/api/auth/totp/setup')).status).toBe(403);
    expect((await api.post('/api/auth/passkey/register/options')).status).toBe(403);
    // Reading stays open.
    expect((await api.get('/api/mcp/tokens')).status).toBe(200);
  });

  test('revoke themselves, but no other token', async () => {
    const first = await mint(owner, 'first');
    const second = await mint(owner, 'second');
    const other = await bearer(first.token).del(`/api/access-tokens/${second.id}`);
    expect(other.status).toBe(403);
    expect((await bearer(second.token).get('/api/auth/me')).status).toBe(200);

    expect((await bearer(first.token).del(`/api/access-tokens/${first.id}`)).status).toBe(200);
    expect((await bearer(first.token).get('/api/auth/me')).status).toBe(401);
    expect(h.audits('auth.access_token.revoke').at(-1)?.summary).toContain('"first"');
    // From the browser, any of one's own.
    expect((await owner.del(`/api/access-tokens/${second.id}`)).status).toBe(200);
    expect((await owner.del(`/api/access-tokens/${second.id}`)).status).toBe(404);
    expect((await viewer.del(`/api/access-tokens/${first.id}`)).status).toBe(404);
  });

  test("carry the user's live role, and stop with a disabled user", async () => {
    const { token } = await mint(viewer, 'viewer script');
    const api = bearer(token);
    expect((await api.get(`/api/zones/${zone.id}/dns`)).status).toBe(200);
    const before = h.writes('/dns_records').length;
    expect((await api.post(`/api/zones/${zone.id}/dns`, { type: 'A', name: 'cli', content: '192.0.2.10' })).status).toBe(403);
    expect(h.writes('/dns_records')).toHaveLength(before);

    const viewerId = (await viewer.get('/api/auth/me')).body.user.userId;
    expect((await owner.patch(`/api/rbac/users/${viewerId}/status`, { status: 'disabled' })).status).toBe(200);
    expect((await api.get('/api/auth/me')).status).toBe(401);
  });

  test('are named in the audit log of what they did', async () => {
    const { token, id } = await mint(owner, 'audit trail');
    const created = await bearer(token).post(`/api/zones/${zone.id}/dns`, { type: 'TXT', name: 'pat-audit', content: 'via token' });
    expect(created.status).toBe(201);
    const row = h.database.sqlite.query<{ actor_access_token_id: string | null }, []>(
      "SELECT actor_access_token_id FROM audit_logs WHERE action = 'dns.create' ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
    expect(row?.actor_access_token_id).toBe(id);
    const page = await owner.get('/api/audit?action=dns.create');
    expect(page.body.entries[0]).toMatchObject({ actorEmail: 'owner@harness.test', actorAccessTokenId: id, actorAccessTokenName: 'audit trail' });
    // The browser's own writes name no token.
    const removed = await owner.del(`/api/zones/${zone.id}/dns/${created.body.record.id}`);
    expect(removed.status).toBe(200);
    expect((await owner.get('/api/audit?action=dns.delete')).body.entries[0].actorAccessTokenId).toBeNull();
  });

  test('a password change revokes every token of that user, and only theirs', async () => {
    const changer = await h.user('admin', { zone: zone.id });
    const pat = await mint(changer, 'before the change');
    const mcp = await changer.post('/api/mcp/tokens', { name: 'agent before the change' });
    expect(mcp.status).toBe(201);
    const bystander = await mint(owner, 'someone else');

    const changed = await changer.post('/api/auth/password', { currentPassword: 'harness-password-1', newPassword: 'another-password-2' });
    expect(changed.status).toBe(200);
    expect(changed.body).toEqual({ ok: true, revokedAccessTokens: 1, revokedMcpTokens: 1 });
    expect((await bearer(pat.token).get('/api/auth/me')).status).toBe(401);
    const mcpList = (await changer.get('/api/mcp/tokens')).body.tokens;
    expect(mcpList.find((token: any) => token.id === mcp.body.id).revokedAt).toEqual(expect.any(Number));
    // The session that changed the password goes on, and other users keep their tokens.
    expect((await changer.get('/api/auth/me')).status).toBe(200);
    expect((await bearer(bystander.token).get('/api/auth/me')).status).toBe(200);
    expect(h.audits('auth.password_change').at(-1)!.summary).toContain('1 access token(s) and 1 MCP token(s) revoked');
  });
});
