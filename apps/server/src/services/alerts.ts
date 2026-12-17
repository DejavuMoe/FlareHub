import type {
  AlertEligibility, AlertFilterOption, AlertHistoryEntry, AlertHistoryPage, AlertHistoryRange, AlertMechanism, AlertPolicy, AlertPolicyInput,
  AlertPolicyValues, AlertSilence, AlertsOverview, AlertType, AlertWebhook, CreateAlertSilenceInput, CreateAlertWebhookInput, FieldIssue, PagerDutyService,
} from '@flarehub/shared';
import { ALERT_HISTORY_RANGE_MS, ALERT_MECHANISMS, AlertPolicySchema, alertFilterIssues, CreateAlertSilenceSchema, CreateAlertWebhookSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare account alerting (`/accounts/{account_id}/alerting/v3`): notification policies and the destinations
 * they send to, delivery history and silences. Webhook secrets are write-only at Cloudflare and never pass back
 * through here; webhook URLs are shown with their path hidden, because chat webhook URLs carry their own credentials.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []);
const ids = (value: unknown) => (Array.isArray(value) ? value.map((entry) => str(obj(entry).id)).filter((id): id is string => id !== null) : []);

const base = (ctx: AccountContext, suffix: string) => accountPath(ctx, `/alerting/v3${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;

// =======================================================================================
// Serializers
// =======================================================================================

/**
 * One filter option of `available_alerts`. Cloudflare documents these only as objects; they carry `Key`, a value
 * count `Range` (`min,max`, `n` for any), `Optional` and, for closed lists, `AvailableValues` of `{ ID, Description }`.
 */
export function serializeFilterOption(raw: unknown): AlertFilterOption | null {
  const r = obj(raw);
  const key = str(r.Key ?? r.key);
  if (!key) return null;
  const range = str(r.Range ?? r.range);
  const [min, max] = range ? range.split(',').map((part) => part.trim()) : [];
  const optional = r.Optional ?? r.optional;
  const required = range ? Number(min) >= 1 : optional === false;
  const multiple = max === undefined || max === 'n' || Number(max) > 1;
  const offered = r.AvailableValues ?? r.available_values;
  const values = Array.isArray(offered) && offered.length
    ? offered.map((entry) => {
      const value = obj(entry);
      const id = str(value.ID ?? value.id);
      return id ? { id, label: str(value.Description ?? value.description) ?? id } : null;
    }).filter((value): value is { id: string; label: string } => value !== null)
    : null;
  return { key, required, multiple, values: values?.length ? values : null };
}

export function serializeCatalogue(raw: unknown): AlertType[] {
  const types: AlertType[] = [];
  for (const [product, entries] of Object.entries(obj(raw))) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const r = obj(entry);
      const type = str(r.type);
      if (!type) continue;
      types.push({
        type, product, displayName: str(r.display_name) ?? type, description: str(r.description) ?? '',
        filters: (Array.isArray(r.filter_options) ? r.filter_options : []).map(serializeFilterOption).filter((option): option is AlertFilterOption => option !== null),
      });
    }
  }
  return types.sort((a, b) => a.product.localeCompare(b.product) || a.displayName.localeCompare(b.displayName));
}

export function serializePolicy(raw: unknown): AlertPolicy | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const mechanisms = obj(r.mechanisms);
  const filters: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(obj(r.filters))) {
    const values = strings(value);
    if (values.length) filters[key] = values;
  }
  return {
    id,
    name: str(r.name) ?? id,
    description: str(r.description) ?? '',
    alertType: str(r.alert_type) ?? '',
    enabled: r.enabled !== false,
    filters,
    mechanisms: { email: ids(mechanisms.email), webhooks: ids(mechanisms.webhooks), pagerduty: ids(mechanisms.pagerduty) },
    alertInterval: str(r.alert_interval),
    created: str(r.created),
    modified: str(r.modified),
  };
}

/** `https://hooks.slack.com/services/…`: the host and the first path segment, the rest (and any query) hidden. */
export function previewUrl(value: string | null): string {
  if (!value || !URL.canParse(value)) return '';
  const url = new URL(value);
  const segments = url.pathname.split('/').filter(Boolean);
  const hidden = segments.length > 1 || Boolean(url.search) || Boolean(url.hash);
  return `${url.protocol}//${url.host}${segments.length ? `/${segments[0]}` : ''}${hidden ? '/…' : ''}`;
}

export function serializeWebhook(raw: unknown): AlertWebhook | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id, name: str(r.name) ?? id, type: str(r.type) ?? 'generic', urlPreview: previewUrl(str(r.url)),
    createdAt: str(r.created_at), lastSuccess: str(r.last_success), lastFailure: str(r.last_failure),
  };
}

