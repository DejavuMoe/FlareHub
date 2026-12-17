import type {
  CreateWaitingRoomInput, UpdateWaitingRoomInput, UpdateWaitingRoomRuleInput, WaitingRoom, WaitingRoomDetail, WaitingRoomEvent, WaitingRoomEventInput,
  WaitingRoomRule, WaitingRoomRuleInput, WaitingRoomsOverview, WaitingRoomStatus, WaitingRoomView,
} from '@flarehub/shared';
import {
  CreateWaitingRoomSchema, UpdateWaitingRoomRuleSchema, UpdateWaitingRoomSchema, WAITING_ROOM_LANGUAGES, WAITING_ROOM_QUEUEING_METHODS,
  WAITING_ROOM_SAMESITE, WAITING_ROOM_SECURE, WAITING_ROOM_STATUS_CODES, WAITING_ROOM_STATUSES, WAITING_ROOM_TURNSTILE_ACTIONS,
  WAITING_ROOM_TURNSTILE_MODES, WaitingRoomEventSchema, WaitingRoomRuleSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite } from './dev-platform';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Waiting Room (`/zones/{zone_id}/waiting_rooms`): rooms with their live status, their scheduled events and bypass
 * rules, and the zone-wide setting that lets verified search engine crawlers past every room. A zone Cloudflare does
 * not entitle to Waiting Room is answered with `available: false` and Cloudflare's reason instead of an error.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const int = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const intOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const raws = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : []);
function oneOf<T extends string | number>(values: readonly T[], value: unknown, fallback: T): T {
  return (values as readonly unknown[]).includes(value) ? (value as T) : fallback;
}
function oneOfOrNull<T extends string>(values: readonly T[], value: unknown): T | null {
  return (values as readonly unknown[]).includes(value) ? (value as T) : null;
}

/** Cloudflare refuses Waiting Room on a zone without the entitlement (or a token without access) with a 403. */
const notEntitled = (err: unknown) => err instanceof CloudflareApiError && (err.status === 403 || err.status === 402);

// =======================================================================================
// Serializers
// =======================================================================================

export function serializeRoom(raw: unknown): WaitingRoom | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  const cookie = (r.cookie_attributes && typeof r.cookie_attributes === 'object' ? r.cookie_attributes : {}) as Raw;
  return {
    id,
    name: str(r.name) ?? id,
    description: text(r.description),
    host: text(r.host),
    path: str(r.path) ?? '/',
    additionalRoutes: raws(r.additional_routes).map((route) => ({ host: text(route.host), path: str(route.path) ?? '/' })),
    newUsersPerMinute: int(r.new_users_per_minute, 0),
    totalActiveUsers: int(r.total_active_users, 0),
    sessionDuration: int(r.session_duration, 5),
    queueingMethod: oneOf(WAITING_ROOM_QUEUEING_METHODS, r.queueing_method, 'fifo'),
    queueingStatusCode: oneOf(WAITING_ROOM_STATUS_CODES, r.queueing_status_code, 200),
    queueAll: r.queue_all === true,
    suspended: r.suspended === true,
    cookieSuffix: text(r.cookie_suffix),
    cookieSameSite: oneOf(WAITING_ROOM_SAMESITE, cookie.samesite, 'auto'),
    cookieSecure: oneOf(WAITING_ROOM_SECURE, cookie.secure, 'auto'),
    defaultTemplateLanguage: oneOf(WAITING_ROOM_LANGUAGES, r.default_template_language, 'en-US'),
    customPageHtml: text(r.custom_page_html),
    jsonResponseEnabled: r.json_response_enabled === true,
    disableSessionRenewal: r.disable_session_renewal === true,
    turnstileMode: oneOf(WAITING_ROOM_TURNSTILE_MODES, r.turnstile_mode, 'invisible'),
    turnstileAction: oneOf(WAITING_ROOM_TURNSTILE_ACTIONS, r.turnstile_action, 'log'),
    nextEventStartTime: str(r.next_event_start_time),
    nextEventPrequeueStartTime: str(r.next_event_prequeue_start_time),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

export function serializeStatus(raw: unknown): WaitingRoomStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  return {
    status: oneOf(WAITING_ROOM_STATUSES, r.status, 'not_queueing'),
    queuedUsers: int(r.estimated_queued_users, 0),
    activeUsers: int(r.estimated_total_active_users, 0),
    maxWaitMinutes: int(r.max_estimated_time_minutes, 0),
    eventId: str(r.event_id),
  };
}

