import { log } from '../lib/log';
/**
 * In-memory sliding-window rate limiter keyed by Cloudflare identity.
 *
 * Cloudflare enforces 1,200 requests / 5 minutes per user identity (shared by every token of
 * that user and the official dashboard). Exceeding it yields HTTP 429 and blocks the whole
 * window, so Flarehub tracks its own usage and refuses requests before Cloudflare would.
 *
 * - `interactive` requests (user-initiated) may use the full budget.
 * - `background` requests (sync jobs, archival) stop at the warning watermark (80%) so they
 *   always leave headroom for interactive operations.
 */

export const CF_RATE_LIMIT = 1200;
export const CF_RATE_WINDOW_SECONDS = 300;
export const CF_RATE_WARNING_RATIO = 0.8;

export type RequestPriority = 'interactive' | 'background';

export interface RateLimitStatus {
  used: number;
  limit: number;
  windowSeconds: number;
  remaining: number;
  warning: boolean;
  /** Epoch ms until which the identity is blocked (set after Cloudflare answered 429). */
  blockedUntil: number | null;
}

export class RateLimitExceededError extends Error {
  readonly status = 429;
  constructor(
    readonly key: string,
    readonly retryAfterMs: number,
    reason: string
  ) {
    super(reason);
    this.name = 'RateLimitExceededError';
  }
}

interface Bucket {
  /** Ascending request timestamps (ms) inside the current window. */
  hits: number[];
  blockedUntil: number | null;
  warned: boolean;
}

export interface SlidingWindowRateLimiterOptions {
  limit?: number;
  windowMs?: number;
  warningRatio?: number;
  now?: () => number;
  onWarning?: (key: string, status: RateLimitStatus) => void;
}

export class SlidingWindowRateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  readonly warningRatio: number;
  private readonly now: () => number;
  private readonly onWarning?: (key: string, status: RateLimitStatus) => void;
  private readonly buckets = new Map<string, Bucket>();
  private onBlocked?: (key: string, blockedUntil: number) => void;

  constructor(opts: SlidingWindowRateLimiterOptions = {}) {
    this.limit = opts.limit ?? CF_RATE_LIMIT;
    this.windowMs = opts.windowMs ?? CF_RATE_WINDOW_SECONDS * 1000;
    this.warningRatio = opts.warningRatio ?? CF_RATE_WARNING_RATIO;
    this.now = opts.now ?? Date.now;
    this.onWarning = opts.onWarning;
  }

  private get warningThreshold(): number {
    return Math.floor(this.limit * this.warningRatio);
  }

  private bucket(key: string): Bucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { hits: [], blockedUntil: null, warned: false };
      this.buckets.set(key, b);
    }
    return b;
  }

  private prune(b: Bucket, now: number): void {
    const cutoff = now - this.windowMs;
    let drop = 0;
    while (drop < b.hits.length && b.hits[drop]! <= cutoff) drop++;
    if (drop > 0) b.hits.splice(0, drop);
    if (b.blockedUntil !== null && b.blockedUntil <= now) b.blockedUntil = null;
    if (b.hits.length < this.warningThreshold) b.warned = false;
  }

  /**
   * Records one request for `key`, or throws RateLimitExceededError when the budget for the
   * given priority is exhausted.
   */
  consume(key: string, priority: RequestPriority = 'interactive'): RateLimitStatus {
    const now = this.now();
    const b = this.bucket(key);
    this.prune(b, now);

    if (b.blockedUntil !== null) {
      throw new RateLimitExceededError(
        key,
        b.blockedUntil - now,
        'Cloudflare rate limit hit (HTTP 429); requests are paused until the window resets'
      );
    }

    const ceiling = priority === 'background' ? this.warningThreshold : this.limit;
    if (b.hits.length >= ceiling) {
      const oldest = b.hits[b.hits.length - ceiling] ?? now;
      throw new RateLimitExceededError(
        key,
        Math.max(0, oldest + this.windowMs - now),
        priority === 'background'
          ? `Background request deferred: Cloudflare usage is above ${Math.round(this.warningRatio * 100)}% of ${this.limit} req / ${this.windowMs / 1000}s`
          : `Local Cloudflare rate-limit guard: ${this.limit} requests in ${this.windowMs / 1000}s reached`
      );
    }

    b.hits.push(now);
    const status = this.statusOf(b);
    if (status.warning && !b.warned) {
      b.warned = true;
      this.onWarning?.(key, status);
    }
    return status;
  }

  /** Marks the identity as blocked for a full window (Cloudflare answered 429). */
  markBlocked(key: string, retryAfterMs?: number): void {
    const b = this.bucket(key);
    b.blockedUntil = this.now() + (retryAfterMs ?? this.windowMs);
    this.onBlocked?.(key, b.blockedUntil);
  }

  /**
   * Puts back a block that was in force before a restart. Without it a restart during a Cloudflare 429 window
   * sends requests straight back into the block, and each of them can extend it.
   */
  restoreBlock(key: string, blockedUntil: number): void {
    if (blockedUntil > this.now()) this.bucket(key).blockedUntil = blockedUntil;
  }

  /** Called whenever an identity is blocked, so the block can be written somewhere that outlives the process. */
  onBlock(listener: ((key: string, blockedUntil: number) => void) | undefined): void {
    this.onBlocked = listener;
  }

  status(key: string): RateLimitStatus {
    const b = this.buckets.get(key);
    if (!b) return this.statusOf({ hits: [], blockedUntil: null, warned: false });
    this.prune(b, this.now());
    return this.statusOf(b);
  }

  reset(key?: string): void {
    if (key === undefined) this.buckets.clear();
    else this.buckets.delete(key);
  }

  private statusOf(b: Bucket): RateLimitStatus {
    const used = b.hits.length;
    return {
      used,
      limit: this.limit,
      windowSeconds: Math.round(this.windowMs / 1000),
      remaining: Math.max(0, this.limit - used),
      warning: used >= this.warningThreshold || b.blockedUntil !== null,
      blockedUntil: b.blockedUntil,
    };
  }
}

