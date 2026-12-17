import type { DemoAccount, DemoZone } from './data';
import {
  DKIM_SELECTOR, returnPath, SENDING_ACCOUNTS, SENDING_SEEDS, sendingRecords, SUPPRESSION_SEEDS, type RecordKind, type WantedRecord,
} from './data-email-sending';
import { dnsRecordsOf, type FakeDnsRecord } from './fake-dns';
import { fail, ok, page, route, type FakeRequest } from './router';
import { daysAgo, daysAhead, hex, newId, newUuid, nowIso, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Email Sending: sending subdomains of a zone with the DNS records they publish (live in the DNS fake, so the DNS
// page and the status diff agree), and the account's suppression list. Kite Labs is not entitled: every call is
// refused there. Numeric error codes are the fake's own except 2067 (wildcards) and 2033 (unknown subdomain);
// suppression errors carry Cloudflare's string codes.
// ---------------------------------------------------------------------------------------

interface Subdomain {
  tag: string;
  name: string;
  enabled: boolean;
  preview_enabled: boolean;
  drop_suppressed_recipients: boolean;
  created: string;
  modified: string;
}

interface SuppressionRow {
  id: string;
  email: string;
  reason: string;
  scope: { type: 'account' } | { type: 'sending_domain'; value: string };
  note?: string;
  expires_at: string | null;
  created_at: string;
  read_only: boolean;
}

const subdomains = new Map<string, Subdomain[]>();
const suppressions = new Map<string, SuppressionRow[]>();

function entitled(account: DemoAccount): void {
  if (!SENDING_ACCOUNTS.includes(account.key)) fail(403, 2066, 'Email Sending is not enabled for this account.');
}

const unquote = (content: string) => content.replace(/^"|"$/g, '');
const kindOf = (record: { type: string; content: string }): string =>
  record.type === 'MX' ? 'mx' : unquote(record.content).split(/[\s;]/)[0]!.toLowerCase();
const sameRecord = (live: FakeDnsRecord, wanted: WantedRecord) =>
  live.type === wanted.type && live.name === wanted.name && unquote(live.content) === wanted.content;
const locked = (live: FakeDnsRecord) => live.meta.email_sending === true && live.meta.read_only === true;
const lock = (live: FakeDnsRecord) => Object.assign(live.meta, { email_sending: true, read_only: true });

function subdomainsOf(zone: DemoZone): Subdomain[] {
  let list = subdomains.get(zone.id);
  if (!list) {
    list = SENDING_SEEDS.filter((seed) => seed.zone === zone.name).map((seed) => {
      // What the seed published was published by Cloudflare: those records carry its lock.
      for (const wanted of sendingRecords(seed.name)) dnsRecordsOf(zone).filter((live) => sameRecord(live, wanted)).forEach(lock);
      return {
        tag: hex(`sending:${seed.name}`), name: seed.name, enabled: true, preview_enabled: seed.previewEnabled,
        drop_suppressed_recipients: seed.dropSuppressedRecipients, created: daysAgo(seed.ageDays), modified: daysAgo(Math.max(0, seed.ageDays - 1)),
      };
    });
    subdomains.set(zone.id, list);
  }
  return list;
}

function subdomainObject(sub: Subdomain) {
  return {
    tag: sub.tag, name: sub.name, enabled: sub.enabled, dkim_selector: DKIM_SELECTOR, return_path_domain: returnPath(sub.name),
    preview_enabled: sub.preview_enabled, drop_suppressed_recipients: sub.drop_suppressed_recipients, created: sub.created, modified: sub.modified,
  };
}

const recordObject = (record: WantedRecord) => ({
  type: record.type, name: record.name, content: record.content, ttl: record.ttl, ...(record.priority !== undefined ? { priority: record.priority } : {}),
});

const CONFLICT_CODE: Record<RecordKind, string> = { mx: 'mx.foreign', spf: 'spf.foreign', dkim: 'dkim.conflict', dmarc: 'dmarc.multiple' };
const liveObject = (live: FakeDnsRecord) => ({ type: live.type, name: live.name, content: live.content, ttl: live.ttl, ...(live.priority !== undefined ? { priority: live.priority } : {}) });

/** The records of a name diffed against the zone: what is missing, what stands in a record's place. */
function diff(zone: DemoZone, name: string) {
  const live = dnsRecordsOf(zone);
  const records = sendingRecords(name);
  const errors: Array<Record<string, unknown>> = [];
  let present = 0;
  let allLocked = true;
  for (const wanted of records) {
    const match = live.find((record) => sameRecord(record, wanted));
    if (match) {
      present++;
      if (!locked(match)) allLocked = false;
      continue;
    }
    const rival = live.find((record) => record.type === wanted.type && record.name === wanted.name && kindOf(record) === kindOf(wanted));
    errors.push(rival
      ? { code: CONFLICT_CODE[wanted.kind], existing: liveObject(rival), missing: recordObject(wanted) }
      : { code: `${wanted.kind}.missing`, missing: recordObject(wanted) });
  }
  const conflicts = errors.some((error) => error.existing);
  const status = !errors.length ? (allLocked ? 'ready' : 'unlocked') : present === 0 && !conflicts ? 'unconfigured' : 'misconfigured';
  return { records, errors, status, conflicts };
}

/** Publishes the missing records with Cloudflare's lock and locks the ones already there; leaves conflicts alone. */
function publish(zone: DemoZone, name: string): void {
  const live = dnsRecordsOf(zone);
  const now = nowIso();
  for (const wanted of sendingRecords(name)) {
    const match = live.find((record) => sameRecord(record, wanted));
    if (match) {
      lock(match);
      continue;
    }
    if (live.some((record) => record.type === wanted.type && record.name === wanted.name && kindOf(record) === kindOf(wanted))) continue;
    live.push({
      id: newId('dns'), name: wanted.name, type: wanted.type, content: wanted.type === 'TXT' ? `"${wanted.content}"` : wanted.content,
      proxiable: false, proxied: false, ttl: wanted.ttl, ...(wanted.priority !== undefined ? { priority: wanted.priority } : {}),
      comment: 'Email Sending', tags: [], settings: {},
      meta: { auto_added: true, managed_by_apps: false, managed_by_argo_tunnel: false, email_sending: true, read_only: true },
      created_on: now, modified_on: now,
    });
  }
}

/** Checks a requested name the way Cloudflare does; returns it normalised. */
function requestedName(req: FakeRequest): string {
  const raw = typeof req.body?.name === 'string' ? req.body.name.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!raw) fail(400, 2001, 'name is required.');
  if (raw.startsWith('*.')) fail(403, 2067, 'Wildcard Email Sending is not enabled for this account.');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(raw)) fail(400, 2002, `${raw} is not a valid domain name.`);
  if (raw !== req.zone.name && !raw.endsWith(`.${req.zone.name}`)) fail(400, 2003, `${raw} is not within the zone ${req.zone.name}.`);
  if (returnPath(raw).length > 201) fail(400, 2004, 'The return-path hostname would be longer than 201 characters.');
  return raw;
}

