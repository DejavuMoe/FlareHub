import type { DemoAccount } from './data';
import { fail, notFound, ok, page, route } from './router';
import { NOW, clone, hex, isoAgo, ms, newId, nowIso, pick, rng, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Workflows (`/accounts/{account_id}/workflows`). Northwind runs `order-fulfilment` (about 30 instances in mixed
// states with step histories) and a nightly cron workflow; Aurora has one small image pipeline; Kite has none.
// Instances list newest first with cursor pagination; status changes follow Cloudflare's rules (409 when the
// status does not allow them). Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Status = 'queued' | 'running' | 'paused' | 'errored' | 'terminated' | 'complete' | 'waitingForPause' | 'waiting' | 'rollingBack';
const STATUSES: Status[] = ['queued', 'running', 'paused', 'errored', 'terminated', 'complete', 'waitingForPause', 'waiting', 'rollingBack'];
const ID = /^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/;
const RESERVED = /^cf_[0-9a-f]{64}$/;

interface StepPlan {
  type: 'step' | 'sleep' | 'waitForEvent';
  name: string;
  /** Typical duration in seconds. */
  seconds: number;
  output?: (params: any) => unknown;
  eventType?: string;
  sensitive?: boolean;
  /** Errored instances fail at the first step that has one, after three attempts. */
  failure?: { name: string; message: string };
}

interface Instance {
  id: string;
  status: Status;
  created_on: string;
  modified_on: string;
  started_on: string | null;
  ended_on: string | null;
  version_id: string;
  trigger_source: 'api' | 'binding' | 'cron' | 'event';
  params: unknown;
  output: unknown;
  error: { name: string; message: string } | null;
  rollback: { outcome: 'complete' | 'failed'; error: null } | null;
  steps: unknown[];
}

interface Workflow {
  id: string;
  name: string;
  script_name: string;
  class_name: string;
  created_on: string;
  modified_on: string;
  schedules: Array<{ cron: string; next_instance: string }>;
  versions: unknown[];
  plan: StepPlan[];
  instances: Instance[];
}

const store = new Map<string, Workflow[]>();

const ORDER_STEPS: StepPlan[] = [
  { type: 'step', name: 'validate order', seconds: 1, output: (p) => ({ valid: true, lines: p.items.length }) },
  { type: 'step', name: 'reserve stock', seconds: 2, output: (p) => ({ reservation: `res_${hex(`res:${p.orderId}`, 10)}` }) },
  { type: 'step', name: 'charge card', seconds: 3, output: (p) => ({ chargeId: `ch_${hex(`ch:${p.orderId}`, 14)}`, amount: p.total }), sensitive: true,
    failure: { name: 'PaymentDeclinedError', message: 'Card declined: insufficient funds' } },
  { type: 'waitForEvent', name: 'wait for warehouse pick', seconds: 1800, eventType: 'warehouse-picked' },
  { type: 'sleep', name: 'hold for carrier pickup', seconds: 3600 },
  { type: 'step', name: 'create shipment', seconds: 2, output: (p) => ({ carrier: 'Example Freight', tracking: `EF${hex(`tr:${p.orderId}`, 10).toUpperCase()}` }) },
  { type: 'step', name: 'send confirmation email', seconds: 1, output: () => ({ delivered: true }) },
];

const REPORT_STEPS: StepPlan[] = [
  { type: 'step', name: 'collect sales', seconds: 40, output: () => ({ rows: 18234 }) },
  { type: 'step', name: 'render report', seconds: 12, output: () => ({ key: 'reports/daily.pdf' }), failure: { name: 'TimeoutError', message: 'Step timed out after 1 minute' } },
  { type: 'step', name: 'upload to R2', seconds: 3, output: () => ({ bytes: 482113 }) },
];

const IMAGE_STEPS: StepPlan[] = [
  { type: 'step', name: 'fetch original', seconds: 2, output: (p) => ({ key: p.key, bytes: 2_481_920 }) },
  { type: 'step', name: 'generate thumbnails', seconds: 6, output: () => ({ sizes: [320, 640, 1280] }), failure: { name: 'ImageDecodeError', message: 'Unsupported colour profile in uploads/shoot-4.jpg' } },
  { type: 'step', name: 'store variants', seconds: 2, output: () => ({ stored: 3 }) },
];

/** How a seeded instance ends up, in creation order (newest first). */
const ORDER_MIX: Status[] = [
  'queued', 'running', 'waiting', 'running', 'paused', 'complete', 'waiting', 'errored', 'complete', 'complete',
  'running', 'complete', 'terminated', 'complete', 'waiting', 'complete', 'errored', 'complete', 'paused', 'complete',
  'complete', 'waiting', 'complete', 'errored', 'complete', 'terminated', 'complete', 'complete', 'errored', 'complete',
];

const iso = (ms: number) => new Date(ms).toISOString();

function orderParams(seed: string) {
  const next = rng(seed);
  const items = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) => ({ sku: `NW-${100 + Math.floor(next() * 900)}`, qty: 1 + (i % 2) }));
  return {
    orderId: `NW-${10_000 + Math.floor(next() * 89_999)}`,
    customerId: `cus_${hex(`cus:${seed}`, 12)}`,
    items,
    total: Math.round((20 + next() * 380) * 100) / 100,
    currency: pick(next, ['USD', 'EUR', 'GBP']),
  };
}

