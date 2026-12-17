import { z } from 'zod';
import { keyed } from './validation';

/**
 * Logpush jobs (`/zones/{zone_id}/logpush/jobs`, `/accounts/{account_id}/logpush/jobs`): a dataset, the fields to
 * send and a destination Cloudflare pushes batches of logs to. A destination (`destination_conf`) often carries
 * credentials in its query string (S3 keys, SAS signatures, API tokens in headers), so FlareHub only ever shows it
 * redacted. Instant Logs (`/zones/{zone_id}/logpush/edge/jobs`) stream a zone's requests live instead.
 */

/** Datasets a zone job can push. */
export const LOGPUSH_ZONE_DATASETS = [
  'http_requests', 'firewall_events', 'dns_logs', 'nel_reports', 'page_shield_events', 'spectrum_events', 'websocket_analytics', 'zaraz_events',
] as const;

/** Datasets an account job can push. */
export const LOGPUSH_ACCOUNT_DATASETS = [
  'audit_logs', 'audit_logs_v2', 'workers_trace_events', 'access_requests', 'gateway_dns', 'gateway_http', 'gateway_network',
  'zero_trust_network_sessions', 'device_posture_results', 'dns_firewall_logs', 'network_analytics_logs', 'magic_ids_detections',
  'casb_findings', 'dlp_forensic_copies', 'email_security_alerts', 'email_security_post_delivery_events', 'ssh_logs', 'sinkhole_http_logs',
  'biso_user_actions', 'dex_application_tests', 'dex_device_state_events', 'ipsec_logs', 'magic_bgp_logs', 'mnm_flow_logs',
  'warp_config_changes', 'warp_toggle_changes', 'zero_trust_risk_events', 'turnstile_events', 'ai_gateway_events', 'mcp_portal_logs',
  'account_abuse_protection_events',
] as const;

export const LOGPUSH_DATASETS = [...LOGPUSH_ZONE_DATASETS, ...LOGPUSH_ACCOUNT_DATASETS] as const;
export type LogpushDataset = (typeof LOGPUSH_DATASETS)[number];
export type LogpushScope = 'zone' | 'account';

export const datasetsFor = (scope: LogpushScope): readonly LogpushDataset[] => (scope === 'zone' ? LOGPUSH_ZONE_DATASETS : LOGPUSH_ACCOUNT_DATASETS);

export const LOGPUSH_OUTPUT_TYPES = ['ndjson', 'csv'] as const;
export const LOGPUSH_TIMESTAMP_FORMATS = ['unixnano', 'unix', 'rfc3339', 'rfc3339ms', 'rfc3339ns'] as const;

/** Where logs go, read from the destination's scheme and host. */
export const LOGPUSH_DESTINATION_TYPES = ['r2', 's3', 'gcs', 'azure', 'datadog', 'splunk', 'newrelic', 'sumo', 'http'] as const;
export type LogpushDestinationType = (typeof LOGPUSH_DESTINATION_TYPES)[number];

/** What a placeholder stands in for in a redacted destination. */
export const REDACTED = 'REDACTED';

/** Query parameters that only steer delivery and are safe to show; every other value is treated as a secret. */
const SAFE_PARAMS = new Set([
  'region', 'account-id', 'sse', 'sse-kms-key-id', 'ddsource', 'service', 'host', 'ddtags', 'channel', 'sourcetype', 'insecure-skip-verify',
  'format', 'endpoint', 'compression', 'tags', 'source', 'index', 'dataset', 'content-type',
]);

/** A path segment that looks like a token (long and opaque), such as a Sumo Logic collector code. */
const TOKENISH = /^[A-Za-z0-9+/=_-]{32,}$/;

