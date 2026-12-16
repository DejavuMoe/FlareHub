import { daysAgo, daysAhead, hex } from './util';

/**
 * Core demo data set: the three fictional Cloudflare accounts, their credentials and zones.
 * Everything is fictional: domains live under the reserved `.example` TLD and addresses come
 * from the documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32).
 * Resource data of each product area lives next to its handlers (`fake-*.ts`).
 */

export type DemoPlan = 'free' | 'pro' | 'business' | 'enterprise';
export type DemoAccountKey = 'northwind' | 'aurora' | 'kite';

export interface DemoZone {
  id: string;
  name: string;
  accountId: string;
  accountKey: DemoAccountKey;
  plan: DemoPlan;
  /** `active`, `pending` (name servers not switched yet) … as reported by Cloudflare. */
  status: string;
  paused: boolean;
  type: 'full' | 'partial' | 'secondary';
  nameServers: string[];
  originalNameServers: string[];
  originalRegistrar: string | null;
  originalDnsHost: string | null;
  createdOn: string;
  modifiedOn: string;
  activatedOn: string | null;
  developmentMode: number;
  /** Zone-settings and ruleset reads answer HTTP 500 (error-state fixture). */
  flaky: boolean;
  /** Zone intentionally left without any DNS record (empty-state fixture). */
  emptyDns: boolean;
}

export interface DemoAccount {
  key: DemoAccountKey;
  id: string;
  name: string;
  /**
   * How many developer-platform / network resources the account owns:
   * `rich` (Northwind Trading), `some` (Aurora Studio) or `none` (Kite Labs: empty states).
   */
  tier: 'rich' | 'some' | 'none';
  credential: {
    /** Display name used when the credential is stored in FlareHub. */
    name: string;
    authType: 'user_token' | 'account_token' | 'global_key';
    secret: string;
    /** Cloudflare user email (Global API Key only). */
    email: string | null;
    /** Token id reported by the verify endpoints. */
    tokenId: string;
    expiresOn: string | null;
  };
  /** Live list: zones can be added and deleted at runtime. */
  zones: DemoZone[];
}

export const PLAN_NAMES: Record<DemoPlan, string> = {
  free: 'Free Website',
  pro: 'Pro Website',
  business: 'Business Website',
  enterprise: 'Enterprise Website',
};

const NAME_SERVER_PAIRS: Array<[string, string]> = [
  ['ada.ns.cloudflare.com', 'hugo.ns.cloudflare.com'],
  ['dana.ns.cloudflare.com', 'rick.ns.cloudflare.com'],
  ['lola.ns.cloudflare.com', 'theo.ns.cloudflare.com'],
];

interface ZoneSeed {
  name: string;
  plan: DemoPlan;
  status?: string;
  paused?: boolean;
  ageDays: number;
  flaky?: boolean;
  emptyDns?: boolean;
}

function buildZone(account: Pick<DemoAccount, 'id' | 'key'>, pairIndex: number, seed: ZoneSeed): DemoZone {
  const status = seed.status ?? 'active';
  return {
    id: hex(`zone:${seed.name}`),
    name: seed.name,
    accountId: account.id,
    accountKey: account.key,
    plan: seed.plan,
    status,
    paused: seed.paused ?? false,
    type: 'full',
    nameServers: [...(NAME_SERVER_PAIRS[pairIndex % NAME_SERVER_PAIRS.length] as [string, string])],
    originalNameServers: [`ns1.registrar-dns.example`, `ns2.registrar-dns.example`],
    originalRegistrar: 'Example Registrar, LLC (id: 9999)',
    originalDnsHost: 'Example DNS Hosting',
    createdOn: daysAgo(seed.ageDays),
    modifiedOn: daysAgo(Math.min(seed.ageDays, 2)),
    activatedOn: status === 'active' ? daysAgo(Math.max(seed.ageDays - 1, 0)) : null,
    developmentMode: 0,
    flaky: seed.flaky ?? false,
    emptyDns: seed.emptyDns ?? false,
  };
}

function buildAccount(
  key: DemoAccountKey,
  name: string,
  tier: DemoAccount['tier'],
  credential: Omit<DemoAccount['credential'], 'tokenId'>,
  pairIndex: number,
  zones: ZoneSeed[]
): DemoAccount {
  const id = hex(`account:${key}`);
  return {
    key,
    id,
    name,
    tier,
    credential: { ...credential, tokenId: hex(`token:${key}`) },
    zones: zones.map((z) => buildZone({ id, key }, pairIndex, z)),
  };
}