export function serializeEvent(raw: unknown): WaitingRoomEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    name: str(r.name) ?? id,
    description: text(r.description),
    eventStartTime: text(r.event_start_time),
    eventEndTime: text(r.event_end_time),
    prequeueStartTime: str(r.prequeue_start_time),
    shuffleAtEventStart: r.shuffle_at_event_start === true,
    suspended: r.suspended === true,
    newUsersPerMinute: intOrNull(r.new_users_per_minute),
    totalActiveUsers: intOrNull(r.total_active_users),
    sessionDuration: intOrNull(r.session_duration),
    queueingMethod: oneOfOrNull(WAITING_ROOM_QUEUEING_METHODS, r.queueing_method),
    disableSessionRenewal: typeof r.disable_session_renewal === 'boolean' ? r.disable_session_renewal : null,
    turnstileMode: oneOfOrNull(WAITING_ROOM_TURNSTILE_MODES, r.turnstile_mode),
    turnstileAction: oneOfOrNull(WAITING_ROOM_TURNSTILE_ACTIONS, r.turnstile_action),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

export function serializeRule(raw: unknown): WaitingRoomRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  return { id, description: text(r.description), expression: text(r.expression), enabled: r.enabled !== false, lastUpdated: str(r.last_updated) };
}

const rules = (value: unknown) => raws(value).map(serializeRule).filter((rule): rule is WaitingRoomRule => rule !== null);

// =======================================================================================
// Paths
// =======================================================================================

const roomsPath = (ctx: ZoneContext, suffix = '') => `/zones/${ctx.zone.cfZoneId}/waiting_rooms${suffix}`;
const roomPath = (ctx: ZoneContext, roomId: string, suffix = '') => roomsPath(ctx, `/${encodeURIComponent(roomId)}${suffix}`);
const scope = (ctx: ZoneContext) => `zone:${ctx.zone.cfZoneId}`;
const audit = (ctx: ZoneContext, actor: Actor, action: string, summary: string) =>
  ({ actor, action: `waiting_room.${action}`, targetScope: scope(ctx), summary, secret: ctx.auth.secret });

// =======================================================================================
// Rooms
// =======================================================================================

async function listRooms(ctx: ZoneContext): Promise<WaitingRoom[]> {
  const items = await cfFetchAll<unknown>(ctx.auth, roomsPath(ctx), { priority: ctx.priority, perPage: 50, maxPages: 10 });
  return items.map(serializeRoom).filter((room): room is WaitingRoom => room !== null);
}

async function readStatus(ctx: ZoneContext, roomId: string): Promise<WaitingRoomStatus | null> {
  const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, '/status'), { priority: ctx.priority });
  return serializeStatus(res.result);
}

export async function getWaitingRoomsOverview(ctx: ZoneContext): Promise<WaitingRoomsOverview> {
  let rooms: WaitingRoom[];
  try {
    rooms = await listRooms(ctx);
  } catch (err) {
    if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
  const [statuses, settings] = await Promise.all([
    Promise.allSettled(rooms.map((room) => readStatus(ctx, room.id))),
    cfFetch<Raw>(ctx.auth, roomsPath(ctx, '/settings'), { priority: ctx.priority }).then((res) => res.result).catch(() => null),
  ]);
  const views: WaitingRoomView[] = rooms.map((room, index) => {
    const status = statuses[index]!;
    return { ...room, status: status.status === 'fulfilled' ? status.value : null };
  });
  return { available: true, rooms: views, settings: { searchEngineCrawlerBypass: settings?.search_engine_crawler_bypass === true } };
}

async function readRoom(ctx: ZoneContext, roomId: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId), { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Waiting room not found');
    throw err;
  }
  throw new ApiError(404, 'Waiting room not found');
}

async function getRoom(ctx: ZoneContext, roomId: string): Promise<WaitingRoom> {
  const room = serializeRoom(await readRoom(ctx, roomId));
  if (!room) throw new ApiError(404, 'Waiting room not found');
  return room;
}

type RoomInput = ReturnType<typeof CreateWaitingRoomSchema.parse>;

