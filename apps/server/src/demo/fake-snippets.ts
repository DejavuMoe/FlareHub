import { parseMultipart } from '../services/compute';
import type { DemoPlan, DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, page, raw, route, type FakeRequest } from './router';
import { daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Snippets: code uploaded as multipart ES modules, and one ordered rule list per zone. Free zones have none.
// ---------------------------------------------------------------------------------------

interface SnippetFile {
  name: string;
  content: string;
}

interface Snippet {
  snippet_name: string;
  created_on: string;
  modified_on: string;
  main_module: string;
  files: SnippetFile[];
}

interface SnippetRule {
  id: string;
  snippet_name: string;
  expression: string;
  description: string;
  enabled: boolean;
  last_updated: string;
}

interface ZoneSnippets {
  snippets: Snippet[];
  rules: SnippetRule[];
}

const LIMITS: Record<DemoPlan, number> = { free: 0, pro: 25, business: 50, enterprise: 300 };
const MAX_BYTES = 32 * 1024;
const NAME = /^[A-Za-z0-9_]+$/;
const state = new Map<string, ZoneSnippets>();

onZoneDeleted((zone) => state.delete(zone.id));

const SECURITY_HEADERS = `export default {
  async fetch(request) {
    const response = await fetch(request);
    const headers = new Headers(response.headers);
    headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    headers.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://images.northwind.example");
    headers.set('Permissions-Policy', 'camera=(), microphone=()');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
`;

const MAINTENANCE = `const PAGE = \`<!doctype html>
<title>Checkout is resting</title>
<h1>We'll be right back</h1>
<p>Our payment provider is having trouble. Your basket is saved.</p>\`;

export default {
  async fetch() {
    return new Response(PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '600' } });
  },
};
`;

const AB_MAIN = `import { bucketFor } from './buckets.js';

export default {
  async fetch(request) {
    const cookie = request.headers.get('Cookie') ?? '';
    const bucket = /ab_bucket=(a|b)/.exec(cookie)?.[1] ?? bucketFor(request.headers.get('CF-Connecting-IP') ?? '');
    const url = new URL(request.url);
    if (bucket === 'b') url.pathname = '/b' + url.pathname;
    const response = await fetch(new Request(url, request));
    const headers = new Headers(response.headers);
    headers.append('Set-Cookie', \`ab_bucket=\${bucket}; Path=/; Max-Age=2592000; Secure\`);
    return new Response(response.body, { status: response.status, headers });
  },
};
`;

const AB_BUCKETS = `/** Splits visitors evenly by the last byte of their address. */
export function bucketFor(ip) {
  const last = Number(ip.split(/[.:]/).pop()) || 0;
  return last % 2 ? 'b' : 'a';
}
`;

const GEO_REDIRECT = `const SHOPS = { DE: 'https://northwind-shop.example/de', AT: 'https://northwind-shop.example/de', CH: 'https://northwind-shop.example/ch' };

export default {
  async fetch(request) {
    const target = SHOPS[request.cf?.country];
    if (target && new URL(request.url).pathname === '/') return Response.redirect(target, 302);
    return fetch(request);
  },
};
`;

const DEBUG_HEADERS = `export default {
  async fetch(request) {
    const response = await fetch(request);
    const headers = new Headers(response.headers);
    headers.set('X-Debug-Colo', String(request.cf?.colo ?? 'unknown'));
    headers.set('X-Debug-Cache', response.headers.get('CF-Cache-Status') ?? 'NONE');
    return new Response(response.body, { status: response.status, headers });
  },
};
`;

function snippet(name: string, ageDays: number, files: SnippetFile[], main = files[0]!.name): Snippet {
  return { snippet_name: name, created_on: daysAgo(ageDays), modified_on: daysAgo(Math.max(1, Math.floor(ageDays / 3))), main_module: main, files };
}

function rule(zone: DemoZone, name: string, expression: string, description: string, enabled: boolean, ageDays: number): SnippetRule {
  return { id: hex(`${zone.id}:snippet-rule:${name}`, 32), snippet_name: name, expression, description, enabled, last_updated: daysAgo(ageDays) };
}

function seed(zone: DemoZone): ZoneSnippets {
  switch (zone.name) {
    case 'northwind.example':
      return {
        snippets: [
          snippet('security_headers', 300, [{ name: 'security_headers.js', content: SECURITY_HEADERS }]),
          snippet('maintenance_page', 120, [{ name: 'maintenance_page.js', content: MAINTENANCE }]),
          snippet('ab_test_bucket', 40, [{ name: 'buckets.js', content: AB_BUCKETS }, { name: 'main.js', content: AB_MAIN }], 'main.js'),
        ],
        rules: [
          rule(zone, 'security_headers', 'http.host eq "northwind.example"', 'Add security headers to storefront responses', true, 90),
          rule(zone, 'maintenance_page', 'starts_with(http.request.uri.path, "/checkout")', 'Serve a maintenance page while the payment provider is down', false, 30),
        ],
      };
    case 'northwind-shop.example':
      return {
        snippets: [snippet('geo_redirect', 200, [{ name: 'geo_redirect.js', content: GEO_REDIRECT }])],
        rules: [rule(zone, 'geo_redirect', 'ip.src.country in {"DE" "AT" "CH"}', 'Send DACH visitors to their shop', true, 60)],
      };
    case 'aurora-studio.example':
      return {
        snippets: [snippet('cache_debug_headers', 150, [{ name: 'cache_debug_headers.js', content: DEBUG_HEADERS }])],
        rules: [rule(zone, 'cache_debug_headers', 'http.request.uri.query contains "debug=1"', '', true, 45)],
      };
    default:
      return { snippets: [], rules: [] };
  }
}

function stateOf(zone: DemoZone): ZoneSnippets {
  if (LIMITS[zone.plan] === 0) fail(403, 1004, 'Snippets are not available on the Free plan; upgrade the zone to use them');
  let entry = state.get(zone.id);
  if (!entry) {
    entry = seed(zone);
    state.set(zone.id, entry);
  }
  return entry;
}

const summary = (s: Snippet) => ({ snippet_name: s.snippet_name, created_on: s.created_on, modified_on: s.modified_on });

function find(zone: DemoZone, name: string): Snippet {
  const found = stateOf(zone).snippets.find((s) => s.snippet_name === name);
  if (!found) notFound('Snippet');
  return found;
}

/** Content comes back as multipart, one part per file (no entrypoint header, as with Cloudflare's docs). */
function contentResponse(s: Snippet): Response {
  const boundary = `----flarehub-demo-${hex(s.snippet_name + s.modified_on, 24)}`;
  const body = s.files.map((file) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.name}"\r\nContent-Type: application/javascript+module\r\n\r\n${file.content}\r\n`,
  ).join('') + `--${boundary}--\r\n`;
  return raw(body, `multipart/form-data; boundary=${boundary}`);
}

