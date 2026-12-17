import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Worker versions, gradual deployments and analytics against the demo's fake Cloudflare. Northwind's storefront-api
// is seeded with fourteen versions and a 90/10 split between v13 and v14; the other Workers serve one version. The
// fake's state is shared by every test file of a run, so the deployment active when this file starts is put back.
const h = await demoHarness('worker-versions');
const { accountByKey } = await import('../demo/data');
const { seedComputeState } = await import('../demo/data-compute');
const { analyticsWindow, ANALYTICS_WINDOW_MS } = await import('../services/worker-versions');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const A = `/api/accounts/${nw.id}`;
const V = `${A}/worker-versions/storefront-api`;

const owner = await h.owner('northwind', 'aurora');
// Deployments need platform:write: an account admin has it, an operator (DNS, cache, rules) does not.
const admin = await h.user('admin', { account: nw.id });
const operator = await h.user('operator', { account: nw.id });
const viewer = await h.user('viewer', { account: nw.id });
const auroraViewer = await h.user('viewer', { account: aurora.id });

const versions: Array<{ id: string; number: number }> = (await viewer.get(`${A}/workers/storefront-api/versions?perPage=100`)).body.versions;
const byNumber = (n: number) => versions.find((v) => v.number === n)!.id;
const initial: Array<{ versionId: string; percentage: number }> = (await viewer.get(`${A}/workers/storefront-api/deployments`)).body.deployments[0].versions;

afterAll(async () => {
  await owner.post(`${V}/deployments`, { versions: initial, message: 'Restore after worker-versions tests' });
  h.cleanup();
});

describe('seeded deployments', () => {
  test('storefront-api splits 90/10 between its two newest deployed versions; the others serve one version', () => {
    const scripts = seedComputeState(nw).scripts;
    const storefront = scripts.get('storefront-api')!;
    const newest = storefront.versions[0]!;
    expect(storefront.versions.length).toBeGreaterThanOrEqual(10);
    expect(storefront.deployments[0]!.versions).toEqual([
      { version_id: storefront.versions[1]!.id, percentage: 90 },
      { version_id: newest.id, percentage: 10 },
    ]);
    for (const [name, script] of scripts) {
      if (name === 'storefront-api') continue;
      expect(script.deployments[0]!.versions).toEqual([{ version_id: script.versions.find((v) => script.deployments[0]!.versions[0]!.version_id === v.id)!.id, percentage: 100 }]);
    }
  });
});

