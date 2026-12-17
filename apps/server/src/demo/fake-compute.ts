import { parseMultipart } from '../services/compute';
import { ACCOUNTS, accountById, type DemoAccount } from './data';
import type { TailConnector } from '../services/worker-tail';
import {
  MODULE_TYPE,
  RUNTIME_STAGE_MS,
  SERVICE_WORKER_TYPE,
  apiAuthor,
  branchAlias,
  buildStages,
  defaultDeploymentConfig,
  pagesBuildLog,
  scriptEtag,
  seedComputeState,
  snapshotOf,
  type ComputeState,
  type PagesDeploymentState,
  type PagesDomainState,
  type PagesEnvName,
  type PagesProjectState,
  type WorkerBinding,
  type WorkerDeploymentState,
  type WorkerModule,
  type WorkerRouteState,
  type WorkerScriptState,
  type WorkerSnapshot,
  type WorkerVersionState,
} from './data-compute';
import { queuesOf } from './fake-queues';
import { fail, ok, page, raw, route, type FakeRequest } from './router';
import { hex, newId, newUuid, nowIso } from './util';

/**
 * Fake Cloudflare handlers for Workers (scripts, settings, bindings, secrets, versions,
 * deployments, code, cron triggers, workers.dev, custom domains, routes) and Pages (projects,
 * deployments, build logs, custom domains, environment variables). State is seeded per account
 * from `data-compute.ts` on first use and every write is applied to it.
 */

const states = new Map<string, ComputeState>();

function stateOf(account: DemoAccount): ComputeState {
  let state = states.get(account.id);
  if (!state) {
    state = seedComputeState(account);
    states.set(account.id, state);
  }
  return state;
}

/** The account's Worker scripts as they stand now (Queues checks consumers and lists producers from them). */
export const demoWorkerScripts = (account: DemoAccount): WorkerScriptState[] => [...stateOf(account).scripts.values()];

// =======================================================================================
// Workers
// =======================================================================================

/** A Worker of the account as the fake holds it (versions, deployments), for the version and analytics fakes. */
export function workerScriptOf(account: DemoAccount, name: string): WorkerScriptState | undefined {
  return stateOf(account).scripts.get(name);
}

function scriptOf(req: FakeRequest): WorkerScriptState {
  const script = stateOf(req.account).scripts.get(req.params.scriptName ?? '');
  if (!script) fail(404, 10007, 'This Worker does not exist on your account.');
  return script;
}

function routesOfScript(state: ComputeState, name: string): WorkerRouteState[] {
  return [...state.routes.values()].flat().filter((r) => r.script === name);
}

function scriptObject(state: ComputeState, s: WorkerScriptState): Record<string, unknown> {
  return {
    id: s.name,
    tag: hex(`worker-tag:${s.name}`),
    etag: s.etag,
    created_on: s.createdOn,
    modified_on: s.modifiedOn,
    usage_model: s.usageModel,
    handlers: s.handlers,
    compatibility_date: s.compatibilityDate,
    compatibility_flags: s.compatibilityFlags,
    logpush: s.logpush,
    placement: s.placement,
    ...(typeof s.placement.mode === 'string' ? { placement_mode: s.placement.mode } : {}),
    tail_consumers: s.tailConsumers,
    has_assets: s.hasAssets,
    has_modules: s.format === 'modules',
    last_deployed_from: s.lastDeployedFrom,
    tags: s.tags,
    routes: routesOfScript(state, s.name).map((r) => ({ id: r.id, pattern: r.pattern, script: r.script })),
  };
}

function settingsObject(s: WorkerScriptState): Record<string, unknown> {
  return {
    bindings: structuredClone(s.bindings),
    compatibility_date: s.compatibilityDate,
    compatibility_flags: s.compatibilityFlags,
    usage_model: s.usageModel,
    logpush: s.logpush,
    placement: s.placement,
    tail_consumers: s.tailConsumers,
    observability: s.observability,
    limits: s.limits ?? undefined,
    tags: s.tags,
  };
}

/** Records a new version of the script's current state and deploys it to 100%. */
function publish(account: DemoAccount, s: WorkerScriptState, triggeredBy: string, message: string | null = null): WorkerVersionState {
  const now = nowIso();
  const version: WorkerVersionState = {
    id: newUuid(`worker-version:${s.name}`),
    number: (s.versions[0]?.number ?? 0) + 1,
    createdOn: now,
    authorEmail: apiAuthor(account),
    source: 'api',
    message,
    tag: null,
    triggeredBy,
    snapshot: snapshotOf(s),
  };
  s.versions.unshift(version);
  s.deployments.unshift({
    id: newUuid(`worker-deployment:${s.name}`),
    createdOn: now,
    source: 'api',
    authorEmail: apiAuthor(account),
    message,
    triggeredBy,
    versions: [{ version_id: version.id, percentage: 100 }],
  });
  s.modifiedOn = now;
  s.etag = scriptEtag(s.name, now);
  s.lastDeployedFrom = 'api';
  return version;
}

function versionObject(v: WorkerVersionState): Record<string, unknown> {
  const annotations: Record<string, string> = { 'workers/triggered_by': v.triggeredBy };
  if (v.message) annotations['workers/message'] = v.message;
  if (v.tag) annotations['workers/tag'] = v.tag;
  return {
    id: v.id,
    number: v.number,
    metadata: {
      created_on: v.createdOn,
      modified_on: v.createdOn,
      author_email: v.authorEmail,
      author_id: hex(`author:${v.authorEmail}`),
      source: v.source,
      has_preview: false,
    },
    annotations,
  };
}

function deploymentObject(d: WorkerDeploymentState): Record<string, unknown> {
  const annotations: Record<string, string> = { 'workers/triggered_by': d.triggeredBy };
  if (d.message) annotations['workers/message'] = d.message;
  return {
    id: d.id,
    created_on: d.createdOn,
    source: d.source,
    strategy: 'percentage',
    author_email: d.authorEmail,
    annotations,
    versions: d.versions,
  };
}

/** Handlers a module set exports, good enough for the "handlers" column. */
function detectHandlers(modules: WorkerModule[], format: WorkerSnapshot['format']): string[] {
  if (format === 'service-worker') return ['fetch'];
  const source = modules.filter((m) => !/wasm|octet-stream/i.test(m.contentType)).map((m) => new TextDecoder().decode(m.data)).join('\n');
  const handlers = ['fetch', 'scheduled', 'queue', 'email', 'tail'].filter((name) => new RegExp(`\\b(?:async\\s+)?${name}\\s*\\(`).test(source));
  return handlers.length ? handlers : ['fetch'];
}