/** Builds the step history of an instance that got as far as `reached` steps and ended in `status`. */
function history(plan: StepPlan[], params: any, status: Status, startMs: number, seed: string) {
  const next = rng(seed);
  const steps: unknown[] = [];
  const reached = status === 'complete' ? plan.length
    : status === 'queued' ? 0
      : status === 'errored' ? plan.findIndex((s) => s.failure) + 1
        : status === 'waiting' ? plan.findIndex((s) => s.type !== 'step') + 1 + (next() < 0.5 ? 1 : 0)
          : 1 + Math.floor(next() * (plan.length - 1));
  let at = startMs;
  for (let index = 0; index < Math.min(reached, plan.length); index++) {
    const s = plan[index]!;
    const last = index === reached - 1;
    const open = last && ['running', 'waiting', 'paused'].includes(status);
    const failed = last && status === 'errored';
    const took = s.seconds * 1000 * (0.6 + next() * 0.8);
    const start = iso(at);
    const end = open ? null : iso(at + took);
    if (s.type === 'step') {
      const attempts = failed ? [0, 1, 2].map((n) => ({
        start: iso(at + n * 10_000), end: iso(at + n * 10_000 + 1200), success: false,
        error: s.failure ?? { name: 'Error', message: 'Step failed' },
      })) : [{ start, end, success: open ? null : true, error: null }];
      steps.push({
        type: 'step', name: s.name, start, end: failed ? attempts.at(-1)!.end : end, success: open ? null : !failed,
        output: open || failed ? null : s.sensitive ? '[REDACTED]' : JSON.stringify(s.output?.(params) ?? null),
        attempts, config: { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '1 minute', ...(s.sensitive ? { sensitive: 'output' } : {}) },
      });
    } else if (s.type === 'sleep') {
      steps.push({ type: 'sleep', name: s.name, start, end: end ?? iso(at + s.seconds * 1000), finished: !open, error: null });
    } else {
      steps.push({
        type: 'waitForEvent', name: s.name, start, ...(open ? {} : { end, output: JSON.stringify({ picker: 'bay-7', pickedAt: end }) }),
        event_type: s.eventType, finished: !open, error: null,
      });
    }
    at += failed ? 30_000 : took;
  }
  if (status === 'terminated') steps.push({ type: 'termination', trigger: { source: 'api' } });
  return { steps, endMs: at };
}

