import { Badge } from '@cloudflare/kumo/components/badge';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowArcLeftIcon, ArrowLeftIcon, ArrowSquareOutIcon, ArrowsClockwiseIcon, BrowsersIcon, BroomIcon, DownloadSimpleIcon,
  InfoIcon, PlusIcon, ScrollIcon, TrashIcon,
} from '@phosphor-icons/react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailHeader, PageFooter, sourceLabel, Trunc, useCanWriteCompute } from '../../components/compute-ui';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows, Toolbar, TypedConfirm } from '../../components/layout';
import { IsoDate, ToneBadge } from '../../components/platform-ui';
import { Confirm, ErrorNotice, FormActions, Modal } from '../../components/ui';
import { CopyButton, Segmented, downloadText } from '../../components/workbench-ui';
import { ApiError, queryClient } from '../../lib/api';
import {
  PAGES_DEPLOYMENTS_PAGE_SIZE, PAGES_DOMAINS_PAGE_SIZE, computeApi, computeKeys, invalidateProject,
  type PagesDeploymentItem, type PagesDomain, type PagesEnv, type PagesProjectDetail,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { PagesSettingsTab } from './pages-settings';
import { DataTable } from '../../components/data-table';

export type PagesView = 'deployments' | 'domains' | 'settings';

export { sourceLabel };

const errorDetail = (error: unknown) => (error instanceof ApiError ? error.detail : undefined);

export function DeleteProjectDialog({ accountId, name, onClose, onDeleted }: {
  accountId: string;
  name: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => computeApi.deleteProject(accountId, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
      queryClient.removeQueries({ queryKey: computeKeys.project(accountId, name) });
      notify.success(t('cmp_projectDeleted', { name }));
      onDeleted();
    },
  });
  return <TypedConfirm title={t('cmp_deleteProjectTitle', { name })} description={t('cmp_deleteProjectDescription')} name={name}
    action={t('cmp_deleteProject')} busy={remove.isPending} error={remove.error} onClose={onClose} onConfirm={() => remove.mutate()} />;
}

// =======================================================================================
// Deployments
// =======================================================================================

