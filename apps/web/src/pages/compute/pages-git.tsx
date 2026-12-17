/**
 * Git deployments of a Pages project: the connected repository and its deployment triggers (settings tab) and a
 * manual deployment of a branch's latest commit (deployments tab). Deploy hooks have no API at Cloudflare, so the
 * panel explains where they live instead of pretending to manage them.
 */
import { PAGES_PREVIEW_DEPLOYMENT_SETTINGS, PagesDeploySchema, type PagesPreviewDeploymentSetting, type PagesSourcePatch } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowSquareOutIcon, FloppyDiskIcon, GitBranchIcon, RocketLaunchIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sourceLabel, useCanWriteCompute } from '../../components/compute-ui';
import { DetailList, Panel } from '../../components/layout';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { CopyButton, Segmented, SettingRow } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { computeKeys, invalidateProject, type PagesProjectDetail } from '../../lib/api-compute';
import { deployHooksDashboardUrl, pagesGitApi, repositoryUrl } from '../../lib/api-pages-git';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

// =======================================================================================
// Manual deployment
// =======================================================================================

function DeployDialog({ accountId, project, onClose }: { accountId: string; project: PagesProjectDetail; onClose: () => void }) {
  const { t } = useTranslation();
  const production = project.productionBranch ?? project.source?.productionBranch ?? 'main';
  const [branch, setBranch] = useState(production);
  const target = branch.trim() || production;
  const isProduction = target === production;
  const deploy = useMutation({
    mutationFn: () => pagesGitApi.deploy(accountId, project.name, { branch: target }),
    onSuccess: (result) => {
      void invalidateProject(accountId, project.name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
      notify.success(t(result.environment === 'production' ? 'pgit_deployStartedProduction' : 'pgit_deployStartedPreview', { branch: target }),
        t('pgit_deployStartedHint'));
      onClose();
    },
  });
  const check = useFormCheck(PagesDeploySchema, { branch: target }, deploy.error);
  return <Modal title={t('pgit_deployTitle', { name: project.name })} description={t('pgit_deployHint')} busy={deploy.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => deploy.mutate())}>
      <Input label={t('pgit_branch')} value={branch} autoFocus autoComplete="off" spellCheck={false} maxLength={255} className="fh-mono"
        placeholder={production} onChange={(event) => setBranch(event.target.value)}
        description={<span className="inline-flex flex-wrap items-center gap-1.5">
          <Badge variant={isProduction ? 'info' : 'secondary'}>{isProduction ? t('cmp_envProduction') : t('cmp_envPreview')}</Badge>
          {isProduction ? t('pgit_branchProductionHint') : t('pgit_branchPreviewHint', { branch: production })}
        </span>}
        {...check.field('branch')} />
      <ErrorNotice error={deploy.error} fields={check.shownAt} />
      <FormActions submit={isProduction ? t('pgit_deployProduction') : t('pgit_deployPreview')} onClose={onClose} busy={deploy.isPending} />
    </form>
  </Modal>;
}

