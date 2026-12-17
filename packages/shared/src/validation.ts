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
  /**
   * A host name (lower case): labels of letters, digits and inner hyphens, the last one starting with a letter.
   * Custom nameservers, and the custom domains of Workers, Pages and R2.
   */
  hostname: /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/,
  /** A host name that may start with `*.`, `_` allowed in labels (lower case): certificate hosts, tunnel hostnames. */
  wildcardHostname: /^(?:\*\.)?(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{1,62}$/,
  /** A name in the SOA record: `_` allowed, any case, an optional trailing dot. */
  dnsName: /^(?=.{1,253}\.?$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{1,63}\.?$/i,
  /** The host of a Zone Lockdown URL pattern (lower case), where `*` may stand for a label. */
  urlPatternHost: /^(?:\*\.)?[a-z0-9*_-]+(?:\.[a-z0-9_-]+)*$/,
  workerName: /^[a-z0-9_][a-z0-9_-]*$/,
  pagesProjectName: /^[a-z0-9][a-z0-9-]*$/,
  d1Name: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
  r2Bucket: /^[a-z0-9][a-z0-9-]*[a-z0-9]$/,
  /** A Cloudflare Queues queue name: at most 63 characters. */
  queueName: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  /** Binding and environment variable names: JavaScript identifiers. */
  varName: /^[A-Za-z_$][A-Za-z0-9_$]*$/,
  isoDate: /^\d{4}-\d{2}-\d{2}$/,
  printableAscii: /^[\x20-\x7e]+$/,
  /** Any URI with a scheme (security.txt fields). */
  uri: /^[a-z][a-z0-9+.-]*:\S+$/i,
  /** RFC 5646 tags separated by commas, such as `en, zh-CN`. */
  languageTags: /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*(?:\s*,\s*[a-z]{2,8}(?:-[a-z0-9]{1,8})*)*$/i,
  /** ISO 3166-1 alpha-2, or T1 for Tor exit nodes. */
  countryCode: /^(?:[A-Z]{2}|T1)$/i,
  /** A custom list name, as rule expressions reference it (`$office_networks`). */
  listName: /^[a-z0-9_]+$/,
  /** A custom error asset name, as rules reference it. */
  assetName: /^[A-Za-z0-9_]+$/,
  /** A hostname list entry (lower case): a host name, optionally starting with `*.`. */
  listHostname: /^(?:\*\.)?(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/,
  /** Load balancing pool and origin names, health check names. */
  lbName: /^[A-Za-z0-9_-]+$/,
} as const;

export type PatternName = keyof typeof FORMATS;
/** Formats checked by code rather than a pattern (see `checked()`). */
export type CheckedName = 'cidr' | 'ipOrCidr' | 'redirectSource' | 'redirectTarget';
/** Named formats: the patterns above, and those checked by code. */
export type FormatName = PatternName | CheckedName;

/** English explanation sent by the server; forms show their own text for `format`. */
export const FORMAT_HINTS: Record<FormatName, string> = {
  cfId: 'Expected a 32-character hexadecimal ID',
  resourceId: 'Expected letters, digits, "_" or "-" (at most 64)',
  totp: 'Expected a 6-digit code',
  telegramBotToken: 'Expected a bot token such as 123456:ABC-DEF…',
  telegramChatId: 'Expected a numeric chat ID',
  telegramSecret: 'Use letters, digits, "_" or "-" (at most 256)',
  telegramUserId: 'Expected a numeric Telegram user ID',
  hostname: 'Enter a hostname such as app.example.com',
  wildcardHostname: 'Enter a hostname such as example.com or *.example.com',
  dnsName: 'Enter a DNS name, such as ns1.example.com',
  urlPatternHost: 'Enter a hostname; * may stand for one label',
  workerName: 'Use lowercase letters, digits, "-" or "_" (must not start with "-")',
  pagesProjectName: 'Use lowercase letters, digits and "-" (must start with a letter or digit)',
  d1Name: 'Use letters, digits, "-" and "_" (must start with a letter or digit)',
  r2Bucket: 'Use lowercase letters, digits and "-" (no leading or trailing "-")',
  queueName: 'Use lowercase letters, digits and "-" (no leading or trailing "-"), at most 63 characters',
  varName: 'Use letters, digits, "_" and "$" (must not start with a digit)',
  isoDate: 'Use the YYYY-MM-DD format',
  printableAscii: 'Use printable ASCII',
  uri: 'Expected a URI such as mailto:security@example.com',
  languageTags: 'Expected language tags separated by commas, such as en, zh-CN',
  countryCode: 'Expected a two-letter country code, or T1 for Tor',
  listName: 'Use lowercase letters, digits and "_"',
  listHostname: 'Enter a hostname such as example.com or *.example.com',
  assetName: 'Use letters, digits and "_"',
  lbName: 'Use letters, digits, "-" and "_"',
  cidr: 'Enter a network in CIDR notation, e.g. 10.0.0.0/8, 192.168.1.10/32 or 2001:db8::/32',
  ipOrCidr: 'Enter an IP address or a network, e.g. 192.0.2.1, 10.0.0.0/8 or 2001:db8::/32',
  redirectSource: 'Enter a URL such as example.com/old-path (the scheme is optional)',
  redirectTarget: 'Enter a full URL such as https://example.com/new-path',
};

const FORMAT_BY_PATTERN = new Map<string, PatternName>(
  (Object.entries(FORMATS) as Array<[PatternName, RegExp]>).map(([name, pattern]) => [pattern.toString(), name]),
);

/** A string in one of the named formats. */
export function formatted(name: PatternName) {
  return z.string().regex(FORMATS[name], FORMAT_HINTS[name]);
}

/** `z.string()….regex(...pattern('workerName'))`: the named pattern and its message, after other checks. */
export function pattern(name: PatternName): [RegExp, string] {
  return [FORMATS[name], FORMAT_HINTS[name]];
}

/** An email address, by the same rule as the server's `z.email()`. */
export function isEmail(value: string): boolean {
  return z.regexes.email.test(value);
}

/** A string that passes `test`, reported as the named format when it does not. */
export function checked(name: CheckedName, test: (value: string) => boolean) {
  return z.string().refine(test, { message: FORMAT_HINTS[name], params: { format: name } });
}

const CIDR = z.union([z.cidrv4(), z.cidrv6()]);
const IP_OR_CIDR = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

/** An IPv4 or IPv6 network in CIDR notation: `10.0.0.0/8`, `192.168.1.10/32`, `2001:db8::/32`. */
export function isCidr(value: string): boolean {
  return CIDR.safeParse(value.trim()).success;
}

/** An IPv4 or IPv6 address, or a network in CIDR notation. */
export function isIpOrCidr(value: string): boolean {
  return IP_OR_CIDR.safeParse(value.trim()).success;
}

/** A network in CIDR notation, reported as the `cidr` format. */
export const CidrText = z.string().trim().max(64).pipe(checked('cidr', isCidr));

/**
 * A trimmed string that is empty, missing, or in the named format; reported like `formatted()` when it is not.
 * Empty comes out as `undefined`.
 */
export function optionalFormatted(name: PatternName) {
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
  | 'samePassword' | 'wrongPassword' | 'taken' | 'duplicate' | 'noSuchList' | 'notRedirectList' | 'tooBig' | 'quota' | 'webUrl'
  | 'pageAddress' | 'outsideZone' | 'regionNotInPlan' | 'hostname' | 'rulePath' | 'widgetDomain' | 'noDestination' | 'endAfterStart'
  | 'oneValue' | 'notOffered' | 'tokenPermissions' | 'tokenExpiry' | 'tokenScope' | 'notInZone' | 'splitTotal'
  | 'lbPath' | 'lbExpectedCodes' | 'lbInterval' | 'lbMinimumOrigins' | 'roomPath' | 'cookieSuffixNeeded' | 'prequeueBeforeStart'
  | 'needsPrequeue' | 'bothOrNeither' | 'portRange' | 'rangeSize' | 'wrongTransport'
  | 'packText' | 'packSetting' | 'packValue' | 'packAction' | 'packParameter';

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