/** A path segment as written (`{DATE}` rather than `%7BDATE%7D`). */
function readable(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

export function destinationType(conf: string): LogpushDestinationType | null {
  const scheme = /^([a-z0-9+.-]+):\/\//i.exec(conf.trim())?.[1]?.toLowerCase();
  if (!scheme) return null;
  if (scheme === 'r2' || scheme === 's3' || scheme === 'azure' || scheme === 'datadog' || scheme === 'splunk') return scheme;
  if (scheme === 'gs') return 'gcs';
  if (scheme === 'https' || scheme === 'http') {
    let host = '';
    try { host = new URL(conf).hostname; } catch { return null; }
    if (host.endsWith('.sumologic.com')) return 'sumo';
    if (host.endsWith('.newrelic.com')) return 'newrelic';
    return 'http';
  }
  return null;
}

/**
 * Destinations where Cloudflare first writes a challenge file the owner has to read back, because it has no
 * credentials of its own there (bucket policies grant Cloudflare's account access).
 */
export function needsOwnershipChallenge(conf: string): boolean {
  const type = destinationType(conf);
  return type === 's3' || type === 'gcs' || type === 'azure' || type === 'sumo';
}

/** The secret values a destination carries (for scrubbing them from error messages too). */
export function destinationSecrets(conf: string): string[] {
  const secrets: string[] = [];
  let url: URL;
  try { url = new URL(conf); } catch { return conf ? [conf] : []; }
  if (url.username) secrets.push(readable(url.username));
  if (url.password) secrets.push(readable(url.password));
  for (const [key, value] of url.searchParams) if (value && !SAFE_PARAMS.has(key.toLowerCase())) secrets.push(value);
  const sumo = url.hostname.endsWith('.sumologic.com');
  const segments = url.pathname.split('/').filter(Boolean);
  segments.forEach((segment, index) => {
    if (TOKENISH.test(readable(segment)) || (sumo && index === segments.length - 1)) secrets.push(readable(segment));
  });
  return secrets.filter((secret) => secret.length >= 4);
}

/**
 * A destination with every secret replaced by `REDACTED`: credentials in the authority, every query value that is
 * not known to be harmless (keys, SAS signatures, `header_*` tokens) and opaque tokens in the path.
 */
export function redactDestination(conf: string): string {
  const trimmed = conf.trim();
  if (!trimmed) return '';
  const scheme = /^([a-z0-9+.-]+):\/\//i.exec(trimmed)?.[1];
  let url: URL;
  try { url = new URL(trimmed); } catch { return scheme ? `${scheme}://${REDACTED}` : REDACTED; }
  const sumo = url.hostname.endsWith('.sumologic.com');
  const segments = url.pathname.split('/');
  const last = segments.reduce((at, segment, index) => (segment ? index : at), -1);
  const path = segments.map((segment, index) => (segment && (TOKENISH.test(readable(segment)) || (sumo && index === last)) ? REDACTED : readable(segment))).join('/');
  const params = [...url.searchParams].map(([key, value]) =>
    `${encodeURIComponent(key)}=${SAFE_PARAMS.has(key.toLowerCase()) ? encodeURIComponent(value) : REDACTED}`);
  const auth = url.username || url.password ? `${REDACTED}@` : '';
  return `${url.protocol}//${auth}${url.host}${path}${params.length ? `?${params.join('&')}` : ''}`;
}

/** Replaces every secret of `conf` that appears in `text` (a Cloudflare error message, say). */
export function scrubDestinationSecrets(text: string, conf: string): string {
  let out = text;
  for (const secret of destinationSecrets(conf).sort((a, b) => b.length - a.length)) out = out.split(secret).join(REDACTED);
  return out;
}

const DATASET = z.enum(LOGPUSH_DATASETS);
const Name = z.string().trim().max(512).regex(/^[a-zA-Z0-9._-]*$/, 'Use letters, digits, dot, dash or underscore');

const Destination = z.string().trim().min(1, { message: 'Enter a destination', ...keyed('required') }).max(4096)
  .refine((value) => destinationType(value) !== null, { message: 'Use a destination such as r2://bucket/path?account-id=…, s3://bucket/path?region=…, gs://bucket/path or https://logs.example.com' });

const Challenge = z.string().trim().min(1, { message: 'Paste the token from the challenge file', ...keyed('required') }).max(4096)
  .regex(/^[a-zA-Z0-9/+._-]*$/, 'Paste the token exactly as it is in the challenge file');

/** Cloudflare's filter object as JSON text (`{"where": {…}}`), checked to be an object. */
const FilterText = z.string().trim().max(10_000).refine((text) => {
  if (!text) return true;
  try {
    const value: unknown = JSON.parse(text);
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  } catch { return false; }
}, { message: 'Enter a filter as a JSON object, such as {"where":{"key":"ClientRequestHost","operator":"eq","value":"example.com"}}', ...keyed('json') });

const FieldName = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.]+$/);

/** Batch limits: `0` leaves the choice to Cloudflare. */
const MaxBytes = z.number().int().refine((value) => value === 0 || (value >= 5_000_000 && value <= 1_000_000_000), { message: 'Between 5 MB and 1 GB, or 0 for the default' });
const MaxSeconds = z.number().int().refine((value) => value === 0 || (value >= 30 && value <= 300), { message: 'Between 30 and 300 seconds, or 0 for the default' });
const MaxRecords = z.number().int().refine((value) => value === 0 || (value >= 1000 && value <= 1_000_000), { message: 'Between 1,000 and 1,000,000 lines, or 0 for the default' });