interface Upload {
  metadata: Record<string, any>;
  modules: WorkerModule[];
}

/** Parses a multipart script upload, keeping every part's declared content type. */
function readUpload(req: FakeRequest, metadataPart: string): Upload {
  const parts = parseMultipart(req.bytes, req.contentType);
  if (!parts.length) fail(400, 10021, 'The upload is not a valid multipart/form-data body.');
  let metadata: Record<string, any> = {};
  const modules: WorkerModule[] = [];
  for (const part of parts) {
    if (part.name === metadataPart) {
      try {
        metadata = JSON.parse(new TextDecoder().decode(part.data)) as Record<string, any>;
      } catch {
        fail(400, 10021, `The '${metadataPart}' part is not valid JSON.`);
      }
      continue;
    }
    modules.push({ name: part.filename ?? part.name, contentType: (part.contentType ?? MODULE_TYPE).split(';')[0]!.trim(), data: part.data });
  }
  return { metadata, modules };
}

function applyCode(s: WorkerScriptState, upload: Upload): void {
  const serviceWorker = typeof upload.metadata.body_part === 'string';
  const main = String(upload.metadata.main_module ?? upload.metadata.body_part ?? upload.modules[0]?.name ?? '');
  if (!upload.modules.some((m) => m.name === main)) fail(400, 10021, `The main module '${main}' is not part of the upload.`);
  s.format = serviceWorker ? 'service-worker' : 'modules';
  s.mainModule = main;
  s.modules = upload.modules;
  s.handlers = detectHandlers(upload.modules, s.format);
}

/** Fields each binding type needs (schema: `workers_binding_kind_*.required`). */
const REQUIRED_BINDING_FIELDS: Record<string, string[]> = {
  kv_namespace: ['namespace_id'], r2_bucket: ['bucket_name'], queue: ['queue_name'], service: ['service'], hyperdrive: ['id'],
  vectorize: ['index_name'], analytics_engine: ['dataset'], secrets_store_secret: ['store_id', 'secret_name'], plain_text: ['text'],
  secret_text: ['text'], durable_object_namespace: ['class_name'],
};

/**
 * Resolves an uploaded binding list: `inherit` entries keep the current binding of that name (renamed when `old_name`
 * is set), new bindings must carry their type's required fields, names must be unique, and a Queue or Service binding
 * must name a queue or Worker of the account. Secret values are dropped: only the name is kept.
 */
function resolveBindings(account: DemoAccount, current: WorkerBinding[], next: unknown): WorkerBinding[] {
  if (!Array.isArray(next)) fail(400, 10021, 'bindings must be an array.');
  const seen = new Set<string>();
  return next.map((entry) => {
    const b = (entry ?? {}) as WorkerBinding;
    if (typeof b.name !== 'string' || !b.name) fail(400, 10021, 'Every binding needs a name.');
    if (seen.has(b.name)) fail(400, 10053, `Binding name '${b.name}' already in use. Please use a different name and try again.`);
    seen.add(b.name);
    if (b.type === 'inherit') {
      const from = typeof b.old_name === 'string' && b.old_name ? b.old_name : b.name;
      const kept = current.find((c) => c.name === from);
      if (!kept) fail(400, 10056, `Binding '${from}' cannot be inherited: it does not exist on the current version.`);
      return { ...structuredClone(kept), name: b.name };
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(b.name)) fail(400, 10021, `Binding name '${b.name}' is not a valid JavaScript identifier.`);
    for (const field of REQUIRED_BINDING_FIELDS[String(b.type)] ?? []) {
      if (typeof b[field] !== 'string' || (field !== 'text' && !b[field])) fail(400, 10021, `binding ${b.name}: '${field}' is required for a ${String(b.type)} binding.`);
    }
    if (b.type === 'd1' && typeof b.database_id !== 'string' && typeof b.id !== 'string') fail(400, 10021, `binding ${b.name}: 'database_id' is required for a d1 binding.`);
    if (b.type === 'queue' && !queuesOf(account).some((queue) => queue.queue_name === b.queue_name)) {
      fail(400, 11000, `binding ${b.name}: Queue '${String(b.queue_name)}' does not exist.`);
    }
    if (b.type === 'service' && !stateOf(account).scripts.has(String(b.service))) {
      fail(400, 10143, `binding ${b.name}: Worker '${String(b.service)}' not found. Upload it before binding to it.`);
    }
    if (b.type === 'secret_text') return { type: 'secret_text', name: b.name };
    // Cloudflare reads a D1 binding back with `id`.
    if (b.type === 'd1') {
      const { database_id: databaseId, ...rest } = structuredClone(b);
      return { ...rest, id: String(b.id ?? databaseId) };
    }
    return structuredClone(b);
  });
}

function multipartBody(modules: WorkerModule[]): { body: Uint8Array; boundary: string } {
  const boundary = `----flarehub-demo-${hex(modules.map((m) => m.name).join('|'), 24)}`;
  const chunks: Buffer[] = [];
  for (const m of modules) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${m.name}"; filename="${m.name}"\r\nContent-Type: ${m.contentType}\r\n\r\n`));
    chunks.push(Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: new Uint8Array(Buffer.concat(chunks)), boundary };
}

/** workers.dev subdomains nobody can register (the demo's stand-in for Cloudflare's reserved and taken names). */
const RESERVED_SUBDOMAINS = new Set(['www', 'api', 'workers', 'cloudflare', 'example', 'test', 'admin']);

