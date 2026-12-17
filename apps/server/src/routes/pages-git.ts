import { PagesDeploySchema, PagesSourcePatchSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment, auditedWrite } from '../services/dev-platform';
import { deployPagesBranch, describeSourcePatch, pagesProjectGit, updatePagesSource } from '../services/pages-git';
import { actorFrom } from '../services/zone-context';
import { COMPUTE_WRITE_CAPABILITY } from './compute';

// ---------------------------------------------------------------------------------------
// Pages Git deployments — mounted at `/api/accounts/:accountId`
//
//   POST  /pages/:projectName/deployments  { deployment }   { branch? } latest commit of a branch (production by default)
//   PATCH /pages/:projectName/source       { project }      deployment triggers of the connected repository
//
// Both start or change builds like every other Pages write, so they need `platform:write` on the account
// (`COMPUTE_WRITE_CAPABILITY`). Retry and rollback of a deployment live with the other deployment routes in
// ./compute. Deploy hooks have no management API at Cloudflare and are not offered here.
// ---------------------------------------------------------------------------------------

const projectName = (value: string | undefined) => assertPathSegment('projectName', value);

export const pagesGitRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .post('/pages/:projectName/deployments', jsonBody(PagesDeploySchema), async (c) => {
    const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    const name = projectName(c.req.param('projectName'));
    const git = await pagesProjectGit(ctx, name);
    const branch = c.req.valid('json').branch ?? git.productionBranch ?? 'main';
    const kind = branch === git.productionBranch ? 'production' : 'preview';
    const result = await auditedWrite(
      {
        actor: actorFrom(c), action: 'pages.deployment.create', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
        summary: `Start a ${kind} deployment of Pages project ${name} from the latest commit of ${branch} (${ctx.name})`,
      },
      () => deployPagesBranch(ctx, name, branch),
    );
    return c.json({ ...result, environment: kind }, 201);
  })

  .patch('/pages/:projectName/source', jsonBody(PagesSourcePatchSchema), async (c) => {
    const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    const name = projectName(c.req.param('projectName'));
    const patch = c.req.valid('json');
    return c.json(await auditedWrite(
      {
        actor: actorFrom(c), action: 'pages.source.update', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
        summary: `Update Git deployment triggers of Pages project ${name}: ${describeSourcePatch(patch)} (${ctx.name})`,
      },
      () => updatePagesSource(ctx, name, patch),
    ));
  });
