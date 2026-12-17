import { FORMATS } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowsClockwiseIcon, CodeIcon, GearSixIcon, LightningIcon, PlusIcon, RocketLaunchIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc, useCanWriteCompute } from '../components/compute-ui';
import { EmptyState, Panel, PanelError, RowActions, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../components/ui';
import { computeApi, computeKeys, type ComputeWorker } from '../lib/api-compute';
import { queryClient } from '../lib/api';
import { notify } from '../lib/toast';
import { DeleteWorkerDialog, WorkerDetail, type WorkerView } from './compute/worker-detail';
import { DurableObjectsView } from './compute/durable-objects';
import { WorkersSubdomainButton } from './compute/workers-subdomain';
import { DataTable } from '../components/data-table';
import { sortRows, useUrlSort } from '../lib/table-sort';

const route = getRouteApi('/_app/workers');

const STARTER = `export default {
  async fetch(request, env, ctx) {
    return new Response('Hello World!');
  },
};`;


// =======================================================================================
// Create / delete
// =======================================================================================

function CreateWorkerDialog({ accountId, subdomain, onClose, onCreated }: {
  accountId: string;
  subdomain: string | null;
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const { t } = useTranslation();
  const today = new Date().toISOString().slice(0, 10);
  const [name, setName] = useState('');
  const [date, setDate] = useState(today);
  const [workersDev, setWorkersDev] = useState(true);
  const trimmed = name.trim();
  const invalidName = trimmed !== '' && (!FORMATS.workerName.test(trimmed) || trimmed.length > 63);
  const create = useMutation({
    mutationFn: () => computeApi.createWorker(accountId, { name: trimmed, compatibilityDate: date || undefined, enableWorkersDev: workersDev }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      notify.success(t('cmp_workerCreated', { name: result.script.id }));
      if (result.workersDevError) notify.warning(t('cmp_workersDevEnableFailed'), result.workersDevError);
      onCreated(result.script.id);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!trimmed || invalidName) return;
    create.mutate();
  };
  return <Modal title={t('cmp_createWorker')} description={t('cmp_createWorkerDescription')} size="xl" busy={create.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit}>
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="grid content-start gap-4">
          <Input label={t('cmp_workerName')} value={name} autoFocus required maxLength={63} spellCheck={false} autoComplete="off"
            placeholder="my-worker" onChange={(event) => setName(event.target.value.toLowerCase())}
            description={t('cmp_workerNameHelp')} error={invalidName ? t('cmp_workerNameInvalid') : undefined} />
          <Input type="date" label={t('cmp_compatDate')} value={date} max={today} onChange={(event) => setDate(event.target.value)}
            description={t('cmp_compatDateHelp')} />
          <Checkbox label={t('cmp_enableWorkersDev')} checked={workersDev} onCheckedChange={(checked) => setWorkersDev(Boolean(checked))} />
          <p className="-mt-2 text-xs text-kumo-subtle">
            {subdomain ? t('cmp_workersDevUrlPreview', { url: `https://${trimmed || 'my-worker'}.${subdomain}.workers.dev` }) : t('cmp_noAccountSubdomain')}
          </p>
        </div>
        <div className="grid content-start gap-1.5">
          <span className="text-sm font-medium">{t('cmp_starterCode')}</span>
          <pre className="code-block m-0 min-h-40 overflow-auto p-3 text-xs leading-5">{STARTER}</pre>
          <span className="text-xs text-kumo-subtle">{t('cmp_starterCodeHelp')}</span>
        </div>
      </div>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('cmp_createAndDeploy')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// List
// =======================================================================================

function WorkersList({ accountId, query, onQuery, onOpen, creating, onCreate, onCloseCreate }: {
  accountId: string;
  query: string;
  onQuery: (q: string) => void;
  onOpen: (name: string, view?: WorkerView) => void;
  creating: boolean;
  onCreate: () => void;
  onCloseCreate: () => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [sort, toggleSort] = useUrlSort();
  const [deleting, setDeleting] = useState<string | null>(null);
  const workers = useQuery({ queryKey: computeKeys.workers(accountId), queryFn: ({ signal }) => computeApi.workers(accountId, signal) });
  const subdomain = useQuery({
    queryKey: computeKeys.workersSubdomain(accountId),
    queryFn: ({ signal }) => computeApi.workersSubdomain(accountId, signal),
    staleTime: 5 * 60_000,
  });
  const needle = query.trim().toLowerCase();
  const all = workers.data?.scripts ?? [];
  const list = sortRows(all.filter((script) => !needle || script.id.toLowerCase().includes(needle)), sort, {
    name: (script) => script.id,
    routes: (script) => script.routes?.length ?? null,
    compat: (script) => script.compatibilityDate,
    modified: (script) => (script.modifiedOn ? Date.parse(script.modifiedOn) : null),
  }, i18n.resolvedLanguage);
  const columns = [
    { header: t('name'), sortKey: 'name' },
    { header: t('cmp_handlers'), width: '13rem' },
    { header: t('cmp_routes'), width: '6rem', sortKey: 'routes' },
    { header: t('cmp_compatDate'), width: '9.5rem', sortKey: 'compat' },
    { header: t('cmp_lastModified'), width: '11.5rem', sortKey: 'modified' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  const row = (script: ComputeWorker) => <Table.Row key={script.id} data-clickable="" onClick={() => onOpen(script.id)}>
    <Table.Cell>
      <div className="flex min-w-0 items-center gap-2">
        <button type="button" className="min-w-0 cursor-pointer truncate text-left font-medium text-kumo-link hover:underline" title={script.id}
          onClick={(event) => { event.stopPropagation(); onOpen(script.id); }}>{script.id}</button>
        {script.hasAssets && <Badge variant="info" className="shrink-0">{t('cmp_staticAssets')}</Badge>}
      </div>
    </Table.Cell>
    <Table.Cell>
      <div className="flex min-w-0 gap-1 overflow-hidden" title={script.handlers.join(', ')}>
        {script.handlers.length ? script.handlers.map((handler) => <Badge key={handler} variant="outline" className="shrink-0">{handler}</Badge>)
          : <span className="text-kumo-subtle">—</span>}
      </div>
    </Table.Cell>
    <Table.Cell className="tabular">{script.routes ? script.routes.length : '—'}</Table.Cell>
    <Table.Cell><Trunc mono>{script.compatibilityDate ?? '—'}</Trunc></Table.Cell>
    <Table.Cell><IsoDate value={script.modifiedOn} /></Table.Cell>
    <Table.Cell className="text-right">
      <RowActions label={t('cmp_workerActions', { name: script.id })} actions={[
        { label: t('cmp_tabOverview'), icon: RocketLaunchIcon, onSelect: () => onOpen(script.id, 'overview') },
        { label: t('cmp_tabSettings'), icon: GearSixIcon, onSelect: () => onOpen(script.id, 'settings') },
        { label: t('cmp_tabTriggers'), icon: LightningIcon, onSelect: () => onOpen(script.id, 'triggers') },
        { label: t('cmp_tabCode'), icon: CodeIcon, onSelect: () => onOpen(script.id, 'code') },
        canWrite && { label: t('cmp_deleteWorker'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDeleting(script.id) },
      ]} />
    </Table.Cell>
  </Table.Row>;

  return <>
    <Panel>
      <Toolbar end={<>
        <WorkersSubdomainButton accountId={accountId} subdomain={subdomain.data?.subdomain ?? null} loaded={subdomain.isSuccess} />
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={workers.isFetching} onClick={() => void workers.refetch()}>{t('refresh')}</Button>
      </>}>
        <SearchField value={query} onChange={onQuery} placeholder={t('cmp_searchWorkers')} />
        {workers.isSuccess && <span className="tabular text-xs text-kumo-subtle">{t('cmp_countOf', { shown: list.length, total: all.length })}</span>}
      </Toolbar>
      {workers.isPending ? <SkeletonRows rows={6} columns={5} />
        : workers.isError ? <PanelError error={workers.error} retry={() => void workers.refetch()} />
          : !all.length ? <EmptyState primary icon={RocketLaunchIcon} title={t('cmp_noWorkers')} description={t('cmp_noWorkersHint')}
            action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={onCreate}>{t('cmp_createWorker')}</Button>} />
            : <DataTable label={t('nav_workers')} columns={columns} sort={sort} onSort={toggleSort} empty={list.length ? undefined : t('cmp_noMatches')}>
              {list.map(row)}
            </DataTable>}
    </Panel>
    {creating && <CreateWorkerDialog accountId={accountId} subdomain={subdomain.data?.subdomain ?? null} onClose={onCloseCreate}
      onCreated={(name) => { onCloseCreate(); onOpen(name, 'overview'); }} />}
    {deleting && <DeleteWorkerDialog accountId={accountId} name={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

const VIEWS: WorkerView[] = ['overview', 'versions', 'analytics', 'settings', 'triggers', 'code', 'logs'];

export function WorkersPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  const go = (next: { account?: string; item?: string; view?: string; q?: string; sort?: string }, replace = false) =>
    void navigate({ to: '/workers', search: next, replace });
  const view: WorkerView = VIEWS.includes(search.view as WorkerView) ? (search.view as WorkerView) : 'overview';
  const listView = search.view === 'durable-objects' ? 'durable-objects' : 'workers';

  return <AccountPage title={t('nav_workers')} description={t('workersPageDescription')} account={search.account} needs={['platform:write']}
    actions={(_, canWrite) => canWrite && !search.item && listView === 'workers'
      ? <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('cmp_createWorker')}</Button> : null}>
    {(accountId) => search.item
      ? <WorkerDetail key={accountId + ':' + search.item} accountId={accountId} name={search.item} view={view}
        onView={(next) => go({ account: search.account, item: search.item, view: next }, true)}
        onDeleted={() => go({ account: search.account })} />
      : <div className="grid gap-4">
        {/* Account-wide Workers views: the scripts, and the Durable Object namespaces their classes run in. */}
        <Tabs variant="underline" value={listView} onValueChange={(next) => go({ account: search.account, view: next === 'durable-objects' ? next : undefined }, true)} tabs={[
          { value: 'workers', label: t('nav_workers') },
          { value: 'durable-objects', label: t('do_tab') },
        ]} />
        {listView === 'durable-objects'
          ? <DurableObjectsView key={accountId} accountId={accountId} />
          : <WorkersList key={accountId} accountId={accountId} query={search.q ?? ''}
            onQuery={(q) => go({ account: search.account, q: q || undefined, sort: search.sort }, true)}
            onOpen={(item, next) => go({ account: search.account, item, view: next && next !== 'overview' ? next : undefined })}
            creating={creating} onCreate={() => setCreating(true)} onCloseCreate={() => setCreating(false)} />}
      </div>}
  </AccountPage>;
}
