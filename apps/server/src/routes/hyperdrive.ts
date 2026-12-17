import { CreateHyperdriveSchema, UpdateHyperdriveSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { createConfig, deleteConfig, getConfig, hyperdriveOverview, restartConfig, updateConfig } from '../services/hyperdrive';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Hyperdrive — `/api/accounts/:accountId/hyperdrive`
//
//   GET                           { available, configs } | { available: false, message }
//   POST   /configs               { config }      the password is sent once and never returned
//   GET    /configs/:id           { config }
//   PATCH  /configs/:id           { config }      an empty password keeps the current one
//   DELETE /configs/:id
//   POST   /configs/:id/restart   { config }      drains and reopens the connection pool
//
// Hyperdrive is a Developer Platform binding like KV or D1, so writes need `platform:write` on the account, the
// capability Workers, KV, D1 and R2 use. Passwords are write-only: no response, audit row or error carries them.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const configId = (value: string | undefined) => assertPathSegment('hyperdrive', value);

export const hyperdriveRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await hyperdriveOverview(await accountFromRequest(c))))

  .post('/configs', jsonBody(CreateHyperdriveSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ config: await createConfig(ctx, actorFrom(c), c.req.valid('json')) }, 201, NO_STORE);
  })

  .get('/configs/:id', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ config: await getConfig(ctx, configId(c.req.param('id'))) });
  })

  .patch('/configs/:id', jsonBody(UpdateHyperdriveSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ config: await updateConfig(ctx, actorFrom(c), configId(c.req.param('id')), c.req.valid('json')) }, 200, NO_STORE);
  })

  .delete('/configs/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteConfig(ctx, actorFrom(c), configId(c.req.param('id')));
    return c.body(null, 204);
  })

  .post('/configs/:id/restart', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ config: await restartConfig(ctx, actorFrom(c), configId(c.req.param('id'))) });
  });
