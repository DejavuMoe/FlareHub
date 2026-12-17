import { selfSignedCertificate } from './self-signed';
import type { VerifyContext, VerifyZone } from './verify-lib';
import { verifyTrafficApps } from './verify-traffic-apps';

const FLAKY = 'flaky.example';
/** Reads that answer 502 on the flaky fixture zone (its zone settings fail upstream with a 500). */
const FLAKY_BROKEN = new Set(['ssl', 'cache/settings', 'terraform', 'waf/managed', 'ddos/http', 'security-events', 'firewall/access-rules', 'firewall/ua-rules',
  'firewall/lockdowns', 'hold', 'security-txt', 'client-security', 'api-shield', 'speed']);

const BIND_IMPORT = `; verify import
verify-import-a   300 IN A     192.0.2.211
verify-import-txt 300 IN TXT   "verify=import"
`;

/**
 * Zone area: every workbench tab of every zone (overview, DNS, SSL/TLS, cache, settings,
 * DNSSEC, rules, IP access rules, tweaks, snapshots, analytics, Terraform export), then one
 * representative write per tab on a scratch zone. Every write is undone.
 */
export async function verifyZones(ctx: VerifyContext): Promise<void> {
  // ---- Reads: every zone, every tab --------------------------------------------------------------
  for (const zone of ctx.zones) {
    const base = `/api/zones/${zone.cfZoneId}`;
    const flaky = zone.name === FLAKY;
    const read = (suffix: string) => ctx.get(`${base}/${suffix}`, flaky && FLAKY_BROKEN.has(suffix.split('?')[0]!) ? { expect: 502 } : undefined);

    const details = await read('details');
    ctx.check(details?.zone?.name === zone.name, `${zone.name}: details`, JSON.stringify(details).slice(0, 160));
    const dns = await read('dns');
    ctx.check(Array.isArray(dns?.records), `${zone.name}: DNS list`, JSON.stringify(dns).slice(0, 160));
    await read('dns?type=A');
    await read('dns?q=www');
    await read('dns/export?format=bind');
    await read('dns/export?format=json');
    const snapshots: any[] = (await read('snapshots?limit=20'))?.snapshots ?? [];
    for (const snapshot of snapshots.slice(0, 2)) {
      await ctx.get(`/api/snapshots/${snapshot.id}`);
      await ctx.get(`/api/snapshots/${snapshot.id}/diff`);
    }
    // Two snapshots of the same resource can be compared with each other.
    const sameResource = (a: any, b: any) => a.resourceType === b.resourceType && a.resourceKey === b.resourceKey;
    const newer = snapshots.find((s, i) => snapshots.slice(i + 1).some((older) => sameResource(s, older)));
    const older = newer ? snapshots.slice(snapshots.indexOf(newer) + 1).find((s) => sameResource(newer, s)) : undefined;
    if (newer && older) await ctx.get(`/api/snapshots/${newer.id}/diff?against=${older.id}`);

    const settings = await read('settings');
    await read('ssl');
    const certificates = await read('certificates');
    const origin = await read('origin-certificates');
    const custom = await read('custom-certificates');
    const pulls = await read('origin-pulls');
    const mtls = await read('client-certificates');
    ctx.check(Array.isArray(mtls?.certificates), `${zone.name}: client certificates`, JSON.stringify(mtls).slice(0, 160));
    ctx.check(Array.isArray(pulls?.associations) && !JSON.stringify(pulls).includes('PRIVATE KEY'), `${zone.name}: origin pulls without key material`, JSON.stringify(pulls).slice(0, 160));
    ctx.check(Array.isArray(custom?.certificates) && Array.isArray(custom?.keyless), `${zone.name}: custom certificates`, JSON.stringify(custom).slice(0, 160));
    ctx.check(Array.isArray(origin?.certificates), `${zone.name}: origin certificates`, JSON.stringify(origin).slice(0, 160));
    ctx.check(Array.isArray(certificates?.packs), `${zone.name}: edge certificates`, JSON.stringify(certificates).slice(0, 160));
    await read('cache/settings');
    const performance = await read('cache/performance');
    const features = ['cacheReserve', 'regionalTieredCache', 'argoSmartRouting', 'variants'];
    ctx.check(features.every((key) => typeof performance?.[key]?.available === 'boolean')
      && performance.regionalTieredCache.available === (performance.zone?.plan === 'enterprise'),
      `${zone.name}: cache performance`, JSON.stringify(performance).slice(0, 200));
    const speed = await read('speed');
    const lbAndChecks = [await read('load-balancing'), await read('health-checks')];
    ctx.check(lbAndChecks.every((entry) => typeof entry?.available === 'boolean'), `${zone.name}: load balancing and health checks`, JSON.stringify(lbAndChecks).slice(0, 160));
    if (!flaky) ctx.check(Array.isArray(speed?.pages) && Array.isArray(speed.regions) && speed.regions.some((r: any) => r.available)
      && speed.pages.every((page: any) => typeof page.url === 'string' && page.region?.value), `${zone.name}: speed tests`, JSON.stringify(speed).slice(0, 200));
    await read('dnssec');
    const scan = await read('dns/scan');
    ctx.check(Array.isArray(scan?.records), `${zone.name}: scanned DNS records`, JSON.stringify(scan).slice(0, 160));
    const dnsSettings = await read('dns-settings');
    ctx.check(typeof dnsSettings?.settings?.flattenAllCnames === 'boolean' && Array.isArray(dnsSettings?.nameServers), `${zone.name}: DNS settings`, JSON.stringify(dnsSettings).slice(0, 160));
    const transfers = await read('dns-settings/transfers');
    ctx.check(transfers && 'incoming' in transfers && 'outgoing' in transfers && !JSON.stringify(transfers).includes('secret'), `${zone.name}: zone transfers without TSIG secrets`, JSON.stringify(transfers).slice(0, 160));
    const accessRules = await read('firewall/access-rules');
    if (!flaky) ctx.check(Array.isArray(accessRules?.rules) && accessRules.rules.every((rule: any) => ['zone', 'account', 'user'].includes(rule.scope)),
      `${zone.name}: IP access rules`, JSON.stringify(accessRules).slice(0, 160));
    const uaRules = await read('firewall/ua-rules');
    if (!flaky) ctx.check(Array.isArray(uaRules?.rules) && typeof uaRules.limit === 'number' && uaRules.rules.every((rule: any) => typeof rule.userAgent === 'string'),
      `${zone.name}: user agent rules`, JSON.stringify(uaRules).slice(0, 160));
    const lockdowns = await read('firewall/lockdowns');
    if (!flaky) ctx.check(Array.isArray(lockdowns?.rules) && lockdowns.rules.length <= lockdowns.limit, `${zone.name}: Zone Lockdown rules`, JSON.stringify(lockdowns).slice(0, 160));
    const zoneHold = await read('hold');
    if (!flaky) ctx.check(['on', 'off', 'released'].includes(zoneHold?.hold?.state) && zoneHold.available === (zoneHold.zone?.plan === 'enterprise'),
      `${zone.name}: zone hold`, JSON.stringify(zoneHold).slice(0, 160));
    const securityTxt = await read('security-txt');
    if (!flaky) ctx.check(securityTxt?.url === `https://${zone.name}/.well-known/security.txt` && (securityTxt.securityTxt === null || securityTxt.securityTxt.contact.length > 0),
      `${zone.name}: security.txt`, JSON.stringify(securityTxt).slice(0, 160));
    const leaked = await read('leaked-credentials');
    ctx.check(typeof leaked?.enabled === 'boolean' && leaked.customAvailable === (leaked.zone?.plan === 'enterprise') && leaked.fields?.length === 5
      && (leaked.customAvailable ? Array.isArray(leaked.detections) : leaked.detections === null),
      `${zone.name}: leaked credentials detection`, JSON.stringify(leaked).slice(0, 160));
    const snippets = await read('snippets');
    const snippetLimit = ({ free: 0, pro: 25, business: 50, enterprise: 300 } as Record<string, number>)[snippets?.plan];
    if (!flaky) ctx.check(snippets?.limit === snippetLimit && Array.isArray(snippets.snippets) && Array.isArray(snippets.rules)
      && snippets.snippets.length <= snippets.limit && snippets.rules.every((rule: any) => snippets.snippets.some((item: any) => item.name === rule.snippet_name)),
      `${zone.name}: snippets`, JSON.stringify(snippets).slice(0, 160));
    const errorAssets = await read('error-assets');
    if (!flaky) ctx.check(errorAssets?.limit === snippetLimit && Array.isArray(errorAssets.assets) && Array.isArray(errorAssets.uses)
      && errorAssets.assets.length <= errorAssets.limit && errorAssets.uses.every((use: any) => errorAssets.assets.some((asset: any) => asset.name === use.asset)),
      `${zone.name}: custom error assets`, JSON.stringify(errorAssets).slice(0, 160));
    const errorPages = await read('error-pages');
    if (!flaky) ctx.check(errorPages?.available === (errorPages?.plan !== 'free') && Array.isArray(errorPages.pages)
      && errorPages.pages.length === (errorPages.available ? 10 : 0)
      && errorPages.pages.every((page: any) => ['default', 'customized'].includes(page.state) && Array.isArray(page.required_tokens)),
      `${zone.name}: error pages`, JSON.stringify(errorPages).slice(0, 160));
    const managed = await read('managed-transforms');
    if (!flaky) ctx.check(Array.isArray(managed?.transforms) && managed.transforms.length > 0
      && managed.transforms.every((t: any) => ['request', 'response'].includes(t.direction) && typeof t.enabled === 'boolean' && !(t.enabled && t.has_conflict)),
      `${zone.name}: managed transforms`, JSON.stringify(managed).slice(0, 160));
    const normalization = await read('url-normalization');
    if (!flaky) ctx.check(['cloudflare', 'rfc3986'].includes(normalization?.type) && ['incoming', 'both', 'none'].includes(normalization?.scope),
      `${zone.name}: URL normalization`, JSON.stringify(normalization).slice(0, 160));
    const pageRules = await read('page-rules');
    const pageRuleLimit = ({ free: 3, pro: 20, business: 50, enterprise: 125 } as Record<string, number>)[pageRules?.plan];
    if (!flaky) ctx.check(pageRules?.limit === pageRuleLimit && Array.isArray(pageRules.rules)
      && pageRules.rules.every((rule: any, i: number) => typeof rule.pattern === 'string' && Array.isArray(rule.actions) && ['active', 'disabled'].includes(rule.status)
        && (i === 0 || pageRules.rules[i - 1].priority >= rule.priority)),
      `${zone.name}: page rules`, JSON.stringify(pageRules).slice(0, 160));
    const clientSide = await read('client-security');
    const listOk = (list: any) => list?.available === true ? Array.isArray(list.items) && list.total >= list.items.length
      : ['plan', 'not_entitled'].includes(list?.reason);
    if (!flaky) ctx.check(typeof clientSide?.settings?.enabled === 'boolean' && ['scripts', 'connections', 'cookies', 'policies'].every((key) => listOk(clientSide[key]))
      && clientSide.connections.available === ['business', 'enterprise'].includes(clientSide.zone?.plan),
      `${zone.name}: client-side security`, JSON.stringify(clientSide).slice(0, 160));
    const apiShield = await read('api-shield');
    if (!flaky) ctx.check(typeof apiShield?.limits?.endpoints === 'number' && ['operations', 'discovery', 'schemas'].every((key) => listOk(apiShield[key]))
      && !JSON.stringify(apiShield.schemas).includes('"source"'),
      `${zone.name}: API Shield`, JSON.stringify(apiShield).slice(0, 160));
    const waf = await read('waf/managed');
    if (!flaky) ctx.check(Array.isArray(waf?.rulesets) && Array.isArray(waf?.deployments) && Array.isArray(waf?.exceptions), `${zone.name}: WAF managed rules`, JSON.stringify(waf).slice(0, 160));
    const bots = await read('bots');
    ctx.check(['fight_mode', 'sbfm_pro', 'sbfm_biz', 'enterprise'].includes(bots?.variant) && bots.settings && typeof bots.settings === 'object',
      `${zone.name}: bot protection`, JSON.stringify(bots).slice(0, 160));
    const ddos = await read('ddos/http');
    if (!flaky) ctx.check(Array.isArray(ddos?.overrides) && typeof ddos?.managed?.id === 'string', `${zone.name}: HTTP DDoS overrides`, JSON.stringify(ddos).slice(0, 160));
    const events = await read('security-events?range=24h');
    if (!flaky) ctx.check(events?.available === true && Array.isArray(events.series) && Array.isArray(events.events) && typeof events.total === 'number',
      `${zone.name}: security events`, JSON.stringify(events).slice(0, 160));
    const rulesets = await read('rulesets');
    const tweaks = await read('tweaks');
    for (const range of ['24h', '7d', '30d']) {
      const analytics = await read(`analytics?range=${range}`);
      ctx.check(analytics && typeof analytics === 'object', `${zone.name}: analytics ${range}`);
    }
    await read('analytics/archive-policy');
    const breakdown = await read('analytics/breakdown');
    const traffic = breakdown?.total?.requests > 0;
    ctx.check(breakdown?.breakdowns && ['country', 'host', 'path', 'status', 'cache', 'colo'].every((key) => Array.isArray(breakdown.breakdowns[key]) && (breakdown.breakdowns[key].length > 0) === traffic),
      `${zone.name}: HTTP breakdowns`, JSON.stringify(breakdown).slice(0, 160));
    await read('terraform');
    await read('terraform?include=dns,settings,rulesets');

    if (flaky) {
      // The page still renders: per-item errors instead of a failed request.
      const failedSettings = (settings?.settings ?? []).filter((s: any) => s.error).length;
      ctx.check(failedSettings > 0, 'flaky.example: settings carry per-item errors', `got ${failedSettings}`);
      ctx.check(JSON.stringify(rulesets ?? {}).includes('error'), 'flaky.example: rulesets carry per-phase errors');
      ctx.check(JSON.stringify(tweaks ?? {}).includes('error'), 'flaky.example: tweaks carry per-item errors');
    }
  }

  // ---- Fixture zones the UI needs for its edge states -------------------------------------------------
  const pending = ctx.zones.filter((z) => z.status === 'pending');
  ctx.check(pending.length === 1 && pending[0]!.name === 'northwind-launch.example', 'one pending zone (activation banner)', pending.map((z) => z.name).join(','));
  ctx.check(ctx.zones.some((z) => z.paused), 'one paused zone');
  const empty = (await ctx.get(`/api/zones/${ctx.zone('kite-sandbox.example').cfZoneId}/dns`))?.records ?? [];
  ctx.check(empty.length === 0, 'kite-sandbox.example has no DNS records (empty state)', `got ${empty.length}`);
  await ctx.send('PUT', `/api/zones/${pending[0]?.cfZoneId}/activation-check`);

  // ---- Cache performance: Argo, variants and a Cache Reserve clear on the Enterprise apex, all restored ----------
  await ctx.section('zone:cache-performance', async () => {
    const apex = ctx.zone('northwind.example');
    const base = `/api/zones/${apex.cfZoneId}/cache`;
    const before = await ctx.get(`${base}/performance`);
    ctx.check(before?.variants?.available && before.regionalTieredCache?.available, 'the Enterprise apex has variants and Regional Tiered Cache', JSON.stringify(before).slice(0, 200));
    const argo = before?.argoSmartRouting?.value === 'on' ? 'off' : 'on';
    const flipped = await ctx.send('PATCH', `${base}/performance`, { argoSmartRouting: argo, regionalTieredCache: before?.regionalTieredCache?.value === 'on' ? 'off' : 'on' });
    ctx.check(flipped?.results?.length === 2 && flipped.results.every((r: any) => r.ok && r.snapshotId), 'Argo and Regional Tiered Cache change with snapshots', JSON.stringify(flipped).slice(0, 200));
    await ctx.send('PATCH', `${base}/performance`, { argoSmartRouting: before?.argoSmartRouting?.value, regionalTieredCache: before?.regionalTieredCache?.value });

    await ctx.send('PUT', `${base}/variants`, { value: { webp: ['image/avif'] } });
    const variants = await ctx.get(`${base}/performance`);
    ctx.check(JSON.stringify(variants?.variants?.value) === '{"webp":["image/avif"]}', 'cache variants are replaced', JSON.stringify(variants?.variants));
    await ctx.send('PUT', `${base}/variants`, { value: before?.variants?.value ?? null });

    await ctx.send('POST', `${base}/reserve/clear`, undefined, { expect: 409 });
    const free = ctx.zone('northwind-labs.example');
    await ctx.send('PATCH', `/api/zones/${free.cfZoneId}/cache/performance`, { regionalTieredCache: 'on' }, { expect: 403 });
    await ctx.send('PUT', `/api/zones/${free.cfZoneId}/cache/variants`, { value: null }, { expect: 403 });
  });

  // ---- Load Balancing: a pool and a load balancer on the apex, their health, both removed; Health Checks ----------
  await ctx.section('zone:load-balancing', async () => {
    const apex = ctx.zone('northwind.example');
    const zoneBase = `/api/zones/${apex.cfZoneId}/load-balancing`;
    const accountBase = `/api/accounts/${apex.cfAccountId}/load-balancing`;
    const before = await ctx.get(zoneBase);
    ctx.check(before?.loadBalancers?.length === 1 && before.pools?.some((pool: any) => pool.health?.state === 'degraded'), 'the apex load balancer, one of its pools degraded', JSON.stringify(before).slice(0, 200));
    const events = await ctx.get(`${zoneBase}/events`);
    ctx.check(events?.available && events.events.length > 0, 'the apex pools have health events', JSON.stringify(events).slice(0, 160));
    const refused = await ctx.get(`/api/zones/${ctx.zone('aurora-studio.example').cfZoneId}/load-balancing`);
    ctx.check(refused?.available === false && refused.message, 'an account without the add-on is not entitled', JSON.stringify(refused).slice(0, 160));
    const monitorId = (await ctx.get(accountBase))?.monitors?.[0]?.id;
    const pool = await ctx.send('POST', `${accountBase}/pools`, {
      name: 'verify-pool', monitorId, origins: [{ name: 'verify-1', address: '192.0.2.61' }, { name: 'verify-2', address: '192.0.2.62' }],
    }, { expect: 201 });
    const poolId = pool?.pool?.id;
    ctx.check(poolId && monitorId, 'a two-origin pool is created with the monitor', JSON.stringify(pool).slice(0, 160));
    if (poolId) {
      const lb = await ctx.send('POST', `${zoneBase}/load-balancers`, { name: `verify-lb.${apex.name}`, defaultPools: [poolId], fallbackPool: poolId }, { expect: 201 });
      const health = (await ctx.get(`${accountBase}/pools/${poolId}/health`))?.health;
      ctx.check(health?.state === 'healthy' && health.origins.length === 2, 'the new pool reports two healthy origins', JSON.stringify(health).slice(0, 200));
      const after = await ctx.get(zoneBase);
      ctx.check(after?.loadBalancers?.some((item: any) => item.id === lb?.loadBalancer?.id) && after.pools.some((item: any) => item.id === poolId && item.health),
        'the new load balancer lists its pool with health', JSON.stringify(after?.loadBalancers?.map((item: any) => item.name)));
      if (lb?.loadBalancer?.id) await ctx.send('DELETE', `${zoneBase}/load-balancers/${lb.loadBalancer.id}`, undefined, { expect: 204 });
      await ctx.send('DELETE', `${accountBase}/pools/${poolId}`, undefined, { expect: 204 });
    }
    const checks = (await ctx.get(`/api/zones/${apex.cfZoneId}/health-checks`))?.checks ?? [];
    ctx.check(checks.some((check: any) => check.status === 'unhealthy' && check.failureReason), 'a failing health check shows its reason', JSON.stringify(checks).slice(0, 160));
    const free = await ctx.get(`/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/health-checks`);
    ctx.check(free?.available === false, 'Health Checks are refused on a Free zone', JSON.stringify(free).slice(0, 160));
  });

  // ---- Observatory: a test, a schedule and the history, all removed again -------------------------------------
  await ctx.section('zone:http-breakdown', async () => {
    const apex = ctx.zone('northwind.example');
    const base = `/api/zones/${apex.cfZoneId}/analytics/breakdown`;
    const day = await ctx.get(base);
    const week = await ctx.get(`${base}?range=7d`);
    ctx.check(week?.total?.requests > day?.total?.requests * 4, 'seven days of breakdowns hold more traffic than one', `${week?.total?.requests} vs ${day?.total?.requests}`);
    const us = await ctx.get(`${base}?filter=country:US`);
    ctx.check(us?.breakdowns?.country?.length === 1 && us.breakdowns.country[0].value === 'US' && us.total.requests < day.total.requests,
      'a country filter narrows every breakdown', JSON.stringify(us?.total));
    const notFound = await ctx.get(`${base}?filter=${encodeURIComponent('status:404')}`);
    ctx.check(notFound?.breakdowns?.status?.[0]?.value === '404', 'a status filter keeps that status', JSON.stringify(notFound?.breakdowns?.status));
    await ctx.get(`${base}?filter=planet:mars`, { expect: 400 });
    await ctx.get(`${base}?range=30d`, { expect: 400 });
  });

  await ctx.section('zone:speed', async () => {
    const cdn = ctx.zone('northwind-cdn.example');
    const base = `/api/zones/${cdn.cfZoneId}/speed`;
    const page = `${cdn.name}/verify`;
    const query = `?url=${encodeURIComponent(page)}&region=us-east1`;
    const started = await ctx.send('POST', `${base}/tests`, { url: `https://${page}`, region: 'us-east1' }, { expect: 201 });
    ctx.check(started?.test?.url === page && started.test.mobile?.state === 'RUNNING', 'a speed test starts for a page of the zone', JSON.stringify(started).slice(0, 200));
    await ctx.send('POST', `${base}/tests`, { url: 'example.org', region: 'us-east1' }, { expect: 400 });
    const history = await ctx.get(`${base}/tests${query}`);
    ctx.check(history?.tests?.length === 1, 'the new page has one test', JSON.stringify(history).slice(0, 200));
    const scheduled = await ctx.send('POST', `${base}/schedule`, { url: page, region: 'us-east1' }, { expect: 201 });
    ctx.check(scheduled?.frequency === 'DAILY', 'a Pro page is scheduled daily', JSON.stringify(scheduled).slice(0, 200));
    await ctx.send('DELETE', `${base}/schedule${query}`, undefined, { expect: 204 });
    const deleted = await ctx.send('DELETE', `${base}/tests${query}`);
    ctx.check(deleted?.deleted === 2, 'deleting the history removes both tests', JSON.stringify(deleted));
    const after = await ctx.get(base);
    ctx.check(!after?.pages?.some((item: any) => item.url === page), 'the page is gone once it has no tests and no schedule');
  });

  // ---- Edge certificates: order, validate, delete -------------------------------------------------------------
  await ctx.section('zone:certificates', async () => {
    const paid = ctx.zone('northwind-cdn.example');
    const base = `/api/zones/${paid.cfZoneId}/certificates`;
    const before: any[] = (await ctx.get(base)).packs;
    ctx.check(before.some((pack) => pack.type === 'universal' && !pack.deletable), 'the Universal pack is listed and cannot be deleted');
    await ctx.send('POST', `${base}/packs`, { hosts: [`www.${paid.name}`] }, { expect: 400 });
    const ordered = (await ctx.send('POST', `${base}/packs`, { hosts: [paid.name, `*.verify.${paid.name}`] }, { expect: 201 }))?.pack;
    ctx.check(ordered?.status === 'pending_validation' && ordered.validationRecords?.length === 2, 'a new order waits for validation', JSON.stringify(ordered).slice(0, 200));
    if (ordered) {
      const validated = (await ctx.send('POST', `${base}/packs/${ordered.id}/revalidate`))?.pack;
      ctx.check(validated?.status === 'active' && validated.expiresOn, 'restarting validation issues the certificate');
      await ctx.send('DELETE', `${base}/packs/${ordered.id}`, undefined, { expect: 409 });
      await ctx.send('DELETE', `${base}/packs/${ordered.id}?confirm=true`);
    }
    ctx.check((await ctx.get(base)).packs.length === before.length, 'the ordered pack is gone after the delete');
    ctx.check((await ctx.get(base)).quota?.allocated > 0, 'a paid zone reports its advanced certificate allowance');
    // Total TLS: on with another authority, then back; the change is snapshotted like every other setting.
    const ssl = `/api/zones/${paid.cfZoneId}/ssl`;
    const tlsBefore = (await ctx.get(ssl)).totalTls;
    const switched = await ctx.send('PATCH', ssl, { totalTls: { enabled: !tlsBefore?.enabled, certificateAuthority: 'lets_encrypt' } });
    ctx.check(switched?.results?.[0]?.ok && switched.results[0].snapshotId, 'Total TLS changes are snapshotted', JSON.stringify(switched).slice(0, 200));
    ctx.check((await ctx.get(ssl)).totalTls?.certificateAuthority === 'lets_encrypt', 'Total TLS reports the new authority');
    await ctx.send('PATCH', ssl, { totalTls: { enabled: Boolean(tlsBefore?.enabled), certificateAuthority: tlsBefore?.certificateAuthority ?? 'google' } });
    await ctx.send('PATCH', ssl, { originPulls: 'off' }, { expect: 409 });
    // Without the paid add-on Cloudflare refuses the order; the refusal has to reach the caller.
    const free = ctx.zone('northwind-labs.example');
    const refused = await ctx.request('POST', `/api/zones/${free.cfZoneId}/certificates/packs`, { hosts: [free.name] });
    ctx.check((await ctx.get(`/api/zones/${free.cfZoneId}/ssl`)).totalTls === null, 'Total TLS reads as unavailable without the add-on');
    ctx.check((await ctx.get(`/api/zones/${free.cfZoneId}/certificates`)).quota?.allocated === 0, 'a zone without the add-on has no allowance');
    ctx.check(refused.status === 502 && /Advanced Certificate Manager/.test(refused.body?.error ?? ''), 'a zone without the add-on is refused', JSON.stringify(refused.body).slice(0, 200));
  });

  // ---- Origin CA: issue, list, revoke ---------------------------------------------------------------------------
  await ctx.section('zone:origin-ca', async () => {
    const zone = ctx.zone('northwind-cdn.example');
    const base = `/api/zones/${zone.cfZoneId}/origin-certificates`;
    const before: any[] = (await ctx.get(base)).certificates;
    await ctx.send('POST', base, { hostnames: ['not-this-zone.example'] }, { expect: 400 });
    const issued = await ctx.send('POST', base, { hostnames: [zone.name, `*.${zone.name}`], keyType: 'ecc', validityDays: 90 }, { expect: 201 });
    ctx.check(/BEGIN CERTIFICATE/.test(issued?.pem ?? '') && /BEGIN PRIVATE KEY/.test(issued?.privateKey ?? ''), 'issuing returns the certificate and its key');
    const listed: any[] = (await ctx.get(base)).certificates;
    ctx.check(listed.length === before.length + 1 && listed.every((cert) => !('privateKey' in cert) && !('pem' in cert)), 'the list never carries key material');
    if (issued?.certificate?.id) {
      await ctx.send('DELETE', `${base}/${issued.certificate.id}`, undefined, { expect: 409 });
      await ctx.send('DELETE', `${base}/${issued.certificate.id}?confirm=true`);
      // A certificate of another zone cannot be revoked from here.
      const other = (await ctx.get(`/api/zones/${ctx.zone('northwind.example').cfZoneId}/origin-certificates`)).certificates[0];
      if (other) await ctx.send('DELETE', `${base}/${other.id}?confirm=true`, undefined, { expect: 404 });
    }
    ctx.check((await ctx.get(base)).certificates.length === before.length, 'the issued certificate is gone after revoking');
  });

  // ---- Custom certificates: upload, reorder, replace, delete; Keyless read-only -------------------------------
  await ctx.section('zone:custom-certificates', async () => {
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/custom-certificates`;
    const before = await ctx.get(base);
    ctx.check(before.available && before.quota > 0, 'an Enterprise zone has a custom certificate allowance', JSON.stringify(before).slice(0, 160));
    ctx.check(before.keyless.length > 0 && before.certificates.some((cert: any) => cert.keylessServer), 'Keyless SSL servers are listed for Enterprise');
    const free = await ctx.get(`/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/custom-certificates`);
    ctx.check(!free.available && free.quota === 0 && free.keyless.length === 0, 'a Free zone reads as unavailable, without asking for Keyless');

    const pair = selfSignedCertificate([`verify.${zone.name}`]);
    const mismatch = await ctx.request('POST', base, { certificate: pair.certificate, privateKey: selfSignedCertificate([zone.name]).privateKey });
    ctx.check(mismatch.status === 400 && mismatch.body?.code === 'key_mismatch', 'a key of another certificate is refused before Cloudflare', JSON.stringify(mismatch.body).slice(0, 160));
    const foreign = selfSignedCertificate(['elsewhere.example']);
    ctx.check((await ctx.request('POST', base, foreign)).body?.code === 'certificate_foreign', 'a certificate for another domain is refused');
    const uploaded = (await ctx.send('POST', base, { ...pair, bundleMethod: 'optimal' }, { expect: 201 }))?.certificate;
    ctx.check(uploaded?.hosts?.[0] === `verify.${zone.name}` && !JSON.stringify(uploaded).includes('PRIVATE'), 'the upload is listed without its key');
    if (uploaded) {
      const ids: string[] = (await ctx.get(base)).certificates.map((cert: any) => cert.id);
      const reordered = await ctx.send('PUT', `${base}/priority`, { order: [uploaded.id, ...ids.filter((id) => id !== uploaded.id)] });
      ctx.check(reordered?.certificates?.[0]?.id === uploaded.id && reordered.certificates[0].priority === 1, 'reordering puts the certificate first');
      await ctx.send('PUT', `${base}/priority`, { order: ids });
      const renewed = selfSignedCertificate([`verify.${zone.name}`]);
      const replaced = (await ctx.send('PATCH', `${base}/${uploaded.id}`, renewed))?.certificate;
      ctx.check(replaced?.id && replaced.id !== uploaded.id, 'replacing a modern certificate gives it a new id');
      const id = replaced?.id ?? uploaded.id;
      await ctx.send('DELETE', `${base}/${id}`, undefined, { expect: 409 });
      await ctx.send('DELETE', `${base}/${id}?confirm=true`);
    }
    ctx.check((await ctx.get(base)).certificates.length === before.certificates.length, 'the uploaded certificate is gone after the delete');
  });

  // ---- Authenticated Origin Pulls with own certificates ----------------------------------------------------------
  await ctx.section('zone:origin-pulls', async () => {
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/origin-pulls`;
    const before = await ctx.get(base);
    ctx.check(before.zoneLevel.enabled === true && before.zoneCertificates.length > 0, 'the zone level is on with its own certificate');
    ctx.check(before.associations.some((a: any) => a.enabled === false), 'a hostname that is switched off is listed');
    await ctx.send('PUT', `${base}/zone-level`, { enabled: false }, { expect: 409 });

    const pair = selfSignedCertificate(['origin-client.internal']);
    const mismatch = await ctx.request('POST', `${base}/hostname-certificates`, { certificate: pair.certificate, privateKey: selfSignedCertificate(['x.internal']).privateKey });
    ctx.check(mismatch.body?.code === 'key_mismatch', 'a mismatched pair is refused before Cloudflare');
    const uploaded = (await ctx.send('POST', `${base}/hostname-certificates`, pair, { expect: 201 }))?.certificate;
    ctx.check(uploaded?.id && !JSON.stringify(uploaded).includes('PRIVATE'), 'the uploaded certificate comes back without its key');
    if (uploaded) {
      const hostname = `verify-aop.${zone.name}`;
      await ctx.send('PUT', `${base}/hostnames`, { config: [{ hostname: 'www.elsewhere.example', certificateId: uploaded.id, enabled: true }] }, { expect: 400 });
      await ctx.send('PUT', `${base}/hostnames`, { config: [{ hostname, certificateId: uploaded.id, enabled: true }] });
      ctx.check((await ctx.get(base)).associations.some((a: any) => a.hostname === hostname && a.certificateId === uploaded.id), 'the hostname uses the new certificate');
      const inUse = await ctx.request('DELETE', `${base}/hostname-certificates/${uploaded.id}?confirm=true`);
      ctx.check(inUse.status === 409 && inUse.body?.code === 'certificate_in_use', 'a certificate still in use is not deleted');
      await ctx.send('PUT', `${base}/hostnames`, { config: [{ hostname, certificateId: uploaded.id, enabled: null }] }, { expect: 409 });
      await ctx.send('PUT', `${base}/hostnames?confirm=true`, { config: [{ hostname, certificateId: uploaded.id, enabled: null }] });
      await ctx.send('DELETE', `${base}/hostname-certificates/${uploaded.id}?confirm=true`);
    }
    const after = await ctx.get(base);
    ctx.check(after.hostnameCertificates.length === before.hostnameCertificates.length && after.associations.length === before.associations.length, 'everything added is gone again');
  });

  // ---- mTLS client certificates: issue, revoke and undo, hostnames ---------------------------------------------
  await ctx.section('zone:client-certificates', async () => {
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/client-certificates`;
    const before = await ctx.get(base);
    ctx.check(before.certificates.some((cert: any) => cert.status === 'revoked') && before.hostnames?.length === 2, 'the fixture has a revoked certificate and two hostnames');
    await ctx.send('POST', base, { commonName: 'verify-device', validityDays: 0 }, { expect: 400 });
    const issued = await ctx.send('POST', base, { commonName: 'verify-device', keyType: 'ecc', validityDays: 30 }, { expect: 201 });
    ctx.check(issued?.certificate?.commonName === 'verify-device' && /BEGIN PRIVATE KEY/.test(issued.privateKey ?? ''), 'a generated certificate carries its CN and its key, once');
    const id = issued?.certificate?.id;
    if (id) {
      ctx.check(!JSON.stringify(await ctx.get(base)).includes('PRIVATE KEY'), 'the list never carries a key');
      await ctx.send('DELETE', `${base}/${id}`, undefined, { expect: 409 });
      const revoked = await ctx.send('DELETE', `${base}/${id}?confirm=true`);
      ctx.check(revoked?.certificate?.status === 'pending_revocation', 'revoking starts with pending_revocation');
      const back = await ctx.send('POST', `${base}/${id}/reactivate`, {});
      ctx.check(back?.certificate?.status === 'active', 'a pending revocation can be undone');
      await ctx.send('DELETE', `${base}/${id}?confirm=true`);
    }
    const hostnames: string[] = before.hostnames ?? [];
    await ctx.send('PUT', `${base}/hostnames`, { hostnames: [...hostnames, 'www.elsewhere.example'] }, { expect: 400 });
    const added = await ctx.send('PUT', `${base}/hostnames`, { hostnames: [...hostnames, `verify-mtls.${zone.name}`] });
    ctx.check(added?.hostnames?.includes(`verify-mtls.${zone.name}`), 'a hostname of the zone is added');
    await ctx.send('PUT', `${base}/hostnames`, { hostnames }, { expect: 409 });
    await ctx.send('PUT', `${base}/hostnames?confirm=true`, { hostnames });
    ctx.check((await ctx.get(base)).hostnames?.length === hostnames.length, 'the hostnames are back as they were');
  });

  // ---- Custom hostnames (Cloudflare for SaaS): every zone answers (Aurora's as unavailable); on Northwind a hostname
  // is added for a customer and followed until its certificate is active, re-validated, edited and deleted; the
  // fallback origin is replaced and put back.
  await ctx.section('zone:custom-hostnames', async () => {
    for (const each of ctx.zones) {
      const listed = await ctx.get(`/api/zones/${each.cfZoneId}/custom-hostnames`);
      const aurora = each.cfAccountId === ctx.account('Aurora Studio').cfAccountId;
      ctx.check(aurora ? listed?.available === false && listed.reason : listed?.available === true, `${each.name}: custom hostnames${aurora ? ' unavailable (no SaaS)' : ''}`, JSON.stringify(listed).slice(0, 160));
    }
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/custom-hostnames`;
    const before = await ctx.get(base);
    const phases = (before?.hostnames ?? []).map((item: any) => item.ssl?.status).sort().join(',');
    ctx.check(before?.total === 4 && phases.includes('active') && phases.includes('validation_timed_out'), 'Northwind serves four SaaS customers, one failed', phases);
    await ctx.send('POST', base, { hostname: 'not a host', ssl: { method: 'txt' } }, { expect: 400 });
    const created = (await ctx.send('POST', base, { hostname: 'verify.saas-customer.example', ssl: { method: 'http', certificateAuthority: 'google' } }, { expect: 201 }))?.hostname;
    ctx.check(created?.ownershipVerificationHttp?.url && created.ssl?.validationRecords?.[0]?.httpUrl, 'a new hostname comes with its ownership and validation records', JSON.stringify(created).slice(0, 200));
    if (created?.id) {
      let current = created;
      for (let i = 0; i < 8 && current?.ssl?.status !== 'active'; i++) current = (await ctx.get(`${base}/${created.id}`))?.hostname;
      ctx.check(current?.status === 'active' && current.ssl?.status === 'active', 'the hostname is followed until its certificate is issued', JSON.stringify(current?.ssl).slice(0, 160));
      const revalidated = (await ctx.send('POST', `${base}/${created.id}/revalidate`))?.hostname;
      ctx.check(revalidated?.ssl?.method === 'http', 're-validation keeps the validation method');
      const edited = (await ctx.send('PATCH', `${base}/${created.id}`, { customOriginServer: `eu-origin.${zone.name}`, ssl: { method: 'http', minTlsVersion: '1.2' } }))?.hostname;
      ctx.check(edited?.customOriginServer === `eu-origin.${zone.name}` && edited.ssl?.minTlsVersion === '1.2', 'a hostname gets a custom origin and a minimum TLS version');
      await ctx.send('PATCH', `${base}/${created.id}`, { customOriginServer: 'origin.elsewhere.example' }, { expect: 502 });
      await ctx.send('DELETE', `${base}/${created.id}`, undefined, { expect: 204 });
    }
    const fallback = (await ctx.get(`${base}/fallback-origin`))?.fallbackOrigin;
    ctx.check(fallback?.origin && fallback.status === 'active', 'the fallback origin is active', JSON.stringify(fallback));
    if (fallback?.origin) {
      await ctx.send('PUT', `${base}/fallback-origin`, { origin: `verify-fallback.${zone.name}` });
      await ctx.send('PUT', `${base}/fallback-origin`, { origin: fallback.origin });
    }
    ctx.check((await ctx.get(base))?.total === 4, 'the custom hostnames are back as they were');
  });

  // ---- Logpush: every zone answers (below Enterprise as unavailable); on Northwind a destination is checked, an
  // ownership challenge run, a job created, toggled and deleted, and Instant Logs stream a request.
  await ctx.section('zone:logpush', async () => {
    for (const each of ctx.zones) {
      const listed = await ctx.get(`/api/zones/${each.cfZoneId}/logpush`);
      ctx.check(Array.isArray(listed?.jobs) && !/secret-access-key=(?!REDACTED)|DD-API-KEY=(?!REDACTED)/.test(JSON.stringify(listed)), `${each.name}: Logpush jobs, redacted`, JSON.stringify(listed).slice(0, 160));
    }
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/logpush`;
    const before = await ctx.get(base);
    ctx.check(before?.jobs?.length === 2 && before.jobs.some((job: any) => job.errorMessage), 'Northwind pushes two jobs, one failing', JSON.stringify(before?.jobs?.map((job: any) => job.name)));
    const fields = (await ctx.get(`${base}/datasets/http_requests/fields`))?.fields ?? [];
    ctx.check(fields.some((field: any) => field.name === 'ClientIP'), 'dataset fields are listed');
    await ctx.get(`${base}/datasets/audit_logs/fields`, { expect: 400 });
    const destination = 'gs://verify-logpush/http/{DATE}';
    const check = await ctx.send('POST', `${base}/destination/check`, { destination });
    ctx.check(check?.valid && check.ownershipRequired, 'a GCS destination is valid and needs an ownership challenge', JSON.stringify(check));
    const challenge = await ctx.send('POST', `${base}/ownership`, { destination });
    const token = /contains (\S+)$/.exec(challenge?.message ?? '')?.[1] ?? '';
    ctx.check(challenge?.filename && token, 'Cloudflare writes an ownership challenge file', JSON.stringify(challenge));
    ctx.check((await ctx.send('POST', `${base}/ownership/validate`, { destination, challenge: token }))?.valid === true, 'the challenge token validates');
    await ctx.send('POST', `${base}/jobs`, { dataset: 'http_requests', destination, fields: ['ClientIP', 'RayID'] }, { expect: 502 });
    const job = (await ctx.send('POST', `${base}/jobs`, { dataset: 'http_requests', destination, ownershipChallenge: token, fields: ['ClientIP', 'RayID'], name: 'verify-job' }, { expect: 201 }))?.job;
    ctx.check(job?.id && job.enabled, 'a job is created behind the challenge', JSON.stringify(job).slice(0, 160));
    if (job?.id) {
      const off = (await ctx.send('PUT', `${base}/jobs/${job.id}`, { enabled: false }))?.job;
      ctx.check(off?.enabled === false, 'a job is turned off');
      await ctx.send('DELETE', `${base}/jobs/${job.id}`, undefined, { expect: 204 });
    }
    ctx.check((await ctx.get(base))?.jobs?.length === 2, 'the Logpush jobs are back as they were');

    const hangUp = new AbortController();
    const timer = setTimeout(() => hangUp.abort(), 8_000);
    let seen = '';
    try {
      const res = await fetch(`${ctx.baseUrl}${base}/instant-logs/stream?sample=1`, { headers: { Cookie: ctx.cookie() }, signal: hangUp.signal });
      const reader = res.body!.getReader();
      while (!seen.includes('event: log')) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += new TextDecoder().decode(value);
      }
      await reader.cancel();
    } catch (err) {
      seen += String(err);
    } finally {
      clearTimeout(timer);
      hangUp.abort();
    }
    ctx.check(seen.includes('event: ready') && seen.includes('event: log'), 'Instant Logs stream a request', seen.slice(0, 160));
  });

  // ---- DNS settings: plan limits, SOA, nameservers -------------------------------------------------------------
  await ctx.section('zone:dns-settings', async () => {
    const free = ctx.zone('northwind-labs.example');
    const freeBase = `/api/zones/${free.cfZoneId}/dns-settings`;
    // Cloudflare decides what a plan allows; its refusal comes back as an upstream error.
    await ctx.send('PATCH', freeBase, { flattenAllCnames: true }, { expect: 502 });
    await ctx.send('PATCH', freeBase, { nsTtl: 3600 }, { expect: 502 });
    const multi = await ctx.send('PATCH', freeBase, { multiProvider: true });
    ctx.check(multi?.settings?.multiProvider === true, 'multi-provider DNS can be turned on on any plan');
    await ctx.send('PATCH', freeBase, { multiProvider: false });

    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/dns-settings`;
    const before = await ctx.get(base);
    ctx.check(before?.customNameservers?.length === 2, 'the account has one custom nameserver set of two');
    const soa = await ctx.send('PATCH', base, { soa: { rname: 'hostmaster.northwind.example', ttl: 7200 } });
    ctx.check(soa?.settings?.soa?.rname === 'hostmaster.northwind.example' && soa?.settings?.soa?.refresh === before?.settings?.soa?.refresh, 'an SOA edit keeps the other fields');
    await ctx.send('PATCH', base, { soa: before.settings.soa });
    await ctx.send('PATCH', base, { nameservers: { type: 'custom.account', nsSet: 1 } }, { expect: 409 });
    const custom = await ctx.send('PATCH', `${base}?confirm=true`, { nameservers: { type: 'custom.account', nsSet: 1 } });
    ctx.check(custom?.settings?.nameservers?.type === 'custom.account', 'the zone switches to the account nameservers');
    await ctx.send('PATCH', `${base}?confirm=true`, { nameservers: { type: 'cloudflare.standard' } });
    ctx.check((await ctx.get(base))?.settings?.nameservers?.type === 'cloudflare.standard', 'and back to Cloudflare\'s');
  });

  // ---- Account custom nameservers and zone transfers ---------------------------------------------------------------
  await ctx.section('zone:dns-nameservers', async () => {
    const zone = ctx.zone('northwind.example');
    const settingsBase = `/api/zones/${zone.cfZoneId}/dns-settings`;
    const accountBase = `/api/accounts/${zone.cfAccountId}/dns/custom-nameservers`;
    const before: any[] = (await ctx.get(accountBase))?.nameservers ?? [];
    ctx.check(before.length === 2, 'Northwind has two custom nameservers', JSON.stringify(before).slice(0, 160));
    // Cloudflare decides which names are allowed; its refusals arrive as upstream errors.
    await ctx.send('POST', accountBase, { name: 'ns.elsewhere.example', set: 2 }, { expect: 502 });
    const added = await ctx.send('POST', accountBase, { name: 'ns3.northwind.example', set: 2 }, { expect: 201 });
    ctx.check(added?.nameserver?.set === 2 && added?.nameserver?.addresses?.length === 2, 'a new custom nameserver comes with its glue addresses', JSON.stringify(added).slice(0, 160));
    await ctx.send('POST', accountBase, { name: 'ns3.northwind.example', set: 2 }, { expect: 502 });
    const settings = await ctx.get(settingsBase);
    ctx.check(settings?.canManageNameservers === true && settings?.customNameservers?.some((ns: any) => ns.name === 'ns3.northwind.example' && ns.set === 2), 'the zone can now pick set 2');
    // A set the zone uses cannot be removed until the zone moves away from it.
    await ctx.send('PATCH', `${settingsBase}?confirm=true`, { nameservers: { type: 'custom.account', nsSet: 2 } });
    await ctx.send('DELETE', `${accountBase}/ns3.northwind.example`, undefined, { expect: 502 });
    await ctx.send('PATCH', `${settingsBase}?confirm=true`, { nameservers: { type: 'cloudflare.standard' } });
    await ctx.send('DELETE', `${accountBase}/ns3.northwind.example`);
    ctx.check(((await ctx.get(accountBase))?.nameservers ?? []).length === 2, 'and it can be removed again');

    const transfers = await ctx.get(`${settingsBase}/transfers`);
    ctx.check(transfers?.incoming === null && transfers?.outgoing?.status === 'Enabled' && transfers?.outgoing?.peers?.length === 2
      && transfers.outgoing.peers.every((peer: any) => peer.name && peer.ip), 'northwind.example sends its zone to two named peers', JSON.stringify(transfers).slice(0, 200));
    const quiet = await ctx.get(`/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/dns-settings/transfers`);
    ctx.check(quiet?.incoming === null && quiet?.outgoing === null && quiet?.denied === false, 'a zone without transfers reports none');
  });

  // ---- DNS record scan: review, rollback, conflicts, a new scan ----------------------------------------------------
  await ctx.section('zone:dns-scan', async () => {
    const launch = ctx.zone('northwind-launch.example');
    const base = `/api/zones/${launch.cfZoneId}/dns`;
    const waiting: any[] = (await ctx.get(`${base}/scan`))?.records ?? [];
    const fits = waiting.map((r) => r.fit).sort().join(',');
    ctx.check(fits === 'conflict,exists,new,new', 'the new zone has scanned records waiting: one present, one clashing, two new', fits);
    const fresh = waiting.filter((r) => r.fit === 'new').map((r) => r.id);
    const present = waiting.filter((r) => r.fit === 'exists').map((r) => r.id);
    const clashing = waiting.filter((r) => r.fit === 'conflict').map((r) => r.id);
    await ctx.send('POST', `${base}/scan/review`, { accept: ['not-a-scanned-record'] }, { expect: 409 });
    const reviewed = await ctx.send('POST', `${base}/scan/review`, { accept: fresh, reject: present });
    ctx.check(reviewed?.accepted?.length === 2 && reviewed?.rejected?.length === 1 && reviewed?.snapshotId, 'accepting two and rejecting one in one review', JSON.stringify(reviewed).slice(0, 200));
    const acceptedIds = new Set((reviewed?.accepted ?? []).map((r: any) => r.id));
    const listed = (await ctx.get(`${base}`))?.records ?? [];
    ctx.check(listed.filter((r: any) => acceptedIds.has(r.id)).length === 2, 'the accepted records are in the zone');
    if (reviewed?.snapshotId) {
      await ctx.send('POST', `/api/snapshots/${reviewed.snapshotId}/rollback`);
      const after = (await ctx.get(`${base}?refresh=true`))?.records ?? [];
      ctx.check(!after.some((r: any) => acceptedIds.has(r.id)), 'rolling the review back removes them again');
    }
    // A CNAME next to the zone's own www record is refused by Cloudflare; rejecting it clears the list.
    await ctx.send('POST', `${base}/scan/review`, { accept: clashing }, { expect: 502 });
    await ctx.send('POST', `${base}/scan/review`, { reject: clashing });
    ctx.check(((await ctx.get(`${base}/scan`))?.records ?? []).length === 0, 'nothing is left to review');
    // A new scan reports its first records at once and the rest over the next seconds.
    await ctx.send('POST', `${base}/scan`, {}, { expect: 202 });
    const first = ((await ctx.get(`${base}/scan`))?.records ?? []).length;
    ctx.check(first >= 3 && first < 9, 'a new scan reports its first records at once', `got ${first}`);
  });

  // ---- WAF managed rules: deployments, OWASP, exceptions, plan limits -------------------------------------------
  await ctx.section('zone:waf-managed', async () => {
    const zone = ctx.zone('northwind.example');
    const base = `/api/zones/${zone.cfZoneId}/waf/managed`;
    const before = await ctx.get(base);
    ctx.check(before?.deployments?.length === 2 && before?.exceptions?.length === 2 && before.exceptions.every((e: any) => !e.ineffective),
      'northwind.example runs two managed rulesets behind two exceptions', JSON.stringify(before).slice(0, 200));
    const owasp = before?.deployments?.find((d: any) => d.owasp);
    const cloudflare = before?.deployments?.find((d: any) => !d.owasp);
    ctx.check(owasp?.owasp?.paranoiaLevel === 2 && owasp.owasp.scoreThreshold === 60 && owasp.owasp.action === 'managed_challenge',
      'OWASP reads as paranoia level 2, low sensitivity, managed challenge', JSON.stringify(owasp?.owasp));
    if (!owasp || !cloudflare) return;
    const detail = await ctx.get(`${base}/rulesets/${owasp.rulesetId}`);
    ctx.check(detail?.rules?.length > 0 && detail.categories?.some((c: any) => c.name === 'paranoia-level-4'), 'the OWASP ruleset lists its rules and paranoia tags');
    await ctx.send('GET', `${base}/rulesets/not-a-ruleset`, undefined, { expect: 400 });

    const raised = await ctx.send('PUT', `${base}/deployments/${owasp.rulesetId}`, {
      enabled: true, expression: owasp.expression, overrides: owasp.overrides, owasp: { paranoiaLevel: 3, scoreThreshold: 25, action: 'block' },
    });
    const raisedOwasp = raised?.overview?.deployments?.find((d: any) => d.rulesetId === owasp.rulesetId);
    ctx.check(raisedOwasp?.owasp?.paranoiaLevel === 3 && raisedOwasp.position === owasp.position && raised.snapshotId, 'OWASP is raised in place, with a snapshot');
    if (raised?.snapshotId) await ctx.send('POST', `/api/snapshots/${raised.snapshotId}/rollback`);
    ctx.check((await ctx.get(base))?.deployments?.find((d: any) => d.rulesetId === owasp.rulesetId)?.owasp?.paranoiaLevel === 2, 'rolling back brings paranoia level 2 back');

    const off = await ctx.send('PATCH', `${base}/deployments/${cloudflare.rulesetId}`, { enabled: false });
    ctx.check(off?.overview?.deployments?.find((d: any) => d.rulesetId === cloudflare.rulesetId)?.enabled === false, 'a deployment can be switched off');
    await ctx.send('PATCH', `${base}/deployments/${cloudflare.rulesetId}`, { enabled: true });

    const created = await ctx.send('POST', `${base}/exceptions`, {
      description: 'verify exception', expression: '(http.request.uri.path eq "/verify")', skip: { kind: 'rulesets', rulesetIds: [cloudflare.rulesetId] },
    }, { expect: 201 });
    const exception = created?.overview?.exceptions?.[0];
    ctx.check(exception?.description === 'verify exception' && exception.position === 1 && !exception.ineffective, 'a new exception goes in front of every deployment');
    await ctx.send('POST', `${base}/exceptions`, { expression: 'true', skip: { kind: 'rulesets', rulesetIds: ['0'.repeat(32)] } }, { expect: 400 });
    if (exception) {
      const disabled = await ctx.send('PATCH', `${base}/exceptions/${exception.ruleId}`, { enabled: false });
      ctx.check(disabled?.overview?.exceptions?.[0]?.enabled === false, 'an exception can be switched off');
      await ctx.send('DELETE', `${base}/exceptions/${exception.ruleId}`);
    }
    ctx.check((await ctx.get(base))?.exceptions?.length === before.exceptions.length, 'the exception is gone again');

    const studioBase = `/api/zones/${ctx.zone('aurora-studio.example').cfZoneId}/waf/managed`;
    const studio = await ctx.get(studioBase);
    const late = studio?.exceptions?.find((e: any) => e.ineffective);
    ctx.check(late, 'an exception placed after what it skips is flagged as having no effect');
    if (late) {
      const moved = await ctx.send('PATCH', `${studioBase}/exceptions/${late.ruleId}`, { first: true });
      ctx.check(moved?.overview?.exceptions?.find((e: any) => e.ruleId === late.ruleId)?.ineffective === false, 'moving it to the top gives it effect');
      if (moved?.snapshotId) await ctx.send('POST', `/api/snapshots/${moved.snapshotId}/rollback`);
      ctx.check((await ctx.get(studioBase))?.exceptions?.find((e: any) => e.ruleId === late.ruleId)?.ineffective === true, 'and the rollback puts it back');
    }

    // A Pro zone without managed rules: the first deployment creates the phase.
    const cdn = ctx.zone('northwind-cdn.example');
    const cdnBase = `/api/zones/${cdn.cfZoneId}/waf/managed`;
    const empty = await ctx.get(cdnBase);
    ctx.check(empty?.deployments?.length === 0 && empty.rulesets.filter((r: any) => r.available).length >= 2, 'a Pro zone starts without managed rules and may deploy the paid rulesets');
    const paidRuleset = empty?.rulesets?.find((r: any) => r.key === 'cloudflare');
    if (paidRuleset) {
      const deployed = await ctx.send('PUT', `${cdnBase}/deployments/${paidRuleset.id}`, { overrides: { action: 'log', categories: [], rules: [] } });
      ctx.check(deployed?.overview?.deployments?.[0]?.overrides?.action === 'log' && deployed.snapshotId, 'the first deployment creates the phase');
      await ctx.send('DELETE', `${cdnBase}/deployments/${paidRuleset.id}`);
      ctx.check((await ctx.get(cdnBase))?.deployments?.length === 0, 'and it can be removed again');
    }

    // Free plan: only the Free Managed Ruleset, and no regular expressions.
    const labsBase = `/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/waf/managed`;
    const free = await ctx.get(labsBase);
    ctx.check(free?.rulesets?.filter((r: any) => r.available).map((r: any) => r.key).join() === 'free' && free.deployments.length === 1, 'a Free zone may deploy the Free Managed Ruleset only');
    const locked = free?.rulesets?.find((r: any) => !r.available);
    if (locked) {
      const refused = await ctx.request('PUT', `${labsBase}/deployments/${locked.id}`, {});
      ctx.check(refused.status === 422 && refused.body?.issues?.[0]?.code === 'plan_required', 'a paid ruleset is refused on Free before Cloudflare', JSON.stringify(refused.body).slice(0, 160));
    }
    const regex = await ctx.request('POST', `${labsBase}/exceptions`, { expression: '(http.request.uri.path matches "^/api")', skip: { kind: 'all' } });
    ctx.check(regex.status === 422 && regex.body?.issues?.[0]?.code === 'regex_not_allowed', 'a regular expression is refused on Free');
  });

  // ---- HTTP DDoS overrides: sensitivity, action, tags and rules, plan limits -----------------------------------------
  await ctx.section('zone:http-ddos', async () => {
    const none = { categories: [], rules: [] };
    const base = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/ddos/http`;
    const before = await ctx.get(base);
    ctx.check(before?.advanced === true && before.maxOverrides === 10 && before.overrides?.length === 3
      && before.overrides[0].expression !== 'true' && before.overrides[1].expression === 'true',
    'northwind.example (Enterprise) has a scoped override in front of the one for all requests', JSON.stringify(before).slice(0, 200));
    const late = before?.overrides?.[2];
    ctx.check(late?.ineffective === true && !before.overrides[0].ineffective, 'an override below the one for all requests is flagged as never applying');
    if (late) {
      const moved = await ctx.send('PATCH', `${base}/overrides/${late.ruleId}`, { first: true });
      ctx.check(moved?.overview?.overrides?.[0]?.ruleId === late.ruleId && !moved.overview.overrides[0].ineffective, 'moving it to the top makes it apply');
      if (moved?.snapshotId) await ctx.send('POST', `/api/snapshots/${moved.snapshotId}/rollback`);
      ctx.check((await ctx.get(base))?.overrides?.[2]?.ruleId === late.ruleId, 'and the rollback puts it back');
    }
    const listing = await ctx.get(`${base}/rules`);
    ctx.check(listing?.rules?.length > 0 && listing.categories?.some((c: any) => c.name === 'http-flood'), 'the HTTP DDoS ruleset lists its rules and tags');

    const storefront = before?.overrides?.find((o: any) => o.expression === 'true');
    if (storefront) {
      const lowered = await ctx.send('PATCH', `${base}/overrides/${storefront.ruleId}`, { overrides: { ...storefront.overrides, sensitivity_level: 'eoff' } });
      const after = lowered?.overview?.overrides?.find((o: any) => o.ruleId === storefront.ruleId);
      ctx.check(after?.overrides?.sensitivity_level === 'eoff' && after.position === storefront.position && after.overrides.categories.length === storefront.overrides.categories.length && lowered.snapshotId,
        'an override changes in place, keeping its tag overrides, with a snapshot');
      if (lowered?.snapshotId) await ctx.send('POST', `/api/snapshots/${lowered.snapshotId}/rollback`);
      ctx.check((await ctx.get(base))?.overrides?.find((o: any) => o.ruleId === storefront.ruleId)?.overrides?.sensitivity_level === storefront.overrides.sensitivity_level,
        'rolling back restores the sensitivity');
      const off = await ctx.send('PATCH', `${base}/overrides/${storefront.ruleId}`, { enabled: false });
      ctx.check(off?.overview?.overrides?.every((o: any) => !o.ineffective), 'switching off the one for all requests lets the later ones apply');
      await ctx.send('PATCH', `${base}/overrides/${storefront.ruleId}`, { enabled: true });
    }

    const created = await ctx.send('POST', `${base}/overrides`, {
      description: 'verify ddos', expression: '(http.request.uri.path eq "/verify")', overrides: { action: 'log', ...none },
    }, { expect: 201 });
    const added = created?.overview?.overrides?.[0];
    ctx.check(added?.description === 'verify ddos' && added.position === 1 && created.overview.overrides.length === 4, 'a scoped override goes in front of the others');
    await ctx.send('POST', `${base}/overrides`, {
      overrides: { categories: [{ category: 'http-flood', action: 'block' }, { category: 'http-flood', sensitivity_level: 'low' }], rules: [] },
    }, { expect: 400 });
    await ctx.send('POST', `${base}/overrides`, { overrides: { sensitivity_level: 'off', ...none } }, { expect: 400 });
    if (added) await ctx.send('DELETE', `${base}/overrides/${added.ruleId}`);
    ctx.check((await ctx.get(base))?.overrides?.length === 3, 'the scoped override is gone again');

    // Business: one override, for all requests, without the Log action.
    const studioBase = `/api/zones/${ctx.zone('aurora-studio.example').cfZoneId}/ddos/http`;
    const studio = await ctx.get(studioBase);
    ctx.check(studio?.advanced === false && studio.maxOverrides === 1 && studio.overrides?.length === 1 && studio.overrides[0].expression === 'true',
      'a Business zone has one override, for all requests', JSON.stringify(studio).slice(0, 200));
    const second = await ctx.request('POST', `${studioBase}/overrides`, { overrides: { sensitivity_level: 'low', ...none } });
    ctx.check(second.status === 422 && second.body?.issues?.[0]?.code === 'plan_required', 'a second override is refused before Cloudflare', JSON.stringify(second.body).slice(0, 160));
    const only = studio?.overrides?.[0];
    if (only) {
      const scoped = await ctx.request('PATCH', `${studioBase}/overrides/${only.ruleId}`, { expression: '(http.host eq "aurora-studio.example")' });
      ctx.check(scoped.status === 422 && scoped.body?.issues?.[0]?.code === 'plan_required', 'a scope is refused without Enterprise');
      const log = await ctx.request('PATCH', `${studioBase}/overrides/${only.ruleId}`, { overrides: { action: 'log', ...none } });
      ctx.check(log.status === 422 && log.body?.issues?.[0]?.code === 'plan_required', 'the Log action is refused without Enterprise');
    }

    // Free zone without overrides: the first one creates the phase.
    const labsBase = `/api/zones/${ctx.zone('northwind-labs.example').cfZoneId}/ddos/http`;
    const free = await ctx.get(labsBase);
    ctx.check(free?.overrides?.length === 0 && free.maxOverrides === 1, 'a Free zone starts with Cloudflare\'s defaults', JSON.stringify(free).slice(0, 160));
    const first = await ctx.send('POST', `${labsBase}/overrides`, { description: 'verify ddos', overrides: { sensitivity_level: 'low', action: 'managed_challenge', ...none } }, { expect: 201 });
    const firstOverride = first?.overview?.overrides?.[0];
    ctx.check(firstOverride?.overrides?.sensitivity_level === 'low' && first.snapshotId, 'the first override creates the phase, with a snapshot');
    if (firstOverride) await ctx.send('DELETE', `${labsBase}/overrides/${firstOverride.ruleId}`);
    ctx.check((await ctx.get(labsBase))?.overrides?.length === 0, 'and removing it brings the defaults back');
  });

  // ---- Bot protection: each product's settings, plan limits, rollback ------------------------------------------
  await ctx.section('zone:bots', async () => {
    const at = (name: string) => `/api/zones/${ctx.zone(name).cfZoneId}/bots`;
    const enterprise = await ctx.get(at('northwind.example'));
    ctx.check(enterprise?.variant === 'enterprise' && enterprise.settings.auto_update_model === true && !('fight_mode' in enterprise.settings),
      'northwind.example has Bot Management, without Bot Fight Mode', JSON.stringify(enterprise).slice(0, 200));
    ctx.check((await ctx.get(at('northwind-shop.example')))?.variant === 'sbfm_biz', 'a Business zone has Super Bot Fight Mode with likely automated');
    const free = await ctx.get(at('northwind-labs.example'));
    ctx.check(free?.variant === 'fight_mode' && free.settings.fight_mode === false && free.stale?.sbfm_definitely_automated === 'managed_challenge',
      'a Free zone has Bot Fight Mode and shows what its earlier plan left active', JSON.stringify(free).slice(0, 200));

    const cdn = at('northwind-cdn.example');
    const before = await ctx.get(cdn);
    ctx.check(before?.variant === 'sbfm_pro' && !('sbfm_likely_automated' in before.settings), 'a Pro zone has Super Bot Fight Mode without likely automated');
    const changed = await ctx.send('PATCH', cdn, { sbfm_definitely_automated: 'block', sbfm_static_resource_protection: true });
    ctx.check(changed?.overview?.settings?.sbfm_definitely_automated === 'block' && changed.snapshotId, 'Super Bot Fight Mode changes with a snapshot');
    if (changed?.snapshotId) await ctx.send('POST', `/api/snapshots/${changed.snapshotId}/rollback`);
    ctx.check((await ctx.get(cdn))?.settings?.sbfm_definitely_automated === before?.settings?.sbfm_definitely_automated, 'rolling back restores it');
    const likely = await ctx.request('PATCH', cdn, { sbfm_likely_automated: 'block' });
    ctx.check(likely.status === 422 && likely.body?.issues?.[0]?.code === 'plan_required', 'likely automated is refused on Pro before Cloudflare', JSON.stringify(likely.body).slice(0, 160));
    await ctx.send('PATCH', cdn, { ai_training: 'sometimes' }, { expect: 400 });

    const labs = at('northwind-labs.example');
    const on = await ctx.send('PATCH', labs, { fight_mode: true, ai_bots_protection: 'block' });
    ctx.check(on?.overview?.settings?.fight_mode === true && on.overview.settings.ai_bots_protection === 'block', 'Bot Fight Mode and AI crawler blocking switch on');
    if (on?.snapshotId) await ctx.send('POST', `/api/snapshots/${on.snapshotId}/rollback`);
    ctx.check((await ctx.get(labs))?.settings?.fight_mode === false, 'and back off');
    const refused = await ctx.request('PATCH', labs, { sbfm_definitely_automated: 'allow' });
    ctx.check(refused.status === 422, 'a Free zone cannot change its stale Super Bot Fight Mode setting');
  });

  // ---- Security events: exact counts, filters, sampled estimates, limits, empty zones ------------------------
  await ctx.section('zone:security-events', async () => {
    const at = (name: string, query = '') => `/api/zones/${ctx.zone(name).cfZoneId}/security-events${query}`;
    const sum = (series: any[]) => series.reduce((total, point) => total + point.block + point.challenge + point.other, 0);
    for (const range of ['1h', '24h', '7d', '30d']) {
      const data = await ctx.get(at('northwind.example', `?range=${range}`));
      ctx.check(data?.basis === 'groups' && data.clamped === false && sum(data.series) === data.total,
        `northwind.example ${range}: exact counts and a series that adds up`, JSON.stringify({ total: data?.total, basis: data?.basis }).slice(0, 160));
    }
    const day = await ctx.get(at('northwind.example', '?range=24h'));
    const rule = day?.top?.rules?.[0];
    ctx.check(rule?.label && rule.source, 'top rules carry their description and service', JSON.stringify(rule));
    const ddos = await ctx.get(at('northwind.example', '?range=7d&source=l7ddos'));
    ctx.check(ddos?.total > 0 && ddos.events.every((event: any) => event.source === 'l7ddos'), 'the HTTP DDoS burst three days ago shows up when filtered by service');
    const filtered = await ctx.get(at('northwind.example', `?range=24h&ruleId=${rule?.value}&country=${day?.top?.countries?.[0]?.value?.toLowerCase()}`));
    ctx.check(filtered?.total > 0 && filtered.total <= rule.count && filtered.events.every((event: any) => event.ruleId === rule.value),
      'filtering by rule and country narrows the counts and the events', JSON.stringify(filtered?.filters));
    const event = day?.events?.[0];
    const single = await ctx.get(at('northwind.example', `?range=24h&ray=${event?.ray}-SJC`));
    ctx.check(single?.events?.length === 1 && single.events[0].ray === event.ray, 'a Ray ID finds its event', JSON.stringify(single?.filters));

    const free = await ctx.get(at('northwind-labs.example', '?range=7d'));
    ctx.check(free?.basis === 'sample' && free.sampleSize > 0 && free.sampleSize <= 100 && sum(free.series) === free.total,
      'a Free zone gets counts estimated from sampled events', JSON.stringify({ basis: free?.basis, sampleSize: free?.sampleSize, complete: free?.sampleComplete }));
    const empty = await ctx.get(at('kite-sandbox.example'));
    ctx.check(empty?.available === true && empty.total === 0 && empty.events.length === 0, 'a zone without events is empty, not an error');
    await ctx.get(at('northwind.example', '?range=90d'), { expect: 400 });
    await ctx.get(at('northwind.example', '?country=Atlantis'), { expect: 400 });
  });

  // ---- Writes on a scratch zone -----------------------------------------------------------------------------
  const labs: VerifyZone = ctx.zone('northwind-labs.example');
  const base = `/api/zones/${labs.cfZoneId}`;

  // DNS: create, update, batch, import preview / apply, delete.
  const stale = ((await ctx.get(`${base}/dns?refresh=true`))?.records ?? []).filter((r: any) => /^verify(-import-\w+)?\.northwind-labs\.example$/.test(r.name));
  for (const record of stale) await ctx.request('DELETE', `${base}/dns/${record.id}`);
  const name = 'verify.northwind-labs.example';
  const created = await ctx.send('POST', `${base}/dns`, { type: 'A', name, content: '192.0.2.210', ttl: 300, proxied: false, comment: 'verify' }, { expect: [200, 201] });
  const recordId: string | undefined = created?.record?.id;
  ctx.check(recordId, 'DNS create returns the record', JSON.stringify(created).slice(0, 200));
  if (recordId) {
    const updated = await ctx.send('PATCH', `${base}/dns/${recordId}`, { type: 'A', name, content: '192.0.2.211', ttl: 600, proxied: true });
    ctx.check(updated?.record?.content === '192.0.2.211' && updated?.record?.proxied === true, 'DNS update is applied', JSON.stringify(updated).slice(0, 200));
    await ctx.send('POST', `${base}/dns/batch`, { action: 'set_ttl', recordIds: [recordId], ttl: 1 });
    const listed = (await ctx.get(`${base}/dns?q=verify`))?.records ?? [];
    ctx.check(listed.some((r: any) => r.id === recordId), 'the new record is searchable');
    const removed = await ctx.send('DELETE', `${base}/dns/${recordId}`);
    ctx.check((removed?.deleted ?? []).includes(recordId), 'DNS delete reports the record', JSON.stringify(removed).slice(0, 200));

    // Snapshot rollback: the delete took a restore point, rolling it back brings the record back.
    const restorePoint = ((await ctx.get(`${base}/snapshots?limit=20`))?.snapshots ?? []).find((s: any) => /dns/i.test(String(s.resourceType)));
    ctx.check(restorePoint, 'the DNS delete produced a snapshot');
    if (restorePoint) {
      await ctx.get(`/api/snapshots/${restorePoint.id}/diff`);
      await ctx.send('POST', `/api/snapshots/${restorePoint.id}/rollback`);
      const back = ((await ctx.get(`${base}/dns?refresh=true`))?.records ?? []).find((r: any) => r.name === name);
      ctx.check(back?.content === '192.0.2.211', 'a snapshot rollback restores the deleted record', JSON.stringify(back).slice(0, 200));
      if (back) await ctx.send('DELETE', `${base}/dns/${back.id}`);
    }
  }
  const preview = await ctx.send('POST', `${base}/dns/import/preview`, { content: BIND_IMPORT, format: 'bind' });
  ctx.check(preview && !preview.error, 'BIND import preview', JSON.stringify(preview).slice(0, 200));
  const afterDns = (await ctx.get(`${base}/dns?refresh=true`))?.records ?? [];
  ctx.check(!afterDns.some((r: any) => r.name === name), 'the scratch record is gone after the delete');

  // Zone settings: flip one and put it back.
  const settings: any[] = (await ctx.get(`${base}/settings`))?.settings ?? [];
  const https = settings.find((s) => s.id === 'always_use_https');
  if (https) {
    const flipped = https.value === 'on' ? 'off' : 'on';
    await ctx.send('PATCH', `${base}/settings/always_use_https`, { value: flipped });
    const now = ((await ctx.get(`${base}/settings`))?.settings ?? []).find((s: any) => s.id === 'always_use_https');
    ctx.check(now?.value === flipped, 'a zone setting change sticks', JSON.stringify(now));
    await ctx.send('PATCH', `${base}/settings/always_use_https`, { value: https.value });
  }
  ctx.check(https, 'the settings list contains always_use_https');

  // SSL/TLS and cache.
  const ssl = await ctx.get(`${base}/ssl`);
  if (ssl?.minTlsVersion) {
    await ctx.send('PATCH', `${base}/ssl`, { minTlsVersion: ssl.minTlsVersion === '1.2' ? '1.3' : '1.2', tls13: 'on' });
    await ctx.send('PATCH', `${base}/ssl`, { minTlsVersion: ssl.minTlsVersion, tls13: ssl.tls13 });
  }
  const cache = await ctx.get(`${base}/cache/settings`);
  if (cache?.browserCacheTtl !== undefined) {
    await ctx.send('PATCH', `${base}/cache/settings`, { browserCacheTtl: cache.browserCacheTtl === 7200 ? 14400 : 7200 });
    await ctx.send('PATCH', `${base}/cache/settings`, { browserCacheTtl: cache.browserCacheTtl });
  }
  await ctx.send('POST', `${base}/cache/purge`, { files: ['https://northwind-labs.example/verify.css'] });
  await ctx.send('POST', `${base}/cache/purge`, { purge_everything: true });

  // DNSSEC: toggle and restore.
  const dnssec = (await ctx.get(`${base}/dnssec`))?.dnssec;
  if (dnssec) {
    const wasActive = dnssec.status === 'active' || dnssec.status === 'pending';
    const toggled = await ctx.send('PATCH', `${base}/dnssec`, { status: wasActive ? 'disabled' : 'active' });
    ctx.check(toggled?.dnssec?.status && toggled.dnssec.status !== dnssec.status, 'DNSSEC status changes', JSON.stringify(toggled).slice(0, 160));
    await ctx.send('PATCH', `${base}/dnssec`, { status: wasActive ? 'active' : 'disabled' });
  }

  // IP access rules: a zone rule and an account rule are created, edited and deleted; blocking a country is
  // refused below Enterprise.
  const accessPath = `${base}/firewall/access-rules`;
  const access = await ctx.send('POST', accessPath, { mode: 'block', configuration: { target: 'ip', value: '198.51.100.77' }, notes: 'verify' }, { expect: 201 });
  const accessId = access?.rule?.id;
  ctx.check(accessId && access.rule.scope === 'zone', 'IP access rule create returns a zone rule', JSON.stringify(access).slice(0, 200));
  if (accessId) {
    const edited = await ctx.send('PATCH', `${accessPath}/${accessId}`, { mode: 'managed_challenge', notes: 'verify (edited)' });
    ctx.check(edited?.rule?.mode === 'managed_challenge' && edited.rule.notes === 'verify (edited)', 'IP access rule edit changes action and notes', JSON.stringify(edited).slice(0, 200));
    await ctx.send('PATCH', `${accessPath}/${accessId}`, {}, { expect: 400 });
    await ctx.send('DELETE', `${accessPath}/${accessId}`);
  }
  await ctx.send('POST', accessPath, { mode: 'block', configuration: { target: 'country', value: 'CN' } }, { expect: 400 });
  const accessList = await ctx.get(accessPath);
  ctx.check(accessList?.account?.canWrite === true && accessList.rules.some((rule: any) => rule.scope === 'account') && !accessList.rules.some((rule: any) => rule.id === accessId),
    'IP access rules list the account rules, without the deleted one', JSON.stringify(accessList).slice(0, 200));
  if (accessList?.account?.id) {
    const accountPath = `/api/accounts/${accessList.account.id}/firewall/access-rules`;
    const created = await ctx.send('POST', accountPath, { mode: 'challenge', configuration: { target: 'asn', value: 'as64499' }, notes: 'verify account' }, { expect: 201 });
    const accountRuleId = created?.rule?.id;
    ctx.check(accountRuleId && created.rule.scope === 'account' && created.rule.value === 'AS64499', 'account IP access rule create', JSON.stringify(created).slice(0, 200));
    if (accountRuleId) {
      const shown = await ctx.get(accessPath);
      ctx.check(shown?.rules?.filter((rule: any) => rule.id === accountRuleId).length === 1, 'an account rule shows once on the zone', JSON.stringify(shown).slice(0, 200));
      const edited = await ctx.send('PATCH', `${accountPath}/${accountRuleId}`, { mode: 'block' });
      ctx.check(edited?.rule?.mode === 'block' && edited.rule.notes === 'verify account', 'account IP access rule edit keeps the notes', JSON.stringify(edited).slice(0, 200));
      await ctx.send('DELETE', `${accountPath}/${accountRuleId}`);
    }
    const remaining = await ctx.get(accountPath);
    ctx.check(Array.isArray(remaining?.rules) && !remaining.rules.some((rule: any) => rule.id === accountRuleId), 'account IP access rule delete', JSON.stringify(remaining).slice(0, 200));
  }

  // User Agent Blocking: create, pause, edit, delete on the Free scratch zone.
  const uaPath = `${base}/firewall/ua-rules`;
  const uaRule = { mode: 'block', userAgent: 'Mozilla/5.0 (compatible; VerifyBot/1.0)', description: 'verify' };
  const ua = await ctx.send('POST', uaPath, uaRule, { expect: 201 });
  const uaId = ua?.rule?.id;
  ctx.check(uaId && ua.rule.userAgent === uaRule.userAgent && ua.rule.paused === false, 'user agent rule create', JSON.stringify(ua).slice(0, 200));
  if (uaId) {
    const paused = await ctx.send('PUT', `${uaPath}/${uaId}`, { ...uaRule, paused: true });
    ctx.check(paused?.rule?.paused === true && paused.rule.mode === 'block', 'user agent rule pause', JSON.stringify(paused).slice(0, 200));
    const edited = await ctx.send('PUT', `${uaPath}/${uaId}`, { ...uaRule, mode: 'managed_challenge', userAgent: 'VerifyBot/2.0' });
    ctx.check(edited?.rule?.mode === 'managed_challenge' && edited.rule.userAgent === 'VerifyBot/2.0' && edited.rule.paused === false, 'user agent rule edit', JSON.stringify(edited).slice(0, 200));
    await ctx.send('PUT', `${uaPath}/${uaId}`, { ...uaRule, mode: 'allow' }, { expect: 400 });
    await ctx.send('DELETE', `${uaPath}/${uaId}`);
  }
  const uaAfter = await ctx.get(uaPath);
  ctx.check(uaAfter?.limit === 10 && !uaAfter.rules.some((rule: any) => rule.id === uaId), 'user agent rule delete; the Free limit is 10', JSON.stringify(uaAfter).slice(0, 200));

  // Zone Lockdown: refused on the Free scratch zone; created, edited and deleted on a Pro zone.
  await ctx.send('POST', `${base}/firewall/lockdowns`, { urls: ['northwind-labs.example/admin'], addresses: ['192.0.2.1'] }, { expect: 400 });
  const proZone = ctx.zone('northwind-cdn.example');
  const lockPath = `/api/zones/${proZone.cfZoneId}/firewall/lockdowns`;
  await ctx.send('POST', lockPath, { urls: ['northwind-labs.example/admin'], addresses: ['192.0.2.1'] }, { expect: 400 });
  const lock = await ctx.send('POST', lockPath, { description: 'verify', urls: ['https://northwind-cdn.example/verify/*'], addresses: ['198.51.100.0/24', '192.0.2.1'], priority: 5 }, { expect: 201 });
  const lockId = lock?.rule?.id;
  ctx.check(lockId && lock.rule.urls[0] === 'northwind-cdn.example/verify/*' && lock.rule.addresses.length === 2 && lock.rule.priority === 5,
    'Zone Lockdown create normalises the URL', JSON.stringify(lock).slice(0, 200));
  if (lockId) {
    const edited = await ctx.send('PUT', `${lockPath}/${lockId}`, { description: 'verify', urls: ['northwind-cdn.example/verify/*'], addresses: ['192.0.2.1'], priority: null, paused: true });
    ctx.check(edited?.rule?.paused === true && edited.rule.priority === null && edited.rule.addresses.join() === '192.0.2.1', 'Zone Lockdown edit', JSON.stringify(edited).slice(0, 200));
    await ctx.send('DELETE', `${lockPath}/${lockId}`);
  }
  const lockAfter = await ctx.get(lockPath);
  ctx.check(lockAfter?.limit === 3 && !lockAfter.rules.some((rule: any) => rule.id === lockId), 'Zone Lockdown delete; the Pro limit is 3', JSON.stringify(lockAfter).slice(0, 200));

  // security.txt: rejected without a proper contact, then saved, turned off and deleted on the Free scratch zone.
  const txtPath = `${base}/security-txt`;
  const txt = { contact: ['mailto:security@northwind.example'], expires: new Date(Date.now() + 180 * 86_400_000).toISOString(), policy: ['https://northwind.example/security/policy'] };
  await ctx.send('PUT', txtPath, { ...txt, contact: ['security@northwind.example'] }, { expect: 400 });
  const savedTxt = await ctx.send('PUT', txtPath, txt);
  ctx.check(savedTxt?.securityTxt?.enabled === true && savedTxt.securityTxt.policy[0] === txt.policy[0], 'security.txt save', JSON.stringify(savedTxt).slice(0, 200));
  await ctx.send('PUT', txtPath, { ...txt, enabled: false });
  ctx.check((await ctx.get(txtPath))?.securityTxt?.enabled === false, 'security.txt turned off', '');
  await ctx.send('DELETE', txtPath);
  ctx.check((await ctx.get(txtPath))?.securityTxt === null, 'security.txt delete', '');

  // Zone hold: refused on the Free zone; released, narrowed, resumed, removed and restored on the Enterprise zone.
  await ctx.send('POST', `${base}/hold`, { includeSubdomains: false }, { expect: 400 });
  const holdPath = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/hold`;
  const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const released = await ctx.send('DELETE', `${holdPath}?until=${encodeURIComponent(until)}`);
  ctx.check(released?.hold?.state === 'released' && released.hold.releasedUntil, 'zone hold release', JSON.stringify(released).slice(0, 200));
  const narrowed = await ctx.send('PATCH', holdPath, { includeSubdomains: false });
  ctx.check(narrowed?.hold?.state === 'released' && narrowed.hold.includeSubdomains === false, 'zone hold change keeps the release', JSON.stringify(narrowed).slice(0, 200));
  const resumed = await ctx.send('POST', holdPath, { includeSubdomains: false });
  ctx.check(resumed?.hold?.state === 'on', 'zone hold resume', JSON.stringify(resumed).slice(0, 200));
  const removed = await ctx.send('DELETE', holdPath);
  ctx.check(removed?.hold?.state === 'off', 'zone hold remove', JSON.stringify(removed).slice(0, 200));
  await ctx.send('PATCH', holdPath, { includeSubdomains: true }, { expect: 409 });
  const restored = await ctx.send('POST', holdPath, { includeSubdomains: true });
  ctx.check(restored?.hold?.state === 'on' && restored.hold.includeSubdomains === true, 'zone hold enable', JSON.stringify(restored).slice(0, 200));

  // Leaked credentials detection: turned on and off again on the Free scratch zone, which refuses custom locations;
  // a custom location added, changed and removed on the Enterprise zone.
  const leakedPath = `${base}/leaked-credentials`;
  const leakedOn = await ctx.send('PUT', `${leakedPath}/status`, { enabled: true });
  ctx.check(leakedOn?.enabled === true && typeof leakedOn.snapshotId === 'string', 'leaked credentials detection on (snapshotted)', JSON.stringify(leakedOn).slice(0, 200));
  await ctx.send('PUT', `${leakedPath}/status`, { enabled: false });
  ctx.check((await ctx.get(leakedPath))?.enabled === false, 'leaked credentials detection off', '');
  await ctx.send('POST', `${leakedPath}/detections`, { username: 'lookup_json_string(http.request.body.raw, "login")' }, { expect: 400 });
  const customPath = `/api/zones/${ctx.zone('northwind.example').cfZoneId}/leaked-credentials`;
  const customBefore: any[] = (await ctx.get(customPath))?.detections ?? [];
  await ctx.send('POST', `${customPath}/detections`, { username: 'a\nb' }, { expect: 400 });
  const location = { username: 'lookup_json_string(http.request.body.raw, "login")', password: 'lookup_json_string(http.request.body.raw, "pass")' };
  const addedLocation = await ctx.send('POST', `${customPath}/detections`, location, { expect: 201 });
  const detectionId = addedLocation?.detection?.id;
  ctx.check(detectionId && addedLocation.detection.username === location.username && addedLocation.detection.password === location.password,
    'leaked credentials detection create', JSON.stringify(addedLocation).slice(0, 200));
  if (detectionId) {
    const changed = await ctx.send('PUT', `${customPath}/detections/${detectionId}`, { username: 'http.request.body.form["login"][0]' });
    ctx.check(changed?.detection?.username === 'http.request.body.form["login"][0]' && changed.detection.password === null,
      'leaked credentials detection edit drops the password location', JSON.stringify(changed).slice(0, 200));
    await ctx.send('DELETE', `${customPath}/detections/${detectionId}`);
  }
  const customAfter: any[] = (await ctx.get(customPath))?.detections ?? [];
  ctx.check(customAfter.length === customBefore.length && !customAfter.some((item) => item.id === detectionId), 'leaked credentials detection delete',
    `${customBefore.length} -> ${customAfter.length}`);

  // Snippets: refused on the Free scratch zone; on a Pro zone one is created with its rule, its code changed, its
  // rule turned off and the snippet deleted with it.
  const module = (header: string) => ({ name: 'snippet.js', content: `export default { async fetch(request) { const r = await fetch(request); const h = new Headers(r.headers); h.set('X-Verify', '${header}'); return new Response(r.body, { status: r.status, headers: h }); } };` });
  await ctx.send('POST', `${base}/snippets`, { name: 'verify_snippet', modules: [module('a')], mainModule: 'snippet.js' }, { expect: 422 });
  const snippetZone = `/api/zones/${ctx.zone('northwind-cdn.example').cfZoneId}`;
  const snippetsBefore = await ctx.get(`${snippetZone}/snippets`);
  await ctx.send('POST', `${snippetZone}/snippets`, { name: 'Verify-Snippet', modules: [module('a')], mainModule: 'snippet.js' }, { expect: 400 });
  const createdSnippet = await ctx.send('POST', `${snippetZone}/snippets`, {
    name: 'verify_snippet', modules: [module('a')], mainModule: 'snippet.js',
    rule: { expression: 'http.request.uri.path eq "/verify"', description: 'verify', enabled: true },
  }, { expect: 201 });
  ctx.check(createdSnippet?.snippet?.name === 'verify_snippet', 'snippet create', JSON.stringify(createdSnippet).slice(0, 200));
  const withSnippet = await ctx.get(`${snippetZone}/snippets`);
  const verifyRule = withSnippet?.rules?.find((rule: any) => rule.snippet_name === 'verify_snippet');
  ctx.check(withSnippet?.snippets?.length === (snippetsBefore?.snippets?.length ?? 0) + 1 && verifyRule?.enabled === true
    && withSnippet.rules.length === (snippetsBefore?.rules?.length ?? 0) + 1, 'snippet create appends its rule', JSON.stringify(withSnippet?.rules ?? null).slice(0, 200));
  await ctx.send('POST', `${snippetZone}/snippets`, { name: 'verify_snippet', modules: [module('a')], mainModule: 'snippet.js' }, { expect: 400 });
  await ctx.send('PUT', `${snippetZone}/snippets/verify_snippet`, { modules: [module('b')], mainModule: 'snippet.js' });
  const snippetCode = await ctx.get(`${snippetZone}/snippets/verify_snippet`);
  ctx.check(snippetCode?.code?.mainModule === 'snippet.js' && snippetCode.code.modules?.[0]?.content?.includes(`'X-Verify', 'b'`), 'snippet code update', JSON.stringify(snippetCode).slice(0, 200));
  if (withSnippet?.rules) {
    const rules = withSnippet.rules.map(({ snippet_name, expression, description, enabled }: any) =>
      ({ snippet_name, expression, description, enabled: snippet_name === 'verify_snippet' ? false : enabled }));
    const turnedOff = await ctx.send('PUT', `${snippetZone}/snippet-rules`, { rules });
    ctx.check(turnedOff?.rules?.find((rule: any) => rule.snippet_name === 'verify_snippet')?.enabled === false, 'snippet rule off', JSON.stringify(turnedOff).slice(0, 200));
    await ctx.send('PUT', `${snippetZone}/snippet-rules`, { rules: [...rules, { snippet_name: 'missing_snippet', expression: 'true' }] }, { expect: 400 });
  }
  await ctx.send('DELETE', `${snippetZone}/snippets/verify_snippet`);
  const snippetsAfter = await ctx.get(`${snippetZone}/snippets`);
  ctx.check(snippetsAfter?.snippets?.length === snippetsBefore?.snippets?.length && snippetsAfter.rules.length === snippetsBefore.rules.length
    && !snippetsAfter.rules.some((rule: any) => rule.snippet_name === 'verify_snippet'), 'snippet delete removes its rule',
    `${snippetsBefore?.snippets?.length} -> ${snippetsAfter?.snippets?.length}`);
  await ctx.get(`${snippetZone}/snippets/verify_snippet`, { expect: 404 });

  // Custom errors: refused on the Free scratch zone; on a Pro zone an asset is stored and fetched again, a rule serves
  // it (so it cannot be deleted), then the rule and the asset go.
  const pageUrl = 'https://northwind-cdn.example/errors/verify.html';
  const serveAsset = (asset: string) => ({ rule: { description: 'verify custom error', expression: '(http.response.code eq 503)', action: 'serve_error',
    action_parameters: { content_type: 'text/html', asset_name: asset }, enabled: true } });
  await ctx.send('POST', `${base}/error-assets`, { name: 'verify_page', url: pageUrl }, { expect: 422 });
  await ctx.send('POST', `${base}/rulesets/http_custom_errors/rules`, { rule: { description: 'verify', expression: '(http.response.code eq 503)', action: 'serve_error',
    action_parameters: { content_type: 'text/plain', content: 'down' } } }, { expect: 422 });
  const cerZone = snippetZone;
  const assetsBefore = await ctx.get(`${cerZone}/error-assets`);
  await ctx.send('POST', `${cerZone}/error-assets`, { name: 'Verify-Page', url: pageUrl }, { expect: 400 });
  await ctx.send('POST', `${cerZone}/error-assets`, { name: 'verify_page', url: 'ftp://northwind-cdn.example/verify.html' }, { expect: 400 });
  await ctx.send('POST', `${cerZone}/error-assets`, { name: 'verify_gone', url: 'https://gone.invalid/verify.html' }, { expect: 422 });
  const createdAsset = await ctx.send('POST', `${cerZone}/error-assets`, { name: 'verify_page', description: 'verify', url: pageUrl }, { expect: 201 });
  ctx.check(createdAsset?.asset?.name === 'verify_page' && createdAsset.asset.size_bytes > 0 && createdAsset.asset.url === pageUrl,
    'custom error asset create', JSON.stringify(createdAsset).slice(0, 200));
  await ctx.send('POST', `${cerZone}/error-assets`, { name: 'verify_page', url: pageUrl }, { expect: 400 });
  const refetchedAsset = await ctx.send('PUT', `${cerZone}/error-assets/verify_page`, { description: 'verify (again)', url: pageUrl });
  ctx.check(refetchedAsset?.asset?.description === 'verify (again)' && refetchedAsset.asset.size_bytes > 0, 'custom error asset fetched again',
    JSON.stringify(refetchedAsset).slice(0, 200));
  await ctx.send('POST', `${cerZone}/rulesets/http_custom_errors/rules`, serveAsset('missing_page'), { expect: 422 });
  await ctx.send('POST', `${cerZone}/rulesets/http_custom_errors/rules`, serveAsset('verify_page'), { expect: [200, 201] });
  const assetUsed = await ctx.get(`${cerZone}/error-assets`);
  ctx.check(assetUsed?.uses?.some((use: any) => use.asset === 'verify_page' && use.description === 'verify custom error'), 'custom error rule uses the asset',
    JSON.stringify(assetUsed?.uses ?? null).slice(0, 200));
  await ctx.send('DELETE', `${cerZone}/error-assets/verify_page`, undefined, { expect: 409 });
  const cerRules: any[] = ((await ctx.get(`${cerZone}/rulesets`))?.phases ?? []).find((p: any) => p.phase === 'http_custom_errors')?.rules ?? [];
  for (const extra of cerRules.filter((r) => r.description === 'verify custom error')) {
    await ctx.send('DELETE', `${cerZone}/rulesets/http_custom_errors/rules/${extra.id}`);
  }
  await ctx.send('DELETE', `${cerZone}/error-assets/verify_page`);
  const assetsAfter = await ctx.get(`${cerZone}/error-assets`);
  ctx.check(assetsAfter?.assets?.length === assetsBefore?.assets?.length && !assetsAfter.assets.some((asset: any) => asset.name === 'verify_page')
    && !assetsAfter.uses.some((use: any) => use.asset === 'verify_page'), 'custom error asset delete', `${assetsBefore?.assets?.length} -> ${assetsAfter?.assets?.length}`);
  await ctx.send('PUT', `${cerZone}/error-assets/verify_page`, { description: '', url: pageUrl }, { expect: 404 });

  // Error Pages: refused on the Free scratch zone; on the Pro zone the WAF block page uses a custom page, is fetched
  // again, then returns to Cloudflare's default page.
  const blockedUrl = 'https://northwind-cdn.example/errors/verify-blocked.html';
  await ctx.send('PUT', `${base}/error-pages/waf_block`, { state: 'customized', url: blockedUrl }, { expect: 422 });
  await ctx.send('PUT', `${cerZone}/error-pages/teapot`, { state: 'customized', url: blockedUrl }, { expect: 404 });
  await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'customized', url: '' }, { expect: 400 });
  await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'customized', url: 'https://gone.invalid/blocked.html' }, { expect: 422 });
  const pageBefore = (await ctx.get(`${cerZone}/error-pages`))?.pages?.find((page: any) => page.id === 'waf_block');
  ctx.check(pageBefore?.state === 'default', 'the WAF block page starts on the default', JSON.stringify(pageBefore ?? null).slice(0, 200));
  const customPage = await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'customized', url: blockedUrl });
  ctx.check(customPage?.page?.state === 'customized' && customPage.page.url === blockedUrl && customPage.page.required_tokens?.length > 0,
    'error page uses a custom page', JSON.stringify(customPage).slice(0, 200));
  await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'customized', url: blockedUrl });
  const defaultPage = await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'default' });
  ctx.check(defaultPage?.page?.state === 'default' && defaultPage.changed === true, 'error page returns to the default page', JSON.stringify(defaultPage).slice(0, 200));
  const unchanged = await ctx.send('PUT', `${cerZone}/error-pages/waf_block`, { state: 'default' });
  ctx.check(unchanged?.changed === false, 'returning a default page to the default changes nothing', JSON.stringify(unchanged).slice(0, 200));

  // Managed Transforms: a transform the plan does not list is refused, two that conflict cannot both be on (checked on
  // the Enterprise zone, nothing written); on the Pro zone visitor location headers go on, stay on, and go off again.
  const managedPath = `${cerZone}/managed-transforms`;
  const turn = (id: string, enabled: boolean) => ({ managed_request_headers: [{ id, enabled }] });
  await ctx.send('PATCH', managedPath, {}, { expect: 400 });
  await ctx.send('PATCH', managedPath, turn('add_true_client_ip_headers', true), { expect: 404 });
  await ctx.send('PATCH', `/api/zones/${ctx.zone('northwind.example').cfZoneId}/managed-transforms`, turn('remove_visitor_ip_headers', true), { expect: 422 });
  const locationOn = await ctx.send('PATCH', managedPath, turn('add_visitor_location_headers', true));
  ctx.check(locationOn?.changed === true && locationOn.transforms?.find((t: any) => t.id === 'add_visitor_location_headers')?.enabled === true,
    'managed transform on', JSON.stringify(locationOn).slice(0, 200));
  const locationAgain = await ctx.send('PATCH', managedPath, turn('add_visitor_location_headers', true));
  ctx.check(locationAgain?.changed === false, 'turning a managed transform on twice changes nothing', JSON.stringify(locationAgain).slice(0, 200));
  const locationOff = await ctx.send('PATCH', managedPath, turn('add_visitor_location_headers', false));
  ctx.check(locationOff?.changed === true && locationOff.transforms?.find((t: any) => t.id === 'add_visitor_location_headers')?.enabled === false,
    'managed transform off', JSON.stringify(locationOff).slice(0, 200));

  // Page Rules: the Free scratch zone's redirect is turned off and on again; unknown rules and statuses are refused.
  const labsPageRules = (await ctx.get(`${base}/page-rules`))?.rules ?? [];
  ctx.check(labsPageRules.length > 0, 'the Free scratch zone has a Page Rule', JSON.stringify(labsPageRules).slice(0, 200));
  if (labsPageRules[0]) {
    const pageRulePath = `${base}/page-rules/${labsPageRules[0].id}`;
    const original = labsPageRules[0].status;
    const flipped = original === 'active' ? 'disabled' : 'active';
    await ctx.send('PATCH', pageRulePath, { status: 'paused' }, { expect: 400 });
    await ctx.send('PATCH', `${base}/page-rules/${'f'.repeat(32)}`, { status: 'disabled' }, { expect: 404 });
    const toggled = await ctx.send('PATCH', pageRulePath, { status: flipped });
    ctx.check(toggled?.changed === true && toggled.rule?.status === flipped, 'Page Rule turned off and on', JSON.stringify(toggled).slice(0, 200));
    const restoredRule = await ctx.send('PATCH', pageRulePath, { status: original });
    ctx.check(restoredRule?.rule?.status === original, 'Page Rule status restored', JSON.stringify(restoredRule).slice(0, 200));
  }

  // URL normalization: unknown values are refused; the Pro zone moves to RFC 3986 for incoming and origin URLs and back.
  const normalizationPath = `${cerZone}/url-normalization`;
  const normalizationBefore = await ctx.get(normalizationPath);
  await ctx.send('PUT', normalizationPath, { type: 'strict', scope: 'incoming' }, { expect: 400 });
  const normalized = await ctx.send('PUT', normalizationPath, { type: 'rfc3986', scope: 'both' });
  ctx.check(normalized?.type === 'rfc3986' && normalized.scope === 'both' && normalized.changed === true, 'URL normalization change',
    JSON.stringify(normalized).slice(0, 200));
  if (normalizationBefore?.type) {
    const restored = await ctx.send('PUT', normalizationPath, { type: normalizationBefore.type, scope: normalizationBefore.scope });
    ctx.check(restored?.type === normalizationBefore.type && restored.scope === normalizationBefore.scope, 'URL normalization restored', JSON.stringify(restored).slice(0, 200));
  }

  // Client-side security: switched on on the Free scratch zone (off in the demo), then rolled back from its snapshot.
  const clientPath = `${base}/client-security`;
  const clientBefore = await ctx.get(clientPath);
  ctx.check(clientBefore?.settings?.enabled === false && clientBefore.connections?.reason === 'plan', 'client-side security starts off on the Free zone',
    JSON.stringify(clientBefore).slice(0, 200));
  await ctx.send('PUT', `${clientPath}/status`, { enabled: 'on' }, { expect: 400 });
  const clientOn = await ctx.send('PUT', `${clientPath}/status`, { enabled: true });
  ctx.check(clientOn?.enabled === true && typeof clientOn.snapshotId === 'string', 'client-side security on (snapshotted)', JSON.stringify(clientOn).slice(0, 200));
  if (clientOn?.snapshotId) await ctx.send('POST', `/api/snapshots/${clientOn.snapshotId}/rollback`);
  ctx.check((await ctx.get(clientPath))?.settings?.enabled === false, 'client-side security rollback turns it off again', '');

  // Rules: create, edit, duplicate, delete; explain and dry run.
  const phase = 'http_request_firewall_custom';
  const before = ((await ctx.get(`${base}/rulesets`))?.phases ?? []).find((p: any) => p.phase === phase)?.rules ?? [];
  const expression = '(http.request.uri.path eq "/verify") and (ip.src ne 192.0.2.1)';
  await ctx.send('POST', `${base}/rulesets/${phase}/rules`, { rule: { description: 'verify rule', expression, action: 'block', enabled: true } }, { expect: [200, 201] });
  const withRule: any[] = ((await ctx.get(`${base}/rulesets`))?.phases ?? []).find((p: any) => p.phase === phase)?.rules ?? [];
  const rule = withRule.find((r) => r.description === 'verify rule');
  ctx.check(rule && withRule.length === before.length + 1, 'rule create adds the rule', `rules ${before.length} -> ${withRule.length}`);
  if (rule) {
    await ctx.send('PATCH', `${base}/rulesets/${phase}/rules/${rule.id}`, { rule: { description: 'verify rule (edited)', action: 'managed_challenge' } });
    await ctx.send('POST', `${base}/rulesets/${phase}/rules/${rule.id}/duplicate`, {}, { expect: [200, 201] });
    const all: any[] = ((await ctx.get(`${base}/rulesets`))?.phases ?? []).find((p: any) => p.phase === phase)?.rules ?? [];
    for (const extra of all.filter((r) => !before.some((b: any) => b.id === r.id))) {
      await ctx.send('DELETE', `${base}/rulesets/${phase}/rules/${extra.id}`);
    }
    const restored = ((await ctx.get(`${base}/rulesets`))?.phases ?? []).find((p: any) => p.phase === phase)?.rules ?? [];
    ctx.check(restored.length === before.length, 'rule delete restores the rule list', `rules ${before.length} -> ${restored.length}`);
  }
  const explained = await ctx.send('POST', '/api/rules/explain', { expression });
  ctx.check((explained?.clauses ?? []).length > 0, 'rule explain returns clauses', JSON.stringify(explained).slice(0, 160));
  const dryRun = await ctx.send('POST', `${base}/rulesets/dry-run`, {
    phase,
    request: { url: 'https://northwind-labs.example/verify', method: 'GET', ip: '203.0.113.9', country: 'DE', userAgent: 'verify/1.0' },
  });
  ctx.check(Array.isArray(dryRun?.evaluations), 'rule dry run evaluates the phase', JSON.stringify(dryRun).slice(0, 160));

  // The live probe would resolve a hostname: demo mode answers the lookup locally.
  const lookupsBefore = (await ctx.request('GET', '/__demo/stats')).body?.refusedLookups ?? 0;
  const probe = await ctx.request('POST', `${base}/rulesets/probe`, { url: 'https://northwind-labs.example/', method: 'HEAD' });
  const lookupsAfter = (await ctx.request('GET', '/__demo/stats')).body?.refusedLookups ?? 0;
  ctx.check(probe.status === 502 && lookupsAfter === lookupsBefore + 1, 'the live probe fails locally without a DNS query', `status ${probe.status}, refused lookups ${lookupsBefore} -> ${lookupsAfter}`);

  // Power tweaks: apply one, then put every setting it touched back.
  const tweaks: any[] = (await ctx.get(`${base}/tweaks`))?.tweaks ?? [];
  const tweak = tweaks.find((t) => t.id === 'http3') ?? tweaks.find((t) => t.available !== false && !t.error);
  if (tweak) {
    const settingsBefore: any[] = (await ctx.get(`${base}/settings`))?.settings ?? [];
    await ctx.send('POST', `${base}/tweaks/${tweak.id}/apply`, {});
    const settingsAfter: any[] = (await ctx.get(`${base}/settings`))?.settings ?? [];
    for (const original of settingsBefore) {
      const current = settingsAfter.find((s) => s.id === original.id);
      if (current && JSON.stringify(current.value) !== JSON.stringify(original.value)) {
        await ctx.send('PATCH', `${base}/settings/${original.id}`, { value: original.value });
      }
    }
  }
  ctx.check(tweak, 'the tweak catalogue offers a tweak to apply');

  // Zone lifecycle: pause / resume, analytics archive.
  const paused = await ctx.send('PATCH', base, { paused: true });
  ctx.check(paused?.zone?.paused === true, 'pausing a zone', JSON.stringify(paused).slice(0, 160));
  await ctx.send('PATCH', base, { paused: false });
  await ctx.send('PUT', `${base}/analytics/archive-policy`, { enabled: true, granularity: 'day', retentionDays: 90 });
  const pulled = await ctx.send('POST', `${base}/analytics/archive-now`);
  ctx.check(pulled?.pulled?.security > 0 && pulled.policy?.lastError === null, 'an archive pull keeps security events', JSON.stringify(pulled).slice(0, 200));
  const archived = await ctx.get(`${base}/analytics?range=archive`);
  ctx.check(archived?.security?.length > 0 && archived.totals?.securityEvents > 0, 'the archive serves security events', JSON.stringify(archived?.totals).slice(0, 200));
  await ctx.send('PUT', `${base}/analytics/archive-policy`, { enabled: false, granularity: 'day', retentionDays: 365 });

  // Snapshots: the writes above produced restore points.
  const snapshots: any[] = (await ctx.get(`${base}/snapshots?limit=50`))?.snapshots ?? [];
  ctx.check(snapshots.length > 0, 'writes produce snapshots', `got ${snapshots.length}`);

  // Adding and removing a zone.
  const northwind = ctx.account('Northwind Trading');
  const added = await ctx.send('POST', `/api/accounts/${northwind.cfAccountId}/zones`, { name: 'verify-zone.example', type: 'full' }, { expect: [200, 201] });
  const addedId = added?.zone?.cfZoneId;
  ctx.check(addedId && added.zone.status === 'pending', 'a new zone starts pending', JSON.stringify(added).slice(0, 200));
  if (addedId) {
    await ctx.get(`/api/zones/${addedId}/details`);
    await ctx.get(`/api/zones/${addedId}/dns`);
    await ctx.send('DELETE', `/api/zones/${addedId}?confirm=verify-zone.example`);
  }
  const zonesNow = (await ctx.get('/api/assets/zones'))?.zones ?? [];
  ctx.check(zonesNow.length === ctx.zones.length, 'the zone list is back to the fixture', `${zonesNow.length} of ${ctx.zones.length}`);

  await verifyTrafficApps(ctx);
}