/** Owner of the demo instance (printed on start). */
export const OWNER = {
  email: 'riley@northwind.example',
  password: 'flarehub-demo-2026',
  displayName: 'Riley',
};

export const ACCOUNTS: DemoAccount[] = [
  buildAccount(
    'northwind',
    'Northwind Trading',
    'rich',
    {
      name: 'Northwind Trading (account token)',
      authType: 'account_token',
      secret: `demo-nw-${hex('secret:northwind', 32)}`,
      email: null,
      expiresOn: daysAhead(21),
    },
    0,
    [
      { name: 'northwind.example', plan: 'enterprise', ageDays: 1460 },
      { name: 'northwind-shop.example', plan: 'business', ageDays: 912 },
      { name: 'northwind-cdn.example', plan: 'pro', ageDays: 640 },
      { name: 'northwind-docs.example', plan: 'pro', ageDays: 410 },
      { name: 'northwind-labs.example', plan: 'free', ageDays: 233 },
      { name: 'northwind-status.example', plan: 'free', ageDays: 180, paused: true },
      { name: 'northwind-launch.example', plan: 'free', ageDays: 3, status: 'pending' },
    ]
  ),
  buildAccount(
    'aurora',
    'Aurora Studio',
    'some',
    {
      name: 'Aurora Studio (user token)',
      authType: 'user_token',
      secret: `demo-au-${hex('secret:aurora', 32)}`,
      email: null,
      expiresOn: null,
    },
    1,
    [
      { name: 'aurora-studio.example', plan: 'business', ageDays: 730 },
      { name: 'aurora-press.example', plan: 'pro', ageDays: 365 },
      { name: 'flaky.example', plan: 'free', ageDays: 90, flaky: true },
    ]
  ),
  buildAccount(
    'kite',
    'Kite Labs',
    'none',
    {
      name: 'Kite Labs (Global API Key)',
      authType: 'global_key',
      secret: hex('secret:kite', 37),
      email: 'ops@kitelabs.example',
      expiresOn: null,
    },
    2,
    [
      { name: 'kitelabs.example', plan: 'pro', ageDays: 520 },
      { name: 'kite-sandbox.example', plan: 'free', ageDays: 45, emptyDns: true },
    ]
  ),
];

/** Addresses deliberately reused across zones and accounts (DNS reverse search fixtures). */
export const SHARED_IPS = {
  /** Primary load balancer: used by all three accounts. */
  lb: '203.0.113.10',
  /** Legacy origin: used by Northwind Trading and Aurora Studio. */
  legacy: '198.51.100.24',
  /** Mail gateway: used by Northwind Trading and Kite Labs. */
  mail: '192.0.2.25',
  lbV6: '2001:db8:10::10',
} as const;

/** Egress addresses reported by the (stubbed) public IP probes. */
export const EGRESS_IP = { ipv4: '203.0.113.7', ipv6: '2001:db8::7' } as const;

export function accountByKey(key: DemoAccountKey): DemoAccount {
  const account = ACCOUNTS.find((a) => a.key === key);
  if (!account) throw new Error(`Unknown demo account '${key}'`);
  return account;
}

export function accountById(id: string): DemoAccount | undefined {
  return ACCOUNTS.find((a) => a.id === id);
}

export function allZones(): DemoZone[] {
  return ACCOUNTS.flatMap((a) => a.zones);
}

export function zoneById(id: string): DemoZone | undefined {
  return allZones().find((z) => z.id === id);
}

/** Looks a seeded zone up by name; throws when the fixture does not exist. */
export function zoneByName(name: string): DemoZone {
  const zone = allZones().find((z) => z.name === name);
  if (!zone) throw new Error(`Unknown demo zone '${name}'`);
  return zone;
}