const JobOptions = {
  name: Name.optional(),
  fields: z.array(FieldName).min(1, { message: 'Choose at least one field' }).max(500),
  enabled: z.boolean().default(true),
  filter: FilterText.optional(),
  outputType: z.enum(LOGPUSH_OUTPUT_TYPES).optional(),
  timestampFormat: z.enum(LOGPUSH_TIMESTAMP_FORMATS).optional(),
  sampleRate: z.number().gt(0).max(1).optional(),
  maxUploadBytes: MaxBytes.optional(),
  maxUploadIntervalSeconds: MaxSeconds.optional(),
  maxUploadRecords: MaxRecords.optional(),
};

export const CreateLogpushJobSchema = z.object({
  dataset: DATASET,
  destination: Destination,
  /** The token from the challenge file, for destinations that need one. */
  ownershipChallenge: Challenge.optional(),
  ...JobOptions,
}).strict();
export type CreateLogpushJobInput = z.input<typeof CreateLogpushJobSchema>;

/**
 * Changes to a job; what is left out stays. The dataset is fixed. A new destination replaces the current one (which
 * FlareHub never shows unredacted, so it cannot be edited in place).
 */
export const UpdateLogpushJobSchema = z.object({
  destination: Destination.optional(),
  ownershipChallenge: Challenge.optional(),
  ...JobOptions,
  fields: JobOptions.fields.optional(),
  enabled: z.boolean().optional(),
}).strict().refine((body) => Object.values(body).some((value) => value !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateLogpushJobInput = z.input<typeof UpdateLogpushJobSchema>;

export const LogpushDestinationSchema = z.object({ destination: Destination }).strict();
export const LogpushOwnershipSchema = z.object({ destination: Destination, challenge: Challenge }).strict();

export interface LogpushJob {
  id: number;
  name: string | null;
  dataset: string;
  enabled: boolean;
  /** Redacted: secrets replaced by `REDACTED`. */
  destination: string;
  destinationType: LogpushDestinationType | null;
  fields: string[];
  outputType: string | null;
  timestampFormat: string | null;
  sampleRate: number | null;
  filter: string | null;
  /** Deprecated by Cloudflare in favour of the max upload settings, still reported. */
  frequency: 'high' | 'low' | null;
  maxUploadBytes: number | null;
  maxUploadIntervalSeconds: number | null;
  maxUploadRecords: number | null;
  lastComplete: string | null;
  lastError: string | null;
  errorMessage: string | null;
}

export type LogpushJobList =
  | { available: true; jobs: LogpushJob[] }
  | { available: false; reason: string; jobs: [] };

export interface LogpushField {
  name: string;
  description: string;
}

export interface LogpushDestinationCheck {
  valid: boolean;
  message: string | null;
  ownershipRequired: boolean;
  /** Another job of this zone or account already pushes there. */
  exists: boolean;
}

/** Whether a job is failing now: Cloudflare sets `last_error` later than `last_complete` while it is. */
export function logpushFailing(job: Pick<LogpushJob, 'lastError' | 'lastComplete' | 'errorMessage'>): boolean {
  if (!job.lastError) return false;
  return !job.lastComplete || job.lastError > job.lastComplete;
}

// ---------------------------------------------------------------------------------------
// Instant Logs
// ---------------------------------------------------------------------------------------

/** Fields an Instant Logs session asks for (of the `http_requests` dataset). */
export const INSTANT_LOG_FIELDS = [
  'EdgeStartTimestamp', 'RayID', 'ClientIP', 'ClientCountry', 'ClientRequestMethod', 'ClientRequestHost', 'ClientRequestURI',
  'EdgeResponseStatus', 'EdgeResponseBytes', 'CacheCacheStatus', 'ClientRequestUserAgent', 'EdgeColoCode', 'SecurityAction',
] as const;

/** Sample rates Instant Logs accepts: 1 is every request, 10 one in ten … */
export const INSTANT_LOG_SAMPLES = [1, 10, 100, 1000] as const;

export const InstantLogsQuerySchema = z.object({
  sample: z.coerce.number().int().refine((value) => (INSTANT_LOG_SAMPLES as readonly number[]).includes(value)).default(1),
  host: z.string().trim().toLowerCase().max(255).regex(/^[a-z0-9.*-]*$/).optional(),
  path: z.string().trim().max(512).optional(),
  /** Only responses of this status class or worse: 4 (4xx and 5xx) or 5. */
  minStatus: z.coerce.number().int().refine((value) => value === 4 || value === 5).optional(),
});
export type InstantLogsQuery = z.input<typeof InstantLogsQuerySchema>;

/** One request as Instant Logs report it, trimmed to what a live view shows. */
export interface InstantLogEvent {
  timestamp: number;
  rayId: string | null;
  clientIp: string | null;
  country: string | null;
  method: string;
  host: string;
  path: string;
  status: number | null;
  bytes: number | null;
  cacheStatus: string | null;
  userAgent: string | null;
  colo: string | null;
  securityAction: string | null;
}