function registerWorkerRoutes(): void {
  route('GET', '/accounts/:accountId/workers/scripts', (req) => {
    const state = stateOf(req.account);
    return [...state.scripts.values()].map((s) => scriptObject(state, s));
  });

  route('GET', '/accounts/:accountId/workers/subdomain', (req) => {
    const subdomain = stateOf(req.account).workersSubdomain;
    if (!subdomain) fail(404, 10007, 'There is not a workers.dev subdomain on this account.');
    return { subdomain };
  });

  // Registers or changes the account's workers.dev subdomain. Subdomains are global: one another account holds (or a
  // reserved word) is refused.
  route('PUT', '/accounts/:accountId/workers/subdomain', (req) => {
    const subdomain = String(req.body?.subdomain ?? '').trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) fail(400, 10032, 'Subdomain must be a valid DNS label (letters, digits and hyphens, at most 63 characters).');
    const takenElsewhere = ACCOUNTS.some((other) => other.id !== req.account.id && stateOf(other).workersSubdomain === subdomain);
    if (takenElsewhere || RESERVED_SUBDOMAINS.has(subdomain)) fail(409, 10036, 'This subdomain is unavailable. Please choose a different one.');
    stateOf(req.account).workersSubdomain = subdomain;
    return { subdomain };
  });
  route('DELETE', '/accounts/:accountId/workers/subdomain', (req) => {
    const state = stateOf(req.account);
    if (!state.workersSubdomain) fail(404, 10007, 'There is not a workers.dev subdomain on this account.');
    state.workersSubdomain = null;
    return raw(null, 'application/json', {}, 204);
  });

  // ---- Script upload and removal --------------------------------------------------------

  route('PUT', '/accounts/:accountId/workers/scripts/:scriptName', (req) => {
    const state = stateOf(req.account);
    const name = req.params.scriptName!;
    const upload = readUpload(req, 'metadata');
    const now = nowIso();
    let script = state.scripts.get(name);
    if (!script) {
      const snapshot: WorkerSnapshot = {
        format: 'modules',
        mainModule: '',
        modules: [],
        handlers: [],
        compatibilityDate: now.slice(0, 10),
        compatibilityFlags: [],
        usageModel: 'standard',
        bindings: [],
      };
      script = {
        ...snapshot,
        name,
        createdOn: now,
        modifiedOn: now,
        etag: scriptEtag(name, now),
        logpush: false,
        placement: {},
        observability: { enabled: false },
        tailConsumers: [],
        limits: null,
        tags: [],
        hasAssets: false,
        lastDeployedFrom: 'api',
        schedules: [],
        subdomain: { enabled: false, previewsEnabled: false },
        versions: [],
        deployments: [],
        baseline: snapshot,
      };
      state.scripts.set(name, script);
    }
    applyCode(script, upload);
    const meta = upload.metadata;
    if (typeof meta.compatibility_date === 'string') script.compatibilityDate = meta.compatibility_date;
    if (Array.isArray(meta.compatibility_flags)) script.compatibilityFlags = meta.compatibility_flags.map(String);
    if (typeof meta.usage_model === 'string') script.usageModel = meta.usage_model;
    if (Array.isArray(meta.bindings)) script.bindings = resolveBindings(req.account, script.bindings, meta.bindings);
    publish(req.account, script, 'upload');
    if (script.versions.length === 1) script.baseline = snapshotOf(script);
    return { ...scriptObject(state, script), startup_time_ms: 4 };
  });

  route('DELETE', '/accounts/:accountId/workers/scripts/:scriptName', (req) => {
    const state = stateOf(req.account);
    const script = scriptOf(req);
    state.scripts.delete(script.name);
    for (const [zoneId, list] of state.routes) state.routes.set(zoneId, list.filter((r) => r.script !== script.name));
    state.domains = state.domains.filter((d) => d.service !== script.name);
    return null;
  });

  // ---- Settings, bindings, secrets --------------------------------------------------------

  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/settings', (req) => settingsObject(scriptOf(req)));

  route('PATCH', '/accounts/:accountId/workers/scripts/:scriptName/settings', (req) => {
    const script = scriptOf(req);
    const { metadata: settings } = readUpload(req, 'settings');
    if (settings.bindings !== undefined) script.bindings = resolveBindings(req.account, script.bindings, settings.bindings);
    if (typeof settings.compatibility_date === 'string') script.compatibilityDate = settings.compatibility_date;
    if (Array.isArray(settings.compatibility_flags)) script.compatibilityFlags = settings.compatibility_flags.map(String);
    if (typeof settings.usage_model === 'string') script.usageModel = settings.usage_model;
    if (settings.placement && typeof settings.placement === 'object') script.placement = settings.placement;
    if (settings.limits !== undefined) script.limits = settings.limits;
    const message = typeof settings.annotations?.['workers/message'] === 'string' ? String(settings.annotations['workers/message']).slice(0, 1000) : null;
    publish(req.account, script, 'version_upload', message);
    return settingsObject(script);
  });

  const scriptSettings = (s: WorkerScriptState) => ({
    logpush: s.logpush,
    observability: s.observability,
    tail_consumers: s.tailConsumers,
    tags: s.tags,
  });
  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/script-settings', (req) => scriptSettings(scriptOf(req)));
  route('PATCH', '/accounts/:accountId/workers/scripts/:scriptName/script-settings', (req) => {
    const script = scriptOf(req);
    const body = (req.body ?? {}) as Record<string, any>;
    if (typeof body.logpush === 'boolean') script.logpush = body.logpush;
    if (body.observability && typeof body.observability === 'object') script.observability = body.observability;
    if (Array.isArray(body.tail_consumers)) {
      const state = stateOf(req.account);
      for (const consumer of body.tail_consumers) {
        if (!state.scripts.has(String(consumer?.service))) fail(400, 10021, `Tail consumer '${String(consumer?.service)}' is not a Worker on this account.`);
      }
      script.tailConsumers = body.tail_consumers;
    }
    if (Array.isArray(body.tags)) script.tags = body.tags.map(String);
    script.modifiedOn = nowIso();
    return scriptSettings(script);
  });

  route('PUT', '/accounts/:accountId/workers/scripts/:scriptName/secrets', (req) => {
    const script = scriptOf(req);
    const name = String(req.body?.name ?? '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(400, 10021, 'Invalid secret name.');
    const clash = script.bindings.find((b) => b.name === name && b.type !== 'secret_text');
    if (clash) fail(400, 10053, `Binding name '${name}' already in use. Please use a different name and try again.`);
    // The value is write-only: only the name is kept.
    script.bindings = [...script.bindings.filter((b) => b.name !== name), { type: 'secret_text', name }];
    publish(req.account, script, 'secret');
    return { name, type: 'secret_text' };
  });

  route('DELETE', '/accounts/:accountId/workers/scripts/:scriptName/secrets/:secretName', (req) => {
    const script = scriptOf(req);
    const name = req.params.secretName!;
    if (!script.bindings.some((b) => b.name === name && b.type === 'secret_text')) fail(404, 10056, 'Binding not found.');
    script.bindings = script.bindings.filter((b) => b.name !== name);
    publish(req.account, script, 'secret');
    return null;
  });

  // ---- Versions and deployments -----------------------------------------------------------

  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/versions', (req) => {
    const script = scriptOf(req);
    const perPage = Math.max(1, Number(req.query.get('per_page')) || 25);
    const pageNo = Math.max(1, Number(req.query.get('page')) || 1);
    const items = script.versions.slice((pageNo - 1) * perPage, pageNo * perPage).map(versionObject);
    return ok(
      { items },
      { result_info: { page: pageNo, per_page: perPage, count: items.length, total_count: script.versions.length, total_pages: Math.max(1, Math.ceil(script.versions.length / perPage)) } }
    );
  });

  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/deployments', (req) => {
    const script = scriptOf(req);
    const perPage = Math.max(1, Number(req.query.get('per_page')) || 10);
    const pageNo = Math.max(1, Number(req.query.get('page')) || 1);
    const deployments = script.deployments.slice((pageNo - 1) * perPage, pageNo * perPage).map(deploymentObject);
    return ok(
      { deployments },
      { result_info: { page: pageNo, per_page: perPage, count: deployments.length, total_count: script.deployments.length, total_pages: Math.max(1, Math.ceil(script.deployments.length / perPage)) } }
    );
  });

  route('POST', '/accounts/:accountId/workers/scripts/:scriptName/deployments', (req) => {
    const script = scriptOf(req);
    const body = (req.body ?? {}) as Record<string, any>;
    const split = (Array.isArray(body.versions) ? body.versions : []) as Array<{ version_id?: string; percentage?: number }>;
    if (!split.length) fail(400, 10021, 'A deployment needs at least one version.');
    if (body.strategy !== undefined && body.strategy !== 'percentage') fail(400, 10021, "strategy must be 'percentage'.");
    if (split.length > 2) fail(400, 10021, 'A deployment can split traffic between at most two versions.');
    if (new Set(split.map((v) => v.version_id)).size !== split.length) fail(400, 10021, 'A version can appear only once in a deployment.');
    if (split.some((v) => typeof v.percentage !== 'number' || v.percentage < 0.01 || v.percentage > 100)) fail(400, 10021, 'Each percentage must be between 0.01 and 100.');
    if (split.reduce((sum, v) => sum + Math.round(Number(v.percentage) * 100), 0) !== 10_000) fail(400, 10021, 'Version percentages must add up to 100.');
    const versions = split.map((v) => {
      const version = script.versions.find((known) => known.id === v.version_id);
      if (!version) fail(404, 10021, `Version '${String(v.version_id)}' does not exist on this Worker.`);
      return { version, percentage: Number(v.percentage) };
    });
    const now = nowIso();
    const message = typeof body.annotations?.['workers/message'] === 'string' ? (body.annotations['workers/message'] as string) : null;
    const deployment: WorkerDeploymentState = {
      id: newUuid(`worker-deployment:${script.name}`),
      createdOn: now,
      source: 'api',
      authorEmail: apiAuthor(req.account),
      message,
      triggeredBy: 'deployment',
      versions: versions.map((v) => ({ version_id: v.version.id, percentage: v.percentage })),
    };
    script.deployments.unshift(deployment);
    // The version serving most traffic defines what the script looks like now.
    const primary = versions.slice().sort((a, b) => b.percentage - a.percentage)[0]!.version;
    Object.assign(script, snapshotOf(primary.snapshot ?? script.baseline));
    script.modifiedOn = now;
    script.etag = scriptEtag(script.name, now);
    script.lastDeployedFrom = 'api';
    return deploymentObject(deployment);
  });

  // ---- Code --------------------------------------------------------------------------------

  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/content/v2', (req) => {
    const script = scriptOf(req);
    if (script.format === 'service-worker') {
      const main = script.modules.find((m) => m.name === script.mainModule) ?? script.modules[0];
      return raw((main?.data ?? new Uint8Array()) as unknown as BodyInit, SERVICE_WORKER_TYPE, { 'cf-entrypoint': script.mainModule });
    }
    const { body, boundary } = multipartBody(script.modules);
    return raw(body as unknown as BodyInit, `multipart/form-data; boundary=${boundary}`, { 'cf-entrypoint': script.mainModule });
  });

  route('PUT', '/accounts/:accountId/workers/scripts/:scriptName/content', (req) => {
    const state = stateOf(req.account);
    const script = scriptOf(req);
    applyCode(script, readUpload(req, 'metadata'));
    publish(req.account, script, 'upload');
    return scriptObject(state, script);
  });

  // ---- Triggers ---------------------------------------------------------------------------

  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/schedules', (req) => ({ schedules: scriptOf(req).schedules }));
  route('PUT', '/accounts/:accountId/workers/scripts/:scriptName/schedules', (req) => {
    const script = scriptOf(req);
    const list = (Array.isArray(req.body) ? req.body : []) as Array<{ cron?: string }>;
    const now = nowIso();
    script.schedules = list.map((entry) => {
      const cron = String(entry?.cron ?? '').trim();
      if (cron.split(/\s+/).length !== 5) fail(400, 10100, `invalid cron string: ${cron}`);
      const existing = script.schedules.find((s) => s.cron === cron);
      return existing ?? { cron, created_on: now, modified_on: now };
    });
    if (!script.handlers.includes('scheduled') && script.schedules.length) script.handlers = [...script.handlers, 'scheduled'];
    return { schedules: script.schedules };
  });

  const subdomainObject = (s: WorkerScriptState) => ({ enabled: s.subdomain.enabled, previews_enabled: s.subdomain.previewsEnabled });
  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/subdomain', (req) => subdomainObject(scriptOf(req)));
  route('POST', '/accounts/:accountId/workers/scripts/:scriptName/subdomain', (req) => {
    const script = scriptOf(req);
    if (!stateOf(req.account).workersSubdomain) fail(400, 10063, 'You need to register a workers.dev subdomain before publishing to workers.dev.');
    if (typeof req.body?.enabled === 'boolean') script.subdomain.enabled = req.body.enabled;
    if (typeof req.body?.previews_enabled === 'boolean') script.subdomain.previewsEnabled = req.body.previews_enabled;
    if (!script.subdomain.enabled) script.subdomain.previewsEnabled = false;
    return subdomainObject(script);
  });

  // ---- Custom domains -----------------------------------------------------------------------

  const domainObject = (d: ComputeState['domains'][number]) => ({
    id: d.id,
    hostname: d.hostname,
    service: d.service,
    environment: 'production',
    zone_id: d.zoneId,
    zone_name: d.zoneName,
    cert_id: d.certId,
    enabled: true,
    previews_enabled: false,
  });

  route('GET', '/accounts/:accountId/workers/domains', (req) => {
    const { query } = req;
    return stateOf(req.account)
      .domains.filter((d) => !query.get('service') || d.service === query.get('service'))
      .filter((d) => !query.get('zone_id') || d.zoneId === query.get('zone_id'))
      .filter((d) => !query.get('hostname') || d.hostname === query.get('hostname'))
      .map(domainObject);
  });

  route('PUT', '/accounts/:accountId/workers/domains', (req) => {
    const state = stateOf(req.account);
    const hostname = String(req.body?.hostname ?? '').toLowerCase();
    const service = String(req.body?.service ?? '');
    const zone = req.account.zones.find((z) => z.id === req.body?.zone_id);
    if (!zone) fail(400, 100117, 'The zone does not belong to this account.');
    if (!state.scripts.has(service)) fail(404, 10007, 'This Worker does not exist on your account.');
    if (hostname !== zone.name && !hostname.endsWith(`.${zone.name}`)) fail(400, 100117, `Hostname '${hostname}' is not part of zone ${zone.name}.`);
    let domain = state.domains.find((d) => d.hostname === hostname);
    if (domain) {
      domain.service = service;
    } else {
      domain = { id: newId(`worker-domain:${hostname}`), hostname, service, zoneId: zone.id, zoneName: zone.name, certId: newUuid(`worker-domain-cert:${hostname}`) };
      state.domains.push(domain);
    }
    return domainObject(domain);
  });

  route('DELETE', '/accounts/:accountId/workers/domains/:domainId', (req) => {
    const state = stateOf(req.account);
    if (!state.domains.some((d) => d.id === req.params.domainId)) fail(404, 100114, 'Custom domain not found.');
    state.domains = state.domains.filter((d) => d.id !== req.params.domainId);
    return null;
  });

  // ---- Routes ---------------------------------------------------------------------------------

  const routeObject = (r: WorkerRouteState) => (r.script ? { id: r.id, pattern: r.pattern, script: r.script } : { id: r.id, pattern: r.pattern });
  const zoneRoutes = (req: FakeRequest): WorkerRouteState[] => {
    const state = stateOf(req.account);
    let list = state.routes.get(req.zone.id);
    if (!list) {
      list = [];
      state.routes.set(req.zone.id, list);
    }
    return list;
  };
  const routeInput = (req: FakeRequest, list: WorkerRouteState[], selfId?: string) => {
    const pattern = String(req.body?.pattern ?? '').trim();
    const script = typeof req.body?.script === 'string' && req.body.script ? (req.body.script as string) : null;
    if (!pattern.includes(req.zone.name)) fail(400, 10022, `Route pattern must include zone name: ${req.zone.name}`);
    if (list.some((r) => r.pattern === pattern && r.id !== selfId)) fail(409, 10020, 'A route with the same pattern already exists.');
    if (script && !stateOf(req.account).scripts.has(script)) fail(404, 10007, 'This Worker does not exist on your account.');
    return { pattern, script };
  };

  route('GET', '/zones/:zoneId/workers/routes', (req) => zoneRoutes(req).map(routeObject));
  route('POST', '/zones/:zoneId/workers/routes', (req) => {
    const list = zoneRoutes(req);
    const created: WorkerRouteState = { id: newId(`worker-route:${req.zone.id}`), ...routeInput(req, list) };
    list.push(created);
    return routeObject(created);
  });
  const routeOf = (req: FakeRequest): WorkerRouteState => {
    const found = zoneRoutes(req).find((r) => r.id === req.params.routeId);
    if (!found) fail(404, 10005, 'Route not found.');
    return found;
  };
  route('GET', '/zones/:zoneId/workers/routes/:routeId', (req) => routeObject(routeOf(req)));
  route('PUT', '/zones/:zoneId/workers/routes/:routeId', (req) => {
    const target = routeOf(req);
    Object.assign(target, routeInput(req, zoneRoutes(req), target.id));
    return routeObject(target);
  });
  route('DELETE', '/zones/:zoneId/workers/routes/:routeId', (req) => {
    const target = routeOf(req);
    const list = zoneRoutes(req);
    list.splice(list.indexOf(target), 1);
    return { id: target.id };
  });
}

