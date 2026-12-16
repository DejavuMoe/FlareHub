import type { DemoPlan, DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, page, route } from './router';
import { daysAgo, hex, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Custom error assets: pages "fetched" from a URL and stored per zone. Free zones have none. A URL on a host
// ending in `.invalid` stands for a page Cloudflare cannot fetch.
// ---------------------------------------------------------------------------------------

interface Asset {
  name: string;
  description: string;
  url: string;
  last_updated: string;
  size_bytes: number;
}

const LIMITS: Record<DemoPlan, number> = { free: 0, pro: 25, business: 50, enterprise: 300 };
const NAME = /^[A-Za-z0-9_]+$/;
const state = new Map<string, Asset[]>();
const pages = new Map<string, ErrorPage[]>();

onZoneDeleted((zone) => {
  state.delete(zone.id);
  pages.delete(zone.id);
});

/** What storing the page would weigh, stable per URL and fetch. */
const sizeOf = (url: string, salt = '') => 4096 + (Number.parseInt(hex(url + salt, 6), 16) % 28_000);

function asset(name: string, description: string, url: string, ageDays: number): Asset {
  return { name, description, url, last_updated: daysAgo(ageDays), size_bytes: sizeOf(url) };
}

function seed(zone: DemoZone): Asset[] {
  switch (zone.name) {
    case 'northwind.example':
      return [
        asset('branded_5xx', 'Branded page for origin errors', 'https://northwind.example/errors/5xx.html', 120),
        asset('maintenance_window', 'Planned maintenance notice', 'https://northwind.example/errors/maintenance.html', 45),
      ];
    case 'aurora-studio.example':
      return [asset('studio_not_found', '', 'https://aurora-studio.example/404.html', 80)];
    default:
      return [];
  }
}

function assetsOf(zone: DemoZone): Asset[] {
  if (LIMITS[zone.plan] === 0) fail(403, 1004, 'Custom error assets are not available on the Free plan; upgrade the zone to use them');
  let entry = state.get(zone.id);
  if (!entry) {
    entry = seed(zone);
    state.set(zone.id, entry);
  }
  return entry;
}

/** Whether a zone holds an asset; custom error rules may only serve existing ones. */
export function hasErrorAsset(zone: DemoZone, name: string): boolean {
  return LIMITS[zone.plan] > 0 && assetsOf(zone).some((item) => item.name === name);
}

function fetchPage(url: unknown): string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) fail(400, 1100, 'url must be an http or https URL.');
  if (new URL(url).hostname.endsWith('.invalid')) fail(400, 1110, `Could not fetch ${url}: the host did not answer.`);
  return url;
}

// ---------------------------------------------------------------------------------------
// Error Pages: Cloudflare's own error, challenge and block pages, each its default or a page fetched from a URL.
// ---------------------------------------------------------------------------------------

interface ErrorPage {
  id: string;
  description: string;
  state: 'default' | 'customized';
  url: string;
  required_tokens: string[];
  preview_target: string;
  created_on: string;
  modified_on: string;
}

const PAGE_TYPES: Array<[id: string, description: string, token: string, preview: string]> = [
  ['1000_errors', '1000 Class Errors', '::CLOUDFLARE_ERROR_1000S_BOX::', 'cdn:error:1000s'],
  ['500_errors', '500 Class Errors', '::CLOUDFLARE_ERROR_500S_BOX::', 'cdn:error:500s'],
  ['basic_challenge', 'Basic Challenge', '::CAPTCHA_BOX::', 'block:basic-sec-captcha'],
  ['country_challenge', 'Country Challenge', '::CAPTCHA_BOX::', 'block:country-captcha'],
  ['ip_block', 'IP Block', '::CLOUDFLARE_ERROR_1000S_BOX::', 'block:ip'],
  ['managed_challenge', 'Managed Challenge', '::CAPTCHA_BOX::', 'block:managed-challenge'],
  ['ratelimit_block', 'Rate Limit Block', '::CLOUDFLARE_ERROR_1000S_BOX::', 'block:ratelimit'],
  ['under_attack', "I'm Under Attack Mode", '::IM_UNDER_ATTACK_BOX::', 'block:under-attack'],
  ['waf_block', 'WAF Block', '::CLOUDFLARE_ERROR_1000S_BOX::', 'block:waf'],
  ['waf_challenge', 'WAF Challenge', '::CAPTCHA_BOX::', 'block:waf-captcha'],
];

