import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, BrowsersIcon, GearSixIcon, GlobeIcon, PlusIcon, RocketLaunchIcon, TrashIcon,
} from '@phosphor-icons/react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc, useCanWriteCompute } from '../components/compute-ui';
import { EmptyState, Panel, PanelError, RowActions, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { AccountPage, IsoDate, ToneBadge } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../components/ui';
import { queryClient } from '../lib/api';
import { PAGES_PAGE_SIZE, computeApi, computeKeys, type PagesProjectItem } from '../lib/api-compute';
import { notify } from '../lib/toast';
import { DeleteProjectDialog, PagesDetail, sourceLabel, type PagesView } from './compute/pages-detail';
import { DataTable, PageFooter } from '../components/data-table';

const route = getRouteApi('/_app/pages');
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]*$/;

// =======================================================================================
// Create
// =======================================================================================

function CreateProjectDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (name: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('main');
  const trimmed = name.trim();
  const invalidName = trimmed !== '' && (!PROJECT_NAME.test(trimmed) || trimmed.length > 63);
  const create = useMutation({
    mutationFn: () => computeApi.createProject(accountId, { name: trimmed, productionBranch: branch.trim() }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
      notify.success(t('cmp_projectCreated', { name: result.project.name }));
      onCreated(result.project.name);
    },
  });
  return <Modal title={t('cmp_createProject')} description={t('cmp_createProjectDescription')} size="xl" busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (trimmed && !invalidName && branch.trim()) create.mutate(); }}>
      <div className="grid gap-4 md:grid-cols-2">
        <Input label={t('cmp_projectName')} value={name} required autoFocus maxLength={63} autoComplete="off" spellCheck={false}
          placeholder="my-site" onChange={(event) => setName(event.target.value.toLowerCase())}
          description={trimmed && !invalidName ? t('cmp_projectUrlPreview', { url: `https://${trimmed}.pages.dev` }) : t('cmp_projectNameHelp')}
          error={invalidName ? t('cmp_projectNameInvalid') : undefined} />
        <Input label={t('cmp_productionBranch')} value={branch} required maxLength={255} autoComplete="off" spellCheck={false}
          onChange={(event) => setBranch(event.target.value)} description={t('cmp_productionBranchHelp')} />
      </div>
      <div className="grid gap-1 rounded-lg border border-kumo-hairline bg-kumo-elevated px-3 py-2.5 text-xs text-kumo-subtle">
        <span className="font-medium text-kumo-default">{t('cmp_directUploadTitle')}</span>
        <span>{t('cmp_directUploadHelp')}</span>
        <code className="fh-mono mt-1 text-kumo-default">npx wrangler pages deploy ./dist --project-name={trimmed || 'my-site'}</code>
      </div>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('cmp_createProject')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// List
// =======================================================================================

