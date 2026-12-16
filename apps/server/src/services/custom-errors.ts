import {
  CUSTOM_ERROR_LIMITS, CUSTOM_ERRORS_PHASE, ERROR_PAGE_IDS, isErrorPageId,
  type CreateErrorAssetInput, type ErrorPageId, type UpdateErrorAssetInput, type UpdateErrorPageInput,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import type { ZoneContext } from './zone-context';
import { readResource, zonePath, type RulesetState } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Custom error assets (`/zones/{zone_id}/custom_pages/assets`): pages Cloudflare fetches from a URL, stores with
// their images, CSS and scripts inlined, and serves from custom error rules (`asset_name`).
// ---------------------------------------------------------------------------------------

export interface ErrorAsset {
  name: string;
  description: string;
  url: string;
  last_updated: string | null;
  size_bytes: number | null;
}

/** A rule of the custom errors phase that serves an asset. */
export interface AssetUse {
  asset: string;
  ruleId: string | null;
  description: string;
  enabled: boolean;
}

export interface ErrorAssetsOverview {
  plan: ZoneContext['plan'];
  /** Assets this zone may hold (0 on Free). */
  limit: number;
  assets: ErrorAsset[];
  /** Which rules serve which asset. */
  uses: AssetUse[];
}

const ASSETS = '/custom_pages/assets';
const assetPath = (ctx: ZoneContext, name: string) => zonePath(ctx, `${ASSETS}/${encodeURIComponent(name)}`);

const text = (value: unknown) => (typeof value === 'string' ? value : null);

function toAsset(raw: unknown): ErrorAsset | null {
  const item = (raw ?? {}) as Record<string, unknown>;
  const name = text(item.name);
  if (!name) return null;
  return {
    name,
    description: text(item.description) ?? '',
    url: text(item.url) ?? '',
    last_updated: text(item.last_updated),
    size_bytes: typeof item.size_bytes === 'number' ? item.size_bytes : null,
  };
}

export const assetLimit = (ctx: ZoneContext) => CUSTOM_ERROR_LIMITS[ctx.plan];

export function requireCustomErrors(ctx: ZoneContext) {
  if (!assetLimit(ctx)) throw new ApiError(422, 'Custom errors need a Pro plan or higher', { code: 'plan_required', plan: ctx.plan });
}

export async function listErrorAssets(ctx: ZoneContext): Promise<ErrorAsset[]> {
  const items = await cfFetchAll<unknown>(ctx.auth, zonePath(ctx, ASSETS), { priority: ctx.priority, perPage: 100, maxPages: 5 });
  return items.map(toAsset).filter((asset): asset is ErrorAsset => asset !== null);
}

/** Rules of the custom errors phase that serve an asset, in rule order. */
export async function assetUses(ctx: ZoneContext): Promise<AssetUse[]> {
  const state = (await readResource(ctx, { type: 'ruleset', key: CUSTOM_ERRORS_PHASE })) as RulesetState;
  return state.rules.flatMap((rule) => {
    const params = (rule.action_parameters ?? {}) as Record<string, unknown>;
    const asset = text(params.asset_name);
    return asset ? [{ asset, ruleId: text(rule.id), description: text(rule.description) ?? '', enabled: rule.enabled !== false }] : [];
  });
}

export async function errorAssetsOverview(ctx: ZoneContext): Promise<ErrorAssetsOverview> {
  const limit = assetLimit(ctx);
  // Free zones have no custom errors: nothing to ask Cloudflare.
  if (!limit) return { plan: ctx.plan, limit, assets: [], uses: [] };
  const [assets, uses] = await Promise.all([listErrorAssets(ctx), assetUses(ctx)]);
  return { plan: ctx.plan, limit, assets, uses };
}

/** Fetching the page can fail on Cloudflare's side (unreachable URL, too large); say so in the user's terms. */
function fetchFailed(ctx: ZoneContext, err: unknown): never {
  if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500) {
    throw new ApiError(422, `Cloudflare could not store the page: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`, { code: 'asset_fetch_failed' });
  }
  throw err;
}

export async function createErrorAsset(ctx: ZoneContext, input: CreateErrorAssetInput): Promise<ErrorAsset> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, ASSETS), {
      method: 'POST', body: { name: input.name, description: input.description ?? '', url: input.url }, priority: ctx.priority,
    });
    return toAsset(res.result) ?? { name: input.name, description: input.description ?? '', url: input.url, last_updated: null, size_bytes: null };
  } catch (err) {
    return fetchFailed(ctx, err);
  }
}

