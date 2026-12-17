import type { DemoAccount } from './data';
import { fail, notFound, page, route } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Hyperdrive configurations (`/accounts/{account_id}/hyperdrive/configs`). The password and an Access client secret
// are stored but never returned, as Cloudflare does. Creating or moving an origin "connects" to it: hosts under
// `.invalid` and private addresses are refused. Accounts without Workers Paid (Kite Labs) are held to 20 origin
// connections. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Origin {
  scheme: string;
  database: string;
  user: string;
  password: string;
  host?: string;
  port?: number;
  access_client_id?: string;
  access_client_secret?: string;
  service_id?: string;
}

interface Config {
  id: string;
  name: string;
  origin: Origin;
  caching: { disabled: boolean; max_age?: number; stale_while_revalidate?: number };
  mtls?: { ca_certificate_id?: string; mtls_certificate_id?: string; sslmode?: string };
  origin_connection_limit?: number;
  created_on: string;
  modified_on: string;
  restarted_on?: string;
}

const store = new Map<string, Config[]>();
const SCHEMES = ['postgres', 'postgresql', 'mysql'];
const paid = (account: DemoAccount) => account.tier !== 'none';

function config(account: DemoAccount, name: string, origin: Origin, age: number, extra: Partial<Config> = {}): Config {
  return {
    id: hex(`hyperdrive:${account.id}:${name}`), name, origin, caching: { disabled: false, max_age: 60, stale_while_revalidate: 15 },
    created_on: daysAgo(age), modified_on: daysAgo(Math.max(0, age - 12)), ...extra,
  };
}

function configsOf(account: DemoAccount): Config[] {
  let configs = store.get(account.id);
  if (!configs) {
    configs = [];
    if (account.key === 'northwind') {
      configs.push(
        config(account, 'orders-db', {
          scheme: 'postgres', database: 'orders', user: 'orders_app', password: hex('hd-pw:orders'), host: 'orders-db.northwind.example', port: 5432,
        }, 210, { origin_connection_limit: 60, caching: { disabled: false, max_age: 120, stale_while_revalidate: 30 } }),
        config(account, 'warehouse-replica', {
          scheme: 'mysql', database: 'warehouse', user: 'readonly', password: hex('hd-pw:warehouse'), host: 'mysql.warehouse.northwind.example',
          access_client_id: `${hex('hd-access:warehouse')}.access`, access_client_secret: hex('hd-access-secret:warehouse', 64),
        }, 64, { caching: { disabled: true }, mtls: { ca_certificate_id: 'c3b1f0a2-6d4e-4c1b-9a77-2f8e5d6c4b10', sslmode: 'VERIFY_IDENTITY' } }),
      );
    } else if (account.key === 'aurora') {
      configs.push(config(account, 'cms', {
        scheme: 'postgresql', database: 'cms', user: 'aurora', password: hex('hd-pw:cms'), host: 'db.aurora-studio.example', port: 6543,
      }, 33));
    }
    store.set(account.id, configs);
  }
  return configs;
}

/** What Cloudflare returns: the origin without its write-only values. */
function shown(item: Config) {
  const { password: _password, access_client_secret: _secret, ...origin } = item.origin;
  return clone({ ...item, origin });
}

function find(account: DemoAccount, id: string): Config {
  return configsOf(account).find((item) => item.id === id) ?? notFound('Hyperdrive config');
}

const PRIVATE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|::1$|f[cd][0-9a-f]{2}:)/i;
const text = (value: unknown, max = 2048) => typeof value === 'string' && value.length > 0 && value.length <= max;
const object = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** Checks a location (host and port, or host behind Access) and "connects" to it. */
function location(input: Record<string, unknown>): Partial<Origin> {
  if (text(input.service_id)) return { service_id: input.service_id as string };
  if (!text(input.host, 253)) fail(400, 2001, 'origin.host is required');
  const host = String(input.host).toLowerCase();
  if (PRIVATE.test(host)) fail(400, 2002, 'Private, loopback and link-local addresses are not allowed; reach private databases through Cloudflare Tunnel');
  if (host.endsWith('.invalid')) fail(400, 2008, `Failed to connect to the origin database at ${host}: host not found`);
  if (input.access_client_id !== undefined) {
    if (!text(input.access_client_id) || !text(input.access_client_secret)) fail(400, 2003, 'An Access origin needs access_client_id and access_client_secret');
    return { host, access_client_id: input.access_client_id as string, access_client_secret: input.access_client_secret as string };
  }
  const port = input.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) fail(400, 2004, 'origin.port must be between 1 and 65535');
  return { host, port };
}

