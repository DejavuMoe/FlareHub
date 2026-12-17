import type { DemoAccount } from './data';
import { fail, notFound, ok, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, hoursAgo, minutesAgo, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Zero Trust: the organization (`/access/organizations`), WARP devices and their registrations
// (`/devices/physical-devices`, `/devices/registrations`, cursor paged), the default device settings profile
// (`/devices/policy`) and the Access applications with their policies, of which the `warp` one says who may enroll
// a device. Northwind has 25 devices (one revoked, one not seen for 60 days, a shared kiosk with two registrations)
// and an enrollment policy; Aurora has two devices and never set up enrollment; Kite Labs has no Zero Trust
// organization, so every call here is refused for it. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Policy {
  id: string;
  name: string;
  default: boolean;
  deleted: boolean;
  updated_at: string;
}

interface Registration {
  id: string;
  deviceId: string;
  user: { id: string; email: string; name: string };
  key: string;
  key_type: string;
  tunnel_type: string;
  registration_type: 'warp';
  virtual_ipv4: string;
  virtual_ipv6: string;
  created_at: string;
  updated_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

interface Device {
  id: string;
  name: string;
  device_type: string;
  os_version: string;
  os_version_extra: string | null;
  client_version: string;
  model: string;
  manufacturer: string;
  serial_number: string;
  mac_address: string | null;
  public_ip: string;
  hardware_id: string;
  multiuser: boolean;
  created_at: string;
  updated_at: string;
}

interface AccessApp {
  id: string;
  name: string;
  type: string;
  domain: string;
  session_duration: string;
  created_at: string;
  updated_at: string;
  policies: Array<Record<string, unknown>>;
}

interface ZeroTrustState {
  org: { name: string; auth_domain: string; created_at: string } | null;
  devices: Device[];
  registrations: Registration[];
  profile: Record<string, unknown>;
  apps: AccessApp[];
}

const DEFAULT_EXCLUDES = [
  '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '224.0.0.0/24', '240.0.0.0/4',
  '255.255.255.255/32', 'fe80::/10', 'fd00::/8', 'ff01::/16', 'ff02::/16', 'ff03::/16', 'ff04::/16', 'ff05::/16',
].map((address) => ({ address }));
const DEFAULT_FALLBACK = ['intranet', 'internal', 'private', 'localdomain', 'domain', 'lan', 'home', 'host', 'corp', 'local', 'localhost', 'home.arpa', 'invalid', 'test']
  .map((suffix) => ({ suffix }));

/** Where a device came from: OS, model and WARP version. */
const SPECS: Record<string, { manufacturer: string; model: string; os: string; extra: string | null; client: string }> = {
  windows: { manufacturer: 'Lenovo', model: 'ThinkPad T14 Gen 4', os: '10.0.22631', extra: '4460', client: '2026.11.512.0' },
  mac: { manufacturer: 'Apple Inc.', model: 'MacBookPro18,3', os: '15.2.0', extra: '(a)', client: '2026.11.512.0' },
  linux: { manufacturer: 'Dell Inc.', model: 'Precision 3581', os: '6.8.0', extra: 'Ubuntu 24.04', client: '2026.10.186.0' },
  ios: { manufacturer: 'Apple Inc.', model: 'iPhone15,3', os: '18.2', extra: null, client: '1.11.2' },
  android: { manufacturer: 'Google', model: 'Pixel 8', os: '15', extra: null, client: '2.4.1' },
  chromeos: { manufacturer: 'Google', model: 'Chromebook Plus', os: '131.0.6778', extra: null, client: '2.4.1' },
};

/** Northwind's fleet: [device name, OS, user, hours since last seen, days since enrolled]. */
const NORTHWIND_FLEET: Array<[string, string, string, number, number]> = [
  ['NW-LT-001', 'windows', 'riley', 0.2, 410], ['NW-LT-002', 'windows', 'jordan', 1, 395], ['NW-MB-003', 'mac', 'sam', 0.5, 380],
  ['NW-MB-004', 'mac', 'alex', 3, 350], ['NW-LT-005', 'windows', 'casey', 6, 340], ['NW-MB-006', 'mac', 'morgan', 0.1, 330],
  ['NW-LT-007', 'windows', 'taylor', 290, 300], ['NW-WS-008', 'linux', 'devon', 2, 290], ['NW-MB-009', 'mac', 'quinn', 26, 270],
  ['NW-LT-010', 'windows', 'avery', 4, 260], ['Riley iPhone', 'ios', 'riley', 1, 250], ['Sam iPhone', 'ios', 'sam', 9, 240],
  ['NW-MB-013', 'mac', 'jamie', 18, 220], ['NW-LT-014', 'windows', 'drew', 60 * 24, 210], ['NW-WS-015', 'linux', 'emerson', 7, 200],
  ['Jordan Pixel', 'android', 'jordan', 12, 180], ['NW-MB-017', 'mac', 'harper', 2, 160], ['NW-LT-018', 'windows', 'kai', 30, 150],
  ['NW-CB-019', 'chromeos', 'robin', 48, 140], ['Alex iPhone', 'ios', 'alex', 5, 120], ['NW-MB-021', 'mac', 'parker', 0.3, 90],
  ['NW-WS-022', 'linux', 'sage', 72, 60], ['Casey Pixel', 'android', 'casey', 20, 45], ['NW-LT-024', 'windows', 'rowan', 1.5, 20],
  ['NW-KIOSK-01', 'windows', 'frontdesk', 0.8, 400],
];

const person = (account: DemoAccount, handle: string, domain: string) => ({
  id: uuid(`zt-user:${account.key}:${handle}`),
  email: `${handle}@${domain}`,
  name: handle === 'frontdesk' ? 'Front Desk' : handle.charAt(0).toUpperCase() + handle.slice(1),
});

function device(account: DemoAccount, name: string, os: string, enrolledDays: number, index: number): Device {
  const spec = SPECS[os]!;
  const seed = `${account.key}:${name}`;
  return {
    id: uuid(`zt-device:${seed}`),
    name,
    device_type: os,
    os_version: spec.os,
    os_version_extra: spec.extra,
    client_version: index % 7 === 3 ? '2025.9.558.0' : spec.client,
    model: spec.model,
    manufacturer: spec.manufacturer,
    serial_number: hex(`zt-serial:${seed}`, 10).toUpperCase(),
    mac_address: ['ios', 'android'].includes(os) ? null : hex(`zt-mac:${seed}`, 12).match(/../g)!.join(':'),
    public_ip: `203.0.113.${20 + index}`,
    hardware_id: hex(`zt-hw:${seed}`, 32),
    multiuser: false,
    created_at: daysAgo(enrolledDays),
    updated_at: daysAgo(Math.max(0, enrolledDays - 30)),
  };
}

function registration(account: DemoAccount, dev: Device, user: Registration['user'], index: number, lastSeenHours: number): Registration {
  const seed = `${account.key}:${dev.name}:${user.email}`;
  return {
    id: uuid(`zt-registration:${seed}`),
    deviceId: dev.id,
    user,
    key: Buffer.from(hex(`zt-key:${seed}`, 64), 'hex').toString('base64'),
    key_type: index % 3 === 0 ? 'curve25519' : 'secp256r1',
    tunnel_type: index % 3 === 0 ? 'wireguard' : 'masque',
    registration_type: 'warp',
    virtual_ipv4: `100.96.0.${10 + index}`,
    virtual_ipv6: `2606:4700:110:8a${(10 + index).toString(16)}::1`,
    created_at: dev.created_at,
    updated_at: dev.updated_at,
    last_seen_at: lastSeenHours < 1 ? minutesAgo(Math.round(lastSeenHours * 60)) : hoursAgo(lastSeenHours),
    revoked_at: null,
  };
}

function defaultProfile(account: DemoAccount): Record<string, unknown> {
  const strict = account.key === 'northwind';
  return {
    policy_id: uuid(`zt-profile:${account.key}:default`),
    name: 'Default',
    default: true,
    enabled: true,
    description: '',
    switch_locked: strict,
    allowed_to_leave: !strict,
    allow_mode_switch: false,
    allow_updates: true,
    auto_connect: strict ? 900 : 0,
    captive_portal: 180,
    disable_auto_fallback: false,
    exclude_office_ips: false,
    exclude: strict ? [...DEFAULT_EXCLUDES, { address: '192.168.40.0/22', description: 'Warehouse LAN reached locally' }] : DEFAULT_EXCLUDES,
    fallback_domains: strict ? [...DEFAULT_FALLBACK, { suffix: 'corp.northwind.example', dns_server: ['10.20.0.53'] }] : DEFAULT_FALLBACK,
    service_mode_v2: { mode: 'warp' },
    support_url: strict ? 'https://help.northwind.example/warp' : '',
    tunnel_protocol: 'masque',
    gateway_unique_id: hex(`zt-gateway:${account.key}`, 32),
  };
}

function seed(account: DemoAccount): ZeroTrustState {
  const state: ZeroTrustState = { org: null, devices: [], registrations: [], profile: defaultProfile(account), apps: [] };
  if (account.key === 'kite') return state;
  const domain = account.key === 'northwind' ? 'northwind.example' : 'aurora-studio.example';
  state.org = { name: account.name, auth_domain: `${account.key === 'northwind' ? 'northwind' : 'aurora-studio'}.cloudflareaccess.com`, created_at: daysAgo(420) };
  const fleet: typeof NORTHWIND_FLEET = account.key === 'northwind'
    ? NORTHWIND_FLEET
    : [['AS-MB-01', 'mac', 'mira', 2, 200], ['AS-LT-02', 'windows', 'oskar', 30, 120]];
  fleet.forEach(([name, os, handle, seenHours, enrolledDays], index) => {
    const dev = device(account, name, os, enrolledDays, index);
    state.devices.push(dev);
    const reg = registration(account, dev, person(account, handle, domain), index, seenHours);
    state.registrations.push(reg);
    if (name === 'NW-LT-007') reg.revoked_at = daysAgo(12);
    if (name === 'NW-KIOSK-01') {
      dev.multiuser = true;
      state.registrations.push(registration(account, dev, person(account, 'jamie', domain), index + 30, 26));
    }
  });
  const timestamps = { created_at: daysAgo(400), updated_at: daysAgo(35) };
  if (account.key === 'northwind') {
    const warpApp = uuid('zt-app:northwind:warp');
    state.apps.push(
      {
        id: uuid('zt-app:northwind:wiki'), name: 'Internal wiki', type: 'self_hosted', domain: 'wiki.northwind.example', session_duration: '24h', ...timestamps,
        policies: [{ id: uuid('zt-policy:wiki'), name: 'Staff', decision: 'allow', precedence: 1, include: [{ email_domain: { domain } }], require: [], exclude: [], ...timestamps }],
      },
      {
        id: warpApp, name: 'Warp Login App', type: 'warp', domain: `${state.org.auth_domain}/warp`, session_duration: '720h', ...timestamps,
        policies: [
          {
            id: uuid('zt-policy:warp:staff'), name: 'Northwind staff', decision: 'allow', precedence: 1,
            include: [{ email_domain: { domain } }], require: [{ login_method: { id: uuid('zt-idp:okta') } }],
            exclude: [{ email: { email: `taylor@${domain}` } }], ...timestamps,
          },
          {
            id: uuid('zt-policy:warp:contractors'), name: 'Contractors on managed laptops', decision: 'allow', precedence: 2,
            include: [{ email: { email: 'dana@partner.example' } }, { email: { email: 'lee@partner.example' } }],
            require: [{ device_posture: { integration_uid: uuid('zt-posture:disk-encryption') } }], exclude: [], ...timestamps,
          },
        ],
      },
    );
  }
  return state;
}

const states = new Map<string, ZeroTrustState>();

function stateOf(account: DemoAccount): ZeroTrustState {
  let state = states.get(account.id);
  if (!state) {
    state = seed(account);
    states.set(account.id, state);
  }
  return state;
}

/** Device and Access calls need the Zero Trust organization. */
function orgState(req: FakeRequest): ZeroTrustState {
  const state = stateOf(req.account);
  if (!state.org) fail(404, 12106, 'access.api.error.not_found: this account has no Zero Trust organization');
  return state;
}

const policyOf = (account: DemoAccount): Policy => ({
  id: uuid(`zt-profile:${account.key}:default`), name: 'Default', default: true, deleted: false, updated_at: daysAgo(35),
});

const registrationsOf = (state: ZeroTrustState, deviceId: string) => state.registrations.filter((item) => item.deviceId === deviceId);
const activeOf = (state: ZeroTrustState, deviceId: string) => registrationsOf(state, deviceId).filter((item) => !item.revoked_at);

function deviceObject(req: FakeRequest, state: ZeroTrustState, dev: Device): Record<string, unknown> {
  const all = registrationsOf(state, dev.id);
  const latest = [...all].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
  const withPolicy = (req.query.get('include') ?? '').split(',').includes('last_seen_registration.policy');
  return {
    ...clone(dev),
    active_registrations: activeOf(state, dev.id).length,
    deleted_at: null,
    last_seen_at: latest?.last_seen_at ?? null,
    last_seen_user: latest ? clone(latest.user) : null,
    last_seen_registration: latest ? { policy: withPolicy ? policyOf(req.account) : null } : null,
    tags: {},
  };
}

function registrationObject(req: FakeRequest, state: ZeroTrustState, reg: Registration): Record<string, unknown> {
  const dev = state.devices.find((item) => item.id === reg.deviceId)!;
  const { deviceId: _deviceId, ...rest } = reg;
  const withPolicy = (req.query.get('include') ?? '').split(',').includes('policy');
  return {
    ...clone(rest),
    deleted_at: null,
    device: { id: dev.id, name: dev.name, client_version: dev.client_version },
    ...(withPolicy ? { policy: policyOf(req.account) } : {}),
  };
}

const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset, k: hex(`zt-cursor:${offset}`, 8) })).toString('base64url');

function decodeCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; k?: unknown };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0 && parsed.k === hex(`zt-cursor:${parsed.o}`, 8)) return parsed.o;
  } catch {
    // Falls through to the error.
  }
  return fail(400, 2002, 'Invalid cursor');
}

/** Cursor paging as the devices API does it: `per_page` and `cursor`; the cursor comes back on every page. */
function cursorPage(items: unknown[], query: URLSearchParams, defaultPerPage = 50) {
  const perPage = query.has('per_page') ? Number(query.get('per_page')) : defaultPerPage;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 1000) fail(400, 2001, 'per_page must be between 1 and 1000');
  const offset = query.get('cursor') ? decodeCursor(query.get('cursor')!) : 0;
  const slice = items.slice(offset, offset + perPage);
  return ok(slice, { result_info: { count: slice.length, per_page: perPage, total_count: items.length, cursor: encodeCursor(offset + slice.length) } });
}

const SORTS: Record<string, (item: Record<string, any>) => string> = {
  name: (item) => item.name.toLowerCase(),
  id: (item) => item.id,
  client_version: (item) => item.client_version ?? '',
  'last_seen_user.email': (item) => item.last_seen_user?.email ?? '',
  last_seen_at: (item) => item.last_seen_at ?? '',
  active_registrations: (item) => String(item.active_registrations).padStart(4, '0'),
  created_at: (item) => item.created_at,
};