function seedInstance(workflow: Workflow, index: number, status: Status, params: unknown, ageMinutes: number, trigger: Instance['trigger_source']): Instance {
  const seed = `${workflow.id}:${index}`;
  const created = NOW - ms.minutes(ageMinutes);
  const started = status === 'queued' ? null : created + 2000;
  const { steps, endMs } = history(workflow.plan, params, status, started ?? created, seed);
  const final = ['complete', 'errored', 'terminated'].includes(status);
  const failed = workflow.plan.find((s) => s.failure);
  let output: unknown = null;
  if (status === 'complete') {
    try {
      output = JSON.parse((steps.at(-2) as { output?: string } | undefined)?.output ?? 'null');
    } catch {
      output = null;
    }
  }
  return {
    id: trigger === 'cron' ? `cf_${hex(`cron:${seed}`, 64)}` : `${workflow.name.split('-')[0]}-${hex(`inst:${seed}`, 12)}`,
    status,
    created_on: iso(created),
    modified_on: iso(final ? endMs : Math.max(created, endMs)),
    started_on: started ? iso(started) : null,
    ended_on: final ? iso(endMs) : null,
    version_id: (workflow.versions[ageMinutes > 4 * 24 * 60 && workflow.versions.length > 1 ? 1 : 0] as { id: string }).id,
    trigger_source: trigger,
    params,
    output,
    error: status === 'errored' && failed ? { name: failed.failure!.name, message: `Step "${failed.name}" failed after 3 attempts: ${failed.failure!.message}` } : null,
    rollback: null,
    steps,
  };
}

function version(workflow: Pick<Workflow, 'id' | 'class_name'>, index: number, ageDays: number) {
  return {
    id: uuid(`wf-version:${workflow.id}:${index}`), workflow_id: workflow.id, class_name: workflow.class_name, language: 'javascript',
    created_on: isoAgo(ageDays * 86_400_000), modified_on: isoAgo(ageDays * 86_400_000), has_dag: index === 0,
    concurrency: { limit: 50 }, limits: { steps: 1024 }, default_retention: { success_retention: 3 * 86_400_000, error_retention: 30 * 86_400_000 },
  };
}

function workflow(account: DemoAccount, name: string, script: string, className: string, ageDays: number, plan: StepPlan[], versionAges: number[], schedules: Workflow['schedules'] = []): Workflow {
  const id = uuid(`workflow:${account.id}:${name}`);
  const base = { id, class_name: className };
  return {
    id, name, script_name: script, class_name: className, created_on: isoAgo(ageDays * 86_400_000), modified_on: isoAgo(versionAges[0]! * 86_400_000),
    schedules, plan, instances: [], versions: versionAges.map((age, index) => version(base, index, age)),
  };
}

function workflowsOf(account: DemoAccount): Workflow[] {
  let workflows = store.get(account.id);
  if (workflows) return workflows;
  workflows = [];
  if (account.key === 'northwind') {
    const orders = workflow(account, 'order-fulfilment', 'orders-api', 'OrderFulfilment', 120, ORDER_STEPS, [3, 18, 61]);
    orders.instances = ORDER_MIX.map((status, index) => seedInstance(orders, index, status, orderParams(`${account.id}:order:${index}`), 4 + index * 7 * 60 / 2 + index * 11, 'binding'));
    const tomorrow = new Date();
    tomorrow.setUTCHours(24 + 2, 0, 0, 0);
    const report = workflow(account, 'nightly-sales-report', 'reports-cron', 'NightlySalesReport', 45, REPORT_STEPS, [9], [{ cron: '0 2 * * *', next_instance: tomorrow.toISOString() }]);
    report.instances = Array.from({ length: 6 }, (_, index) => seedInstance(report, index, 'complete', {}, (index + 1) * 24 * 60 - 120, 'cron'));
    workflows.push(orders, report);
  } else if (account.key === 'aurora') {
    const images = workflow(account, 'image-pipeline', 'studio-media', 'ImagePipeline', 30, IMAGE_STEPS, [5, 22]);
    images.instances = (['complete', 'complete', 'running', 'errored'] as Status[]).map((status, index) =>
      seedInstance(images, index, status, { key: `uploads/shoot-${index + 1}.jpg` }, 30 + index * 300, 'api'));
    workflows.push(images);
  }
  store.set(account.id, workflows);
  return workflows;
}

function find(account: DemoAccount, name: string): Workflow {
  return workflowsOf(account).find((item) => item.name === name) ?? notFound('Workflow');
}

function findInstance(workflow: Workflow, id: string): Instance {
  return workflow.instances.find((item) => item.id === id) ?? notFound('Instance');
}