// =======================================================================================
// Pages
// =======================================================================================

function projectOf(req: FakeRequest): PagesProjectState {
  const project = stateOf(req.account).projects.get(req.params.projectName ?? '');
  if (!project) fail(404, 8000007, 'Project not found. The specified project name does not match any of your existing projects.');
  settle(project);
  return project;
}

const RUNTIME_BUILD_MS = RUNTIME_STAGE_MS.reduce((sum, d) => sum + d, 0);

/** Finishes builds started at runtime once their time has passed. */
function settle(project: PagesProjectState): void {
  const now = Date.now();
  for (const d of project.deployments) {
    if (d.completesAt === null) continue;
    const started = d.completesAt - RUNTIME_BUILD_MS;
    if (now >= d.completesAt) {
      d.outcome = 'success';
      d.stages = buildStages('success', d.failedStage, started, RUNTIME_STAGE_MS);
      d.completesAt = null;
      if (d.environment === 'production') project.canonicalId = d.id;
      else d.aliases = [branchAlias(project.name, d.trigger.branch)];
      continue;
    }
    // Still running: show how far the pipeline got.
    let t = started;
    d.stages = d.stages.map((stage, i) => {
      const duration = RUNTIME_STAGE_MS[i] ?? 1_000;
      const from = t;
      t += duration;
      if (now >= t) return { ...stage, started_on: new Date(from).toISOString(), ended_on: new Date(t).toISOString(), status: 'success' };
      if (now >= from) return { ...stage, started_on: new Date(from).toISOString(), ended_on: null, status: 'active' };
      return { ...stage, started_on: null, ended_on: null, status: 'idle' };
    });
  }
}