describe('version detail', () => {
  test('shows bindings without secret values, the runtime and handlers', async () => {
    expect((await h.anonymous().get(`${V}/versions/${byNumber(14)}`)).status).toBe(401);
    const res = await viewer.get(`${V}/versions/${byNumber(14)}`);
    expect(res.status).toBe(200);
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${nw.id}/workers/scripts/storefront-api/versions/${byNumber(14)}` });
    const version = res.body.version;
    expect(version).toMatchObject({ id: byNumber(14), number: 14, source: 'wrangler', tag: 'v1.6.0', compatibilityFlags: ['nodejs_compat'], usageModel: 'standard', handlers: ['fetch'] });
    expect(version.message).toContain('Release v1.6.0');
    expect(version.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(version.etag).toMatch(/^[0-9a-f]{64}$/);
    expect(version.bindings.find((b: any) => b.name === 'PAYMENT_API_KEY')).toEqual({ name: 'PAYMENT_API_KEY', type: 'secret_text', redacted: true });
    expect(version.bindings.find((b: any) => b.name === 'SESSIONS')).toMatchObject({ type: 'kv_namespace' });
    expect(version.bindings.find((b: any) => b.name === 'CURRENCY')).toMatchObject({ type: 'plain_text', text: 'USD' });
  });

  test('an unknown version, an unknown Worker and another account answer 404', async () => {
    expect((await viewer.get(`${V}/versions/00000000-0000-4000-a000-000000000000`)).status).toBe(404);
    expect((await viewer.get(`${A}/worker-versions/no-such-worker/versions/${byNumber(1)}`)).status).toBe(404);
    expect((await auroraViewer.get(`${V}/versions/${byNumber(1)}`)).status).toBe(404);
  });
});

describe('deployments', () => {
  const url = `${V}/deployments`;

  test('validates the split before Cloudflare sees it', async () => {
    const before = h.writes('/deployments').length;
    const issues = async (body: unknown) => {
      const res = await admin.post(url, body);
      expect(res.status).toBe(400);
      return res.body.issues as Array<{ path: string; params?: { key?: string } }>;
    };
    expect((await issues({ versions: [{ versionId: byNumber(14), percentage: 10 }, { versionId: byNumber(13), percentage: 80 }] }))[0])
      .toMatchObject({ path: 'versions', params: { key: 'splitTotal' } });
    expect((await issues({ versions: [{ versionId: byNumber(14), percentage: 50 }, { versionId: byNumber(14), percentage: 50 }] }))[0])
      .toMatchObject({ path: 'versions.1.versionId', params: { key: 'duplicate' } });
    expect((await issues({ versions: [14, 13, 12].map((n) => ({ versionId: byNumber(n), percentage: 33.34 })) })).map((i) => i.path)).toContain('versions');
    expect((await issues({ versions: [{ versionId: byNumber(14), percentage: 0 }, { versionId: byNumber(13), percentage: 100 }] })).map((i) => i.path)).toContain('versions.0.percentage');
    expect((await issues({ versions: [{ versionId: byNumber(14), percentage: 10.005 }, { versionId: byNumber(13), percentage: 89.995 }] })).map((i) => i.path)).toContain('versions.0.percentage');
    expect((await issues({ versions: [{ versionId: 'v-14', percentage: 100 }] })).map((i) => i.path)).toEqual(['versions.0.versionId']);
    expect((await issues({ versions: [] })).map((i) => i.path)).toEqual(['versions']);
    await issues({ versions: [{ versionId: byNumber(14), percentage: 100 }], surprise: true });
    expect(h.writes('/deployments')).toHaveLength(before);
  });

  test('viewers, operators and other accounts cannot deploy', async () => {
    const body = { versions: [{ versionId: byNumber(14), percentage: 100 }] };
    expect((await operator.post(url, body)).status).toBe(403);
    expect((await viewer.post(url, body)).status).toBe(403);
    expect((await auroraViewer.post(url, body)).status).toBe(404);
  });

  test('an unknown version is refused before anything is deployed', async () => {
    const before = h.writes('/deployments').length;
    const res = await admin.post(url, { versions: [{ versionId: '00000000-0000-4000-a000-000000000000', percentage: 100 }] });
    expect(res.status).toBe(404);
    expect(h.writes('/deployments')).toHaveLength(before);
  });

  test('a gradual deployment splits traffic and is audited with version numbers', async () => {
    const res = await admin.post(url, {
      versions: [{ versionId: byNumber(14), percentage: 10 }, { versionId: byNumber(12), percentage: 90 }], message: 'Canary v1.6.0', intent: 'gradual',
    });
    expect(res.status).toBe(201);
    expect(res.body.deployment).toMatchObject({ strategy: 'percentage', message: 'Canary v1.6.0', versions: [{ versionId: byNumber(14), percentage: 10 }, { versionId: byNumber(12), percentage: 90 }] });
    expect(h.writes('/deployments').at(-1)).toMatchObject({
      method: 'POST', path: `/accounts/${nw.id}/workers/scripts/storefront-api/deployments`,
      body: { strategy: 'percentage', versions: [{ version_id: byNumber(14), percentage: 10 }, { version_id: byNumber(12), percentage: 90 }], annotations: { 'workers/message': 'Canary v1.6.0' } },
    });
    const audit = h.audits('workers.deployment.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(audit.summary).toBe('Deployed storefront-api: v14 10%, v12 90% (gradual rollout, "Canary v1.6.0") on Northwind Trading');
    const listed = await viewer.get(`${A}/workers/storefront-api/deployments`);
    expect(listed.body.deployments[0].versions).toEqual([{ versionId: byNumber(14), percentage: 10 }, { versionId: byNumber(12), percentage: 90 }]);
  });

  test('promotion and rollback are single-version deployments', async () => {
    expect((await admin.post(url, { versions: [{ versionId: byNumber(14), percentage: 100 }], intent: 'promote' })).status).toBe(201);
    expect(h.audits('workers.deployment.create').at(-1)!.summary).toBe('Deployed storefront-api: v14 100% (promotion) on Northwind Trading');
    expect((await admin.post(url, { versions: [{ versionId: byNumber(12), percentage: 100 }], intent: 'rollback' })).status).toBe(201);
    expect(h.audits('workers.deployment.create').at(-1)!.summary).toContain('v12 100% (rollback)');
  });

  test('Cloudflare refusals pass through and are audited as failures', async () => {
    h.override('POST', /\/workers\/scripts\/storefront-api\/deployments$/, () => h.cfError(400, 10021, 'Version percentages must add up to 100.'), { once: true });
    const res = await admin.post(url, { versions: [{ versionId: byNumber(13), percentage: 100 }] });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('add up to 100');
    expect(h.audits('workers.deployment.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('the fake refuses splits Cloudflare refuses', async () => {
    // Through FlareHub such bodies never get past validation; send them as Cloudflare would see them.
    const { dispatch } = await import('../demo/router');
    const send = async (body: unknown) => (await dispatch(`https://api.cloudflare.com/client/v4/accounts/${nw.id}/workers/scripts/storefront-api/deployments`, {
      method: 'POST', headers: { authorization: `Bearer ${nw.credential.secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).status;
    expect(await send({ strategy: 'percentage', versions: [{ version_id: byNumber(14), percentage: 60 }, { version_id: byNumber(13), percentage: 30 }] })).toBe(400);
    expect(await send({ strategy: 'percentage', versions: [14, 13, 12].map((n) => ({ version_id: byNumber(n), percentage: n === 14 ? 33.34 : 33.33 })) })).toBe(400);
    expect(await send({ strategy: 'percentage', versions: [{ version_id: byNumber(14), percentage: 50 }, { version_id: byNumber(14), percentage: 50 }] })).toBe(400);
    expect(await send({ strategy: 'percentage', versions: [{ version_id: byNumber(14), percentage: 0 }, { version_id: byNumber(13), percentage: 100 }] })).toBe(400);
    expect(await send({ strategy: 'percentage', versions: [{ version_id: byNumber(14), percentage: 33.33 }, { version_id: byNumber(13), percentage: 66.67 }] })).toBe(200);
  });
});

describe('analytics', () => {
  test('24 hours: hourly requests, errors, subrequests and CPU time, per version while traffic is split', async () => {
    expect((await admin.post(`${V}/deployments`, { versions: [{ versionId: byNumber(13), percentage: 90 }, { versionId: byNumber(14), percentage: 10 }] })).status).toBe(201);
    const res = await viewer.get(`${V}/analytics?range=24h`);
    expect(res.status).toBe(200);
    const data = res.body;
    expect(data).toMatchObject({ scriptName: 'storefront-api', range: '24h', granularity: 'hour' });
    expect(data.series).toHaveLength(24);
    const sum = (key: string) => data.series.reduce((total: number, point: any) => total + point[key], 0);
    expect(data.totals.requests).toBe(sum('requests'));
    expect(data.totals.errors).toBe(sum('errors'));
    expect(data.totals.subrequests).toBe(sum('subrequests'));
    expect(data.totals.requests).toBeGreaterThan(100_000);
    expect(data.totals.errorRate).toBeCloseTo(data.totals.errors / data.totals.requests, 10);
    expect(data.totals.cpuP99Ms).toBeGreaterThan(data.totals.cpuP50Ms);
    expect(data.series.at(-2).cpuP50Ms).toBeGreaterThan(0);

    const call = h.calls.at(-1)!;
    expect(call).toMatchObject({ method: 'POST', path: '/graphql' });
    expect(call.body.query).toContain('workersInvocationsAdaptive');
    expect(call.body.query).toContain('scriptVersion');
    expect(call.body.variables).toMatchObject({ accountTag: nw.id, scriptName: 'storefront-api' });

    const [stable, canary] = [byNumber(13), byNumber(14)].map((id) => data.versions.find((v: any) => v.versionId === id));
    expect(stable.totals.requests).toBeGreaterThan(canary.totals.requests * 5);
    expect(canary.totals.errorRate).toBeGreaterThan(stable.totals.errorRate);
    expect(stable.series).toHaveLength(24);
    expect(data.versions.reduce((total: number, v: any) => total + v.totals.requests, 0)).toBe(data.totals.requests);
  });

  test('7 days hourly; 30 days daily, asked for in windows of at most a week', async () => {
    const week = await viewer.get(`${V}/analytics?range=7d`);
    expect(week.body.series).toHaveLength(168);
    const month = await viewer.get(`${V}/analytics?range=30d`);
    expect(month.body).toMatchObject({ granularity: 'day' });
    expect(month.body.series).toHaveLength(30);
    const variables = h.calls.at(-1)!.body.variables;
    expect(Object.keys(variables).filter((key) => key.startsWith('since'))).toHaveLength(5);
    for (let i = 0; i < 5; i++) expect(Date.parse(variables[`until${i}`]) - Date.parse(variables[`since${i}`])).toBeLessThan(ANALYTICS_WINDOW_MS);
    const { windows } = analyticsWindow('30d');
    expect(windows).toHaveLength(5);
  });

  test('without the version dimension the charts still come back, without the comparison', async () => {
    h.override('POST', /\/graphql$/, () => new Response(JSON.stringify({ data: null, errors: [{ message: 'unknown field "scriptVersion"' }] }), { headers: { 'Content-Type': 'application/json' } }), { once: true });
    const res = await viewer.get(`${V}/analytics?range=24h`);
    expect(res.status).toBe(200);
    expect(res.body.versions).toEqual([]);
    expect(res.body.totals.requests).toBeGreaterThan(0);
    expect(h.calls.at(-1)!.body.query).not.toContain('scriptVersion');
  });

  test('other GraphQL errors pass through; bad ranges, unknown Workers and other accounts', async () => {
    h.override('POST', /\/graphql$/, () => new Response(JSON.stringify({ data: null, errors: [{ message: 'not authorized for that account' }] }), { headers: { 'Content-Type': 'application/json' } }), { once: true });
    expect((await viewer.get(`${V}/analytics?range=24h`)).status).toBe(502);
    expect((await viewer.get(`${V}/analytics?range=1y`)).status).toBe(400);
    const none = await viewer.get(`${A}/worker-versions/no-such-worker/analytics`);
    expect(none.status).toBe(200);
    expect(none.body.totals).toMatchObject({ requests: 0, errorRate: 0, cpuP50Ms: null });
    expect((await auroraViewer.get(`${V}/analytics`)).status).toBe(404);
  });
});