/** Zone as returned by `GET /zones` and `GET /zones/:id`. */
export function zoneApiObject(zone: DemoZone): Record<string, unknown> {
  const account = accountById(zone.accountId);
  return {
    id: zone.id,
    name: zone.name,
    status: zone.status,
    paused: zone.paused,
    type: zone.type,
    development_mode: zone.developmentMode,
    name_servers: zone.nameServers,
    original_name_servers: zone.originalNameServers,
    original_registrar: zone.originalRegistrar,
    original_dnshost: zone.originalDnsHost,
    created_on: zone.createdOn,
    modified_on: zone.modifiedOn,
    activated_on: zone.activatedOn,
    verification_key: `${hex(`verify:${zone.id}`, 9)}-${hex(`verify2:${zone.id}`, 9)}`,
    meta: { step: 4, custom_certificate_quota: { free: 0, pro: 0, business: 5, enterprise: 10 }[zone.plan], page_rule_quota: 3, phishing_detected: false },
    owner: { id: null, type: 'organization', name: account?.name ?? null },
    account: { id: zone.accountId, name: account?.name ?? zone.accountId },
    permissions: ['#zone:read', '#zone:edit', '#dns_records:read', '#dns_records:edit', '#zone_settings:read', '#zone_settings:edit'],
    plan: {
      id: hex(`plan:${zone.plan}`),
      name: PLAN_NAMES[zone.plan],
      legacy_id: zone.plan,
      price: { free: 0, pro: 25, business: 250, enterprise: 0 }[zone.plan],
      currency: 'USD',
      frequency: zone.plan === 'free' ? '' : 'monthly',
      is_subscribed: zone.plan !== 'free',
      can_subscribe: false,
      legacy_discount: false,
      externally_managed: zone.plan === 'enterprise',
    },
  };
}

// ---------------------------------------------------------------------------------------
// Cross-product catalogue
// ---------------------------------------------------------------------------------------

/**
 * Names and ids of the resources that several product areas refer to (a Worker binding names
 * a KV namespace, a tunnel hostname has a CNAME record, a Pages domain lives in a zone …).
 * Each `fake-*.ts` module owns the full objects; this catalogue only keeps their identities
 * consistent. Accounts of tier `none` have an empty catalogue.
 */
export interface DemoCatalog {
  /** `<subdomain>.workers.dev`; null when the account never enabled Workers. */
  workersSubdomain: string | null;
  workers: Array<{
    name: string;
    /** Zone route patterns served by the script. */
    routes: Array<{ zone: string; pattern: string }>;
    /** Custom domains attached to the script. */
    domains: Array<{ zone: string; hostname: string }>;
    /** Cron expressions. */
    crons: string[];
  }>;
  pages: Array<{ name: string; subdomain: string; domains: string[] }>;
  kv: Array<{ id: string; title: string }>;
  d1: Array<{ uuid: string; name: string }>;
  r2: Array<{ name: string; domains: Array<{ zone: string; hostname: string }> }>;
  tunnels: Array<{
    id: string;
    name: string;
    state: 'healthy' | 'degraded' | 'inactive';
    /** Public hostnames published through the tunnel (each has a proxied CNAME record). */
    hostnames: Array<{ zone: string; hostname: string; service: string; path?: string }>;
  }>;
  /** Zones with Email Routing enabled (MX / SPF records exist in their DNS). */
  emailRoutingZones: string[];
}