function listed(workflow: Workflow) {
  const instances: Record<string, number> = {};
  for (const instance of workflow.instances) instances[instance.status] = (instances[instance.status] ?? 0) + 1;
  const triggered = workflow.instances.reduce<string | null>((latest, i) => (!latest || i.created_on > latest ? i.created_on : latest), null);
  return {
    id: workflow.id, name: workflow.name, script_name: workflow.script_name, class_name: workflow.class_name, created_on: workflow.created_on,
    modified_on: workflow.modified_on, triggered_on: triggered, instances, schedules: clone(workflow.schedules), script_deleted: false, jurisdiction: null,
  };
}

const summary = (instance: Instance) => ({
  id: instance.id, status: instance.status, created_on: instance.created_on, modified_on: instance.modified_on, started_on: instance.started_on,
  ended_on: instance.ended_on, version_id: instance.version_id, workflow_id: '', trigger_source: instance.trigger_source, trigger: { source: instance.trigger_source },
});

const encodeCursor = (offset: number) => Buffer.from(`o:${offset}`).toString('base64url');
function decodeCursor(cursor: string | null): number {
  if (!cursor) return 0;
  const match = /^o:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (!match) fail(400, 10021, 'Invalid cursor');
  return Number(match[1]);
}

const touch = (instance: Instance, status: Status) => {
  instance.status = status;
  instance.modified_on = nowIso();
};

