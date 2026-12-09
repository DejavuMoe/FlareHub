import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { config } from '../config';
import type { AppEnv } from '../lib/http';
import { imWebhookRoutes, startTelegramPolling } from '../notifications/callbacks';
import { mcpAdminRoutes } from '../routes/mcp-admin';
import { createMcpServer } from './server';
import { authenticateMcp } from './tokens';

export function mountMcp(app: Hono<AppEnv>) {
  startTelegramPolling();
  app.route('/api/webhooks', imWebhookRoutes);
  app.route('/api', mcpAdminRoutes);
  app.use('/mcp', async (c, next) => {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(config.origin).origin) return c.json({ error: 'Invalid MCP origin' }, 403);
    await next();
  });
  app.on(['GET', 'DELETE'], '/mcp', async (c) => {
    if (!c.req.header('Authorization')) return c.json({ error: 'Not found' }, 404);
    if (!await authenticateMcp(c.req.header('Authorization'))) {
      return c.json({ error: 'Invalid MCP token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    return c.json({ error: 'Stateless MCP uses POST' }, 405, { Allow: 'POST' });
  });
  app.post('/mcp', bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
    const identity = await authenticateMcp(c.req.header('Authorization'));
    if (!identity) return c.json({ error: 'Invalid MCP token' }, 401, { 'WWW-Authenticate': 'Bearer' });
    const server = createMcpServer(identity);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });
}
