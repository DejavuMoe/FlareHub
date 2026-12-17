/**
 * Git-connected Pages projects: manual deployments of a branch and the deployment triggers of the project's Git
 * source. Deploy hooks are not here on purpose: Cloudflare's API has no endpoint to list or create Pages deploy
 * hooks (only the unauthenticated trigger URL exists), so they stay a dashboard feature.
 */
import { PagesSourcePatchSchema, type PagesSourcePatch } from '@flarehub/shared';
import { cfFetch, readEnvelope } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { summarizeDeployment, summarizeProjectDetail } from './compute';
import { accountPath, cfRaw, seg, type AccountContext } from './dev-platform';

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});

const projectPath = (ctx: AccountContext, projectName: string, sub = '') =>
  accountPath(ctx, `/pages/projects/${seg('projectName', projectName)}${sub}`);

async function readProject(ctx: AccountContext, projectName: string): Promise<Raw> {
  return obj((await cfFetch(ctx.auth, projectPath(ctx, projectName), { priority: ctx.priority })).result);
}

/** The production branch and Git source of a project, for summaries and checks before a write. */
export async function pagesProjectGit(ctx: AccountContext, projectName: string) {
  const project = await readProject(ctx, projectName);
  const source = obj(project.source);
  const productionBranch = typeof project.production_branch === 'string' && project.production_branch ? project.production_branch : null;
  return { productionBranch, provider: typeof source.type === 'string' ? source.type : null };
}

/**
 * Starts a deployment of the latest commit of `branch` (the production branch by default): a production deployment
 * for the production branch, a preview for any other. Only Git-connected projects can build a branch; Direct Upload
 * projects deploy files with Wrangler.
 */
export async function deployPagesBranch(ctx: AccountContext, projectName: string, branch: string) {
  const form = new FormData();
  form.set('branch', branch);
  const res = await cfRaw(ctx, projectPath(ctx, projectName, '/deployments'), { method: 'POST', body: form });
  const envelope = await readEnvelope<unknown>(res, ctx.auth);
  return { deployment: summarizeDeployment(envelope.result) };
}

const SOURCE_FIELDS: Array<[keyof PagesSourcePatch, string]> = [
  ['productionDeploymentsEnabled', 'production_deployments_enabled'],
  ['previewDeploymentSetting', 'preview_deployment_setting'],
  ['previewBranchIncludes', 'preview_branch_includes'],
  ['previewBranchExcludes', 'preview_branch_excludes'],
  ['pathIncludes', 'path_includes'],
  ['pathExcludes', 'path_excludes'],
  ['prCommentsEnabled', 'pr_comments_enabled'],
];

/** What a source patch changes, for the audit summary. */
export function describeSourcePatch(patch: PagesSourcePatch): string {
  const parsed = PagesSourcePatchSchema.parse(patch);
  return SOURCE_FIELDS.filter(([field]) => parsed[field] !== undefined)
    .map(([field, key]) => {
      const value = parsed[field];
      return `${key} ${Array.isArray(value) ? `[${value.join(', ')}]` : String(value)}`;
    })
    .join('; ');
}

/**
 * Changes the deployment triggers of the project's Git source. The whole current `source.config` is sent back with
 * the changes applied, so fields the patch leaves out (repository, owner ids) keep their value.
 */
export async function updatePagesSource(ctx: AccountContext, projectName: string, patch: PagesSourcePatch) {
  const parsed = PagesSourcePatchSchema.parse(patch);
  const source = obj((await readProject(ctx, projectName)).source);
  if (typeof source.type !== 'string' || !source.type) {
    throw new ApiError(409, 'This project has no Git repository connected; it deploys through Direct Upload');
  }
  const config: Raw = { ...obj(source.config) };
  for (const [field, key] of SOURCE_FIELDS) {
    if (parsed[field] !== undefined) config[key] = parsed[field];
  }
  // `deployments_enabled` is deprecated in favour of the two finer settings; keep it consistent with them.
  if ('deployments_enabled' in config) {
    config.deployments_enabled = config.production_deployments_enabled !== false || config.preview_deployment_setting !== 'none';
  }
  const res = await cfFetch(ctx.auth, projectPath(ctx, projectName), {
    method: 'PATCH',
    body: { source: { type: source.type, config } },
    priority: ctx.priority,
  });
  return { project: summarizeProjectDetail(res.result) };
}
