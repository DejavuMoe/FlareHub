/**
 * Workers and Pages (compute) operations for the Developer Platform pages.
 * Shared account plumbing (context, redaction, audit) lives in ./dev-platform.
 *
 * Every endpoint used here was checked against the Cloudflare OpenAPI schema (method, path,
 * body shape and pagination limits). Secret values (Worker secrets, Pages `secret_text`
 * variables, web analytics tokens) are write-only: they are forwarded to Cloudflare and never
 * returned, logged or audited.
 */
import { formatted, pattern } from '@flarehub/shared';
import { z } from 'zod';
import { cfFetch, CloudflareApiError, type CfAuth, type CfResultInfo } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import {
  accountPath, cfRaw, pageInfo, readCapped, redactBinding, redactEnvVars, seg, str, stripSensitive,
  type AccountContext, type RawRequest,
} from './dev-platform';

// =======================================================================================
// Limits (from the Cloudflare OpenAPI schema)
// =======================================================================================

/** `GET /accounts/{account_id}/pages/projects`: `per_page` maximum is 10. */
export const PAGES_PROJECTS_MAX_PER_PAGE = 10;
/** `GET …/pages/projects/{project_name}/deployments`: no documented maximum; stay conservative. */
export const PAGES_DEPLOYMENTS_MAX_PER_PAGE = 25;
/** `GET …/pages/projects/{project_name}/domains`: `per_page` maximum is 25. */
export const PAGES_DOMAINS_MAX_PER_PAGE = 25;
/** `GET …/workers/scripts/{script_name}/deployments`: `per_page` maximum is 100. */
export const WORKER_DEPLOYMENTS_MAX_PER_PAGE = 100;
/** `GET …/workers/scripts/{script_name}/versions`: no documented maximum; stay conservative. */
export const WORKER_VERSIONS_MAX_PER_PAGE = 100;
/** Script content shown in the code viewer (and editable) is capped at this many bytes. */
export const SCRIPT_CONTENT_LIMIT_BYTES = 1024 * 1024;
/** Build log lines returned to the browser. */
export const PAGES_LOG_MAX_LINES = 5000;

const clamp = (value: number, max: number) => Math.max(1, Math.min(Math.trunc(value) || 1, max));

// =======================================================================================
// Input validation (shared by routes and tests)
// =======================================================================================