function pagesDeploymentObject(project: PagesProjectState, d: PagesDeploymentState): Record<string, unknown> {
  const started = d.stages.filter((s) => s.started_on);
  const latest = started[started.length - 1] ?? d.stages[0] ?? null;
  const ended = d.stages.map((s) => s.ended_on).filter((v): v is string => Boolean(v));
  return {
    id: d.id,
    short_id: d.shortId,
    project_id: project.id,
    project_name: project.name,
    environment: d.environment,
    url: d.url,
    created_on: d.createdOn,
    modified_on: ended[ended.length - 1] ?? d.createdOn,
    aliases: d.aliases.length ? d.aliases : null,
    is_skipped: d.outcome === 'skipped',
    ...(d.skipReason ? { skip_reason: d.skipReason } : {}),
    latest_stage: latest,
    stages: d.stages,
    deployment_trigger: {
      type: d.trigger.type,
      metadata: {
        branch: d.trigger.branch,
        commit_hash: d.trigger.commitHash,
        commit_message: d.trigger.commitMessage,
        commit_dirty: d.trigger.commitDirty,
      },
    },
    build_config: project.buildConfig,
    source: project.source,
    production_branch: project.productionBranch,
    uses_functions: project.usesFunctions,
  };
}

function projectObject(project: PagesProjectState): Record<string, unknown> {
  const latest = project.deployments[0];
  const canonical = project.deployments.find((d) => d.id === project.canonicalId);
  return {
    id: project.id,
    name: project.name,
    subdomain: project.subdomain,
    domains: [project.subdomain, ...project.domains.map((d) => d.name)],
    production_branch: project.productionBranch,
    created_on: project.createdOn,
    ...(project.source ? { source: project.source } : {}),
    framework: project.framework,
    uses_functions: project.usesFunctions,
    production_script_name: `pages-worker--${project.id.slice(0, 7)}-production`,
    preview_script_name: `pages-worker--${project.id.slice(0, 7)}-preview`,
    build_config: project.buildConfig,
    deployment_configs: project.deploymentConfigs,
    latest_deployment: latest ? pagesDeploymentObject(project, latest) : null,
    canonical_deployment: canonical ? pagesDeploymentObject(project, canonical) : null,
  };
}

