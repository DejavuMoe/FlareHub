/**
 * Git deployments of Pages projects — `/api/accounts/:accountId/pages/:projectName/{deployments,source}`. Retry and
 * rollback of a deployment are in `computeApi`.
 */
import type { PagesDeployInput, PagesSourcePatch } from '@flarehub/shared';
import { api } from './api';
import type { PagesDeploymentItem, PagesProjectDetail } from './api-compute';

const project = (accountId: string, name: string, suffix: string) =>
  `/accounts/${encodeURIComponent(accountId)}/pages/${encodeURIComponent(name)}${suffix}`;

export const pagesGitApi = {
  deploy: (accountId: string, name: string, input: PagesDeployInput) =>
    api<{ deployment: PagesDeploymentItem; environment: 'production' | 'preview' }>(project(accountId, name, '/deployments'), { method: 'POST', body: input }),
  updateSource: (accountId: string, name: string, patch: PagesSourcePatch) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name, '/source'), { method: 'PATCH', body: patch }),
};

/** The repository's page on its Git host. */
export function repositoryUrl(source: { type: string | null; owner: string | null; repoName: string | null } | null): string | null {
  if (!source?.owner || !source.repoName) return null;
  const host = source.type === 'gitlab' ? 'https://gitlab.com' : source.type === 'github' ? 'https://github.com' : null;
  const path = (value: string) => value.split('/').map(encodeURIComponent).join('/');
  return host ? `${host}/${path(source.owner)}/${path(source.repoName)}` : null;
}

/** Where deploy hooks are managed: Cloudflare's API has no endpoint for them. */
export function deployHooksDashboardUrl(accountId: string, projectName: string): string {
  return `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/pages/view/${encodeURIComponent(projectName)}/settings/builds-deployments`;
}
