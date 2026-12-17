import { afterAll, describe, expect, test } from 'bun:test';
import { CloudflareApiError, cfFetch, setCloudflareFetch, type CfAuth } from '../cloudflare/client';

const auth: CfAuth = { authType: 'account_token', secret: 'test-secret-value-0123456789', accountId: 'acc' };

function answer(status: number, errors: unknown[]) {
  setCloudflareFetch(async () => new Response(JSON.stringify({ success: false, errors, messages: [], result: null }), {
    status, headers: { 'Content-Type': 'application/json' },
  }));
}

async function failure(): Promise<CloudflareApiError> {
  try {
    await cfFetch(auth, '/accounts/acc/email/sending/suppressions/x', { method: 'PATCH' });
  } catch (error) {
    if (error instanceof CloudflareApiError) return error;
    throw error;
  }
  throw new Error('expected a Cloudflare error');
}

afterAll(() => setCloudflareFetch());

describe('Cloudflare error envelopes', () => {
  test('keep numeric codes', async () => {
    answer(400, [{ code: 1004, message: 'DNS Validation Error' }]);
    const error = await failure();
    expect(error.errors).toEqual([{ code: 1004, message: 'DNS Validation Error' }]);
    expect(error.message).toBe('1004: DNS Validation Error');
  });

  test('keep string codes, as the suppression list answers', async () => {
    answer(400, [{ code: 'scope_immutable', message: 'The scope of a suppression cannot be changed.' }]);
    const error = await failure();
    expect(error.errors).toEqual([{ code: 'scope_immutable', message: 'The scope of a suppression cannot be changed.' }]);
    expect(error.message).toContain('scope_immutable');
  });

  test('drop codes that are neither a number nor a short identifier', async () => {
    answer(400, [{ code: { nested: true }, message: 'odd' }, { code: 'has spaces and <markup>', message: 'odd too' }]);
    const error = await failure();
    expect(error.errors.map((e) => e.code)).toEqual([0, 0]);
  });
});
