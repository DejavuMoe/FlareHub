import type { VerifyContext } from './verify-lib';

const MODULE_SOURCE = `export default {
  async fetch(request, env) {
    return new Response('verify-worker says ' + (env.GREETING ?? 'hi'));
  },
};
`;

/**
 * Compute area: Workers (scripts, settings, variables, secrets, versions, deployments, code,
 * cron triggers, workers.dev, custom domains, zone routes) and Pages (projects, deployments,
 * build logs, domains, environment variables). Writes run on throwaway resources that are
 * deleted again, plus one retry / rollback round trip on a seeded Pages project.
 */
export async function verifyCompute(ctx: VerifyContext): Promise<void> {
  const expectedScripts: Record<string, number> = { 'Northwind Trading': 6, 'Kite Labs': 0 };
  const expectedProjects: Record<string, number> = { 'Northwind Trading': 3, 'Kite Labs': 0 };
  const deploymentStatuses = new Set<string>();

  // ---- Live logs: a Northwind Worker's tail opens and streams an invocation ------------------------
  const tailAccount = ctx.accounts.find((account) => account.name === 'Northwind Trading');
  if (tailAccount) {
    const hangUp = new AbortController();
    const timer = setTimeout(() => hangUp.abort(), 8_000);
    let seen = '';
    try {
      const res = await fetch(`${ctx.baseUrl}/api/accounts/${tailAccount.cfAccountId}/workers/storefront-api/tail`, { headers: { Cookie: ctx.cookie() }, signal: hangUp.signal });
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
    ctx.check(seen.includes('event: ready') && seen.includes('event: log'), 'Worker live logs stream an invocation', seen.slice(0, 160));
  }

  // ---- Versions, gradual deployments and analytics: Northwind's storefront-api runs a 90/10 split; its canary's
  // detail hides secret values, analytics break the traffic down by version, an invalid split is refused, and a
  // new split is deployed and the original put back.
  if (tailAccount) {
    const one = `/api/accounts/${tailAccount.cfAccountId}/workers/storefront-api`;
    const wv = `/api/accounts/${tailAccount.cfAccountId}/worker-versions/storefront-api`;
    const split: Array<{ versionId: string; percentage: number }> = (await ctx.get(`${one}/deployments`))?.deployments?.[0]?.versions ?? [];
    ctx.check(split.length === 2 && split.map((v) => v.percentage).sort((a, b) => a - b).join('/') === '10/90', 'storefront-api runs a 90/10 gradual deployment', JSON.stringify(split));
    const canary = split.find((v) => v.percentage < 50)?.versionId;
    const detail = canary ? (await ctx.get(`${wv}/versions/${canary}`))?.version : null;
    ctx.check(detail?.bindings?.some((b: any) => b.type === 'secret_text' && b.redacted && !('text' in b)) && detail.compatibilityDate,
      'a Worker version shows its bindings without secret values', JSON.stringify(detail).slice(0, 160));
    const analytics = await ctx.get(`${wv}/analytics?range=24h`);
    ctx.check(analytics?.series?.length === 24 && analytics.totals?.requests > 0 && analytics.versions?.length >= 2,
      'Worker analytics: 24 hourly points, broken down by version', JSON.stringify(analytics?.totals));
    const month = await ctx.get(`${wv}/analytics?range=30d`);
    ctx.check(month?.series?.length === 30 && month.granularity === 'day', 'Worker analytics: 30 daily points', JSON.stringify(month?.totals));
    if (split.length === 2) {
      await ctx.send('POST', `${wv}/deployments`, { versions: split.map((v, i) => ({ versionId: v.versionId, percentage: i ? 40 : 50 })) }, { expect: 400 });
      const moved = await ctx.send('POST', `${wv}/deployments`, { versions: split.map((v) => ({ versionId: v.versionId, percentage: v.versionId === canary ? 25 : 75 })), intent: 'gradual' }, { expect: 201 });
      ctx.check(moved?.deployment?.versions?.some((v: any) => v.versionId === canary && v.percentage === 25), 'a gradual deployment moves the canary to 25%', JSON.stringify(moved).slice(0, 160));
      await ctx.send('POST', `${wv}/deployments`, { versions: split, message: 'verify: restore the 90/10 split' }, { expect: 201 });
    }
  }

  // ---- Reads: every account, every script and project -------------------------------------------
  for (const account of ctx.accounts) {
    const base = `/api/accounts/${account.cfAccountId}`;
    const scripts: any[] = (await ctx.get(`${base}/workers`))?.scripts ?? [];
    const subdomain = await ctx.get(`${base}/workers-subdomain`);
    if (account.name in expectedScripts) ctx.check(scripts.length === expectedScripts[account.name], `${account.name}: worker count`, `got ${scripts.length}`);
    else ctx.check(scripts.length > 0, `${account.name}: has workers`, `got ${scripts.length}`);
    if (account.name === 'Kite Labs') ctx.check(!subdomain?.subdomain, 'Kite Labs has no workers.dev subdomain', JSON.stringify(subdomain));
    else ctx.check(subdomain?.subdomain, `${account.name}: workers.dev subdomain`, JSON.stringify(subdomain));

    for (const script of scripts) {
      const one = `${base}/workers/${encodeURIComponent(script.id ?? script.name)}`;
      const settings = await ctx.get(`${one}/settings`);
      ctx.check(Array.isArray(settings?.bindings), `${script.id}: settings list bindings`, JSON.stringify(settings).slice(0, 160));
      const deployments = await ctx.get(`${one}/deployments`);
      ctx.check((deployments?.deployments ?? []).length > 0, `${script.id}: has a deployment`);
      const versions = await ctx.get(`${one}/versions?page=1&perPage=10`);
      ctx.check((versions?.versions ?? []).length > 0, `${script.id}: has versions`);
      const content = await ctx.get(`${one}/content`);
      ctx.check((content?.modules ?? []).length > 0, `${script.id}: code is readable`, JSON.stringify(content).slice(0, 160));
      await ctx.get(`${one}/schedules`);
      await ctx.get(`${one}/subdomain`);
      await ctx.get(`${one}/domains`);
    }

    const projects: any[] = (await ctx.get(`${base}/pages?page=1&perPage=10`))?.projects ?? [];
    if (account.name in expectedProjects) ctx.check(projects.length === expectedProjects[account.name], `${account.name}: Pages project count`, `got ${projects.length}`);
    else ctx.check(projects.length > 0, `${account.name}: has Pages projects`, `got ${projects.length}`);
    for (const project of projects) {
      const one = `${base}/pages/${encodeURIComponent(project.name)}`;
      await ctx.get(one);
      const deployments: any[] = (await ctx.get(`${one}/deployments?perPage=25`))?.deployments ?? [];
      await ctx.get(`${one}/deployments?env=preview&perPage=25`);
      await ctx.get(`${one}/deployments?env=production&page=2&perPage=5`);
      await ctx.get(`${one}/domains?page=1&perPage=20`);
      for (const deployment of deployments) deploymentStatuses.add(String(deployment.status ?? deployment.latestStage?.status ?? ''));
      // Build logs of the newest deployments and of the first one that did not succeed.
      const failed = deployments.find((d) => /fail/.test(String(d.status ?? d.latestStage?.status)));
      for (const deployment of [...deployments.slice(0, 2), ...(failed ? [failed] : [])]) {
        await ctx.get(`${one}/deployments/${deployment.id}/logs`);
      }
    }
  }
  ctx.check(deploymentStatuses.size >= 3, 'Pages deployments come in several states', [...deploymentStatuses].join(','));

  // ---- Reads: Worker routes of every zone -------------------------------------------------------------
  let zonesWithRoutes = 0;
  for (const zone of ctx.zones) {
    const routes = (await ctx.get(`/api/zones/${zone.cfZoneId}/workers/routes`))?.routes ?? [];
    if (routes.length) zonesWithRoutes++;
  }
  ctx.check(zonesWithRoutes >= 2, 'several zones have Worker routes', `got ${zonesWithRoutes}`);

  // ---- Writes: Worker lifecycle ---------------------------------------------------------------------------
  const northwind = ctx.account('Northwind Trading');
  const labs = ctx.zone('northwind-labs.example');
  const base = `/api/accounts/${northwind.cfAccountId}`;
  const worker = `${base}/workers/verify-worker`;

  // Leftovers of an interrupted earlier run would make the create below fail.
  await ctx.request('DELETE', worker);
  await ctx.request('DELETE', `${base}/pages/verify-site`);

  await ctx.send('POST', `${base}/workers`, { name: 'verify-worker', compatibilityDate: '2026-11-01', enableWorkersDev: true }, { expect: [200, 201] });
  await ctx.send('PATCH', `${worker}/settings`, {
    compatibilityFlags: ['nodejs_compat'],
    logpush: false,
    observability: { enabled: true, headSamplingRate: 0.5 },
  });
  await ctx.send('PUT', `${worker}/vars/GREETING`, { type: 'plain_text', value: 'hello' });
  await ctx.send('PUT', `${worker}/vars/LIMITS`, { type: 'json', value: '{"burst":20,"perMinute":300}' });
  await ctx.send('PUT', `${worker}/secrets`, { name: 'API_TOKEN', value: 'demo-secret-value' });
  const withBindings = await ctx.get(`${worker}/settings`);
  const bindingNames = (withBindings?.bindings ?? []).map((b: any) => b.name).sort().join(',');
  ctx.check(bindingNames === 'API_TOKEN,GREETING,LIMITS', 'variables and secrets show up as bindings', bindingNames);
  ctx.check(!JSON.stringify(withBindings).includes('demo-secret-value'), 'secret values are never returned');
  await ctx.send('DELETE', `${worker}/vars/LIMITS`);
  await ctx.send('DELETE', `${worker}/secrets/API_TOKEN`);

  // ---- Bindings editor: pickers list real resources; a Queue binding makes the Worker a producer of the queue and
  // ships as its own version; a secret binding is renamed without its value; unknown queues are refused.
  const resources = await ctx.get(`${base}/workers-binding-resources`);
  ctx.check(['kv', 'd1', 'r2', 'queues', 'hyperdrive', 'vectorize', 'secrets', 'workers', 'durableObjects'].every((key) => resources?.[key]?.available && resources[key].items.length > 0),
    'binding pickers list every kind of Northwind resource', JSON.stringify(resources).slice(0, 160));
  await ctx.send('PUT', `${worker}/bindings`, { type: 'queue', name: 'ORDERS', queueName: 'order-events' });
  const producerOf = (await ctx.get(`${base}/queues`))?.queues?.find((q: any) => q.name === 'order-events')?.producers ?? [];
  ctx.check(producerOf.some((p: any) => p.name === 'verify-worker'), 'a Queue binding makes the Worker a producer of the queue', JSON.stringify(producerOf));
  const bindingVersion = (await ctx.get(`${worker}/versions?page=1&perPage=10`))?.versions?.[0];
  ctx.check(bindingVersion?.message === 'Added Queue binding ORDERS → order-events', 'a binding change ships as a new version', JSON.stringify(bindingVersion));
  await ctx.send('PUT', `${worker}/bindings`, { type: 'secret_text', name: 'SIGNING_KEY', text: 'demo-binding-secret' });
  const renamedSecret = await ctx.send('PUT', `${worker}/bindings`, { type: 'secret_text', name: 'WEBHOOK_KEY', previousName: 'SIGNING_KEY' });
  ctx.check(renamedSecret?.bindings?.some((b: any) => b.name === 'WEBHOOK_KEY' && b.redacted) && !JSON.stringify(renamedSecret).includes('demo-binding-secret'),
    'a secret binding is renamed without its value', JSON.stringify(renamedSecret?.bindings).slice(0, 160));
  await ctx.send('PUT', `${worker}/bindings`, { type: 'queue', name: 'GHOST', queueName: 'no-such-queue' }, { expect: 502 });
  await ctx.send('DELETE', `${worker}/bindings/WEBHOOK_KEY`);
  await ctx.send('DELETE', `${worker}/bindings/ORDERS`);

  // ---- Durable Objects: namespaces with their storage backend, objects paged by cursor ------------------------
  const namespaces: any[] = (await ctx.get(`${base}/durable-objects/namespaces`))?.namespaces ?? [];
  ctx.check(namespaces.length === 3 && namespaces.some((ns) => ns.useSqlite === false), 'Northwind lists its Durable Object namespaces', JSON.stringify(namespaces).slice(0, 160));
  const carts = namespaces.find((ns) => ns.className === 'CartSession');
  if (carts) {
    const first = await ctx.get(`${base}/durable-objects/namespaces/${carts.id}/objects?limit=1000`);
    const second = first?.cursor ? await ctx.get(`${base}/durable-objects/namespaces/${carts.id}/objects?limit=1000&cursor=${encodeURIComponent(first.cursor)}`) : null;
    ctx.check(first?.objects?.length === 1000 && second?.objects?.length === 1000 && second.objects[0].id !== first.objects[0].id,
      'Durable Objects page through a namespace by cursor', JSON.stringify(second ?? first).slice(0, 160));
  }

  // ---- Account workers.dev subdomain: a taken name is refused, a change reads back and is put back ------------
  await ctx.send('PUT', `${base}/workers-subdomain`, { subdomain: 'aurora-studio' }, { expect: 502 });
  await ctx.send('PUT', `${base}/workers-subdomain`, { subdomain: 'northwind-verify' });
  ctx.check((await ctx.get(`${base}/workers-subdomain`))?.subdomain === 'northwind-verify', 'the workers.dev subdomain changes');
  await ctx.send('PUT', `${base}/workers-subdomain`, { subdomain: 'northwind-trading' });

  await ctx.send('PUT', `${worker}/content`, {
    format: 'modules',
    mainModule: 'index.js',
    modules: [
      { name: 'index.js', contentType: 'application/javascript+module', content: MODULE_SOURCE },
      { name: 'banner.txt', contentType: 'text/plain', content: 'verify banner\n' },
    ],
    message: 'verify: upload two modules',
  });
  const content = await ctx.get(`${worker}/content`);
  const main = (content?.modules ?? []).find((m: any) => m.name === 'index.js');
  ctx.check(main?.content === MODULE_SOURCE, 'uploaded code reads back unchanged', JSON.stringify(content).slice(0, 200));
  ctx.check((content?.modules ?? []).length === 2, 'both modules read back', `got ${(content?.modules ?? []).length}`);
  const kept = (await ctx.get(`${worker}/settings`))?.bindings ?? [];
  ctx.check(kept.some((b: any) => b.name === 'GREETING'), 'a code upload keeps the existing bindings', JSON.stringify(kept).slice(0, 200));

  const versions: any[] = (await ctx.get(`${worker}/versions?page=1&perPage=10`))?.versions ?? [];
  ctx.check(versions.length >= 2, 'every change publishes a version', `got ${versions.length}`);
  const oldest = versions[versions.length - 1];
  if (oldest?.id) await ctx.send('POST', `${worker}/deployments`, { versionId: oldest.id, message: 'verify: roll back' }, { expect: [200, 201] });

  await ctx.send('PUT', `${worker}/schedules`, { crons: ['*/15 * * * *', '0 3 * * 1'] });
  const schedules = (await ctx.get(`${worker}/schedules`))?.schedules ?? [];
  ctx.check(schedules.length === 2, 'cron triggers are stored', `got ${schedules.length}`);
  await ctx.send('POST', `${worker}/subdomain`, { enabled: false, previewsEnabled: false });

  const domain = await ctx.send('POST', `${worker}/domains`, { hostname: 'verify-worker.northwind-labs.example', zoneId: labs.cfZoneId }, { expect: [200, 201] });
  const domains = (await ctx.get(`${worker}/domains`))?.domains ?? [];
  ctx.check(domains.length === 1, 'the custom domain is attached', `got ${domains.length}`);
  const domainId = domain?.domain?.id ?? domains[0]?.id;
  if (domainId) await ctx.send('DELETE', `${worker}/domains/${domainId}`);

  const routesPath = `/api/zones/${labs.cfZoneId}/workers/routes`;
  const route = await ctx.send('POST', routesPath, { pattern: 'northwind-labs.example/verify/*', script: 'verify-worker' }, { expect: [200, 201] });
  const routeId = route?.route?.id;
  if (routeId) {
    await ctx.send('PUT', `${routesPath}/${routeId}`, { pattern: 'northwind-labs.example/verify-off/*', script: null });
    await ctx.send('DELETE', `${routesPath}/${routeId}`);
  }
  await ctx.send('DELETE', worker);
  const gone = await ctx.request('GET', `${worker}/settings`);
  ctx.check(gone.status >= 400, 'a deleted worker is gone', `status ${gone.status}`);

  // ---- Writes: Pages project lifecycle ------------------------------------------------------------------------
  const site = `${base}/pages/verify-site`;
  await ctx.send('POST', `${base}/pages`, { name: 'verify-site', productionBranch: 'main' }, { expect: [200, 201] });
  await ctx.send('PATCH', site, {
    productionBranch: 'release',
    buildConfig: { buildCommand: 'pnpm build', destinationDir: 'dist', rootDir: 'apps/site', buildCaching: true },
    deploymentConfigs: { production: { compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] } },
  });
  await ctx.send('PUT', `${site}/env/production/API_BASE`, { type: 'plain_text', value: 'https://api.northwind.example' });
  await ctx.send('PUT', `${site}/env/preview/SESSION_KEY`, { type: 'secret_text', value: 'demo-secret-value' });
  const detail = await ctx.get(site);
  ctx.check(JSON.stringify(detail).includes('API_BASE'), 'environment variables are listed', JSON.stringify(detail).slice(0, 200));
  ctx.check(!JSON.stringify(detail).includes('demo-secret-value'), 'secret environment values are never returned');
  await ctx.send('DELETE', `${site}/env/production/API_BASE`);
  await ctx.send('POST', `${site}/purge-build-cache`);
  await ctx.send('POST', `${site}/domains`, { name: 'verify-site.northwind-labs.example' }, { expect: [200, 201] });
  await ctx.send('PATCH', `${site}/domains/verify-site.northwind-labs.example`);
  await ctx.send('DELETE', `${site}/domains/verify-site.northwind-labs.example`);
  await ctx.send('DELETE', site);

  // Retry a failed build and roll production back and forth on a seeded project.
  const projects: any[] = (await ctx.get(`${base}/pages?page=1&perPage=10`))?.projects ?? [];
  let retried = false;
  let rolledBack = false;
  for (const project of projects) {
    const one = `${base}/pages/${encodeURIComponent(project.name)}`;
    const deployments: any[] = (await ctx.get(`${one}/deployments?env=production&perPage=25`))?.deployments ?? [];
    const failed = deployments.find((d) => /fail/.test(String(d.status ?? d.latestStage?.status)));
    if (failed && !retried) {
      const retry = await ctx.send('POST', `${one}/deployments/${failed.id}/retry`, undefined, { expect: [200, 201] });
      const retryId = retry?.deployment?.id;
      ctx.check(retryId && retryId !== failed.id, 'retry starts a new deployment', JSON.stringify(retry).slice(0, 200));
      if (retryId) {
        await ctx.get(`${one}/deployments/${retryId}/logs`);
        await ctx.send('DELETE', `${one}/deployments/${retryId}?force=true`);
      }
      retried = true;
    }
    const good = deployments.filter((d) => /success/.test(String(d.status ?? d.latestStage?.status)));
    if (good.length >= 2 && !rolledBack) {
      const back = await ctx.request('POST', `${one}/deployments/${good[1].id}/rollback`);
      if (back.status >= 200 && back.status < 300) {
        await ctx.send('POST', `${one}/deployments/${good[0].id}/rollback`);
        rolledBack = true;
      }
    }
  }
  ctx.check(retried, 'a failed production deployment exists to retry');
  ctx.check(rolledBack, 'a production rollback round trip ran');
}
