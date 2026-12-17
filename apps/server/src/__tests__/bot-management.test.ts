import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Bot protection against the demo's fake Cloudflare: Northwind's Free labs zone (Bot Fight Mode, with a Super Bot
// Fight Mode setting left over from its Pro days), its Pro CDN zone (Super Bot Fight Mode for Pro), the Business shop
// (Super Bot Fight Mode for Business) and northwind.example (Bot Management).
const h = await demoHarness('bots');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const free = zoneByName('northwind-labs.example');
const pro = zoneByName('northwind-cdn.example');
const biz = zoneByName('northwind-shop.example');
const ent = zoneByName('northwind.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/bots`;
const botWrites = () => h.writes('/bot_management');

/** The fake's own bot configuration of a zone, read past FlareHub (not recorded in `h.calls`). */
async function upstream(zoneId: string, method = 'GET', body?: unknown): Promise<Record<string, any>> {
  const res = await dispatch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/bot_management`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await res.json()) as { result: Record<string, any> }).result;
}
/** What Cloudflare reports but does not accept back. */
const writable = ({ using_latest_model: _latest, stale_zone_configuration: _stale, ...rest }: Record<string, any>) => rest;

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: pro.id });
const original = new Map<string, Record<string, any>>();
for (const zone of [free, pro, biz, ent]) original.set(zone.id, await upstream(zone.id));

afterAll(async () => {
  // The fake is shared by every test file of the run: put the configurations back.
  for (const [zoneId, state] of original) await upstream(zoneId, 'PUT', writable(state));
  h.cleanup();
});

describe('bot protection', () => {
  test('reads each zone\'s product with only its settings, and what an earlier plan left active', async () => {
    const labs = await owner.get(base(free.id));
    expect(labs.status).toBe(200);
    expect(labs.body).toMatchObject({
      zone: { plan: 'free' }, variant: 'fight_mode', usingLatestModel: true, stale: original.get(free.id)!.stale_zone_configuration,
    });
    expect(labs.body.stale).toEqual({ sbfm_definitely_automated: expect.any(String) });
    // Everything Cloudflare reports except the read-only fields.
    expect(labs.body.settings).toEqual(writable(original.get(free.id)!));
    expect(labs.body.settings).toHaveProperty('fight_mode');

    const cdn = await owner.get(base(pro.id));
    expect(cdn.body).toMatchObject({
      variant: 'sbfm_pro', stale: null, settings: { sbfm_definitely_automated: original.get(pro.id)!.sbfm_definitely_automated },
    });
    expect(cdn.body.settings).not.toHaveProperty('sbfm_likely_automated');
    expect((await owner.get(base(biz.id))).body).toMatchObject({
      variant: 'sbfm_biz', settings: { sbfm_likely_automated: original.get(biz.id)!.sbfm_likely_automated },
    });
    const bm = await owner.get(base(ent.id));
    expect(bm.body).toMatchObject({ variant: 'enterprise', settings: { auto_update_model: true, ai_agents: original.get(ent.id)!.ai_agents } });
    expect(bm.body.settings).not.toHaveProperty('fight_mode');
    expect(bm.body.settings).not.toHaveProperty('sbfm_definitely_automated');
  });

  test('a change goes through a snapshot-tracked PUT of the whole configuration; the same values change nothing', async () => {
    const before = original.get(pro.id)!;
    expect(before).toMatchObject({ sbfm_definitely_automated: 'managed_challenge', ai_bots_protection: 'block' });
    const mark = botWrites().length;
    const res = await owner.patch(base(pro.id), { sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ changed: true, overview: { settings: { sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' } } });
    const [put] = botWrites().slice(mark);
    expect(put).toMatchObject({ method: 'PUT', path: `/zones/${pro.id}/bot_management` });
    // Read-only fields stay out; the settings not changed are sent as they were.
    expect(put!.body).toEqual({ ...writable(before), sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' });
    expect(await upstream(pro.id)).toMatchObject({ sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' });
    expect(h.audits('bots.update')).toEqual([expect.objectContaining({
      status: 'ok', summary: expect.stringContaining('Update bot protection: sbfm_definitely_automated managed_challenge → block; ai_bots_protection block → disabled'),
    })]);
    const again = await owner.patch(base(pro.id), { sbfm_definitely_automated: 'block' });
    expect(again.body).toMatchObject({ changed: false, snapshotId: null });
    expect(botWrites()).toHaveLength(mark + 1);
  });

  test('settings of another product are refused before Cloudflare', async () => {
    const mark = botWrites().length;
    for (const [zone, body] of [
      [pro, { fight_mode: false }],
      [pro, { sbfm_likely_automated: 'block' }],
      [free, { sbfm_verified_bots: 'block' }],
      [free, { auto_update_model: false }],
      [biz, { fight_mode: true }],
      [ent, { sbfm_definitely_automated: 'block' }],
    ] as const) {
      const res = await owner.patch(base(zone.id), body);
      expect(res.status).toBe(422);
      expect(res.body.issues[0]).toMatchObject({ code: 'plan_required', path: [Object.keys(body)[0]] });
    }
    expect(botWrites()).toHaveLength(mark);
  });

  test('validates values', async () => {
    const mark = botWrites().length;
    expect((await owner.patch(base(free.id), { ai_training: 'maybe' })).status).toBe(400);
    expect((await owner.patch(base(free.id), { fight_mode: 'yes' })).status).toBe(400);
    expect((await owner.patch(base(free.id), { using_latest_model: false })).status).toBe(400);
    expect((await owner.patch(base(free.id), {})).status).toBe(400);
    expect((await owner.patch(base(ent.id), { ai_agents: { 'Not An Agent': 'block' } })).status).toBe(400);
    expect(botWrites()).toHaveLength(mark);
    const agents = { openai_agent: 'block', anthropic_agent: 'only_on_ad_pages' };
    expect((await owner.patch(base(ent.id), { ai_agents: agents })).status).toBe(200);
    expect((await upstream(ent.id)).ai_agents).toEqual(agents);
  });

  test('viewers read but cannot change bot protection', async () => {
    expect((await viewer.get(base(pro.id))).status).toBe(200);
    expect((await viewer.patch(base(pro.id), { enable_js: false })).status).toBe(403);
    // Outside the viewer's zone, the zone does not exist.
    expect((await viewer.get(base(free.id))).status).toBe(404);
  });

  test('a Cloudflare refusal is returned and audited', async () => {
    h.override('PUT', /\/bot_management$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const refused = await owner.patch(base(biz.id), { optimize_wordpress: !original.get(biz.id)!.optimize_wordpress });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ cfStatus: 403 });
    expect(h.audits('bots.update').at(-1)).toMatchObject({ status: 'error' });
    expect((await upstream(biz.id)).optimize_wordpress).toBe(original.get(biz.id)!.optimize_wordpress);
  });

  test('rolling back the snapshot restores the earlier settings', async () => {
    const { fight_mode, is_robots_txt_managed } = original.get(free.id)!;
    const res = await owner.patch(base(free.id), { fight_mode: !fight_mode, is_robots_txt_managed: !is_robots_txt_managed });
    expect(res.body.changed).toBe(true);
    expect(await upstream(free.id)).toMatchObject({ fight_mode: !fight_mode, is_robots_txt_managed: !is_robots_txt_managed });
    expect((await owner.post(`/api/snapshots/${res.body.snapshotId}/rollback`)).status).toBe(200);
    expect((await owner.get(base(free.id))).body.settings).toMatchObject({ fight_mode, is_robots_txt_managed });
  });

  test('the residual JavaScript tweak leaves fight_mode out on a Super Bot Fight Mode zone', async () => {
    expect(original.get(pro.id)!.enable_js).toBe(true);
    const mark = botWrites().length;
    const res = await owner.post(`/api/zones/${pro.id}/tweaks/enable_js/apply`, {});
    expect(res.status).toBe(200);
    expect(botWrites()[mark]?.body).toEqual({ enable_js: false });
    expect((await upstream(pro.id)).enable_js).toBe(false);
  });
});
