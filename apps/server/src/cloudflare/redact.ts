/**
 * Sanitizes text that originates from Cloudflare (or from the HTTP stack while talking to it)
 * before it is persisted (credential `last_error`, audit summaries) or returned to clients.
 * Upstream messages can echo request headers or tokens, so anything that looks like a secret
 * is masked and the result is length-capped.
 */

export const MAX_UPSTREAM_MESSAGE_LENGTH = 300;
const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: RegExp[] = [
  // Authorization headers / bearer tokens
  /\bBearer\s+[^\s"',;]+/gi,
  // Header-style key material: X-Auth-Key: ..., Authorization=..., api_key: ...
  /\b(x-auth-key|x-auth-user-service-key|authorization|api[_-]?key|api[_-]?token|token|secret|password)\b(\s*["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
  // Long opaque token-like runs (Cloudflare API tokens are 40 chars, Global API Keys 37 hex).
  // 32-char hex ids (zone/account ids) are shorter than the threshold and stay readable.
  /[A-Za-z0-9_\-]{36,}/g,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeUpstreamMessage(
  input: unknown,
  secrets: ReadonlyArray<string | null | undefined> = []
): string {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input ?? '');

  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      text = text.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED);
    }
  }
  text = text.replace(SECRET_PATTERNS[0]!, `Bearer ${REDACTED}`);
  text = text.replace(SECRET_PATTERNS[1]!, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`);
  text = text.replace(SECRET_PATTERNS[2]!, REDACTED);

  // Collapse control characters / whitespace runs (HTML error pages, stack traces).
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  if (text.length > MAX_UPSTREAM_MESSAGE_LENGTH) {
    text = `${text.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH - 1)}…`;
  }
  return text;
}
