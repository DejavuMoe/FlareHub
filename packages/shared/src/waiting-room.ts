import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { FORMATS, keyed, pattern } from './validation';

/**
 * Waiting Room (`/zones/{zone_id}/waiting_rooms`): a queue in front of a host and path that lets visitors in at the
 * pace the origin can take. Scheduled events override a room's limits for a while; bypass rules let matching
 * requests skip the queue.
 */

export const WAITING_ROOM_QUEUEING_METHODS = ['fifo', 'random', 'passthrough', 'reject'] as const;
export type WaitingRoomQueueingMethod = (typeof WAITING_ROOM_QUEUEING_METHODS)[number];

export const WAITING_ROOM_STATUS_CODES = [200, 202, 429] as const;
export type WaitingRoomStatusCode = (typeof WAITING_ROOM_STATUS_CODES)[number];

export const WAITING_ROOM_TURNSTILE_MODES = ['off', 'invisible', 'visible_non_interactive', 'visible_managed'] as const;
export type WaitingRoomTurnstileMode = (typeof WAITING_ROOM_TURNSTILE_MODES)[number];

export const WAITING_ROOM_TURNSTILE_ACTIONS = ['log', 'infinite_queue'] as const;
export type WaitingRoomTurnstileAction = (typeof WAITING_ROOM_TURNSTILE_ACTIONS)[number];

export const WAITING_ROOM_SAMESITE = ['auto', 'lax', 'none', 'strict'] as const;
export const WAITING_ROOM_SECURE = ['auto', 'always', 'never'] as const;

/** Languages of Cloudflare's default waiting room page. */
export const WAITING_ROOM_LANGUAGES = [
  'en-US', 'es-ES', 'de-DE', 'fr-FR', 'it-IT', 'ja-JP', 'ko-KR', 'pt-BR', 'zh-CN', 'zh-TW', 'nl-NL', 'pl-PL', 'id-ID', 'tr-TR', 'ar-EG',
  'ru-RU', 'fa-IR', 'bg-BG', 'hr-HR', 'cs-CZ', 'da-DK', 'fi-FI', 'lt-LT', 'lv-LV', 'ms-MY', 'nb-NO', 'ro-RO', 'el-GR', 'he-IL', 'hi-IN',
  'hu-HU', 'sr-BA', 'sk-SK', 'sl-SI', 'sv-SE', 'tl-PH', 'th-TH', 'uk-UA', 'vi-VN',
] as const;
export type WaitingRoomLanguage = (typeof WAITING_ROOM_LANGUAGES)[number];

/** What Cloudflare reports a room is doing right now. */
export const WAITING_ROOM_STATUSES = ['queueing', 'event_prequeueing', 'not_queueing', 'suspended'] as const;
export type WaitingRoomStatusName = (typeof WAITING_ROOM_STATUSES)[number];

/** Cloudflare's floor for both traffic limits. */
export const WAITING_ROOM_MIN_USERS = 200;
const MAX_USERS = 2147483647;
/** A prequeue must open at least this long before its event starts. */
export const WAITING_ROOM_PREQUEUE_LEAD_MS = 5 * 60_000;

const Name = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(255).regex(...pattern('d1Name'));
const Host = z.string().trim().toLowerCase().max(253)
  .refine((value) => FORMATS.hostname.test(value), { message: 'Enter a hostname such as shop.example.com', ...keyed('hostname') });