function pagesDomainObject(d: PagesDomainState): Record<string, unknown> {
  return {
    id: d.id,
    domain_id: d.id,
    name: d.name,
    status: d.status,
    created_on: d.createdOn,
    certificate_authority: d.certificateAuthority,
    zone_tag: d.zoneTag,
    validation_data: d.validation,
    verification_data: d.verification,
  };
}

/** Applies a `deployment_configs` patch of one environment (a `null` variable deletes it). */
function patchDeploymentConfig(config: Record<string, any>, patch: Record<string, any>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key !== 'env_vars') {
      config[key] = value;
      continue;
    }
    const vars = (config.env_vars ??= {}) as Record<string, unknown>;
    for (const [name, entry] of Object.entries((value ?? {}) as Record<string, any>)) {
      if (entry === null) delete vars[name];
      // Secret values are write-only: the fake never keeps them.
      else if (entry?.type === 'secret_text') vars[name] = { type: 'secret_text', value: '' };
      else vars[name] = { type: 'plain_text', value: String(entry?.value ?? '') };
    }
  }
}

/** Applies a `source.config` patch (deployment triggers); the repository itself cannot be changed this way. */
function patchSource(project: PagesProjectState, patch: Record<string, unknown>): void {
  if (!project.source) fail(400, 8000069, 'This project is not connected to a Git repository.');
  const setting = patch.preview_deployment_setting;
  if (setting !== undefined && !['all', 'none', 'custom'].includes(String(setting))) fail(400, 8000000, 'preview_deployment_setting must be all, none or custom.');
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'owner' || key === 'repo_name' || key === 'owner_id' || key === 'repo_id') continue;
    project.source.config[key] = value;
  }
  if (typeof patch.production_branch === 'string' && patch.production_branch) project.productionBranch = patch.production_branch;
}

/** Custom domains added at runtime become active a short while after they were added. */
const DOMAIN_ACTIVATION_MS = 20_000;
const domainActivation = new Map<string, number>();

function settleDomains(project: PagesProjectState): void {
  for (const d of project.domains) {
    const at = domainActivation.get(d.id);
    if (at === undefined || Date.now() < at) continue;
    domainActivation.delete(d.id);
    d.status = 'active';
    d.validation = { status: 'active', method: 'http' };
    d.verification = { status: 'active' };
  }
}

