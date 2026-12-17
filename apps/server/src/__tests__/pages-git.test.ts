import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as router from '../demo/router';
import { demoHarness } from './harness';

// Git-connected Pages projects against the demo's fake Cloudflare: Northwind's northwind-docs (GitHub northwind/docs,
// previews for every branch), northwind-storefront (custom preview branches) and launch-countdown (Direct Upload).
// Deployments started here finish on their own in the fake; the trigger settings changed here are put back.

const transport = spyOn(router, 'dispatch');
const h = await demoHarness('pages-git');
const { accountByKey } = await import('../demo/data');
const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const A = `/api/accounts/${nw.id}`;
const UP = `/accounts/${nw.id}`;

const owner = await h.owner('northwind', 'aurora');
const admin = await h.user('admin', { account: nw.id });
const operator = await h.user('operator', { account: nw.id });
const viewer = await h.user('viewer', { account: nw.id });

const originalSource = (await owner.get(`${A}/pages/northwind-docs`)).body.project.source;

afterAll(async () => {
  await owner.patch(`${A}/pages/northwind-docs/source`, {
    productionDeploymentsEnabled: originalSource.productionDeploymentsEnabled,
    previewDeploymentSetting: originalSource.previewDeploymentSetting,
    previewBranchIncludes: originalSource.previewBranchIncludes,
    previewBranchExcludes: originalSource.previewBranchExcludes,
    prCommentsEnabled: originalSource.prCommentsEnabled,
  });
  transport.mockRestore();
  h.cleanup();
});

/** The last request FlareHub sent upstream for `method` on a path ending in `suffix`, re-readable. */
function sent(method: string, suffix: string): Request {
  const call = [...transport.mock.calls].reverse().find(([input, init]) => (init?.method ?? 'GET') === method && new URL(input).pathname.endsWith(suffix));
  if (!call) throw new Error(`no ${method} …${suffix} was sent`);
  return new Request(call[0], call[1]);
}

