import { CreateErrorAssetSchema, ErrorAssetNameSchema, UpdateErrorAssetSchema, UpdateErrorPageSchema, isErrorPageId } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  assetLimit, assetUses, createErrorAsset, deleteErrorAsset, errorAssetsOverview, errorPagesOverview, listErrorAssets, listErrorPages,
  requireCustomErrors, requireErrorPages, updateErrorAsset, updateErrorPage,
} from '../services/custom-errors';
import { auditedWrite } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Custom error assets — `/api/zones/:zoneId/error-assets`
//
//   GET    /          { plan, limit, assets, uses }  assets, and the custom error rules serving each
//   POST   /          { name, description, url }  Cloudflare fetches and stores the page
//   PUT    /:name     { description, url }  saved, and the page fetched again
//   DELETE /:name     refused while a custom error rule serves the asset
//
// The rules themselves are the `http_custom_errors` phase of the rules API. Writes need `rulesets:write`.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write';
const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;

function assetName(value: string | undefined): string {
  const parsed = ErrorAssetNameSchema.safeParse(value ?? '');
  if (!parsed.success) throw new ApiError(400, 'Invalid asset name');
  return parsed.data;
}

async function existing(ctx: ZoneContext, name: string) {
  const asset = (await listErrorAssets(ctx)).find((item) => item.name === name);
  if (!asset) throw new ApiError(404, `Custom error asset '${name}' not found`);
  return asset;
}

export const errorAssetRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await errorAssetsOverview(ctx));
  })

  .post('/', jsonBody(CreateErrorAssetSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    requireCustomErrors(ctx);
    const input = c.req.valid('json');
    const assets = await listErrorAssets(ctx);
    if (assets.some((asset) => asset.name === input.name)) {
      throw new ApiError(400, `An asset named '${input.name}' already exists`, {
        issues: [{ path: 'name', code: 'custom', message: 'This name is taken', params: { key: 'taken' } }],
      });
    }
    const limit = assetLimit(ctx);
    if (assets.length >= limit) throw new ApiError(422, `This zone may hold ${limit} custom error asset(s) on its plan`, { code: 'quota_exceeded', limit });
    const asset = await auditedWrite({
      actor: actorFrom(c),
      action: 'error_asset.create',
      targetScope: scope(ctx),
      summary: `Create custom error asset ${input.name} on ${ctx.zone.name} from ${input.url}`,
      secret: ctx.auth.secret,
    }, () => createErrorAsset(ctx, input));
    return c.json({ asset }, 201);
  })

  .put('/:name', jsonBody(UpdateErrorAssetSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    requireCustomErrors(ctx);
    const name = assetName(c.req.param('name'));
    const input = c.req.valid('json');
    const before = await existing(ctx, name);
    const asset = await auditedWrite({
      actor: actorFrom(c),
      action: 'error_asset.update',
      targetScope: scope(ctx),
      summary: before.url === input.url
        ? `Fetch custom error asset ${name} on ${ctx.zone.name} again from ${input.url}`
        : `Point custom error asset ${name} on ${ctx.zone.name} at ${input.url} (was ${before.url})`,
      secret: ctx.auth.secret,
    }, () => updateErrorAsset(ctx, name, input));
    return c.json({ asset });
  })

  .delete('/:name', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const name = assetName(c.req.param('name'));
    await existing(ctx, name);
    const uses = (await assetUses(ctx)).filter((use) => use.asset === name);
    if (uses.length) {
      throw new ApiError(409, `Custom error asset '${name}' is served by ${uses.length} rule(s); change or remove them first`, {
        code: 'asset_in_use', rules: uses.map((use) => use.description || use.ruleId),
      });
    }
    await auditedWrite({
      actor: actorFrom(c),
      action: 'error_asset.delete',
      targetScope: scope(ctx),
      summary: `Delete custom error asset ${name} from ${ctx.zone.name}`,
      secret: ctx.auth.secret,
    }, () => deleteErrorAsset(ctx, name));
    return c.json({ deleted: true, name });
  });

// ---------------------------------------------------------------------------------------
// Error Pages — `/api/zones/:zoneId/error-pages`
//
//   GET    /          { plan, available, pages }  Cloudflare's own error, challenge and block pages
//   PUT    /:id       { state: 'default' | 'customized', url }  the default page, or the page at `url` (fetched now)
//
// Writes need `rulesets:write`, like the custom error rules beside them.
// ---------------------------------------------------------------------------------------

export const errorPageRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await errorPagesOverview(ctx));
  })

  .put('/:id', jsonBody(UpdateErrorPageSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const id = c.req.param('id');
    if (!isErrorPageId(id)) throw new ApiError(404, `Unknown error page '${id}'`);
    requireErrorPages(ctx);
    const input = c.req.valid('json');
    const before = (await listErrorPages(ctx)).find((page) => page.id === id);
    if (!before) throw new ApiError(404, `Error page '${id}' not found`);
    if (input.state === 'default' && before.state === 'default') return c.json({ page: before, changed: false });
    const url = input.url.trim();
    const summary = input.state === 'default'
      ? `Restore Cloudflare's default ${id} page on ${ctx.zone.name}`
      : before.state === 'default'
        ? `Use the custom ${id} page from ${url} on ${ctx.zone.name}`
        : before.url === url
          ? `Fetch the custom ${id} page on ${ctx.zone.name} again from ${url}`
          : `Point the custom ${id} page on ${ctx.zone.name} at ${url} (was ${before.url})`;
    const page = await auditedWrite({
      actor: actorFrom(c),
      action: 'error_page.update',
      targetScope: scope(ctx),
      summary,
      secret: ctx.auth.secret,
    }, () => updateErrorPage(ctx, before, input));
    return c.json({ page, changed: true });
  });
