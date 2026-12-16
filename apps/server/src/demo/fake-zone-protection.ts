import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, route, upstreamFailure } from './router';
import { daysAgo, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Zone Hold (`/hold`) and security.txt (`/security-center/securitytxt`).
//
// Holds follow the documented semantics: `hold_after` in the future means released until then, a missing or
// empty `hold_after` on PATCH means now, `null` turns the hold off. Holds are Enterprise-only and on by default
// there. The error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Hold {
  enabled: boolean;
  hold_after: string | null;
  include_subdomains: boolean;
}

const holds = new Map<string, Hold>();

function holdOf(zone: DemoZone): Hold {
  let hold = holds.get(zone.id);
  if (!hold) {
    hold = zone.plan === 'enterprise'
      ? { enabled: true, hold_after: daysAgo(420), include_subdomains: true }
      : { enabled: false, hold_after: null, include_subdomains: false };
    holds.set(zone.id, hold);
  }
  return hold;
}

function holdResult(hold: Hold) {
  const releasedUntil = hold.hold_after && Date.parse(hold.hold_after) > Date.now();
  return { hold: hold.enabled && !releasedUntil, hold_after: hold.hold_after, include_subdomains: hold.include_subdomains };
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(400, 1001, 'hold_after must be an RFC 3339 timestamp');
  return new Date(Date.parse(value)).toISOString();
}

type SecurityTxt = Record<string, unknown>;

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const SECURITY_TXT_SEEDS: Record<string, () => SecurityTxt> = {
  'northwind.example': () => ({
    enabled: true,
    contact: ['mailto:security@northwind.example', 'https://northwind.example/security/report'],
    expires: inDays(200),
    encryption: ['https://northwind.example/.well-known/pgp-key.txt'],
    acknowledgments: ['https://northwind.example/security/thanks'],
    canonical: ['https://northwind.example/.well-known/security.txt'],
    policy: ['https://northwind.example/security/policy'],
    hiring: [],
    preferred_languages: 'en, zh',
  }),
  // Saved but not served, and set to expire more than a year out.
  'northwind-shop.example': () => ({
    enabled: false,
    contact: ['mailto:security@northwind.example'],
    expires: inDays(420),
    encryption: [], acknowledgments: [], canonical: [], policy: ['https://northwind.example/security/policy'], hiring: [],
    preferred_languages: 'en',
  }),
  // Served, but stale.
  'aurora-studio.example': () => ({
    enabled: true,
    contact: ['mailto:security@aurora-studio.example'],
    expires: daysAgo(20),
    encryption: [], acknowledgments: [], canonical: ['https://aurora-studio.example/.well-known/security.txt'], policy: [], hiring: [],
    preferred_languages: 'en',
  }),
};

const securityTxts = new Map<string, SecurityTxt | null>();

function securityTxtOf(zone: DemoZone): SecurityTxt | null {
  if (!securityTxts.has(zone.id)) securityTxts.set(zone.id, SECURITY_TXT_SEEDS[zone.name]?.() ?? null);
  return securityTxts.get(zone.id) ?? null;
}

const URI_LISTS = ['contact', 'encryption', 'acknowledgments', 'canonical', 'policy', 'hiring'];

export function registerZoneProtectionRoutes(): void {
  const holdPath = '/zones/:zoneId/hold';
  route('GET', holdPath, (req) => {
    if (req.zone.flaky) upstreamFailure();
    return holdResult(holdOf(req.zone));
  });
  route('POST', holdPath, (req) => {
    if (req.zone.plan !== 'enterprise') fail(403, 1002, 'Zone holds are not available on this zone\'s plan');
    const hold = holdOf(req.zone);
    Object.assign(hold, { enabled: true, hold_after: nowIso(), include_subdomains: req.query.get('include_subdomains') === 'true' });
    return holdResult(hold);
  });
  route('PATCH', holdPath, (req) => {
    const hold = holdOf(req.zone);
    if (req.zone.plan !== 'enterprise' && !hold.enabled) fail(403, 1002, 'Zone holds are not available on this zone\'s plan');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if ('include_subdomains' in body) {
      if (typeof body.include_subdomains !== 'boolean') fail(400, 1001, 'include_subdomains must be a boolean');
      hold.include_subdomains = body.include_subdomains;
    }
    const after = 'hold_after' in body ? body.hold_after : '';
    if (after === null) Object.assign(hold, { enabled: false, hold_after: null });
    else if (after === '') Object.assign(hold, { enabled: true, hold_after: nowIso() });
    else Object.assign(hold, { enabled: true, hold_after: timestamp(after) });
    return holdResult(hold);
  });
  route('DELETE', holdPath, (req) => {
    const hold = holdOf(req.zone);
    const after = req.query.get('hold_after');
    if (after) {
      if (!hold.enabled) fail(400, 1003, 'The zone has no hold to release');
      hold.hold_after = timestamp(after);
    } else {
      Object.assign(hold, { enabled: false, hold_after: null });
    }
    return holdResult(hold);
  });

  const txtPath = '/zones/:zoneId/security-center/securitytxt';
  route('GET', txtPath, (req) => {
    if (req.zone.flaky) upstreamFailure();
    // Nothing configured: an empty, disabled file.
    return securityTxtOf(req.zone) ?? { enabled: false, contact: [], expires: null, preferred_languages: '' };
  });
  route('PUT', txtPath, (req) => {
    const body = (req.body ?? {}) as SecurityTxt;
    if (!Array.isArray(body.contact) || !body.contact.length) fail(400, 1001, 'contact is required');
    if (typeof body.expires !== 'string' || !Number.isFinite(Date.parse(body.expires))) fail(400, 1001, 'expires must be an RFC 3339 date-time');
    for (const key of URI_LISTS) {
      const value = body[key];
      if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !/^[a-z][a-z0-9+.-]*:\S+$/i.test(item)))) {
        fail(400, 1001, `${key} must be a list of URIs`);
      }
    }
    securityTxts.set(req.zone.id, {
      enabled: body.enabled === true,
      contact: body.contact,
      expires: body.expires,
      ...Object.fromEntries(URI_LISTS.slice(1).map((key) => [key, Array.isArray(body[key]) ? body[key] : []])),
      preferred_languages: typeof body.preferred_languages === 'string' ? body.preferred_languages : '',
    });
    return null;
  });
  route('DELETE', txtPath, (req) => {
    securityTxts.set(req.zone.id, null);
    return null;
  });

  onZoneDeleted((zone) => {
    holds.delete(zone.id);
    securityTxts.delete(zone.id);
  });
}