export function registerZeroTrustRoutes(): void {
  route('GET', '/accounts/:accountId/access/organizations', (req) => {
    const { org } = orgState(req);
    return {
      ...clone(org), updated_at: org!.created_at, allow_authenticate_via_warp: false, auto_redirect_to_identity: false,
      is_ui_read_only: false, session_duration: '24h', user_seat_expiration_inactive_time: '730h', warp_auth_session_duration: '24h',
    };
  });

  // ---- Devices --------------------------------------------------------------------------
  const devices = '/accounts/:accountId/devices/physical-devices';
  route('GET', devices, (req) => {
    const state = orgState(req);
    const q = req.query;
    const active = q.get('active_registrations') ?? 'only';
    if (!['include', 'only', 'exclude'].includes(active)) fail(400, 2003, 'active_registrations must be include, only or exclude');
    const sortBy = q.get('sort_by') ?? 'name';
    const sort = SORTS[sortBy] ?? fail(400, 2004, `Unknown sort_by '${sortBy}'`);
    const direction = q.get('sort_order') === 'desc' ? -1 : 1;
    const needle = (q.get('search') ?? '').trim().toLowerCase();
    const list = state.devices.map((dev) => deviceObject(req, state, dev)).filter((item: Record<string, any>) => {
      if (active === 'only' && item.active_registrations === 0) return false;
      if (active === 'exclude' && item.active_registrations > 0) return false;
      if (!needle) return true;
      return [item.name, item.id, item.model, item.serial_number, item.device_type, item.last_seen_user?.email, item.last_seen_user?.name]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
    });
    list.sort((a, b) => direction * (sort(a).localeCompare(sort(b)) || String(a.id).localeCompare(String(b.id))));
    return cursorPage(list, q);
  });

  const deviceOf = (req: FakeRequest, state: ZeroTrustState) =>
    state.devices.find((item) => item.id === req.params.deviceId) ?? notFound('Device');

  route('GET', `${devices}/:deviceId`, (req) => {
    const state = orgState(req);
    return deviceObject(req, state, deviceOf(req, state));
  });

  route('POST', `${devices}/:deviceId/revoke`, (req) => {
    const state = orgState(req);
    const dev = deviceOf(req, state);
    const at = new Date().toISOString();
    for (const reg of activeOf(state, dev.id)) {
      reg.revoked_at = at;
      reg.updated_at = at;
    }
    return null;
  });

  route('GET', '/accounts/:accountId/devices/registrations', (req) => {
    const state = orgState(req);
    const status = req.query.get('status') ?? 'active';
    if (!['active', 'all', 'revoked'].includes(status)) fail(400, 2005, 'status must be active, all or revoked');
    const deviceId = req.query.get('device.id');
    const list = state.registrations
      .filter((reg) => (!deviceId || reg.deviceId === deviceId) && (status === 'all' || (status === 'revoked') === Boolean(reg.revoked_at)))
      .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
      .map((reg) => registrationObject(req, state, reg));
    return cursorPage(list, req.query);
  });

  route('POST', '/accounts/:accountId/devices/registrations/unrevoke', (req) => {
    const state = orgState(req);
    const ids = req.query.getAll('id');
    if (!ids.length) fail(400, 2006, 'id is required');
    const found = ids.map((id) => state.registrations.find((reg) => reg.id === id) ?? notFound('Registration'));
    const at = new Date().toISOString();
    for (const reg of found) {
      reg.revoked_at = null;
      reg.updated_at = at;
    }
    return null;
  });

  // ---- Default device settings profile --------------------------------------------------
  route('GET', '/accounts/:accountId/devices/policy', (req) => clone(orgState(req).profile));
  route('PATCH', '/accounts/:accountId/devices/policy', (req) => {
    const state = orgState(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(body)) {
      if (!(key in state.profile) || ['policy_id', 'default', 'gateway_unique_id'].includes(key)) fail(400, 2007, `Unknown or read-only field '${key}'`);
      if (typeof state.profile[key] === 'boolean' && typeof value !== 'boolean') fail(400, 2008, `${key} must be a boolean`);
    }
    Object.assign(state.profile, body);
    return clone(state.profile);
  });

  // ---- Access applications (the `warp` one holds the enrollment policies) ----------------
  route('GET', '/accounts/:accountId/access/apps', (req) => {
    const state = orgState(req);
    return page(state.apps.map(({ policies: _policies, ...app }) => clone(app)), req.query, 25);
  });
  route('GET', '/accounts/:accountId/access/apps/:appId/policies', (req) => {
    const app = orgState(req).apps.find((item) => item.id === req.params.appId) ?? notFound('Access application');
    return page(clone(app.policies), req.query, 50);
  });
}