/** Worker script names (schema: `^[a-z0-9_][a-z0-9-_]*$`); 63 chars so they fit a workers.dev label. */
export const WorkerNameSchema = z.string().trim().min(1).max(63).regex(...pattern('workerName'));
/** Pages project names (schema: `^[a-z0-9][a-z0-9-]*$`). */
export const PagesProjectNameSchema = z.string().trim().min(1).max(63).regex(...pattern('pagesProjectName'));
const CompatibilityDateSchema = formatted('isoDate');
const CompatibilityFlagsSchema = z.array(z.string().trim().min(1).max(100).regex(/^[a-z0-9_]+$/, {
  message: 'Flags use lowercase letters, digits and "_"',
})).max(50);
/** Binding / environment variable names: JavaScript identifiers. */
const VarNameSchema = z.string().trim().min(1).max(128).regex(...pattern('varName'));
const VarValueSchema = z.string().max(65_536);
/** Custom domains of Pages projects and Workers. */
const HostnameSchema = z.string().trim().toLowerCase().min(3).max(253).regex(...pattern('hostname'));
/** Five-field cron expression (Cloudflare Cron Triggers syntax). */
export const CronSchema = z.string().trim().min(9).max(100).refine(
  (value) => {
    const fields = value.split(/\s+/);
    return fields.length === 5 && fields.every((field) => /^[0-9A-Za-z*/,\-?#LW]+$/.test(field));
  },
  { message: 'Use five fields: minute hour day-of-month month day-of-week' },
);

export const CreateWorkerSchema = z.object({
  name: WorkerNameSchema,
  compatibilityDate: CompatibilityDateSchema.optional(),
  /** Make the new Worker reachable on the account's workers.dev subdomain. */
  enableWorkersDev: z.boolean().default(true),
});
export type CreateWorkerInput = z.infer<typeof CreateWorkerSchema>;

export const WorkerSettingsPatchSchema = z.object({
  compatibilityDate: CompatibilityDateSchema.optional(),
  compatibilityFlags: CompatibilityFlagsSchema.optional(),
  usageModel: z.enum(['standard', 'bundled', 'unbound']).optional(),
  logpush: z.boolean().optional(),
  observability: z.object({
    enabled: z.boolean(),
    headSamplingRate: z.number().min(0).max(1).optional(),
  }).optional(),
  tailConsumers: z.array(WorkerNameSchema).max(20).optional(),
}).refine((value) => Object.values(value).some((v) => v !== undefined), { message: 'Nothing to update' });
export type WorkerSettingsPatch = z.infer<typeof WorkerSettingsPatchSchema>;

export const WorkerVarSchema = z.object({
  type: z.enum(['plain_text', 'json']),
  value: VarValueSchema,
});
export const WorkerSecretSchema = z.object({
  name: VarNameSchema,
  value: z.string().min(1).max(65_536),
});
export const WorkerDeploySchema = z.object({
  versionId: z.string().trim().min(1).max(36),
  message: z.string().trim().max(1000).optional(),
});
export const WorkerContentSchema = z.object({
  format: z.enum(['modules', 'service-worker']),
  mainModule: z.string().min(1).max(255),
  modules: z.array(z.object({
    name: z.string().min(1).max(255).refine((v) => !/[\u0000-\u001f\u007f"\\]/.test(v), { message: 'Invalid module name' }),
    contentType: z.string().min(1).max(100).regex(/^[a-z0-9.+\-/]+$/i, { message: 'Invalid content type' }),
    content: z.string(),
  })).min(1).max(50),
  message: z.string().trim().max(1000).optional(),
}).refine((value) => value.modules.some((m) => m.name === value.mainModule), { message: 'The main module must be one of the modules' });
export type WorkerContentInput = z.infer<typeof WorkerContentSchema>;
export const WorkerSchedulesSchema = z.object({ crons: z.array(CronSchema).max(20) });
export const WorkerSubdomainSchema = z.object({ enabled: z.boolean(), previewsEnabled: z.boolean().optional() });
export const WorkerDomainSchema = z.object({ hostname: HostnameSchema, zoneId: z.string().trim().min(1).max(64) });
export const WorkerRouteSchema = z.object({
  pattern: z.string().trim().min(1).max(1024).regex(/^\S+$/, { message: 'Route patterns cannot contain spaces' }),
  /** Omit (or null) for a route that disables Workers on the pattern. */
  script: WorkerNameSchema.nullable().optional(),
});
export type WorkerRouteInput = z.infer<typeof WorkerRouteSchema>;

export const PagesEnvironmentSchema = z.enum(['production', 'preview']);
export type PagesEnvironment = z.infer<typeof PagesEnvironmentSchema>;
export const CreatePagesProjectSchema = z.object({
  name: PagesProjectNameSchema,
  productionBranch: z.string().trim().min(1).max(255),
});
const PagesRuntimeSchema = z.object({
  compatibilityDate: CompatibilityDateSchema.optional(),
  compatibilityFlags: CompatibilityFlagsSchema.optional(),
});
export const PagesProjectPatchSchema = z.object({
  productionBranch: z.string().trim().min(1).max(255).optional(),
  buildConfig: z.object({
    buildCommand: z.string().max(1000).optional(),
    destinationDir: z.string().max(1000).optional(),
    rootDir: z.string().max(1000).optional(),
    buildCaching: z.boolean().optional(),
  }).optional(),
  deploymentConfigs: z.object({ production: PagesRuntimeSchema.optional(), preview: PagesRuntimeSchema.optional() }).optional(),
}).refine((value) => Object.values(value).some((v) => v !== undefined), { message: 'Nothing to update' });
export type PagesProjectPatch = z.infer<typeof PagesProjectPatchSchema>;
export const PagesEnvVarSchema = z.object({
  type: z.enum(['plain_text', 'secret_text']),
  value: VarValueSchema,
});
export const PagesDomainSchema = z.object({ name: HostnameSchema });

// =======================================================================================
// Transport helpers
// =======================================================================================

/** JSON-envelope call through the raw transport (multipart bodies `cfFetch` cannot send). */
async function cfEnvelope<T>(ctx: AccountContext, path: string, req: RawRequest): Promise<{ result: T; result_info?: CfResultInfo }> {
  const res = await cfRaw(ctx, path, req);
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    throw new CloudflareApiError(`Cloudflare returned a non-JSON response (HTTP ${res.status})`, res.status);
  }
  if (!body || typeof body !== 'object' || body.success === false) {
    const errors = (Array.isArray(body?.errors) ? body.errors : []).slice(0, 5).map((e: any) => ({
      code: typeof e?.code === 'number' ? e.code : 0,
      message: sanitizeUpstreamMessage(typeof e?.message === 'string' ? e.message : 'Unknown error', [ctx.auth.secret]),
    }));
    const text = errors.length ? errors.map((e: { code: number; message: string }) => `${e.code}: ${e.message}`).join('; ') : `HTTP ${res.status}`;
    throw new CloudflareApiError(text, res.status, errors);
  }
  return body;
}

function jsonBlob(value: unknown): Blob {
  return new Blob([JSON.stringify(value)], { type: 'application/json' });
}

const scriptPath = (ctx: AccountContext, scriptName: string, sub = '') =>
  accountPath(ctx, `/workers/scripts/${seg('scriptName', scriptName)}${sub}`);
const projectPath = (ctx: AccountContext, projectName: string, sub = '') =>
  accountPath(ctx, `/pages/projects/${seg('projectName', projectName)}${sub}`);

function isNotFound(err: unknown): boolean {
  return err instanceof CloudflareApiError && err.status === 404;
}

const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});

// =======================================================================================
// Workers — scripts
// =======================================================================================

export async function listWorkers(ctx: AccountContext) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/workers/scripts'), { priority: ctx.priority });
  const scripts = (Array.isArray(res.result) ? res.result : []).map((raw) => {
    const s = obj(raw);
    return {
      id: str(s.id) ?? '',
      etag: str(s.etag),
      createdOn: str(s.created_on),
      modifiedOn: str(s.modified_on),
      usageModel: str(s.usage_model),
      handlers: strArray(s.handlers),
      compatibilityDate: str(s.compatibility_date),
      compatibilityFlags: strArray(s.compatibility_flags),
      logpush: bool(s.logpush),
      placementMode: str(s.placement_mode) ?? str(obj(s.placement).mode),
      hasAssets: bool(s.has_assets),
      hasModules: bool(s.has_modules),
      lastDeployedFrom: str(s.last_deployed_from),
      tags: strArray(s.tags),
      /** Routes attached to the script (no zone id: the UI resolves it from the pattern). */
      routes: (Array.isArray(s.routes) ? s.routes : []).map((r: unknown) => {
        const route = obj(r);
        return { id: str(route.id) ?? '', pattern: str(route.pattern) ?? '' };
      }).filter((r: { id: string; pattern: string }) => r.id && r.pattern),
    };
  });
  return { scripts };
}

/** Raw (unredacted) settings of a script. Only used server-side to build PATCH bodies. */
export async function rawWorkerSettings(ctx: AccountContext, scriptName: string): Promise<Record<string, any>> {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, scriptPath(ctx, scriptName, '/settings'), { priority: ctx.priority });
  return obj(res.result);
}

export async function getWorkerSettings(ctx: AccountContext, scriptName: string) {
  const s = await rawWorkerSettings(ctx, scriptName);
  const bindings = (Array.isArray(s.bindings) ? s.bindings : []).map(redactBinding);
  return {
    scriptName,
    bindings,
    vars: bindings
      .filter((b) => b.type === 'plain_text' || b.type === 'json')
      .map((b) => ({ name: b.name, type: b.type, value: b.type === 'json' ? b.json : b.text })),
    secrets: bindings.filter((b) => b.redacted).map((b) => ({ name: b.name, type: b.type })),
    compatibilityDate: str(s.compatibility_date),
    compatibilityFlags: strArray(s.compatibility_flags),
    usageModel: str(s.usage_model),
    logpush: bool(s.logpush),
    placement: stripSensitive(s.placement ?? null),
    tailConsumers: stripSensitive(s.tail_consumers ?? []),
    observability: stripSensitive(s.observability ?? null),
    limits: stripSensitive(s.limits ?? null),
  };
}