export function registerWorkflowRoutes(): void {
  route('GET', '/accounts/:accountId/workflows', (req) => {
    const perPage = Number(req.query.get('per_page') ?? 10);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) fail(400, 10001, 'per_page must be between 1 and 100');
    const search = req.query.get('search')?.toLowerCase();
    const items = workflowsOf(req.account).filter((w) => !search || w.name.toLowerCase().includes(search)).map(listed);
    return page(items, req.query, 10);
  });
  route('GET', '/accounts/:accountId/workflows/:name', (req) => listed(find(req.account, req.params.name!)));
  route('DELETE', '/accounts/:accountId/workflows/:name', (req) => {
    const list = workflowsOf(req.account);
    list.splice(list.indexOf(find(req.account, req.params.name!)), 1);
    return { status: 'ok', success: true };
  });
  route('GET', '/accounts/:accountId/workflows/:name/versions', (req) => page(clone(find(req.account, req.params.name!).versions), req.query, 10));
  route('GET', '/accounts/:accountId/workflows/:name/versions/:versionId', (req) =>
    clone(find(req.account, req.params.name!).versions.find((v) => (v as { id: string }).id === req.params.versionId) ?? notFound('Version')));

  route('GET', '/accounts/:accountId/workflows/:name/instances', (req) => {
    const workflow = find(req.account, req.params.name!);
    const status = req.query.get('status');
    if (status && !STATUSES.includes(status as Status)) fail(400, 10001, `status must be one of ${STATUSES.join(', ')}`);
    const perPage = Number(req.query.get('per_page') ?? 50);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) fail(400, 10001, 'per_page must be between 1 and 100');
    const direction = req.query.get('direction') === 'asc' ? 1 : -1;
    const items = workflow.instances.filter((i) => !status || i.status === status)
      .sort((a, b) => direction * a.created_on.localeCompare(b.created_on));
    const offset = decodeCursor(req.query.get('cursor'));
    const slice = items.slice(offset, offset + perPage);
    const more = offset + perPage < items.length;
    return ok(slice.map(summary), { result_info: { count: slice.length, per_page: perPage, total_count: items.length, ...(more ? { cursor: encodeCursor(offset + perPage) } : {}) } });
  });

  route('POST', '/accounts/:accountId/workflows/:name/instances', (req) => {
    const workflow = find(req.account, req.params.name!);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (body.instance_id !== undefined) {
      const id = body.instance_id;
      if (typeof id !== 'string' || !id || id.length > 100 || !ID.test(id) || RESERVED.test(id)) fail(400, 10001, 'instance_id is not a valid instance id');
      if (workflow.instances.some((i) => i.id === id)) fail(409, 10002, `An instance with id ${id} already exists`);
    }
    let params: unknown = {};
    if (body.params !== undefined) {
      if (typeof body.params !== 'string') fail(400, 10003, 'params must be a JSON-encoded string');
      try {
        params = JSON.parse(body.params as string);
      } catch {
        fail(400, 10003, 'params is not valid JSON');
      }
    }
    const now = nowIso();
    const id = (body.instance_id as string | undefined) ?? newId('workflow-instance', 32);
    const versionId = (workflow.versions[0] as { id: string }).id;
    // Picked up at once: the first step is already running when the instance is next read.
    const first = workflow.plan[0]!;
    workflow.instances.push({
      id, status: 'running', created_on: now, modified_on: now, started_on: now, ended_on: null, version_id: versionId, trigger_source: 'api',
      params, output: null, error: null, rollback: null,
      steps: [{ type: 'step', name: first.name, start: now, end: null, success: null, output: null, attempts: [{ start: now, end: null, success: null, error: null }], config: { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '1 minute' } }],
    });
    return { id, status: 'queued', version_id: versionId, workflow_id: workflow.id, trigger_source: 'api' };
  });

  route('GET', '/accounts/:accountId/workflows/:name/instances/:instanceId', (req) => {
    const workflow = find(req.account, req.params.name!);
    const instance = findInstance(workflow, req.params.instanceId!);
    const steps = req.query.get('order') === 'desc' ? [...instance.steps].reverse() : instance.steps;
    const final = ['complete', 'errored', 'terminated'].includes(instance.status);
    return clone({
      status: instance.status, params: instance.params, output: instance.output ?? '', error: instance.error, rollback: instance.rollback,
      queued: instance.created_on, start: instance.started_on, end: instance.ended_on, versionId: instance.version_id,
      success: final ? instance.status === 'complete' : null, trigger: { source: instance.trigger_source },
      step_count: instance.steps.length, steps: req.query.get('simple') === 'true' ? [] : steps,
      ...(instance.trigger_source === 'cron' ? { schedule: { cron: workflow.schedules[0]?.cron ?? '0 2 * * *', scheduledTime: Date.parse(instance.created_on) } } : {}),
    });
  });

  route('PATCH', '/accounts/:accountId/workflows/:name/instances/:instanceId/status', (req) => {
    const workflow = find(req.account, req.params.name!);
    const instance = findInstance(workflow, req.params.instanceId!);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { status?: string; rollback?: unknown; from?: { name?: unknown } };
    const refuse = (what: string): never => fail(409, 10409, `Cannot ${what} an instance that is ${instance.status}`);
    switch (body.status) {
      case 'pause':
        if (!['queued', 'running', 'waiting'].includes(instance.status)) refuse('pause');
        touch(instance, 'paused');
        break;
      case 'resume':
        if (!['paused', 'waitingForPause'].includes(instance.status)) refuse('resume');
        touch(instance, 'running');
        break;
      case 'terminate':
        if (['complete', 'errored', 'terminated', 'rollingBack'].includes(instance.status)) refuse('terminate');
        touch(instance, 'terminated');
        instance.ended_on = instance.modified_on;
        instance.steps.push({ type: 'termination', trigger: { source: 'api' } });
        if (body.rollback === true) instance.rollback = { outcome: 'complete', error: null };
        break;
      case 'restart': {
        if (['queued', 'rollingBack'].includes(instance.status)) refuse('restart');
        let keep = 0;
        if (body.from) {
          if (typeof body.from.name !== 'string' || !body.from.name) fail(400, 10001, 'from.name is required');
          keep = instance.steps.findIndex((s) => (s as { name?: string }).name === body.from!.name);
          if (keep < 0) fail(400, 10004, `Step ${body.from.name} not found in this instance`);
        }
        instance.steps = instance.steps.slice(0, keep).filter((s) => (s as { type: string }).type !== 'termination');
        touch(instance, 'queued');
        Object.assign(instance, { ended_on: null, error: null, output: null, rollback: null, started_on: null });
        break;
      }
      default:
        fail(400, 10001, 'status must be pause, resume, terminate or restart');
    }
    return { status: instance.status, timestamp: instance.modified_on };
  });
}

/** Tests: forgets every change so the next read seeds the fixture again. */
export function resetWorkflowFake(): void {
  store.clear();
}