function roomBody(room: RoomInput) {
  return {
    name: room.name,
    description: room.description,
    host: room.host,
    path: room.path,
    additional_routes: room.additionalRoutes,
    new_users_per_minute: room.newUsersPerMinute,
    total_active_users: room.totalActiveUsers,
    session_duration: room.sessionDuration,
    queueing_method: room.queueingMethod,
    queueing_status_code: room.queueingStatusCode,
    queue_all: room.queueAll,
    suspended: room.suspended,
    cookie_suffix: room.cookieSuffix,
    cookie_attributes: { samesite: room.cookieSameSite, secure: room.cookieSecure },
    default_template_language: room.defaultTemplateLanguage,
    custom_page_html: room.customPageHtml,
    json_response_enabled: room.jsonResponseEnabled,
    disable_session_renewal: room.disableSessionRenewal,
    turnstile_mode: room.turnstileMode,
    turnstile_action: room.turnstileAction,
  };
}

const route = (room: { host: string; path: string }) => `${room.host}${room.path}`;
const limits = (room: { newUsersPerMinute: number; totalActiveUsers: number }) => `${room.newUsersPerMinute}/min, ${room.totalActiveUsers} active`;

export async function createRoom(ctx: ZoneContext, actor: Actor, input: CreateWaitingRoomInput): Promise<WaitingRoomView> {
  const room = CreateWaitingRoomSchema.parse(input);
  return auditedWrite(audit(ctx, actor, 'create', `Created waiting room ${room.name} on ${route(room)} (${limits(room)})`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomsPath(ctx), { priority: ctx.priority, method: 'POST', body: roomBody(room) });
    const created = serializeRoom(res.result);
    if (!created) throw new ApiError(502, 'Cloudflare did not return the new waiting room');
    return { ...created, status: null };
  });
}

/** What a change does, in words, for the audit log. */
function describeChange(current: WaitingRoom, next: RoomInput): string {
  const keys = Object.keys(next) as Array<keyof RoomInput>;
  const changed = keys.filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key as keyof WaitingRoom]));
  if (changed.length === 1 && changed[0] === 'suspended') return next.suspended ? 'suspended' : 'resumed';
  const parts = changed.map((key) => {
    if (key === 'customPageHtml') return next.customPageHtml ? 'custom page HTML updated' : 'custom page removed';
    if (key === 'newUsersPerMinute' || key === 'totalActiveUsers') return `${key} ${next[key]}`;
    if (key === 'additionalRoutes') return `${next.additionalRoutes.length} additional route(s)`;
    if (typeof next[key] === 'boolean' || typeof next[key] === 'number' || (typeof next[key] === 'string' && String(next[key]).length <= 80)) return `${key} ${next[key]}`;
    return `${key} changed`;
  });
  return parts.join('; ') || 'no visible change';
}

