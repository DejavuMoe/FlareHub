import type {
  CreateSuppressionInput, EmailSendingOverview, SendingDns, SendingDnsIssue, SendingDnsRecord, SendingPreview, SendingRecordState,
  SendingSubdomain, SendingSubdomainView, Suppression, SuppressionList, SuppressionScope, UpdateSendingSubdomainInput, UpdateSuppressionInput,
} from '@flarehub/shared';
import {
  CreateSendingSubdomainSchema, CreateSuppressionSchema, SENDING_DNS_STATUSES, UpdateSendingSubdomainSchema, UpdateSuppressionSchema,
  type IssueKey,
} from '@flarehub/shared';
import type { z } from 'zod';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { getCachedRecords, lastDnsSync, normalizeContent, normalizeName, syncZoneDns, type DnsRecord } from './dns';
import { executeDnsChange } from './snapshots';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Email Sending. Sending subdomains are zone resources (`/zones/{zone_id}/email/sending/subdomains`): each one needs
 * a few DNS records, which are compared here with the zone's records as FlareHub caches them, so the page can say
 * per record whether it is there; missing records are added through FlareHub's DNS write path (snapshotted and
 * audited like any DNS change). Suppressions belong to the account (`/accounts/{account_id}/email/sending/suppressions`).
 * An account without the Email Sending entitlement is answered with `available: false` instead of an error.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const raws = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : []);

/** Cloudflare refuses Email Sending calls of an account without the entitlement with a 403. */
const notEntitled = (err: unknown) => err instanceof CloudflareApiError && err.status === 403;

/** A 400 shaped like a schema issue, so the form shows it at the field. */
function fieldProblem(path: string, key: IssueKey, message: string) {
  return new ApiError(400, message, { issues: [{ path, code: 'custom', message, params: { key } }] });
}

// =======================================================================================
// Sending subdomains
// =======================================================================================

export function serializeSubdomain(raw: unknown): SendingSubdomain | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const tag = str(r.tag) ?? str(r.id);
  const name = str(r.name);
  if (!tag || !name) return null;
  return {
    tag,
    name,
    enabled: r.enabled !== false,
    dkimSelector: str(r.dkim_selector),
    returnPathDomain: str(r.return_path_domain),
    previewEnabled: r.preview_enabled === true,
    dropSuppressedRecipients: r.drop_suppressed_recipients === true,
    createdOn: str(r.created),
    modifiedOn: str(r.modified),
  };
}

const zoneScope = (ctx: ZoneContext) => `zone:${ctx.zone.cfZoneId}`;
const subdomainsPath = (ctx: ZoneContext, suffix = '') => `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/email/sending/subdomains${suffix}`;
const subdomainPath = (ctx: ZoneContext, tag: string, suffix = '') => subdomainsPath(ctx, `/${encodeURIComponent(tag)}${suffix}`);

/** A name of the zone (the apex, a subdomain, or a wildcard below it). */
function assertInZone(ctx: ZoneContext, name: string): void {
  const zone = ctx.zone.name.toLowerCase();
  const host = name.startsWith('*.') ? name.slice(2) : name;
  if (host !== zone && !host.endsWith(`.${zone}`)) {
    throw fieldProblem('name', 'notInZone', `${name} is not ${zone} or one of its subdomains`);
  }
}

interface WantedRecord {
  type: string;
  name: string;
  content: string;
  priority: number | null;
  ttl: number | null;
}

function wantedRecords(raw: unknown, zoneName: string): WantedRecord[] {
  return raws(raw).map((r) => ({
    type: (str(r.type) ?? '').toUpperCase(),
    name: normalizeName(str(r.name) ?? '@', zoneName),
    content: str(r.content) ?? '',
    priority: num(r.priority),
    ttl: num(r.ttl),
  })).filter((r) => r.type && r.content);
}

/** What a TXT record is for (`v=spf1`, `v=dkim1`, `v=dmarc1` …): another TXT of the same kind takes its place. */
const txtKind = (content: string) => normalizeContent('TXT', content).split(/[\s;]/)[0]!.toLowerCase();

