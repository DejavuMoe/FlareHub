import { datasetsFor, destinationType, needsOwnershipChallenge, type LogpushScope } from '@flarehub/shared';
import type { TailSource } from '../services/worker-tail';
import { zoneById, type DemoAccount, type DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, route, type FakeRequest } from './router';
import { clone, hex, hoursAgo, minutesAgo, newUuid } from './util';

// ---------------------------------------------------------------------------------------
// Logpush jobs of zones and accounts, destination checks, ownership challenges and Instant Logs sessions.
//
// Zone jobs need an Enterprise zone; account datasets other than Workers trace events need an account with an
// Enterprise zone; Instant Logs need Business or Enterprise. Destinations that Cloudflare reaches through a bucket
// policy (S3, GCS, Azure, Sumo Logic) need the token from an ownership challenge file. In the demo the challenge
// message says what the file holds, as there is no bucket to open. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Job {
  id: number;
  name: string | null;
  dataset: string;
  enabled: boolean;
  destination_conf: string;
  filter: string | null;
  output_options: Record<string, unknown>;
  max_upload_bytes: number;
  max_upload_interval_seconds: number;
  max_upload_records: number;
  frequency: string;
  kind: string;
  last_complete: string | null;
  last_error: string | null;
  error_message: string | null;
}

const jobs = new Map<string, Job[]>();
let nextId = 410_000;
onZoneDeleted((zone) => jobs.delete(`zone:${zone.id}`));

const COMMON_HTTP = {
  ClientIP: 'IP address of the client.',
  ClientCountry: 'Two-letter country code of the client.',
  ClientRequestHost: 'Host requested by the client.',
  ClientRequestMethod: 'HTTP method of the client request.',
  ClientRequestURI: 'URI requested by the client.',
  ClientRequestUserAgent: 'User agent reported by the client.',
  ClientRequestReferer: 'HTTP Referer header.',
  ClientRequestProtocol: 'HTTP protocol of the client request.',
  ClientSSLProtocol: 'Client TLS protocol version.',
  EdgeStartTimestamp: 'Timestamp at which the edge received the request.',
  EdgeEndTimestamp: 'Timestamp at which the edge finished sending the response.',
  EdgeResponseStatus: 'HTTP status code returned by Cloudflare to the client.',
  EdgeResponseBytes: 'Number of bytes returned by the edge to the client.',
  EdgeColoCode: 'IATA airport code of the data center that received the request.',
  CacheCacheStatus: 'Cache status (hit, miss, expired …).',
  OriginResponseStatus: 'Status returned by the origin server.',
  OriginResponseDurationMs: 'Time taken by the origin to respond, in milliseconds.',
  RayID: 'ID of the request.',
  SecurityAction: 'Action of the security rule that matched the request.',
  WorkerSubrequest: 'Whether the request was a Worker subrequest.',
  BotScore: 'Likelihood that the request came from a bot (1-99).',
  ZoneName: 'Name of the zone.',
};

const FIELDS: Record<string, Record<string, string>> = {
  http_requests: COMMON_HTTP,
  firewall_events: {
    Action: 'Action taken by the firewall.', ClientIP: 'IP address of the client.', ClientCountry: 'Two-letter country code of the client.',
    ClientRequestHost: 'Host requested by the client.', ClientRequestPath: 'Path requested by the client.', ClientRequestMethod: 'HTTP method of the request.',
    Datetime: 'Time of the event.', RayID: 'ID of the request.', RuleID: 'ID of the rule that matched.', Source: 'Security product that matched.',
    Description: 'Description of the rule.', EdgeColoCode: 'Data center that handled the request.', UserAgent: 'User agent of the client.',
  },
  dns_logs: {
    Timestamp: 'Time of the query.', QueryName: 'Name queried.', QueryType: 'Type of the query.', ResponseCode: 'DNS response code.',
    SourceIP: 'IP address of the resolver.', ColoCode: 'Data center that answered.', EDNSSubnet: 'EDNS client subnet.', ResponseCached: 'Whether the answer came from cache.',
  },
  audit_logs: {
    ActionType: 'Type of action.', ActionResult: 'Whether the action succeeded.', ActorEmail: 'Email of the actor.', ActorIP: 'IP address of the actor.',
    ActorType: 'User, account or Cloudflare.', ID: 'ID of the entry.', Interface: 'Dashboard or API.', Metadata: 'Extra details.',
    NewValue: 'Value after the change.', OldValue: 'Value before the change.', OwnerID: 'Account ID.', ResourceID: 'ID of the changed resource.',
    ResourceType: 'Type of the changed resource.', When: 'Time of the action.',
  },
  workers_trace_events: {
    ScriptName: 'Name of the Worker.', Outcome: 'Outcome of the invocation.', EventType: 'Kind of event (fetch, scheduled …).', EventTimestampMs: 'Time of the event.',
    Exceptions: 'Uncaught exceptions.', Logs: 'console output.', CPUTimeMs: 'CPU time, in milliseconds.', WallTimeMs: 'Wall time, in milliseconds.',
    DispatchNamespace: 'Dispatch namespace of the Worker.', Event: 'Details of the triggering event.',
  },
  gateway_dns: {
    Datetime: 'Time of the query.', QueryName: 'Name queried.', QueryType: 'Type of the query.', ResolverDecision: 'Allowed, blocked or overridden.',
    SrcIP: 'Source IP of the query.', Email: 'Email of the user.', PolicyName: 'Gateway policy that matched.', Location: 'Gateway location.',
  },
};
const GENERIC = { Datetime: 'Time of the event.', ID: 'ID of the event.', AccountID: 'Account the event belongs to.', Details: 'Event details.' };
const fieldsOf = (dataset: string) => FIELDS[dataset] ?? GENERIC;

