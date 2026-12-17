import { describe, expect, test } from 'bun:test';
import schema from '../data/cloudflare-api-routes.json';
import extras from '../data/openapi-extras.json';
import indexMeta from '../data/openapi-index.meta.json';
import { registerFakeRoutes } from '../demo/fake-routes';
import { registeredRoutes } from '../demo/router';

/**
 * The demo's fake Cloudflare answers only calls Cloudflare's public API has: every route it registers must be a method
 * and path of the official OpenAPI schema (`bun run api:routes` refreshes the list). The server cannot reach anything
 * else (an unknown call fails the demo self-check), so a feature verified against the fake calls real endpoints with
 * real methods. Bodies and answers are not covered.
 */

/** Routes of the fake the REST schema does not list, and why Cloudflare has them anyway. */
const OUTSIDE_SCHEMA: Record<string, string> = {
  'POST /graphql': 'the GraphQL Analytics API, documented apart from the REST schema',
};

const official = Object.entries(schema.paths as Record<string, string>).map(([path, methods]) => ({
  methods: new Set(methods.split(' ')),
  segments: path.split('/').filter(Boolean),
}));

const isParam = (segment: string) => /^\{[^}]+\}$/.test(segment);

/** A literal segment of the fake against one of the schema: equal, or a value the schema's `{param}` accepts. */
function literalMatches(segment: string, schemaSegment: string): boolean {
  if (!schemaSegment.includes('{')) return segment === schemaSegment;
  if (isParam(schemaSegment)) return true;
  const pattern = schemaSegment.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+');
  return new RegExp(`^${pattern}$`).test(segment);
}

/**
 * Whether the schema has `method` on `pattern`, a path in the fake's notation: `:param` stands for any value, so it
 * needs a `{param}` at that place in the schema; a final `*rest` stands for one or more further segments.
 */
function inSchema(method: string, pattern: string): boolean {
  const segments = pattern.split('/').filter(Boolean);
  const rest = segments.at(-1)?.startsWith('*');
  if (rest) segments.pop();
  return official.some((path) =>
    (method === '*' || path.methods.has(method))
    && (rest ? path.segments.length > segments.length : path.segments.length === segments.length)
    && segments.every((segment, index) => {
      const schemaSegment = path.segments[index]!;
      return segment.startsWith(':') ? schemaSegment.includes('{') : literalMatches(segment, schemaSegment);
    }));
}

describe('the fake Cloudflare API against the official schema', () => {
  registerFakeRoutes();
  const routes = registeredRoutes().map(({ method, pattern }) => `${method} ${pattern}`);

  test('every route of the fake is a method and path Cloudflare has', () => {
    expect(routes.length).toBeGreaterThan(200);
    const missing = routes.filter((route) => !OUTSIDE_SCHEMA[route] && !inSchema(...(route.split(' ') as [string, string])));
    expect(missing).toEqual([]);
  });

  test('the exceptions are still routes of the fake', () => {
    expect(Object.keys(OUTSIDE_SCHEMA).filter((route) => !routes.includes(route))).toEqual([]);
  });

  test('the API explorer index is built from the same schema commit as the route list', () => {
    expect(indexMeta.schemaCommitSha).toBe(schema.commit);
    // The index leaves out only retired operations (the batch zone-settings PATCH) and adds the hand-kept extras.
    expect(indexMeta.operations).toBeGreaterThanOrEqual(schema.operations - 1);
  });

  test('the hand-kept extras of the index are calls Cloudflare accepts', () => {
    const missing = (extras.operations as Array<{ method: string; path: string }>)
      .map((operation) => `${operation.method} ${operation.path}`)
      .filter((operation) => !OUTSIDE_SCHEMA[operation] && !inSchema(...(operation.replace(/\{([^}]+)\}/g, ':$1').split(' ') as [string, string])));
    expect(missing).toEqual([]);
  });

  test('the matcher tells real calls from wrong ones', () => {
    expect(inSchema('PUT', '/zones/:zoneId/bot_management')).toBe(true);
    expect(inSchema('PATCH', '/zones/:zoneId/bot_management')).toBe(false);
    expect(inSchema('GET', '/zones/:zoneId/settings/ssl')).toBe(true);
    expect(inSchema('GET', '/zones/:zoneId/dns_records/export')).toBe(true);
    expect(inSchema('GET', '/zones/:zoneId/no_such_thing')).toBe(false);
    // A parameter of the fake needs a parameter in the schema, not a literal that happens to be there.
    expect(inSchema('GET', '/zones/:zoneId/:anything/export')).toBe(false);
    expect(inSchema('GET', '/accounts/:accountId/storage/kv/namespaces/:namespaceId/values/*key')).toBe(true);
  });
});
