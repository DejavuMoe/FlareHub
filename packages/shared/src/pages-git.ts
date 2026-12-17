import { z } from 'zod';
import { keyed } from './validation';

/**
 * Git-connected Pages projects: the deployment triggers of the project's `source.config` and manual deployments of a
 * branch (`POST /accounts/{account_id}/pages/projects/{project_name}/deployments` with `branch`).
 *
 * Pages deploy hooks have no management API: Cloudflare's schema only has the unauthenticated trigger
 * (`POST /pages/webhooks/deploy_hooks/{id}`), so hooks are created and listed in the dashboard.
 */

export const PAGES_PREVIEW_DEPLOYMENT_SETTINGS = ['all', 'none', 'custom'] as const;
export type PagesPreviewDeploymentSetting = (typeof PAGES_PREVIEW_DEPLOYMENT_SETTINGS)[number];

/** Branch or path patterns (`*` wildcards), one per entry. */
const Patterns = z.array(z.string().trim().min(1).max(255).regex(/^\S+$/, { message: 'Patterns cannot contain spaces' })).max(50);

export const PagesSourcePatchSchema = z.object({
  productionDeploymentsEnabled: z.boolean().optional(),
  previewDeploymentSetting: z.enum(PAGES_PREVIEW_DEPLOYMENT_SETTINGS).optional(),
  /** Only used with `previewDeploymentSetting: 'custom'`. */
  previewBranchIncludes: Patterns.optional(),
  previewBranchExcludes: Patterns.optional(),
  pathIncludes: Patterns.optional(),
  pathExcludes: Patterns.optional(),
  prCommentsEnabled: z.boolean().optional(),
}).strict().refine((value) => Object.values(value).some((v) => v !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type PagesSourcePatch = z.input<typeof PagesSourcePatchSchema>;

/** A Git branch name (the subset of `git check-ref-format` rules that matter here). */
const BranchName = z.string().trim().min(1).max(255).regex(/^(?!\/|.*(?:\/\/|\.\.|@\{|\/$|\.lock$))[^\s~^:?*[\\\x00-\x1f\x7f]+$/, {
  message: 'Enter a valid branch name',
});

/** Deploy the latest commit of a branch; the production branch when `branch` is left out. */
export const PagesDeploySchema = z.object({ branch: BranchName.optional() }).strict();
export type PagesDeployInput = z.input<typeof PagesDeploySchema>;