function key(scope: LogpushScope, id: string) {
  return `${scope}:${id}`;
}

function seed(scope: LogpushScope, owner: DemoZone | DemoAccount): Job[] {
  const base = { filter: null, max_upload_bytes: 0, max_upload_records: 0, frequency: 'high', kind: '', last_error: null, error_message: null };
  if (scope === 'zone' && (owner as DemoZone).name === 'northwind.example') {
    const zone = owner as DemoZone;
    return [
      {
        ...base, id: 400_101, name: 'http-requests-r2', dataset: 'http_requests', enabled: true,
        destination_conf: `r2://northwind-logs/http/{DATE}?account-id=${zone.accountId}&access-key-id=${hex('lp-r2-key', 32)}&secret-access-key=${hex('lp-r2-secret', 64)}`,
        output_options: { field_names: ['ClientIP', 'ClientRequestHost', 'ClientRequestMethod', 'ClientRequestURI', 'EdgeResponseStatus', 'EdgeStartTimestamp', 'RayID'], output_type: 'ndjson', timestamp_format: 'rfc3339' },
        max_upload_interval_seconds: 30, last_complete: minutesAgo(1),
      },
      {
        ...base, id: 400_102, name: 'firewall-events-datadog', dataset: 'firewall_events', enabled: true,
        destination_conf: `datadog://http-intake.logs.datadoghq.com/api/v2/logs?header_DD-API-KEY=${hex('lp-dd-key', 32)}&ddsource=cloudflare&service=northwind`,
        output_options: { field_names: ['Action', 'ClientIP', 'ClientRequestHost', 'ClientRequestPath', 'Datetime', 'RayID', 'RuleID', 'Source'], output_type: 'ndjson', timestamp_format: 'unixnano' },
        max_upload_interval_seconds: 0, last_complete: hoursAgo(74), last_error: minutesAgo(9),
        error_message: 'Destination rejected the batch: 403 Forbidden (the Datadog API key is invalid or was revoked).',
      },
    ];
  }
  if (scope === 'account' && (owner as DemoAccount).key === 'northwind') {
    return [{
      ...base, id: 400_201, name: 'audit-logs-s3', dataset: 'audit_logs', enabled: true,
      destination_conf: 's3://northwind-audit/cloudflare/{DATE}?region=eu-west-1&sse=AES256',
      output_options: { field_names: ['ActionType', 'ActionResult', 'ActorEmail', 'ActorIP', 'ResourceType', 'ResourceID', 'When'], output_type: 'ndjson', timestamp_format: 'rfc3339' },
      max_upload_interval_seconds: 300, last_complete: minutesAgo(14),
    }];
  }
  return [];
}

function ownerOf(req: FakeRequest, scope: LogpushScope): { id: string; list: Job[] } {
  const owner = scope === 'zone' ? req.zone : req.account;
  const id = key(scope, owner.id);
  let list = jobs.get(id);
  if (!list) {
    list = seed(scope, owner);
    jobs.set(id, list);
  }
  return { id, list };
}

const enterpriseAccount = (account: DemoAccount) => account.zones.some((zone) => zone.plan === 'enterprise');

function requireLogpush(req: FakeRequest, scope: LogpushScope): void {
  if (scope === 'zone' && req.zone.plan !== 'enterprise') fail(403, 1004, 'Logpush is not available for this zone: it needs an Enterprise plan.');
}