/** Saves the description and URL; Cloudflare fetches the page again, also when the URL is unchanged. */
export async function updateErrorAsset(ctx: ZoneContext, name: string, input: UpdateErrorAssetInput): Promise<ErrorAsset> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, assetPath(ctx, name), {
      method: 'PUT', body: { description: input.description ?? '', url: input.url }, priority: ctx.priority,
    });
    return toAsset(res.result) ?? { name, description: input.description ?? '', url: input.url, last_updated: null, size_bytes: null };
  } catch (err) {
    return fetchFailed(ctx, err);
  }
}

export async function deleteErrorAsset(ctx: ZoneContext, name: string): Promise<void> {
  try {
    await cfFetch(ctx.auth, assetPath(ctx, name), { method: 'DELETE', priority: ctx.priority });
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
}

// ---------------------------------------------------------------------------------------
// Error Pages (`/zones/{zone_id}/custom_pages/{identifier}`): what Cloudflare serves for its own errors, challenges
// and blocks: its default page, or a page fetched from a URL that holds the page's required token.
// ---------------------------------------------------------------------------------------

export interface ErrorPage {
  id: ErrorPageId;
  description: string;
  state: 'default' | 'customized';
  /** The page's URL; may stay set after a return to the default page. */
  url: string;
  /** Tokens the custom page must contain, such as `::CAPTCHA_BOX::`. */
  required_tokens: string[];
  modified_on: string | null;
}

export interface ErrorPagesOverview {
  plan: ZoneContext['plan'];
  /** Whether the plan lets the zone replace its error pages (Pro and up). */
  available: boolean;
  pages: ErrorPage[];
}

const PAGES = '/custom_pages';

function toPage(raw: unknown): ErrorPage | null {
  const item = (raw ?? {}) as Record<string, unknown>;
  const id = text(item.id);
  if (!id || !isErrorPageId(id)) return null;
  return {
    id,
    description: text(item.description) ?? '',
    state: item.state === 'customized' ? 'customized' : 'default',
    url: text(item.url) ?? '',
    required_tokens: Array.isArray(item.required_tokens) ? item.required_tokens.filter((token): token is string => typeof token === 'string') : [],
    modified_on: text(item.modified_on),
  };
}

export const errorPagesAvailable = (ctx: ZoneContext) => ctx.plan !== 'free';

export function requireErrorPages(ctx: ZoneContext) {
  if (!errorPagesAvailable(ctx)) throw new ApiError(422, 'Error Pages need a Pro plan or higher', { code: 'plan_required', plan: ctx.plan });
}

/** The zone's error pages in display order (`ERROR_PAGE_IDS`); types Cloudflare adds later are left out. */
export async function listErrorPages(ctx: ZoneContext): Promise<ErrorPage[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, PAGES), { priority: ctx.priority });
  const pages = (Array.isArray(res.result) ? res.result : []).map(toPage).filter((page): page is ErrorPage => page !== null);
  return pages.sort((a, b) => ERROR_PAGE_IDS.indexOf(a.id) - ERROR_PAGE_IDS.indexOf(b.id));
}

export async function errorPagesOverview(ctx: ZoneContext): Promise<ErrorPagesOverview> {
  // Free zones keep Cloudflare's pages: nothing to ask.
  if (!errorPagesAvailable(ctx)) return { plan: ctx.plan, available: false, pages: [] };
  return { plan: ctx.plan, available: true, pages: await listErrorPages(ctx) };
}

/**
 * Sets a page to Cloudflare's default or to the page at a URL (fetched now, also when the URL is unchanged). A return
 * to the default page sends the URL it had, so switching back needs no retyping (the schema wants a URI either way).
 */
export async function updateErrorPage(ctx: ZoneContext, before: ErrorPage, input: UpdateErrorPageInput): Promise<ErrorPage> {
  const url = input.state === 'customized' ? (input.url ?? '').trim() : before.url;
  try {
    const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, `${PAGES}/${before.id}`), {
      method: 'PUT', body: { state: input.state, url }, priority: ctx.priority,
    });
    return toPage(res.result) ?? { ...before, state: input.state, url, modified_on: new Date().toISOString() };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500) {
      throw new ApiError(422, `Cloudflare could not use the page: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`, { code: 'page_fetch_failed' });
    }
    throw err;
  }
}
