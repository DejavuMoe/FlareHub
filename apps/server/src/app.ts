import { existsSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { config } from './config';
import { authRoutes } from './routes/auth';
import { rbacRoutes } from './routes/rbac';
import { credentialRoutes } from './routes/credentials';
import { assetRoutes } from './routes/assets';
import { auditRoutes } from './routes/audit';
import type { AppEnv } from './lib/http';
import { mountMcp } from './mcp/mount';

const startedAt = Date.now();

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the built SPA from `webDistDir`. Real files are served directly; any other
 * non-API path falls back to index.html so client-side routing works on deep links.
 */
function serveSpa(webDistDir: string, pathname: string): Response | null {
  const indexPath = resolve(webDistDir, 'index.html');
  if (!existsSync(indexPath)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = '/';
  }
  const candidate = resolve(webDistDir, `.${decoded}`);
  const insideRoot = candidate === webDistDir || candidate.startsWith(webDistDir + sep);

  if (insideRoot && candidate !== webDistDir && isFile(candidate)) {
    const headers: Record<string, string> = {};
    // Vite emits content-hashed files under /assets — safe to cache forever.
    if (decoded.startsWith('/assets/')) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    return new Response(Bun.file(candidate), { headers });
  }

  // Missing files that look like static assets should 404 instead of returning HTML.
  if (extname(decoded) && extname(decoded) !== '.html') return null;

  return new Response(Bun.file(indexPath), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
  });
}

export function createApp(opts: { webDistDir?: string } = {}) {
  const webDistDir = resolve(opts.webDistDir ?? config.webDistDir);

  const app = new Hono<AppEnv>()
    .get('/api/health', (c) =>
      c.json({ status: 'ok', uptimeMs: Date.now() - startedAt, time: new Date().toISOString() })
    )
    .route('/api/auth', authRoutes)
    .route('/api/rbac', rbacRoutes)
    .route('/api/credentials', credentialRoutes)
    .route('/api/assets', assetRoutes)
    .route('/api/audit', auditRoutes);

  mountMcp(app);
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  app.get('*', (c) => {
    const { pathname } = new URL(c.req.url);
    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return c.json({ error: 'Not found' }, 404);
    const res = serveSpa(webDistDir, pathname);
    if (res) return res;
    return c.text('Flarehub web UI is not built. Run `pnpm build` or use the Vite dev server.', 404);
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error('[flarehub] Unhandled error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}

/** Hono RPC type for the web client: `hc<AppType>('/')`. */
export type AppType = ReturnType<typeof createApp>;
