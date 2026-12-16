import { z } from 'zod';

/**
 * Validation shared by the server and the forms: named formats, and one serialised shape for the issues a
 * schema reports. The server answers an invalid request with these issues (400 `{ error, issues }`); a form
 * checks its values against the same schema and shows the same issues next to the fields, in the user's
 * language (the web keys its messages on `code`, `format` and `params.key`, not on the English `message`).
 */

/** Values with a fixed shape. A regex check made with `formatted()` reports the format's name, not its pattern. */
export const FORMATS = {
  /** Cloudflare account, zone and other 32-character hex IDs. */
  cfId: /^[0-9a-fA-F]{32}$/,
  /** A FlareHub or Cloudflare resource ID used as a scope (letters, digits, `_` and `-`). */
  resourceId: /^[A-Za-z0-9_-]{1,64}$/,
  totp: /^\d{6}$/,
  telegramBotToken: /^\d+:[A-Za-z0-9_-]{10,128}$/,
  telegramChatId: /^-?\d{1,16}$/,
  telegramSecret: /^[A-Za-z0-9_-]{1,256}$/,
  telegramUserId: /^\d{1,16}$/,
} as const;

export type FormatName = keyof typeof FORMATS;

/** English explanation sent by the server; forms show their own text for `format`. */
const FORMAT_HINTS: Record<FormatName, string> = {
  cfId: 'Expected a 32-character hexadecimal ID',
  resourceId: 'Expected letters, digits, "_" or "-" (at most 64)',
  totp: 'Expected a 6-digit code',
  telegramBotToken: 'Expected a bot token such as 123456:ABC-DEF…',
  telegramChatId: 'Expected a numeric chat ID',
  telegramSecret: 'Use letters, digits, "_" or "-" (at most 256)',
  telegramUserId: 'Expected a numeric Telegram user ID',
};

const FORMAT_BY_PATTERN = new Map<string, FormatName>(
  (Object.entries(FORMATS) as Array<[FormatName, RegExp]>).map(([name, pattern]) => [pattern.toString(), name]),
);

/** A string in one of the named formats. */
export function formatted(name: FormatName) {
  return z.string().regex(FORMATS[name], FORMAT_HINTS[name]);
}

/**
 * A trimmed string that is empty, missing, or in the named format; reported like `formatted()` when it is not.
 * Empty comes out as `undefined`.
 */
export function optionalFormatted(name: FormatName) {
  return z.string().trim()
    .refine((value) => value === '' || FORMATS[name].test(value), { message: FORMAT_HINTS[name], params: { format: name } })
    .transform((value) => value || undefined)
    .optional();
}

/**
 * Custom issue codes a form can show in its own words: pass `params: { key }` to `refine` / `addIssue`, with a
 * key from this list (the web has a message for each).
 */
export type IssueKey = 'required' | 'ipv4' | 'ipv6' | 'mismatch' | 'json' | 'nothingToUpdate' | 'httpsUrl' | 'scopeRequired'
  | 'samePassword' | 'wrongPassword';

export function keyed(key: IssueKey) {
  return { params: { key } };
}

/** JSON text holding an object (a form's code field), parsed; anything else is reported as `json`. */
export const JsonObjectText = z.string().transform((text, ctx) => {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // reported below
  }
  ctx.addIssue({ code: 'custom', message: 'Expected a JSON object', ...keyed('json') });
  return z.NEVER;
});

/** One problem with a request body or a form value, as the server sends it and as forms read it. */
export interface FieldIssue {
  /** Dotted path of the value (`bindings.0.scopeId`); empty for the body as a whole. */
  path: string;
  /** zod issue code (`too_small`, `invalid_format`, `custom`, …). */
  code: string;
  /** English description, for API clients. */
  message: string;
  origin?: string;
  minimum?: number;
  maximum?: number;
  inclusive?: boolean;
  exact?: boolean;
  /** `email`, `url`, `datetime`, … or the name of a `FORMATS` entry; `regex` for an unnamed pattern. */
  format?: string;
  expected?: string;
  values?: Array<string | number | boolean | null>;
  keys?: string[];
  params?: Record<string, string | number>;
}

function plainValues(values: readonly unknown[]) {
  return values.map((value) => (value === null || ['string', 'number', 'boolean'].includes(typeof value) ? value : String(value)) as
    string | number | boolean | null);
}

function plainParams(params: Record<string, unknown> | undefined) {
  if (!params) return undefined;
  const entries = Object.entries(params).filter((entry): entry is [string, string | number] =>
    typeof entry[1] === 'string' || typeof entry[1] === 'number');
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Serialises zod issues. Never includes the rejected input, so secrets typed into a form are not echoed. */
export function fieldIssues(issues: readonly z.core.$ZodIssue[]): FieldIssue[] {
  return issues.map((issue) => {
    const out: FieldIssue = { path: issue.path.map(String).join('.'), code: issue.code ?? 'custom', message: issue.message };
    switch (issue.code) {
      case 'too_small':
        Object.assign(out, { origin: issue.origin, minimum: Number(issue.minimum), inclusive: issue.inclusive, exact: issue.exact });
        break;
      case 'too_big':
        Object.assign(out, { origin: issue.origin, maximum: Number(issue.maximum), inclusive: issue.inclusive, exact: issue.exact });
        break;
      case 'invalid_format':
        out.format = issue.format === 'regex' ? (issue.pattern && FORMAT_BY_PATTERN.get(issue.pattern)) || 'regex' : issue.format;
        break;
      case 'invalid_type':
        out.expected = issue.expected;
        break;
      case 'invalid_value':
        out.values = plainValues(issue.values);
        break;
      case 'unrecognized_keys':
        out.keys = [...issue.keys];
        break;
      case 'invalid_union':
        if ('options' in issue && issue.options) out.values = plainValues(issue.options);
        break;
      case 'custom':
        // `optionalFormatted()` checks with a refinement; it reads like any other format issue.
        if (typeof issue.params?.format === 'string') Object.assign(out, { code: 'invalid_format', format: issue.params.format });
        else out.params = plainParams(issue.params);
        break;
    }
    for (const key of Object.keys(out) as Array<keyof FieldIssue>) if (out[key] === undefined) delete out[key];
    return out;
  });
}