/** Each required record against the zone's records: there, another value in its place, or absent. */
export function diffRecords(wanted: WantedRecord[], zone: DnsRecord[]): SendingDnsRecord[] {
  return wanted.map((w) => {
    const sameName = zone.filter((l) => l.type?.toUpperCase() === w.type && l.name?.toLowerCase() === w.name);
    const match = sameName.find((l) => normalizeContent(w.type, l.content) === normalizeContent(w.type, w.content));
    const rivals = w.type === 'TXT' ? sameName.filter((l) => txtKind(l.content) === txtKind(w.content)) : sameName;
    const state: SendingRecordState = match ? 'present' : rivals.length ? 'conflict' : 'missing';
    return { ...w, state, current: (match ? [match] : rivals).map((l) => ({ id: l.id, content: l.content })) };
  });
}

function serializeIssues(raw: unknown, zoneName: string): SendingDnsIssue[] {
  return raws(raw).map((e) => {
    const record = (e.existing ?? e.missing ?? raws(e.multiple)[0]) as Raw | undefined;
    return {
      code: str(e.code) ?? 'unknown',
      record: record && typeof record === 'object' ? {
        type: (str(record.type) ?? '').toUpperCase(), name: normalizeName(str(record.name) ?? '@', zoneName), content: str(record.content) ?? '',
      } : null,
      conflictingSubdomain: str(e.conflicting_subdomain),
    };
  });
}

const statusOf = (value: unknown) => ((SENDING_DNS_STATUSES as readonly unknown[]).includes(value) ? (value as SendingDns['status']) : null);
const recordKey = (r: { type: string; name: string; content: string }) => `${r.type}|${r.name}|${normalizeContent(r.type, r.content)}`;

/** The zone's records from FlareHub's cache, synced first when the zone never was (or when asked to). */
async function zoneRecords(ctx: ZoneContext, refresh: boolean): Promise<DnsRecord[]> {
  if (refresh || lastDnsSync(ctx.zone.cfZoneId) === null) return syncZoneDns(ctx);
  return getCachedRecords(ctx.zone.cfZoneId).records;
}

/** Best effort after Cloudflare itself wrote DNS records, so the cache shows them; a failed sync is not the write's failure. */
async function resync(ctx: ZoneContext): Promise<void> {
  try {
    await syncZoneDns(ctx);
  } catch {
    // The next overview read with refresh picks them up.
  }
}

async function readDnsStatus(ctx: ZoneContext, tag: string): Promise<Raw> {
  const res = await cfFetch<unknown>(ctx.auth, subdomainPath(ctx, tag, '/dns/status'), { priority: ctx.priority });
  return res.result && typeof res.result === 'object' ? (res.result as Raw) : {};
}

function buildDns(ctx: ZoneContext, status: Raw, zone: DnsRecord[]): SendingDns {
  return {
    status: statusOf(status.status),
    records: diffRecords(wantedRecords(status.records, ctx.zone.name), zone),
    issues: serializeIssues(status.errors, ctx.zone.name),
  };
}

/**
 * Cloudflare checks live DNS; the cache may lag behind a change made elsewhere. When the two disagree on which
 * records are missing, the cache is stale.
 */
function disagrees(status: Raw, dns: SendingDns, zoneName: string): boolean {
  const cfMissing = new Set(wantedRecords(raws(status.errors).filter((e) => String(e.code ?? '').endsWith('.missing')).map((e) => e.missing), zoneName)
    .map(recordKey));
  const ours = new Set(dns.records.filter((r) => r.state === 'missing').map(recordKey));
  return cfMissing.size !== ours.size || [...ours].some((key) => !cfMissing.has(key));
}

async function listRaw(ctx: ZoneContext): Promise<SendingSubdomain[]> {
  const items = await cfFetchAll<unknown>(ctx.auth, subdomainsPath(ctx), { priority: ctx.priority, perPage: 50, maxPages: 10 });
  return items.map(serializeSubdomain).filter((sub): sub is SendingSubdomain => sub?.enabled === true);
}