function registerPagesRoutes(): void {
  route('GET', '/accounts/:accountId/pages/projects', (req) => {
    const projects = [...stateOf(req.account).projects.values()];
    for (const project of projects) settle(project);
    return page(projects.map(projectObject), req.query, 10);
  });

  route('POST', '/accounts/:accountId/pages/projects', (req) => {
    const state = stateOf(req.account);
    const name = String(req.body?.name ?? '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(name)) fail(400, 8000011, 'Project names may only contain lowercase letters, digits and dashes.');
    if (state.projects.has(name)) fail(409, 8000002, 'A project with this name already exists. Choose a different project name.');
    const date = nowIso().slice(0, 10);
    const project: PagesProjectState = {
      id: newUuid(`pages-project:${name}`),
      name,
      subdomain: `${name}.pages.dev`,
      productionBranch: String(req.body?.production_branch ?? 'main'),
      createdOn: nowIso(),
      source: null,
      framework: '',
      usesFunctions: false,
      buildConfig: { build_command: null, destination_dir: null, root_dir: null, build_caching: null, web_analytics_tag: null, web_analytics_token: null },
      deploymentConfigs: { production: defaultDeploymentConfig(date), preview: defaultDeploymentConfig(date) },
      domains: [],
      deployments: [],
      canonicalId: null,
      logRoutes: ['/'],
    };
    state.projects.set(name, project);
    return projectObject(project);
  });

  route('GET', '/accounts/:accountId/pages/projects/:projectName', (req) => projectObject(projectOf(req)));

  route('PATCH', '/accounts/:accountId/pages/projects/:projectName', (req) => {
    const project = projectOf(req);
    const body = (req.body ?? {}) as Record<string, any>;
    if (typeof body.production_branch === 'string' && body.production_branch) {
      project.productionBranch = body.production_branch;
      if (project.source) project.source.config.production_branch = body.production_branch;
    }
    if (body.build_config && typeof body.build_config === 'object') project.buildConfig = { ...project.buildConfig, ...body.build_config };
    if (body.source?.config && typeof body.source.config === 'object') patchSource(project, body.source.config as Record<string, unknown>);
    for (const env of ['production', 'preview'] as PagesEnvName[]) {
      const patch = body.deployment_configs?.[env];
      if (patch && typeof patch === 'object') patchDeploymentConfig(project.deploymentConfigs[env], patch);
    }
    return projectObject(project);
  });

  route('DELETE', '/accounts/:accountId/pages/projects/:projectName', (req) => {
    const project = projectOf(req);
    if (project.domains.length) fail(400, 8000028, 'Remove the custom domains of this project before deleting it.');
    stateOf(req.account).projects.delete(project.name);
    return null;
  });

  route('POST', '/accounts/:accountId/pages/projects/:projectName/purge_build_cache', (req) => {
    projectOf(req);
    return null;
  });

  // ---- Deployments --------------------------------------------------------------------------

  const deploymentOf = (req: FakeRequest, project: PagesProjectState): PagesDeploymentState => {
    const found = project.deployments.find((d) => d.id === req.params.deploymentId);
    if (!found) fail(404, 8000009, 'Deployment not found.');
    return found;
  };

  route('GET', '/accounts/:accountId/pages/projects/:projectName/deployments', (req) => {
    const project = projectOf(req);
    const env = req.query.get('env');
    const list = project.deployments.filter((d) => !env || d.environment === env);
    return page(list.map((d) => pagesDeploymentObject(project, d)), req.query, 25);
  });

  route('GET', '/accounts/:accountId/pages/projects/:projectName/deployments/:deploymentId', (req) => {
    const project = projectOf(req);
    return pagesDeploymentObject(project, deploymentOf(req, project));
  });

  route('GET', '/accounts/:accountId/pages/projects/:projectName/deployments/:deploymentId/history/logs', (req) => {
    const project = projectOf(req);
    const data = pagesBuildLog(project, deploymentOf(req, project));
    return { total: data.length, includes_container_logs: true, data };
  });

  route('POST', '/accounts/:accountId/pages/projects/:projectName/deployments/:deploymentId/retry', (req) => {
    const project = projectOf(req);
    const source = deploymentOf(req, project);
    if (source.outcome === 'active') fail(400, 8000058, 'This deployment is still in progress.');
    const id = newUuid(`pages-deployment:${project.name}`);
    const started = Date.now();
    const retry: PagesDeploymentState = {
      ...structuredClone(source),
      id,
      shortId: id.slice(0, 8),
      url: `https://${id.slice(0, 8)}.${project.name}.pages.dev`,
      createdOn: new Date(started).toISOString(),
      outcome: 'active',
      failedStage: 'build',
      stages: buildStages('active', 'build', started, RUNTIME_STAGE_MS),
      skipReason: null,
      aliases: [],
      completesAt: started + RUNTIME_BUILD_MS,
    };
    project.deployments.unshift(retry);
    settle(project);
    return pagesDeploymentObject(project, retry);
  });

  // A deployment of the latest commit of a branch (Git projects); Direct Upload needs a manifest of uploaded files.
  route('POST', '/accounts/:accountId/pages/projects/:projectName/deployments', async (req) => {
    const project = projectOf(req);
    if (!/multipart\/form-data/i.test(req.contentType)) fail(400, 8000096, 'The request body must be multipart/form-data.');
    const form = await req.formData();
    if (!project.source) {
      fail(400, 8000096, 'A manifest of uploaded files is required to deploy a Direct Upload project. Deploy with Wrangler instead.');
    }
    const branch = String(form.get('branch') || project.productionBranch).trim();
    const previous = project.deployments.find((d) => d.trigger.branch === branch);
    if (!previous && branch !== project.productionBranch) {
      fail(400, 8000097, `Could not find the branch '${branch}' in ${String(project.source.config.owner)}/${String(project.source.config.repo_name)}.`);
    }
    const id = newUuid(`pages-deployment:${project.name}`);
    const started = Date.now();
    const deployment: PagesDeploymentState = {
      id,
      shortId: id.slice(0, 8),
      environment: branch === project.productionBranch ? 'production' : 'preview',
      url: `https://${id.slice(0, 8)}.${project.name}.pages.dev`,
      createdOn: new Date(started).toISOString(),
      trigger: {
        type: 'ad_hoc',
        branch,
        commitHash: previous?.trigger.commitHash ?? hex(`pages-commit:${project.name}:${branch}`, 40),
        commitMessage: previous?.trigger.commitMessage ?? `Latest commit on ${branch}`,
        commitDirty: false,
      },
      outcome: 'active',
      failedStage: 'build',
      stages: buildStages('active', 'build', started, RUNTIME_STAGE_MS),
      skipReason: null,
      aliases: [],
      completesAt: started + RUNTIME_BUILD_MS,
    };
    project.deployments.unshift(deployment);
    settle(project);
    return pagesDeploymentObject(project, deployment);
  });

  route('POST', '/accounts/:accountId/pages/projects/:projectName/deployments/:deploymentId/rollback', (req) => {
    const project = projectOf(req);
    const target = deploymentOf(req, project);
    if (target.environment !== 'production' || target.outcome !== 'success') {
      fail(400, 8000033, 'You can only roll back to a successful production deployment.');
    }
    if (project.canonicalId === target.id) fail(400, 8000034, 'This deployment already serves production traffic.');
    project.canonicalId = target.id;
    return pagesDeploymentObject(project, target);
  });

  route('DELETE', '/accounts/:accountId/pages/projects/:projectName/deployments/:deploymentId', (req) => {
    const project = projectOf(req);
    const target = deploymentOf(req, project);
    const force = req.query.get('force') === 'true';
    if (project.canonicalId === target.id) fail(400, 8000035, 'Cannot delete the deployment that serves production traffic. Roll back to another deployment first.');
    if (target.aliases.length && !force) fail(400, 8000036, 'This deployment has an active branch alias. Use force to delete it.');
    project.deployments.splice(project.deployments.indexOf(target), 1);
    return null;
  });

  // ---- Custom domains -------------------------------------------------------------------------

  route('GET', '/accounts/:accountId/pages/projects/:projectName/domains', (req) => {
    const project = projectOf(req);
    settleDomains(project);
    return page(project.domains.map(pagesDomainObject), req.query, 25);
  });

  const pagesDomainOf = (req: FakeRequest, project: PagesProjectState): PagesDomainState => {
    const found = project.domains.find((d) => d.name === req.params.domainName);
    if (!found) fail(404, 8000021, 'Domain not found on this project.');
    return found;
  };

  route('GET', '/accounts/:accountId/pages/projects/:projectName/domains/:domainName', (req) => {
    const project = projectOf(req);
    settleDomains(project);
    return pagesDomainObject(pagesDomainOf(req, project));
  });

  route('POST', '/accounts/:accountId/pages/projects/:projectName/domains', (req) => {
    const project = projectOf(req);
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(name)) fail(400, 8000015, 'Invalid domain name.');
    for (const other of stateOf(req.account).projects.values()) {
      if (other.domains.some((d) => d.name === name)) fail(409, 8000018, `'${name}' is already in use by project ${other.name}.`);
    }
    const zone = req.account.zones.filter((z) => name === z.name || name.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
    const domain: PagesDomainState = {
      id: newId(`pages-domain:${name}`),
      name,
      status: 'pending',
      createdOn: nowIso(),
      certificateAuthority: 'lets_encrypt',
      zoneTag: zone?.id ?? null,
      validation: { status: 'pending', method: 'http' },
      verification: zone
        ? { status: 'pending' }
        : { status: 'pending', error_message: `CNAME record for ${name} does not point to ${project.subdomain} yet` },
    };
    project.domains.push(domain);
    // Domains inside one of the account's zones verify on their own after a moment.
    if (zone) domainActivation.set(domain.id, Date.now() + DOMAIN_ACTIVATION_MS);
    return pagesDomainObject(domain);
  });

  route('PATCH', '/accounts/:accountId/pages/projects/:projectName/domains/:domainName', (req) => {
    const project = projectOf(req);
    const domain = pagesDomainOf(req, project);
    // A retry re-checks immediately: domains waiting for activation become active now.
    if (domainActivation.has(domain.id)) domainActivation.set(domain.id, 0);
    settleDomains(project);
    return pagesDomainObject(domain);
  });

  route('DELETE', '/accounts/:accountId/pages/projects/:projectName/domains/:domainName', (req) => {
    const project = projectOf(req);
    const domain = pagesDomainOf(req, project);
    project.domains.splice(project.domains.indexOf(domain), 1);
    domainActivation.delete(domain.id);
    return null;
  });
}

// =======================================================================================
// Live logs (tails)
// =======================================================================================

const TAIL_HOST = 'tail.demo.flarehub.invalid';
const tails = new Map<string, { id: string; account: string; script: string; expiresAt: string }>();

function registerTailRoutes(): void {
  route('POST', '/accounts/:accountId/workers/scripts/:scriptName/tails', (req) => {
    const script = scriptOf(req);
    const id = newUuid('tail');
    const expiresAt = new Date(Date.now() + 6 * 3600_000).toISOString();
    tails.set(id, { id, account: req.account.id, script: script.name, expiresAt });
    return ok({ id, url: `wss://${TAIL_HOST}/${req.account.id}/${encodeURIComponent(script.name)}/${id}`, expires_at: expiresAt });
  });
  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/tails', (req) => {
    const script = scriptOf(req);
    return ok([...tails.values()].filter((tail) => tail.account === req.account.id && tail.script === script.name)
      .map((tail) => ({ id: tail.id, url: `wss://${TAIL_HOST}/${tail.account}/${encodeURIComponent(tail.script)}/${tail.id}`, expires_at: tail.expiresAt })));
  });
  route('DELETE', '/accounts/:accountId/workers/scripts/:scriptName/tails/:id', (req) => {
    scriptOf(req);
    if (!tails.delete(req.params.id ?? '')) fail(404, 10007, 'Tail not found.');
    return ok(null);
  });
}