describe('Git source of a Pages project', () => {
  test('the project detail carries the repository and its deployment triggers', async () => {
    const res = await viewer.get(`${A}/pages/northwind-storefront`);
    expect(res.status).toBe(200);
    expect(res.body.project.source).toMatchObject({
      type: 'github', owner: 'northwind', repoName: 'storefront-web', productionBranch: 'main', productionDeploymentsEnabled: true,
      previewDeploymentSetting: 'custom', previewBranchIncludes: ['feat/*', 'fix/*'], previewBranchExcludes: [], pathIncludes: ['*'], pathExcludes: [],
      prCommentsEnabled: true,
    });
    expect(res.body.project.buildConfig).toMatchObject({ buildCommand: 'npm run build', rootDir: 'apps/storefront' });
    expect((await viewer.get(`${A}/pages/launch-countdown`)).body.project.source).toBeNull();
  });

  test('changes the triggers, keeping the rest of the source config', async () => {
    const res = await admin.patch(`${A}/pages/northwind-docs/source`, {
      productionDeploymentsEnabled: false, previewDeploymentSetting: 'custom', previewBranchIncludes: ['release/*'], previewBranchExcludes: ['wip/*'],
    });
    expect(res.status).toBe(200);
    expect(res.body.project.source).toMatchObject({
      productionDeploymentsEnabled: false, previewDeploymentSetting: 'custom', previewBranchIncludes: ['release/*'], previewBranchExcludes: ['wip/*'],
      owner: 'northwind', repoName: 'docs', prCommentsEnabled: true,
    });
    const patch = h.writes('/pages/projects/northwind-docs').at(-1)!;
    expect(patch).toMatchObject({ method: 'PATCH', body: { source: { type: 'github', config: { owner: 'northwind', repo_name: 'docs', production_deployments_enabled: false, preview_branch_includes: ['release/*'] } } } });
    expect(Object.keys(patch.body)).toEqual(['source']);
    expect(h.audits('pages.source.update').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(h.audits('pages.source.update').at(-1)!.summary).toContain('production_deployments_enabled false');
  });

  test('validates before Cloudflare is called and refuses Direct Upload projects', async () => {
    const before = h.writes('/pages/projects').length;
    expect((await admin.patch(`${A}/pages/northwind-docs/source`, {})).status).toBe(400);
    expect((await admin.patch(`${A}/pages/northwind-docs/source`, { previewDeploymentSetting: 'sometimes' })).status).toBe(400);
    expect((await admin.patch(`${A}/pages/northwind-docs/source`, { pathIncludes: ['has space'] })).status).toBe(400);
    expect((await admin.patch(`${A}/pages/northwind-docs/source`, { repoName: 'other' })).status).toBe(400);
    const direct = await admin.patch(`${A}/pages/launch-countdown/source`, { prCommentsEnabled: false });
    expect(direct.status).toBe(409);
    expect(h.writes('/pages/projects')).toHaveLength(before);
  });
});

describe('manual deployments', () => {
  test('deploys the latest commit of the production branch by default', async () => {
    const res = await admin.post(`${A}/pages/northwind-docs/deployments`, {});
    expect(res.status).toBe(201);
    expect(res.body.environment).toBe('production');
    expect(res.body.deployment).toMatchObject({ environment: 'production', trigger: { type: 'ad_hoc', branch: 'main' } });
    const request = sent('POST', `${UP}/pages/projects/northwind-docs/deployments`);
    expect(request.headers.get('content-type')).toContain('multipart/form-data');
    expect((await request.formData()).get('branch')).toBe('main');
    const listed = await viewer.get(`${A}/pages/northwind-docs/deployments?perPage=5`);
    expect(listed.body.deployments[0].id).toBe(res.body.deployment.id);
    const audit = h.audits('pages.deployment.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok' });
    expect(audit.summary).toContain('production deployment of Pages project northwind-docs from the latest commit of main');
  });

  test('deploys another branch as a preview', async () => {
    const res = await admin.post(`${A}/pages/northwind-docs/deployments`, { branch: 'feat/api-reference-v2' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ environment: 'preview', deployment: { environment: 'preview', trigger: { branch: 'feat/api-reference-v2' } } });
  });

  test('passes on what Cloudflare refuses, audited as failed', async () => {
    const unknown = await admin.post(`${A}/pages/northwind-docs/deployments`, { branch: 'no-such-branch' });
    expect(unknown.status).toBe(502);
    expect(unknown.body.error).toContain('no-such-branch');
    const direct = await admin.post(`${A}/pages/launch-countdown/deployments`, {});
    expect(direct.status).toBe(502);
    expect(direct.body.error).toContain('Direct Upload');
    expect(h.audits('pages.deployment.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('needs platform:write on the account, and a valid branch', async () => {
    const before = h.writes('/deployments').length;
    expect((await viewer.post(`${A}/pages/northwind-docs/deployments`, {})).status).toBe(403);
    expect((await operator.post(`${A}/pages/northwind-docs/deployments`, {})).status).toBe(403);
    expect((await operator.patch(`${A}/pages/northwind-docs/source`, { prCommentsEnabled: false })).status).toBe(403);
    expect((await admin.post(`${A}/pages/northwind-docs/deployments`, { branch: 'bad branch' })).status).toBe(400);
    expect((await admin.post(`${A}/pages/northwind-docs/deployments`, { branch: '../main' })).status).toBe(400);
    // Another account is out of reach of an account-scoped user.
    expect((await admin.post(`/api/accounts/${aurora.id}/pages/aurora-portfolio/deployments`, {})).status).toBe(404);
    expect(h.writes('/deployments')).toHaveLength(before);
  });

  test('retry and rollback stay with the deployment routes', async () => {
    const listed = await viewer.get(`${A}/pages/northwind-docs/deployments?env=production&perPage=10`);
    const done = listed.body.deployments.filter((d: any) => d.latestStage?.status === 'success');
    const retried = await admin.post(`${A}/pages/northwind-docs/deployments/${done[0].id}/retry`);
    expect(retried.status).toBe(200);
  });
});