function BuildLogDialog({ accountId, project, deployment, onClose }: {
  accountId: string;
  project: string;
  deployment: PagesDeploymentItem;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const logs = useQuery({
    queryKey: computeKeys.project(accountId, project, 'logs', deployment.id),
    queryFn: ({ signal }) => computeApi.deploymentLogs(accountId, project, deployment.id, signal),
  });
  const text = (logs.data?.lines ?? []).map((l) => `${l.ts ? l.ts.slice(11, 19) + '  ' : ''}${l.line}`).join('\n');
  return <Modal title={t('cmp_buildLogTitle', { id: deployment.shortId ?? deployment.id.slice(0, 8) })} size="full" onClose={onClose}
    description={<span className="inline-flex flex-wrap items-center gap-2">
      <ToneBadge value={deployment.isSkipped ? 'skipped' : deployment.latestStage?.status} />
      {deployment.trigger.branch && <span className="fh-mono">{deployment.trigger.branch}</span>}
      <IsoDate value={deployment.createdOn} />
    </span>}>
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tabular text-xs text-kumo-subtle">
          {logs.data ? t(logs.data.truncated ? 'cmp_logLinesTruncated' : 'cmp_logLines', { count: logs.data.lines.length, total: logs.data.total }) : ' '}
        </span>
        <div className="flex gap-2">
          <Button size="sm" icon={ArrowsClockwiseIcon} loading={logs.isFetching} onClick={() => void logs.refetch()}>{t('refresh')}</Button>
          <CopyButton text={text} />
          <Button size="sm" icon={DownloadSimpleIcon} disabled={!text} onClick={() => downloadText(`${project}-${deployment.shortId ?? deployment.id}.log`, text)}>
            {t('cmp_download')}</Button>
        </div>
      </div>
      {logs.isPending ? <SkeletonBlock className="h-[60vh]" />
        : logs.isError ? <ErrorNotice error={logs.error} retry={() => void logs.refetch()} />
          : <pre className="code-block m-0 h-[60vh] overflow-auto p-3 text-xs leading-5 whitespace-pre-wrap">{text || t('cmp_noLogLines')}</pre>}
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

function DeleteDeploymentDialog({ accountId, project, deployment, onClose }: {
  accountId: string;
  project: string;
  deployment: PagesDeploymentItem;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [force, setForce] = useState(false);
  const remove = useMutation({
    mutationFn: () => computeApi.deleteDeployment(accountId, project, deployment.id, force),
    onSuccess: () => {
      void invalidateProject(accountId, project, 'deployments');
      notify.success(t('cmp_deploymentDeleted', { id: deployment.shortId ?? deployment.id.slice(0, 8) }));
      onClose();
    },
  });
  return <Modal title={t('cmp_deleteDeploymentTitle', { id: deployment.shortId ?? deployment.id.slice(0, 8) })} busy={remove.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); remove.mutate(); }}>
      <p className="m-0 text-sm">{t('cmp_deleteDeploymentDescription')}</p>
      {deployment.aliases.length > 0 && <Checkbox label={t('cmp_forceDelete')} checked={force} onCheckedChange={(checked) => setForce(Boolean(checked))} />}
      <ErrorNotice error={remove.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={remove.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="destructive" icon={TrashIcon} loading={remove.isPending}>{t('delete')}</Button>
      </div>
    </form>
  </Modal>;
}

type EnvFilter = 'all' | PagesEnv;

function DeploymentsTab({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [env, setEnv] = useState<EnvFilter>('all');
  const [page, setPage] = useState(1);
  const [logFor, setLogFor] = useState<PagesDeploymentItem | null>(null);
  const [deleting, setDeleting] = useState<PagesDeploymentItem | null>(null);
  const [rollingBack, setRollingBack] = useState<PagesDeploymentItem | null>(null);
  const deployments = useQuery({
    queryKey: computeKeys.project(accountId, project.name, 'deployments', env, page),
    queryFn: ({ signal }) => computeApi.projectDeployments(accountId, project.name, { page, env: env === 'all' ? undefined : env }, signal),
    placeholderData: keepPreviousData,
  });
  const done = (message: string) => {
    void invalidateProject(accountId, project.name);
    void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
    notify.success(message);
  };
  const retry = useMutation({
    mutationFn: (d: PagesDeploymentItem) => computeApi.retryDeployment(accountId, project.name, d.id),
    onSuccess: (_r, d) => done(t('cmp_deploymentRetried', { id: d.shortId ?? d.id.slice(0, 8) })),
    onError: (error) => notify.error(t('cmp_retryFailed'), errorDetail(error)),
  });
  const rollback = useMutation({
    mutationFn: (d: PagesDeploymentItem) => computeApi.rollbackDeployment(accountId, project.name, d.id),
    onSuccess: (_r, d) => { setRollingBack(null); done(t('cmp_rolledBack', { id: d.shortId ?? d.id.slice(0, 8) })); },
  });
  const live = project.canonicalDeployment?.id;
  const list = deployments.data?.deployments ?? [];
  const total = deployments.data?.resultInfo?.totalCount ?? list.length;
  const columns = [
    { header: t('cmp_deployment'), width: '10rem' },
    { header: t('environment'), width: '8.5rem' },
    { header: t('source') },
    { header: t('status'), width: '9rem' },
    { header: t('created'), width: '11.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  return <Panel>
    <Toolbar end={<Button size="sm" icon={ArrowsClockwiseIcon} loading={deployments.isFetching} onClick={() => void deployments.refetch()}>{t('refresh')}</Button>}>
      <Segmented label={t('environment')} value={env} onChange={(next) => { setEnv(next); setPage(1); }} options={[
        { value: 'all', label: t('cmp_envAll') },
        { value: 'production', label: t('cmp_envProduction') },
        { value: 'preview', label: t('cmp_envPreview') },
      ]} />
    </Toolbar>
    {deployments.isPending ? <SkeletonRows rows={6} columns={5} />
      : deployments.isError ? <PanelError error={deployments.error} retry={() => void deployments.refetch()} />
        : <DataTable label={t('cmp_tabDeployments')} columns={columns} minWidth="58rem"
          empty={list.length ? undefined : <span className="grid gap-1">{t('cmp_noDeployments')}
            {!project.source?.type && <span className="text-xs">{t('cmp_directUploadHelp')}</span>}</span>}>
          {list.map((d) => {
            const id = d.shortId ?? d.id.slice(0, 8);
            const commit = [d.trigger.commitHash?.slice(0, 7), d.trigger.commitMessage].filter(Boolean).join(' · ');
            return <Table.Row key={d.id}>
              <Table.Cell>
                <div className="flex min-w-0 items-center gap-1.5">
                  {d.url ? <a className="fh-mono truncate text-kumo-link hover:underline" href={d.url} target="_blank" rel="noreferrer" title={d.url}>{id}</a>
                    : <span className="fh-mono truncate">{id}</span>}
                  {d.id === live && <Badge variant="success" className="shrink-0">{t('cmp_live')}</Badge>}
                </div>
              </Table.Cell>
              <Table.Cell><Badge variant={d.environment === 'production' ? 'info' : 'secondary'}>
                {d.environment === 'production' ? t('cmp_envProduction') : d.environment === 'preview' ? t('cmp_envPreview') : d.environment ?? '—'}</Badge></Table.Cell>
              <Table.Cell>
                <Trunc title={[d.trigger.branch, commit].filter(Boolean).join(' — ')}>
                  <span className="fh-mono">{d.trigger.branch ?? t('cmp_directUpload')}</span>
                  {commit && <span className="ml-2 text-kumo-subtle">{commit}</span>}
                </Trunc>
              </Table.Cell>
              <Table.Cell>
                <span title={d.isSkipped ? d.skipReason ?? undefined : d.latestStage?.name ?? undefined}>
                  {d.isSkipped ? <ToneBadge value="skipped" /> : <ToneBadge value={d.latestStage?.status} />}
                </span>
              </Table.Cell>
              <Table.Cell><IsoDate value={d.createdOn} /></Table.Cell>
              <Table.Cell className="text-right">
                <RowActions actions={[
                  d.url ? { label: t('cmp_open'), icon: ArrowSquareOutIcon, onSelect: () => { window.open(d.url!, '_blank', 'noopener'); } } : null,
                  { label: t('cmp_viewBuildLog'), icon: ScrollIcon, onSelect: () => setLogFor(d) },
                  canWrite && { label: t('cmp_retryDeployment'), icon: ArrowsClockwiseIcon, separated: true, disabled: retry.isPending, onSelect: () => retry.mutate(d) },
                  canWrite && d.environment === 'production' && d.id !== live && { label: t('cmp_rollbackHere'), icon: ArrowArcLeftIcon, onSelect: () => { rollback.reset(); setRollingBack(d); } },
                  canWrite && d.id !== live && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDeleting(d) },
                ]} />
              </Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
    {deployments.isSuccess && <PageFooter page={page} perPage={PAGES_DEPLOYMENTS_PAGE_SIZE} totalCount={total} onPage={setPage} />}
    {logFor && <BuildLogDialog accountId={accountId} project={project.name} deployment={logFor} onClose={() => setLogFor(null)} />}
    {deleting && <DeleteDeploymentDialog accountId={accountId} project={project.name} deployment={deleting} onClose={() => setDeleting(null)} />}
    {rollingBack && <Confirm variant="primary" title={t('cmp_rollbackTitle', { id: rollingBack.shortId ?? rollingBack.id.slice(0, 8) })}
      description={t('cmp_rollbackDescription')} action={t('cmp_rollbackHere')} busy={rollback.isPending} error={rollback.error}
      onClose={() => setRollingBack(null)} onConfirm={() => rollback.mutate(rollingBack)} />}
  </Panel>;
}

// =======================================================================================
// Custom domains
// =======================================================================================

function DomainInstructionsDialog({ project, domain, onClose }: { project: PagesProjectDetail; domain: PagesDomain; onClose: () => void }) {
  const { t } = useTranslation();
  const v = domain.validation;
  return <Modal title={t('cmp_domainSetupTitle', { domain: domain.name })} description={t('cmp_domainSetupHelp')} size="xl" onClose={onClose}>
    <div className="grid gap-5">
      <DetailList items={[
        [t('status'), <ToneBadge value={domain.status} />],
        [t('cmp_validation'), <span className="inline-flex items-center gap-2"><ToneBadge value={v.status} />{v.method && <Badge variant="outline">{v.method.toUpperCase()}</Badge>}</span>],
        [t('cmp_verification'), <ToneBadge value={domain.verification.status} />],
        domain.certificateAuthority ? [t('cmp_certificateAuthority'), domain.certificateAuthority] : null,
        v.errorMessage ? [t('cmp_validationError'), <span className="text-kumo-danger">{v.errorMessage}</span>] : null,
        domain.verification.errorMessage ? [t('cmp_verificationError'), <span className="text-kumo-danger">{domain.verification.errorMessage}</span>] : null,
      ]} />
      {project.subdomain && <div className="grid gap-2">
        <span className="fh-section-title">{t('cmp_cnameRecord')}</span>
        <p className="m-0 text-xs text-kumo-subtle">{t('cmp_cnameRecordHelp')}</p>
        <DetailList items={[
          [t('name'), <span className="inline-flex items-center gap-2"><span className="fh-mono">{domain.name}</span><CopyButton size="xs" text={domain.name} /></span>],
          [t('cmp_target'), <span className="inline-flex items-center gap-2"><span className="fh-mono">{project.subdomain}</span><CopyButton size="xs" text={project.subdomain} /></span>],
        ]} />
      </div>}
      {v.txtName && v.txtValue && <div className="grid gap-2">
        <span className="fh-section-title">{t('cmp_txtRecord')}</span>
        <p className="m-0 text-xs text-kumo-subtle">{t('cmp_txtRecordHelp')}</p>
        <DetailList items={[
          [t('name'), <span className="inline-flex items-center gap-2"><span className="fh-mono break-all">{v.txtName}</span><CopyButton size="xs" text={v.txtName} /></span>],
          [t('value'), <span className="inline-flex items-center gap-2"><span className="fh-mono break-all">{v.txtValue}</span><CopyButton size="xs" text={v.txtValue} /></span>],
        ]} />
      </div>}
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

function AddPagesDomainDialog({ accountId, project, onClose }: { accountId: string; project: PagesProjectDetail; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const domain = name.trim().toLowerCase();
  const invalid = domain !== '' && !/^([a-z0-9][-a-z0-9]*\.)+[-a-z0-9]{2,20}$/.test(domain);
  const add = useMutation({
    mutationFn: () => computeApi.addDomain(accountId, project.name, domain),
    onSuccess: () => {
      void invalidateProject(accountId, project.name);
      notify.success(t('cmp_pagesDomainAdded', { domain }));
      onClose();
    },
  });
  return <Modal title={t('cmp_addCustomDomain')} description={t('cmp_pagesDomainHelp', { target: project.subdomain ?? `${project.name}.pages.dev` })}
    busy={add.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (domain && !invalid) add.mutate(); }}>
      <Input label={t('cmp_domain')} value={name} required autoFocus autoComplete="off" spellCheck={false} maxLength={253} placeholder="www.example.com"
        onChange={(event) => setName(event.target.value)} error={invalid ? t('cmp_domainInvalid') : undefined} />
      <ErrorNotice error={add.error} />
      <FormActions submit={t('cmp_addCustomDomain')} onClose={onClose} busy={add.isPending} />
    </form>
  </Modal>;
}

function DomainsTab({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const [instructions, setInstructions] = useState<PagesDomain | null>(null);
  const [removing, setRemoving] = useState<PagesDomain | null>(null);
  const domains = useQuery({
    queryKey: computeKeys.project(accountId, project.name, 'domains', page),
    queryFn: ({ signal }) => computeApi.projectDomains(accountId, project.name, page, signal),
    placeholderData: keepPreviousData,
  });
  const retry = useMutation({
    mutationFn: (domain: PagesDomain) => computeApi.retryDomain(accountId, project.name, domain.name),
    onSuccess: (_r, domain) => { void invalidateProject(accountId, project.name, 'domains'); notify.success(t('cmp_validationRetried', { domain: domain.name })); },
    onError: (error) => notify.error(t('cmp_retryFailed'), errorDetail(error)),
  });
  const remove = useMutation({
    mutationFn: (domain: PagesDomain) => computeApi.deleteDomain(accountId, project.name, domain.name),
    onSuccess: (_r, domain) => {
      void invalidateProject(accountId, project.name);
      notify.success(t('cmp_pagesDomainRemoved', { domain: domain.name }));
      setRemoving(null);
    },
  });
  const list = domains.data?.domains ?? [];
  const total = domains.data?.resultInfo?.totalCount ?? list.length;
  return <Panel title={t('cmp_customDomains')} description={t('cmp_pagesDomainsHelp')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setAdding(true)}>{t('cmp_addCustomDomain')}</Button>}>
    {domains.isPending ? <SkeletonRows rows={3} columns={4} />
      : domains.isError ? <PanelError error={domains.error} retry={() => void domains.refetch()} />
        : <DataTable label={t('cmp_customDomains')} minWidth="48rem" columns={[
          { header: t('cmp_domain') },
          { header: t('status'), width: '9rem' },
          { header: t('cmp_validation'), width: '12rem' },
          { header: t('created'), width: '11.5rem' },
          { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.length ? undefined : t('cmp_noCustomDomains')}>
          {list.map((domain) => <Table.Row key={domain.id || domain.name}>
            <Table.Cell><Trunc mono>{domain.name}</Trunc></Table.Cell>
            <Table.Cell><span title={domain.verification.errorMessage ?? undefined}><ToneBadge value={domain.status} /></span></Table.Cell>
            <Table.Cell>
              <span className="inline-flex min-w-0 items-center gap-1.5" title={domain.validation.errorMessage ?? undefined}>
                <ToneBadge value={domain.validation.status} />
                {domain.validation.method && <span className="text-xs text-kumo-subtle">{domain.validation.method.toUpperCase()}</span>}
              </span>
            </Table.Cell>
            <Table.Cell><IsoDate value={domain.createdOn} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                { label: t('cmp_setupInstructions'), icon: InfoIcon, onSelect: () => setInstructions(domain) },
                domain.status === 'active' && { label: t('cmp_open'), icon: ArrowSquareOutIcon, onSelect: () => window.open(`https://${domain.name}`, '_blank', 'noopener') },
                canWrite && domain.status !== 'active' && { label: t('cmp_retryValidation'), icon: ArrowsClockwiseIcon, disabled: retry.isPending, onSelect: () => retry.mutate(domain) },
                canWrite && { label: t('remove'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setRemoving(domain); } },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {domains.isSuccess && <PageFooter page={page} perPage={PAGES_DOMAINS_PAGE_SIZE} totalCount={total} onPage={setPage} />}
    {adding && <AddPagesDomainDialog accountId={accountId} project={project} onClose={() => setAdding(false)} />}
    {instructions && <DomainInstructionsDialog project={project} domain={instructions} onClose={() => setInstructions(null)} />}
    {removing && <Confirm title={t('cmp_removeDomainTitle', { hostname: removing.name })} description={t('cmp_removePagesDomainDescription')}
      action={t('remove')} busy={remove.isPending} error={remove.error} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate(removing)} />}
  </Panel>;
}

// =======================================================================================
// Detail shell
// =======================================================================================

export function PagesDetail({ accountId, name, view, onView, onDeleted }: {
  accountId: string;
  name: string;
  view: PagesView;
  onView: (view: PagesView) => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [deleting, setDeleting] = useState(false);
  const [purging, setPurging] = useState(false);
  const project = useQuery({
    queryKey: computeKeys.project(accountId, name, 'detail'),
    queryFn: ({ signal }) => computeApi.project(accountId, name, signal),
  });
  const purge = useMutation({
    mutationFn: () => computeApi.purgeBuildCache(accountId, name),
    onSuccess: () => { setPurging(false); notify.success(t('cmp_cachePurged')); },
  });
  const back = <Link to="/pages" search={{ account: accountId }} className="fh-back-link"><ArrowLeftIcon size={13} aria-hidden />{t('cmp_allProjects')}</Link>;
  const data = project.data?.project;
  if (project.isError) {
    const missing = project.error instanceof ApiError && project.error.status === 502 && /not found/i.test(project.error.detail ?? '');
    return <div className="grid gap-4">
      {back}
      {missing ? <div className="panel"><EmptyState icon={BrowsersIcon} title={t('cmp_projectNotFound', { name })} /></div>
        : <ErrorNotice error={project.error} retry={() => void project.refetch()} />}
    </div>;
  }
  const site = data?.subdomain ? `https://${data.subdomain}` : null;
  return <div className="grid gap-4">
    <DetailHeader back={back} title={name}
      meta={data && <Badge variant={data.source?.type ? 'info' : 'secondary'}>{sourceLabel(data, t)}</Badge>}
      description={data?.subdomain ? <span className="fh-mono">{data.subdomain}</span> : undefined}
      actions={<>
        {site && <LinkButton href={site} external size="sm" icon={ArrowSquareOutIcon}>{t('cmp_visitSite')}</LinkButton>}
        {canWrite && <RowActions label={t('cmp_projectActions', { name })} actions={[
          { label: t('cmp_purgeBuildCache'), icon: BroomIcon, onSelect: () => { purge.reset(); setPurging(true); } },
          { label: t('cmp_deleteProject'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDeleting(true) },
        ]} />}
      </>} />
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as PagesView)} tabs={[
      { value: 'deployments', label: t('cmp_tabDeployments') },
      { value: 'domains', label: t('cmp_customDomains') },
      { value: 'settings', label: t('cmp_tabSettings') },
    ]} />
    {!data ? <div className="panel"><SkeletonRows rows={6} columns={5} /></div> : <>
      {view === 'deployments' && <DeploymentsTab accountId={accountId} project={data} />}
      {view === 'domains' && <DomainsTab accountId={accountId} project={data} />}
      {view === 'settings' && <PagesSettingsTab accountId={accountId} project={data}
        onPurge={() => { purge.reset(); setPurging(true); }} onDelete={() => setDeleting(true)} />}
    </>}
    {purging && <Confirm variant="primary" title={t('cmp_purgeBuildCacheTitle')} description={t('cmp_purgeBuildCacheDescription')}
      action={t('cmp_purgeBuildCache')} busy={purge.isPending} error={purge.error} onClose={() => setPurging(false)} onConfirm={() => purge.mutate()} />}
    {deleting && <DeleteProjectDialog accountId={accountId} name={name} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
  </div>;
}