const CUSTOMIZED: Record<string, Record<string, [url: string, ageDays: number]>> = {
  'northwind.example': {
    '500_errors': ['https://northwind.example/errors/cloudflare-5xx.html', 210],
    waf_block: ['https://northwind.example/errors/blocked.html', 64],
  },
  'aurora-studio.example': { under_attack: ['https://aurora-studio.example/pages/checking.html', 30] },
};

function pagesOf(zone: DemoZone): ErrorPage[] {
  if (LIMITS[zone.plan] === 0) fail(403, 1004, 'Error Pages are not available on the Free plan; upgrade the zone to use them');
  let entry = pages.get(zone.id);
  if (!entry) {
    const custom = CUSTOMIZED[zone.name] ?? {};
    entry = PAGE_TYPES.map(([id, description, token, preview]) => {
      const set = custom[id];
      return {
        id, description, state: set ? 'customized' : 'default', url: set?.[0] ?? '', required_tokens: [token], preview_target: preview,
        created_on: daysAgo(900), modified_on: daysAgo(set?.[1] ?? 900),
      };
    });
    pages.set(zone.id, entry);
  }
  return entry;
}

export function registerCustomErrorRoutes(): void {
  route('GET', '/zones/:zoneId/custom_pages', (req) => pagesOf(req.zone));

  route('GET', '/zones/:zoneId/custom_pages/:identifier', (req) => {
    const found = pagesOf(req.zone).find((item) => item.id === req.params.identifier);
    if (!found) notFound('Custom page');
    return found;
  });

  route('PUT', '/zones/:zoneId/custom_pages/:identifier', (req) => {
    const found = pagesOf(req.zone).find((item) => item.id === req.params.identifier);
    if (!found) notFound('Custom page');
    const body = (req.body ?? {}) as { state?: unknown; url?: unknown };
    if (body.state !== 'default' && body.state !== 'customized') fail(400, 1100, 'state must be default or customized.');
    if (typeof body.url !== 'string') fail(400, 1100, 'url is required.');
    if (body.state === 'customized') found.url = fetchPage(body.url);
    else if (body.url) found.url = body.url;
    found.state = body.state;
    found.modified_on = nowIso();
    return found;
  });

  const base = '/zones/:zoneId/custom_pages/assets';

  route('GET', base, (req) => page(assetsOf(req.zone), req.query, 20));

  route('GET', `${base}/:assetName`, (req) => {
    const found = assetsOf(req.zone).find((item) => item.name === req.params.assetName);
    if (!found) notFound('Asset');
    return found;
  });

  route('POST', base, (req) => {
    const assets = assetsOf(req.zone);
    const body = (req.body ?? {}) as Partial<Asset>;
    if (typeof body.name !== 'string' || !NAME.test(body.name)) fail(400, 1100, 'name may contain only letters, digits and underscores.');
    if (assets.some((item) => item.name === body.name)) fail(400, 1105, `An asset named '${body.name}' already exists.`);
    if (assets.length >= LIMITS[req.zone.plan]) fail(400, 1102, `This zone may hold at most ${LIMITS[req.zone.plan]} assets.`);
    const url = fetchPage(body.url);
    const created: Asset = { name: body.name, description: typeof body.description === 'string' ? body.description : '', url, last_updated: nowIso(), size_bytes: sizeOf(url) };
    assets.push(created);
    return created;
  });

  route('PUT', `${base}/:assetName`, (req) => {
    const found = assetsOf(req.zone).find((item) => item.name === req.params.assetName);
    if (!found) notFound('Asset');
    const body = (req.body ?? {}) as Partial<Asset>;
    found.url = fetchPage(body.url);
    found.description = typeof body.description === 'string' ? body.description : '';
    found.last_updated = nowIso();
    found.size_bytes = sizeOf(found.url, found.last_updated);
    return found;
  });

  route('DELETE', `${base}/:assetName`, (req) => {
    const assets = assetsOf(req.zone);
    const index = assets.findIndex((item) => item.name === req.params.assetName);
    if (index < 0) notFound('Asset');
    assets.splice(index, 1);
    return null;
  });
}