const isMechanism = (value: unknown): value is AlertMechanism => (ALERT_MECHANISMS as readonly unknown[]).includes(value);

export function serializeHistory(raw: unknown): AlertHistoryEntry | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const mechanism = str(r.mechanism) ?? '';
  return {
    id, name: str(r.name) ?? '', description: str(r.description) ?? '', alertType: str(r.alert_type) ?? '', alertBody: str(r.alert_body) ?? '',
    policyId: str(r.policy_id),
    // A webhook may be named by its URL: never show more of it than the destinations list does.
    mechanism: /^https?:\/\//i.test(mechanism) ? previewUrl(mechanism) : mechanism,
    mechanismType: isMechanism(r.mechanism_type) ? r.mechanism_type : null,
    sent: str(r.sent),
  };
}

export function serializeSilence(raw: unknown): AlertSilence | null {
  const r = obj(raw);
  const id = str(r.id);
  const policyId = str(r.policy_id);
  if (!id || !policyId) return null;
  return { id, policyId, startTime: str(r.start_time), endTime: str(r.end_time), createdAt: str(r.created_at) };
}

function serializeEligibility(raw: unknown): Record<AlertMechanism, AlertEligibility> {
  const result: Record<AlertMechanism, AlertEligibility> = {
    email: { eligible: false, ready: false }, webhook: { eligible: false, ready: false }, pagerduty: { eligible: false, ready: false },
  };
  for (const entries of Object.values(obj(raw))) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const r = obj(entry);
      if (isMechanism(r.type)) result[r.type] = { eligible: r.eligible === true, ready: r.ready !== false };
    }
  }
  return result;
}

const list = <T>(values: unknown, serialize: (raw: unknown) => T | null) =>
  (Array.isArray(values) ? values : []).map(serialize).filter((value): value is T => value !== null);

// =======================================================================================
// Reads
// =======================================================================================

async function readCatalogue(ctx: AccountContext): Promise<AlertType[]> {
  return serializeCatalogue((await cfFetch<unknown>(ctx.auth, base(ctx, '/available_alerts'), { priority: ctx.priority })).result);
}

async function readPolicies(ctx: AccountContext): Promise<AlertPolicy[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, base(ctx, '/policies'), { priority: ctx.priority });
  return list(res.result, serializePolicy).sort((a, b) => a.name.localeCompare(b.name));
}

async function readWebhooks(ctx: AccountContext): Promise<AlertWebhook[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, base(ctx, '/destinations/webhooks'), { priority: ctx.priority });
  return list(res.result, serializeWebhook).sort((a, b) => a.name.localeCompare(b.name));
}

async function readPagerDuty(ctx: AccountContext): Promise<PagerDutyService[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, base(ctx, '/destinations/pagerduty'), { priority: ctx.priority });
  return list(res.result, (raw) => {
    const r = obj(raw);
    const id = str(r.id);
    return id ? { id, name: str(r.name) ?? id } : null;
  });
}

/** Everything the policy list and editor need: the alert types the account can use, its policies and destinations. */
export async function getAlertsOverview(ctx: AccountContext): Promise<AlertsOverview> {
  const [catalogue, policies, webhooks, pagerduty, eligible] = await Promise.all([
    readCatalogue(ctx), readPolicies(ctx), readWebhooks(ctx), readPagerDuty(ctx),
    cfFetch<unknown>(ctx.auth, base(ctx, '/destinations/eligible'), { priority: ctx.priority }),
  ]);
  return { catalogue, policies, webhooks, pagerduty, eligibility: serializeEligibility(eligible.result) };
}