/** A path the room covers with all its subpaths; Cloudflare takes no wildcards or query strings. */
const RoomPath = z.string().trim().max(1024)
  .refine((value) => value.startsWith('/') && !/[*?#\s]/.test(value), { message: 'Enter a path starting with /, without * or ?', ...keyed('roomPath') });
const Users = z.number().int().min(WAITING_ROOM_MIN_USERS).max(MAX_USERS);
const Session = z.number().int().min(1).max(30);
const Html = z.string().max(250_000);

export const WaitingRoomRouteSchema = z.object({ host: Host, path: RoomPath.default('/') }).strict();

const RoomFields = {
  name: Name,
  description: z.string().trim().max(1000),
  host: Host,
  path: RoomPath,
  /** Waiting Room Advanced: more host and path pairs the same queue covers. */
  additionalRoutes: z.array(WaitingRoomRouteSchema).max(20),
  newUsersPerMinute: Users,
  totalActiveUsers: Users,
  sessionDuration: Session,
  queueingMethod: z.enum(WAITING_ROOM_QUEUEING_METHODS),
  queueingStatusCode: z.literal(WAITING_ROOM_STATUS_CODES),
  queueAll: z.boolean(),
  suspended: z.boolean(),
  cookieSuffix: z.string().trim().max(64).regex(/^[A-Za-z0-9_-]*$/, 'Use letters, digits, "-" and "_"'),
  cookieSameSite: z.enum(WAITING_ROOM_SAMESITE),
  cookieSecure: z.enum(WAITING_ROOM_SECURE),
  defaultTemplateLanguage: z.enum(WAITING_ROOM_LANGUAGES),
  customPageHtml: Html,
  jsonResponseEnabled: z.boolean(),
  disableSessionRenewal: z.boolean(),
  turnstileMode: z.enum(WAITING_ROOM_TURNSTILE_MODES),
  turnstileAction: z.enum(WAITING_ROOM_TURNSTILE_ACTIONS),
};

type RoomShape = { additionalRoutes?: unknown[]; cookieSuffix?: string };
/** Cloudflare needs a cookie suffix once a room covers more than one route, so the cookies of its routes stay apart. */
function cookieSuffixForRoutes(room: RoomShape, ctx: z.RefinementCtx) {
  if (room.additionalRoutes?.length && room.cookieSuffix !== undefined && !room.cookieSuffix) {
    ctx.addIssue({ code: 'custom', path: ['cookieSuffix'], message: 'Set a cookie suffix when the room covers more routes', ...keyed('cookieSuffixNeeded') });
  }
}

export const CreateWaitingRoomSchema = z.object({
  ...RoomFields,
  path: RoomFields.path.default('/'),
  description: RoomFields.description.default(''),
  additionalRoutes: RoomFields.additionalRoutes.default([]),
  sessionDuration: RoomFields.sessionDuration.default(5),
  queueingMethod: RoomFields.queueingMethod.default('fifo'),
  queueingStatusCode: RoomFields.queueingStatusCode.default(200),
  queueAll: RoomFields.queueAll.default(false),
  suspended: RoomFields.suspended.default(false),
  cookieSuffix: RoomFields.cookieSuffix.default(''),
  cookieSameSite: RoomFields.cookieSameSite.default('auto'),
  cookieSecure: RoomFields.cookieSecure.default('auto'),
  defaultTemplateLanguage: RoomFields.defaultTemplateLanguage.default('en-US'),
  customPageHtml: RoomFields.customPageHtml.default(''),
  jsonResponseEnabled: RoomFields.jsonResponseEnabled.default(false),
  disableSessionRenewal: RoomFields.disableSessionRenewal.default(false),
  turnstileMode: RoomFields.turnstileMode.default('invisible'),
  turnstileAction: RoomFields.turnstileAction.default('log'),
}).strict().superRefine(cookieSuffixForRoutes);
export type CreateWaitingRoomInput = z.input<typeof CreateWaitingRoomSchema>;

/** Any subset of the fields: what is left out keeps its current value (suspending sends `{ suspended }` alone). */
export const UpdateWaitingRoomSchema = z.object(RoomFields).partial().strict()
  .refine((room) => Object.keys(room).length > 0, { message: 'Nothing to change', ...keyed('nothingToUpdate') })
  .superRefine(cookieSuffixForRoutes);
export type UpdateWaitingRoomInput = z.input<typeof UpdateWaitingRoomSchema>;

export const UpdateWaitingRoomSettingsSchema = z.object({ searchEngineCrawlerBypass: z.boolean() }).strict();

export const WaitingRoomPreviewSchema = z.object({ customHtml: Html.min(1, { message: 'Enter the page HTML', ...keyed('required') }) }).strict();

// ---------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------

const Instant = z.string().trim().datetime({ offset: true });
/** `null`: the event inherits the room's value. */
const inherit = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);

export const WaitingRoomEventSchema = z.object({
  name: Name,
  description: z.string().trim().max(1000).default(''),
  eventStartTime: Instant,
  eventEndTime: Instant,
  prequeueStartTime: Instant.nullable().default(null),
  shuffleAtEventStart: z.boolean().default(false),
  suspended: z.boolean().default(false),
  newUsersPerMinute: inherit(Users),
  totalActiveUsers: inherit(Users),
  sessionDuration: inherit(Session),
  queueingMethod: inherit(z.enum(WAITING_ROOM_QUEUEING_METHODS)),
  disableSessionRenewal: inherit(z.boolean()),
  turnstileMode: inherit(z.enum(WAITING_ROOM_TURNSTILE_MODES)),
  turnstileAction: inherit(z.enum(WAITING_ROOM_TURNSTILE_ACTIONS)),
}).strict().superRefine((event, ctx) => {
  const start = Date.parse(event.eventStartTime);
  if (Date.parse(event.eventEndTime) - start < 60_000) {
    ctx.addIssue({ code: 'custom', path: ['eventEndTime'], message: 'The end must come at least a minute after the start', ...keyed('endAfterStart') });
  }
  if (event.prequeueStartTime && start - Date.parse(event.prequeueStartTime) < WAITING_ROOM_PREQUEUE_LEAD_MS) {
    ctx.addIssue({ code: 'custom', path: ['prequeueStartTime'], message: 'The prequeue must open at least five minutes before the start', ...keyed('prequeueBeforeStart') });
  }
  if (event.shuffleAtEventStart && !event.prequeueStartTime) {
    ctx.addIssue({ code: 'custom', path: ['shuffleAtEventStart'], message: 'Shuffling needs a prequeue', ...keyed('needsPrequeue') });
  }
  // Cloudflare takes the two limits of an event together or not at all.
  if ((event.newUsersPerMinute === null) !== (event.totalActiveUsers === null)) {
    const path = event.newUsersPerMinute === null ? 'newUsersPerMinute' : 'totalActiveUsers';
    ctx.addIssue({ code: 'custom', path: [path], message: 'Set both limits or neither', ...keyed('bothOrNeither') });
  }
});
export type WaitingRoomEventInput = z.input<typeof WaitingRoomEventSchema>;

// ---------------------------------------------------------------------------------------
// Bypass rules
// ---------------------------------------------------------------------------------------

export const WaitingRoomRuleSchema = z.object({
  description: z.string().trim().max(500).default(''),
  expression: z.string().trim().min(1, { message: 'Enter an expression', ...keyed('required') }).max(4096),
  enabled: z.boolean().default(true),
}).strict();
export type WaitingRoomRuleInput = z.input<typeof WaitingRoomRuleSchema>;

/** A change to a rule; `position` (1-based) moves it in the evaluation order. */
export const UpdateWaitingRoomRuleSchema = z.object({
  description: z.string().trim().max(500).optional(),
  expression: z.string().trim().min(1, { message: 'Enter an expression', ...keyed('required') }).max(4096).optional(),
  enabled: z.boolean().optional(),
  position: z.number().int().min(1).max(1000).optional(),
}).strict().refine((rule) => Object.keys(rule).length > 0, { message: 'Nothing to change', ...keyed('nothingToUpdate') });
export type UpdateWaitingRoomRuleInput = z.input<typeof UpdateWaitingRoomRuleSchema>;

// ---------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------

export interface WaitingRoomRoute {
  host: string;
  path: string;
}

export interface WaitingRoomStatus {
  status: WaitingRoomStatusName;
  /** Visitors waiting now (estimate). */
  queuedUsers: number;
  /** Visitors on the site now (estimate). */
  activeUsers: number;
  /** Longest estimated wait in minutes. */
  maxWaitMinutes: number;
  /** The event in force, if any. */
  eventId: string | null;
}

export interface WaitingRoom {
  id: string;
  name: string;
  description: string;
  host: string;
  path: string;
  additionalRoutes: WaitingRoomRoute[];
  newUsersPerMinute: number;
  totalActiveUsers: number;
  sessionDuration: number;
  queueingMethod: WaitingRoomQueueingMethod;
  queueingStatusCode: WaitingRoomStatusCode;
  queueAll: boolean;
  suspended: boolean;
  cookieSuffix: string;
  cookieSameSite: (typeof WAITING_ROOM_SAMESITE)[number];
  cookieSecure: (typeof WAITING_ROOM_SECURE)[number];
  defaultTemplateLanguage: WaitingRoomLanguage;
  customPageHtml: string;
  jsonResponseEnabled: boolean;
  disableSessionRenewal: boolean;
  turnstileMode: WaitingRoomTurnstileMode;
  turnstileAction: WaitingRoomTurnstileAction;
  nextEventStartTime: string | null;
  nextEventPrequeueStartTime: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** A room with what it is doing now; `status` is null when Cloudflare could not say. */
export interface WaitingRoomView extends WaitingRoom {
  status: WaitingRoomStatus | null;
}

export interface WaitingRoomEvent {
  id: string;
  name: string;
  description: string;
  eventStartTime: string;
  eventEndTime: string;
  prequeueStartTime: string | null;
  shuffleAtEventStart: boolean;
  suspended: boolean;
  newUsersPerMinute: number | null;
  totalActiveUsers: number | null;
  sessionDuration: number | null;
  queueingMethod: WaitingRoomQueueingMethod | null;
  disableSessionRenewal: boolean | null;
  turnstileMode: WaitingRoomTurnstileMode | null;
  turnstileAction: WaitingRoomTurnstileAction | null;
  createdOn: string | null;
  modifiedOn: string | null;
}

export interface WaitingRoomRule {
  id: string;
  description: string;
  expression: string;
  enabled: boolean;
  lastUpdated: string | null;
}

export type WaitingRoomsOverview =
  | { available: true; rooms: WaitingRoomView[]; settings: { searchEngineCrawlerBypass: boolean } }
  | ProductUnavailable;

export interface WaitingRoomDetail {
  events: WaitingRoomEvent[];
  /** In evaluation order. */
  rules: WaitingRoomRule[];
}
