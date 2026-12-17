import type { DemoAccount } from './data';
import { fail, notFound, page, route } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Secrets Store (`/accounts/{account_id}/secrets_store`). Values are kept but never returned, as Cloudflare does. An
// account has one store (Cloudflare's current limit) and a quota of 100 secrets across it. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Secret {
  id: string;
  store_id: string;
  name: string;
  value: string;
  comment?: string;
  scopes: string[] | null;
  status: 'pending' | 'active' | 'deleted';
  created: string;
  modified: string;
}

interface Store {
  id: string;
  account_id: string;
  name: string;
  created: string;
  modified: string;
  secrets: Secret[];
}

const stores = new Map<string, Store[]>();
const SCOPES = ['workers', 'ai_gateway', 'dex', 'access', 'containers', 'websearch', 'agents'];
const QUOTA = 100;
const MAX_STORES = 1;

function secret(storeId: string, name: string, scopes: string[] | null, age: number, comment?: string): Secret {
  return {
    id: hex(`secret:${storeId}:${name}`), store_id: storeId, name, value: hex(`secret-value:${storeId}:${name}`, 40), scopes, status: 'active',
    created: daysAgo(age), modified: daysAgo(Math.max(0, age - 9)), ...(comment ? { comment } : {}),
  };
}

function storesOf(account: DemoAccount): Store[] {
  let list = stores.get(account.id);
  if (!list) {
    list = [];
    const make = (name: string, age: number): Store => ({ id: hex(`secrets-store:${account.id}:${name}`), account_id: account.id, name, created: daysAgo(age), modified: daysAgo(age), secrets: [] });
    if (account.key === 'northwind') {
      const main = make('default_secrets_store', 150);
      main.secrets.push(
        secret(main.id, 'STRIPE_API_KEY', ['workers'], 140, 'Live key for checkout; rotate every 90 days'),
        secret(main.id, 'OPENAI_API_KEY', ['ai_gateway', 'workers'], 88, 'Used through AI Gateway'),
        secret(main.id, 'ORDERS_DB_PASSWORD', ['workers'], 61),
        secret(main.id, 'SENDGRID_API_KEY', null, 30, 'Transactional email'),
        secret(main.id, 'PARTNER_WEBHOOK_SIGNING_KEY', ['workers', 'containers'], 6),
      );
      list.push(main);
    } else if (account.key === 'aurora') {
      const main = make('default_secrets_store', 40);
      main.secrets.push(secret(main.id, 'CMS_PREVIEW_TOKEN', ['workers'], 25, 'Draft previews'));
      list.push(main);
    }
    stores.set(account.id, list);
  }
  return list;
}

const shownStore = ({ secrets: _secrets, ...rest }: Store) => clone(rest);
const shown = ({ value: _value, ...rest }: Secret) => clone(rest);
const used = (account: DemoAccount) => storesOf(account).reduce((sum, item) => sum + item.secrets.length, 0);

function findStore(account: DemoAccount, id: string): Store {
  return storesOf(account).find((item) => item.id === id) ?? notFound('Store');
}

function findSecret(account: DemoAccount, storeId: string, id: string): Secret {
  return findStore(account, storeId).secrets.find((item) => item.id === id) ?? notFound('Secret');
}

const text = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max;

function scopes(value: unknown, allowNull: boolean): string[] | null {
  if (value === null && allowNull) return null;
  if (!Array.isArray(value) || !value.every((scope) => SCOPES.includes(scope))) fail(400, 1001, `scopes must be a list of: ${SCOPES.join(', ')}`);
  return [...new Set(value as string[])];
}

function checkValue(value: unknown): string {
  if (typeof value !== 'string' || !value) fail(400, 1002, 'value is required');
  if (new TextEncoder().encode(value).length > 65_536) fail(400, 1003, 'value exceeds the maximum size of 64 KiB');
  return value;
}

function freeName(item: Store, name: unknown): string {
  if (!text(name, 255)) fail(400, 1004, 'name is required');
  if (item.secrets.some((entry) => entry.name === name)) fail(409, 1005, `A secret named ${String(name)} already exists in this store`);
  return name as string;
}

function sorted<T extends Record<string, any>>(items: T[], query: URLSearchParams, keys: string[], fallback: string): T[] {
  const key = keys.includes(query.get('order') ?? '') ? query.get('order')! : fallback;
  const direction = query.get('direction') === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => direction * String(a[key] ?? '').localeCompare(String(b[key] ?? '')));
}