function requireDataset(req: FakeRequest, scope: LogpushScope, dataset: unknown): string {
  if (typeof dataset !== 'string' || !(datasetsFor(scope) as readonly string[]).includes(dataset)) fail(400, 1002, `Invalid dataset for a ${scope} job.`);
  if (scope === 'account' && dataset !== 'workers_trace_events' && !enterpriseAccount(req.account)) {
    fail(403, 1004, `The ${dataset} dataset needs an Enterprise account; only workers_trace_events is available on this account.`);
  }
  return dataset;
}

/** What Cloudflare says about a destination before it pushes there; null when it is usable. */
function destinationProblem(conf: string): string | null {
  const type = destinationType(conf);
  if (!type) return 'Destination is not supported: use r2://, s3://, gs://, azure://, datadog://, splunk:// or https://.';
  let url: URL;
  try { url = new URL(conf); } catch { return 'Destination is not a valid URL.'; }
  if (type === 'r2' && (!url.searchParams.get('account-id') || !url.searchParams.get('access-key-id') || !url.searchParams.get('secret-access-key'))) {
    return 'R2 destinations need account-id, access-key-id and secret-access-key.';
  }
  if (type === 's3' && !url.searchParams.get('region')) return 'S3 destinations need a region parameter.';
  if (type === 'http' && url.protocol !== 'https:') return 'HTTP destinations must use https.';
  if (type === 'datadog' && ![...url.searchParams.keys()].some((name) => name.toLowerCase() === 'header_dd-api-key')) return 'Datadog destinations need a header_DD-API-KEY parameter.';
  return null;
}

/** The token Cloudflare writes into a destination's challenge file. */
export const demoOwnershipToken = (conf: string) => hex(`logpush-ownership:${conf}`, 48);

function checkJobBody(body: Record<string, unknown>, dataset: string, current?: Job): Partial<Job> {
  const fields: Partial<Job> = {};
  if (body.destination_conf !== undefined) {
    const conf = String(body.destination_conf);
    const problem = destinationProblem(conf);
    if (problem) fail(400, 1003, problem);
    if (needsOwnershipChallenge(conf) && conf !== current?.destination_conf && body.ownership_challenge !== demoOwnershipToken(conf)) {
      fail(400, 1005, 'ownership_challenge is missing or invalid: request a challenge for this destination and send the token from its file.');
    }
    fields.destination_conf = conf;
  } else if (!current) fail(400, 1003, 'destination_conf is required.');
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string' || body.name.length > 512 || !/^[a-zA-Z0-9._-]*$/.test(body.name)) fail(400, 1006, 'name may only contain letters, digits, dot, dash and underscore.');
    fields.name = body.name || null;
  }
  if (body.enabled !== undefined) fields.enabled = body.enabled === true;
  if (body.filter !== undefined) {
    const filter = String(body.filter ?? '');
    if (filter) {
      try {
        const parsed = JSON.parse(filter);
        if (!parsed || typeof parsed !== 'object' || !('where' in parsed)) throw new Error('no where');
      } catch { fail(400, 1007, 'filter must be a JSON object with a "where" clause.'); }
    }
    fields.filter = filter || null;
  }
  if (body.output_options !== undefined) {
    const output = (body.output_options && typeof body.output_options === 'object' ? body.output_options : {}) as Record<string, unknown>;
    const names = output.field_names;
    if (!Array.isArray(names) || !names.length) fail(400, 1008, 'output_options.field_names must list at least one field.');
    const known = fieldsOf(dataset);
    const unknown = names.filter((name) => typeof name !== 'string' || !(name in known));
    if (unknown.length) fail(400, 1008, `Unknown fields for ${dataset}: ${unknown.join(', ')}.`);
    if (output.sample_rate !== undefined && !(typeof output.sample_rate === 'number' && output.sample_rate > 0 && output.sample_rate <= 1)) fail(400, 1009, 'sample_rate must be greater than 0 and at most 1.');
    fields.output_options = output;
  } else if (!current) fail(400, 1008, 'output_options.field_names must list at least one field.');
  const ranges = [['max_upload_bytes', 5_000_000, 1_000_000_000], ['max_upload_interval_seconds', 30, 300], ['max_upload_records', 1000, 1_000_000]] as const;
  for (const [name, min, max] of ranges) {
    if (body[name] === undefined) continue;
    const value = body[name];
    if (typeof value !== 'number' || (value !== 0 && (value < min || value > max))) fail(400, 1010, `${name} must be 0 or between ${min} and ${max}.`);
    fields[name] = value;
  }
  return fields;
}

// ---------------------------------------------------------------------------------------
// Instant Logs
// ---------------------------------------------------------------------------------------

