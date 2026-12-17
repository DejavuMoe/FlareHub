import { Hono } from 'hono';
import { CreateAccessTokenSchema } from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { createAccessToken, listAccessTokens, revokeAccessToken } from '../auth/access-tokens';
import { requireAuth, requireSession } from '../auth/session';
import { clientIp, jsonBody, type AppEnv } from '../lib/http';

/**
 * `/api/access-tokens`: the caller's own personal access tokens (the CLI, scripts).
 *
 * RBAC: no capability. A token is its creator acting with their own live role and scope, so any signed-in user may
 * hold some, and each user sees and revokes only their own. Creating one needs a browser session (`requireSession`):
 * a token cannot mint another. A token may revoke itself (`flarehub logout --revoke`) but no other token.
 */
export const accessTokenRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', (c) => c.json({ tokens: listAccessTokens(c.get('principal').userId) }))

  .post('/', requireSession, jsonBody(CreateAccessTokenSchema), async (c) => {
    const principal = c.get('principal');
    const input = c.req.valid('json');
    const created = createAccessToken(principal.userId, input);
    await recordAudit({
      actorUserId: principal.userId, action: 'auth.access_token.create', targetScope: 'global',
      summary: `Access token "${created.name}" (${created.tokenPrefix}…) created by ${principal.email}, ${
        created.expiresAt === null ? 'no expiry' : `expires ${new Date(created.expiresAt).toISOString().slice(0, 10)}`}`,
      status: 'ok', ip: clientIp(c),
    });
    c.header('Cache-Control', 'no-store');
    return c.json(created, 201);
  })

  .delete('/:id', async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const current = c.get('accessTokenId');
    if (current && current !== id) {
      return c.json({ error: 'An access token can revoke only itself; revoke other tokens from the web UI', code: 'session_required' }, 403);
    }
    const revoked = revokeAccessToken(principal.userId, id);
    if (!revoked) return c.json({ error: 'Access token not found' }, 404);
    await recordAudit({
      actorUserId: principal.userId, action: 'auth.access_token.revoke', targetScope: 'global',
      summary: `Access token "${revoked.name}" (${revoked.tokenPrefix}…) revoked by ${principal.email}`,
      status: 'ok', ip: clientIp(c),
    });
    return c.json({ ok: true });
  });
