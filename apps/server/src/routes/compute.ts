import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  CreatePagesProjectSchema, CreateWorkerSchema, PagesDomainSchema, PagesEnvironmentSchema, PagesEnvVarSchema, PagesProjectPatchSchema,
  WorkerContentSchema, WorkerDeploySchema, WorkerDomainSchema, WorkerRouteSchema, WorkerSchedulesSchema, WorkerSecretSchema,
  WorkerSettingsPatchSchema, WorkersSubdomainSchema, WorkerSubdomainSchema, WorkerVarSchema,
} from '@flarehub/shared';
import {
  addPagesDomain, attachWorkerDomain, createPagesProject, createWorker, createWorkerRoute,
  deletePagesDeployment, deletePagesDomain, deletePagesEnvVar, deletePagesProject, deleteWorker,
  deleteWorkerRoute, deleteWorkerSecret, deleteWorkerVar, deployWorkerVersion, detachWorkerDomain, getAccountWorkersSubdomain,
  getPagesDeploymentLogs, getPagesProject, getWorkerContent, getWorkerSchedules, getWorkerSettings, getWorkerSubdomain,
  listPagesDeployments, listPagesDomains, listPagesProjects, listWorkerDeployments, listWorkerDomains, listWorkerRoutes,
  listWorkers, listWorkerVersions,
  purgePagesBuildCache, putPagesEnvVar, putWorkerContent, putWorkerSchedules, putWorkerSecret, putWorkerVar,
  retryPagesDeployment, retryPagesDomain, rollbackPagesDeployment, setAccountWorkersSubdomain, setWorkerSubdomain, updatePagesProject,
  updateWorkerRoute, updateWorkerSettings,
} from '../services/compute';
import { accountFromRequest, assertPathSegment, auditedWrite, type AccountContext } from '../services/dev-platform';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { tailStream } from './worker-tail';

/** Capability required for every Workers / Pages write (scripts, settings, routes, projects …). */
export const COMPUTE_WRITE_CAPABILITY = 'platform:write' as const;

const PageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  // Accepted for backward compatibility; each list clamps to its Cloudflare maximum.
  perPage: z.coerce.number().int().min(1).max(100).default(10),
});
const DeploymentQuerySchema = PageQuerySchema.extend({ env: PagesEnvironmentSchema.optional() });
const ForceQuerySchema = z.object({ force: z.enum(['true', 'false']).optional() });

const param = (c: Context<AppEnv>, name: string) => assertPathSegment(name, c.req.param(name));

/** Runs a write with `platform:write` on the account and records one audit entry for it. */
async function accountWrite<T>(
  c: Context<AppEnv>,
  action: string,
  summary: (ctx: AccountContext) => string,
  fn: (ctx: AccountContext) => Promise<T>,
): Promise<T> {
  const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
  return auditedWrite(
    { actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary: summary(ctx), secret: ctx.auth.secret },
    () => fn(ctx),
  );
}

