import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Workflows against the demo's fake Cloudflare: Northwind runs `order-fulfilment` (30 instances in mixed states)
// and a nightly cron workflow; Aurora has one image pipeline; Kite has none.
const h = await demoHarness('workflows');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/workflows`;
const orders = `${base(northwind.id)}/order-fulfilment`;

const owner = await h.owner('northwind', 'aurora', 'kite');
// Workflows are a Developer Platform product: changes need `platform:write`, which operators do not hold.
const operator = await h.user('operator', { account: northwind.id });
const admin = await h.user('admin', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const { resetWorkflowFake } = await import('../demo/fake-workflows');

afterAll(() => {
  // Started instances and the deleted workflow are put back for the next test file.
  resetWorkflowFake();
  h.cleanup();
});

describe('Workflows', () => {
  test('lists workflows with instance counts; empty and out-of-scope accounts', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.workflows.map((w: any) => w.name)).toEqual(['nightly-sales-report', 'order-fulfilment']);
    const fulfilment = res.body.workflows[1];
    expect(fulfilment).toMatchObject({ scriptName: 'orders-api', className: 'OrderFulfilment', scriptDeleted: false });
    expect(Object.values(fulfilment.instances).reduce((sum: number, n: any) => sum + n, 0)).toBe(30);
    expect(fulfilment.instances.errored).toBeGreaterThan(0);
    expect(res.body.workflows[0].schedules[0]).toMatchObject({ cron: '0 2 * * *' });
    expect((await owner.get(base(kite.id))).body).toEqual({ available: true, workflows: [] });
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('a refusal from Cloudflare is an unavailable state, not an error', async () => {
    const restore = h.override('GET', /\/workflows$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await owner.get(base(aurora.id));
    restore();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, reason: 'permission', workflows: [] });
  });

  test('workflow detail, versions and instances by status with a cursor', async () => {
    expect((await viewer.get(orders)).body.workflow.name).toBe('order-fulfilment');
    expect((await viewer.get(`${base(northwind.id)}/nope`)).status).toBe(404);
    const versions = (await viewer.get(`${orders}/versions`)).body.versions;
    expect(versions).toHaveLength(3);
    expect(versions[0]).toMatchObject({ language: 'javascript', hasDag: true, concurrencyLimit: 50 });

    const first = await viewer.get(`${orders}/instances?perPage=10`);
    expect(first.status).toBe(200);
    expect(first.body.instances).toHaveLength(10);
    expect(first.body.totalCount).toBe(30);
    expect(first.body.cursor).toBeTruthy();
    const second = await viewer.get(`${orders}/instances?perPage=10&cursor=${encodeURIComponent(first.body.cursor)}`);
    expect(second.body.instances.some((i: any) => first.body.instances.some((seen: any) => seen.id === i.id))).toBe(false);
    expect(h.calls.at(-1)!.search).toContain('direction=desc');

    const errored = await viewer.get(`${orders}/instances?status=errored`);
    expect(errored.body.instances.length).toBeGreaterThan(0);
    expect(errored.body.instances.every((i: any) => i.status === 'errored')).toBe(true);
    expect((await viewer.get(`${orders}/instances?status=exploded`)).status).toBe(400);
  });

  test('instance detail: params, error and a typed step history', async () => {
    const errored = (await viewer.get(`${orders}/instances?status=errored`)).body.instances[0];
    const res = await viewer.get(`${orders}/instances/${errored.id}`);
    expect(res.status).toBe(200);
    const instance = res.body.instance;
    expect(instance).toMatchObject({ id: errored.id, status: 'errored', success: false, triggerSource: 'binding' });
    expect(instance.params.orderId).toMatch(/^NW-/);
    expect(instance.error).toMatchObject({ name: 'PaymentDeclinedError' });
    const charge = instance.steps.find((s: any) => s.name === 'charge card');
    expect(charge).toMatchObject({ type: 'step', success: false, sensitive: true, retries: { limit: 3, backoff: 'exponential' } });
    expect(charge.attempts).toHaveLength(3);

    const complete = (await viewer.get(`${orders}/instances?status=complete&perPage=1`)).body.instances[0];
    const done = (await viewer.get(`${orders}/instances/${complete.id}`)).body.instance;
    expect(done.steps.map((s: any) => s.type)).toEqual(['step', 'step', 'step', 'waitForEvent', 'sleep', 'step', 'step']);
    expect(done.steps.find((s: any) => s.name === 'charge card').output).toBe('[REDACTED]');
    expect(done.output).toMatchObject({ carrier: 'Example Freight' });
    expect((await viewer.get(`${orders}/instances/missing-1`)).status).toBe(404);
  });

  test('starting an instance validates its parameters before Cloudflare sees them', async () => {
    const before = h.writes('/workflows/').length;
    const url = `${orders}/instances`;
    expect((await viewer.post(url, { params: '{}' })).status).toBe(403);
    expect((await operator.post(url, { params: '{}' })).status).toBe(403);
    const bad = await admin.post(url, { instanceId: '-leading-dash', params: '{"orderId": ', locationHint: 'mars' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['instanceId', 'params', 'locationHint']));
    expect(bad.body.issues.find((issue: any) => issue.path === 'params').params).toEqual({ key: 'json' });
    expect((await admin.post(url, { instanceId: `cf_${'a'.repeat(64)}` })).body.issues[0].params).toEqual({ key: 'workflowInstanceId' });
    expect((await admin.post(url, { surprise: true })).status).toBe(400);
    expect(h.writes('/workflows/')).toHaveLength(before);
  });

  test('starts an instance; the audit summary never holds its parameters', async () => {
    const params = { orderId: 'NW-77777', customer: { email: 'private@customer.example' } };
    const res = await admin.post(`${orders}/instances`, { instanceId: 'verify-run-1', params: JSON.stringify(params, null, 2), locationHint: 'weur' });
    expect(res.status).toBe(201);
    expect(res.body.instance).toMatchObject({ id: 'verify-run-1', status: 'queued' });
    expect(h.writes('/instances').at(-1)).toMatchObject({ method: 'POST', body: { instance_id: 'verify-run-1', params: JSON.stringify(params), location_hint: 'weur' } });
    const audit = h.audits('workflow.instance.create').at(-1)!;
    expect(audit).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(audit.summary).toContain('verify-run-1');
    expect(audit.summary).not.toContain('private@customer.example');
    expect(audit.summary).not.toContain('NW-77777');
    // A duplicate id is Cloudflare's to refuse.
    const again = await admin.post(`${orders}/instances`, { instanceId: 'verify-run-1' });
    expect(again.status).toBe(502);
    expect(h.audits('workflow.instance.create').at(-1)).toMatchObject({ status: 'error' });

    const detail = (await viewer.get(`${orders}/instances/verify-run-1`)).body.instance;
    expect(detail).toMatchObject({ status: 'running', params });
  });

  test('pause, resume, restart and terminate follow the status; refusals pass through', async () => {
    const url = `${orders}/instances/verify-run-1/status`;
    expect((await viewer.patch(url, { action: 'pause' })).status).toBe(403);
    expect((await admin.patch(url, { action: 'explode' })).status).toBe(400);
    const paused = await admin.patch(url, { action: 'pause' });
    expect(paused.status).toBe(200);
    expect(paused.body.status).toBe('paused');
    expect(h.writes('/status').at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'pause' } });
    expect((await admin.patch(url, { action: 'pause' })).status).toBe(409);
    expect(h.audits('workflow.instance.pause').map((a) => a.status)).toEqual(['ok', 'error']);
    expect((await admin.patch(url, { action: 'resume' })).body.status).toBe('running');

    const restarted = await admin.patch(url, { action: 'restart', from: { name: 'validate order', type: 'do' } });
    expect(restarted.body.status).toBe('queued');
    expect(h.writes('/status').at(-1)!.body).toEqual({ status: 'restart', from: { name: 'validate order', type: 'do' } });
    expect(h.audits('workflow.instance.restart').at(-1)!.summary).toContain('from step validate order');

    const terminated = await admin.patch(url, { action: 'terminate', rollback: true });
    expect(terminated.body.status).toBe('terminated');
    expect(h.writes('/status').at(-1)!.body).toEqual({ status: 'terminate', rollback: true });
    expect(h.audits('workflow.instance.terminate').at(-1)!.summary).toContain('with rollback');
    const detail = (await viewer.get(`${orders}/instances/verify-run-1`)).body.instance;
    expect(detail.steps.at(-1)).toEqual({ type: 'termination', source: 'api' });
    expect((await admin.patch(url, { action: 'terminate' })).status).toBe(409);
  });

  test('deletes a workflow (Aurora) with write access only', async () => {
    const url = `${base(aurora.id)}/image-pipeline`;
    const auroraViewer = await h.user('viewer', { account: aurora.id });
    expect((await auroraViewer.del(url)).status).toBe(403);
    expect((await admin.del(url)).status).toBeGreaterThanOrEqual(403);
    expect((await owner.del(url)).status).toBe(204);
    expect(h.audits('workflow.delete').at(-1)).toMatchObject({ status: 'ok', summary: 'Deleted Workflow image-pipeline (Worker studio-media, 4 instances)' });
    expect((await owner.get(base(aurora.id))).body.workflows).toEqual([]);
    expect((await owner.del(url)).status).toBe(404);
  });
});
