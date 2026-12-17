import type { ProductUnavailable } from '@flarehub/shared';
import { CloudflareApiError } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import type { AccountContext } from './dev-platform';

/**
 * Helpers shared by the newer developer products (Hyperdrive, Vectorize, Secrets Store).
 */

/**
 * Cloudflare's refusal to read a product at all (403: not enabled for the account, a plan that lacks it, or a token
 * without the product's permission) as an "unavailable" answer the page can explain; anything else is rethrown.
 */
export function unavailable(ctx: AccountContext, err: unknown): ProductUnavailable {
  if (err instanceof CloudflareApiError && (err.status === 403 || err.status === 402)) {
    return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
  }
  throw err;
}

const REDACTED = '[REDACTED]';

/**
 * Runs a Cloudflare call that carries write-only values (a database password, a secret's value) and makes sure an
 * error never repeats them, so neither the response nor the audit row can leak one.
 */
export async function withoutEcho<T>(values: ReadonlyArray<string | null | undefined>, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const secrets = values.filter((value): value is string => typeof value === 'string' && value.length >= 4);
    if (!secrets.length || !(err instanceof Error)) throw err;
    const scrub = (text: string) => secrets.reduce((out, secret) => out.split(secret).join(REDACTED), text);
    if (err instanceof CloudflareApiError) {
      throw new CloudflareApiError(scrub(err.message), err.status, err.errors.map((e) => ({ code: e.code, message: scrub(e.message) })));
    }
    err.message = scrub(err.message);
    throw err;
  }
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping the order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