async function readPolicy(ctx: AccountContext, policyId: string): Promise<AlertPolicy> {
  try {
    const policy = serializePolicy((await cfFetch<unknown>(ctx.auth, base(ctx, `/policies/${encodeURIComponent(policyId)}`), { priority: ctx.priority })).result);
    if (policy) return policy;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Alert policy not found');
}

async function readWebhook(ctx: AccountContext, webhookId: string): Promise<AlertWebhook> {
  try {
    const webhook = serializeWebhook((await cfFetch<unknown>(ctx.auth, base(ctx, `/destinations/webhooks/${encodeURIComponent(webhookId)}`), { priority: ctx.priority })).result);
    if (webhook) return webhook;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Webhook not found');
}

export async function listAlertHistory(ctx: AccountContext, query: { range: AlertHistoryRange; page: number; perPage: number }): Promise<AlertHistoryPage> {
  const before = Date.now();
  const res = await cfFetch<unknown[]>(ctx.auth, base(ctx, '/history'), {
    priority: ctx.priority,
    query: {
      since: new Date(before - ALERT_HISTORY_RANGE_MS[query.range]).toISOString(), before: new Date(before).toISOString(),
      page: query.page, per_page: query.perPage,
    },
  });
  const entries = list(res.result, serializeHistory);
  const info = obj(res.result_info);
  const total = typeof info.total_count === 'number' ? info.total_count : (query.page - 1) * query.perPage + entries.length;
  return { entries, page: query.page, perPage: query.perPage, totalCount: total };
}

export async function listSilences(ctx: AccountContext): Promise<AlertSilence[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, base(ctx, '/silences'), { priority: ctx.priority });
  return list(res.result, serializeSilence).sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''));
}

// =======================================================================================
// Policies
// =======================================================================================

function issue(path: string, message: string, key: string): FieldIssue {
  return { path, code: 'custom', message, params: { key } };
}

/** The alert type must be one this account can use, and its filters must suit it, before Cloudflare sees the policy. */
async function checkedAgainstCatalogue(ctx: AccountContext, policy: AlertPolicyValues): Promise<AlertType> {
  const type = (await readCatalogue(ctx)).find((entry) => entry.type === policy.alertType);
  if (!type) {
    const message = 'This alert type is not available to the account';
    throw new ApiError(400, message, { issues: [issue('alertType', message, 'notOffered')] });
  }
  const problems = alertFilterIssues(type, policy.filters);
  if (problems.length) {
    throw new ApiError(400, 'Invalid request', {
      issues: problems.map((problem) => ({ path: problem.path.join('.'), code: problem.code, message: problem.message, ...(problem.params ? { params: problem.params } : {}) })),
    });
  }
  return type;
}