function caching(input: unknown): Config['caching'] {
  const value = object(input);
  if (!value) fail(400, 2005, 'caching must be an object');
  if (value.disabled === true) {
    if (value.max_age != null || value.stale_while_revalidate != null) fail(400, 2006, 'max_age and stale_while_revalidate cannot be set while caching is disabled');
    return { disabled: true };
  }
  const out: Config['caching'] = { disabled: false, max_age: 60, stale_while_revalidate: 15 };
  if (value.max_age != null) {
    if (typeof value.max_age !== 'number' || !Number.isInteger(value.max_age) || value.max_age < 1 || value.max_age > 3600) fail(400, 2007, 'max_age must be between 1 and 3600');
    out.max_age = value.max_age;
  }
  if (value.stale_while_revalidate != null) {
    if (typeof value.stale_while_revalidate !== 'number' || !Number.isInteger(value.stale_while_revalidate) || value.stale_while_revalidate < 0) fail(400, 2007, 'stale_while_revalidate must be 0 or more');
    out.stale_while_revalidate = value.stale_while_revalidate;
  }
  return out;
}

function connectionLimit(account: DemoAccount, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 5) fail(400, 2009, 'origin_connection_limit must be at least 5');
  const max = paid(account) ? 100 : 20;
  if (value > max) fail(400, 2010, paid(account) ? 'origin_connection_limit cannot exceed 100' : 'origin_connection_limit cannot exceed 20 on the Workers Free plan; upgrade to Workers Paid for up to 100');
  return value;
}

function uniqueName(account: DemoAccount, name: unknown, except?: string): string {
  if (!text(name)) fail(400, 2011, 'name is required');
  if (configsOf(account).some((item) => item.name === name && item.id !== except)) fail(409, 2012, `A Hyperdrive configuration named ${String(name)} already exists`);
  return name as string;
}

export function registerHyperdriveRoutes(): void {
  route('GET', '/accounts/:accountId/hyperdrive/configs', (req) =>
    page([...configsOf(req.account)].sort((a, b) => a.created_on.localeCompare(b.created_on)).map(shown), req.query, 20));

  route('POST', '/accounts/:accountId/hyperdrive/configs', (req) => {
    const body = object(req.body) ?? {};
    const name = uniqueName(req.account, body.name);
    const origin = object(body.origin);
    if (!origin) fail(400, 2013, 'origin is required');
    if (!SCHEMES.includes(String(origin.scheme))) fail(400, 2014, 'origin.scheme must be postgres, postgresql or mysql');
    if (!text(origin.database) || !text(origin.user) || !text(origin.password)) fail(400, 2015, 'origin.database, origin.user and origin.password are required');
    const created: Config = {
      id: newId('hyperdrive'), name,
      origin: { scheme: String(origin.scheme), database: String(origin.database), user: String(origin.user), password: String(origin.password), ...location(origin) },
      caching: body.caching === undefined ? { disabled: false, max_age: 60, stale_while_revalidate: 15 } : caching(body.caching),
      created_on: nowIso(), modified_on: nowIso(),
    };
    if (body.origin_connection_limit !== undefined) created.origin_connection_limit = connectionLimit(req.account, body.origin_connection_limit);
    configsOf(req.account).push(created);
    return shown(created);
  });

  route('GET', '/accounts/:accountId/hyperdrive/configs/:id', (req) => shown(find(req.account, req.params.id!)));

  route('PATCH', '/accounts/:accountId/hyperdrive/configs/:id', (req) => {
    const current = find(req.account, req.params.id!);
    const body = object(req.body) ?? {};
    const next: Config = clone(current);
    if (text(body.name)) next.name = uniqueName(req.account, body.name, current.id);
    const origin = object(body.origin);
    if (origin) {
      if (origin.scheme !== undefined && !SCHEMES.includes(String(origin.scheme))) fail(400, 2014, 'origin.scheme must be postgres, postgresql or mysql');
      for (const key of ['scheme', 'database', 'user', 'password'] as const) {
        if (origin[key] === undefined) continue;
        if (!text(origin[key])) fail(400, 2015, `origin.${key} cannot be empty`);
        next.origin[key] = String(origin[key]);
      }
      if (origin.host !== undefined || origin.service_id !== undefined) {
        const { password, scheme, database, user } = next.origin;
        next.origin = { scheme, database, user, password, ...location(origin) };
      }
    }
    if (body.caching !== undefined) next.caching = caching(body.caching);
    if (body.origin_connection_limit !== undefined) next.origin_connection_limit = connectionLimit(req.account, body.origin_connection_limit);
    if (body.mtls !== undefined) next.mtls = object(body.mtls) as Config['mtls'];
    next.modified_on = nowIso();
    Object.assign(current, next);
    return shown(current);
  });

  route('DELETE', '/accounts/:accountId/hyperdrive/configs/:id', (req) => {
    const list = configsOf(req.account);
    list.splice(list.indexOf(find(req.account, req.params.id!)), 1);
    return null;
  });

  route('POST', '/accounts/:accountId/hyperdrive/configs/:id/restart', (req) => {
    const current = find(req.account, req.params.id!);
    current.restarted_on = nowIso();
    return shown(current);
  });
}
