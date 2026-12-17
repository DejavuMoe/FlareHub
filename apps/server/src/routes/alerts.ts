import { AlertHistoryQuerySchema, AlertPolicyEnabledSchema, AlertPolicySchema, CreateAlertSilenceSchema, CreateAlertWebhookSchema, RenameAlertWebhookSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  createAlertPolicy, createAlertWebhook, createSilence, deleteAlertPolicy, deleteAlertWebhook, deleteSilence, disconnectPagerDuty, getAlertsOverview,
  listAlertHistory, listSilences, renameAlertWebhook, setAlertPolicyEnabled, testAlertPolicy, updateAlertPolicy,
} from '../services/alerts';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare alerts (account alerting) — `/api/accounts/:accountId/alerts`
//
//   GET                              { catalogue, policies, webhooks, pagerduty, eligibility }
//   POST   /policies                 { policy }
//   PUT    /policies/:id             { policy }              the whole policy
//   PATCH  /policies/:id             { policy }              { enabled }: the list's switch
//   DELETE /policies/:id
//   POST   /policies/:id/test        { destinations }        Cloudflare sends a test alert
//   POST   /webhooks                 { webhook }             the secret is write-only, never returned
//   PUT    /webhooks/:id             { webhook }             { name }: URL and secret are fixed
//   DELETE /webhooks/:id
//   DELETE /pagerduty                                         disconnects every PagerDuty service
//   GET    /history?range&page&perPage  { entries, page, perPage, totalCount }
//   GET    /silences                 { silences }
//   POST   /silences                 { silences }
//   DELETE /silences/:id
//
// These are Cloudflare's notifications about the account (attacks, certificates, origin errors), not FlareHub's own
// notification channels. Writes need `platform:write` on the account: like Workers, KV or Tunnels, alerting is
// account-wide configuration that no single zone owns, and a wrong policy or a removed destination silences alerts
// for every zone. Sending a test alert reaches real people, so it is a write too.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const id = (name: string, value: string | undefined) => assertPathSegment(name, value);

export const alertRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getAlertsOverview(await accountFromRequest(c))))

  .post('/policies', jsonBody(AlertPolicySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ policy: await createAlertPolicy(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/policies/:policyId', jsonBody(AlertPolicySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ policy: await updateAlertPolicy(ctx, actorFrom(c), id('policyId', c.req.param('policyId')), c.req.valid('json')) });
  })

  .patch('/policies/:policyId', jsonBody(AlertPolicyEnabledSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ policy: await setAlertPolicyEnabled(ctx, actorFrom(c), id('policyId', c.req.param('policyId')), c.req.valid('json').enabled) });
  })

  .delete('/policies/:policyId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteAlertPolicy(ctx, actorFrom(c), id('policyId', c.req.param('policyId')));
    return c.body(null, 204);
  })

  .post('/policies/:policyId/test', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await testAlertPolicy(ctx, actorFrom(c), id('policyId', c.req.param('policyId'))));
  })

  .post('/webhooks', jsonBody(CreateAlertWebhookSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ webhook: await createAlertWebhook(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/webhooks/:webhookId', jsonBody(RenameAlertWebhookSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ webhook: await renameAlertWebhook(ctx, actorFrom(c), id('webhookId', c.req.param('webhookId')), c.req.valid('json').name) });
  })

  .delete('/webhooks/:webhookId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteAlertWebhook(ctx, actorFrom(c), id('webhookId', c.req.param('webhookId')));
    return c.body(null, 204);
  })

  .delete('/pagerduty', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await disconnectPagerDuty(ctx, actorFrom(c));
    return c.body(null, 204);
  })

  .get('/history', queryParams(AlertHistoryQuerySchema), async (c) =>
    c.json(await listAlertHistory(await accountFromRequest(c), c.req.valid('query'))))

  .get('/silences', async (c) => c.json({ silences: await listSilences(await accountFromRequest(c)) }))

  .post('/silences', jsonBody(CreateAlertSilenceSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ silences: await createSilence(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .delete('/silences/:silenceId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteSilence(ctx, actorFrom(c), id('silenceId', c.req.param('silenceId')));
    return c.body(null, 204);
  });