function policyBody(policy: AlertPolicyValues, alertInterval: string | null) {
  const mechanisms: Record<string, Array<{ id: string }>> = {};
  if (policy.mechanisms.email.length) mechanisms.email = policy.mechanisms.email.map((id) => ({ id }));
  if (policy.mechanisms.webhooks.length) mechanisms.webhooks = policy.mechanisms.webhooks.map((id) => ({ id }));
  if (policy.mechanisms.pagerduty.length) mechanisms.pagerduty = policy.mechanisms.pagerduty.map((id) => ({ id }));
  return {
    name: policy.name, description: policy.description, alert_type: policy.alertType, enabled: policy.enabled, filters: policy.filters, mechanisms,
    ...(alertInterval ? { alert_interval: alertInterval } : {}),
  };
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function destinations(mechanisms: AlertPolicy['mechanisms']) {
  return [
    mechanisms.email.length && plural(mechanisms.email.length, 'email address', 'email addresses'),
    mechanisms.webhooks.length && plural(mechanisms.webhooks.length, 'webhook'),
    mechanisms.pagerduty.length && plural(mechanisms.pagerduty.length, 'PagerDuty service'),
  ].filter(Boolean).join(', ') || 'no destination';
}

const sameList = (a: string[], b: string[]) => [...a].sort().join('\n') === [...b].sort().join('\n');
const sameFilters = (a: Record<string, string[]>, b: Record<string, string[]>) =>
  Object.keys({ ...a, ...b }).every((key) => sameList(a[key] ?? [], b[key] ?? []));

export async function createAlertPolicy(ctx: AccountContext, actor: Actor, input: AlertPolicyInput): Promise<AlertPolicy> {
  const parsed = AlertPolicySchema.parse(input);
  const type = await checkedAgainstCatalogue(ctx, parsed);
  return auditedWrite(
    {
      actor, action: 'alerts.policy.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Created alert policy "${parsed.name}" (${type.displayName})${parsed.enabled ? '' : ', disabled'}, sending to ${destinations(parsed.mechanisms)}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, base(ctx, '/policies'), { priority: ctx.priority, method: 'POST', body: policyBody(parsed, null) });
      const id = str(obj(res.result).id);
      if (!id) throw new ApiError(502, 'Cloudflare did not return the new policy');
      return readPolicy(ctx, id);
    }
  );
}

export async function updateAlertPolicy(ctx: AccountContext, actor: Actor, policyId: string, input: AlertPolicyInput): Promise<AlertPolicy> {
  const current = await readPolicy(ctx, policyId);
  const parsed = AlertPolicySchema.parse(input);
  await checkedAgainstCatalogue(ctx, parsed);
  const changes = [
    parsed.name !== current.name && `name "${parsed.name}"`,
    parsed.alertType !== current.alertType && `alert type ${parsed.alertType}`,
    parsed.enabled !== current.enabled && (parsed.enabled ? 'enabled' : 'disabled'),
    parsed.description !== current.description && 'description',
    !sameFilters(parsed.filters, current.filters) && 'filters',
    (!sameList(parsed.mechanisms.email, current.mechanisms.email) || !sameList(parsed.mechanisms.webhooks, current.mechanisms.webhooks)
      || !sameList(parsed.mechanisms.pagerduty, current.mechanisms.pagerduty)) && `destinations now ${destinations(parsed.mechanisms)}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'alerts.policy.update', targetScope: scope(ctx), summary: `Alert policy "${current.name}": ${changes}`, secret: ctx.auth.secret },
    async () => {
      await cfFetch(ctx.auth, base(ctx, `/policies/${encodeURIComponent(policyId)}`), {
        priority: ctx.priority, method: 'PUT', body: policyBody(parsed, current.alertInterval),
      });
      return readPolicy(ctx, policyId);
    }
  );
}

/** The list's switch: the policy is sent back whole, as Cloudflare stores it, with only `enabled` changed. */
export async function setAlertPolicyEnabled(ctx: AccountContext, actor: Actor, policyId: string, enabled: boolean): Promise<AlertPolicy> {
  const current = await readPolicy(ctx, policyId);
  const values: AlertPolicyValues = {
    name: current.name, description: current.description, alertType: current.alertType, enabled, filters: current.filters, mechanisms: current.mechanisms,
  };
  return auditedWrite(
    {
      actor, action: enabled ? 'alerts.policy.enable' : 'alerts.policy.disable', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `${enabled ? 'Enabled' : 'Disabled'} alert policy "${current.name}"`,
    },
    async () => {
      await cfFetch(ctx.auth, base(ctx, `/policies/${encodeURIComponent(policyId)}`), {
        priority: ctx.priority, method: 'PUT', body: policyBody(values, current.alertInterval),
      });
      return { ...current, enabled };
    }
  );
}

export async function deleteAlertPolicy(ctx: AccountContext, actor: Actor, policyId: string): Promise<void> {
  const current = await readPolicy(ctx, policyId);
  await auditedWrite(
    { actor, action: 'alerts.policy.delete', targetScope: scope(ctx), summary: `Deleted alert policy "${current.name}" (${current.alertType})`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, base(ctx, `/policies/${encodeURIComponent(policyId)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** Cloudflare sends a test alert to every destination of the policy. */
export async function testAlertPolicy(ctx: AccountContext, actor: Actor, policyId: string): Promise<{ destinations: number }> {
  const current = await readPolicy(ctx, policyId);
  const count = current.mechanisms.email.length + current.mechanisms.webhooks.length + current.mechanisms.pagerduty.length;
  return auditedWrite(
    {
      actor, action: 'alerts.policy.test', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Sent a test alert for policy "${current.name}" to ${destinations(current.mechanisms)}`,
    },
    async () => {
      await cfFetch(ctx.auth, base(ctx, `/policies/${encodeURIComponent(policyId)}/test`), { priority: ctx.priority, method: 'POST', body: {} });
      return { destinations: count };
    }
  );
}

// =======================================================================================
// Destinations
// =======================================================================================

/** Cloudflare sends the webhook a test message first and refuses it when that fails. */
export async function createAlertWebhook(ctx: AccountContext, actor: Actor, input: CreateAlertWebhookInput): Promise<AlertWebhook> {
  const parsed = CreateAlertWebhookSchema.parse(input);
  const host = new URL(parsed.url).host;
  return auditedWrite(
    {
      actor, action: 'alerts.webhook.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Created alert webhook "${parsed.name}" to ${host}${parsed.secret ? ' with a secret' : ''}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, base(ctx, '/destinations/webhooks'), {
        priority: ctx.priority, method: 'POST', body: { name: parsed.name, url: parsed.url, ...(parsed.secret ? { secret: parsed.secret } : {}) },
      });
      const id = str(obj(res.result).id);
      if (!id) throw new ApiError(502, 'Cloudflare did not return the new webhook');
      return readWebhook(ctx, id);
    }
  );
}

export async function renameAlertWebhook(ctx: AccountContext, actor: Actor, webhookId: string, name: string): Promise<AlertWebhook> {
  const current = await readWebhook(ctx, webhookId);
  return auditedWrite(
    { actor, action: 'alerts.webhook.rename', targetScope: scope(ctx), summary: `Renamed alert webhook "${current.name}" to "${name}"`, secret: ctx.auth.secret },
    async () => {
      await cfFetch(ctx.auth, base(ctx, `/destinations/webhooks/${encodeURIComponent(webhookId)}`), { priority: ctx.priority, method: 'PUT', body: { name } });
      return { ...current, name };
    }
  );
}

export async function deleteAlertWebhook(ctx: AccountContext, actor: Actor, webhookId: string): Promise<void> {
  const current = await readWebhook(ctx, webhookId);
  await auditedWrite(
    { actor, action: 'alerts.webhook.delete', targetScope: scope(ctx), summary: `Deleted alert webhook "${current.name}"`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, base(ctx, `/destinations/webhooks/${encodeURIComponent(webhookId)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** Removes every connected PagerDuty service; connecting again goes through the Cloudflare dashboard. */
export async function disconnectPagerDuty(ctx: AccountContext, actor: Actor): Promise<void> {
  const services = await readPagerDuty(ctx);
  if (!services.length) throw new ApiError(409, 'PagerDuty is not connected to this account');
  await auditedWrite(
    {
      actor, action: 'alerts.pagerduty.disconnect', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Disconnected PagerDuty from Cloudflare alerts (${services.map((service) => service.name).join(', ')})`,
    },
    () => cfFetch(ctx.auth, base(ctx, '/destinations/pagerduty'), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Silences
// =======================================================================================

export async function createSilence(ctx: AccountContext, actor: Actor, input: CreateAlertSilenceInput): Promise<AlertSilence[]> {
  const parsed = CreateAlertSilenceSchema.parse(input);
  const policy = await readPolicy(ctx, parsed.policyId);
  const startTime = new Date(parsed.startTime).toISOString();
  const endTime = new Date(parsed.endTime).toISOString();
  return auditedWrite(
    { actor, action: 'alerts.silence.create', targetScope: scope(ctx), summary: `Silenced alert policy "${policy.name}" from ${startTime} to ${endTime}`, secret: ctx.auth.secret },
    async () => {
      // Cloudflare takes a list and answers without the new ids: the list is read back.
      await cfFetch(ctx.auth, base(ctx, '/silences'), {
        priority: ctx.priority, method: 'POST', body: [{ policy_id: parsed.policyId, start_time: startTime, end_time: endTime }],
      });
      return listSilences(ctx);
    }
  );
}

export async function deleteSilence(ctx: AccountContext, actor: Actor, silenceId: string): Promise<void> {
  const silence = (await listSilences(ctx)).find((entry) => entry.id === silenceId);
  if (!silence) throw new ApiError(404, 'Silence not found');
  const policy = await readPolicy(ctx, silence.policyId).catch(() => null);
  await auditedWrite(
    {
      actor, action: 'alerts.silence.delete', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Ended the silence on alert policy "${policy?.name ?? silence.policyId}" (until ${silence.endTime ?? 'unknown'})`,
    },
    () => cfFetch(ctx.auth, base(ctx, `/silences/${encodeURIComponent(silenceId)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}