function readUpload(req: FakeRequest): { mainModule: string; files: SnippetFile[] } {
  const parts = parseMultipart(req.bytes, req.contentType);
  if (!parts.length) fail(400, 1100, 'The upload is not a valid multipart/form-data body.');
  let mainModule = '';
  const files: SnippetFile[] = [];
  const decoder = new TextDecoder();
  for (const part of parts) {
    if (part.name === 'metadata') {
      try {
        mainModule = String((JSON.parse(decoder.decode(part.data)) as { main_module?: unknown }).main_module ?? '');
      } catch {
        fail(400, 1100, "The 'metadata' part is not valid JSON.");
      }
      continue;
    }
    files.push({ name: part.filename ?? part.name, content: decoder.decode(part.data) });
  }
  if (!files.length) fail(400, 1100, 'Upload at least one file.');
  const main = files.find((file) => file.name === mainModule);
  if (!main) fail(400, 1100, `The main module '${mainModule}' is not one of the uploaded files.`);
  if (!/\bexport\s+default\b/.test(main.content)) fail(400, 1100, 'The main module must export a default object with a fetch handler.');
  const bytes = files.reduce((sum, file) => sum + new TextEncoder().encode(file.content).byteLength, 0);
  if (bytes > MAX_BYTES) fail(400, 1101, `The snippet is ${bytes} bytes; snippets may be at most ${MAX_BYTES} bytes.`);
  return { mainModule, files };
}