export async function getOverview(ctx: ZoneContext, opts: { refresh?: boolean } = {}): Promise<EmailSendingOverview> {
  let subdomains: SendingSubdomain[];
  try {
    subdomains = await listRaw(ctx);
  } catch (err) {
    if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
  if (!subdomains.length) return { available: true, subdomains: [], dnsCheckedAt: null };
  const statuses = await Promise.allSettled(subdomains.map((sub) => readDnsStatus(ctx, sub.tag)));
  let refreshed = opts.refresh === true;
  let zone = await zoneRecords(ctx, refreshed);
  const build = () => subdomains.map((sub, index): SendingSubdomainView => {
    const status = statuses[index]!;
    return status.status === 'fulfilled'
      ? { ...sub, dns: buildDns(ctx, status.value, zone) }
      : { ...sub, dns: null, dnsError: sanitizeUpstreamMessage(status.reason, [ctx.auth.secret]) };
  });
  let views = build();
  const stale = views.some((view, index) => view.dns && statuses[index]!.status === 'fulfilled'
    && disagrees((statuses[index] as PromiseFulfilledResult<Raw>).value, view.dns, ctx.zone.name));
  if (stale && !refreshed) {
    zone = await syncZoneDns(ctx);
    refreshed = true;
    views = build();
  }
  const checked = lastDnsSync(ctx.zone.cfZoneId);
  return { available: true, subdomains: views, dnsCheckedAt: checked === null ? null : new Date(checked).toISOString() };
}

async function readSubdomain(ctx: ZoneContext, tag: string): Promise<SendingSubdomain> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, subdomainPath(ctx, tag), { priority: ctx.priority });
    const sub = serializeSubdomain(res.result);
    if (sub) return sub;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Sending subdomain not found');
    throw err;
  }
  throw new ApiError(404, 'Sending subdomain not found');
}

/** What creating the subdomain would publish, each record compared with the zone; nothing is written. */
export async function previewSubdomain(ctx: ZoneContext, name: string): Promise<SendingPreview> {
  const parsed = CreateSendingSubdomainSchema.parse({ name });
  assertInZone(ctx, parsed.name);
  const res = await cfFetch<unknown>(ctx.auth, subdomainsPath(ctx, '/preview'), { priority: ctx.priority, method: 'POST', body: { name: parsed.name } });
  const result = (res.result && typeof res.result === 'object' ? res.result : {}) as Raw;
  const zone = await zoneRecords(ctx, false);
  return { records: diffRecords(wantedRecords(result.records, ctx.zone.name), zone), issues: serializeIssues(result.errors, ctx.zone.name) };
}

/** Cloudflare creates the subdomain (or re-enables it) and publishes the records it needs. */
export async function createSubdomain(ctx: ZoneContext, actor: Actor, name: string): Promise<SendingSubdomain> {
  const parsed = CreateSendingSubdomainSchema.parse({ name });
  assertInZone(ctx, parsed.name);
  const sub = await auditedWrite(
    { actor, action: 'email_sending.subdomain.create', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Enabled Email Sending on ${parsed.name} (Cloudflare publishes its DNS records)` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, subdomainsPath(ctx), { priority: ctx.priority, method: 'POST', body: { name: parsed.name } });
      const created = serializeSubdomain(res.result);
      if (!created) throw new ApiError(502, 'Cloudflare did not return the sending subdomain');
      return created;
    }
  );
  await resync(ctx);
  return sub;
}

export async function updateSubdomain(ctx: ZoneContext, actor: Actor, tag: string, input: UpdateSendingSubdomainInput): Promise<SendingSubdomain> {
  const parsed = UpdateSendingSubdomainSchema.parse(input);
  const current = await readSubdomain(ctx, tag);
  const changes = [
    parsed.previewEnabled !== undefined && `activity preview ${parsed.previewEnabled ? 'on' : 'off'}`,
    parsed.dropSuppressedRecipients !== undefined && `drop suppressed recipients ${parsed.dropSuppressedRecipients ? 'on' : 'off'}`,
  ].filter(Boolean).join('; ');
  return auditedWrite(
    { actor, action: 'email_sending.subdomain.update', targetScope: zoneScope(ctx), summary: `Email Sending on ${current.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, subdomainPath(ctx, tag), {
        priority: ctx.priority, method: 'PATCH',
        body: {
          ...(parsed.previewEnabled !== undefined ? { preview_enabled: parsed.previewEnabled } : {}),
          ...(parsed.dropSuppressedRecipients !== undefined ? { drop_suppressed_recipients: parsed.dropSuppressedRecipients } : {}),
        },
      });
      return serializeSubdomain(res.result) ?? {
        ...current,
        previewEnabled: parsed.previewEnabled ?? current.previewEnabled,
        dropSuppressedRecipients: parsed.dropSuppressedRecipients ?? current.dropSuppressedRecipients,
      };
    }
  );
}