const LOGS_HOST = 'logs.demo.flarehub.invalid';
const sessions = new Map<string, { zoneId: string; fields: string; filter: string; sample: number }>();

function registerScope(scope: LogpushScope): void {
  const prefix = scope === 'zone' ? '/zones/:zoneId' : '/accounts/:accountId';

  route('GET', `${prefix}/logpush/jobs`, (req) => {
    requireLogpush(req, scope);
    return clone(ownerOf(req, scope).list);
  });

  route('GET', `${prefix}/logpush/datasets/:dataset/fields`, (req) => {
    requireLogpush(req, scope);
    const dataset = requireDataset(req, scope, req.params.dataset);
    return { ...fieldsOf(dataset) };
  });

  route('POST', `${prefix}/logpush/validate/destination`, (req) => {
    requireLogpush(req, scope);
    const problem = destinationProblem(String(req.body?.destination_conf ?? ''));
    return { valid: !problem, message: problem ?? '' };
  });

  route('POST', `${prefix}/logpush/validate/destination/exists`, (req) => {
    requireLogpush(req, scope);
    const conf = String(req.body?.destination_conf ?? '');
    return { exists: ownerOf(req, scope).list.some((job) => job.destination_conf === conf) };
  });

  route('POST', `${prefix}/logpush/ownership`, (req) => {
    requireLogpush(req, scope);
    const conf = String(req.body?.destination_conf ?? '');
    const problem = destinationProblem(conf);
    if (problem) fail(400, 1003, problem);
    if (!needsOwnershipChallenge(conf)) return { filename: null, message: 'This destination does not need an ownership challenge.', valid: true };
    const filename = `ownership-challenge-${hex(`lp-file:${conf}`, 8)}.txt`;
    return { filename, message: `Challenge written to ${filename}. Demo: the file contains ${demoOwnershipToken(conf)}`, valid: true };
  });

  route('POST', `${prefix}/logpush/ownership/validate`, (req) => {
    requireLogpush(req, scope);
    const conf = String(req.body?.destination_conf ?? '');
    return { valid: Boolean(conf) && req.body?.ownership_challenge === demoOwnershipToken(conf) };
  });

  route('POST', `${prefix}/logpush/jobs`, (req) => {
    requireLogpush(req, scope);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const dataset = requireDataset(req, scope, body.dataset ?? 'http_requests');
    const fields = checkJobBody(body, dataset);
    const job: Job = {
      id: nextId++, name: null, dataset, enabled: false, destination_conf: '', filter: null, output_options: {},
      max_upload_bytes: 0, max_upload_interval_seconds: 0, max_upload_records: 0, frequency: 'high', kind: '',
      last_complete: null, last_error: null, error_message: null, ...fields,
    };
    ownerOf(req, scope).list.push(job);
    return clone(job);
  });

  const find = (req: FakeRequest) => {
    requireLogpush(req, scope);
    const job = ownerOf(req, scope).list.find((item) => String(item.id) === req.params.jobId);
    if (!job) fail(404, 1001, 'Job not found.');
    return job;
  };

  route('GET', `${prefix}/logpush/jobs/:jobId`, (req) => clone(find(req)));

  route('PUT', `${prefix}/logpush/jobs/:jobId`, (req) => {
    const job = find(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (body.dataset !== undefined && body.dataset !== job.dataset) fail(400, 1002, 'The dataset of a job cannot be changed.');
    Object.assign(job, checkJobBody(body, job.dataset, job));
    // A job turned back on starts with a clean slate until its next push.
    if (body.enabled === true && job.error_message && body.destination_conf !== undefined) {
      job.last_error = null;
      job.error_message = null;
    }
    return clone(job);
  });

  route('DELETE', `${prefix}/logpush/jobs/:jobId`, (req) => {
    const job = find(req);
    const { list } = ownerOf(req, scope);
    list.splice(list.indexOf(job), 1);
    return { id: job.id };
  });
}

export function registerLogpushRoutes(): void {
  registerScope('zone');
  registerScope('account');

  const requireInstantLogs = (req: FakeRequest) => {
    if (req.zone.plan !== 'business' && req.zone.plan !== 'enterprise') fail(403, 1011, 'Instant Logs needs a Business or Enterprise plan.');
  };
  route('GET', '/zones/:zoneId/logpush/edge/jobs', (req) => {
    requireInstantLogs(req);
    return [...sessions.entries()].filter(([, session]) => session.zoneId === req.zone.id).map(([id, session]) => ({
      session_id: id, fields: session.fields, filter: session.filter, sample: session.sample,
      destination_conf: `wss://${LOGS_HOST}/instant-logs/ws/sessions/${id}`,
    }));
  });
  route('POST', '/zones/:zoneId/logpush/edge/jobs', (req) => {
    requireInstantLogs(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const sample = typeof body.sample === 'number' ? body.sample : 1;
    if (![1, 10, 100, 1000].includes(sample)) fail(400, 1012, 'sample must be 1, 10, 100 or 1000.');
    const id = newUuid('instant-logs');
    const session = { zoneId: req.zone.id, fields: String(body.fields ?? ''), filter: String(body.filter ?? ''), sample };
    sessions.set(id, session);
    return { session_id: id, fields: session.fields, filter: session.filter, sample, destination_conf: `wss://${LOGS_HOST}/instant-logs/ws/sessions/${id}` };
  });
}

/** Instant Logs sessions still open in the fake (tests check that a closed viewer ends its session). */
export const openInstantLogSessions = () => [...sessions.keys()];

/** Puts a zone's or an account's jobs back to the fixture. */
export function resetDemoLogpush(scope: LogpushScope, id: string): void {
  jobs.delete(key(scope, id));
}

type Condition = { key?: string; operator?: string; value?: unknown };

function matches(record: Record<string, unknown>, filter: string): boolean {
  if (!filter) return true;
  let parsed: { where?: { and?: Condition[] } & Condition };
  try { parsed = JSON.parse(filter); } catch { return true; }
  const conditions = parsed.where?.and ?? (parsed.where ? [parsed.where] : []);
  return conditions.every(({ key: name, operator, value }) => {
    const actual = name ? record[name] : undefined;
    if (operator === 'eq') return actual === value;
    if (operator === 'contains') return String(actual ?? '').includes(String(value ?? ''));
    if (operator === 'geq') return Number(actual) >= Number(value);
    return true;
  });
}

const PATHS = ['/', '/products', '/products/lamp-42', '/cart', '/api/orders', '/api/search?q=desk', '/login', '/assets/app.js', '/assets/site.css', '/blog/spring-sale'];
const AGENTS = ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36', 'curl/8.7.1', 'Googlebot/2.1 (+http://www.google.com/bot.html)'];
const PLACES = [['US', 'SJC'], ['DE', 'FRA'], ['JP', 'NRT'], ['GB', 'LHR'], ['BR', 'GRU'], ['SG', 'SIN']] as const;
const CACHE = ['hit', 'miss', 'dynamic', 'hit', 'revalidated'];

/** Requests to a demo zone at a human pace, filtered and sampled the way the session asked. */
export const demoInstantLogsConnector = (url: string): TailSource => {
  const id = new URL(url).pathname.split('/').pop() ?? '';
  const session = sessions.get(id);
  const zone = session ? zoneById(session.zoneId) : undefined;
  const hosts = zone ? [zone.name, `www.${zone.name}`, `api.${zone.name}`] : ['demo.example'];
  const events: Array<(raw: unknown) => void> = [];
  const closes: Array<(reason: string) => void> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let n = 0;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    sessions.delete(id);
    for (const listener of closes) listener(reason);
  };
  const record = () => {
    n++;
    const path = PATHS[n % PATHS.length]!;
    const [country, colo] = PLACES[n % PLACES.length]!;
    const status = n % 11 === 7 ? 503 : n % 7 === 3 ? 404 : n % 13 === 5 ? 403 : path === '/login' && n % 2 ? 302 : 200;
    return {
      EdgeStartTimestamp: Date.now() * 1e6, RayID: hex(`ray:${id}:${n}`, 16), ClientIP: `198.51.100.${(n * 37) % 254 + 1}`, ClientCountry: country.toLowerCase(),
      ClientRequestMethod: path.startsWith('/api/orders') ? 'POST' : 'GET', ClientRequestHost: hosts[n % hosts.length], ClientRequestURI: path,
      EdgeResponseStatus: status, EdgeResponseBytes: 400 + ((n * 7919) % 48_000), CacheCacheStatus: path.startsWith('/assets') ? 'hit' : CACHE[n % CACHE.length],
      ClientRequestUserAgent: AGENTS[n % AGENTS.length], EdgeColoCode: colo, SecurityAction: status === 403 ? 'block' : '',
    };
  };
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      if (closed) return;
      const next = record();
      if (n % (session?.sample ?? 1) === 0 && matches(next, session?.filter ?? '')) for (const listener of events) listener(next);
      schedule(250 + ((n * 431) % 900));
    }, delay);
  };
  queueMicrotask(() => (session ? schedule(150) : finish('error')));
  return {
    onEvent: (listener) => void events.push(listener),
    onClose: (listener) => void closes.push(listener),
    close: () => finish('stopped'),
  };
};
