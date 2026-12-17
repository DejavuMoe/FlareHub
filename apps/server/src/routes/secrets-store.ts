import { CreateSecretSchema, CreateSecretStoreSchema, DuplicateSecretSchema, RotateSecretValueSchema, UpdateSecretSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  createSecret, createStore, deleteSecret, duplicateSecret, listSecrets, rotateSecretValue, secretsStoreOverview, updateSecret,
} from '../services/secrets-store';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Secrets Store — `/api/accounts/:accountId/secrets-store`
//
//   GET                                         { available, stores, quota } | { available: false, message }
//   POST   /stores                              { store }
//   GET    /stores/:storeId/secrets             { secrets }       names, scopes, comments; never values
//   POST   /stores/:storeId/secrets             { secret }        { name, value, scopes, comment? }
//   PATCH  /stores/:storeId/secrets/:id         { secret }        comment and scopes
//   POST   /stores/:storeId/secrets/:id/rotate  { secret }        { value }
//   POST   /stores/:storeId/secrets/:id/copy    { secret }        Cloudflare's duplicate: a new name, the same value
//   DELETE /stores/:storeId/secrets/:id
//
// Writes need `platform:write` on the account, not `credential:manage`. `credential:manage` governs the Cloudflare API
// credentials FlareHub itself signs in with and is global-only: an account-scoped admin could never hold it, though
// the secrets belong to that account's Workers exactly as Worker secrets do, which `platform:write` already writes.
// Values are write-only end to end (nothing can be revealed), so the risk is in writing, which every change audits.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const storeId = (value: string | undefined) => assertPathSegment('store', value);
const secretId = (value: string | undefined) => assertPathSegment('secret', value);

export const secretsStoreRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await secretsStoreOverview(await accountFromRequest(c))))

  .post('/stores', jsonBody(CreateSecretStoreSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ store: await createStore(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/stores/:storeId/secrets', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ secrets: await listSecrets(ctx, storeId(c.req.param('storeId'))) });
  })

  .post('/stores/:storeId/secrets', jsonBody(CreateSecretSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ secret: await createSecret(ctx, actorFrom(c), storeId(c.req.param('storeId')), c.req.valid('json')) }, 201, NO_STORE);
  })

  .patch('/stores/:storeId/secrets/:id', jsonBody(UpdateSecretSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ secret: await updateSecret(ctx, actorFrom(c), storeId(c.req.param('storeId')), secretId(c.req.param('id')), c.req.valid('json')) });
  })

  .post('/stores/:storeId/secrets/:id/rotate', jsonBody(RotateSecretValueSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const secret = await rotateSecretValue(ctx, actorFrom(c), storeId(c.req.param('storeId')), secretId(c.req.param('id')), c.req.valid('json'));
    return c.json({ secret }, 200, NO_STORE);
  })

  .post('/stores/:storeId/secrets/:id/copy', jsonBody(DuplicateSecretSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ secret: await duplicateSecret(ctx, actorFrom(c), storeId(c.req.param('storeId')), secretId(c.req.param('id')), c.req.valid('json')) }, 201);
  })

  .delete('/stores/:storeId/secrets/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteSecret(ctx, actorFrom(c), storeId(c.req.param('storeId')), secretId(c.req.param('id')));
    return c.body(null, 204);
  });