const HELLO_WORLD_MODULE = `export default {
  async fetch(request, env, ctx) {
    return new Response('Hello World!');
  },
};
`;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Creates a Worker from a minimal ES-module "Hello World" starter. `PUT /scripts/{name}` would
 * silently overwrite an existing script, so its absence is checked first.
 */
export async function createWorker(ctx: AccountContext, input: CreateWorkerInput) {
  try {
    await cfFetch(ctx.auth, scriptPath(ctx, input.name, '/settings'), { priority: ctx.priority });
    throw new ApiError(409, `A Worker named '${input.name}' already exists`);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const form = new FormData();
  form.set('metadata', jsonBlob({ main_module: 'worker.js', compatibility_date: input.compatibilityDate ?? today() }));
  form.set('worker.js', new Blob([HELLO_WORLD_MODULE], { type: 'application/javascript+module' }), 'worker.js');
  const res = await cfEnvelope<Record<string, unknown>>(ctx, scriptPath(ctx, input.name), { method: 'PUT', body: form });
  let workersDev: boolean | null = null;
  let workersDevError: string | null = null;
  if (input.enableWorkersDev) {
    try {
      workersDev = (await setWorkerSubdomain(ctx, input.name, { enabled: true })).enabled;
    } catch (err) {
      workersDevError = sanitizeUpstreamMessage(err, [ctx.auth.secret]);
    }
  }
  const s = obj(res.result);
  return {
    script: { id: str(s.id) ?? input.name, createdOn: str(s.created_on), modifiedOn: str(s.modified_on), handlers: strArray(s.handlers) },
    workersDev,
    workersDevError,
  };
}

export async function deleteWorker(ctx: AccountContext, scriptName: string) {
  await cfFetch(ctx.auth, scriptPath(ctx, scriptName), { method: 'DELETE', priority: ctx.priority });
  return { scriptName, deleted: true as const };
}

// ---------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------

/**
 * Applies a settings patch. Runtime settings (compatibility date/flags, usage model) go through
 * the versioned `PATCH …/settings` (multipart, creates a version); logpush, observability and
 * tail consumers through `PATCH …/script-settings` (JSON, unversioned), merged with the current
 * values so nested options the UI does not edit (log destinations, …) are kept.
 */
export async function updateWorkerSettings(ctx: AccountContext, scriptName: string, patch: WorkerSettingsPatch) {
  const versioned: Record<string, unknown> = {};
  if (patch.compatibilityDate !== undefined) versioned.compatibility_date = patch.compatibilityDate;
  if (patch.compatibilityFlags !== undefined) versioned.compatibility_flags = patch.compatibilityFlags;
  if (patch.usageModel !== undefined) versioned.usage_model = patch.usageModel;
  if (Object.keys(versioned).length) {
    const form = new FormData();
    form.set('settings', jsonBlob(versioned));
    await cfEnvelope(ctx, scriptPath(ctx, scriptName, '/settings'), { method: 'PATCH', body: form });
  }

  const script: Record<string, unknown> = {};
  if (patch.logpush !== undefined) script.logpush = patch.logpush;
  if (patch.observability !== undefined || patch.tailConsumers !== undefined) {
    const current = obj((await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/script-settings'), { priority: ctx.priority })).result);
    if (patch.observability !== undefined) {
      const prev = obj(current.observability);
      const next: Record<string, unknown> = { ...prev, enabled: patch.observability.enabled };
      if (patch.observability.headSamplingRate !== undefined) next.head_sampling_rate = patch.observability.headSamplingRate;
      const logs = obj(prev.logs);
      next.logs = { ...logs, enabled: patch.observability.enabled, invocation_logs: typeof logs.invocation_logs === 'boolean' ? logs.invocation_logs : true };
      script.observability = next;
    }
    if (patch.tailConsumers !== undefined) {
      const existing = (Array.isArray(current.tail_consumers) ? current.tail_consumers : []).map(obj);
      script.tail_consumers = patch.tailConsumers.map((service) => existing.find((c) => c.service === service) ?? { service });
    }
  }
  if (Object.keys(script).length) {
    await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/script-settings'), { method: 'PATCH', body: script, priority: ctx.priority });
  }
  return getWorkerSettings(ctx, scriptName);
}

/**
 * Writes the full binding list through `PATCH …/settings`. Every binding that is not being
 * changed is sent as `{ type: 'inherit' }`, so secrets and resource bindings are carried over
 * without their values ever passing through FlareHub.
 */
export async function patchBindings(ctx: AccountContext, scriptName: string, bindings: unknown[], message?: string) {
  const form = new FormData();
  // The version message shows in the Versions tab (annotations are not inherited, so each change names itself).
  form.set('settings', jsonBlob(message ? { bindings, annotations: { 'workers/message': message.slice(0, 1000) } } : { bindings }));
  await cfEnvelope(ctx, scriptPath(ctx, scriptName, '/settings'), { method: 'PATCH', body: form });
}

export async function putWorkerVar(ctx: AccountContext, scriptName: string, name: string, input: z.infer<typeof WorkerVarSchema>) {
  const varName = VarNameSchema.safeParse(name);
  if (!varName.success) throw new ApiError(400, 'Invalid variable name');
  let next: Record<string, unknown>;
  if (input.type === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.value);
    } catch {
      throw new ApiError(400, 'The value is not valid JSON');
    }
    next = { type: 'json', name: varName.data, json: parsed };
  } else {
    next = { type: 'plain_text', name: varName.data, text: input.value };
  }
  const settings = await rawWorkerSettings(ctx, scriptName);
  const current = (Array.isArray(settings.bindings) ? settings.bindings : []) as Array<Record<string, unknown>>;
  const clash = current.find((b) => b.name === varName.data && b.type !== 'plain_text' && b.type !== 'json');
  if (clash) throw new ApiError(409, `A ${String(clash.type)} binding named '${varName.data}' already exists`);
  const bindings: unknown[] = current
    .filter((b) => typeof b.name === 'string')
    .map((b) => (b.name === varName.data ? next : { type: 'inherit', name: b.name }));
  if (!current.some((b) => b.name === varName.data)) bindings.push(next);
  await patchBindings(ctx, scriptName, bindings);
  return { name: varName.data, type: input.type };
}

export async function deleteWorkerVar(ctx: AccountContext, scriptName: string, name: string) {
  const settings = await rawWorkerSettings(ctx, scriptName);
  const current = (Array.isArray(settings.bindings) ? settings.bindings : []) as Array<Record<string, unknown>>;
  const target = current.find((b) => b.name === name);
  if (!target) throw new ApiError(404, `Variable '${name}' not found`);
  if (target.type !== 'plain_text' && target.type !== 'json') {
    throw new ApiError(409, `'${name}' is a ${String(target.type)} binding, not a variable`);
  }
  await patchBindings(ctx, scriptName, current
    .filter((b) => typeof b.name === 'string' && b.name !== name)
    .map((b) => ({ type: 'inherit', name: b.name })));
  return { name, deleted: true as const };
}

/** Adds or replaces a `secret_text` secret. The value is forwarded once and never returned. */
export async function putWorkerSecret(ctx: AccountContext, scriptName: string, input: z.infer<typeof WorkerSecretSchema>) {
  await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/secrets'), {
    method: 'PUT',
    body: { name: input.name, text: input.value, type: 'secret_text' },
    priority: ctx.priority,
  });
  return { name: input.name, type: 'secret_text' };
}