/** Tails still open in the fake (tests check that a closed viewer deletes its tail). */
export const openDemoTails = () => [...tails.values()];

const PATHS = ['/', '/api/products', '/api/cart', '/api/orders/1042', '/assets/app.js', '/api/search?q=lamp', '/login', '/api/inventory'];
const COUNTRIES = [['US', 'SJC'], ['DE', 'FRA'], ['JP', 'NRT'], ['GB', 'LHR'], ['SG', 'SIN'], ['BR', 'GRU']] as const;

/**
 * Invocations of a demo Worker, made up at a human pace: mostly fine requests to its routes, now and then a 404, a slow
 * upstream warning or an exception; Workers with cron triggers also run on schedule.
 */
export const demoTailConnector: TailConnector = (url) => {
  const [accountId = '', encoded = ''] = new URL(url).pathname.split('/').filter(Boolean);
  const account = accountById(accountId);
  const script = account ? stateOf(account).scripts.get(decodeURIComponent(encoded)) : undefined;
  const hosts = account && script ? [...stateOf(account).routes.values()].flat().filter((r) => r.script === script.name)
    .map((r) => r.pattern.replace(/\/\*?$/, '').replace(/^\*\.?/, '').split('/')[0]!).filter(Boolean) : [];
  const host = hosts[0] ?? `${script?.name ?? 'worker'}.northwind.workers.dev`;
  const crons = script?.schedules.map((s) => s.cron) ?? [];
  const events: Array<(raw: unknown) => void> = [];
  const closes: Array<(reason: string) => void> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let n = 0;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    for (const listener of closes) listener(reason);
  };
  const invocation = () => {
    n++;
    const now = Date.now();
    if (crons.length && n % 9 === 0) {
      return { outcome: 'ok', scriptName: script?.name, eventTimestamp: now, event: { cron: crons[0], scheduledTime: now },
        logs: [{ level: 'log', timestamp: now, message: ['Report job started', { rows: 1200 + n }] }], exceptions: [] };
    }
    const path = PATHS[n % PATHS.length]!;
    const [country, colo] = COUNTRIES[n % COUNTRIES.length]!;
    const failing = n % 6 === 4;
    const missing = n % 7 === 2;
    const logs: Array<Record<string, unknown>> = [{ level: 'log', timestamp: now, message: [`${failing ? 'POST' : 'GET'} ${path}`] }];
    if (n % 5 === 0) logs.push({ level: 'warn', timestamp: now + 3, message: ['Upstream slow', { ms: 840 + n }] });
    if (failing) logs.push({ level: 'error', timestamp: now + 5, message: ['Order service unavailable'] });
    return {
      outcome: failing ? 'exception' : 'ok', scriptName: script?.name, eventTimestamp: now,
      event: { request: { url: `https://${host}${path}`, method: failing ? 'POST' : 'GET', headers: { cookie: 'session=demo' }, cf: { country, colo } },
        response: failing ? undefined : { status: missing ? 404 : 200 } },
      logs,
      exceptions: failing ? [{ name: 'Error', message: 'fetch to orders.internal failed: 503', timestamp: now + 6 }] : [],
    };
  };
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      if (closed) return;
      if (!script) return finish('error');
      for (const listener of events) listener(invocation());
      schedule(600 + ((n * 397) % 1400));
    }, delay);
  };
  schedule(50);
  return {
    onEvent: (listener) => void events.push(listener),
    onClose: (listener) => void closes.push(listener),
    close: () => finish('stopped'),
  };
};

export function registerComputeRoutes(): void {
  registerWorkerRoutes();
  registerTailRoutes();
  registerPagesRoutes();
}
