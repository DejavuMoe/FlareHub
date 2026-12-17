import type { VerifyContext } from './verify-lib';

/**
 * Workflows, the Workers AI model catalogue and AI Gateway, called from the hub self-check. Every account reads all
 * three; on Northwind an instance of `order-fulfilment` is started, paused, resumed and terminated, a gateway is
 * created, edited and deleted, and logs are filtered with one stored body read. Kite shows the catalogue as
 * unavailable (its credential has no Workers AI permission). Throwaway objects are removed again.
 */
export async function verifyAiProducts(ctx: VerifyContext): Promise<void> {
  for (const account of ctx.accounts) {
    const root = `/api/accounts/${account.cfAccountId}`;

    // ---- Workflows --------------------------------------------------------------------------------------------
    const workflows = await ctx.get(`${root}/workflows`);
    ctx.check(workflows?.available === true && Array.isArray(workflows.workflows), `${account.name}: Workflows`, JSON.stringify(workflows).slice(0, 160));
    if (account.name === 'Kite Labs') ctx.check(workflows?.workflows?.length === 0, 'Kite has no workflows', '');
    if (account.name === 'Northwind Trading') {
      const wf = `${root}/workflows/order-fulfilment`;
      const fulfilment = workflows?.workflows?.find((w: any) => w.name === 'order-fulfilment');
      const total = Object.values(fulfilment?.instances ?? {}).reduce((sum: number, n: any) => sum + n, 0);
      ctx.check(total >= 30, 'order-fulfilment has its instances', JSON.stringify(fulfilment).slice(0, 160));
      const versions = await ctx.get(`${wf}/versions`);
      ctx.check(versions?.versions?.length >= 1, 'workflow versions', JSON.stringify(versions).slice(0, 160));
      const errored = await ctx.get(`${wf}/instances?status=errored`);
      const failed = errored?.instances?.[0];
      ctx.check(failed && errored.instances.every((i: any) => i.status === 'errored'), 'instances filter by status', JSON.stringify(errored).slice(0, 160));
      if (failed) {
        const detail = await ctx.get(`${wf}/instances/${failed.id}`);
        ctx.check(detail?.instance?.error?.name && detail.instance.steps?.length > 0, 'an errored instance shows its error and steps', JSON.stringify(detail?.instance?.error));
      }
      await ctx.send('POST', `${wf}/instances`, { params: '{"orderId": ' }, { expect: 400 });
      const created = await ctx.send('POST', `${wf}/instances`, { params: JSON.stringify({ orderId: 'NW-VERIFY' }) }, { expect: 201 });
      const id = created?.instance?.id;
      ctx.check(id, 'an instance is started', JSON.stringify(created).slice(0, 160));
      if (id) {
        const status = `${wf}/instances/${id}/status`;
        ctx.check((await ctx.send('PATCH', status, { action: 'pause' }))?.status === 'paused', 'an instance pauses', '');
        await ctx.send('PATCH', status, { action: 'pause' }, { expect: 409 });
        ctx.check((await ctx.send('PATCH', status, { action: 'resume' }))?.status === 'running', 'an instance resumes', '');
        ctx.check((await ctx.send('PATCH', status, { action: 'terminate' }))?.status === 'terminated', 'an instance is terminated', '');
      }
      await ctx.send('DELETE', `${root}/workflows/no-such-workflow`, undefined, { expect: 404 });
    }

    // ---- Workers AI catalogue ---------------------------------------------------------------------------------
    const catalog = await ctx.get(`${root}/workers-ai`);
    if (account.name === 'Kite Labs') {
      ctx.check(catalog?.available === false && catalog.reason === 'permission', 'Kite: the Workers AI catalogue is unavailable', JSON.stringify(catalog).slice(0, 160));
    } else {
      ctx.check(catalog?.available && catalog.models?.length >= 40 && catalog.tasks?.length > 0, `${account.name}: Workers AI models`, `models ${catalog?.models?.length}`);
      const schema = await ctx.get(`${root}/workers-ai/schema?model=${encodeURIComponent('@cf/meta/llama-3.1-8b-instruct')}`);
      ctx.check(schema?.input && schema.output, 'a model schema', JSON.stringify(schema).slice(0, 120));
      await ctx.get(`${root}/workers-ai/schema?model=nonsense`, { expect: 400 });
    }

    // ---- AI Gateway -------------------------------------------------------------------------------------------
    const ag = `${root}/ai-gateway`;
    const listed = await ctx.get(ag);
    ctx.check(listed?.available === true && Array.isArray(listed.gateways), `${account.name}: AI gateways`, JSON.stringify(listed).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;
    const logs = await ctx.get(`${ag}/gateways/storefront-assistant/logs?provider=openai&success=true`);
    ctx.check(logs?.totalCount > 0 && logs.logs.every((log: any) => log.provider === 'openai' && log.success), 'AI Gateway logs filter by provider and outcome', JSON.stringify(logs).slice(0, 160));
    const stored = logs?.logs?.find((log: any) => log.payloadStored);
    if (stored) {
      const detail = await ctx.get(`${ag}/gateways/storefront-assistant/logs/${stored.id}`);
      ctx.check(detail?.log?.id === stored.id && !JSON.stringify(detail).includes('request_head'), 'an AI Gateway log detail without body previews', '');
      const body = await ctx.send('POST', `${ag}/gateways/storefront-assistant/logs/${stored.id}/request`);
      ctx.check(body?.part === 'request' && body.body, 'a stored request body is read on demand', '');
    }
    const url = await ctx.get(`${ag}/gateways/storefront-assistant/url/openai`);
    ctx.check(String(url?.url).startsWith('https://gateway.ai.cloudflare.com/v1/'), 'the gateway endpoint URL for a provider', JSON.stringify(url));
    const settings = {
      cacheTtl: 60, cacheInvalidateOnUpdate: false, collectLogs: true, rateLimitingLimit: 0, rateLimitingInterval: 0, rateLimitingTechnique: 'fixed',
      authentication: true, logManagement: null, logManagementStrategy: null,
    };
    await ctx.send('POST', `${ag}/gateways`, { ...settings, id: 'verify-gw', authentication: false }, { expect: 400 });
    const created = await ctx.send('POST', `${ag}/gateways`, { ...settings, id: 'verify-gw' }, { expect: 201 });
    ctx.check(created?.gateway?.id === 'verify-gw', 'an AI gateway is created', JSON.stringify(created).slice(0, 160));
    if (created?.gateway?.id) {
      const edited = await ctx.send('PUT', `${ag}/gateways/verify-gw`, { ...settings, cacheTtl: 0, rateLimitingLimit: 10, rateLimitingInterval: 60 });
      ctx.check(edited?.gateway?.cacheTtl === 0 && edited.gateway.rateLimitingLimit === 10, 'an AI gateway is edited', JSON.stringify(edited).slice(0, 160));
      await ctx.send('PUT', `${ag}/gateways/verify-gw`, { ...settings, authentication: false }, { expect: 400 });
      await ctx.send('DELETE', `${ag}/gateways/verify-gw`, undefined, { expect: 204 });
    }
  }
}
