import type { VerifyContext } from './verify-lib';

const inDays = (days: number, hours = 0) => new Date(Date.now() + days * 86_400_000 + hours * 3_600_000).toISOString();

/**
 * Zone traffic products: every zone reads Waiting Room, Spectrum and Zaraz (entitled or with the reason it is not);
 * on Northwind's apex a waiting room with an event and a bypass rule, and a Spectrum app, are created, edited and
 * deleted again, and the Zaraz history is compared.
 */
export async function verifyTrafficApps(ctx: VerifyContext): Promise<void> {
  await ctx.section('zone:traffic-reads', async () => {
    for (const zone of ctx.zones) {
      const base = `/api/zones/${zone.cfZoneId}`;
      const rooms = await ctx.get(`${base}/waiting-rooms`);
      ctx.check(typeof rooms?.available === 'boolean' && (rooms.available ? Array.isArray(rooms.rooms) : rooms.message), `${zone.name}: waiting rooms`, JSON.stringify(rooms).slice(0, 160));
      const spectrum = await ctx.get(`${base}/spectrum`);
      ctx.check(typeof spectrum?.available === 'boolean', `${zone.name}: Spectrum apps`, JSON.stringify(spectrum).slice(0, 160));
      const zaraz = await ctx.get(`${base}/zaraz`);
      ctx.check(typeof zaraz?.configured === 'boolean' && Array.isArray(zaraz.history), `${zone.name}: Zaraz`, JSON.stringify(zaraz).slice(0, 160));
    }
    const aurora = await ctx.get(`/api/zones/${ctx.zone('aurora-studio.example').cfZoneId}/waiting-rooms`);
    ctx.check(aurora?.available === false, 'Aurora is not entitled to Waiting Room (unavailable state)', JSON.stringify(aurora).slice(0, 160));
    const kite = await ctx.get(`/api/zones/${ctx.zone('kitelabs.example').cfZoneId}/zaraz`);
    ctx.check(kite?.configured === false, 'kitelabs.example never set Zaraz up (empty state)', JSON.stringify(kite).slice(0, 160));
  });

  await ctx.section('zone:waiting-room', async () => {
    const base = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/waiting-rooms`;
    const overview = await ctx.get(base);
    ctx.check(overview?.rooms?.some((room: any) => room.status?.status === 'queueing'), 'the apex waiting room is queueing', JSON.stringify(overview?.rooms?.[0]?.status));
    const seeded = overview?.rooms?.[0];
    if (seeded) {
      const detail = await ctx.get(`${base}/rooms/${seeded.id}/detail`);
      ctx.check(detail?.events?.length === 1 && detail.rules?.length === 2, 'the apex room has one event and two bypass rules', JSON.stringify(detail).slice(0, 160));
    }
    await ctx.send('POST', `${base}/rooms`, { name: 'bad name', host: 'northwind.example', newUsersPerMinute: 10, totalActiveUsers: 10 }, { expect: 400 });
    const created = (await ctx.send('POST', `${base}/rooms`, { name: 'verify_room', host: 'northwind.example', path: '/verify', newUsersPerMinute: 200, totalActiveUsers: 300 }, { expect: 201 }))?.room;
    ctx.check(created?.id, 'a waiting room is created', JSON.stringify(created).slice(0, 160));
    if (!created?.id) return;
    const room = `${base}/rooms/${created.id}`;
    const edited = await ctx.send('PATCH', room, { totalActiveUsers: 400, suspended: true });
    ctx.check(edited?.room?.totalActiveUsers === 400 && edited.room.status?.status === 'suspended', 'a waiting room is edited and suspended', JSON.stringify(edited?.room?.status));
    const event = (await ctx.send('POST', `${room}/events`, { name: 'verify_event', eventStartTime: inDays(20), eventEndTime: inDays(20, 2) }, { expect: 201 }))?.event;
    if (event?.id) {
      const moved = await ctx.send('PUT', `${room}/events/${event.id}`, { name: 'verify_event', eventStartTime: inDays(21), eventEndTime: inDays(21, 3), suspended: true });
      ctx.check(moved?.event?.suspended === true, 'a waiting room event is edited', JSON.stringify(moved).slice(0, 160));
      await ctx.send('DELETE', `${room}/events/${event.id}`, undefined, { expect: 204 });
    }
    const rules = (await ctx.send('POST', `${room}/rules`, { description: 'verify', expression: 'ip.src eq 192.0.2.1' }, { expect: 201 }))?.rules ?? [];
    if (rules[0]) {
      const off = await ctx.send('PATCH', `${room}/rules/${rules[0].id}`, { enabled: false });
      ctx.check(off?.rules?.[0]?.enabled === false, 'a bypass rule is turned off', JSON.stringify(off).slice(0, 160));
      await ctx.send('DELETE', `${room}/rules/${rules[0].id}`);
    }
    const settings = overview?.settings?.searchEngineCrawlerBypass === true;
    await ctx.send('PATCH', `${base}/settings`, { searchEngineCrawlerBypass: !settings });
    await ctx.send('PATCH', `${base}/settings`, { searchEngineCrawlerBypass: settings });
    await ctx.send('POST', `${base}/preview`, { customHtml: '<p>{{waitTimeFormatted}}</p>' });
    await ctx.send('DELETE', room, undefined, { expect: 204 });
  });

  await ctx.section('zone:spectrum', async () => {
    const base = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/spectrum`;
    const overview = await ctx.get(base);
    ctx.check(overview?.apps?.length === 2, 'the apex has two Spectrum apps (SSH and a Minecraft range)', JSON.stringify(overview?.apps?.map((app: any) => app.protocol)));
    const app = { dnsName: 'verify.northwind.example', transport: 'tcp', edgePorts: '2222', originKind: 'direct', originAddresses: ['192.0.2.99'], originPorts: '22' };
    await ctx.send('POST', `${base}/apps`, { ...app, edgePorts: '0' }, { expect: 400 });
    const created = (await ctx.send('POST', `${base}/apps`, app, { expect: 201 }))?.app;
    ctx.check(created?.protocol === 'tcp/2222', 'a Spectrum app is created', JSON.stringify(created).slice(0, 160));
    if (!created?.id) return;
    const edited = await ctx.send('PUT', `${base}/apps/${created.id}`, { ...app, originKind: 'dns', originName: 'origin.northwind.example', ipFirewall: true });
    ctx.check(edited?.app?.origin?.kind === 'dns' && edited.app.ipFirewall === true, 'a Spectrum app is edited', JSON.stringify(edited?.app).slice(0, 160));
    await ctx.send('DELETE', `${base}/apps/${created.id}`, undefined, { expect: 204 });
  });

  await ctx.section('zone:zaraz', async () => {
    const base = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/zaraz`;
    const overview = await ctx.get(base);
    ctx.check(overview?.config?.tools?.length === 3 && overview.history?.length === 4, 'the apex has three Zaraz tools and four versions', JSON.stringify(overview?.history).slice(0, 160));
    const [newest, previous] = overview?.history ?? [];
    if (newest && previous) {
      const diff = await ctx.get(`${base}/diff?from=${previous.id}&to=${newest.id}`);
      ctx.check(diff?.changes?.length > 0, 'two Zaraz versions are compared', JSON.stringify(diff?.changes).slice(0, 160));
    }
  });
}