/** Process-wide limiter shared by every Cloudflare call. */
export const cfRateLimiter = new SlidingWindowRateLimiter({
  onWarning: (key, s) => {
    log.warn(`Cloudflare API usage for ${key} reached ${s.used}/${s.limit} in ${s.windowSeconds}s (>= ${Math.round(CF_RATE_WARNING_RATIO * 100)}%)`
    );
  },
});

export function rateLimitKeyForCredential(credentialId: string): string {
  return `cred:${credentialId}`;
}

export interface RateLimitIdentity {
  credentialId?: string | null;
  authType?: string | null;
  /** Cloudflare user id, learned from `GET /user` when the credential is allowed to read it. */
  userId?: string | null;
  email?: string | null;
  accountId?: string | null;
}

/**
 * Cloudflare's 1,200 req / 5 min budget belongs to the Cloudflare identity, not to a single
 * token, so credentials of the same identity must share one bucket:
 * - `user:<id>` when the Cloudflare user id is known: every User API Token and the Global API Key of one
 *   user then land in the same bucket, whether or not an email was filled in;
 * - `email:<email>` when only the Cloudflare user email is known (a hint on a token that cannot read `/user`);
 * - `account:<id>` for Account API Tokens (owned by that account);
 * - `cred:<credentialId>` as the fallback when the identity is unknown.
 * Returns null when nothing identifies the caller (ad-hoc verification of an unsaved secret).
 */
export function rateLimitIdentityKey(id: RateLimitIdentity): string | null {
  const userId = id.userId?.trim();
  // An Account API Token belongs to its account, whoever created it.
  if (userId && id.authType !== 'account_token') return `user:${userId}`;
  const email = id.email?.trim().toLowerCase();
  if (email) return `email:${email}`;
  const accountId = id.accountId?.trim();
  if (id.authType === 'account_token' && accountId) return `account:${accountId}`;
  if (id.credentialId) return rateLimitKeyForCredential(id.credentialId);
  return null;
}

/** The limiter key a stored credential is accounted under. */
export function rateLimitKeyForCredentialRow(row: {
  id: string;
  authType: string;
  cfUserId?: string | null;
  emailHint: string | null;
  accountIdHint: string | null;
}): string {
  return (
    rateLimitIdentityKey({
      credentialId: row.id,
      authType: row.authType,
      userId: row.cfUserId,
      email: row.emailHint,
      accountId: row.accountIdHint,
    }) ?? rateLimitKeyForCredential(row.id)
  );
}

/** Rate-limit status for a stored credential (shared with other credentials of its identity). */
export function getCredentialRateLimitStatus(row: {
  id: string;
  authType: string;
  cfUserId?: string | null;
  emailHint: string | null;
  accountIdHint: string | null;
}): RateLimitStatus & { identity: string } {
  const key = rateLimitKeyForCredentialRow(row);
  return { ...cfRateLimiter.status(key), identity: key };
}