function ProjectsList({ accountId, query, onQuery, onOpen, creating, onCreate, onCloseCreate }: {
  accountId: string;
  query: string;
  onQuery: (q: string) => void;
  onOpen: (name: string, view?: PagesView) => void;
  creating: boolean;
  onCreate: () => void;
  onCloseCreate: () => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [page, setPage] = useState(1);
  const [deleting, setDeleting] = useState<string | null>(null);
  const projects = useQuery({
    queryKey: computeKeys.pages(accountId, page),
    queryFn: ({ signal }) => computeApi.projects(accountId, page, signal),
    placeholderData: keepPreviousData,
  });
  const info = projects.data?.resultInfo;
  const all = projects.data?.projects ?? [];
  const needle = query.trim().toLowerCase();
  const list = all.filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.domains.some((d) => d.toLowerCase().includes(needle)));
  const total = info?.totalCount ?? all.length;
  const columns = [
    { header: t('cmp_project') },
    { header: t('source'), width: '15rem' },
    { header: t('cmp_productionBranch'), width: '10rem' },
    { header: t('cmp_latestDeployment'), width: '15rem' },
    { header: t('created'), width: '11.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const row = (project: PagesProjectItem) => {
    const site = project.subdomain ? `https://${project.subdomain}` : null;
    const latest = project.latestDeployment;
    return <Table.Row key={project.id || project.name} data-clickable="" onClick={() => onOpen(project.name)}>
      <Table.Cell>
        <button type="button" className="block max-w-full cursor-pointer truncate text-left font-medium text-kumo-link hover:underline" title={project.name}
          onClick={(event) => { event.stopPropagation(); onOpen(project.name); }}>{project.name}</button>
        <Trunc mono className="text-kumo-subtle">{project.subdomain ?? '—'}</Trunc>
      </Table.Cell>
      <Table.Cell><Trunc>{sourceLabel(project, t)}</Trunc></Table.Cell>
      <Table.Cell><Trunc mono>{project.productionBranch ?? '—'}</Trunc></Table.Cell>
      <Table.Cell>
        {latest ? <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">{latest.isSkipped ? <ToneBadge value="skipped" /> : <ToneBadge value={latest.latestStage?.status} />}</span>
          <span className="min-w-0 truncate text-xs"><IsoDate value={latest.createdOn} /></span>
        </div> : <span className="text-kumo-subtle">{t('cmp_noDeploymentsShort')}</span>}
      </Table.Cell>
      <Table.Cell><IsoDate value={project.createdOn} /></Table.Cell>
      <Table.Cell className="text-right">
        <RowActions label={t('cmp_projectActions', { name: project.name })} actions={[
          { label: t('cmp_tabDeployments'), icon: RocketLaunchIcon, onSelect: () => onOpen(project.name, 'deployments') },
          { label: t('cmp_customDomains'), icon: GlobeIcon, onSelect: () => onOpen(project.name, 'domains') },
          { label: t('cmp_tabSettings'), icon: GearSixIcon, onSelect: () => onOpen(project.name, 'settings') },
          site ? { label: t('cmp_visitSite'), icon: ArrowSquareOutIcon, onSelect: () => { window.open(site, '_blank', 'noopener'); } } : null,
          canWrite && { label: t('cmp_deleteProject'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDeleting(project.name) },
        ]} />
      </Table.Cell>
    </Table.Row>;
  };
  return <>
    <Panel>
      <Toolbar end={<Button size="sm" icon={ArrowsClockwiseIcon} loading={projects.isFetching} onClick={() => void projects.refetch()}>{t('refresh')}</Button>}>
        <SearchField value={query} onChange={onQuery} placeholder={t('cmp_filterProjects')} />
        {projects.isSuccess && (info?.totalPages ?? 1) > 1 && <span className="text-xs text-kumo-subtle">{t('cmp_filterPageHint')}</span>}
      </Toolbar>
      {projects.isPending ? <SkeletonRows rows={PAGES_PAGE_SIZE} columns={5} />
        : projects.isError ? <PanelError error={projects.error} retry={() => void projects.refetch()} />
          : !all.length && page === 1 ? <EmptyState primary icon={BrowsersIcon} title={t('cmp_noProjects')} description={t('cmp_noProjectsHint')}
            action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={onCreate}>{t('cmp_createProject')}</Button>} />
            : <DataTable label={t('nav_pages')} columns={columns} minWidth="60rem" empty={list.length ? undefined : t('cmp_noMatches')}>
              {list.map(row)}
            </DataTable>}
      {projects.isSuccess && <PageFooter page={page} perPage={PAGES_PAGE_SIZE} totalCount={total} onPage={setPage} />}
    </Panel>
    {creating && <CreateProjectDialog accountId={accountId} onClose={onCloseCreate}
      onCreated={(name) => { onCloseCreate(); onOpen(name, 'deployments'); }} />}
    {deleting && <DeleteProjectDialog accountId={accountId} name={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

const VIEWS: PagesView[] = ['deployments', 'domains', 'settings'];

export function PagesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const canWrite = useCanWriteCompute();
  const [creating, setCreating] = useState(false);
  const go = (next: { account?: string; item?: string; view?: string; q?: string }, replace = false) =>
    void navigate({ to: '/pages', search: next, replace });
  const view: PagesView = VIEWS.includes(search.view as PagesView) ? (search.view as PagesView) : 'deployments';
  return <AccountPage title={t('nav_pages')} description={t('pagesPageDescription')} account={search.account}
    onAccount={(account) => go({ account }, true)}
    actions={() => canWrite && !search.item
      ? <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('cmp_createProject')}</Button> : null}>
    {(accountId) => search.item
      ? <PagesDetail key={accountId + ':' + search.item} accountId={accountId} name={search.item} view={view}
        onView={(next) => go({ account: search.account, item: search.item, view: next === 'deployments' ? undefined : next }, true)}
        onDeleted={() => go({ account: search.account })} />
      : <ProjectsList key={accountId} accountId={accountId} query={search.q ?? ''}
        onQuery={(q) => go({ account: search.account, q: q || undefined }, true)}
        onOpen={(item, next) => go({ account: search.account, item, view: next && next !== 'deployments' ? next : undefined })}
        creating={creating} onCreate={() => setCreating(true)} onCloseCreate={() => setCreating(false)} />}
  </AccountPage>;
}
