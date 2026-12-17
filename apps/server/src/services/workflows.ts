import type {
  CreateWorkflowInstanceInput, WorkflowError, WorkflowInstance, WorkflowInstanceAction, WorkflowInstanceStatus, WorkflowInstanceSummary,
  WorkflowInstancePage, WorkflowInstanceQuery, WorkflowList, WorkflowStep, WorkflowSummary, WorkflowTriggerSource, WorkflowVersion,
} from '@flarehub/shared';
import { CreateWorkflowInstanceSchema, WORKFLOW_INSTANCE_STATUSES, WORKFLOW_TRIGGER_SOURCES, WorkflowInstanceActionSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { productRefusal } from './ai-common';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Workflows of an account (`/accounts/{account_id}/workflows`): the workflows bound to Workers, their deployed
 * versions, and their instances with step histories. Instance parameters and outputs are the customer's data: they
 * are shown to readers but never written into an audit summary.
 */

type Raw = Record<string, unknown>;
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const bool = (value: unknown) => (typeof value === 'boolean' ? value : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;
const duration = (value: unknown) => (typeof value === 'number' ? `${value} ms` : str(value));

const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const workflowsPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/workflows${suffix}`);
const workflowPath = (ctx: AccountContext, name: string, suffix = '') => workflowsPath(ctx, `/${encodeURIComponent(name)}${suffix}`);
const instancePath = (ctx: AccountContext, name: string, id: string, suffix = '') =>
  workflowPath(ctx, name, `/instances/${encodeURIComponent(id)}${suffix}`);
const PER_PAGE = 100;
const MAX_PAGES = 20;

// =======================================================================================
// Views
// =======================================================================================

export function serializeWorkflow(raw: unknown): WorkflowSummary | null {
  const r = obj(raw);
  const name = str(r.name);
  if (!name) return null;
  const instances: WorkflowSummary['instances'] = {};
  for (const [status, count] of Object.entries(obj(r.instances))) {
    if ((WORKFLOW_INSTANCE_STATUSES as readonly string[]).includes(status) && typeof count === 'number') instances[status as WorkflowInstanceStatus] = count;
  }
  return {
    name,
    id: str(r.id) ?? name,
    scriptName: str(r.script_name) ?? '',
    className: str(r.class_name) ?? '',
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    triggeredOn: str(r.triggered_on),
    scriptDeleted: r.script_deleted === true,
    jurisdiction: str(r.jurisdiction),
    schedules: (Array.isArray(r.schedules) ? r.schedules : []).map(obj).filter((s) => str(s.cron))
      .map((s) => ({ cron: str(s.cron)!, nextInstance: str(s.next_instance) })),
    instances,
  };
}

export function serializeVersion(raw: unknown): WorkflowVersion | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const retention = obj(r.default_retention);
  return {
    id,
    className: str(r.class_name) ?? '',
    language: str(r.language),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    hasDag: r.has_dag === true,
    concurrencyLimit: num(obj(r.concurrency).limit),
    stepLimit: num(obj(r.limits).steps),
    successRetentionMs: num(retention.success_retention),
    errorRetentionMs: num(retention.error_retention),
  };
}

const status = (value: unknown) => oneOf(WORKFLOW_INSTANCE_STATUSES, value, 'queued');
const triggerSource = (raw: Raw): WorkflowTriggerSource =>
  oneOf(WORKFLOW_TRIGGER_SOURCES, obj(raw.trigger).source ?? raw.trigger_source, 'unknown');

export function serializeInstanceSummary(raw: unknown): WorkflowInstanceSummary | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    status: status(r.status),
    createdOn: str(r.created_on),
    startedOn: str(r.started_on),
    endedOn: str(r.ended_on),
    modifiedOn: str(r.modified_on),
    versionId: str(r.version_id),
    triggerSource: triggerSource(r),
  };
}

function error(value: unknown): WorkflowError | null {
  const e = obj(value);
  const message = str(e.message);
  const name = str(e.name);
  return message || name ? { name: name ?? 'Error', message: message ?? '' } : null;
}

function step(raw: unknown): WorkflowStep | null {
  const r = obj(raw);
  const name = str(r.name) ?? '';
  switch (r.type) {
    case 'step':
    case 'rollback': {
      const config = obj(r.config);
      const retries = obj(config.retries);
      return {
        type: r.type,
        name,
        start: str(r.start),
        end: str(r.end),
        success: bool(r.success),
        output: typeof r.output === 'string' ? r.output : null,
        attempts: (Array.isArray(r.attempts) ? r.attempts : []).map(obj)
          .map((a) => ({ start: str(a.start), end: str(a.end), success: bool(a.success), error: error(a.error) })),
        retries: { limit: num(retries.limit), delay: duration(retries.delay), backoff: str(retries.backoff) },
        timeout: duration(config.timeout),
        sensitive: config.sensitive === 'output',
      };
    }
    case 'sleep':
      return { type: 'sleep', name, start: str(r.start), end: str(r.end), finished: r.finished === true, error: error(r.error) };
    case 'waitForEvent':
      return {
        type: 'waitForEvent', name, start: str(r.start), end: str(r.end), finished: r.finished === true,
        eventType: str(r.event_type), output: typeof r.output === 'string' ? r.output : null, error: error(r.error),
      };
    case 'termination':
      return { type: 'termination', source: str(obj(r.trigger).source) ?? 'unknown' };
    default:
      return null;
  }
}

export function serializeInstance(id: string, raw: unknown): WorkflowInstance {
  const r = obj(raw);
  const steps = (Array.isArray(r.steps) ? r.steps : []).map(step).filter((s): s is WorkflowStep => s !== null);
  const rollback = r.rollback && typeof r.rollback === 'object' ? obj(r.rollback) : null;
  const schedule = r.schedule && typeof r.schedule === 'object' ? obj(r.schedule) : null;
  return {
    id,
    status: status(r.status),
    versionId: str(r.versionId) ?? str(r.version_id),
    triggerSource: triggerSource(r),
    queued: str(r.queued),
    start: str(r.start),
    end: str(r.end),
    success: bool(r.success),
    params: r.params ?? null,
    output: r.output ?? null,
    error: error(r.error),
    rollback: rollback ? { outcome: str(rollback.outcome) ?? 'unknown', error: error(rollback.error) } : null,
    schedule: schedule && str(schedule.cron) ? { cron: str(schedule.cron)!, scheduledTime: num(schedule.scheduledTime) } : null,
    stepCount: num(r.step_count) ?? steps.length,
    steps,
  };
}

// =======================================================================================
// Reads
// =======================================================================================

/** Every workflow of the account; a refusal (product off, missing permission) is reported, not raised. */
export async function listWorkflows(ctx: AccountContext): Promise<WorkflowList> {
  const workflows: WorkflowSummary[] = [];
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await cfFetch<unknown[]>(ctx.auth, workflowsPath(ctx), { priority: ctx.priority, query: { page, per_page: PER_PAGE } });
      const batch = Array.isArray(res.result) ? res.result : [];
      workflows.push(...batch.map(serializeWorkflow).filter((w): w is WorkflowSummary => w !== null));
      const info = res.result_info as { total_pages?: number } | undefined;
      if (batch.length < PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
    }
  } catch (err) {
    const refusal = productRefusal(err);
    if (refusal) return { ...refusal, workflows: [] };
    throw err;
  }
  workflows.sort((a, b) => a.name.localeCompare(b.name));
  return { available: true, workflows };
}

async function read<T>(ctx: AccountContext, path: string, what: string, query?: Record<string, string | number | undefined>): Promise<{ result: T; info: Raw }> {
  try {
    const res = await cfFetch<T>(ctx.auth, path, { priority: ctx.priority, query });
    return { result: res.result, info: obj(res.result_info) };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `${what} not found`);
    throw err;
  }
}

export async function getWorkflow(ctx: AccountContext, name: string): Promise<WorkflowSummary> {
  const workflow = serializeWorkflow((await read<unknown>(ctx, workflowPath(ctx, name), 'Workflow')).result);
  if (!workflow) throw new ApiError(404, 'Workflow not found');
  return workflow;
}

export async function listVersions(ctx: AccountContext, name: string): Promise<WorkflowVersion[]> {
  const versions: WorkflowVersion[] = [];
  for (let page = 1; page <= 5; page++) {
    const { result, info } = await read<unknown[]>(ctx, workflowPath(ctx, name, '/versions'), 'Workflow', { page, per_page: PER_PAGE });
    const batch = Array.isArray(result) ? result : [];
    versions.push(...batch.map(serializeVersion).filter((v): v is WorkflowVersion => v !== null));
    if (batch.length < PER_PAGE || (typeof info.total_pages === 'number' && page >= info.total_pages)) break;
  }
  return versions.sort((a, b) => (b.createdOn ?? '').localeCompare(a.createdOn ?? ''));
}

/** One page of instances, newest first; `cursor` continues where the previous page stopped. */
export async function listInstances(ctx: AccountContext, name: string, query: WorkflowInstanceQuery): Promise<WorkflowInstancePage> {
  const { result, info } = await read<unknown[]>(ctx, workflowPath(ctx, name, '/instances'), 'Workflow', {
    per_page: query.perPage, direction: 'desc', status: query.status, cursor: query.cursor,
  });
  const instances = (Array.isArray(result) ? result : []).map(serializeInstanceSummary).filter((i): i is WorkflowInstanceSummary => i !== null);
  return {
    instances,
    cursor: str(info.cursor),
    totalCount: num(info.total_count),
  };
}

export async function getInstance(ctx: AccountContext, name: string, id: string): Promise<WorkflowInstance> {
  const { result } = await read<unknown>(ctx, instancePath(ctx, name, id), 'Workflow instance', { order: 'asc' });
  return serializeInstance(id, result);
}

// =======================================================================================
// Writes
// =======================================================================================

/** Starts an instance. The summary says whether parameters were sent, never what they hold. */
export async function createInstance(ctx: AccountContext, actor: Actor, name: string, input: CreateWorkflowInstanceInput) {
  const parsed = CreateWorkflowInstanceSchema.parse(input);
  const params = parsed.params?.trim() ? parsed.params : undefined;
  const body = {
    ...(parsed.instanceId ? { instance_id: parsed.instanceId } : {}),
    // Cloudflare takes the parameters JSON-encoded; normalising them drops formatting only.
    ...(params ? { params: JSON.stringify(JSON.parse(params)) } : {}),
    ...(parsed.locationHint ? { location_hint: parsed.locationHint } : {}),
  };
  const summary = `Started an instance${parsed.instanceId ? ` ${parsed.instanceId}` : ''} of Workflow ${name} ${params ? `with ${body.params!.length} bytes of parameters` : 'without parameters'}`;
  return auditedWrite({ actor, action: 'workflow.instance.create', targetScope: scope(ctx), summary, secret: ctx.auth.secret }, async () => {
    const res = await cfFetch<unknown>(ctx.auth, workflowPath(ctx, name, '/instances'), { priority: ctx.priority, method: 'POST', body });
    const created = serializeInstanceSummary(res.result);
    if (!created) throw new ApiError(502, 'Cloudflare did not return the new instance');
    return created;
  });
}

const PAST = { pause: 'Paused', resume: 'Resumed', terminate: 'Terminated', restart: 'Restarted' } as const;

/** Pauses, resumes, terminates or restarts an instance; Cloudflare answers 409 when its status does not allow it. */
export async function changeInstance(ctx: AccountContext, actor: Actor, name: string, id: string, input: WorkflowInstanceAction) {
  const parsed = WorkflowInstanceActionSchema.parse(input);
  const body = parsed.action === 'terminate' ? { status: 'terminate', ...(parsed.rollback ? { rollback: true } : {}) }
    : parsed.action === 'restart' ? { status: 'restart', ...(parsed.from ? { from: { name: parsed.from.name, ...(parsed.from.type ? { type: parsed.from.type } : {}) } } : {}) }
      : { status: parsed.action };
  const detail = parsed.action === 'terminate' && parsed.rollback ? ' with rollback'
    : parsed.action === 'restart' && parsed.from ? ` from step ${parsed.from.name}` : '';
  return auditedWrite(
    { actor, action: `workflow.instance.${parsed.action}`, targetScope: scope(ctx), summary: `${PAST[parsed.action]} instance ${id} of Workflow ${name}${detail}`, secret: ctx.auth.secret },
    async () => {
      try {
        const res = await cfFetch<unknown>(ctx.auth, instancePath(ctx, name, id, '/status'), { priority: ctx.priority, method: 'PATCH', body });
        const r = obj(res.result);
        return { status: status(r.status), timestamp: str(r.timestamp) };
      } catch (err) {
        if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Workflow instance not found');
        if (err instanceof CloudflareApiError && err.status === 409) throw new ApiError(409, `Cloudflare refused: ${err.message}`);
        throw err;
      }
    }
  );
}

/** Deletes a workflow with all its instances and their history. */
export async function deleteWorkflow(ctx: AccountContext, actor: Actor, name: string): Promise<void> {
  const current = await getWorkflow(ctx, name);
  const count = Object.values(current.instances).reduce((sum, n) => sum + (n ?? 0), 0);
  await auditedWrite(
    { actor, action: 'workflow.delete', targetScope: scope(ctx), summary: `Deleted Workflow ${name} (Worker ${current.scriptName}, ${count} instances)`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, workflowPath(ctx, name), { priority: ctx.priority, method: 'DELETE' })
  );
}