/** The change is laid over the room as it is now and sent whole (PUT), so a field left out keeps its value. */
export async function updateRoom(ctx: ZoneContext, actor: Actor, roomId: string, input: UpdateWaitingRoomInput): Promise<WaitingRoomView> {
  const change = UpdateWaitingRoomSchema.parse(input);
  const raw = await readRoom(ctx, roomId);
  const current = serializeRoom(raw);
  if (!current) throw new ApiError(404, 'Waiting room not found');
  const { id: _id, nextEventStartTime: _a, nextEventPrequeueStartTime: _b, createdOn: _c, modifiedOn: _d, ...fields } = current;
  const next: RoomInput = { ...fields, ...change };
  // Fields FlareHub does not edit (origin commands …) go back as Cloudflare has them.
  const body = { ...(Array.isArray(raw.enabled_origin_commands) ? { enabled_origin_commands: raw.enabled_origin_commands } : {}), ...roomBody(next) };
  return auditedWrite(audit(ctx, actor, 'update', `Waiting room ${current.name}: ${describeChange(current, next)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId), { priority: ctx.priority, method: 'PUT', body });
    const room = serializeRoom(res.result) ?? { ...current, ...next };
    return { ...room, status: await readStatus(ctx, roomId).catch(() => null) };
  });
}

export async function deleteRoom(ctx: ZoneContext, actor: Actor, roomId: string): Promise<void> {
  const current = await getRoom(ctx, roomId);
  await auditedWrite(audit(ctx, actor, 'delete', `Deleted waiting room ${current.name} (${route(current)})`), () =>
    cfFetch(ctx.auth, roomPath(ctx, roomId), { priority: ctx.priority, method: 'DELETE' }));
}

export async function getRoomDetail(ctx: ZoneContext, roomId: string): Promise<WaitingRoomDetail> {
  await getRoom(ctx, roomId);
  const [events, ruleList] = await Promise.all([
    cfFetchAll<unknown>(ctx.auth, roomPath(ctx, roomId, '/events'), { priority: ctx.priority, perPage: 50, maxPages: 10 }),
    cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, '/rules'), { priority: ctx.priority }),
  ]);
  return {
    events: events.map(serializeEvent).filter((event): event is WaitingRoomEvent => event !== null)
      .sort((a, b) => a.eventStartTime.localeCompare(b.eventStartTime)),
    rules: rules(ruleList.result),
  };
}

export async function setWaitingRoomSettings(ctx: ZoneContext, actor: Actor, searchEngineCrawlerBypass: boolean) {
  return auditedWrite(
    audit(ctx, actor, 'settings', `Search engine crawlers ${searchEngineCrawlerBypass ? 'bypass' : 'no longer bypass'} the zone's waiting rooms`),
    async () => {
      const res = await cfFetch<Raw>(ctx.auth, roomsPath(ctx, '/settings'), { priority: ctx.priority, method: 'PATCH', body: { search_engine_crawler_bypass: searchEngineCrawlerBypass } });
      return { searchEngineCrawlerBypass: res.result?.search_engine_crawler_bypass === true };
    },
  );
}

/** A temporary URL that renders the HTML as Cloudflare would; nothing is saved. */
export async function previewWaitingRoomPage(ctx: ZoneContext, customHtml: string): Promise<{ previewUrl: string }> {
  const res = await cfFetch<Raw>(ctx.auth, roomsPath(ctx, '/preview'), { priority: ctx.priority, method: 'POST', body: { custom_html: customHtml } });
  const previewUrl = str(res.result?.preview_url);
  if (!previewUrl) throw new ApiError(502, 'Cloudflare did not return a preview URL');
  return { previewUrl };
}

// =======================================================================================
// Events
// =======================================================================================

type EventInput = ReturnType<typeof WaitingRoomEventSchema.parse>;

function eventBody(event: EventInput) {
  return {
    name: event.name,
    description: event.description,
    event_start_time: event.eventStartTime,
    event_end_time: event.eventEndTime,
    prequeue_start_time: event.prequeueStartTime,
    shuffle_at_event_start: event.shuffleAtEventStart,
    suspended: event.suspended,
    new_users_per_minute: event.newUsersPerMinute,
    total_active_users: event.totalActiveUsers,
    session_duration: event.sessionDuration,
    queueing_method: event.queueingMethod,
    disable_session_renewal: event.disableSessionRenewal,
    turnstile_mode: event.turnstileMode,
    turnstile_action: event.turnstileAction,
  };
}

const eventWindow = (event: EventInput) => `${event.eventStartTime} to ${event.eventEndTime}`;

export async function createEvent(ctx: ZoneContext, actor: Actor, roomId: string, input: WaitingRoomEventInput): Promise<WaitingRoomEvent> {
  const event = WaitingRoomEventSchema.parse(input);
  const room = await getRoom(ctx, roomId);
  return auditedWrite(audit(ctx, actor, 'event.create', `Scheduled event ${event.name} in waiting room ${room.name}, ${eventWindow(event)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, '/events'), { priority: ctx.priority, method: 'POST', body: eventBody(event) });
    const created = serializeEvent(res.result);
    if (!created) throw new ApiError(502, 'Cloudflare did not return the new event');
    return created;
  });
}

async function readEvent(ctx: ZoneContext, roomId: string, eventId: string): Promise<WaitingRoomEvent> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, `/events/${encodeURIComponent(eventId)}`), { priority: ctx.priority });
    const event = serializeEvent(res.result);
    if (event) return event;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Event not found');
}

export async function updateEvent(ctx: ZoneContext, actor: Actor, roomId: string, eventId: string, input: WaitingRoomEventInput): Promise<WaitingRoomEvent> {
  const event = WaitingRoomEventSchema.parse(input);
  const room = await getRoom(ctx, roomId);
  const current = await readEvent(ctx, roomId, eventId);
  const what = current.suspended !== event.suspended && current.eventStartTime === event.eventStartTime && current.eventEndTime === event.eventEndTime
    ? (event.suspended ? 'suspended' : 'resumed') : eventWindow(event);
  return auditedWrite(audit(ctx, actor, 'event.update', `Event ${current.name} of waiting room ${room.name}: ${what}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, `/events/${encodeURIComponent(eventId)}`), { priority: ctx.priority, method: 'PUT', body: eventBody(event) });
    return serializeEvent(res.result) ?? { ...current, ...event };
  });
}