/** Stops sending from the subdomain; Cloudflare removes the records it published. Adding the name again restores it. */
export async function deleteSubdomain(ctx: ZoneContext, actor: Actor, tag: string): Promise<void> {
  const current = await readSubdomain(ctx, tag);
  await auditedWrite(
    { actor, action: 'email_sending.subdomain.delete', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Stopped Email Sending on ${current.name} (Cloudflare removes its DNS records)` },
    () => cfFetch(ctx.auth, subdomainPath(ctx, tag), { priority: ctx.priority, method: 'DELETE' })
  );
  await resync(ctx);
}

async function subdomainDns(ctx: ZoneContext, tag: string, refresh: boolean): Promise<SendingDns> {
  const status = await readDnsStatus(ctx, tag);
  return buildDns(ctx, status, await zoneRecords(ctx, refresh));
}

/**
 * Creates the records that are absent from the zone through FlareHub's DNS write path (pre-write snapshot, audit
 * entry, cache update). Records with another value in their place are left alone: replacing a foreign SPF or DKIM
 * record is a decision for a person. The zone is read live first, so a record added elsewhere is not doubled.
 */
export async function addMissingRecords(ctx: ZoneContext, actor: Actor, tag: string) {
  const sub = await readSubdomain(ctx, tag);
  const before = await subdomainDns(ctx, tag, true);
  const missing = before.records.filter((record) => record.state === 'missing');
  if (!missing.length) return { created: 0, snapshotId: null, dns: before };
  const comment = `Email Sending ${sub.name}`.slice(0, 100);
  const list = missing.map((record) => `${record.type} ${record.name}`).join(', ');
  const res = await executeDnsChange(ctx, {
    posts: missing.map((record) => ({
      type: record.type, name: record.name, content: record.content, ttl: record.ttl ?? 1, comment,
      ...(record.priority !== null ? { priority: record.priority } : {}),
    })),
  }, {
    actor, action: 'dns.create', beforeStates: new Map(),
    summary: `Add ${missing.length} missing Email Sending record${missing.length === 1 ? '' : 's'} for ${sub.name}: ${list}`,
  });
  return { created: res.result.posts.length, snapshotId: res.snapshotId, dns: await subdomainDns(ctx, tag, false) };
}

/**
 * Cloudflare's DNS Fix: publishes what is missing and puts its lock back on records whose lock was cleared (records
 * added by hand or through FlareHub are unlocked). Cloudflare refuses while a foreign record is in the way.
 */
export async function repairDns(ctx: ZoneContext, actor: Actor, tag: string): Promise<SendingDns> {
  const sub = await readSubdomain(ctx, tag);
  const result = await auditedWrite(
    { actor, action: 'email_sending.dns.repair', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Asked Cloudflare to publish and lock the Email Sending records of ${sub.name}` },
    async () => (await cfFetch<unknown>(ctx.auth, subdomainPath(ctx, tag, '/dns'), { priority: ctx.priority, method: 'POST' })).result
  );
  await resync(ctx);
  const status = result && typeof result === 'object' ? (result as Raw) : await readDnsStatus(ctx, tag);
  return buildDns(ctx, status, getCachedRecords(ctx.zone.cfZoneId).records);
}

const WEEK_MS = 7 * 86_400_000;

/** Complaints matched to the subdomain over the last seven days (the longest window Cloudflare answers for). */
export async function getComplaints(ctx: ZoneContext, tag: string) {
  const endAt = new Date();
  const startAt = new Date(endAt.getTime() - WEEK_MS);
  try {
    const res = await cfFetch<{ complaints?: unknown }>(ctx.auth, subdomainPath(ctx, tag, '/reputation/complaints'), {
      priority: ctx.priority, query: { start_at: startAt.toISOString(), end_at: endAt.toISOString() },
    });
    return { complaints: num(res.result?.complaints) ?? 0, startAt: startAt.toISOString(), endAt: endAt.toISOString() };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Sending subdomain not found');
    throw err;
  }
}

// =======================================================================================
// Suppressions
// =======================================================================================

function serializeScope(raw: unknown): SuppressionScope {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Raw;
  const value = str(r.value);
  return r.type === 'sending_domain' && value ? { type: 'sending_domain', value } : { type: 'account' };
}

export function serializeSuppression(raw: unknown): Suppression | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  const email = str(r.email);
  if (!id || !email) return null;
  return {
    id, email, reason: str(r.reason) ?? 'manual', scope: serializeScope(r.scope), note: str(r.note),
    expiresAt: str(r.expires_at), createdAt: str(r.created_at), readOnly: r.read_only === true,
  };
}

