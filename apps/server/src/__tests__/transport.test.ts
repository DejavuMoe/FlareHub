import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  cfFetch, cfSend, cfSendOk, CloudflareApiError, rateLimitKeyFor, setCloudflareFetch, setCloudflareRetry,
  type CfAuth,
} from '../cloudflare/client';
import { cfRateLimiter } from '../cloudflare/rate-limiter';

const auth: CfAuth = { credentialId: 'cred-transport', authType: 'user_token', secret: 'transport-secret-token-123' };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const ok = (result: unknown) => json({ success: true, errors: [], messages: [], result });

let calls: Array<{ method: string; url: string; headers: Headers }> = [];
/** Answers each call with the next queued reply; the last one repeats. */
function reply(...queue: Array<Response | Error>) {
  calls = [];
  setCloudflareFetch(async (url, init) => {
    calls.push({ method: init?.method ?? 'GET', url, headers: new Headers(init?.headers) });
    const next = queue[Math.min(calls.length - 1, queue.length - 1)]!;
    if (next instanceof Error) throw next;
    return next.clone();
  });
}

beforeEach(() => {
  cfRateLimiter.reset();
  setCloudflareRetry({ retries: 2, baseDelayMs: 1 });
});
afterAll(() => {
  setCloudflareFetch();
  setCloudflareRetry();
});

describe('Cloudflare transport', () => {
  test('a read that fails at the gateway is retried until it succeeds', async () => {
    reply(json({}, 503), new TypeError('socket closed'), ok({ id: 'z1' }));
    const res = await cfFetch<{ id: string }>(auth, '/zones/z1');
    expect(res.result).toEqual({ id: 'z1' });
    expect(calls).toHaveLength(3);
  });

  test('retries stop after the configured number and the last failure is reported', async () => {
    reply(json({ success: false, errors: [{ code: 1, message: 'bad gateway' }] }, 502));
    const error = await cfFetch(auth, '/zones/z1').catch((err) => err);
    expect(error).toBeInstanceOf(CloudflareApiError);
    expect(error.status).toBe(502);
    expect(calls).toHaveLength(3);
  });

  test('a write is sent once, whatever comes back', async () => {
    reply(json({}, 503));
    await expect(cfFetch(auth, '/zones/z1', { method: 'PATCH', body: { paused: true } })).rejects.toThrow();
    reply(new TypeError('socket closed'));
    await expect(cfSend(auth, '/zones/z1', { method: 'DELETE' })).rejects.toThrow(/Cloudflare request failed/);
    expect(calls).toHaveLength(1);
  });

  test('client errors, server errors and timeouts are not retried', async () => {
    for (const status of [400, 404, 500]) {
      reply(json({ success: false, errors: [{ code: 7003, message: 'no' }] }, status));
      await expect(cfFetch(auth, '/zones/z1')).rejects.toThrow();
      expect(calls).toHaveLength(1);
    }
    reply(new DOMException('The operation timed out.', 'TimeoutError'));
    await expect(cfFetch(auth, '/zones/z1')).rejects.toThrow(/Cloudflare request failed/);
    expect(calls).toHaveLength(1);
  });

  test('a 429 is not retried and blocks the identity for the time Cloudflare asks', async () => {
    reply(json({ success: false, errors: [{ code: 10000, message: 'rate limited' }] }, 429, { 'retry-after': '30' }));
    const error = await cfFetch(auth, '/zones').catch((err) => err);
    expect(error.status).toBe(429);
    expect(calls).toHaveLength(1);
    expect(() => cfRateLimiter.consume(rateLimitKeyFor(auth), 'interactive')).toThrow();
  });

  test('every attempt counts against the rate-limit budget', async () => {
    const used = () => cfRateLimiter.status(rateLimitKeyFor(auth)).used;
    reply(json({}, 503), json({}, 503), ok(null));
    await cfFetch(auth, '/zones');
    expect(used()).toBe(3);
  });

  test('caller headers are sent but cannot replace the credentials', async () => {
    reply(new Response('value'));
    const res = await cfSendOk(auth, '/accounts/a/r2/buckets/b/objects/k', {
      headers: { 'cf-r2-jurisdiction': 'eu', Authorization: 'Bearer someone-else' },
    });
    expect(await res.text()).toBe('value');
    expect(calls[0]!.headers.get('cf-r2-jurisdiction')).toBe('eu');
    expect(calls[0]!.headers.get('authorization')).toBe(`Bearer ${auth.secret}`);
  });

  test('a failed raw call reports sanitized upstream errors and never the secret', async () => {
    reply(json({ errors: [{ code: 10014, message: `bad token ${auth.secret}` }] }, 403));
    const error = await cfSendOk(auth, '/accounts/a/storage/kv/namespaces/n/values/k', { method: 'PUT', body: 'v' }).catch((err) => err);
    expect(error).toBeInstanceOf(CloudflareApiError);
    expect(error.status).toBe(403);
    expect(error.errors[0].code).toBe(10014);
    expect(error.message).not.toContain(auth.secret);
  });

  test('redirects are refused', async () => {
    reply(new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }));
    await expect(cfSend(auth, '/zones')).rejects.toThrow(/unexpected redirect/);
    expect(calls).toHaveLength(1);
  });
});