export async function deleteWorkerSecret(ctx: AccountContext, scriptName: string, name: string) {
  await cfFetch(ctx.auth, scriptPath(ctx, scriptName, `/secrets/${seg('secretName', name)}`), {
    method: 'DELETE',
    priority: ctx.priority,
  });
  return { name, deleted: true as const };
}

// ---------------------------------------------------------------------------------------
// Deployments and versions
// ---------------------------------------------------------------------------------------

function summarizeWorkerDeployment(raw: unknown) {
  const d = obj(raw);
  const annotations = obj(d.annotations);
  return {
    id: str(d.id) ?? '',
    createdOn: str(d.created_on),
    source: str(d.source),
    strategy: str(d.strategy),
    authorEmail: str(d.author_email),
    message: str(annotations['workers/message']),
    triggeredBy: str(annotations['workers/triggered_by']),
    versions: (Array.isArray(d.versions) ? d.versions : []).map((v: unknown) => {
      const version = obj(v);
      return { versionId: str(version.version_id) ?? '', percentage: num(version.percentage) ?? 0 };
    }),
  };
}

export async function listWorkerDeployments(ctx: AccountContext, scriptName: string, page: number, perPage: number) {
  const res = await cfFetch<{ deployments?: unknown[] }>(ctx.auth, scriptPath(ctx, scriptName, '/deployments'), {
    priority: ctx.priority,
    query: { page, per_page: clamp(perPage, WORKER_DEPLOYMENTS_MAX_PER_PAGE) },
  });
  const deployments = (Array.isArray(res.result?.deployments) ? res.result.deployments : []).map(summarizeWorkerDeployment);
  deployments.sort((a, b) => (b.createdOn ?? '').localeCompare(a.createdOn ?? ''));
  return { scriptName, deployments, resultInfo: pageInfo(res.result_info) };
}

export async function listWorkerVersions(ctx: AccountContext, scriptName: string, page: number, perPage: number) {
  const size = clamp(perPage, WORKER_VERSIONS_MAX_PER_PAGE);
  const res = await cfFetch<{ items?: unknown[] }>(ctx.auth, scriptPath(ctx, scriptName, '/versions'), {
    priority: ctx.priority,
    query: { page, per_page: size },
  });
  const items = Array.isArray(res.result?.items) ? res.result.items : [];
  const versions = items.map((raw) => {
    const v = obj(raw);
    const meta = obj(v.metadata);
    const annotations = obj(v.annotations ?? meta.annotations);
    return {
      id: str(v.id) ?? '',
      number: num(v.number),
      createdOn: str(meta.created_on),
      authorEmail: str(meta.author_email),
      source: str(meta.source),
      message: str(annotations['workers/message']),
      tag: str(annotations['workers/tag']),
    };
  });
  const info = pageInfo(res.result_info);
  const hasMore = info?.totalPages != null ? page < info.totalPages : items.length >= size;
  return { scriptName, versions, page, perPage: size, hasMore };
}

/** Deploys one version to 100% of traffic (rollback / promote). */
export async function deployWorkerVersion(ctx: AccountContext, scriptName: string, input: z.infer<typeof WorkerDeploySchema>) {
  const body: Record<string, unknown> = { strategy: 'percentage', versions: [{ version_id: input.versionId, percentage: 100 }] };
  if (input.message) body.annotations = { 'workers/message': input.message };
  const res = await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/deployments'), { method: 'POST', body, priority: ctx.priority });
  return { deployment: summarizeWorkerDeployment(res.result) };
}

// ---------------------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------------------

export interface ScriptModule {
  name: string;
  contentType: string;
  size: number;
  /** UTF-8 text, or null for binary modules (Wasm, data blobs). */
  content: string | null;
}

const textDecoder = new TextDecoder('utf-8', { fatal: true });