function findSubdomain(req: FakeRequest): Subdomain {
  entitled(req.account);
  const found = subdomainsOf(req.zone).find((sub) => sub.tag === req.params.subdomainId && sub.enabled);
  if (!found) fail(404, 2033, 'sending subdomain not found.');
  return found;
}

function registerSubdomainRoutes(): void {
  const base = '/zones/:zoneId/email/sending/subdomains';

  route('GET', base, (req) => {
    entitled(req.account);
    return page(subdomainsOf(req.zone).filter((sub) => sub.enabled).map(subdomainObject), req.query, 50);
  });

  route('POST', base, (req) => {
    entitled(req.account);
    const name = requestedName(req);
    const list = subdomainsOf(req.zone);
    let sub = list.find((item) => item.name === name);
    if (sub?.enabled) fail(409, 2032, `Email Sending is already enabled on ${name}.`);
    const now = nowIso();
    if (sub) Object.assign(sub, { enabled: true, modified: now });
    else {
      sub = { tag: newId('sending-subdomain'), name, enabled: true, preview_enabled: true, drop_suppressed_recipients: false, created: now, modified: now };
      list.push(sub);
    }
    publish(req.zone, name);
    return subdomainObject(sub);
  });

  route('POST', `${base}/preview`, (req) => {
    entitled(req.account);
    const name = requestedName(req);
    const { records, errors } = diff(req.zone, name);
    const taken = subdomainsOf(req.zone).find((sub) => sub.enabled && sub.name === name);
    return {
      records: records.map(recordObject),
      errors: taken ? [...errors, { code: 'sending_subdomain.conflict', conflicting_subdomain: taken.name }] : errors,
    };
  });

  route('GET', `${base}/:subdomainId`, (req) => subdomainObject(findSubdomain(req)));

  route('PATCH', `${base}/:subdomainId`, (req) => {
    const sub = findSubdomain(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const fields = (['preview_enabled', 'drop_suppressed_recipients'] as const).filter((key) => typeof body[key] === 'boolean');
    if (!fields.length) fail(400, 2001, 'At least one of preview_enabled or drop_suppressed_recipients must be provided.');
    for (const key of fields) sub[key] = body[key] as boolean;
    sub.modified = nowIso();
    return subdomainObject(sub);
  });

  // Sending stops and the records go; the row stays for a later re-enable (and for Email Routing, if it uses it).
  route('DELETE', `${base}/:subdomainId`, (req) => {
    const sub = findSubdomain(req);
    const live = dnsRecordsOf(req.zone);
    for (const wanted of sendingRecords(sub.name)) {
      const index = live.findIndex((record) => sameRecord(record, wanted));
      if (index >= 0) live.splice(index, 1);
    }
    sub.enabled = false;
    sub.modified = nowIso();
    return ok(null);
  });

  route('GET', `${base}/:subdomainId/dns`, (req) => {
    const sub = findSubdomain(req);
    const records = sendingRecords(sub.name).map(recordObject);
    return ok(records, { result_info: { page: 1, per_page: records.length, count: records.length, total_count: records.length, total_pages: 1 } });
  });

  route('GET', `${base}/:subdomainId/dns/status`, (req) => {
    const { records, errors, status } = diff(req.zone, findSubdomain(req).name);
    return { records: records.map(recordObject), errors, status };
  });

  // DNS Fix: refuses when a foreign record is in the way, as those need a person to decide.
  route('POST', `${base}/:subdomainId/dns`, (req) => {
    const sub = findSubdomain(req);
    const before = diff(req.zone, sub.name);
    if (before.conflicts) {
      const first = before.errors.find((error) => error.existing)!;
      fail(409, first.code === 'mx.foreign' ? 2008 : 2026, `Manual DNS cleanup required: ${String(first.code)} at ${String((first.existing as { name: string }).name)}.`);
    }
    publish(req.zone, sub.name);
    const after = diff(req.zone, sub.name);
    return { records: after.records.map(recordObject), errors: after.errors, status: after.status };
  });

  route('GET', `${base}/:subdomainId/reputation/complaints`, (req) => {
    const sub = findSubdomain(req);
    const start = Date.parse(req.query.get('start_at') ?? '');
    const end = Date.parse(req.query.get('end_at') ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) fail(400, 2001, 'start_at and end_at are required RFC 3339 timestamps.');
    if (end <= start || end - start > 7 * 86_400_000) fail(422, 2005, 'The window must be positive and at most seven days long.');
    // Complaints recorded as suppressions of this subdomain, plus a steady trickle on the busy production sender.
    const recorded = suppressions.get(req.account.id)?.filter((row) => row.reason === 'complaint' && row.scope.type === 'sending_domain'
      && row.scope.value === sub.name && Date.parse(row.created_at) >= start && Date.parse(row.created_at) < end).length ?? 0;
    return { complaints: recorded + (sub.name === 'mail.northwind.example' ? Math.round((end - start) / 86_400_000 * 0.4) : 0) };
  });
}

// ---------------------------------------------------------------------------------------
// Suppressions
// ---------------------------------------------------------------------------------------

function suppressionsOf(account: DemoAccount): SuppressionRow[] {
  let list = suppressions.get(account.id);
  if (!list) {
    list = (SUPPRESSION_SEEDS[account.key] ?? []).map((seed) => ({
      id: uuid(`suppression:${account.id}:${seed.email}`), email: seed.email, reason: seed.reason, scope: seed.scope,
      ...(seed.note ? { note: seed.note } : {}), expires_at: seed.expiresInDays === undefined ? null : daysAhead(seed.expiresInDays),
      created_at: daysAgo(seed.ageDays), read_only: seed.readOnly === true,
    }));
    suppressions.set(account.id, list);
  }
  return list;
}

const active = (row: SuppressionRow) => row.expires_at === null || Date.parse(row.expires_at) > Date.now();
const scopeKey = (scope: SuppressionRow['scope']) => (scope.type === 'account' ? 'account' : `domain:${scope.value}`);

/** A suppression error envelope: these endpoints use string codes. */
function refuse(status: number, message: string, code?: 'invalid_scope_value' | 'scope_immutable' | 'scope_value_requires_type'): Response {
  return new Response(JSON.stringify({ success: false, errors: [{ ...(code ? { code } : {}), message }], messages: [], result: {} }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

function parseScope(raw: unknown): SuppressionRow['scope'] | Response {
  if (raw === undefined || raw === null) return { type: 'account' };
  const scope = raw as Record<string, unknown>;
  if (scope.type === 'account') return { type: 'account' };
  if (scope.type !== 'sending_domain') return refuse(400, 'scope.type must be account or sending_domain.');
  const value = typeof scope.value === 'string' ? scope.value.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!DOMAIN.test(value) || value.length > 1024) return refuse(400, 'The sending domain is not valid.', 'invalid_scope_value');
  return { type: 'sending_domain', value };
}

function parseExpiry(raw: unknown): string | null | Response {
  if (raw === undefined || raw === null) return null;
  const at = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(at)) return refuse(400, 'expires_at must be an RFC 3339 timestamp.');
  if (at <= Date.now()) return refuse(400, 'expires_at must be in the future.');
  return new Date(at).toISOString();
}

function registerSuppressionRoutes(): void {
  const base = '/accounts/:accountId/email/sending/suppressions';
  const rowOf = (req: FakeRequest) => suppressionsOf(req.account).find((row) => row.id === req.params.suppressionId && active(row));

  route('GET', base, (req) => {
    entitled(req.account);
    const q = req.query;
    const scopeType = q.get('scope_type');
    const scopeValue = q.get('scope_value')?.toLowerCase();
    if (scopeValue && scopeType !== 'sending_domain') return refuse(400, 'scope_value needs scope_type=sending_domain.', 'scope_value_requires_type');
    const email = q.get('email')?.toLowerCase();
    const search = q.get('search')?.toLowerCase();
    const reason = q.get('reason');
    const rows = suppressionsOf(req.account).filter((row) => active(row)
      && (!email || row.email === email)
      && (!search || row.email.includes(search))
      && (!reason || row.reason === reason)
      && (!scopeType || row.scope.type === scopeType)
      && (!scopeValue || (row.scope.type === 'sending_domain' && row.scope.value === scopeValue)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const perPage = Math.min(Math.max(1, Number(q.get('per_page')) || 100), 100);
    const offset = Number(Buffer.from(q.get('cursor') ?? '', 'base64url').toString()) || 0;
    const slice = rows.slice(offset, offset + perPage);
    const next = offset + perPage < rows.length ? Buffer.from(String(offset + perPage)).toString('base64url') : null;
    return ok(slice, { result_info: { count: slice.length, next_cursor: next, per_page: perPage } });
  });

  route('POST', base, (req) => {
    entitled(req.account);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!EMAIL.test(email) || email.length > 320) return refuse(400, 'Invalid email address.');
    const scope = parseScope(body.scope);
    if (scope instanceof Response) return scope;
    const expires = parseExpiry(body.expires_at);
    if (expires instanceof Response) return expires;
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 1000)) return refuse(400, 'note must be at most 1000 characters.');
    const list = suppressionsOf(req.account);
    const existing = list.find((row) => active(row) && row.email === email && scopeKey(row.scope) === scopeKey(scope));
    if (existing) return { id: existing.id, scope: existing.scope };
    const row: SuppressionRow = {
      id: newUuid('suppression'), email, reason: 'manual', scope, ...(typeof body.note === 'string' && body.note ? { note: body.note } : {}),
      expires_at: expires, created_at: nowIso(), read_only: false,
    };
    list.push(row);
    return { id: row.id, scope: row.scope };
  });

  route('GET', `${base}/:suppressionId`, (req) => {
    entitled(req.account);
    return rowOf(req) ?? refuse(404, 'Suppression not found');
  });

  route('PATCH', `${base}/:suppressionId`, (req) => {
    entitled(req.account);
    const row = rowOf(req);
    if (!row) return refuse(404, 'Suppression not found');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.scope !== undefined) return refuse(400, 'The scope of a suppression cannot be changed.', 'scope_immutable');
    if (row.read_only) return refuse(403, 'This suppression is managed by Cloudflare and cannot be changed.');
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 1000)) return refuse(400, 'note must be at most 1000 characters.');
    if (body.expires_at !== undefined) {
      const expires = parseExpiry(body.expires_at);
      if (expires instanceof Response) return expires;
      row.expires_at = expires;
    }
    if (typeof body.note === 'string') {
      if (body.note) row.note = body.note;
      else delete row.note;
    }
    return { ...row };
  });

  route('DELETE', `${base}/:suppressionId`, (req) => {
    entitled(req.account);
    const list = suppressionsOf(req.account);
    const row = rowOf(req);
    if (!row) return refuse(404, 'Suppression not found');
    if (row.read_only) return refuse(403, 'This suppression is managed by Cloudflare and cannot be removed.');
    list.splice(list.indexOf(row), 1);
    return { id: row.id, scope: row.scope };
  });
}

export function registerEmailSendingRoutes(): void {
  registerSubdomainRoutes();
  registerSuppressionRoutes();
}
