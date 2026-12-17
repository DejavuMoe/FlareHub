import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as router from '../demo/router';
import { demoHarness } from './harness';

// Workers and Pages against the demo's fake Cloudflare: Northwind's scripts (storefront-api with every binding kind,
// nightly-reports with cron triggers) and Pages projects (northwind-docs with Web Analytics, launch-countdown with a
// pending custom domain). The fake's state is shared by every test file of a run, so seeded resources this file
// changes are put back, and everything it creates is removed.

// The harness records JSON bodies only: multipart uploads are read from the transport's own arguments.
const transport = spyOn(router, 'dispatch');
const h = await demoHarness('compute');
const { accountByKey, catalogFor, zoneByName } = await import('../demo/data');
const { PAGES_PROJECTS_MAX_PER_PAGE, parseMultipart } = await import('../services/compute');
const { CronSchema } = await import('@flarehub/shared');

const nw = accountByKey('northwind');
const apex = zoneByName('northwind.example');
const A = `/api/accounts/${nw.id}`;
const UP = `/accounts/${nw.id}`;
const NEW_WORKER_SECRET = 'new-worker-secret-value-never-returned';
const NEW_PAGES_SECRET = 'new-pages-secret-value-never-returned';
const LEAKED = 'secret-value-cloudflare-should-never-send';