function decodeText(bytes: Uint8Array): string | null {
  try {
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

interface MultipartPart {
  name: string;
  filename: string | null;
  contentType: string | null;
  data: Uint8Array;
}

/**
 * Minimal multipart/form-data parser that keeps each part's declared Content-Type verbatim.
 * (Platform `formData()` parsers normalise module types — e.g. `application/javascript+module`
 * becomes `text/javascript` — which would turn ES modules into CommonJS on re-upload.)
 */
export function parseMultipart(bytes: Uint8Array, contentType: string): MultipartPart[] {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!boundary) return [];
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const delimiter = Buffer.from(`--${boundary}`);
  const headerEnd = Buffer.from('\r\n\r\n');
  const parts: MultipartPart[] = [];
  let pos = buf.indexOf(delimiter, 0);
  while (pos >= 0) {
    pos += delimiter.length;
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break; // closing delimiter
    if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
    const headersAt = buf.indexOf(headerEnd, pos);
    if (headersAt < 0) break;
    const next = buf.indexOf(delimiter, headersAt + 4);
    if (next < 0) break;
    let end = next;
    if (buf[end - 2] === 0x0d && buf[end - 1] === 0x0a) end -= 2;
    const headers = buf.subarray(pos, headersAt).toString('utf8').split('\r\n');
    const header = (name: string) => headers.find((h) => h.toLowerCase().startsWith(name + ':'))?.slice(name.length + 1).trim() ?? null;
    const disposition = header('content-disposition') ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? '';
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1] ?? null;
    parts.push({ name: name || filename || '', filename, contentType: header('content-type'), data: new Uint8Array(buf.subarray(headersAt + 4, end)) });
    pos = next;
  }
  return parts;
}

/**
 * Current script content (`GET …/content/v2`): ES-module Workers come back as multipart (one
 * part per module, `cf-entrypoint` names the main module), service-worker scripts as plain
 * JavaScript. Capped at `SCRIPT_CONTENT_LIMIT_BYTES`.
 */
export async function getWorkerContent(ctx: AccountContext, scriptName: string) {
  const res = await cfRaw(ctx, scriptPath(ctx, scriptName, '/content/v2'), { method: 'GET' });
  const contentType = res.headers.get('content-type') ?? '';
  const entrypoint = res.headers.get('cf-entrypoint');
  const { bytes, truncated } = await readCapped(res, SCRIPT_CONTENT_LIMIT_BYTES);
  const base = { scriptName, limitBytes: SCRIPT_CONTENT_LIMIT_BYTES };
  if (truncated) return { ...base, format: null, mainModule: entrypoint, modules: [] as ScriptModule[], truncated: true, editable: false };

  let modules: ScriptModule[] = [];
  let format: 'modules' | 'service-worker';
  if (/multipart\/form-data/i.test(contentType)) {
    format = 'modules';
    for (const part of parseMultipart(bytes, contentType)) {
      const type = (part.contentType || 'text/plain').split(';')[0]!.trim();
      const binary = /wasm|octet-stream/i.test(type);
      modules.push({ name: part.name, contentType: type, size: part.data.byteLength, content: binary ? null : decodeText(part.data) });
    }
  } else {
    format = 'service-worker';
    modules = [{ name: entrypoint || 'worker.js', contentType: 'application/javascript', size: bytes.byteLength, content: decodeText(bytes) }];
  }
  const mainModule = entrypoint ?? modules[0]?.name ?? null;
  const editable = modules.length > 0 && modules.every((m) => m.content !== null) && Boolean(mainModule);
  return { ...base, format, mainModule, modules, truncated: false, editable };
}

/**
 * Replaces the script content (`PUT …/content`) and deploys it. Only code changes: bindings,
 * secrets and settings of the current version are kept by Cloudflare.
 */
export async function putWorkerContent(ctx: AccountContext, scriptName: string, input: WorkerContentInput) {
  const form = new FormData();
  form.set('metadata', jsonBlob(input.format === 'modules' ? { main_module: input.mainModule } : { body_part: input.mainModule }));
  for (const module of input.modules) {
    const type = input.format === 'service-worker' && module.name === input.mainModule ? 'application/javascript' : module.contentType;
    form.append(module.name, new Blob([module.content], { type }), module.name);
  }
  const res = await cfEnvelope<Record<string, unknown>>(ctx, scriptPath(ctx, scriptName, '/content'), { method: 'PUT', body: form });
  const s = obj(res.result);
  return { scriptName, modifiedOn: str(s.modified_on), etag: str(s.etag), handlers: strArray(s.handlers) };
}

// ---------------------------------------------------------------------------------------
// Triggers: cron schedules, workers.dev, custom domains, routes
// ---------------------------------------------------------------------------------------

function mapSchedules(result: unknown) {
  const list = Array.isArray(obj(result).schedules) ? obj(result).schedules : Array.isArray(result) ? result : [];
  return (list as unknown[]).map((raw) => {
    const s = obj(raw);
    return { cron: str(s.cron) ?? '', createdOn: str(s.created_on), modifiedOn: str(s.modified_on) };
  }).filter((s) => s.cron);
}

export async function getWorkerSchedules(ctx: AccountContext, scriptName: string) {
  const res = await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/schedules'), { priority: ctx.priority });
  return { scriptName, schedules: mapSchedules(res.result) };
}

/** Replaces the full Cron Trigger list. */
export async function putWorkerSchedules(ctx: AccountContext, scriptName: string, crons: string[]) {
  const unique = [...new Set(crons.map((c) => c.trim().replace(/\s+/g, ' ')))];
  const res = await cfFetch(ctx.auth, scriptPath(ctx, scriptName, '/schedules'), {
    method: 'PUT',
    body: unique.map((cron) => ({ cron })),
    priority: ctx.priority,
  });
  return { scriptName, schedules: mapSchedules(res.result) };
}

export async function getAccountWorkersSubdomain(ctx: AccountContext) {
  try {
    const res = await cfFetch<{ subdomain?: string }>(ctx.auth, accountPath(ctx, '/workers/subdomain'), { priority: ctx.priority });
    return { subdomain: str(res.result?.subdomain) };
  } catch (err) {
    if (isNotFound(err)) return { subdomain: null };
    throw err;
  }
}

/**
 * Registers or changes the account's `<subdomain>.workers.dev` (`PUT /accounts/{account_id}/workers/subdomain`).
 * Changing it moves every Worker's workers.dev URL: the old hostnames stop answering.
 */
export async function setAccountWorkersSubdomain(ctx: AccountContext, subdomain: string) {
  const res = await cfFetch<{ subdomain?: string }>(ctx.auth, accountPath(ctx, '/workers/subdomain'), {
    method: 'PUT',
    body: { subdomain },
    priority: ctx.priority,
  });
  return { subdomain: str(res.result?.subdomain) ?? subdomain };
}

