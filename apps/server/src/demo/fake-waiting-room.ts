import type { DemoZone } from './data';
import { fail, notFound, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, ms, newId, NOW, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Waiting Room (`/zones/{zone_id}/waiting_rooms`): rooms with a live status, scheduled events, bypass rules and the
// zone setting for search engine crawlers. Northwind's apex has one room that is queueing now, with an upcoming
// launch event and two bypass rules. Aurora Studio is not entitled and free zones lack Waiting Room: every call is
// refused there with a 403. Waiting Room Advanced options (other queueing methods, custom pages, more routes, JSON
// responses …) need an Enterprise zone. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

interface Room extends Raw {
  id: string;
  name: string;
  host: string;
  path: string;
  suspended: boolean;
  queue_all: boolean;
}

interface Fixture {
  /** Simulated load: visitors queued and on the site while not suspended. */
  queued: number;
  active: number;
  waitMinutes: number;
}

interface ZoneState {
  rooms: Room[];
  events: Map<string, Raw[]>;
  rules: Map<string, Raw[]>;
  fixtures: Map<string, Fixture>;
  settings: { search_engine_crawler_bypass: boolean };
}

const state = new Map<string, ZoneState>();
const METHODS = ['fifo', 'random', 'passthrough', 'reject'];
const TURNSTILE_MODES = ['off', 'invisible', 'visible_non_interactive', 'visible_managed'];
const TURNSTILE_ACTIONS = ['log', 'infinite_queue'];
const NAME = /^[A-Za-z0-9_-]+$/;

/** Who may use Waiting Room at all: Aurora Studio has no entitlement and free zones lack the product. */
function entitled(req: FakeRequest): DemoZone {
  if (req.account.key === 'aurora') fail(403, 1104, 'Waiting Room is not enabled for this account. Contact your account team to add it.');
  if (req.zone.plan === 'free') fail(403, 1105, 'Waiting Room is not available on the Free plan. Upgrade the zone to use it.');
  return req.zone;
}

function room(zone: DemoZone, name: string, fields: Raw): Room {
  return {
    id: hex(`waiting-room:${zone.id}:${name}`), name, description: '', host: zone.name, path: '/', additional_routes: [],
    new_users_per_minute: 200, total_active_users: 200, session_duration: 5, queueing_method: 'fifo', queueing_status_code: 200,
    queue_all: false, suspended: false, cookie_suffix: '', cookie_attributes: { samesite: 'auto', secure: 'auto' },
    default_template_language: 'en-US', custom_page_html: '', json_response_enabled: false, disable_session_renewal: false,
    enabled_origin_commands: [], turnstile_mode: 'invisible', turnstile_action: 'log', created_on: daysAgo(60), modified_on: daysAgo(4),
    ...fields,
  };
}

function stateOf(zone: DemoZone): ZoneState {
  let zoneState = state.get(zone.id);
  if (!zoneState) {
    zoneState = { rooms: [], events: new Map(), rules: new Map(), fixtures: new Map(), settings: { search_engine_crawler_bypass: false } };
    if (zone.name === 'northwind.example') {
      const checkout = room(zone, 'storefront_checkout', {
        description: 'Protects checkout during sales and launches.', path: '/checkout', new_users_per_minute: 600, total_active_users: 1500,
        session_duration: 10, cookie_suffix: 'checkout', default_template_language: 'en-US', turnstile_mode: 'invisible',
        custom_page_html: '<!DOCTYPE html>\n<html>\n  <head><title>Northwind checkout queue</title></head>\n  <body>\n    <h1>You are in line</h1>\n    {{#waitTimeKnown}}<p>Estimated wait: {{waitTimeFormatted}}</p>{{/waitTimeKnown}}\n  </body>\n</html>\n',
      });
      zoneState.rooms.push(checkout);
      zoneState.fixtures.set(checkout.id, { queued: 2340, active: 1498, waitMinutes: 7 });
      zoneState.settings.search_engine_crawler_bypass = true;
      // The winter sale opens in two days: a prequeue half an hour before, double the limits, random order.
      const start = Math.floor((NOW + ms.days(2)) / ms.hours(1)) * ms.hours(1);
      zoneState.events.set(checkout.id, [{
        id: hex(`waiting-room-event:${checkout.id}:winter`), name: 'winter_sale_launch', description: 'Winter sale opening: doors open at the top of the hour.',
        prequeue_start_time: new Date(start - ms.minutes(30)).toISOString(), event_start_time: new Date(start).toISOString(),
        event_end_time: new Date(start + ms.hours(4)).toISOString(), shuffle_at_event_start: true, suspended: false,
        new_users_per_minute: 1200, total_active_users: 3000, session_duration: null, queueing_method: 'random', disable_session_renewal: null,
        turnstile_mode: null, turnstile_action: null, custom_page_html: null, created_on: daysAgo(3), modified_on: daysAgo(1),
      }]);
      zoneState.rules.set(checkout.id, [
        { id: hex(`waiting-room-rule:${checkout.id}:office`), version: '1', action: 'bypass_waiting_room', description: 'Office network',
          expression: 'ip.src in {203.0.113.0/24}', enabled: true, last_updated: daysAgo(20) },
        { id: hex(`waiting-room-rule:${checkout.id}:monitor`), version: '2', action: 'bypass_waiting_room', description: 'Uptime monitor',
          expression: 'http.user_agent contains "northwind-monitor"', enabled: true, last_updated: daysAgo(6) },
      ]);
    }
    state.set(zone.id, zoneState);
  }
  return zoneState;
}

function findRoom(zone: DemoZone, id: string): Room {
  return stateOf(zone).rooms.find((item) => item.id === id) ?? notFound('Waiting room');
}

const eventsOf = (zone: DemoZone, roomId: string) => {
  const zoneState = stateOf(zone);
  if (!zoneState.events.has(roomId)) zoneState.events.set(roomId, []);
  return zoneState.events.get(roomId)!;
};
const rulesOf = (zone: DemoZone, roomId: string) => {
  const zoneState = stateOf(zone);
  if (!zoneState.rules.has(roomId)) zoneState.rules.set(roomId, []);
  return zoneState.rules.get(roomId)!;
};

/** The next event that has not ended yet, by start time. */
function nextEvent(zone: DemoZone, roomId: string): Raw | undefined {
  const now = Date.now();
  return eventsOf(zone, roomId).filter((event) => !event.suspended && Date.parse(event.event_end_time) > now)
    .sort((a, b) => a.event_start_time.localeCompare(b.event_start_time))[0];
}

function listed(zone: DemoZone, item: Room): Raw {
  const next = nextEvent(zone, item.id);
  return clone({ ...item, next_event_start_time: next?.event_start_time ?? null, next_event_prequeue_start_time: next?.prequeue_start_time ?? null });
}

function statusOf(zone: DemoZone, item: Room): Raw {
  const now = Date.now();
  const fixture = stateOf(zone).fixtures.get(item.id);
  const active = eventsOf(zone, item.id).find((event) => !event.suspended
    && Date.parse(event.prequeue_start_time ?? event.event_start_time) <= now && Date.parse(event.event_end_time) > now);
  const prequeueing = active && Date.parse(active.event_start_time) > now;
  const status = item.suspended ? 'suspended' : prequeueing ? 'event_prequeueing' : item.queue_all || fixture ? 'queueing' : 'not_queueing';
  return {
    status,
    event_id: active?.id ?? '',
    estimated_queued_users: status === 'queueing' || status === 'event_prequeueing' ? fixture?.queued ?? 0 : 0,
    estimated_total_active_users: item.suspended ? 0 : fixture?.active ?? Math.min(item.total_active_users, 37),
    max_estimated_time_minutes: status === 'queueing' ? fixture?.waitMinutes ?? 0 : 0,
  };
}

const int = (value: unknown, min: number, max: number) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const inZone = (zone: DemoZone, host: string) => host === zone.name || host.endsWith(`.${zone.name}`);

/** Checks a room body the way Cloudflare does (PUT and POST take the whole room); returns the fields to store. */
function validatedRoom(zone: DemoZone, body: unknown, id: string | null): Raw {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  if (typeof input.name !== 'string' || !NAME.test(input.name)) fail(400, 1001, 'name is required: letters, digits, hyphens and underscores only');
  if (typeof input.host !== 'string' || !input.host) fail(400, 1002, 'host is required');
  if (!inZone(zone, input.host.toLowerCase())) fail(400, 1003, `host must be ${zone.name} or one of its subdomains`);
  const path = typeof input.path === 'string' && input.path ? input.path : '/';
  if (!path.startsWith('/') || /[*?]/.test(path)) fail(400, 1004, 'path must start with / and may not contain wildcards or query strings');
  if (!int(input.new_users_per_minute, 200, 2147483647)) fail(400, 1005, 'new_users_per_minute must be at least 200');
  if (!int(input.total_active_users, 200, 2147483647)) fail(400, 1006, 'total_active_users must be at least 200');
  if (input.session_duration !== undefined && !int(input.session_duration, 1, 30)) fail(400, 1007, 'session_duration must be between 1 and 30 minutes');
  if (input.queueing_method !== undefined && !METHODS.includes(input.queueing_method)) fail(400, 1008, 'Unknown queueing_method');
  if (input.turnstile_mode !== undefined && !TURNSTILE_MODES.includes(input.turnstile_mode)) fail(400, 1009, 'Unknown turnstile_mode');
  if (input.turnstile_action !== undefined && !TURNSTILE_ACTIONS.includes(input.turnstile_action)) fail(400, 1010, 'Unknown turnstile_action');
  const routes: Raw[] = Array.isArray(input.additional_routes) ? input.additional_routes : [];
  if (routes.length && !input.cookie_suffix) fail(400, 1011, 'cookie_suffix is required when additional_routes are set');
  for (const extra of routes) if (typeof extra?.host !== 'string' || !inZone(zone, extra.host)) fail(400, 1003, 'additional_routes hosts must belong to the zone');
  const advanced = [
    input.queueing_method !== undefined && input.queueing_method !== 'fifo' && 'queueing_method',
    routes.length > 0 && 'additional_routes',
    Boolean(input.custom_page_html) && 'custom_page_html',
    input.json_response_enabled === true && 'json_response_enabled',
    input.disable_session_renewal === true && 'disable_session_renewal',
  ].filter(Boolean);
  if (advanced.length && zone.plan !== 'enterprise') fail(403, 1012, `${advanced.join(', ')} requires the Waiting Room Advanced subscription`);
  const others = stateOf(zone).rooms.filter((item) => item.id !== id);
  if (others.some((item) => item.name === input.name)) fail(400, 1013, `A waiting room named ${input.name} already exists`);
  const claimed = [{ host: input.host.toLowerCase(), path }, ...routes.map((extra) => ({ host: extra.host, path: extra.path || '/' }))];
  for (const other of others) {
    const taken = [{ host: other.host, path: other.path }, ...(other.additional_routes as Raw[])];
    if (claimed.some((a) => taken.some((b) => a.host === b.host && a.path === b.path))) fail(400, 1014, `${claimed[0]!.host}${claimed[0]!.path} is already covered by waiting room ${other.name}`);
  }
  const fields: Raw = { ...input, host: input.host.toLowerCase(), path, additional_routes: routes };
  for (const key of ['id', 'created_on', 'modified_on', 'next_event_start_time', 'next_event_prequeue_start_time']) delete fields[key];
  return fields;
}

const iso = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function validatedEvent(zone: DemoZone, roomId: string, body: unknown, id: string | null): Raw {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  if (typeof input.name !== 'string' || !NAME.test(input.name)) fail(400, 1101, 'name is required: letters, digits, hyphens and underscores only');
  if (!iso(input.event_start_time) || !iso(input.event_end_time)) fail(400, 1102, 'event_start_time and event_end_time must be ISO 8601 timestamps');
  const start = Date.parse(input.event_start_time);
  const end = Date.parse(input.event_end_time);
  if (end - start < ms.minutes(1)) fail(400, 1103, 'event_start_time must be at least one minute before event_end_time');
  if (input.prequeue_start_time != null) {
    if (!iso(input.prequeue_start_time)) fail(400, 1102, 'prequeue_start_time must be an ISO 8601 timestamp');
    if (start - Date.parse(input.prequeue_start_time) < ms.minutes(5)) fail(400, 1106, 'The prequeue must start at least five minutes before event_start_time');
  }
  if (input.shuffle_at_event_start === true && input.prequeue_start_time == null) fail(400, 1107, 'shuffle_at_event_start requires prequeue_start_time');
  if ((input.new_users_per_minute == null) !== (input.total_active_users == null)) fail(400, 1108, 'new_users_per_minute and total_active_users must be set together');
  if (input.new_users_per_minute != null && (!int(input.new_users_per_minute, 200, 2147483647) || !int(input.total_active_users, 200, 2147483647))) {
    fail(400, 1109, 'Event limits must be at least 200');
  }
  if (input.queueing_method != null && !METHODS.includes(input.queueing_method)) fail(400, 1008, 'Unknown queueing_method');
  if (input.queueing_method != null && input.queueing_method !== 'fifo' && zone.plan !== 'enterprise') fail(403, 1012, 'queueing_method requires the Waiting Room Advanced subscription');
  const others = eventsOf(zone, roomId).filter((event) => event.id !== id);
  if (others.some((event) => event.name === input.name)) fail(400, 1110, `An event named ${input.name} already exists in this waiting room`);
  const from = Date.parse(input.prequeue_start_time ?? input.event_start_time);
  const overlap = others.find((event) => from < Date.parse(event.event_end_time) && Date.parse(event.prequeue_start_time ?? event.event_start_time) < end);
  if (overlap) fail(400, 1111, `The event overlaps event ${overlap.name}`);
  const fields: Raw = {
    description: '', prequeue_start_time: null, shuffle_at_event_start: false, suspended: false, new_users_per_minute: null, total_active_users: null,
    session_duration: null, queueing_method: null, disable_session_renewal: null, turnstile_mode: null, turnstile_action: null, custom_page_html: null,
    ...input,
  };
  for (const key of ['id', 'created_on', 'modified_on']) delete fields[key];
  return fields;
}

function validatedRule(body: unknown): Raw {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  if (input.action !== 'bypass_waiting_room') fail(400, 1201, 'action must be bypass_waiting_room');
  if (typeof input.expression !== 'string' || !input.expression.trim()) fail(400, 1202, 'expression is required');
  if (/\b(?:and|or)\s*$/.test(input.expression.trim()) || (input.expression.match(/"/g)?.length ?? 0) % 2) fail(400, 1203, `Filter parsing error: ${input.expression}`);
  return { action: input.action, expression: input.expression, description: typeof input.description === 'string' ? input.description : '', enabled: input.enabled !== false };
}

/** Moves a rule as `position` says: `{ index }` (1-based), `{ before: id }` or `{ after: id }` ("" = first / last). */
function move(rules: Raw[], rule: Raw, position: unknown): void {
  if (!position || typeof position !== 'object') return;
  const p = position as Raw;
  rules.splice(rules.indexOf(rule), 1);
  let at = rules.length;
  if (typeof p.index === 'number') at = Math.max(0, Math.min(rules.length, p.index - 1));
  else if (typeof p.before === 'string') at = p.before === '' ? 0 : rules.findIndex((item) => item.id === p.before);
  else if (typeof p.after === 'string') at = p.after === '' ? rules.length : rules.findIndex((item) => item.id === p.after) + 1;
  if (at < 0) {
    rules.push(rule);
    fail(400, 1204, 'The rule to place this one next to does not exist');
  }
  rules.splice(at, 0, rule);
}

export function registerWaitingRoomRoutes(): void {
  const base = '/zones/:zoneId/waiting_rooms';
  route('GET', base, (req) => {
    const zone = entitled(req);
    return page(stateOf(zone).rooms.map((item) => listed(zone, item)), req.query, 25);
  });
  route('POST', base, (req) => {
    const zone = entitled(req);
    const fields = validatedRoom(zone, req.body, null);
    const created = room(zone, fields.name, { ...fields, id: newId('waiting-room'), created_on: nowIso(), modified_on: nowIso() });
    stateOf(zone).rooms.push(created);
    return listed(zone, created);
  });
  route('GET', `${base}/settings`, (req) => clone(stateOf(entitled(req)).settings));
  route('PATCH', `${base}/settings`, (req) => {
    const zone = entitled(req);
    if (req.body?.search_engine_crawler_bypass !== undefined && typeof req.body.search_engine_crawler_bypass !== 'boolean') fail(400, 1301, 'search_engine_crawler_bypass must be a boolean');
    if (typeof req.body?.search_engine_crawler_bypass === 'boolean') stateOf(zone).settings.search_engine_crawler_bypass = req.body.search_engine_crawler_bypass;
    return clone(stateOf(zone).settings);
  });
  route('POST', `${base}/preview`, (req) => {
    entitled(req);
    if (typeof req.body?.custom_html !== 'string' || !req.body.custom_html.trim()) fail(400, 1302, 'custom_html is required');
    if ((req.body.custom_html.match(/{{#/g)?.length ?? 0) !== (req.body.custom_html.match(/{{\//g)?.length ?? 0)) fail(400, 1303, 'The template has an unclosed section');
    return { preview_url: `https://preview.waitingroom.example/${newId('waiting-room-preview', 16)}` };
  });

  route('GET', `${base}/:roomId`, (req) => listed(req.zone, findRoom(entitled(req), req.params.roomId!)));
  route('PUT', `${base}/:roomId`, (req) => {
    const zone = entitled(req);
    const current = findRoom(zone, req.params.roomId!);
    Object.assign(current, validatedRoom(zone, req.body, current.id), { modified_on: nowIso() });
    return listed(zone, current);
  });
  route('DELETE', `${base}/:roomId`, (req) => {
    const zone = entitled(req);
    const zoneState = stateOf(zone);
    const current = findRoom(zone, req.params.roomId!);
    zoneState.rooms.splice(zoneState.rooms.indexOf(current), 1);
    for (const map of [zoneState.events, zoneState.rules, zoneState.fixtures]) map.delete(current.id);
    return { id: current.id };
  });
  route('GET', `${base}/:roomId/status`, (req) => {
    const zone = entitled(req);
    return statusOf(zone, findRoom(zone, req.params.roomId!));
  });

  route('GET', `${base}/:roomId/events`, (req) => {
    const zone = entitled(req);
    findRoom(zone, req.params.roomId!);
    return page(clone(eventsOf(zone, req.params.roomId!)), req.query, 25);
  });
  route('POST', `${base}/:roomId/events`, (req) => {
    const zone = entitled(req);
    const current = findRoom(zone, req.params.roomId!);
    const created = { id: newId('waiting-room-event'), ...validatedEvent(zone, current.id, req.body, null), created_on: nowIso(), modified_on: nowIso() };
    eventsOf(zone, current.id).push(created);
    return clone(created);
  });
  const findEvent = (req: FakeRequest) => {
    const zone = entitled(req);
    const current = findRoom(zone, req.params.roomId!);
    const event = eventsOf(zone, current.id).find((item) => item.id === req.params.eventId) ?? notFound('Event');
    return { zone, current, event };
  };
  route('GET', `${base}/:roomId/events/:eventId`, (req) => clone(findEvent(req).event));
  route('PUT', `${base}/:roomId/events/:eventId`, (req) => {
    const { zone, current, event } = findEvent(req);
    Object.assign(event, validatedEvent(zone, current.id, req.body, event.id), { modified_on: nowIso() });
    return clone(event);
  });
  route('DELETE', `${base}/:roomId/events/:eventId`, (req) => {
    const { zone, current, event } = findEvent(req);
    const list = eventsOf(zone, current.id);
    list.splice(list.indexOf(event), 1);
    return { id: event.id };
  });

  route('GET', `${base}/:roomId/rules`, (req) => {
    const zone = entitled(req);
    return clone(rulesOf(zone, findRoom(zone, req.params.roomId!).id));
  });
  route('POST', `${base}/:roomId/rules`, (req) => {
    const zone = entitled(req);
    const list = rulesOf(zone, findRoom(zone, req.params.roomId!).id);
    list.push({ id: newId('waiting-room-rule'), version: '1', ...validatedRule(req.body), last_updated: nowIso() });
    return clone(list);
  });
  route('PATCH', `${base}/:roomId/rules/:ruleId`, (req) => {
    const zone = entitled(req);
    const list = rulesOf(zone, findRoom(zone, req.params.roomId!).id);
    const rule = list.find((item) => item.id === req.params.ruleId) ?? notFound('Rule');
    const fields = validatedRule(req.body);
    move(list, rule, req.body?.position);
    Object.assign(rule, fields, { version: String(Number(rule.version) + 1), last_updated: nowIso() });
    return clone(list);
  });
  route('DELETE', `${base}/:roomId/rules/:ruleId`, (req) => {
    const zone = entitled(req);
    const list = rulesOf(zone, findRoom(zone, req.params.roomId!).id);
    const rule = list.find((item) => item.id === req.params.ruleId) ?? notFound('Rule');
    list.splice(list.indexOf(rule), 1);
    return clone(list);
  });
}
