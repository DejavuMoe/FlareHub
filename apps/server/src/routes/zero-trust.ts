import { DeviceIdsSchema, DeviceListQuerySchema, UpdateDeviceProfileSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  getDevice, getDeviceProfile, getEnrollment, getOrganization, listDevices, revokeDevices, unrevokeDevices, updateDeviceProfile,
} from '../services/zero-trust';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Zero Trust devices — `/api/accounts/:accountId/zero-trust`
//
//   GET                       { organization }          whether Zero Trust is set up (devices need it)
//   GET    /devices           { devices, cursor, totalCount }   ?search&status&sort&order&cursor&perPage
//   GET    /devices/:deviceId { device, registrations }
//   POST   /devices/revoke    { revoked, failed }        { deviceIds }   WARP on them disconnects
//   POST   /devices/unrevoke  { unrevoked, failed }      { deviceIds }
//   GET    /enrollment        { enrollment }             who may enroll a device (read only)
//   GET    /device-profile    { profile }                the default device settings profile
//   PATCH  /device-profile    { profile }                its main toggles
//
// Revoking a device cuts its user off the organization's private network, and the device profile decides what
// every user may do with WARP: both are account administration, like deciding who is a member of the account,
// so they need `zone:manage` (grantable on one account; operators and viewers do not hold it). Reads need
// `asset:read`. Virtual networks are not here: they hold private network routes and live with the tunnels
// (`routes/network.ts`), written with the same capability as tunnels and their routes (`dns:write`).
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;
const deviceId = (value: string | undefined) => assertPathSegment('deviceId', value);

export const zeroTrustRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json({ organization: await getOrganization(await accountFromRequest(c)) }))

  .get('/devices', queryParams(DeviceListQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listDevices(ctx, c.req.valid('query')));
  })

  .post('/devices/revoke', jsonBody(DeviceIdsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await revokeDevices(ctx, actorFrom(c), c.req.valid('json').deviceIds));
  })

  .post('/devices/unrevoke', jsonBody(DeviceIdsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await unrevokeDevices(ctx, actorFrom(c), c.req.valid('json').deviceIds));
  })

  .get('/devices/:deviceId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getDevice(ctx, deviceId(c.req.param('deviceId'))));
  })

  .get('/enrollment', async (c) => c.json({ enrollment: await getEnrollment(await accountFromRequest(c)) }))

  .get('/device-profile', async (c) => c.json({ profile: await getDeviceProfile(await accountFromRequest(c)) }))

  .patch('/device-profile', jsonBody(UpdateDeviceProfileSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ profile: await updateDeviceProfile(ctx, actorFrom(c), c.req.valid('json')) });
  });
