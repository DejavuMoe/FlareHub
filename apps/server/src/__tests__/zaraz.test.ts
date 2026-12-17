import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Zaraz (read-only) against the demo's fake Cloudflare: Northwind's apex has three tools and four published versions;
// Kite's zone never set Zaraz up.
const h = await demoHarness('zaraz');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const apex = zoneByName('northwind.example');
const kite = zoneByName('kitelabs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/zaraz`;

const owner = await h.owner('northwind', 'kite');
const viewer = await h.user('viewer', { account: northwind.id });

afterAll(() => h.cleanup());

describe('Zaraz', () => {
  test('summarises tools, triggers, variables and settings without secret values', async () => {
    expect((await h.anonymous().get(base(apex.id))).status).toBe(401);
    const res = await viewer.get(base(apex.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, workflow: 'realtime', historyTruncated: false });
    const { tools, triggers, variables, settings } = res.body.config;
    expect(tools.map((tool: any) => [tool.name, tool.enabled])).toEqual([['Google Analytics 4', true], ['Meta Pixel', true], ['Hotjar (custom HTML)', false]]);
    expect(tools[1]).toMatchObject({ component: 'facebook-pixel', settingNames: ['accessToken', 'property'] });
    expect(tools[1].actions.map((action: any) => action.firingTriggers)).toEqual([['Pageview'], ['Checkout button']]);
    expect(tools[2].blockingTriggers).toEqual(['Checkout button']);
    expect(triggers[0]).toMatchObject({ name: 'Pageview', system: 'pageload' });
    expect(triggers.find((trigger: any) => trigger.name === 'Checkout button')).toMatchObject({
      loadRules: [{ kind: 'clickListener', detail: '#checkout (css)' }], excludeRules: [{ kind: 'match', detail: '{{ system.page.url.pathname }} STARTS_WITH /admin' }],
    });
    expect(variables).toEqual([{ id: 'fbToken', name: 'Meta access token', type: 'secret' }]);
    expect(settings).toMatchObject({ autoInjectScript: true, dataLayer: true, hideIpAddress: true, monitoringEnabled: true });
    // Neither the secret variable, the tool settings values nor the debug key leave the server.
    const body = JSON.stringify(res.body);
    for (const secret of ['EAAB-demo-token-not-real', 'G-NW7654321', '1234567890', 'debugKey']) expect(body).not.toContain(secret);

    expect(res.body.history.map((entry: any) => entry.id)).toEqual([4104, 4103, 4102, 4101]);
    expect(h.calls.find((call) => call.path.endsWith('/settings/zaraz/history'))?.search).toContain('sortOrder=DESC');
  });

  test('a zone that never set Zaraz up is not configured', async () => {
    const res = await owner.get(base(kite.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, history: [] });
    expect(res.body.config.tools).toEqual([]);
  });

  test('summarises what changed between two versions', async () => {
    const res = await viewer.get(`${base(apex.id)}/diff?from=4103&to=4104`);
    expect(res.status).toBe(200);
    expect(res.body.from.id).toBe(4103);
    expect(res.body.to.id).toBe(4104);
    expect(h.calls.at(-1)!.search).toBe('?ids=4103&ids=4104');
    const byName = Object.fromEntries(res.body.changes.map((change: any) => [`${change.area}:${change.name}`, change]));
    expect(byName['trigger:Newsletter signup']).toMatchObject({ kind: 'added' });
    expect(byName['tool:Hotjar (custom HTML)'].fields).toEqual([{ field: 'enabled', from: 'on', to: 'off' }]);
    // A changed tool setting is named, its value is not shown.
    expect(byName['tool:Google Analytics 4'].fields).toEqual(expect.arrayContaining([{ field: 'actions', from: '1', to: '2' }, { field: 'settings.tid' }]));
    expect(JSON.stringify(res.body)).not.toContain('G-NW');

    const older = await viewer.get(`${base(apex.id)}/diff?from=4101&to=4102`);
    expect(older.body.changes.map((change: any) => `${change.kind} ${change.area}:${change.name}`)).toEqual(expect.arrayContaining([
      'added tool:Meta Pixel', 'added trigger:Checkout button', 'added variable:Meta access token',
    ]));
    expect(JSON.stringify(older.body)).not.toContain('EAAB');
    expect((await viewer.get(`${base(apex.id)}/diff?from=4101&to=4101`)).status).toBe(400);
    expect((await viewer.get(`${base(apex.id)}/diff?from=1&to=2`)).status).toBe(404);
  });
});
