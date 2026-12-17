import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Minting and revoking MCP tokens through the REST API: both leave an audit row that names the token, never its secret.
const h = await demoHarness('mcp-tokens');
const owner = await h.owner('northwind');
const viewer = await h.user('viewer', 'global');

afterAll(() => h.cleanup());

describe('MCP tokens', () => {
  test('creating one is audited with its policy and without its secret', async () => {
    const res = await owner.post('/api/mcp/tokens', { name: 'ops agent', maxRiskLevel: 'L0' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const row = h.audits('mcp.token.create').at(-1);
    expect(row?.summary).toContain('"ops agent"');
    expect(row?.summary).toContain('risk L0');
    expect(row?.summary).toContain(res.body.tokenPrefix);
    expect(row?.summary).not.toContain(res.body.token);
    expect(row?.status).toBe('ok');
  });

  test('revoking one is audited; revoking it again, or someone else revoking it, is a 404 with no row', async () => {
    const created = await owner.post('/api/mcp/tokens', { name: 'short-lived agent', maxRiskLevel: 'L0' });
    const before = h.audits('mcp.token.revoke').length;
    expect((await viewer.del(`/api/mcp/tokens/${created.body.id}`)).status).toBe(404);
    expect((await owner.del(`/api/mcp/tokens/${created.body.id}`)).status).toBe(204);
    expect((await owner.del(`/api/mcp/tokens/${created.body.id}`)).status).toBe(404);
    const rows = h.audits('mcp.token.revoke');
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)?.summary).toContain('"short-lived agent"');
  });
});