export async function getWorkerSubdomain(ctx: AccountContext, scriptName: string) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, scriptPath(ctx, scriptName, '/subdomain'), { priority: ctx.priority });
  return { enabled: bool(res.result?.enabled) ?? false, previewsEnabled: bool(res.result?.previews_enabled) ?? false };
}

export async function setWorkerSubdomain(ctx: AccountContext, scriptName: string, input: z.infer<typeof WorkerSubdomainSchema>) {
  const body: Record<string, unknown> = { enabled: input.enabled };
  if (input.previewsEnabled !== undefined) body.previews_enabled = input.previewsEnabled;
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, scriptPath(ctx, scriptName, '/subdomain'), {
    method: 'POST',
    body,
    priority: ctx.priority,
  });
  return { enabled: bool(res.result?.enabled) ?? input.enabled, previewsEnabled: bool(res.result?.previews_enabled) ?? false };
}

function mapWorkerDomain(raw: unknown) {
  const d = obj(raw);
  return {
    id: str(d.id) ?? '',
    hostname: str(d.hostname) ?? '',
    service: str(d.service),
    zoneId: str(d.zone_id),
    zoneName: str(d.zone_name),
    enabled: bool(d.enabled),
    previewsEnabled: bool(d.previews_enabled),
    certId: str(d.cert_id),
  };
}

export async function listWorkerDomains(ctx: AccountContext, scriptName: string) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/workers/domains'), {
    priority: ctx.priority,
    query: { service: scriptName },
  });
  const domains = (Array.isArray(res.result) ? res.result : []).map(mapWorkerDomain).filter((d) => d.service === null || d.service === scriptName);
  return { scriptName, domains };
}

export async function attachWorkerDomain(ctx: AccountContext, scriptName: string, input: z.infer<typeof WorkerDomainSchema>) {
  const res = await cfFetch(ctx.auth, accountPath(ctx, '/workers/domains'), {
    method: 'PUT',
    body: { hostname: input.hostname, service: scriptName, zone_id: input.zoneId },
    priority: ctx.priority,
  });
  return { domain: mapWorkerDomain(res.result) };
}

export async function detachWorkerDomain(ctx: AccountContext, domainId: string) {
  await cfFetch(ctx.auth, accountPath(ctx, `/workers/domains/${seg('domainId', domainId)}`), { method: 'DELETE', priority: ctx.priority });
  return { id: domainId, deleted: true as const };
}

function mapRoute(raw: unknown) {
  const r = obj(raw);
  return { id: str(r.id) ?? '', pattern: str(r.pattern) ?? '', script: str(r.script) };
}

export async function listWorkerRoutes(auth: CfAuth, cfZoneId: string) {
  const res = await cfFetch<unknown[]>(auth, `/zones/${encodeURIComponent(cfZoneId)}/workers/routes`);
  return { routes: (Array.isArray(res.result) ? res.result : []).map(mapRoute) };
}

function routeBody(input: WorkerRouteInput) {
  return input.script ? { pattern: input.pattern, script: input.script } : { pattern: input.pattern };
}

export async function createWorkerRoute(auth: CfAuth, cfZoneId: string, input: WorkerRouteInput) {
  const res = await cfFetch(auth, `/zones/${encodeURIComponent(cfZoneId)}/workers/routes`, { method: 'POST', body: routeBody(input) });
  const created = mapRoute(res.result);
  return { route: { ...created, pattern: created.pattern || input.pattern, script: created.script ?? input.script ?? null } };
}

export async function updateWorkerRoute(auth: CfAuth, cfZoneId: string, routeId: string, input: WorkerRouteInput) {
  const res = await cfFetch(auth, `/zones/${encodeURIComponent(cfZoneId)}/workers/routes/${seg('routeId', routeId)}`, {
    method: 'PUT',
    body: routeBody(input),
  });
  const updated = mapRoute(res.result);
  return { route: { ...updated, id: updated.id || routeId, pattern: updated.pattern || input.pattern } };
}

export async function deleteWorkerRoute(auth: CfAuth, cfZoneId: string, routeId: string) {
  await cfFetch(auth, `/zones/${encodeURIComponent(cfZoneId)}/workers/routes/${seg('routeId', routeId)}`, { method: 'DELETE' });
  return { id: routeId, deleted: true as const };
}

// =======================================================================================
// Pages
// =======================================================================================

function summarizeSource(raw: unknown) {
  const source = obj(raw);
  if (!Object.keys(source).length) return null;
  const config = obj(source.config);
  return {
    type: str(source.type),
    owner: str(config.owner),
    repoName: str(config.repo_name),
    productionBranch: str(config.production_branch),
    productionDeploymentsEnabled: bool(config.production_deployments_enabled),
    previewDeploymentSetting: str(config.preview_deployment_setting),
    prCommentsEnabled: bool(config.pr_comments_enabled),
    previewBranchIncludes: strArray(config.preview_branch_includes),
    previewBranchExcludes: strArray(config.preview_branch_excludes),
    pathIncludes: strArray(config.path_includes),
    pathExcludes: strArray(config.path_excludes),
  };
}

export function summarizeDeployment(raw: unknown) {
  const d = obj(raw);
  const trigger = obj(d.deployment_trigger);
  const meta = obj(trigger.metadata);
  const stage = obj(d.latest_stage);
  return {
    id: str(d.id) ?? '',
    shortId: str(d.short_id),
    environment: str(d.environment),
    url: str(d.url),
    createdOn: str(d.created_on),
    modifiedOn: str(d.modified_on),
    aliases: strArray(d.aliases),
    isSkipped: bool(d.is_skipped),
    skipReason: str(d.skip_reason),
    usesFunctions: bool(d.uses_functions),
    latestStage: Object.keys(stage).length
      ? { name: str(stage.name), status: str(stage.status), endedOn: str(stage.ended_on) }
      : null,
    stages: (Array.isArray(d.stages) ? d.stages : []).map((s: unknown) => {
      const st = obj(s);
      return { name: str(st.name), status: str(st.status), startedOn: str(st.started_on), endedOn: str(st.ended_on) };
    }),
    trigger: {
      type: str(trigger.type),
      branch: str(meta.branch),
      commitHash: str(meta.commit_hash),
      commitMessage: str(meta.commit_message),
      commitDirty: bool(meta.commit_dirty),
    },
  };
}

