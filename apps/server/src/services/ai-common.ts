import type { AiProductUnavailable } from '@flarehub/shared';
import { CloudflareApiError } from '../cloudflare/client';

/**
 * Shared by Workflows, the Workers AI catalogue and AI Gateway: whether a Cloudflare error means the product cannot
 * be used on the account (not enabled, not entitled, or the credential lacks its permission) rather than a failure
 * worth retrying. Such a refusal is shown as an "unavailable" state, not as an error.
 */
export function productRefusal(err: unknown): AiProductUnavailable | null {
  if (!(err instanceof CloudflareApiError)) return null;
  const { status, message } = err;
  if (/not (enabled|entitled|available|allowed)|subscription|upgrade|plan/i.test(message) && status >= 400 && status < 500 && status !== 429) {
    return { available: false, reason: 'unavailable', message };
  }
  if (status === 401 || status === 403) return { available: false, reason: 'permission', message };
  if ([402, 404, 405, 410, 422].includes(status)) return { available: false, reason: 'unavailable', message };
  return null;
}