/** Account-level Workers and Pages routes, mounted at `/api/accounts/:accountId`. */
export const computeAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- Workers: scripts
  .get('/workers', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listWorkers(ctx));
  })
  .post('/workers', jsonBody(CreateWorkerSchema), async (c) => {
    const body = c.req.valid('json');
    const result = await accountWrite(c, 'workers.script.create', (ctx) => `Create Worker ${body.name} on ${ctx.name}`,
      (ctx) => createWorker(ctx, body));
    return c.json(result, 201);
  })
  .get('/workers-subdomain', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getAccountWorkersSubdomain(ctx));
  })
  // Registering or changing the subdomain moves every workers.dev URL of the account (the UI asks for a typed confirm).
  .put('/workers-subdomain', jsonBody(WorkersSubdomainSchema), async (c) => {
    const { subdomain } = c.req.valid('json');
    return c.json(await accountWrite(c, 'workers.account_subdomain.update', (ctx) => `Set the workers.dev subdomain of ${ctx.name} to ${subdomain}.workers.dev`,
      (ctx) => setAccountWorkersSubdomain(ctx, subdomain)));
  })
  .delete('/workers/:scriptName', async (c) => {
    const name = param(c, 'scriptName');
    return c.json(await accountWrite(c, 'workers.script.delete', (ctx) => `Delete Worker ${name} on ${ctx.name}`,
      (ctx) => deleteWorker(ctx, name)));
  })

  .get('/workers/:scriptName/tail', tailStream)

  // ---------------------------------------------------------------- Workers: settings, variables, secrets
  .get('/workers/:scriptName/settings', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerSettings(ctx, c.req.param('scriptName')));
  })
  .patch('/workers/:scriptName/settings', jsonBody(WorkerSettingsPatchSchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    const fields = Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined).join(', ');
    return c.json(await accountWrite(c, 'workers.settings.update', (ctx) => `Update Worker ${name} settings (${fields}) on ${ctx.name}`,
      (ctx) => updateWorkerSettings(ctx, name, body)));
  })
  .put('/workers/:scriptName/vars/:varName', jsonBody(WorkerVarSchema), async (c) => {
    const name = param(c, 'scriptName');
    const varName = param(c, 'varName');
    const body = c.req.valid('json');
    return c.json(await accountWrite(c, 'workers.var.put', (ctx) => `Set ${body.type} variable ${varName} on Worker ${name} (${ctx.name})`,
      (ctx) => putWorkerVar(ctx, name, varName, body)));
  })
  .delete('/workers/:scriptName/vars/:varName', async (c) => {
    const name = param(c, 'scriptName');
    const varName = param(c, 'varName');
    return c.json(await accountWrite(c, 'workers.var.delete', (ctx) => `Delete variable ${varName} from Worker ${name} (${ctx.name})`,
      (ctx) => deleteWorkerVar(ctx, name, varName)));
  })
  .put('/workers/:scriptName/secrets', jsonBody(WorkerSecretSchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    // The summary names the secret only; its value is never audited or returned.
    return c.json(await accountWrite(c, 'workers.secret.put', (ctx) => `Set secret ${body.name} on Worker ${name} (${ctx.name})`,
      (ctx) => putWorkerSecret(ctx, name, body)));
  })
  .delete('/workers/:scriptName/secrets/:secretName', async (c) => {
    const name = param(c, 'scriptName');
    const secretName = param(c, 'secretName');
    return c.json(await accountWrite(c, 'workers.secret.delete', (ctx) => `Delete secret ${secretName} from Worker ${name} (${ctx.name})`,
      (ctx) => deleteWorkerSecret(ctx, name, secretName)));
  })

  // ---------------------------------------------------------------- Workers: deployments, versions, code
  .get('/workers/:scriptName/deployments', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listWorkerDeployments(ctx, param(c, 'scriptName'), page, perPage));
  })
  .post('/workers/:scriptName/deployments', jsonBody(WorkerDeploySchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    const result = await accountWrite(c, 'workers.deployment.create', (ctx) => `Deploy version ${body.versionId} of Worker ${name} at 100% (${ctx.name})`,
      (ctx) => deployWorkerVersion(ctx, name, body));
    return c.json(result, 201);
  })
  .get('/workers/:scriptName/versions', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listWorkerVersions(ctx, param(c, 'scriptName'), page, perPage));
  })
  .get('/workers/:scriptName/content', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerContent(ctx, param(c, 'scriptName')));
  })
  .put('/workers/:scriptName/content', bodyLimit({
    maxSize: 3 * 1024 * 1024,
    onError: () => {
      throw new ApiError(422, 'Script content is too large to edit here (limit 3 MiB)');
    },
  }), jsonBody(WorkerContentSchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    return c.json(await accountWrite(c, 'workers.content.update',
      (ctx) => `Update code of Worker ${name} (${body.modules.length} module(s), main ${body.mainModule}) on ${ctx.name}`,
      (ctx) => putWorkerContent(ctx, name, body)));
  })

  // ---------------------------------------------------------------- Workers: triggers
  .get('/workers/:scriptName/schedules', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerSchedules(ctx, param(c, 'scriptName')));
  })
  .put('/workers/:scriptName/schedules', jsonBody(WorkerSchedulesSchema), async (c) => {
    const name = param(c, 'scriptName');
    const { crons } = c.req.valid('json');
    return c.json(await accountWrite(c, 'workers.schedules.update',
      (ctx) => `Set Cron Triggers of Worker ${name} to [${crons.join(' | ')}] (${ctx.name})`,
      (ctx) => putWorkerSchedules(ctx, name, crons)));
  })
  .get('/workers/:scriptName/subdomain', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerSubdomain(ctx, param(c, 'scriptName')));
  })
  .post('/workers/:scriptName/subdomain', jsonBody(WorkerSubdomainSchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    return c.json(await accountWrite(c, 'workers.subdomain.update',
      (ctx) => `${body.enabled ? 'Enable' : 'Disable'} workers.dev for Worker ${name} (${ctx.name})`,
      (ctx) => setWorkerSubdomain(ctx, name, body)));
  })
  .get('/workers/:scriptName/domains', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listWorkerDomains(ctx, param(c, 'scriptName')));
  })
  .post('/workers/:scriptName/domains', jsonBody(WorkerDomainSchema), async (c) => {
    const name = param(c, 'scriptName');
    const body = c.req.valid('json');
    const result = await accountWrite(c, 'workers.domain.attach', (ctx) => `Attach ${body.hostname} to Worker ${name} (${ctx.name})`,
      (ctx) => attachWorkerDomain(ctx, name, body));
    return c.json(result, 201);
  })
  .delete('/workers/:scriptName/domains/:domainId', async (c) => {
    const name = param(c, 'scriptName');
    const domainId = param(c, 'domainId');
    return c.json(await accountWrite(c, 'workers.domain.detach', (ctx) => `Detach domain ${domainId} from Worker ${name} (${ctx.name})`,
      (ctx) => detachWorkerDomain(ctx, domainId)));
  })

  // ---------------------------------------------------------------- Pages: projects
  .get('/pages', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listPagesProjects(ctx, page, perPage));
  })
  .post('/pages', jsonBody(CreatePagesProjectSchema), async (c) => {
    const body = c.req.valid('json');
    const result = await accountWrite(c, 'pages.project.create', (ctx) => `Create Pages project ${body.name} (branch ${body.productionBranch}) on ${ctx.name}`,
      (ctx) => createPagesProject(ctx, body));
    return c.json(result, 201);
  })
  .get('/pages/:projectName', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getPagesProject(ctx, param(c, 'projectName')));
  })
  .patch('/pages/:projectName', jsonBody(PagesProjectPatchSchema), async (c) => {
    const name = param(c, 'projectName');
    const body = c.req.valid('json');
    const fields = Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined).join(', ');
    return c.json(await accountWrite(c, 'pages.project.update', (ctx) => `Update Pages project ${name} (${fields}) on ${ctx.name}`,
      (ctx) => updatePagesProject(ctx, name, body)));
  })
  .delete('/pages/:projectName', async (c) => {
    const name = param(c, 'projectName');
    return c.json(await accountWrite(c, 'pages.project.delete', (ctx) => `Delete Pages project ${name} on ${ctx.name}`,
      (ctx) => deletePagesProject(ctx, name)));
  })
  .put('/pages/:projectName/env/:environment/:varName', jsonBody(PagesEnvVarSchema), async (c) => {
    const name = param(c, 'projectName');
    const env = PagesEnvironmentSchema.safeParse(c.req.param('environment'));
    if (!env.success) throw new ApiError(400, 'Environment must be production or preview');
    const varName = param(c, 'varName');
    const body = c.req.valid('json');
    return c.json(await accountWrite(c, 'pages.env.put',
      (ctx) => `Set ${body.type} ${env.data} variable ${varName} on Pages project ${name} (${ctx.name})`,
      (ctx) => putPagesEnvVar(ctx, name, env.data, varName, body)));
  })
  .delete('/pages/:projectName/env/:environment/:varName', async (c) => {
    const name = param(c, 'projectName');
    const env = PagesEnvironmentSchema.safeParse(c.req.param('environment'));
    if (!env.success) throw new ApiError(400, 'Environment must be production or preview');
    const varName = param(c, 'varName');
    return c.json(await accountWrite(c, 'pages.env.delete',
      (ctx) => `Delete ${env.data} variable ${varName} from Pages project ${name} (${ctx.name})`,
      (ctx) => deletePagesEnvVar(ctx, name, env.data, varName)));
  })
  .post('/pages/:projectName/purge-build-cache', async (c) => {
    const name = param(c, 'projectName');
    return c.json(await accountWrite(c, 'pages.cache.purge', (ctx) => `Purge build cache of Pages project ${name} (${ctx.name})`,
      (ctx) => purgePagesBuildCache(ctx, name)));
  })

  // ---------------------------------------------------------------- Pages: deployments
  .get('/pages/:projectName/deployments', queryParams(DeploymentQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage, env } = c.req.valid('query');
    return c.json(await listPagesDeployments(ctx, c.req.param('projectName'), page, perPage, env));
  })
  .post('/pages/:projectName/deployments/:deploymentId/retry', async (c) => {
    const name = param(c, 'projectName');
    const id = param(c, 'deploymentId');
    return c.json(await accountWrite(c, 'pages.deployment.retry', (ctx) => `Retry deployment ${id} of Pages project ${name} (${ctx.name})`,
      (ctx) => retryPagesDeployment(ctx, name, id)));
  })
  .post('/pages/:projectName/deployments/:deploymentId/rollback', async (c) => {
    const name = param(c, 'projectName');
    const id = param(c, 'deploymentId');
    return c.json(await accountWrite(c, 'pages.deployment.rollback', (ctx) => `Roll back Pages project ${name} to deployment ${id} (${ctx.name})`,
      (ctx) => rollbackPagesDeployment(ctx, name, id)));
  })
  .delete('/pages/:projectName/deployments/:deploymentId', queryParams(ForceQuerySchema), async (c) => {
    const name = param(c, 'projectName');
    const id = param(c, 'deploymentId');
    const force = c.req.valid('query').force === 'true';
    return c.json(await accountWrite(c, 'pages.deployment.delete',
      (ctx) => `Delete deployment ${id} of Pages project ${name}${force ? ' (force)' : ''} (${ctx.name})`,
      (ctx) => deletePagesDeployment(ctx, name, id, force)));
  })
  .get('/pages/:projectName/deployments/:deploymentId/logs', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getPagesDeploymentLogs(ctx, param(c, 'projectName'), param(c, 'deploymentId')));
  })

  // ---------------------------------------------------------------- Pages: custom domains
  .get('/pages/:projectName/domains', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listPagesDomains(ctx, param(c, 'projectName'), page, perPage));
  })
  .post('/pages/:projectName/domains', jsonBody(PagesDomainSchema), async (c) => {
    const name = param(c, 'projectName');
    const body = c.req.valid('json');
    const result = await accountWrite(c, 'pages.domain.add', (ctx) => `Add custom domain ${body.name} to Pages project ${name} (${ctx.name})`,
      (ctx) => addPagesDomain(ctx, name, body.name));
    return c.json(result, 201);
  })
  .patch('/pages/:projectName/domains/:domainName', async (c) => {
    const name = param(c, 'projectName');
    const domain = param(c, 'domainName');
    return c.json(await accountWrite(c, 'pages.domain.retry', (ctx) => `Retry validation of ${domain} on Pages project ${name} (${ctx.name})`,
      (ctx) => retryPagesDomain(ctx, name, domain)));
  })
  .delete('/pages/:projectName/domains/:domainName', async (c) => {
    const name = param(c, 'projectName');
    const domain = param(c, 'domainName');
    return c.json(await accountWrite(c, 'pages.domain.delete', (ctx) => `Remove custom domain ${domain} from Pages project ${name} (${ctx.name})`,
      (ctx) => deletePagesDomain(ctx, name, domain)));
  });