function summarizeProject(raw: unknown) {
  const p = obj(raw);
  const configs = obj(p.deployment_configs);
  return {
    id: str(p.id) ?? '',
    name: str(p.name) ?? '',
    subdomain: str(p.subdomain),
    domains: strArray(p.domains),
    productionBranch: str(p.production_branch),
    createdOn: str(p.created_on),
    source: summarizeSource(p.source),
    latestDeployment: p.latest_deployment ? summarizeDeployment(p.latest_deployment) : null,
    envVars: {
      production: redactEnvVars(obj(configs.production).env_vars),
      preview: redactEnvVars(obj(configs.preview).env_vars),
    },
  };
}

const PAGES_BINDING_KEYS: Array<[string, string]> = [
  ['kv_namespaces', 'kv_namespace'], ['d1_databases', 'd1'], ['r2_buckets', 'r2_bucket'],
  ['durable_object_namespaces', 'durable_object_namespace'], ['services', 'service'], ['queue_producers', 'queue'],
  ['analytics_engine_datasets', 'analytics_engine'], ['ai_bindings', 'ai'], ['vectorize_bindings', 'vectorize'],
  ['hyperdrive_bindings', 'hyperdrive'], ['mtls_certificates', 'mtls_certificate'], ['browsers', 'browser'],
];

function summarizeDeploymentConfig(raw: unknown) {
  const c = obj(raw);
  const bindings: Array<{ name: string; type: string }> = [];
  for (const [key, type] of PAGES_BINDING_KEYS) {
    for (const name of Object.keys(obj(c[key]))) bindings.push({ name, type });
  }
  return {
    envVars: redactEnvVars(c.env_vars),
    compatibilityDate: str(c.compatibility_date),
    compatibilityFlags: strArray(c.compatibility_flags),
    alwaysUseLatestCompatibilityDate: bool(c.always_use_latest_compatibility_date),
    buildImageMajorVersion: num(c.build_image_major_version),
    failOpen: bool(c.fail_open),
    placementMode: str(obj(c.placement).mode),
    bindings,
  };
}

/** Full project detail; build analytics tokens and secret values are withheld. */
export function summarizeProjectDetail(raw: unknown) {
  const p = obj(raw);
  const configs = obj(p.deployment_configs);
  const build = obj(p.build_config);
  return {
    ...summarizeProject(p),
    framework: str(p.framework),
    usesFunctions: bool(p.uses_functions),
    productionScriptName: str(p.production_script_name),
    previewScriptName: str(p.preview_script_name),
    canonicalDeployment: p.canonical_deployment ? summarizeDeployment(p.canonical_deployment) : null,
    buildConfig: {
      buildCommand: str(build.build_command),
      destinationDir: str(build.destination_dir),
      rootDir: str(build.root_dir),
      buildCaching: bool(build.build_caching),
      webAnalyticsTag: str(build.web_analytics_tag),
    },
    deploymentConfigs: {
      production: summarizeDeploymentConfig(configs.production),
      preview: summarizeDeploymentConfig(configs.preview),
    },
  };
}

export async function listPagesProjects(ctx: AccountContext, page: number, perPage: number) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/pages/projects'), {
    priority: ctx.priority,
    query: { page, per_page: clamp(perPage, PAGES_PROJECTS_MAX_PER_PAGE) },
  });
  return { projects: (Array.isArray(res.result) ? res.result : []).map(summarizeProject), resultInfo: pageInfo(res.result_info) };
}

export async function getPagesProject(ctx: AccountContext, projectName: string) {
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName), { priority: ctx.priority });
  return { project: summarizeProjectDetail(res.result) };
}

/** Creates a Direct Upload project (no Git source). */
export async function createPagesProject(ctx: AccountContext, input: z.infer<typeof CreatePagesProjectSchema>) {
  const res = await cfFetch(ctx.auth, accountPath(ctx, '/pages/projects'), {
    method: 'POST',
    body: { name: input.name, production_branch: input.productionBranch },
    priority: ctx.priority,
  });
  return { project: summarizeProjectDetail(res.result) };
}

export async function deletePagesProject(ctx: AccountContext, projectName: string) {
  await cfFetch(ctx.auth, projectPath(ctx, projectName), { method: 'DELETE', priority: ctx.priority });
  return { projectName, deleted: true as const };
}

/**
 * Updates the production branch, build configuration and per-environment runtime settings.
 * The current `build_config` is merged in so fields the UI does not show (web analytics
 * tag/token) are preserved.
 */
export async function updatePagesProject(ctx: AccountContext, projectName: string, patch: PagesProjectPatch) {
  const body: Record<string, unknown> = {};
  if (patch.productionBranch !== undefined) body.production_branch = patch.productionBranch;
  if (patch.buildConfig) {
    const current = obj(obj((await cfFetch(ctx.auth, projectPath(ctx, projectName), { priority: ctx.priority })).result).build_config);
    const next: Record<string, unknown> = { ...current };
    if (patch.buildConfig.buildCommand !== undefined) next.build_command = patch.buildConfig.buildCommand;
    if (patch.buildConfig.destinationDir !== undefined) next.destination_dir = patch.buildConfig.destinationDir;
    if (patch.buildConfig.rootDir !== undefined) next.root_dir = patch.buildConfig.rootDir;
    if (patch.buildConfig.buildCaching !== undefined) next.build_caching = patch.buildConfig.buildCaching;
    body.build_config = next;
  }
  if (patch.deploymentConfigs) {
    const configs: Record<string, unknown> = {};
    for (const env of ['production', 'preview'] as const) {
      const runtime = patch.deploymentConfigs[env];
      if (!runtime) continue;
      const c: Record<string, unknown> = {};
      if (runtime.compatibilityDate !== undefined) c.compatibility_date = runtime.compatibilityDate;
      if (runtime.compatibilityFlags !== undefined) c.compatibility_flags = runtime.compatibilityFlags;
      if (Object.keys(c).length) configs[env] = c;
    }
    if (Object.keys(configs).length) body.deployment_configs = configs;
  }
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName), { method: 'PATCH', body, priority: ctx.priority });
  return { project: summarizeProjectDetail(res.result) };
}

