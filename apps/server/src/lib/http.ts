import type { Context } from 'hono';
import { getConnInfo } from '@hono/bun';
import { validator } from 'hono/validator';
import { fieldIssues, type IssueKey } from '@flarehub/shared';
import type { z } from 'zod';
import type { AppVariables } from '../auth/session';
import { config } from '../config';

export type AppEnv = { Variables: AppVariables };

/**
 * 400 for a body or query that fails its schema. `issues` carry the zod code and limits (see `FieldIssue`), so a
 * form can put each one next to its field in the user's language.
 */
function invalid(c: Context, issues: readonly z.core.$ZodIssue[]) {
  return c.json({ error: 'Invalid request', issues: fieldIssues(issues) }, 400);
}

/** 400 for one field the server could only check itself (a wrong current password), shaped like a schema issue. */
export function fieldError(c: Context, path: string, key: IssueKey, message: string) {
  return c.json({ error: message, issues: [{ path, code: 'custom', message, params: { key } }] }, 400);
}

/** Hono validator for a JSON body, typed by a Zod schema (keeps Hono RPC input types). */
export const jsonBody = <T extends z.ZodTypeAny>(schema: T) =>
  validator('json', (value, c) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) return invalid(c, parsed.error.issues);
    return parsed.data as z.output<T>;
  });

/** Hono validator for query parameters, typed by a Zod schema. */
export const queryParams = <T extends z.ZodTypeAny>(schema: T) =>
  validator('query', (value, c) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) return invalid(c, parsed.error.issues);
    return parsed.data as z.output<T>;
  });

/**
 * The client address a chain of `hops` trusted proxies reports. Each proxy appends the address it saw, so the
 * entry written by the outermost trusted proxy is `hops` from the right; anything further left came from the
 * client and can be made up.
 */
export function forwardedClientIp(header: string | undefined, hops: number): string | null {
  if (hops <= 0 || !header) return null;
  const chain = header.split(',').map((entry) => entry.trim()).filter(Boolean);
  return chain[Math.max(0, chain.length - hops)] ?? null;
}

/** Client IP: what the trusted proxies report when `FLAREHUB_TRUST_PROXY` is set, else the socket address. */
export function clientIp(c: Context): string | null {
  const forwarded = forwardedClientIp(c.req.header('x-forwarded-for'), config.trustProxy);
  if (forwarded) return forwarded;
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
