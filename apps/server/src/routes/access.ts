import {
  AccessGroupSchema, AccessPolicySchema, CreateAccessAppSchema, CreateAccessIdpSchema, CreateAccessServiceTokenSchema, RotateAccessServiceTokenSchema,
  SetAccessAppPoliciesSchema, UpdateAccessAppSchema, UpdateAccessIdpSchema, UpdateAccessOrganizationSchema, UpdateAccessServiceTokenSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  createApp, createGroup, createIdp, createPolicy, createServiceToken, deleteApp, deleteGroup, deleteIdp, deletePolicy, deleteServiceToken,
  getOverview, listApps, listGroups, listIdps, listPolicies, listServiceTokens, refreshServiceToken, rotateServiceToken, setAppPolicies,
  updateApp, updateGroup, updateIdp, updateOrganization, updatePolicy, updateServiceToken,
} from '../services/access';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare Zero Trust Access — `/api/accounts/:accountId/access`
//
//   GET                                   { available, organization } | { available: false, reason, message }
//   PUT    /organization                  { organization }               login page name and colors
//   GET    /apps                          { apps }
//   POST   /apps                          { app }                        self_hosted, bookmark
//   PUT    /apps/:appId                   { app }                        self_hosted, bookmark, saas (SAML / OIDC kept)
//   PUT    /apps/:appId/policies          { app }                        { policies: [id, …] } in precedence order
//   DELETE /apps/:appId
//   GET    /policies                      { policies }                   reusable policies
//   POST   /policies                      { policy }
//   PUT    /policies/:policyId            { policy }
//   DELETE /policies/:policyId
//   GET    /groups                        { groups }
//   POST   /groups                        { group }
//   PUT    /groups/:groupId               { group }
//   DELETE /groups/:groupId
//   GET    /service-tokens                { tokens }                     never with client secrets
//   POST   /service-tokens                { token, clientSecret }        the secret is shown once
//   PUT    /service-tokens/:tokenId       { token }
//   POST   /service-tokens/:tokenId/refresh  { token }                   extends the expiry
//   POST   /service-tokens/:tokenId/rotate   { token, clientSecret }     { graceHours }; the new secret is shown once
//   DELETE /service-tokens/:tokenId
//   GET    /identity-providers            { identityProviders }          never with client secrets
//   POST   /identity-providers            { identityProvider }
//   PUT    /identity-providers/:idpId     { identityProvider }           client secret: write-only, empty keeps it
//   DELETE /identity-providers/:idpId
//
// Access decides who reaches an account's internal applications, the same kind of decision as who may sign in to
// the Cloudflare account (Members), so every write needs `zone:manage` (Owner and Admin, not Operator). An
// Operator's `rulesets:write` filters traffic to public sites; it should not be able to open an internal app to
// everyone, mint a service token for a machine or swap the login provider. Reading needs `asset:read` on the
// account; secrets (service token client secrets, identity provider client secrets) are never part of a read.
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const seg = (name: string, value: string | undefined) => assertPathSegment(name, value);

export const accessRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getOverview(await accountFromRequest(c))))

  .put('/organization', jsonBody(UpdateAccessOrganizationSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ organization: await updateOrganization(ctx, actorFrom(c), c.req.valid('json')) });
  })

  // Applications
  .get('/apps', async (c) => c.json({ apps: await listApps(await accountFromRequest(c)) }))

  .post('/apps', jsonBody(CreateAccessAppSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ app: await createApp(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/apps/:appId', jsonBody(UpdateAccessAppSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ app: await updateApp(ctx, actorFrom(c), seg('appId', c.req.param('appId')), c.req.valid('json')) });
  })

  .put('/apps/:appId/policies', jsonBody(SetAccessAppPoliciesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ app: await setAppPolicies(ctx, actorFrom(c), seg('appId', c.req.param('appId')), c.req.valid('json').policies) });
  })

  .delete('/apps/:appId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteApp(ctx, actorFrom(c), seg('appId', c.req.param('appId')));
    return c.body(null, 204);
  })

  // Reusable policies
  .get('/policies', async (c) => c.json({ policies: await listPolicies(await accountFromRequest(c)) }))

  .post('/policies', jsonBody(AccessPolicySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ policy: await createPolicy(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/policies/:policyId', jsonBody(AccessPolicySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ policy: await updatePolicy(ctx, actorFrom(c), seg('policyId', c.req.param('policyId')), c.req.valid('json')) });
  })

  .delete('/policies/:policyId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deletePolicy(ctx, actorFrom(c), seg('policyId', c.req.param('policyId')));
    return c.body(null, 204);
  })

  // Access groups
  .get('/groups', async (c) => c.json({ groups: await listGroups(await accountFromRequest(c)) }))

  .post('/groups', jsonBody(AccessGroupSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ group: await createGroup(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/groups/:groupId', jsonBody(AccessGroupSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ group: await updateGroup(ctx, actorFrom(c), seg('groupId', c.req.param('groupId')), c.req.valid('json')) });
  })

  .delete('/groups/:groupId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteGroup(ctx, actorFrom(c), seg('groupId', c.req.param('groupId')));
    return c.body(null, 204);
  })

  // Service tokens
  .get('/service-tokens', async (c) => c.json({ tokens: await listServiceTokens(await accountFromRequest(c)) }))

  .post('/service-tokens', jsonBody(CreateAccessServiceTokenSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createServiceToken(ctx, actorFrom(c), c.req.valid('json')), 201, NO_STORE);
  })

  .put('/service-tokens/:tokenId', jsonBody(UpdateAccessServiceTokenSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ token: await updateServiceToken(ctx, actorFrom(c), seg('tokenId', c.req.param('tokenId')), c.req.valid('json')) });
  })

  .post('/service-tokens/:tokenId/refresh', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ token: await refreshServiceToken(ctx, actorFrom(c), seg('tokenId', c.req.param('tokenId'))) });
  })

  .post('/service-tokens/:tokenId/rotate', jsonBody(RotateAccessServiceTokenSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const result = await rotateServiceToken(ctx, actorFrom(c), seg('tokenId', c.req.param('tokenId')), c.req.valid('json').graceHours);
    return c.json(result, 200, NO_STORE);
  })

  .delete('/service-tokens/:tokenId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteServiceToken(ctx, actorFrom(c), seg('tokenId', c.req.param('tokenId')));
    return c.body(null, 204);
  })

  // Identity providers
  .get('/identity-providers', async (c) => c.json({ identityProviders: await listIdps(await accountFromRequest(c)) }))

  .post('/identity-providers', jsonBody(CreateAccessIdpSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ identityProvider: await createIdp(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/identity-providers/:idpId', jsonBody(UpdateAccessIdpSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ identityProvider: await updateIdp(ctx, actorFrom(c), seg('idpId', c.req.param('idpId')), c.req.valid('json')) });
  })

  .delete('/identity-providers/:idpId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteIdp(ctx, actorFrom(c), seg('idpId', c.req.param('idpId')));
    return c.body(null, 204);
  });