export function registerSecretsStoreRoutes(): void {
  route('GET', '/accounts/:accountId/secrets_store/quota', (req) => ({ secrets: { quota: QUOTA, usage: used(req.account) } }));

  route('GET', '/accounts/:accountId/secrets_store/stores', (req) => {
    const search = req.query.get('search')?.toLowerCase();
    const list = storesOf(req.account).filter((item) => !search || item.name.toLowerCase().includes(search));
    return page(sorted(list, req.query, ['name', 'created', 'modified'], 'created').map(shownStore), req.query, 20);
  });

  route('POST', '/accounts/:accountId/secrets_store/stores', (req) => {
    const name = req.body?.name;
    if (!text(name, 255)) fail(400, 1004, 'name is required');
    const list = storesOf(req.account);
    if (list.length >= MAX_STORES) fail(400, 1010, `The account already has ${MAX_STORES} store, the maximum allowed`);
    const created: Store = { id: newId('secrets-store'), account_id: req.account.id, name, created: nowIso(), modified: nowIso(), secrets: [] };
    list.push(created);
    return shownStore(created);
  });

  route('GET', '/accounts/:accountId/secrets_store/stores/:storeId', (req) => shownStore(findStore(req.account, req.params.storeId!)));

  route('GET', '/accounts/:accountId/secrets_store/stores/:storeId/secrets', (req) => {
    const item = findStore(req.account, req.params.storeId!);
    const search = req.query.get('search')?.toLowerCase();
    const wanted = req.query.getAll('scopes');
    const list = item.secrets.filter((entry) => (!search || entry.name.toLowerCase().includes(search))
      && (!wanted.length || wanted.some((scope) => entry.scopes?.includes(scope))));
    return page(sorted(list, req.query, ['name', 'comment', 'created', 'modified', 'status'], 'created').map(shown), req.query, 20);
  });

  route('POST', '/accounts/:accountId/secrets_store/stores/:storeId/secrets', (req) => {
    const item = findStore(req.account, req.params.storeId!);
    if (!Array.isArray(req.body) || !req.body.length) fail(400, 1006, 'Expected a list of secrets');
    if (used(req.account) + req.body.length > QUOTA) fail(400, 1011, `Secret quota exceeded: the account may hold ${QUOTA} secrets`);
    const created = (req.body as Array<Record<string, unknown>>).map((input) => {
      const entry: Secret = {
        id: newId('secret'), store_id: item.id, name: freeName(item, input.name), value: checkValue(input.value),
        scopes: input.scopes === undefined ? null : scopes(input.scopes, false), status: 'active', created: nowIso(), modified: nowIso(),
        ...(typeof input.comment === 'string' && input.comment ? { comment: input.comment } : {}),
      };
      item.secrets.push(entry);
      return entry;
    });
    return created.map(shown);
  });

  route('GET', '/accounts/:accountId/secrets_store/stores/:storeId/secrets/:secretId', (req) =>
    shown(findSecret(req.account, req.params.storeId!, req.params.secretId!)));

  route('PATCH', '/accounts/:accountId/secrets_store/stores/:storeId/secrets/:secretId', (req) => {
    const current = findSecret(req.account, req.params.storeId!, req.params.secretId!);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const next = clone(current);
    if (body.value !== undefined) next.value = checkValue(body.value);
    if (body.scopes !== undefined) next.scopes = scopes(body.scopes, true);
    if (body.comment !== undefined) {
      if (typeof body.comment !== 'string') fail(400, 1007, 'comment must be a string');
      if (body.comment) next.comment = body.comment;
      else delete next.comment;
    }
    next.modified = nowIso();
    for (const key of Object.keys(current)) delete (current as unknown as Record<string, unknown>)[key];
    Object.assign(current, next);
    return shown(current);
  });

  route('POST', '/accounts/:accountId/secrets_store/stores/:storeId/secrets/:secretId/duplicate', (req) => {
    const item = findStore(req.account, req.params.storeId!);
    const source = findSecret(req.account, item.id, req.params.secretId!);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (used(req.account) + 1 > QUOTA) fail(400, 1011, `Secret quota exceeded: the account may hold ${QUOTA} secrets`);
    const copy: Secret = {
      id: newId('secret'), store_id: item.id, name: freeName(item, body.name), value: source.value,
      scopes: body.scopes === undefined ? null : scopes(body.scopes, false), status: 'active', created: nowIso(), modified: nowIso(),
      ...(typeof body.comment === 'string' && body.comment ? { comment: body.comment } : {}),
    };
    item.secrets.push(copy);
    return shown(copy);
  });

  route('DELETE', '/accounts/:accountId/secrets_store/stores/:storeId/secrets/:secretId', (req) => {
    const item = findStore(req.account, req.params.storeId!);
    const current = findSecret(req.account, item.id, req.params.secretId!);
    item.secrets.splice(item.secrets.indexOf(current), 1);
    return null;
  });
}

/** For tests: the value a secret holds (values never leave the fake otherwise). */
export function fakeSecretValue(account: DemoAccount, name: string): string | undefined {
  for (const item of storesOf(account)) {
    const found = item.secrets.find((entry) => entry.name === name);
    if (found) return found.value;
  }
  return undefined;
}

/** For tests: forgets an account's stores, so the next read seeds them afresh. */
export function resetFakeSecretsStore(account: DemoAccount): void {
  stores.delete(account.id);
}