const accountScope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const suppressionsPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/email/sending/suppressions${suffix}`);
const suppressionPath = (ctx: AccountContext, id: string) => suppressionsPath(ctx, `/${encodeURIComponent(id)}`);
const PER_PAGE = 100;
const MAX_PAGES = 10;

export async function listSuppressions(ctx: AccountContext, query: { search?: string; reason?: string; scope?: string } = {}): Promise<SuppressionList> {
  const suppressions: Suppression[] = [];
  let cursor: string | null = null;
  let truncated = false;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await cfFetch<unknown[]>(ctx.auth, suppressionsPath(ctx), {
        priority: ctx.priority,
        query: { per_page: PER_PAGE, cursor: cursor ?? undefined, search: query.search || undefined, reason: query.reason, scope_type: query.scope },
      });
      suppressions.push(...(Array.isArray(res.result) ? res.result : []).map(serializeSuppression).filter((row): row is Suppression => row !== null));
      cursor = str((res.result_info as { next_cursor?: unknown } | undefined)?.next_cursor);
      if (!cursor) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }
  } catch (err) {
    if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
  return { available: true, suppressions, truncated };
}

async function readSuppression(ctx: AccountContext, id: string): Promise<Suppression> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, suppressionPath(ctx, id), { priority: ctx.priority });
    const row = serializeSuppression(res.result);
    if (row) return row;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Suppression not found');
    throw err;
  }
  throw new ApiError(404, 'Suppression not found');
}

const scopeText = (scope: SuppressionScope) => (scope.type === 'account' ? 'every sending domain' : scope.value);
const expiryText = (expiresAt: string | null | undefined) => (expiresAt ? `until ${expiresAt.slice(0, 10)}` : 'permanently');

/** Suppresses an address; Cloudflare answers an address already suppressed in that scope with the existing entry. */
export async function createSuppression(ctx: AccountContext, actor: Actor, input: CreateSuppressionInput): Promise<Suppression> {
  const parsed: z.output<typeof CreateSuppressionSchema> = CreateSuppressionSchema.parse(input);
  const id = await auditedWrite(
    { actor, action: 'email_sending.suppression.create', targetScope: accountScope(ctx), secret: ctx.auth.secret,
      summary: `Suppressed ${parsed.email} for ${scopeText(parsed.scope)} ${expiryText(parsed.expiresAt)}` },
    async () => {
      const res = await cfFetch<{ id?: unknown }>(ctx.auth, suppressionsPath(ctx), {
        priority: ctx.priority, method: 'POST',
        body: {
          email: parsed.email, scope: parsed.scope,
          ...(parsed.note ? { note: parsed.note } : {}), ...(parsed.expiresAt ? { expires_at: parsed.expiresAt } : {}),
        },
      });
      const created = str(res.result?.id);
      if (!created) throw new ApiError(502, 'Cloudflare did not return the suppression');
      return created;
    }
  );
  return readSuppression(ctx, id);
}

function assertMutable(row: Suppression): void {
  if (row.readOnly) throw new ApiError(409, `Cloudflare manages the suppression of ${row.email}; it cannot be changed or removed`);
}

export async function updateSuppression(ctx: AccountContext, actor: Actor, id: string, input: UpdateSuppressionInput): Promise<Suppression> {
  const parsed = UpdateSuppressionSchema.parse(input);
  const current = await readSuppression(ctx, id);
  assertMutable(current);
  const changes = [
    parsed.note !== undefined && (parsed.note ? 'note updated' : 'note cleared'),
    parsed.expiresAt !== undefined && (parsed.expiresAt ? `expires ${parsed.expiresAt.slice(0, 10)}` : 'now permanent'),
  ].filter(Boolean).join('; ');
  return auditedWrite(
    { actor, action: 'email_sending.suppression.update', targetScope: accountScope(ctx), summary: `Suppression of ${current.email}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, suppressionPath(ctx, id), {
        priority: ctx.priority, method: 'PATCH',
        body: { ...(parsed.note !== undefined ? { note: parsed.note } : {}), ...(parsed.expiresAt !== undefined ? { expires_at: parsed.expiresAt } : {}) },
      });
      return serializeSuppression(res.result) ?? readSuppression(ctx, id);
    }
  );
}

/** Lifts the suppression: Cloudflare may deliver to the address again. */
export async function deleteSuppression(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const current = await readSuppression(ctx, id);
  assertMutable(current);
  await auditedWrite(
    { actor, action: 'email_sending.suppression.delete', targetScope: accountScope(ctx), secret: ctx.auth.secret,
      summary: `Lifted the suppression of ${current.email} (${current.reason}, ${scopeText(current.scope)})` },
    () => cfFetch(ctx.auth, suppressionPath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}
