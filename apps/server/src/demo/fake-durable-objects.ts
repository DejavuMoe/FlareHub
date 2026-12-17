import type { DemoAccount, DemoAccountKey } from './data';
import { fail, ok, page, route } from './router';
import { hex, rand } from './util';

// ---------------------------------------------------------------------------------------
// Durable Object namespaces (`GET /accounts/{account_id}/workers/durable_objects/namespaces`, page-number paged, 1–1000
// per page) and the objects of a namespace (`GET …/namespaces/{id}/objects`, cursor paged with `limit` 10–10000,
// default 1000; `result_info.cursor` is set only while more objects follow). Read-only: objects come and go with the
// Workers that use them, so the fake derives them deterministically from the namespace.
// ---------------------------------------------------------------------------------------

interface NamespaceSeed {
  className: string;
  script: string;
  sqlite: boolean;
  objects: number;
  /** Share of objects that hold stored data. */
  stored: number;
}

const SEEDS: Record<DemoAccountKey, NamespaceSeed[]> = {
  northwind: [
    { className: 'CartSession', script: 'storefront-api', sqlite: true, objects: 2437, stored: 0.72 },
    { className: 'DeliveryLedger', script: 'order-webhooks', sqlite: false, objects: 38, stored: 1 },
    { className: 'RateLimiter', script: 'edge-auth', sqlite: true, objects: 0, stored: 0 },
  ],
  aurora: [{ className: 'FormThrottle', script: 'contact-form', sqlite: true, objects: 12, stored: 0.5 }],
  kite: [],
};

function namespacesOf(account: DemoAccount) {
  return SEEDS[account.key].map((seed) => ({ ...seed, id: hex(`do-namespace:${account.id}:${seed.script}:${seed.className}`) }));
}

const objectId = (namespaceId: string, index: number) => hex(`do-object:${namespaceId}:${index}`, 64);
const encodeCursor = (offset: number) => Buffer.from(`do-offset:${offset}`).toString('base64url');
function decodeCursor(cursor: string): number {
  const match = /^do-offset:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match) fail(400, 10001, 'Invalid cursor.');
  return Number(match[1]);
}

export function registerDurableObjectRoutes(): void {
  route('GET', '/accounts/:accountId/workers/durable_objects/namespaces', (req) => {
    const perPage = Number(req.query.get('per_page') ?? 20);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 1000) fail(400, 10001, 'per_page must be between 1 and 1000.');
    const list = namespacesOf(req.account).map((ns) => ({
      id: ns.id,
      name: `${ns.script}_${ns.className}`,
      class: ns.className,
      script: ns.script,
      use_sqlite: ns.sqlite,
    }));
    return page(list, req.query, 20);
  });

  route('GET', '/accounts/:accountId/workers/durable_objects/namespaces/:namespaceId/objects', (req) => {
    const ns = namespacesOf(req.account).find((item) => item.id === req.params.namespaceId);
    if (!ns) fail(404, 10066, 'Durable Object namespace not found.');
    const limit = Number(req.query.get('limit') ?? 1000);
    if (!Number.isFinite(limit) || limit < 10 || limit > 10_000) fail(400, 10001, 'limit must be between 10 and 10000.');
    const cursor = req.query.get('cursor');
    const offset = cursor ? decodeCursor(cursor) : 0;
    const end = Math.min(ns.objects, offset + Math.trunc(limit));
    const objects = [];
    for (let index = offset; index < end; index++) {
      objects.push({ id: objectId(ns.id, index), hasStoredData: rand(`do-stored:${ns.id}:${index}`) < ns.stored });
    }
    return ok(objects, { result_info: { count: objects.length, ...(end < ns.objects ? { cursor: encodeCursor(end) } : {}) } });
  });
}
