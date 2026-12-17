import { PLAN_NAMES, zoneApiObject, type DemoAccount, type DemoZone } from './data';
import { fail, ok, page, route, type IssuedToken } from './router';
import { hex, newId, nowIso } from './util';

/**
 * Identity, account and zone-lifecycle endpoints of the fake Cloudflare API: credential
 * verification, the account / zone listings mirrored by the asset sync, and adding, pausing
 * or deleting a zone.
 */

function accountApiObject(account: DemoAccount): Record<string, unknown> {
  return {
    id: account.id,
    name: account.name,
    type: 'standard',
    settings: { enforce_twofactor: account.key === 'northwind', abuse_contact_email: null },
    created_on: account.zones[0]?.createdOn ?? nowIso(),
  };
}

function tokenStatus(account: DemoAccount): Record<string, unknown> {
  return {
    id: account.credential.tokenId,
    status: 'active',
    not_before: null,
    expires_on: account.credential.expiresOn,
  };
}

function issuedStatus({ id, status, not_before, expires_on }: IssuedToken): Record<string, unknown> {
  return { id, status, not_before, expires_on };
}

/** Hooks run after a zone was created or deleted (other modules keep per-zone state). */
const zoneCreatedHooks: Array<(zone: DemoZone) => void> = [];
const zoneDeletedHooks: Array<(zone: DemoZone) => void> = [];
export function onZoneCreated(hook: (zone: DemoZone) => void): void {
  zoneCreatedHooks.push(hook);
}
export function onZoneDeleted(hook: (zone: DemoZone) => void): void {
  zoneDeletedHooks.push(hook);
}

export function registerCoreRoutes(): void {
  // --- Identity ---------------------------------------------------------------------------
  // A token issued through the fake token API answers for itself, from the list it belongs to.
  route('GET', '/user/tokens/verify', (req) => {
    if (req.token) return req.token.owner === 'user' ? issuedStatus(req.token) : fail(401, 1000, 'Invalid API Token');
    if (req.account.credential.authType !== 'user_token') fail(401, 1000, 'Invalid API Token');
    return tokenStatus(req.account);
  });
  route('GET', '/accounts/:accountId/tokens/verify', (req) => {
    if (req.token) return req.token.owner === 'account' ? issuedStatus(req.token) : fail(401, 1000, 'Invalid API Token');
    if (req.account.credential.authType === 'global_key') fail(400, 6003, 'Invalid request headers');
    return tokenStatus(req.account);
  });
  route('GET', '/user', (req) => {
    const email = req.account.credential.email ?? `api-token@${req.account.zones[0]?.name ?? 'demo.example'}`;
    return {
      id: hex(`user:${req.account.key}`),
      email,
      first_name: null,
      last_name: null,
      two_factor_authentication_enabled: true,
      suspended: false,
      organizations: [{ id: req.account.id, name: req.account.name, status: 'member', roles: ['Super Administrator - All Privileges'] }],
    };
  });

  // --- Accounts ---------------------------------------------------------------------------
  route('GET', '/accounts', (req) => page([accountApiObject(req.account)], req.query));
  route('GET', '/accounts/:accountId', (req) => accountApiObject(req.account));

  // --- Zones ------------------------------------------------------------------------------
  route('GET', '/zones', (req) => {
    const accountFilter = req.query.get('account.id');
    const name = req.query.get('name')?.toLowerCase();
    const status = req.query.get('status');
    const zones = req.account.zones
      .filter((z) => !accountFilter || z.accountId === accountFilter)
      .filter((z) => !name || z.name === name)
      .filter((z) => !status || z.status === status)
      .map(zoneApiObject);
    return page(zones, req.query);
  });

  route('POST', '/zones', (req) => {
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    const type = req.body?.type === 'partial' || req.body?.type === 'secondary' ? req.body.type : 'full';
    if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(name)) fail(400, 1097, `${name || 'This'} is not a valid domain name`);
    if (req.body?.account?.id && req.body.account.id !== req.account.id) fail(403, 9109, 'Unauthorized to access requested resource');
    if (req.account.zones.some((z) => z.name === name)) fail(400, 1061, `${name} already exists`);
    const template = req.account.zones[0];
    const zone: DemoZone = {
      id: newId('zone'),
      name,
      accountId: req.account.id,
      accountKey: req.account.key,
      plan: 'free',
      status: 'pending',
      paused: false,
      type,
      nameServers: template ? [...template.nameServers] : ['ada.ns.cloudflare.com', 'hugo.ns.cloudflare.com'],
      originalNameServers: ['ns1.registrar-dns.example', 'ns2.registrar-dns.example'],
      originalRegistrar: 'Example Registrar, LLC (id: 9999)',
      originalDnsHost: 'Example DNS Hosting',
      createdOn: nowIso(),
      modifiedOn: nowIso(),
      activatedOn: null,
      developmentMode: 0,
      flaky: false,
      emptyDns: true,
    };
    req.account.zones.push(zone);
    for (const hook of zoneCreatedHooks) hook(zone);
    return ok(zoneApiObject(zone), { status: 200 });
  });

  route('GET', '/zones/:zoneId', (req) => zoneApiObject(req.zone));

  route('PATCH', '/zones/:zoneId', (req) => {
    const zone = req.zone;
    if (typeof req.body?.paused === 'boolean') zone.paused = req.body.paused;
    const plan = req.body?.plan?.legacy_id ?? req.body?.plan?.id;
    if (typeof plan === 'string' && plan in PLAN_NAMES) zone.plan = plan as DemoZone['plan'];
    zone.modifiedOn = nowIso();
    return zoneApiObject(zone);
  });

  route('DELETE', '/zones/:zoneId', (req) => {
    const zone = req.zone;
    const index = req.account.zones.indexOf(zone);
    if (index >= 0) req.account.zones.splice(index, 1);
    for (const hook of zoneDeletedHooks) hook(zone);
    return { id: zone.id };
  });

  // Re-running the activation check never activates the fixture zone: its (fictional) name
  // servers still point at the registrar, which keeps the pending banner available.
  route('PUT', '/zones/:zoneId/activation_check', (req) => ({ id: req.zone.id }));
}