/** "Deploy" for Git projects; Direct Upload projects deploy with Wrangler and get nothing here. */
export function DeployButton({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [open, setOpen] = useState(false);
  if (!canWrite || !project.source?.type) return null;
  return <>
    <Button size="sm" variant="primary" icon={RocketLaunchIcon} onClick={() => setOpen(true)}>{t('pgit_deploy')}</Button>
    {open && <DeployDialog accountId={accountId} project={project} onClose={() => setOpen(false)} />}
  </>;
}

// =======================================================================================
// Git source panel
// =======================================================================================

function DirectUploadPanel({ project }: { project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const command = `npx wrangler pages deploy <directory> --project-name=${project.name}`;
  return <Panel title={t('pgit_gitTitle')} description={t('pgit_directUploadHelp')}>
    <div className="grid gap-2 p-4">
      <span className="text-xs text-kumo-subtle">{t('pgit_directUploadCommand')}</span>
      <div className="flex items-center gap-2">
        <code className="code-block min-w-0 flex-1 truncate px-3 py-2 text-xs" title={command}>{command}</code>
        <CopyButton text={command} size="sm" />
      </div>
    </div>
  </Panel>;
}

export function GitSourcePanel({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const source = project.source;
  const initial = {
    production: source?.productionDeploymentsEnabled !== false,
    preview: (source?.previewDeploymentSetting ?? 'all') as PagesPreviewDeploymentSetting,
    includes: source?.previewBranchIncludes ?? [],
    excludes: source?.previewBranchExcludes ?? [],
    paths: source?.pathIncludes ?? [],
    pathExcludes: source?.pathExcludes ?? [],
    comments: source?.prCommentsEnabled !== false,
  };
  const [production, setProduction] = useState(initial.production);
  const [preview, setPreview] = useState(initial.preview);
  const [includes, setIncludes] = useState(initial.includes.join('\n'));
  const [excludes, setExcludes] = useState(initial.excludes.join('\n'));
  const [paths, setPaths] = useState(initial.paths.join('\n'));
  const [pathExcludes, setPathExcludes] = useState(initial.pathExcludes.join('\n'));
  const [comments, setComments] = useState(initial.comments);

  const patch: PagesSourcePatch = {};
  if (production !== initial.production) patch.productionDeploymentsEnabled = production;
  if (preview !== initial.preview) patch.previewDeploymentSetting = preview;
  if (!sameList(lines(includes), initial.includes)) patch.previewBranchIncludes = lines(includes);
  if (!sameList(lines(excludes), initial.excludes)) patch.previewBranchExcludes = lines(excludes);
  if (!sameList(lines(paths), initial.paths)) patch.pathIncludes = lines(paths);
  if (!sameList(lines(pathExcludes), initial.pathExcludes)) patch.pathExcludes = lines(pathExcludes);
  if (comments !== initial.comments) patch.prCommentsEnabled = comments;
  const dirty = Object.keys(patch).length > 0;

  const save = useMutation({
    mutationFn: () => pagesGitApi.updateSource(accountId, project.name, patch),
    onSuccess: (result) => {
      queryClient.setQueryData(computeKeys.project(accountId, project.name, 'detail'), result);
      void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
      notify.success(t('pgit_triggersSaved'), project.name);
    },
  });
  const discard = () => {
    setProduction(initial.production); setPreview(initial.preview); setIncludes(initial.includes.join('\n'));
    setExcludes(initial.excludes.join('\n')); setPaths(initial.paths.join('\n')); setPathExcludes(initial.pathExcludes.join('\n'));
    setComments(initial.comments);
  };

  if (!source?.type) return <DirectUploadPanel project={project} />;
  const repo = repositoryUrl(source);
  const editable = canWrite;
  return <Panel title={t('pgit_gitTitle')} description={t('pgit_gitHelp')}
    actions={repo && <LinkButton href={repo} external size="sm" icon={ArrowSquareOutIcon}>{t('pgit_openRepository')}</LinkButton>}>
    <div className="px-4 py-3">
      <DetailList items={[
        [t('pgit_repository'), <span className="inline-flex min-w-0 items-center gap-1.5"><GitBranchIcon size={13} aria-hidden className="shrink-0" />{sourceLabel(project, t)}</span>],
        [t('pgit_deployHooks'), <span className="grid gap-1">
          <span className="text-kumo-subtle">{t('pgit_deployHooksHelp')}</span>
          <a className="inline-flex w-fit items-center gap-1 text-kumo-link hover:underline" href={deployHooksDashboardUrl(accountId, project.name)}
            target="_blank" rel="noreferrer">{t('pgit_deployHooksOpen')}<ArrowSquareOutIcon size={12} aria-hidden /></a>
        </span>],
      ]} />
    </div>
    <form noValidate onSubmit={(event) => { event.preventDefault(); if (dirty && editable) save.mutate(); }}>
      <SettingRow label={t('pgit_productionDeployments')} description={t('pgit_productionDeploymentsHelp', { branch: project.productionBranch ?? 'main' })}>
        <Switch aria-label={t('pgit_productionDeployments')} checked={production} disabled={!editable} onCheckedChange={setProduction} />
      </SettingRow>
      <SettingRow label={t('pgit_previewDeployments')} description={t('pgit_previewHelp_' + preview)}>
        <Segmented label={t('pgit_previewDeployments')} value={preview} onChange={(next) => editable && setPreview(next)}
          options={PAGES_PREVIEW_DEPLOYMENT_SETTINGS.map((value) => ({ value, label: t('pgit_preview_' + value) }))} />
      </SettingRow>
      {preview === 'custom' && <div className="grid gap-4 border-b border-kumo-hairline p-4 md:grid-cols-2">
        <InputArea label={t('pgit_includeBranches')} rows={3} className="fh-mono text-xs" spellCheck={false} value={includes} disabled={!editable}
          placeholder={'feat/*\nrelease/*'} description={t('pgit_patternsHint')} onChange={(event) => setIncludes(event.target.value)} />
        <InputArea label={t('pgit_excludeBranches')} rows={3} className="fh-mono text-xs" spellCheck={false} value={excludes} disabled={!editable}
          placeholder="wip/*" description={t('pgit_excludeHint')} onChange={(event) => setExcludes(event.target.value)} />
      </div>}
      <div className="grid gap-4 border-b border-kumo-hairline p-4 md:grid-cols-2">
        <InputArea label={t('pgit_watchPaths')} rows={2} className="fh-mono text-xs" spellCheck={false} value={paths} disabled={!editable}
          placeholder="*" description={t('pgit_watchPathsHint')} onChange={(event) => setPaths(event.target.value)} />
        <InputArea label={t('pgit_ignorePaths')} rows={2} className="fh-mono text-xs" spellCheck={false} value={pathExcludes} disabled={!editable}
          placeholder="docs/*" description={t('pgit_ignorePathsHint')} onChange={(event) => setPathExcludes(event.target.value)} />
      </div>
      <SettingRow label={t('pgit_prComments')} description={t('pgit_prCommentsHelp')}>
        <Switch aria-label={t('pgit_prComments')} checked={comments} disabled={!editable} onCheckedChange={setComments} />
      </SettingRow>
      {editable && <div className="grid gap-3 p-4">
        <ErrorNotice error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={!dirty || save.isPending} onClick={discard}>{t('cmp_discard')}</Button>
          <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
        </div>
      </div>}
    </form>
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </Panel>;
}
