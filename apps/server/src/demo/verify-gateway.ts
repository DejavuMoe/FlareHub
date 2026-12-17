import type { VerifyContext } from './verify-lib';

/**
 * Zero Trust Gateway, called from the hub self-check. Every account reads its Gateway status: Kite Labs has no Zero
 * Trust and is reported unavailable. On Northwind, for each filter a rule is created, edited, toggled, moved to the
 * top and back, and deleted; a list gets items appended and removed; a location is created and deleted; and a setting
 * is changed and restored. Bad input is refused before Cloudflare sees it. Throwaway objects are removed again.
 */
export async function verifyGateway(ctx: VerifyContext): Promise<void> {
  for (const account of ctx.accounts) {
    const gw = `/api/accounts/${account.cfAccountId}/gateway`;
    const status = await ctx.get(gw);
    if (account.name === 'Kite Labs') {
      ctx.check(status?.available === false && status.reason === 'unavailable', 'Kite has no Zero Trust: Gateway is unavailable', JSON.stringify(status).slice(0, 160));
      continue;
    }
    ctx.check(status?.available === true, `${account.name}: Gateway is available`, JSON.stringify(status).slice(0, 160));
    const rules = await ctx.get(`${gw}/rules`);
    ctx.check(Array.isArray(rules?.rules), `${account.name}: Gateway rules`, JSON.stringify(rules).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;

    const count = (filter: string) => rules.rules.filter((rule: any) => rule.filter === filter).length;
    ctx.check(count('dns') === 5 && count('l4') === 3 && count('http') === 4, 'Northwind has 5 DNS, 3 network and 4 HTTP rules', `${count('dns')}/${count('l4')}/${count('http')}`);
    const catalog = await ctx.get(`${gw}/catalog`);
    ctx.check(catalog?.categories?.length > 0 && catalog.applications?.length > 0, 'the Gateway catalogue has categories and applications', '');
    await ctx.send('POST', `${gw}/rules`, { name: 'verify', filter: 'dns', action: 'isolate', traffic: 'dns.fqdn == "x.example"' }, { expect: 400 });

    // ---- Rules: one per filter, through its whole life -------------------------------------------------------------
    const samples = [
      { filter: 'dns', action: 'block', traffic: 'any(dns.domains[*] == "verify-gateway.example")', edited: 'allow' },
      { filter: 'l4', action: 'block', traffic: 'net.dst.port in {6881 6889}', edited: 'allow' },
      { filter: 'http', action: 'block', traffic: 'http.request.host == "verify-gateway.example"', edited: 'off' },
    ];
    for (const sample of samples) {
      const label = `a ${sample.filter} Gateway rule`;
      const created = await ctx.send('POST', `${gw}/rules`, { name: `verify ${sample.filter}`, filter: sample.filter, action: sample.action, traffic: sample.traffic }, { expect: 201 });
      const id = created?.rule?.id;
      ctx.check(id && created.rule.filter === sample.filter, `${label} is created`, JSON.stringify(created).slice(0, 160));
      if (!id) continue;
      const edited = await ctx.send('PUT', `${gw}/rules/${id}`, { name: `verify ${sample.filter} (edited)`, filter: sample.filter, action: sample.edited, traffic: sample.traffic });
      ctx.check(edited?.rule?.action === sample.edited, `${label} is edited`, JSON.stringify(edited).slice(0, 160));
      const off = await ctx.send('PATCH', `${gw}/rules/${id}`, { enabled: false });
      ctx.check(off?.rule?.enabled === false, `${label} is disabled`, '');
      const order = ((await ctx.get(`${gw}/rules`))?.rules ?? []).filter((rule: any) => rule.filter === sample.filter).map((rule: any) => rule.id);
      const moved = await ctx.send('POST', `${gw}/rules/reorder`, { filter: sample.filter, ids: [id, ...order.filter((other: string) => other !== id)] });
      const first = moved?.rules?.find((rule: any) => rule.filter === sample.filter);
      ctx.check(first?.id === id, `${label} moves to the top`, JSON.stringify(first).slice(0, 160));
      await ctx.send('POST', `${gw}/rules/reorder`, { filter: sample.filter, ids: order });
      await ctx.send('DELETE', `${gw}/rules/${id}`, undefined, { expect: 204 });
    }
    const after = await ctx.get(`${gw}/rules`);
    ctx.check(JSON.stringify(after?.rules?.map((rule: any) => [rule.id, rule.precedence])) === JSON.stringify(rules.rules.map((rule: any) => [rule.id, rule.precedence])),
      'the Gateway rules are back as they were', '');

    // ---- Lists -----------------------------------------------------------------------------------------------------
    const lists = (await ctx.get(`${gw}/lists`))?.lists ?? [];
    ctx.check(lists.length === 4, 'Northwind has 4 Gateway lists', JSON.stringify(lists.map((list: any) => list.name)));
    const emails = lists.find((list: any) => list.type === 'EMAIL');
    if (emails) {
      await ctx.send('PATCH', `${gw}/lists/${emails.id}/items`, { append: [{ value: 'not an email' }] }, { expect: 400 });
      const added = await ctx.send('PATCH', `${gw}/lists/${emails.id}/items`, { append: [{ value: 'verify@northwind.example' }] });
      ctx.check(added?.items?.some((item: any) => item.value === 'verify@northwind.example'), 'an item is appended to a Gateway list', '');
      const removed = await ctx.send('PATCH', `${gw}/lists/${emails.id}/items`, { remove: ['verify@northwind.example'] });
      ctx.check(removed?.list?.count === emails.count, 'the item is removed again', JSON.stringify(removed?.list).slice(0, 160));
    }

    // ---- Locations ---------------------------------------------------------------------------------------------------
    await ctx.send('POST', `${gw}/locations`, { name: 'verify', networks: ['192.0.2.0/16'] }, { expect: 400 });
    const location = await ctx.send('POST', `${gw}/locations`, { name: 'verify location', networks: ['192.0.2.0/24'] }, { expect: 201 });
    ctx.check(location?.location?.dohUrl && location.location.ipv4Destination, 'a Gateway location is created with its DNS endpoints', JSON.stringify(location).slice(0, 160));
    if (location?.location?.id) await ctx.send('DELETE', `${gw}/locations/${location.location.id}`, undefined, { expect: 204 });

    // ---- Settings ----------------------------------------------------------------------------------------------------
    const settings = (await ctx.get(`${gw}/settings`))?.settings;
    ctx.check(settings?.tlsDecrypt === true, 'Northwind decrypts TLS', JSON.stringify(settings).slice(0, 160));
    const changed = await ctx.send('PATCH', `${gw}/settings`, { activityLog: false });
    ctx.check(changed?.settings?.activityLog === false, 'Gateway activity logging is turned off', '');
    const restored = await ctx.send('PATCH', `${gw}/settings`, { activityLog: settings?.activityLog ?? true });
    ctx.check(restored?.settings?.activityLog === (settings?.activityLog ?? true), 'and restored', '');
  }
}