/** Zone-level Workers routes, mounted at `/api/zones/:zoneId/workers`. */
export const zoneWorkerRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/routes', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await listWorkerRoutes(ctx.auth, ctx.zone.cfZoneId));
  })
  .post('/routes', jsonBody(WorkerRouteSchema), async (c) => {
    const ctx = await zoneFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const result = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'workers.route.create',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Create Worker route ${body.pattern} → ${body.script ?? '(none)'} on ${ctx.zone.name}`,
        secret: ctx.auth.secret,
      },
      () => createWorkerRoute(ctx.auth, ctx.zone.cfZoneId, body),
    );
    return c.json(result, 201);
  })
  .put('/routes/:routeId', jsonBody(WorkerRouteSchema), async (c) => {
    const ctx = await zoneFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    const routeId = param(c, 'routeId');
    const body = c.req.valid('json');
    return c.json(await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'workers.route.update',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Update Worker route ${routeId} to ${body.pattern} → ${body.script ?? '(none)'} on ${ctx.zone.name}`,
        secret: ctx.auth.secret,
      },
      () => updateWorkerRoute(ctx.auth, ctx.zone.cfZoneId, routeId, body),
    ));
  })
  .delete('/routes/:routeId', async (c) => {
    const ctx = await zoneFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    const routeId = param(c, 'routeId');
    return c.json(await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'workers.route.delete',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Delete Worker route ${routeId} on ${ctx.zone.name}`,
        secret: ctx.auth.secret,
      },
      () => deleteWorkerRoute(ctx.auth, ctx.zone.cfZoneId, routeId),
    ));
  });