export async function deleteEvent(ctx: ZoneContext, actor: Actor, roomId: string, eventId: string): Promise<void> {
  const room = await getRoom(ctx, roomId);
  const current = await readEvent(ctx, roomId, eventId);
  await auditedWrite(audit(ctx, actor, 'event.delete', `Deleted event ${current.name} of waiting room ${room.name}`), () =>
    cfFetch(ctx.auth, roomPath(ctx, roomId, `/events/${encodeURIComponent(eventId)}`), { priority: ctx.priority, method: 'DELETE' }));
}

// =======================================================================================
// Bypass rules
// =======================================================================================

const ACTION = 'bypass_waiting_room';

async function listRules(ctx: ZoneContext, roomId: string): Promise<WaitingRoomRule[]> {
  return rules((await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, '/rules'), { priority: ctx.priority })).result);
}

/** Every rule of the room, in order, after the change. */
export async function createRule(ctx: ZoneContext, actor: Actor, roomId: string, input: WaitingRoomRuleInput): Promise<WaitingRoomRule[]> {
  const rule = WaitingRoomRuleSchema.parse(input);
  const room = await getRoom(ctx, roomId);
  return auditedWrite(audit(ctx, actor, 'rule.create', `Added bypass rule "${rule.description || rule.expression.slice(0, 80)}" to waiting room ${room.name}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, '/rules'), {
      priority: ctx.priority, method: 'POST', body: { action: ACTION, expression: rule.expression, description: rule.description, enabled: rule.enabled },
    });
    return rules(res.result);
  });
}

export async function updateRule(ctx: ZoneContext, actor: Actor, roomId: string, ruleId: string, input: UpdateWaitingRoomRuleInput): Promise<WaitingRoomRule[]> {
  const change = UpdateWaitingRoomRuleSchema.parse(input);
  const room = await getRoom(ctx, roomId);
  const all = await listRules(ctx, roomId);
  const current = all.find((rule) => rule.id === ruleId);
  if (!current) throw new ApiError(404, 'Bypass rule not found');
  const next = { ...current, ...change };
  const label = next.description || next.expression.slice(0, 80);
  const what = [
    change.enabled !== undefined && change.enabled !== current.enabled && (change.enabled ? 'enabled' : 'disabled'),
    change.expression !== undefined && change.expression !== current.expression && 'expression changed',
    change.description !== undefined && change.description !== current.description && 'description changed',
    change.position !== undefined && `moved to position ${change.position}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(audit(ctx, actor, 'rule.update', `Bypass rule "${label}" of waiting room ${room.name}: ${what}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, `/rules/${encodeURIComponent(ruleId)}`), {
      priority: ctx.priority, method: 'PATCH',
      body: {
        action: ACTION, expression: next.expression, description: next.description, enabled: next.enabled,
        ...(change.position !== undefined ? { position: { index: change.position } } : {}),
      },
    });
    return rules(res.result);
  });
}

export async function deleteRule(ctx: ZoneContext, actor: Actor, roomId: string, ruleId: string): Promise<WaitingRoomRule[]> {
  const room = await getRoom(ctx, roomId);
  const current = (await listRules(ctx, roomId)).find((rule) => rule.id === ruleId);
  if (!current) throw new ApiError(404, 'Bypass rule not found');
  return auditedWrite(audit(ctx, actor, 'rule.delete', `Deleted bypass rule "${current.description || current.expression.slice(0, 80)}" of waiting room ${room.name}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, roomPath(ctx, roomId, `/rules/${encodeURIComponent(ruleId)}`), { priority: ctx.priority, method: 'DELETE' });
    return rules(res.result);
  });
}
