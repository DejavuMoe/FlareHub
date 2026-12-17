import { createHash, createHmac } from 'node:crypto';
import { assertNotRedirect, cloudflareTransport } from './client';
import { sanitizeUpstreamMessage } from './redact';

/**
 * Minimal client for R2's S3-compatible API (`https://<account_id>[.<jurisdiction>].r2.cloudflarestorage.com`), for
 * the operations the REST API does not have: multipart uploads. Requests are signed with AWS Signature Version 4
 * (region `auto`, service `s3`). Like `cfSend`, it refuses any host but an R2 S3 endpoint and never follows
 * redirects, and it goes through the same injectable transport, so tests and the demo answer it with the fake.
 *
 * Part bodies are streamed: they are signed as `UNSIGNED-PAYLOAD` and sent with their exact Content-Length, so the
 * server never holds a whole part (let alone a whole file) in memory.
 */

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

/** An answer of the S3 API that reported failure: its `<Code>` and sanitized `<Message>`. */
export class R2S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'R2S3Error';
  }
}

const HOST = /^[0-9a-f]{32}(?:\.[a-z][a-z-]{1,15})?\.r2\.cloudflarestorage\.com$/;

export function r2S3Host(accountId: string, jurisdiction?: string | null): string {
  const host = jurisdiction && jurisdiction !== 'default'
    ? `${accountId}.${jurisdiction}.r2.cloudflarestorage.com`
    : `${accountId}.r2.cloudflarestorage.com`;
  if (!HOST.test(host)) throw new R2S3Error(0, 'InvalidEndpoint', 'Refusing to call a non-R2 S3 endpoint');
  return host;
}

/** RFC 3986 encoding, as SigV4 wants it (`encodeURIComponent` leaves `!'()*` alone). */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();

export const EMPTY_SHA256 = sha256('');
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

export interface SignInput {
  method: string;
  host: string;
  /** Canonical (already encoded) path. */
  path: string;
  query: Array<[string, string]>;
  headers: Record<string, string>;
  payloadHash: string;
  now?: Date;
}

/** Canonical query string: keys and values encoded, sorted by key then value. */
export function canonicalQuery(query: Array<[string, string]>): string {
  return query
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** The headers to send (with `Authorization`) for a SigV4-signed S3 request. Shared with the demo's fake, which checks them. */
export function signS3(creds: S3Credentials, input: SignInput): Record<string, string> {
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: input.host,
    'x-amz-content-sha256': input.payloadHash,
    'x-amz-date': amzDate,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    input.method.toUpperCase(),
    input.path,
    canonicalQuery(input.query),
    names.map((name) => `${name}:${headers[name]}\n`).join(''),
    names.join(';'),
    input.payloadHash,
  ].join('\n');
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, date), 'auto'), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const { host: _host, ...rest } = headers;
  return {
    ...rest,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

/** `/<bucket>/<key>` with every segment encoded (path-style addressing). */
export function s3Path(bucket: string, key?: string): string {
  return `/${rfc3986(bucket)}${key === undefined ? '' : `/${key.split('/').map(rfc3986).join('/')}`}`;
}

export interface S3Request {
  accountId: string;
  jurisdiction?: string | null;
  method: string;
  bucket: string;
  key?: string;
  query?: Array<[string, string]>;
  headers?: Record<string, string>;
  /** A string body is signed; a stream is sent as UNSIGNED-PAYLOAD and needs `contentLength`. */
  body?: string | ReadableStream<Uint8Array>;
  contentLength?: number;
  timeoutMs?: number;
}

/** Decodes the five XML entities and numeric references. */
export function xmlText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[lower]!;
  });
}

export function xmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** The text of the first `<tag>` in `xml` (decoded), or null. */
export function xmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match ? xmlText(match[1]!) : null;
}

/** Every `<tag>…</tag>` block of `xml`, raw. */
export function xmlBlocks(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]!);
}

function errorFrom(status: number, xml: string, secrets: string[]): R2S3Error {
  const code = xmlTag(xml, 'Code') ?? `HTTP${status}`;
  const message = sanitizeUpstreamMessage(xmlTag(xml, 'Message') ?? `HTTP ${status}`, secrets);
  return new R2S3Error(status, code, message);
}

/**
 * One signed S3 request. Returns the response when it succeeded; raises R2S3Error with the S3 error code when it
 * did not (including CompleteMultipartUpload's "200 with an `<Error>` body"). Never retried: every call here writes.
 */
export async function r2S3Send(creds: S3Credentials, req: S3Request): Promise<{ res: Response; text: string }> {
  const host = r2S3Host(req.accountId, req.jurisdiction);
  const path = s3Path(req.bucket, req.key);
  const query = req.query ?? [];
  const streaming = req.body instanceof ReadableStream;
  if (streaming && req.contentLength === undefined) throw new R2S3Error(0, 'MissingContentLength', 'A streamed body needs its length');
  const payloadHash = typeof req.body === 'string' ? sha256(req.body) : streaming ? UNSIGNED_PAYLOAD : EMPTY_SHA256;
  const headers = signS3(creds, {
    method: req.method,
    host,
    path,
    query,
    headers: { ...req.headers, ...(req.contentLength !== undefined ? { 'content-length': String(req.contentLength) } : {}) },
    payloadHash,
  });
  const qs = canonicalQuery(query);
  const url = new URL(`https://${host}${path}${qs ? `?${qs}` : ''}`);
  if (url.hostname !== host || url.username || url.password) throw new R2S3Error(0, 'InvalidEndpoint', 'Refusing to call a non-R2 S3 endpoint');
  const secrets = [creds.secretAccessKey];
  let res: Response;
  try {
    res = await cloudflareTransport()(url.toString(), {
      method: req.method,
      headers,
      body: req.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(req.timeoutMs ?? 60_000),
      ...(streaming ? { duplex: 'half' } : {}),
    } as RequestInit);
  } catch (err) {
    throw new R2S3Error(0, 'RequestFailed', `R2 S3 request failed: ${sanitizeUpstreamMessage(err, secrets)}`);
  }
  assertNotRedirect(res);
  const text = await res.text();
  if (!res.ok) throw errorFrom(res.status, text, secrets);
  if (/^\s*(?:<\?xml[^>]*\?>\s*)?<Error>/.test(text)) throw errorFrom(500, text, secrets);
  return { res, text };
}