const tunnelId = (name: string) => {
  const h = hex(`tunnel:${name}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-9${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const d1Id = (name: string) => {
  const h = hex(`d1:${name}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-b${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const CATALOG: Record<DemoAccountKey, DemoCatalog> = {
  northwind: {
    workersSubdomain: 'northwind-trading',
    workers: [
      {
        name: 'storefront-api',
        routes: [
          { zone: 'northwind.example', pattern: 'northwind.example/api/*' },
          { zone: 'northwind-shop.example', pattern: 'northwind-shop.example/api/*' },
        ],
        domains: [{ zone: 'northwind.example', hostname: 'api.northwind.example' }],
        crons: [],
      },
      {
        name: 'edge-auth',
        routes: [{ zone: 'northwind.example', pattern: '*.northwind.example/account/*' }],
        domains: [{ zone: 'northwind.example', hostname: 'auth.northwind.example' }],
        crons: [],
      },
      {
        name: 'image-resizer',
        routes: [{ zone: 'northwind-cdn.example', pattern: 'img.northwind-cdn.example/*' }],
        domains: [],
        crons: [],
      },
      { name: 'order-webhooks', routes: [], domains: [{ zone: 'northwind-shop.example', hostname: 'hooks.northwind-shop.example' }], crons: [] },
      { name: 'geo-redirect', routes: [{ zone: 'northwind-shop.example', pattern: 'northwind-shop.example/' }], domains: [], crons: [] },
      { name: 'nightly-reports', routes: [], domains: [], crons: ['0 3 * * *', '*/15 * * * *'] },
    ],
    pages: [
      { name: 'northwind-docs', subdomain: 'northwind-docs.pages.dev', domains: ['docs.northwind.example', 'northwind-docs.example'] },
      { name: 'northwind-storefront', subdomain: 'northwind-storefront.pages.dev', domains: ['www.northwind-shop.example'] },
      { name: 'launch-countdown', subdomain: 'launch-countdown.pages.dev', domains: [] },
    ],
    kv: [
      { id: hex('kv:northwind:storefront-sessions'), title: 'storefront-sessions' },
      { id: hex('kv:northwind:feature-flags'), title: 'feature-flags' },
      { id: hex('kv:northwind:edge-config'), title: 'edge-config' },
    ],
    d1: [
      { uuid: d1Id('northwind:orders-db'), name: 'orders-db' },
      { uuid: d1Id('northwind:analytics-events'), name: 'analytics-events' },
    ],
    r2: [
      { name: 'northwind-assets', domains: [{ zone: 'northwind-cdn.example', hostname: 'assets.northwind-cdn.example' }] },
      { name: 'northwind-backups', domains: [] },
      { name: 'northwind-logs', domains: [] },
    ],
    tunnels: [
      {
        id: tunnelId('nw-office-gateway'),
        name: 'nw-office-gateway',
        state: 'healthy',
        hostnames: [
          { zone: 'northwind.example', hostname: 'intranet.northwind.example', service: 'http://10.20.0.15:8080' },
          { zone: 'northwind.example', hostname: 'grafana.northwind.example', service: 'http://10.20.0.31:3000' },
          { zone: 'northwind.example', hostname: 'git.northwind.example', service: 'https://10.20.0.40:443' },
          { zone: 'northwind-labs.example', hostname: 'ssh.northwind-labs.example', service: 'ssh://10.20.4.2:22' },
        ],
      },
      {
        id: tunnelId('nw-warehouse-edge'),
        name: 'nw-warehouse-edge',
        state: 'degraded',
        hostnames: [
          { zone: 'northwind-shop.example', hostname: 'wms.northwind-shop.example', service: 'http://192.168.40.10:8000' },
          { zone: 'northwind-shop.example', hostname: 'labels.northwind-shop.example', service: 'http://192.168.40.22:9100', path: '/print/*' },
        ],
      },
      { id: tunnelId('nw-legacy-dc'), name: 'nw-legacy-dc', state: 'inactive', hostnames: [] },
    ],
    emailRoutingZones: ['northwind.example'],
  },
  aurora: {
    workersSubdomain: 'aurora-studio',
    workers: [
      { name: 'portfolio-router', routes: [{ zone: 'aurora-studio.example', pattern: 'aurora-studio.example/work/*' }], domains: [], crons: [] },
      { name: 'contact-form', routes: [], domains: [{ zone: 'aurora-studio.example', hostname: 'forms.aurora-studio.example' }], crons: ['0 8 * * 1'] },
    ],
    pages: [{ name: 'aurora-portfolio', subdomain: 'aurora-portfolio.pages.dev', domains: ['www.aurora-studio.example'] }],
    kv: [{ id: hex('kv:aurora:content-cache'), title: 'content-cache' }],
    d1: [{ uuid: d1Id('aurora:press-cms'), name: 'press-cms' }],
    r2: [{ name: 'aurora-media', domains: [{ zone: 'aurora-press.example', hostname: 'media.aurora-press.example' }] }],
    tunnels: [
      {
        id: tunnelId('aurora-studio-nas'),
        name: 'aurora-studio-nas',
        state: 'healthy',
        hostnames: [{ zone: 'aurora-studio.example', hostname: 'files.aurora-studio.example', service: 'http://192.168.1.20:5000' }],
      },
    ],
    emailRoutingZones: ['aurora-studio.example'],
  },
  kite: {
    workersSubdomain: null,
    workers: [],
    pages: [],
    kv: [],
    d1: [],
    r2: [],
    tunnels: [],
    emailRoutingZones: [],
  },
};

export function catalogFor(account: DemoAccount): DemoCatalog {
  return CATALOG[account.key];
}