/** Calls the fake directly with Northwind's credential (to read or seed its state); returns the envelope's result. */
async function cf(method: string, path: string, body?: unknown): Promise<any> {
  const res = await router.dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${nw.credential.secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return ((await res.json()) as { result: unknown }).result;
}

/** The last item matching `match` (`Array.prototype.findLast` is above the configured lib). */
const lastOf = <T,>(items: T[], match: (item: T) => boolean): T | undefined => [...items].reverse().find(match);

/** The last request FlareHub sent upstream for `method` on a path ending in `suffix`, re-readable. */
function sent(method: string, suffix: string): Request {
  const call = lastOf(transport.mock.calls, ([input, init]) => (init?.method ?? 'GET') === method && new URL(input).pathname.endsWith(suffix));
  if (!call) throw new Error(`no ${method} …${suffix} was sent`);
  return new Request(call[0], call[1]);
}

/** Parts of a multipart upload by name, as they went over the wire: declared type, file name and text. */
async function partsOf(request: Request) {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const parts = new Map<string, { type: string; filename: string | null; text: string }>();
  for (const part of parseMultipart(bytes, request.headers.get('content-type') ?? '')) {
    parts.set(part.name, { type: part.contentType ?? '', filename: part.filename ?? null, text: new TextDecoder().decode(part.data) });
  }
  return parts;
}

const owner = await h.owner('northwind');
const viewer = await h.user('viewer');
const operator = await h.user('operator', { account: nw.id });
const allAuditText = () => h.database.sqlite.query<{ summary: string }, []>('SELECT summary FROM audit_logs').all().map((r) => r.summary).join('\n');
const callsSince = (mark: number) => h.calls.slice(mark);

afterAll(() => {
  transport.mockRestore();
  h.cleanup();
});

// ---------------------------------------------------------------------------------------
// Capability denial: no `platform:write` → 403 and nothing reaches Cloudflare
// ---------------------------------------------------------------------------------------
describe('capability enforcement', () => {
  test('viewer and operator cannot write Workers or Pages', async () => {
    const mark = h.calls.length;
    const attempts: Array<[InstanceType<typeof h.Client>, string, string, unknown?]> = [
      [viewer, 'POST', `${A}/workers`, { name: 'blocked' }],
      [operator, 'POST', `${A}/workers`, { name: 'blocked' }],
      [viewer, 'DELETE', `${A}/workers/storefront-api`],
      [operator, 'PUT', `${A}/workers/storefront-api/secrets`, { name: 'X', value: 'y' }],
      [operator, 'PUT', `${A}/workers/storefront-api/vars/X`, { type: 'plain_text', value: 'y' }],
      [viewer, 'PATCH', `${A}/workers/storefront-api/settings`, { logpush: true }],
      [viewer, 'PUT', `${A}/workers/nightly-reports/schedules`, { crons: ['0 * * * *'] }],
      [viewer, 'POST', `${A}/workers/storefront-api/deployments`, { versionId: 'v-1' }],
      [operator, 'POST', `${A}/pages`, { name: 'blocked', productionBranch: 'main' }],
      [viewer, 'DELETE', `${A}/pages/northwind-docs`],
      [operator, 'PUT', `${A}/pages/northwind-docs/env/production/X`, { type: 'secret_text', value: 'y' }],
      [viewer, 'POST', `${A}/pages/northwind-docs/purge-build-cache`],
      [operator, 'POST', `/api/zones/${apex.id}/workers/routes`, { pattern: `${apex.name}/x/*`, script: 'storefront-api' }],
    ];
    for (const [client, method, path, body] of attempts) {
      const res = await client.request(method, path, body);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
    }
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('reads stay available to the viewer', async () => {
    expect((await viewer.get(`${A}/workers`)).status).toBe(200);
    expect((await viewer.get(`${A}/pages`)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------
describe('pages projects', () => {
  test('list never asks Cloudflare for more than 10 projects per page', async () => {
    // Cloudflare rejects larger pages of this list with 8000024.
    const strict = h.override('GET', /\/pages\/projects$/, (call) =>
      Number(new URLSearchParams(call.search).get('per_page') ?? 10) > 10
        ? h.cfError(400, 8000024, 'Invalid list options provided. Review the page or per_page parameter.')
        : undefined);
    const pads = Array.from({ length: 9 }, (_, i) => `harness-pad-${i}`);
    for (const name of pads) await cf('POST', `${UP}/pages/projects`, { name, production_branch: 'main' });
    try {
      const res = await viewer.get(`${A}/pages?perPage=25`);
      expect(res.status).toBe(200);
      expect(res.body.projects).toHaveLength(PAGES_PROJECTS_MAX_PER_PAGE);
      const total = res.body.resultInfo.totalCount as number;
      expect(total).toBeGreaterThan(10);
      expect(res.body.resultInfo).toMatchObject({ page: 1, perPage: 10, totalPages: Math.ceil(total / 10) });
      expect(lastOf(h.calls, (c) => c.path === `${UP}/pages/projects`)!.search).toContain('per_page=10');

      const second = await viewer.get(`${A}/pages?page=2`);
      expect(second.status).toBe(200);
      expect(second.body.projects).toHaveLength(Math.min(10, total - 10));
      const query = new URLSearchParams(h.calls.at(-1)!.search);
      expect([query.get('per_page'), query.get('page')]).toEqual(['10', '2']);
    } finally {
      strict();
      for (const name of pads) await cf('DELETE', `${UP}/pages/projects/${name}`);
    }
  });

  test('project detail hides secret env values and analytics tokens', async () => {
    const raw = await cf('GET', `${UP}/pages/projects/northwind-docs`);
    expect(raw.build_config.web_analytics_token).toBeTruthy();
    // Even a secret value Cloudflare would send back is withheld.
    h.override('GET', /\/pages\/projects\/northwind-docs$/, () => {
      const leaky = structuredClone(raw);
      leaky.deployment_configs.production.env_vars.SEARCH_ADMIN_KEY.value = LEAKED;
      return h.cfOk(leaky);
    }, { once: true });
    const res = await viewer.get(`${A}/pages/northwind-docs`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(LEAKED);
    expect(text).not.toContain(raw.build_config.web_analytics_token);
    expect(res.body.project.buildConfig).toEqual({
      buildCommand: 'npm run build', destinationDir: 'dist', rootDir: '', buildCaching: true, webAnalyticsTag: raw.build_config.web_analytics_tag,
    });
    const envVars = res.body.project.deploymentConfigs.production.envVars;
    expect(envVars).toContainEqual({ name: 'NODE_VERSION', type: 'plain_text', value: '22' });
    expect(envVars).toContainEqual({ name: 'SEARCH_ADMIN_KEY', type: 'secret_text', redacted: true });

    const storefront = await viewer.get(`${A}/pages/northwind-storefront`);
    expect(storefront.body.project.deploymentConfigs.production.bindings).toContainEqual({ name: 'SESSIONS', type: 'kv_namespace' });
  });

  test('creates a direct-upload project and rejects invalid names', async () => {
    expect((await owner.post(`${A}/pages`, { name: 'Bad Name', productionBranch: 'main' })).status).toBe(400);
    const mark = h.calls.length;
    const res = await owner.post(`${A}/pages`, { name: 'harness-docs', productionBranch: 'main' });
    expect(res.status).toBe(201);
    expect(res.body.project).toMatchObject({ name: 'harness-docs', productionBranch: 'main', subdomain: 'harness-docs.pages.dev' });
    expect(callsSince(mark).find((c) => c.method === 'POST')!.body).toEqual({ name: 'harness-docs', production_branch: 'main' });
    expect(h.audits('pages.project.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
  });

  test('secret env vars are write-only and deleting sends null', async () => {
    const mark = h.calls.length;
    const put = await owner.put(`${A}/pages/harness-docs/env/production/API_KEY`, { type: 'secret_text', value: NEW_PAGES_SECRET });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain(NEW_PAGES_SECRET);
    expect(put.body.project.deploymentConfigs.production.envVars).toContainEqual({ name: 'API_KEY', type: 'secret_text', redacted: true });
    expect(callsSince(mark).find((c) => c.method === 'PATCH')!.body).toEqual({
      deployment_configs: { production: { env_vars: { API_KEY: { type: 'secret_text', value: NEW_PAGES_SECRET } } } },
    });

    expect((await owner.put(`${A}/pages/harness-docs/env/production/NODE_VERSION`, { type: 'plain_text', value: '22' })).status).toBe(200);
    const del = await owner.del(`${A}/pages/harness-docs/env/production/NODE_VERSION`);
    expect(del.status).toBe(200);
    expect(h.calls.at(-1)!.body).toEqual({ deployment_configs: { production: { env_vars: { NODE_VERSION: null } } } });
    expect(del.body.project.deploymentConfigs.production.envVars.map((v: any) => v.name)).toEqual(['API_KEY']);

    expect((await owner.put(`${A}/pages/harness-docs/env/staging/X`, { type: 'plain_text', value: 'v' })).status).toBe(400);
    expect(allAuditText()).not.toContain(NEW_PAGES_SECRET);
    expect(h.audits('pages.env.put').at(-2)!.summary).toContain('API_KEY');
  });

  test('settings update merges the build config so the analytics token is preserved', async () => {
    const raw = await cf('GET', `${UP}/pages/projects/northwind-docs`);
    const mark = h.calls.length;
    const res = await owner.patch(`${A}/pages/northwind-docs`, {
      productionBranch: 'release',
      buildConfig: { buildCommand: 'pnpm build' },
      deploymentConfigs: { preview: { compatibilityDate: '2026-05-01', compatibilityFlags: ['nodejs_compat'] } },
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(raw.build_config.web_analytics_token);
    expect(callsSince(mark).find((c) => c.method === 'PATCH')!.body).toMatchObject({
      production_branch: 'release',
      build_config: { build_command: 'pnpm build', destination_dir: 'dist', web_analytics_token: raw.build_config.web_analytics_token },
      deployment_configs: { preview: { compatibility_date: '2026-05-01', compatibility_flags: ['nodejs_compat'] } },
    });
    expect(res.body.project).toMatchObject({ productionBranch: 'release', buildConfig: { buildCommand: 'pnpm build' } });
    expect((await owner.patch(`${A}/pages/northwind-docs`, {})).status).toBe(400);

    const preview = raw.deployment_configs.preview;
    const restored = await owner.patch(`${A}/pages/northwind-docs`, {
      productionBranch: raw.production_branch,
      buildConfig: { buildCommand: raw.build_config.build_command },
      deploymentConfigs: { preview: { compatibilityDate: preview.compatibility_date, compatibilityFlags: preview.compatibility_flags } },
    });
    expect(restored.status).toBe(200);
  });

  test('deployments: list, retry, rollback, delete (force) and build logs', async () => {
    const project = 'launch-countdown';
    const raw = await cf('GET', `${UP}/pages/projects/${project}`);
    const seeded: any[] = await cf('GET', `${UP}/pages/projects/${project}/deployments`);
    const canonical = raw.canonical_deployment.id as string;
    const older = seeded.find((d) => d.environment === 'production' && d.id !== canonical)!;
    const preview = seeded.find((d) => d.environment === 'preview')!;

    // Cloudflare's list carries each deployment's variables; secrets among them must not come through.
    h.override('GET', /\/deployments$/, () => h.cfOk(seeded.map((d) => ({ ...d, env_vars: { STRIPE_KEY: { type: 'secret_text', value: LEAKED } } }))), { once: true });
    const list = await viewer.get(`${A}/pages/${project}/deployments?env=production`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(LEAKED);
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('env')).toBe('production');
    expect(list.body.deployments[0]).toMatchObject({ id: seeded[0].id, environment: seeded[0].environment, trigger: { branch: 'main' } });

    const retry = await owner.post(`${A}/pages/${project}/deployments/${preview.id}/retry`);
    expect(retry.status).toBe(200);
    expect(retry.body.deployment.id).not.toBe(preview.id);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: `${UP}/pages/projects/${project}/deployments/${preview.id}/retry` });
    expect((await owner.post(`${A}/pages/${project}/deployments/${older.id}/rollback`)).body.deployment.id).toBe(older.id);
    expect((await cf('GET', `${UP}/pages/projects/${project}`)).canonical_deployment.id).toBe(older.id);

    const del = await owner.del(`${A}/pages/${project}/deployments/${preview.id}?force=true`);
    expect(del.status).toBe(200);
    expect(h.calls.at(-1)!).toMatchObject({ method: 'DELETE', path: `${UP}/pages/projects/${project}/deployments/${preview.id}` });
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('force')).toBe('true');

    const rawLog = await cf('GET', `${UP}/pages/projects/${project}/deployments/${older.id}/history/logs`);
    const logs = await viewer.get(`${A}/pages/${project}/deployments/${older.id}/logs`);
    expect(logs.body).toMatchObject({ total: rawLog.total, truncated: false });
    expect(logs.body.lines[0]).toEqual({ ts: rawLog.data[0].ts, line: rawLog.data[0].line });
    expect(h.audits('pages.deployment.rollback')).toHaveLength(1);

    // Back to the production deployment the project served before.
    expect((await owner.post(`${A}/pages/${project}/deployments/${canonical}/rollback`)).status).toBe(200);
  });

  test('custom domains: list (≤ 25 per page), add, retry validation, delete', async () => {
    const project = 'launch-countdown';
    const list = await viewer.get(`${A}/pages/${project}/domains?perPage=100`);
    expect(list.status).toBe(200);
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('per_page')).toBe('25');
    const pending = (await cf('GET', `${UP}/pages/projects/${project}/domains`)).find((d: any) => d.status === 'pending');
    expect(list.body.domains).toContainEqual(expect.objectContaining({
      name: pending.name, status: 'pending', validation: expect.objectContaining({ method: 'txt', txtName: pending.validation_data.txt_name, txtValue: pending.validation_data.txt_value }),
    }));

    expect((await owner.post(`${A}/pages/${project}/domains`, { name: 'not a domain' })).status).toBe(400);
    const add = await owner.post(`${A}/pages/${project}/domains`, { name: `Countdown.${apex.name.toUpperCase()}` });
    expect(add.status).toBe(201);
    expect(h.calls.at(-1)!.body).toEqual({ name: `countdown.${apex.name}` });
    // A retry re-checks at once: inside one of the account's zones the domain verifies, outside it stays pending.
    expect((await owner.patch(`${A}/pages/${project}/domains/countdown.${apex.name}`)).body.domain.status).toBe('active');
    expect((await owner.patch(`${A}/pages/${project}/domains/${pending.name}`)).body.domain.status).toBe('pending');
    expect((await owner.del(`${A}/pages/${project}/domains/countdown.${apex.name}`)).status).toBe(200);
    expect(h.audits('pages.domain.delete').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('purges the build cache and deletes a project', async () => {
    expect((await owner.post(`${A}/pages/harness-docs/purge-build-cache`)).status).toBe(200);
    expect(h.calls.at(-1)!).toMatchObject({ method: 'POST', path: `${UP}/pages/projects/harness-docs/purge_build_cache` });
    expect((await owner.del(`${A}/pages/harness-docs`)).status).toBe(200);
    expect(await cf('GET', `${UP}/pages/projects/harness-docs`)).toBeNull();
    expect(h.audits('pages.project.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

// ---------------------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------------------
describe('workers', () => {
  test('list includes the routes attached to each script', async () => {
    const res = await viewer.get(`${A}/workers`);
    const storefront = res.body.scripts.find((s: any) => s.id === 'storefront-api');
    const patterns = catalogFor(nw).workers.find((w) => w.name === 'storefront-api')!.routes.map((r) => r.pattern);
    expect(storefront.routes.map((r: any) => r.pattern).sort()).toEqual(patterns.sort());
    expect((await viewer.get(`${A}/workers-subdomain`)).body).toEqual({ subdomain: catalogFor(nw).workersSubdomain });
  });

  test('create refuses to overwrite an existing Worker', async () => {
    const mark = h.calls.length;
    const res = await owner.post(`${A}/workers`, { name: 'storefront-api' });
    expect(res.status).toBe(409);
    expect(callsSince(mark).some((c) => c.method === 'PUT')).toBe(false);
    expect((await owner.post(`${A}/workers`, { name: 'Bad_Name' })).status).toBe(400);
  });

  test('creates a Hello World module Worker and enables workers.dev', async () => {
    const mark = h.calls.length;
    const res = await owner.post(`${A}/workers`, { name: 'harness-hello', compatibilityDate: '2026-06-01' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ script: { id: 'harness-hello' }, workersDev: true, workersDevError: null });
    const parts = await partsOf(sent('PUT', `${UP}/workers/scripts/harness-hello`));
    expect(JSON.parse(parts.get('metadata')!.text)).toEqual({ main_module: 'worker.js', compatibility_date: '2026-06-01' });
    expect(parts.get('worker.js')!.type).toBe('application/javascript+module');
    expect(parts.get('worker.js')!.text).toContain('export default');
    expect(callsSince(mark).find((c) => c.path.endsWith('/harness-hello/subdomain'))!.body).toEqual({ enabled: true });
    expect(h.audits('workers.script.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
  });

  test('plain variables are patched with every other binding inherited', async () => {
    const before: any[] = (await cf('GET', `${UP}/workers/scripts/storefront-api/settings`)).bindings;
    const res = await owner.put(`${A}/workers/storefront-api/vars/REGION`, { type: 'plain_text', value: 'eu' });
    expect(res.status).toBe(200);
    const patch = sent('PATCH', `${UP}/workers/scripts/storefront-api/settings`);
    const settings = (await partsOf(patch)).get('settings')!;
    expect(settings.type).toStartWith('application/json');
    // Secrets never travel through FlareHub: the PATCH names them as inherited, like every other binding.
    expect(JSON.parse(settings.text).bindings).toEqual([
      ...before.map((b) => ({ type: 'inherit', name: b.name })),
      { type: 'plain_text', name: 'REGION', text: 'eu' },
    ]);

    const rateLimits = before.find((b) => b.name === 'RATE_LIMITS')!;
    const updateJson = await owner.put(`${A}/workers/storefront-api/vars/RATE_LIMITS`, { type: 'json', value: '{"beta":false}' });
    expect(updateJson.status).toBe(200);
    const updated = JSON.parse((await partsOf(sent('PATCH', '/storefront-api/settings'))).get('settings')!.text);
    expect(updated.bindings).toContainEqual({ type: 'json', name: 'RATE_LIMITS', json: { beta: false } });
    expect((await owner.put(`${A}/workers/storefront-api/vars/RATE_LIMITS`, { type: 'json', value: '{nope' })).status).toBe(400);
    expect((await owner.put(`${A}/workers/storefront-api/vars/PAYMENT_API_KEY`, { type: 'plain_text', value: 'x' })).status).toBe(409);

    const del = await owner.del(`${A}/workers/storefront-api/vars/REGION`);
    expect(del.status).toBe(200);
    const afterDelete = JSON.parse((await partsOf(sent('PATCH', '/storefront-api/settings'))).get('settings')!.text);
    expect(afterDelete.bindings.map((b: any) => b.name)).not.toContain('REGION');
    expect((await owner.del(`${A}/workers/storefront-api/vars/SESSIONS`)).status).toBe(409);

    await owner.put(`${A}/workers/storefront-api/vars/RATE_LIMITS`, { type: 'json', value: JSON.stringify(rateLimits.json) });
    expect((await cf('GET', `${UP}/workers/scripts/storefront-api/settings`)).bindings).toEqual(before);
  });

  test('secrets are write-only: forwarded once, never returned or audited', async () => {
    const mark = h.calls.length;
    const res = await owner.put(`${A}/workers/storefront-api/secrets`, { name: 'WEBHOOK_KEY', value: NEW_WORKER_SECRET });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'WEBHOOK_KEY', type: 'secret_text' });
    expect(callsSince(mark).find((c) => c.method === 'PUT')!.body).toEqual({ name: 'WEBHOOK_KEY', text: NEW_WORKER_SECRET, type: 'secret_text' });

    const settings = await viewer.get(`${A}/workers/storefront-api/settings`);
    expect(JSON.stringify(settings.body)).not.toContain(NEW_WORKER_SECRET);
    expect(settings.body.secrets).toContainEqual({ name: 'WEBHOOK_KEY', type: 'secret_text' });
    expect(settings.body.secrets).toContainEqual({ name: 'PAYMENT_API_KEY', type: 'secret_text' });
    expect(allAuditText()).not.toContain(NEW_WORKER_SECRET);

    expect((await owner.del(`${A}/workers/storefront-api/secrets/WEBHOOK_KEY`)).status).toBe(200);
    expect(h.calls.at(-1)!).toMatchObject({ method: 'DELETE', path: `${UP}/workers/scripts/storefront-api/secrets/WEBHOOK_KEY` });
  });

  test('settings: runtime via versioned PATCH, observability merged into script-settings', async () => {
    const before = await cf('GET', `${UP}/workers/scripts/storefront-api/settings`);
    const mark = h.calls.length;
    const res = await owner.patch(`${A}/workers/storefront-api/settings`, {
      compatibilityDate: '2026-04-01',
      compatibilityFlags: ['nodejs_compat'],
      observability: { enabled: true, headSamplingRate: 0.5 },
      tailConsumers: ['nightly-reports', 'edge-auth'],
      logpush: true,
    });
    expect(res.status).toBe(200);
    const runtime = JSON.parse((await partsOf(sent('PATCH', '/storefront-api/settings'))).get('settings')!.text);
    expect(runtime).toEqual({ compatibility_date: '2026-04-01', compatibility_flags: ['nodejs_compat'] });
    expect(callsSince(mark).find((c) => c.method === 'PATCH' && c.path.endsWith('/script-settings'))!.body).toEqual({
      logpush: true,
      observability: { ...before.observability, enabled: true, head_sampling_rate: 0.5, logs: { ...before.observability.logs, enabled: true } },
      tail_consumers: [before.tail_consumers.find((c: any) => c.service === 'nightly-reports'), { service: 'edge-auth' }],
    });
    expect((await owner.patch(`${A}/workers/storefront-api/settings`, { compatibilityDate: '01/02/2026' })).status).toBe(400);
    expect((await owner.patch(`${A}/workers/storefront-api/settings`, {})).status).toBe(400);

    const restored = await owner.patch(`${A}/workers/storefront-api/settings`, {
      compatibilityDate: before.compatibility_date,
      compatibilityFlags: before.compatibility_flags,
      observability: { enabled: before.observability.enabled, headSamplingRate: before.observability.head_sampling_rate },
      tailConsumers: before.tail_consumers.map((c: any) => c.service),
      logpush: before.logpush,
    });
    expect(restored.status).toBe(200);
  });

  test('deployments are newest first and a version can be redeployed at 100%', async () => {
    const raw = await cf('GET', `${UP}/workers/scripts/storefront-api/versions?per_page=10`);
    const list = await viewer.get(`${A}/workers/storefront-api/deployments`);
    const created = list.body.deployments.map((d: any) => d.createdOn);
    expect(created).toEqual([...created].sort().reverse());
    const active = list.body.deployments[0].versions[0].versionId as string;

    const versions = await viewer.get(`${A}/workers/storefront-api/versions?perPage=10`);
    const second = raw.items[1];
    expect(versions.body.versions[1]).toMatchObject({ id: second.id, number: second.number, source: second.metadata.source, authorEmail: second.metadata.author_email });
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('per_page')).toBe('10');
    expect(versions.body.versions).toHaveLength(raw.items.length);
    expect(versions.body.hasMore).toBe(raw.items.length === 10);

    const target = raw.items.find((v: any) => v.id !== active && v.annotations['workers/message'])!;
    const deploy = await owner.post(`${A}/workers/storefront-api/deployments`, { versionId: target.id, message: 'Rollback' });
    expect(deploy.status).toBe(201);
    expect(h.calls.at(-1)!.body).toEqual({
      strategy: 'percentage', versions: [{ version_id: target.id, percentage: 100 }], annotations: { 'workers/message': 'Rollback' },
    });
    expect(h.audits('workers.deployment.create').at(-1)).toMatchObject({ status: 'ok' });
    const now = await viewer.get(`${A}/workers/storefront-api/deployments`);
    expect(now.body.deployments[0]).toMatchObject({ message: 'Rollback', versions: [{ versionId: target.id, percentage: 100 }] });

    // Back to the version that served before.
    expect((await owner.post(`${A}/workers/storefront-api/deployments`, { versionId: active })).status).toBe(201);
  });

  test('code: reads multipart modules and re-uploads edited content', async () => {
    const res = await viewer.get(`${A}/workers/storefront-api/content`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ format: 'modules', mainModule: 'index.js', truncated: false, editable: true });
    expect(res.body.modules.map((m: any) => [m.name, m.contentType])).toEqual([
      ['index.js', 'application/javascript+module'],
      ['router.js', 'application/javascript+module'],
      ['lib/cart.js', 'application/javascript+module'],
    ]);
    expect(res.body.modules[1].content).toContain('export');

    const hello = (await viewer.get(`${A}/workers/harness-hello/content`)).body;
    expect(hello).toMatchObject({ format: 'modules', mainModule: 'worker.js' });
    const put = await owner.put(`${A}/workers/harness-hello/content`, {
      format: 'modules',
      mainModule: 'worker.js',
      modules: [...hello.modules, { name: 'util.js', contentType: 'application/javascript+module', content: 'export const x = 2;' }],
    });
    expect(put.status).toBe(200);
    const upload = sent('PUT', `${UP}/workers/scripts/harness-hello/content`);
    const parts = await partsOf(upload);
    expect(JSON.parse(parts.get('metadata')!.text)).toEqual({ main_module: 'worker.js' });
    expect(parts.get('util.js')).toMatchObject({ text: 'export const x = 2;', filename: 'util.js' });
    const reread = await viewer.get(`${A}/workers/harness-hello/content`);
    expect(reread.body.modules.find((m: any) => m.name === 'util.js').content).toBe('export const x = 2;');
    const bad = await owner.put(`${A}/workers/harness-hello/content`, { format: 'modules', mainModule: 'missing.js', modules: [{ name: 'a.js', contentType: 'application/javascript+module', content: '' }] });
    expect(bad.status).toBe(400);
  });

  test('cron triggers replace the full list and are validated', async () => {
    const crons = catalogFor(nw).workers.find((w) => w.name === 'nightly-reports')!.crons;
    expect((await viewer.get(`${A}/workers/nightly-reports/schedules`)).body.schedules.map((s: any) => s.cron)).toEqual(crons);
    const res = await owner.put(`${A}/workers/harness-hello/schedules`, { crons: ['0 3 * * *', '*/5  * * * *', '0 3 * * *'] });
    expect(res.status).toBe(200);
    expect(h.calls.at(-1)!.body).toEqual([{ cron: '0 3 * * *' }, { cron: '*/5 * * * *' }]);
    expect(res.body.schedules.map((s: any) => s.cron)).toEqual(['0 3 * * *', '*/5 * * * *']);
    expect((await owner.put(`${A}/workers/harness-hello/schedules`, { crons: ['every day'] })).status).toBe(400);
    expect(CronSchema.safeParse('0 0 * * MON').success).toBe(true);
    expect(CronSchema.safeParse('* * * *').success).toBe(false);
  });

  test('workers.dev toggle and custom domains', async () => {
    expect((await viewer.get(`${A}/workers/harness-hello/subdomain`)).body).toEqual({ enabled: true, previewsEnabled: false });
    expect((await owner.post(`${A}/workers/harness-hello/subdomain`, { enabled: false })).body.enabled).toBe(false);
    expect(h.audits('workers.subdomain.update').at(-1)!.summary).toContain('Disable');
    expect((await owner.post(`${A}/workers/harness-hello/subdomain`, { enabled: true })).body.enabled).toBe(true);
    expect(h.audits('workers.subdomain.update').at(-1)!.summary).toContain('Enable');

    const domains = await viewer.get(`${A}/workers/storefront-api/domains`);
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('service')).toBe('storefront-api');
    const seeded = catalogFor(nw).workers.find((w) => w.name === 'storefront-api')!.domains;
    expect(domains.body.domains).toEqual(seeded.map((d) => expect.objectContaining({ hostname: d.hostname, zoneName: d.zone })));
    const attach = await owner.post(`${A}/workers/harness-hello/domains`, { hostname: `edge.${apex.name}`, zoneId: apex.id });
    expect(attach.status).toBe(201);
    expect(h.calls.at(-1)!.body).toEqual({ hostname: `edge.${apex.name}`, service: 'harness-hello', zone_id: apex.id });
    expect((await owner.del(`${A}/workers/harness-hello/domains/${attach.body.domain.id}`)).status).toBe(200);
    expect((await viewer.get(`${A}/workers/harness-hello/domains`)).body.domains).toEqual([]);
  });

  test('zone routes: create, update, delete with audit', async () => {
    const base = `/api/zones/${apex.id}/workers/routes`;
    const created = await owner.post(base, { pattern: `${apex.name}/v2/*`, script: 'harness-hello' });
    expect(created.status).toBe(201);
    expect(h.calls.at(-1)!.body).toEqual({ pattern: `${apex.name}/v2/*`, script: 'harness-hello' });
    const id = created.body.route.id;
    const updated = await owner.put(`${base}/${id}`, { pattern: `${apex.name}/v3/*`, script: null });
    expect(updated.status).toBe(200);
    expect(h.calls.at(-1)!.body).toEqual({ pattern: `${apex.name}/v3/*` });
    expect((await owner.post(base, { pattern: `${apex.name}/ bad` })).status).toBe(400);
    expect((await owner.del(`${base}/${id}`)).status).toBe(200);
    expect((await cf('GET', `/zones/${apex.id}/workers/routes`)).map((r: any) => r.id)).not.toContain(id);
    expect(h.audits('workers.route.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });
    expect(h.audits('workers.route.delete')).toHaveLength(1);
  });

  test('deletes a Worker', async () => {
    const res = await owner.del(`${A}/workers/harness-hello`);
    expect(res.status).toBe(200);
    expect((await viewer.get(`${A}/workers`)).body.scripts.map((s: any) => s.id)).not.toContain('harness-hello');
    expect(h.audits('workers.script.delete').at(-1)).toMatchObject({ status: 'ok' });
    // Cloudflare errors are forwarded (and audited as failures).
    expect((await owner.del(`${A}/workers/harness-hello`)).status).toBe(502);
    expect(h.audits('workers.script.delete').at(-1)).toMatchObject({ status: 'error' });
  });
});
