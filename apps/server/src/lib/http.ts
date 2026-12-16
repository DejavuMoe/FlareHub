import type { Context } from 'hono';
import { getConnInfo } from '@hono/bun';
import { validator } from 'hono/validator';
import type { z } from 'zod';
import type { AppVariables } from '../auth/session';

export type AppEnv = { Variables: AppVariables };

function invalid(c: Context, issues: z.ZodIssue[]) {
  return c.json(
    {
      error: 'Invalid request',
      issues: issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    },
    400
  );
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

/** Best-effort client IP: X-Forwarded-For first hop, else the socket address. */
export function clientIp(c: Context): string | null {
  const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (fwd) return fwd;
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
