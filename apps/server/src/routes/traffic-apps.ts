import {
  CreateWaitingRoomSchema, SpectrumAppSchema, UpdateWaitingRoomRuleSchema, UpdateWaitingRoomSchema, UpdateWaitingRoomSettingsSchema, WaitingRoomEventSchema,
  WaitingRoomPreviewSchema, WaitingRoomRuleSchema, ZarazDiffQuerySchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { assertPathSegment } from '../services/dev-platform';
import { createSpectrumApp, deleteSpectrumApp, getSpectrumOverview, updateSpectrumApp } from '../services/spectrum';
import {
  createEvent, createRoom, createRule, deleteEvent, deleteRoom, deleteRule, getRoomDetail, getWaitingRoomsOverview, previewWaitingRoomPage, setWaitingRoomSettings,
  updateEvent, updateRoom, updateRule,
} from '../services/waiting-room';
import { getZarazDiff, getZarazOverview } from '../services/zaraz';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Zone traffic products: Waiting Room, Spectrum and Zaraz
//
// Waiting Room — `/api/zones/:zoneId/waiting-rooms`
//   GET                                   { available, rooms (with live status), settings }
//   POST   /rooms                         { room }
//   PATCH  /rooms/:roomId                 { room }        any subset; `{ suspended }` suspends or resumes
//   DELETE /rooms/:roomId
//   GET    /rooms/:roomId/detail          { events, rules }
//   POST   /rooms/:roomId/events          { event }
//   PUT    /rooms/:roomId/events/:eventId { event }
//   DELETE /rooms/:roomId/events/:eventId
//   POST   /rooms/:roomId/rules           { rules }       every rule, in order
//   PATCH  /rooms/:roomId/rules/:ruleId   { rules }       { description?, expression?, enabled?, position? }
//   DELETE /rooms/:roomId/rules/:ruleId   { rules }
//   PATCH  /settings                      { settings }    { searchEngineCrawlerBypass }
//   POST   /preview                       { previewUrl }  renders custom page HTML; nothing is saved
//
// Spectrum — `/api/zones/:zoneId/spectrum`
//   GET                                   { available, apps, presets }
//   POST   /apps                          { app }
//   PUT    /apps/:appId                   { app }
//   DELETE /apps/:appId
//
// Zaraz (read-only) — `/api/zones/:zoneId/zaraz`
//   GET                                   { configured, workflow, config, history, historyTruncated }
//   GET    /diff?from&to                  { from, to, changes }
//
// Writes need `zone:manage` (Owner and Admin). Both products decide whether visitors reach the zone at all rather than
// how one request is handled: a waiting room can hold back or reject all traffic of a host (queue-all, the reject
// method, an event), and a Spectrum app opens new ports to an origin under a new DNS name of the zone and is billed
// per gigabyte. That is the weight of the zone's lifecycle and plan changes, which already need `zone:manage`, not of
// a single rule (`rulesets:write`) or a performance switch (`tweaks:write`) that Operators hold. Reads, the custom
// page preview (nothing is saved) and Zaraz need `asset:read`.
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;
const roomId = (value: string | undefined) => assertPathSegment('roomId', value);
const eventId = (value: string | undefined) => assertPathSegment('eventId', value);
const ruleId = (value: string | undefined) => assertPathSegment('ruleId', value);
const appId = (value: string | undefined) => assertPathSegment('appId', value);

export const waitingRoomRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getWaitingRoomsOverview(await zoneFromRequest(c))))

  .post('/rooms', jsonBody(CreateWaitingRoomSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ room: await createRoom(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .patch('/rooms/:roomId', jsonBody(UpdateWaitingRoomSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ room: await updateRoom(ctx, actorFrom(c), roomId(c.req.param('roomId')), c.req.valid('json')) });
  })

  .delete('/rooms/:roomId', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteRoom(ctx, actorFrom(c), roomId(c.req.param('roomId')));
    return c.body(null, 204);
  })

  .get('/rooms/:roomId/detail', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getRoomDetail(ctx, roomId(c.req.param('roomId'))));
  })

  .post('/rooms/:roomId/events', jsonBody(WaitingRoomEventSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ event: await createEvent(ctx, actorFrom(c), roomId(c.req.param('roomId')), c.req.valid('json')) }, 201);
  })

  .put('/rooms/:roomId/events/:eventId', jsonBody(WaitingRoomEventSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ event: await updateEvent(ctx, actorFrom(c), roomId(c.req.param('roomId')), eventId(c.req.param('eventId')), c.req.valid('json')) });
  })

  .delete('/rooms/:roomId/events/:eventId', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteEvent(ctx, actorFrom(c), roomId(c.req.param('roomId')), eventId(c.req.param('eventId')));
    return c.body(null, 204);
  })

  .post('/rooms/:roomId/rules', jsonBody(WaitingRoomRuleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ rules: await createRule(ctx, actorFrom(c), roomId(c.req.param('roomId')), c.req.valid('json')) }, 201);
  })

  .patch('/rooms/:roomId/rules/:ruleId', jsonBody(UpdateWaitingRoomRuleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ rules: await updateRule(ctx, actorFrom(c), roomId(c.req.param('roomId')), ruleId(c.req.param('ruleId')), c.req.valid('json')) });
  })

  .delete('/rooms/:roomId/rules/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ rules: await deleteRule(ctx, actorFrom(c), roomId(c.req.param('roomId')), ruleId(c.req.param('ruleId'))) });
  })

  .patch('/settings', jsonBody(UpdateWaitingRoomSettingsSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ settings: await setWaitingRoomSettings(ctx, actorFrom(c), c.req.valid('json').searchEngineCrawlerBypass) });
  })

  .post('/preview', jsonBody(WaitingRoomPreviewSchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await previewWaitingRoomPage(ctx, c.req.valid('json').customHtml));
  });

export const spectrumRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getSpectrumOverview(await zoneFromRequest(c))))

  .post('/apps', jsonBody(SpectrumAppSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ app: await createSpectrumApp(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/apps/:appId', jsonBody(SpectrumAppSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    return c.json({ app: await updateSpectrumApp(ctx, actorFrom(c), appId(c.req.param('appId')), c.req.valid('json')) });
  })

  .delete('/apps/:appId', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    await deleteSpectrumApp(ctx, actorFrom(c), appId(c.req.param('appId')));
    return c.body(null, 204);
  });

export const zarazRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await getZarazOverview(await zoneFromRequest(c))))

  .get('/diff', queryParams(ZarazDiffQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { from, to } = c.req.valid('query');
    return c.json(await getZarazDiff(ctx, from, to));
  });