export function registerSnippetRoutes(): void {
  const base = '/zones/:zoneId/snippets';

  route('GET', base, (req) => page(stateOf(req.zone).snippets.map(summary), req.query, 25));
  route('GET', `${base}/:snippetName`, (req) => summary(find(req.zone, req.params.snippetName!)));
  route('GET', `${base}/:snippetName/content`, (req) => contentResponse(find(req.zone, req.params.snippetName!)));

  route('PUT', `${base}/:snippetName`, (req) => {
    const zone = stateOf(req.zone);
    const name = req.params.snippetName!;
    if (!NAME.test(name)) fail(400, 1100, 'Snippet names may contain only letters, digits and underscores.');
    const upload = readUpload(req);
    const current = zone.snippets.find((s) => s.snippet_name === name);
    if (current) {
      current.files = upload.files;
      current.main_module = upload.mainModule;
      current.modified_on = nowIso();
      return summary(current);
    }
    if (zone.snippets.length >= LIMITS[req.zone.plan]) fail(400, 1102, `This zone may hold at most ${LIMITS[req.zone.plan]} snippets.`);
    const created: Snippet = { snippet_name: name, created_on: nowIso(), modified_on: nowIso(), main_module: upload.mainModule, files: upload.files };
    zone.snippets.push(created);
    return summary(created);
  });

  route('DELETE', `${base}/:snippetName`, (req) => {
    const zone = stateOf(req.zone);
    const s = find(req.zone, req.params.snippetName!);
    if (zone.rules.some((r) => r.snippet_name === s.snippet_name)) fail(400, 1103, `Snippet '${s.snippet_name}' is used by a snippet rule; remove the rule first.`);
    zone.snippets = zone.snippets.filter((item) => item !== s);
    return null;
  });

  route('GET', `${base}/snippet_rules`, (req) => stateOf(req.zone).rules);

  route('PUT', `${base}/snippet_rules`, (req) => {
    const zone = stateOf(req.zone);
    const rules = (req.body as { rules?: unknown } | undefined)?.rules;
    if (!Array.isArray(rules)) fail(400, 1100, 'rules must be an array.');
    const next = rules.map((entry, index): SnippetRule => {
      const r = (entry ?? {}) as Partial<SnippetRule>;
      if (typeof r.snippet_name !== 'string' || !zone.snippets.some((s) => s.snippet_name === r.snippet_name)) {
        fail(400, 1104, `rules[${index}]: snippet '${String(r.snippet_name)}' does not exist.`);
      }
      if (typeof r.expression !== 'string' || !r.expression.trim()) fail(400, 1100, `rules[${index}]: expression is required.`);
      const was = zone.rules.find((old) => old.snippet_name === r.snippet_name);
      const description = typeof r.description === 'string' ? r.description : '';
      const enabled = r.enabled === true;
      const same = was && was.expression === r.expression && was.description === description && was.enabled === enabled;
      return {
        id: was?.id ?? newId('snippet_rule'),
        snippet_name: r.snippet_name,
        expression: r.expression,
        description,
        enabled,
        last_updated: same ? was.last_updated : nowIso(),
      };
    });
    zone.rules = next;
    return next;
  });

  route('DELETE', `${base}/snippet_rules`, (req) => {
    stateOf(req.zone).rules = [];
    return [];
  });
}
