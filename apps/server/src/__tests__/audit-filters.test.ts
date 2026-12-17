import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';
import { csvField, toCsv } from '../routes/audit';

// FlareHub's own audit log: time window, actor filter, the actor list and the export, all within the caller's visibility.
const h = await demoHarness('audit-filters');
const { recordAudit } = await import('../audit/logger');
const { zoneByName } = await import('../demo/data');
const shop = zoneByName('northwind-shop.example');

const owner = await h.owner('northwind');
const scoped = await h.user('operator', { zone: shop.id });
const ownerId: string = (await owner.get('/api/auth/me')).body.user.userId;
const scopedId: string = (await scoped.get('/api/auth/me')).body.user.userId;

const now = Date.now();
const day = 86_400_000;
const seed = (at: number, entry: Parameters<typeof recordAudit>[0]) => {
  const id = crypto.randomUUID();
  h.database.sqlite.run(
    'INSERT INTO audit_logs (id, actor_user_id, actor_mcp_token_id, action, target_scope, summary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, entry.actorUserId ?? null, entry.actorMcpTokenId ?? null, entry.action, entry.targetScope, entry.summary, entry.status, at],
  );
};
seed(now - 40 * day, { actorUserId: ownerId, action: 'test.old', targetScope: 'global', summary: 'forty days ago', status: 'ok' });
seed(now - 3 * day, { actorUserId: ownerId, action: 'test.recent', targetScope: `zone:${shop.id}`, summary: '=HYPERLINK("x")', status: 'error' });
seed(now - 3600_000, { actorUserId: scopedId, action: 'test.scoped', targetScope: `zone:${shop.id}`, summary: 'by the operator, "quoted", 中文', status: 'ok' });
seed(now - 1800_000, { action: 'test.system', targetScope: 'global', summary: 'scheduled', status: 'ok' });

afterAll(() => h.cleanup());

const actions = (body: any) => body.entries.map((entry: any) => entry.action).filter((action: string) => action.startsWith('test.'));

describe('audit filters', () => {
  test('a time window keeps only entries inside it', async () => {
    const week = await owner.get(`/api/audit?from=${now - 7 * day}&pageSize=200`);
    expect(week.status).toBe(200);
    expect(actions(week.body)).toEqual(['test.system', 'test.scoped', 'test.recent']);
    const older = await owner.get(`/api/audit?to=${now - 7 * day}&pageSize=200`);
    expect(actions(older.body)).toEqual(['test.old']);
    expect((await owner.get(`/api/audit?from=${now}&to=${now - 1}`)).status).toBe(400);
    expect((await owner.get('/api/audit?from=yesterday')).status).toBe(400);
  });

  test('the actor filter takes a user, an MCP token or the system', async () => {
    expect(actions((await owner.get(`/api/audit?actor=user:${scopedId}&pageSize=200`)).body)).toEqual(['test.scoped']);
    expect(actions((await owner.get('/api/audit?actor=system&pageSize=200')).body)).toEqual(['test.system']);
    expect((await owner.get('/api/audit?actor=someone')).status).toBe(400);
  });

  test('the actor list shows who acted, within what the caller may see', async () => {
    const all = await owner.get('/api/audit/actors');
    expect(all.status).toBe(200);
    const ids = all.body.actors.map((actor: any) => actor.id);
    expect(ids).toEqual(expect.arrayContaining([`user:${ownerId}`, `user:${scopedId}`, 'system']));
    expect(all.body.actors.find((actor: any) => actor.id === `user:${scopedId}`)).toMatchObject({ kind: 'user', label: expect.stringContaining('@'), count: expect.any(Number) });
    // A zone-scoped operator sees entries on their zone and their own, never global system entries.
    const mine = await scoped.get('/api/audit/actors');
    expect(mine.body.actors.map((actor: any) => actor.id)).not.toContain('system');
    expect(actions((await scoped.get('/api/audit?pageSize=200')).body)).toEqual(['test.scoped', 'test.recent']);
    expect((await h.anonymous().get('/api/audit/actors')).status).toBe(401);
  });

  test('exports the filtered log as CSV or JSON, and audits the export', async () => {
    const csv = await owner.get(`/api/audit/export?from=${now - 7 * day}&action=test.`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.headers.get('content-disposition')).toMatch(/attachment; filename="flarehub-audit-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(csv.headers.get('x-total-count')).toBe('3');
    const lines = String(csv.body).replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('createdAt,actor,action,targetScope,summary,status,cfStatusCode,durationMs,ip,id');
    expect(lines).toHaveLength(4);
    // Formulas are neutralised; quotes and commas survive.
    expect(lines.find((line) => line.includes('test.recent'))).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines.find((line) => line.includes('test.scoped'))).toContain('"by the operator, ""quoted"", 中文"');

    const json = await owner.get('/api/audit/export?format=json&actor=system');
    expect(json.body).toMatchObject({ total: 1, truncated: false, entries: [{ action: 'test.system' }] });
    expect(h.audits('audit.export').at(-1)).toMatchObject({ status: 'ok', summary: 'Exported 1 of 1 audit entries as JSON' });

    // The scoped operator's export holds only what their list shows.
    const theirs = await scoped.get('/api/audit/export?format=json&action=test.');
    expect(theirs.body.entries.map((entry: any) => entry.action)).toEqual(['test.scoped', 'test.recent']);
    expect((await owner.get('/api/audit/export?format=xml')).status).toBe(400);
  });

  test('CSV fields', () => {
    expect(csvField(null)).toBe('');
    expect(csvField('-1+1')).toBe("'-1+1");
    expect(csvField('a\nb')).toBe('"a\nb"');
    expect(toCsv([]).startsWith('\uFEFFcreatedAt,')).toBe(true);
  });
});