/** Adds or replaces one environment variable; `secret_text` values are write-only. */
export async function putPagesEnvVar(
  ctx: AccountContext, projectName: string, env: PagesEnvironment, name: string, input: z.infer<typeof PagesEnvVarSchema>,
) {
  const varName = VarNameSchema.safeParse(name);
  if (!varName.success) throw new ApiError(400, 'Invalid variable name');
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName), {
    method: 'PATCH',
    body: { deployment_configs: { [env]: { env_vars: { [varName.data]: { type: input.type, value: input.value } } } } },
    priority: ctx.priority,
  });
  return { project: summarizeProjectDetail(res.result) };
}

/** Deletes an environment variable (Cloudflare: set its key to `null`). */
export async function deletePagesEnvVar(ctx: AccountContext, projectName: string, env: PagesEnvironment, name: string) {
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName), {
    method: 'PATCH',
    body: { deployment_configs: { [env]: { env_vars: { [name]: null } } } },
    priority: ctx.priority,
  });
  return { project: summarizeProjectDetail(res.result) };
}

export async function listPagesDeployments(
  ctx: AccountContext, projectName: string, page: number, perPage: number, env?: PagesEnvironment,
) {
  const res = await cfFetch<unknown[]>(ctx.auth, projectPath(ctx, projectName, '/deployments'), {
    priority: ctx.priority,
    query: { page, per_page: clamp(perPage, PAGES_DEPLOYMENTS_MAX_PER_PAGE), env },
  });
  return {
    projectName,
    deployments: (Array.isArray(res.result) ? res.result : []).map(summarizeDeployment),
    resultInfo: pageInfo(res.result_info),
  };
}

const deploymentPath = (ctx: AccountContext, projectName: string, deploymentId: string, sub = '') =>
  projectPath(ctx, projectName, `/deployments/${seg('deploymentId', deploymentId)}${sub}`);

export async function retryPagesDeployment(ctx: AccountContext, projectName: string, deploymentId: string) {
  const res = await cfFetch(ctx.auth, deploymentPath(ctx, projectName, deploymentId, '/retry'), { method: 'POST', priority: ctx.priority });
  return { deployment: summarizeDeployment(res.result) };
}

export async function rollbackPagesDeployment(ctx: AccountContext, projectName: string, deploymentId: string) {
  const res = await cfFetch(ctx.auth, deploymentPath(ctx, projectName, deploymentId, '/rollback'), { method: 'POST', priority: ctx.priority });
  return { deployment: summarizeDeployment(res.result) };
}

export async function deletePagesDeployment(ctx: AccountContext, projectName: string, deploymentId: string, force: boolean) {
  await cfFetch(ctx.auth, deploymentPath(ctx, projectName, deploymentId), {
    method: 'DELETE',
    query: force ? { force: true } : undefined,
    priority: ctx.priority,
  });
  return { id: deploymentId, deleted: true as const };
}

export async function getPagesDeploymentLogs(ctx: AccountContext, projectName: string, deploymentId: string) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, deploymentPath(ctx, projectName, deploymentId, '/history/logs'), {
    priority: ctx.priority,
  });
  const data = Array.isArray(res.result?.data) ? res.result.data : [];
  const lines = data.slice(-PAGES_LOG_MAX_LINES).map((raw) => {
    const l = obj(raw);
    return { ts: str(l.ts), line: str(l.line) ?? '' };
  });
  return {
    deploymentId,
    lines,
    total: num(res.result?.total) ?? data.length,
    truncated: data.length > PAGES_LOG_MAX_LINES,
    includesContainerLogs: bool(res.result?.includes_container_logs),
  };
}

function mapPagesDomain(raw: unknown) {
  const d = obj(raw);
  const validation = obj(d.validation_data);
  const verification = obj(d.verification_data);
  return {
    id: str(d.id) ?? str(d.domain_id) ?? '',
    name: str(d.name) ?? '',
    status: str(d.status),
    createdOn: str(d.created_on),
    certificateAuthority: str(d.certificate_authority),
    zoneTag: str(d.zone_tag),
    validation: {
      method: str(validation.method),
      status: str(validation.status),
      txtName: str(validation.txt_name),
      txtValue: str(validation.txt_value),
      errorMessage: str(validation.error_message),
    },
    verification: { status: str(verification.status), errorMessage: str(verification.error_message) },
  };
}

export async function listPagesDomains(ctx: AccountContext, projectName: string, page: number, perPage: number) {
  const res = await cfFetch<unknown[]>(ctx.auth, projectPath(ctx, projectName, '/domains'), {
    priority: ctx.priority,
    query: { page, per_page: clamp(perPage, PAGES_DOMAINS_MAX_PER_PAGE) },
  });
  return {
    projectName,
    domains: (Array.isArray(res.result) ? res.result : []).map(mapPagesDomain),
    resultInfo: pageInfo(res.result_info),
  };
}

export async function addPagesDomain(ctx: AccountContext, projectName: string, name: string) {
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName, '/domains'), { method: 'POST', body: { name }, priority: ctx.priority });
  return { domain: mapPagesDomain(res.result) };
}

export async function retryPagesDomain(ctx: AccountContext, projectName: string, domainName: string) {
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName, `/domains/${seg('domainName', domainName)}`), {
    method: 'PATCH',
    priority: ctx.priority,
  });
  return { domain: mapPagesDomain(res.result) };
}

export async function deletePagesDomain(ctx: AccountContext, projectName: string, domainName: string) {
  await cfFetch(ctx.auth, projectPath(ctx, projectName, `/domains/${seg('domainName', domainName)}`), { method: 'DELETE', priority: ctx.priority });
  return { name: domainName, deleted: true as const };
}

export async function purgePagesBuildCache(ctx: AccountContext, projectName: string) {
  await cfFetch(ctx.auth, projectPath(ctx, projectName, '/purge_build_cache'), { method: 'POST', priority: ctx.priority });
  return { projectName, purged: true as const };
}
