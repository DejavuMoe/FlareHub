import { API_TOKEN_OWNERS, CreateApiTokenSchema, DeleteApiTokenQuerySchema, UpdateApiTokenStatusSchema, type ApiTokenOwner } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  createToken, deleteToken, getContext, getToken, listPermissionGroups, listTokens, rollToken, setTokenStatus,
} from '../services/api-tokens';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare API tokens — `/api/accounts/:accountId/api-tokens`
//
//   GET                                   { credential, userTokens }   which credential / token FlareHub uses
//   GET    /:owner                        { tokens }                   owner: account | user; never values
//   GET    /:owner/permission-groups      { groups }
//   POST   /:owner                        { token, value }             the value is shown once
//   GET    /:owner/:tokenId               { token }
//   PATCH  /:owner/:tokenId               { token }                    { status: active | disabled }
//   POST   /:owner/:tokenId/roll          { token, value, credential } new value, shown once
//   DELETE /:owner/:tokenId?confirm=name                               name needed for FlareHub's own token
//
// User tokens are those of the Cloudflare user behind this account's credential (a user token or a Global API Key).
//
// Every route, reads included, needs `credential:manage`. Lists carry no secret, but a token inventory is a map of
// who can do what on the account: permissions, the networks allowed to use each token, expiry dates, and which
// token FlareHub itself runs on. That is the same class of information as the credential vault, whose list is
// `credential:manage`-only too; and creating, rolling or deleting a token is credential administration outright.
// `credential:manage` is global-only, so an account-scoped role never reaches these routes.
// ---------------------------------------------------------------------------------------

const MANAGE = 'credential:manage' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };

function ownerOf(value: string | undefined): ApiTokenOwner {
  if (!(API_TOKEN_OWNERS as readonly unknown[]).includes(value)) throw new ApiError(404, 'Unknown token owner: use account or user');
  return value as ApiTokenOwner;
}
const tokenId = (value: string | undefined) => assertPathSegment('tokenId', value);

export const apiTokenRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getContext(await accountFromRequest(c, MANAGE))))

  .get('/:owner', async (c) => {
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json({ tokens: await listTokens(ctx, ownerOf(c.req.param('owner'))) });
  })

  .get('/:owner/permission-groups', async (c) => {
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json({ groups: await listPermissionGroups(ctx, ownerOf(c.req.param('owner'))) });
  })

  .post('/:owner', jsonBody(CreateApiTokenSchema), async (c) => {
    const owner = ownerOf(c.req.param('owner'));
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json(await createToken(ctx, actorFrom(c), owner, c.req.valid('json')), 201, NO_STORE);
  })

  .get('/:owner/:tokenId', async (c) => {
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json({ token: await getToken(ctx, ownerOf(c.req.param('owner')), tokenId(c.req.param('tokenId'))) });
  })

  .patch('/:owner/:tokenId', jsonBody(UpdateApiTokenStatusSchema), async (c) => {
    const owner = ownerOf(c.req.param('owner'));
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json({ token: await setTokenStatus(ctx, actorFrom(c), owner, tokenId(c.req.param('tokenId')), c.req.valid('json').status) });
  })

  .post('/:owner/:tokenId/roll', async (c) => {
    const owner = ownerOf(c.req.param('owner'));
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json(await rollToken(ctx, actorFrom(c), owner, tokenId(c.req.param('tokenId'))), 200, NO_STORE);
  })

  .delete('/:owner/:tokenId', queryParams(DeleteApiTokenQuerySchema), async (c) => {
    const owner = ownerOf(c.req.param('owner'));
    const ctx = await accountFromRequest(c, MANAGE);
    await deleteToken(ctx, actorFrom(c), owner, tokenId(c.req.param('tokenId')), c.req.valid('query').confirm);
    return c.body(null, 204);
  });
