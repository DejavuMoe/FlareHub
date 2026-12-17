import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Live logs of a Worker against the demo's fake Cloudflare: the fake hands out a tail and its connector makes up an
// invocation every second or so (the first after 50 ms).
const h = await demoHarness('worker-tail');
const { accountByKey } = await import('../demo/data');
const { openDemoTails } = await import('../demo/fake-compute');
const { normalizeTailEvent } = await import('../services/worker-tail');
const northwind = accountByKey('northwind');
const url = (script: string) => `/api/accounts/${northwind.id}/workers/${script}/tail`;

const owner = await h.owner('northwind');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });

afterAll(() => h.cleanup());

/** Reads SSE frames until `until` says stop (or the stream ends), then hangs up. */
async function readEvents(client: typeof owner, path: string, until: (events: Array<{ event: string; data: any }>) => boolean) {
  const abort = new AbortController();
  const response = await client.open(path, abort.signal);
  const events: Array<{ event: string; data: any }> = [];
  if (response.status !== 200) return { status: response.status, events, body: await response.json() };
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (!until(events)) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      events.push({ event, data: data ? JSON.parse(data) : null });
    }
  }
  abort.abort();
  await reader.cancel().catch(() => undefined);
  return { status: response.status, events, headers: response.headers };
}

describe('Worker live logs', () => {
  test('streams invocations without request headers, and deletes the tail when the viewer leaves', async () => {
    const result = await readEvents(admin, url('storefront-api'), (events) => events.filter((e) => e.event === 'log').length >= 2);
    expect(result.status).toBe(200);
    expect(result.headers?.get('content-type')).toContain('text/event-stream');
    expect(result.events[0]).toMatchObject({ event: 'ready', data: { id: expect.any(String), expiresAt: expect.any(String) } });
    const log = result.events.find((e) => e.event === 'log')!.data;
    expect(log).toMatchObject({ kind: 'fetch', outcome: expect.any(String), request: { method: expect.any(String), url: expect.stringContaining('https://') } });
    expect(JSON.stringify(result.events)).not.toContain('session=demo');
    expect(h.writes('/tails').at(0)).toMatchObject({ method: 'POST', path: `/accounts/${northwind.id}/workers/scripts/storefront-api/tails` });
    expect(h.audits('workers.tail.start').at(-1)).toMatchObject({ status: 'ok', summary: 'Start live logs of Worker storefront-api' });
    // Hanging up closes the socket and deletes the tail at Cloudflare.
    for (let i = 0; i < 50 && openDemoTails().length; i++) await Bun.sleep(20);
    expect(openDemoTails()).toHaveLength(0);
    expect(h.writes('/tails/').at(-1)).toMatchObject({ method: 'DELETE' });
  });

  test('needs write access to the Worker; an unknown Worker is a 404', async () => {
    expect((await readEvents(h.anonymous() as typeof owner, url('storefront-api'), () => true)).status).toBe(401);
    expect((await readEvents(viewer, url('storefront-api'), () => true)).status).toBe(403);
    expect((await readEvents(operator, url('storefront-api'), () => true)).status).toBe(403);
    const missing = await readEvents(owner, url('no-such-worker'), () => true);
    expect(missing.status).toBe(404);
    expect(h.audits('workers.tail.start').at(-1)).toMatchObject({ status: 'error' });
    expect(openDemoTails()).toHaveLength(0);
  });

  test('normalizes every kind of invocation and keeps console output readable', () => {
    expect(normalizeTailEvent({ hello: 1 })).toBeNull();
    const scheduled = normalizeTailEvent({ outcome: 'ok', eventTimestamp: 5, event: { cron: '0 3 * * *', scheduledTime: 5 }, logs: [{ level: 'info', timestamp: 6, message: ['rows', { n: 2 }] }] });
    expect(scheduled).toEqual({ timestamp: 5, kind: 'scheduled', outcome: 'ok', request: null, trigger: '0 3 * * *', logs: [{ level: 'info', timestamp: 6, message: 'rows {"n":2}' }], exceptions: [] });
    const fetch = normalizeTailEvent({ outcome: 'exception', event: { request: { url: 'https://a.example/x', method: 'POST', headers: { authorization: 'Bearer x' }, cf: { country: 'DE', colo: 'FRA' } } },
      exceptions: [{ name: 'TypeError', message: 'x is undefined', timestamp: 9 }], logs: [{ level: 'shout', message: 'a'.repeat(5000) }] })!;
    expect(fetch.request).toEqual({ method: 'POST', url: 'https://a.example/x', status: null, country: 'DE', colo: 'FRA' });
    expect(JSON.stringify(fetch)).not.toContain('Bearer');
    expect(fetch.logs[0]!.level).toBe('log');
    expect(fetch.logs[0]!.message.length).toBeLessThanOrEqual(4001);
    expect(normalizeTailEvent({ outcome: 'ok', event: { queue: 'orders', batchSize: 3 } })).toMatchObject({ kind: 'queue', trigger: 'orders' });
    expect(normalizeTailEvent({ outcome: 'ok', event: { mailFrom: 'a@b.example', rcptTo: 'c@d.example' } })).toMatchObject({ kind: 'email', trigger: 'a@b.example' });
  });
});
