import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { currentRequestId, log, requestContext, requestIdFrom } from '../lib/log';

afterEach(() => {
  delete process.env.FLAREHUB_LOG_FORMAT;
});

describe('logging', () => {
  test('text lines keep the familiar prefix and name the request they belong to', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      log.warn('sync failed for', 'alpha.com', new Error('boom'));
      expect(warn.mock.calls.at(-1)).toEqual(['[flarehub] sync failed for', 'alpha.com', 'boom']);
      requestContext.run({ requestId: 'req-12345678' }, () => log.warn('inside'));
      expect(warn.mock.calls.at(-1)).toEqual(['[flarehub] inside', '(request req-12345678)']);
    } finally {
      warn.mockRestore();
    }
  });

  test('JSON lines are one object each, with a stack only for errors', () => {
    process.env.FLAREHUB_LOG_FORMAT = 'json';
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const info = spyOn(console, 'log').mockImplementation(() => {});
    try {
      requestContext.run({ requestId: 'req-12345678' }, () => log.error('Unhandled error:', new Error('boom')));
      const line = JSON.parse(error.mock.calls.at(-1)![0] as string);
      expect(line).toMatchObject({ level: 'error', msg: 'Unhandled error:', detail: ['boom'], requestId: 'req-12345678' });
      expect(line.stack).toContain('boom');
      expect(Number.isNaN(Date.parse(line.ts))).toBe(false);

      log.info('listening', { port: 3456 });
      const plain = JSON.parse(info.mock.calls.at(-1)![0] as string);
      expect(plain).toMatchObject({ level: 'info', msg: 'listening', detail: [{ port: 3456 }] });
      expect(plain).not.toHaveProperty('requestId');
      expect(plain).not.toHaveProperty('stack');
    } finally {
      error.mockRestore();
      info.mockRestore();
    }
  });

  test('an inbound request id is kept only when it cannot forge a log line', () => {
    expect(requestIdFrom('edge-7f3a9c21.abc_DEF')).toBe('edge-7f3a9c21.abc_DEF');
    for (const bad of [undefined, '', 'short', 'has space 12345', 'new\nline-123456', 'x'.repeat(65), '{"level":"error"}']) {
      expect(requestIdFrom(bad)).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  test('the request id reaches code awaited deep inside a handler', async () => {
    const app = new Hono()
      .use(async (c, next) => {
        await requestContext.run({ requestId: requestIdFrom(c.req.header('x-request-id')) }, next);
      })
      .get('/', async (c) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return c.json({ seen: currentRequestId() });
      });
    const [a, b] = await Promise.all([
      app.request('/', { headers: { 'x-request-id': 'request-aaaa' } }),
      app.request('/', { headers: { 'x-request-id': 'request-bbbb' } }),
    ]);
    expect(await a.json()).toEqual({ seen: 'request-aaaa' });
    expect(await b.json()).toEqual({ seen: 'request-bbbb' });
    expect(currentRequestId()).toBeUndefined();
  });
});
