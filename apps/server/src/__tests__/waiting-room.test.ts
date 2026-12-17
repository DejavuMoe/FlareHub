import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Waiting Room against the demo's fake Cloudflare: Northwind's apex (Enterprise) has one room that is queueing, with
// an upcoming event and two bypass rules; Kite's Pro zone has none; Aurora is not entitled and free zones lack it.
const h = await demoHarness('waiting-room');
const { accountByKey, zoneByName } = await import('../demo/data');
const northwind = accountByKey('northwind');
const apex = zoneByName('northwind.example');
const kite = zoneByName('kitelabs.example');
const aurora = zoneByName('aurora-studio.example');
const labs = zoneByName('northwind-labs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/waiting-rooms`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: Array<{ zoneId: string; id: string }> = [];

afterAll(async () => {
  for (const { zoneId, id } of created) await owner.del(`${base(zoneId)}/rooms/${id}`);
  await owner.patch(`${base(apex.id)}/settings`, { searchEngineCrawlerBypass: true });
  h.cleanup();
});

const ROOM = { name: 'verify_room', host: 'northwind.example', path: '/launch', newUsersPerMinute: 300, totalActiveUsers: 500 };
const inTwoWeeks = (hours: number) => new Date(Date.now() + 14 * 86_400_000 + hours * 3_600_000).toISOString();

describe('rooms', () => {
  test('lists the rooms of a zone with their live status and the zone setting', async () => {
    expect((await h.anonymous().get(base(apex.id))).status).toBe(401);
    const res = await viewer.get(base(apex.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.settings).toEqual({ searchEngineCrawlerBypass: true });
    expect(res.body.rooms).toHaveLength(1);
    const room = res.body.rooms[0];
    expect(room).toMatchObject({ name: 'storefront_checkout', host: 'northwind.example', path: '/checkout', newUsersPerMinute: 600, totalActiveUsers: 1500, suspended: false });
    expect(room.status).toMatchObject({ status: 'queueing', queuedUsers: 2340, maxWaitMinutes: 7 });
    expect(room.nextEventStartTime).toBeTruthy();
    expect(h.calls.some((call) => call.path === `/zones/${apex.id}/waiting_rooms/${room.id}/status`)).toBe(true);

    expect((await owner.get(base(kite.id))).body).toMatchObject({ available: true, rooms: [] });
  });

  test('a zone without Waiting Room answers unavailable with the reason', async () => {
    const refused = await owner.get(base(aurora.id));
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ available: false });
    expect(refused.body.message).toContain('not enabled');
    expect((await owner.get(base(labs.id))).body.message).toContain('Free plan');
  });

  test('loads the events and the bypass rules of a room', async () => {
    const room = (await viewer.get(base(apex.id))).body.rooms[0];
    const detail = await viewer.get(`${base(apex.id)}/rooms/${room.id}/detail`);
    expect(detail.status).toBe(200);
    expect(detail.body.events).toHaveLength(1);
    expect(detail.body.events[0]).toMatchObject({ name: 'winter_sale_launch', shuffleAtEventStart: true, newUsersPerMinute: 1200, totalActiveUsers: 3000, queueingMethod: 'random', sessionDuration: null });
    expect(detail.body.rules.map((rule: any) => rule.description)).toEqual(['Office network', 'Uptime monitor']);
    expect((await viewer.get(`${base(apex.id)}/rooms/${'0'.repeat(32)}/detail`)).status).toBe(404);
  });

  test('validates a room before Cloudflare sees it, and needs zone:manage', async () => {
    const before = h.writes('/waiting_rooms').length;
    const url = `${base(apex.id)}/rooms`;
    expect((await viewer.post(url, ROOM)).status).toBe(403);
    expect((await operator.post(url, ROOM)).status).toBe(403);
    const bad = await admin.post(url, { name: 'has space', host: 'Not A Host', path: 'launch*', newUsersPerMinute: 50, totalActiveUsers: 500, sessionDuration: 99 });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'host', 'path', 'newUsersPerMinute', 'sessionDuration']));
    expect(bad.body.issues.find((issue: any) => issue.path === 'path').params).toEqual({ key: 'roomPath' });
    const suffix = await admin.post(url, { ...ROOM, additionalRoutes: [{ host: 'shop.northwind.example', path: '/' }], cookieSuffix: '' });
    expect(suffix.body.issues[0]).toMatchObject({ path: 'cookieSuffix', params: { key: 'cookieSuffixNeeded' } });
    expect(h.writes('/waiting_rooms')).toHaveLength(before);
    // Out of scope: an account-scoped admin of Northwind cannot see Aurora's zones.
    expect((await admin.get(base(aurora.id))).status).toBe(404);
  });

  test('creates, edits, suspends, resumes and deletes a room', async () => {
    const res = await admin.post(`${base(apex.id)}/rooms`, ROOM);
    expect(res.status).toBe(201);
    expect(res.body.room).toMatchObject({ name: 'verify_room', path: '/launch', queueingMethod: 'fifo', sessionDuration: 5 });
    const id = res.body.room.id;
    created.push({ zoneId: apex.id, id });
    expect(h.writes('/waiting_rooms').at(-1)).toMatchObject({
      method: 'POST', body: { name: 'verify_room', host: 'northwind.example', path: '/launch', new_users_per_minute: 300, total_active_users: 500, cookie_attributes: { samesite: 'auto', secure: 'auto' } },
    });
    expect(h.audits('waiting_room.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${apex.id}` });

    // A conflicting route is Cloudflare's to refuse: the message comes through.
    const clash = await admin.post(`${base(apex.id)}/rooms`, { ...ROOM, name: 'other_room', path: '/checkout' });
    expect(clash.status).toBe(502);
    expect(clash.body.error).toContain('already covered');
    expect(h.audits('waiting_room.create').at(-1)).toMatchObject({ status: 'error' });

    const edited = await admin.patch(`${base(apex.id)}/rooms/${id}`, { totalActiveUsers: 900, queueAll: true, description: 'Launch day' });
    expect(edited.status).toBe(200);
    expect(edited.body.room).toMatchObject({ totalActiveUsers: 900, queueAll: true, newUsersPerMinute: 300, path: '/launch' });
    expect(edited.body.room.status.status).toBe('queueing');
    // The change is laid over the whole room (PUT), so nothing else is lost.
    expect(h.writes(`/waiting_rooms/${id}`).at(-1)).toMatchObject({ method: 'PUT', body: { name: 'verify_room', total_active_users: 900, queue_all: true, new_users_per_minute: 300 } });
    expect(h.audits('waiting_room.update').at(-1)!.summary).toContain('totalActiveUsers 900');

    const suspended = await admin.patch(`${base(apex.id)}/rooms/${id}`, { suspended: true });
    expect(suspended.body.room).toMatchObject({ suspended: true, status: { status: 'suspended' } });
    expect(h.audits('waiting_room.update').at(-1)!.summary).toBe('Waiting room verify_room: suspended');
    await admin.patch(`${base(apex.id)}/rooms/${id}`, { suspended: false });
    expect(h.audits('waiting_room.update').at(-1)!.summary).toBe('Waiting room verify_room: resumed');

    // Waiting Room Advanced needs Enterprise: Kite's Pro zone is refused a random queue.
    const advanced = await owner.post(`${base(kite.id)}/rooms`, { ...ROOM, host: 'kitelabs.example', queueingMethod: 'random' });
    expect(advanced.status).toBe(502);
    expect(advanced.body.error).toContain('Advanced');

    expect((await operator.del(`${base(apex.id)}/rooms/${id}`)).status).toBe(403);
    expect((await admin.del(`${base(apex.id)}/rooms/${id}`)).status).toBe(204);
    created.pop();
    expect(h.audits('waiting_room.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.del(`${base(apex.id)}/rooms/${id}`)).status).toBe(404);
  });

  test('turns the search engine crawler bypass off and on', async () => {
    expect((await operator.patch(`${base(apex.id)}/settings`, { searchEngineCrawlerBypass: false })).status).toBe(403);
    const off = await admin.patch(`${base(apex.id)}/settings`, { searchEngineCrawlerBypass: false });
    expect(off.body.settings).toEqual({ searchEngineCrawlerBypass: false });
    expect(h.writes('/waiting_rooms/settings').at(-1)).toMatchObject({ method: 'PATCH', body: { search_engine_crawler_bypass: false } });
    expect(h.audits('waiting_room.settings').at(-1)!.summary).toContain('no longer bypass');
    await admin.patch(`${base(apex.id)}/settings`, { searchEngineCrawlerBypass: true });
  });

  test('previews custom page HTML without saving it', async () => {
    const res = await viewer.post(`${base(apex.id)}/preview`, { customHtml: '<p>{{waitTimeFormatted}}</p>' });
    expect(res.status).toBe(200);
    expect(res.body.previewUrl).toMatch(/^https:\/\//);
    expect((await viewer.post(`${base(apex.id)}/preview`, { customHtml: '' })).status).toBe(400);
  });
});

describe('events and rules', () => {
  test('schedules, edits and deletes an event, checked first', async () => {
    const room = (await admin.post(`${base(apex.id)}/rooms`, { ...ROOM, name: 'event_room', path: '/events' })).body.room;
    created.push({ zoneId: apex.id, id: room.id });
    const url = `${base(apex.id)}/rooms/${room.id}/events`;
    const bad = await admin.post(url, {
      name: 'x', eventStartTime: inTwoWeeks(2), eventEndTime: inTwoWeeks(2), prequeueStartTime: inTwoWeeks(1.95), shuffleAtEventStart: true, newUsersPerMinute: 400,
    });
    expect(bad.status).toBe(400);
    const keys = Object.fromEntries(bad.body.issues.map((issue: any) => [issue.path, issue.params?.key]));
    expect(keys).toMatchObject({ eventEndTime: 'endAfterStart', prequeueStartTime: 'prequeueBeforeStart', totalActiveUsers: 'bothOrNeither' });
    expect((await viewer.post(url, { name: 'x', eventStartTime: inTwoWeeks(1), eventEndTime: inTwoWeeks(2) })).status).toBe(403);

    const event = { name: 'flash_sale', eventStartTime: inTwoWeeks(2), eventEndTime: inTwoWeeks(4), prequeueStartTime: inTwoWeeks(1), newUsersPerMinute: 400, totalActiveUsers: 800 };
    const made = await admin.post(url, event);
    expect(made.status).toBe(201);
    expect(made.body.event).toMatchObject({ name: 'flash_sale', newUsersPerMinute: 400, sessionDuration: null, suspended: false });
    expect(h.writes('/events').at(-1)!.body).toMatchObject({ name: 'flash_sale', new_users_per_minute: 400, session_duration: null, prequeue_start_time: event.prequeueStartTime });
    const eventId = made.body.event.id;
    expect(h.audits('waiting_room.event.create').at(-1)!.summary).toContain('flash_sale in waiting room event_room');

    // Overlapping events are Cloudflare's to refuse.
    const overlap = await admin.post(url, { ...event, name: 'second_sale' });
    expect(overlap.status).toBe(502);
    expect(overlap.body.error).toContain('overlaps');

    const paused = await admin.put(`${url}/${eventId}`, { ...event, suspended: true });
    expect(paused.body.event.suspended).toBe(true);
    expect(h.audits('waiting_room.event.update').at(-1)!.summary).toContain('suspended');
    expect((await admin.get(`${base(apex.id)}/rooms/${room.id}/detail`)).body.events).toHaveLength(1);
    expect((await admin.del(`${url}/${eventId}`)).status).toBe(204);
    expect(h.audits('waiting_room.event.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.del(`${url}/${eventId}`)).status).toBe(404);
  });

  test('adds, edits, reorders and deletes bypass rules', async () => {
    const room = created.at(-1)!;
    const url = `${base(apex.id)}/rooms/${room.id}/rules`;
    expect((await admin.post(url, { expression: '' })).status).toBe(400);
    expect((await operator.post(url, { expression: 'true' })).status).toBe(403);
    const first = await admin.post(url, { description: 'Office', expression: 'ip.src in {203.0.113.0/24}' });
    expect(first.status).toBe(201);
    expect(h.writes('/rules').at(-1)!.body).toMatchObject({ action: 'bypass_waiting_room', expression: 'ip.src in {203.0.113.0/24}', enabled: true });
    const both = (await admin.post(url, { description: 'Bots', expression: 'cf.client.bot' })).body.rules;
    expect(both.map((rule: any) => rule.description)).toEqual(['Office', 'Bots']);

    const moved = await admin.patch(`${url}/${both[1].id}`, { position: 1, enabled: false });
    expect(moved.status).toBe(200);
    expect(moved.body.rules.map((rule: any) => [rule.description, rule.enabled])).toEqual([['Bots', false], ['Office', true]]);
    expect(h.writes('/rules/').at(-1)).toMatchObject({ method: 'PATCH', body: { action: 'bypass_waiting_room', expression: 'cf.client.bot', enabled: false, position: { index: 1 } } });
    expect(h.audits('waiting_room.rule.update').at(-1)!.summary).toContain('disabled; moved to position 1');

    // A broken expression comes back from Cloudflare.
    const broken = await admin.patch(`${url}/${both[0].id}`, { expression: 'ip.src eq "1.2.3.4' });
    expect(broken.status).toBe(502);

    const left = await admin.del(`${url}/${both[0].id}`);
    expect(left.body.rules.map((rule: any) => rule.description)).toEqual(['Bots']);
    expect((await admin.del(`${url}/${both[0].id}`)).status).toBe(404);
  });
});
