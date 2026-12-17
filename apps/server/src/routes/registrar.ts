import { RegistrarDomainSchema, UpdateRegistrationSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest } from '../services/dev-platform';
import { getRegistration, getUpdateStatus, listRegistrations, setAutoRenew } from '../services/registrar';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare Registrar — `/api/accounts/:accountId/registrar`
//
//   GET                                { registrations }       soonest expiry first
//   GET    /domains/:domain            { registration }
//   PATCH  /domains/:domain            { registration, pending }   { autoRenew }
//   GET    /domains/:domain/update-status  { state, completed, error }
//
// Auto-renew decides whether a domain is kept or lost, and turning it on lets Cloudflare charge the account's
// payment method: that is ownership of the domain, the same footing as adding or deleting a zone, so it needs
// `zone:manage` (Owner and Admin; not Operator). Reading needs `asset:read` on the account.
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;

/** The `:domain` path parameter, checked before Cloudflare sees it. */
function domainParam(value: string | undefined): string {
  const parsed = RegistrarDomainSchema.safeParse(value ?? '');
  if (!parsed.success) throw new ApiError(400, 'Enter a domain name such as example.com');
  return parsed.data;
}

export const registrarRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json({ registrations: await listRegistrations(await accountFromRequest(c)) }))

  .get('/domains/:domain', async (c) => {
    const domain = domainParam(c.req.param('domain'));
    return c.json({ registration: await getRegistration(await accountFromRequest(c), domain) });
  })

  .patch('/domains/:domain', jsonBody(UpdateRegistrationSchema), async (c) => {
    const domain = domainParam(c.req.param('domain'));
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await setAutoRenew(ctx, actorFrom(c), domain, c.req.valid('json').autoRenew));
  })

  .get('/domains/:domain/update-status', async (c) => {
    const domain = domainParam(c.req.param('domain'));
    return c.json(await getUpdateStatus(await accountFromRequest(c), domain));
  });
