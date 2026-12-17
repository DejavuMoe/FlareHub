import { CreateTurnstileWidgetSchema, RotateTurnstileSecretSchema, UpdateTurnstileWidgetSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { createWidget, deleteWidget, getWidget, listWidgets, revealSecret, rotateSecret, updateWidget } from '../services/turnstile';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Turnstile widgets — `/api/accounts/:accountId/turnstile`
//
//   GET                              { widgets }            never with secrets
//   POST   /widgets                  { widget, secret }     the secret is shown once
//   GET    /widgets/:sitekey         { widget }
//   PUT    /widgets/:sitekey         { widget }
//   DELETE /widgets/:sitekey
//   POST   /widgets/:sitekey/rotate  { widget, secret }     { invalidateImmediately }
//   POST   /widgets/:sitekey/secret  { secret }             audited reveal
//
// Turnstile protects forms like a WAF rule protects paths, so writes need `rulesets:write` on the account. Reading
// a secret is a write-level act too: a viewer can see widgets, never their secrets.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const sitekey = (value: string | undefined) => assertPathSegment('sitekey', value);

export const turnstileRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json({ widgets: await listWidgets(await accountFromRequest(c)) }))

  .post('/widgets', jsonBody(CreateTurnstileWidgetSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createWidget(ctx, actorFrom(c), c.req.valid('json')), 201, NO_STORE);
  })

  .get('/widgets/:sitekey', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ widget: await getWidget(ctx, sitekey(c.req.param('sitekey'))) });
  })

  .put('/widgets/:sitekey', jsonBody(UpdateTurnstileWidgetSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ widget: await updateWidget(ctx, actorFrom(c), sitekey(c.req.param('sitekey')), c.req.valid('json')) });
  })

  .delete('/widgets/:sitekey', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteWidget(ctx, actorFrom(c), sitekey(c.req.param('sitekey')));
    return c.body(null, 204);
  })

  .post('/widgets/:sitekey/rotate', jsonBody(RotateTurnstileSecretSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const result = await rotateSecret(ctx, actorFrom(c), sitekey(c.req.param('sitekey')), c.req.valid('json').invalidateImmediately);
    return c.json(result, 200, NO_STORE);
  })

  .post('/widgets/:sitekey/secret', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ secret: await revealSecret(ctx, actorFrom(c), sitekey(c.req.param('sitekey'))) }, 200, NO_STORE);
  });
