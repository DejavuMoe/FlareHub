import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowLeftIcon, ArrowSquareOutIcon, ArrowsClockwiseIcon, CopyIcon, FileCodeIcon, PencilSimpleIcon, RocketLaunchIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeViewer, DetailHeader, Trunc, useCanWriteCompute } from '../../components/compute-ui';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows, TypedConfirm } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  computeApi, computeKeys, invalidateWorker, type ComputeWorker, type WorkerContent, type WorkerDeployment, type WorkerVersion,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { WorkerSettingsTab } from './worker-settings';
import { WorkerLogs } from './worker-logs';
import { WorkerTriggersTab } from './worker-triggers';
import { DataTable } from '../../components/data-table';

export type WorkerView = 'overview' | 'settings' | 'triggers' | 'code' | 'logs';

const shortId = (id: string) => id.slice(0, 8);

function copyText(text: string, done: string) {
  void navigator.clipboard.writeText(text).then(() => notify.success(done), () => undefined);
}

// =======================================================================================
// Overview: details, active deployment, versions, deployment history
// =======================================================================================

function DeployVersionDialog({ accountId, name, version, onClose }: {
  accountId: string;
  name: string;
  version: WorkerVersion;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [message, setMessage] = useState('');
  const deploy = useMutation({
    mutationFn: () => computeApi.deployVersion(accountId, name, { versionId: version.id, message: message.trim() || undefined }),
    onSuccess: () => {
      void invalidateWorker(accountId, name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      notify.success(t('cmp_versionDeployed', { version: version.number ?? shortId(version.id) }));
      onClose();
    },
  });
  return <Modal title={t('cmp_deployVersionTitle', { version: version.number ?? shortId(version.id) })} busy={deploy.isPending} onClose={onClose}
    description={t('cmp_deployVersionDescription')}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); deploy.mutate(); }}>
      <DetailList items={[
        [t('cmp_versionId'), <span className="fh-mono">{version.id}</span>],
        [t('created'), <IsoDate value={version.createdOn} />],
        [t('cmp_author'), version.authorEmail ?? '—'],
        version.message ? [t('cmp_message'), version.message] : null,
      ]} />
      <Input label={t('cmp_deploymentMessage')} value={message} maxLength={1000} placeholder={t('cmp_deploymentMessagePlaceholder')}
        onChange={(event) => setMessage(event.target.value)} description={t('cmp_deploymentMessageHelp')} />
      <ErrorNotice error={deploy.error} />
      <FormActions submit={t('cmp_deploy')} onClose={onClose} busy={deploy.isPending} />
    </form>
  </Modal>;
}

function trafficOf(deployment: WorkerDeployment | undefined, versionId: string) {
  return deployment?.versions.find((v) => v.versionId === versionId)?.percentage ?? 0;
}

function WorkerOverview({ accountId, name, script }: { accountId: string; name: string; script: ComputeWorker | undefined }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [deploying, setDeploying] = useState<WorkerVersion | null>(null);
  const deployments = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'deployments'),
    queryFn: ({ signal }) => computeApi.workerDeployments(accountId, name, signal),
  });
  const versions = useInfiniteQuery({
    queryKey: computeKeys.worker(accountId, name, 'versions'),
    queryFn: ({ pageParam, signal }) => computeApi.versions(accountId, name, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
  });
  const versionList = useMemo(() => versions.data?.pages.flatMap((page) => page.versions) ?? [], [versions.data]);
  const numbers = useMemo(() => new Map(versionList.map((v) => [v.id, v.number])), [versionList]);
  const active = deployments.data?.deployments[0];
  const label = (id: string) => (numbers.get(id) != null ? `#${numbers.get(id)}` : shortId(id));

  const versionColumns = [
    { header: t('cmp_version'), width: '9rem' },
    { header: t('created'), width: '11.5rem' },
    { header: t('cmp_author'), width: '13rem' },
    { header: t('source'), width: '7.5rem' },
    { header: t('cmp_message') },
    { header: t('cmp_traffic'), width: '6.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const deploymentColumns = [
    { header: t('created'), width: '11.5rem' },
    { header: t('cmp_versions'), width: '12rem' },
    { header: t('cmp_author'), width: '13rem' },
    { header: t('source'), width: '7.5rem' },
    { header: t('cmp_message') },
  ];

  return <div className="grid gap-4">
    <div className="grid gap-4 xl:grid-cols-2">
      <Panel title={t('cmp_details')}>
        <div className="p-4">
          {!script ? <SkeletonBlock className="h-40" /> : <DetailList items={[
            [t('name'), <span className="fh-mono">{script.id}</span>],
            [t('created'), <IsoDate value={script.createdOn} />],
            [t('cmp_lastModified'), <IsoDate value={script.modifiedOn} />],
            [t('cmp_handlers'), script.handlers.length ? <span className="flex flex-wrap gap-1">{script.handlers.map((h) => <Badge key={h} variant="outline">{h}</Badge>)}</span> : '—'],
            [t('cmp_usageModel'), script.usageModel ? t('cmp_usage_' + script.usageModel, { defaultValue: script.usageModel }) : '—'],
            [t('cmp_compatDate'), <span className="fh-mono">{script.compatibilityDate ?? '—'}</span>],
            script.lastDeployedFrom ? [t('cmp_deployedFrom'), script.lastDeployedFrom] : null,
            script.placementMode ? [t('cmp_placement'), script.placementMode] : null,
          ]} />}
        </div>
      </Panel>
      <Panel title={t('cmp_activeDeployment')} description={t('cmp_activeDeploymentHelp')}
        actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={deployments.isFetching || versions.isFetching}
          onClick={() => { void deployments.refetch(); void versions.refetch(); }}>{t('refresh')}</Button>}>
        <div className="p-4">
          {deployments.isPending ? <SkeletonBlock className="h-40" />
            : deployments.isError ? <ErrorNotice error={deployments.error} retry={() => void deployments.refetch()} />
              : !active ? <p className="text-sm text-kumo-subtle">{t('cmp_noDeployments')}</p>
                : <DetailList items={[
                  [t('cmp_versions'), <span className="flex flex-wrap gap-1.5">{active.versions.map((v) => <Badge key={v.versionId} variant="info">
                    <span className="tabular">{label(v.versionId)} · {v.percentage}%</span></Badge>)}</span>],
                  [t('cmp_deployedAt'), <IsoDate value={active.createdOn} />],
                  [t('cmp_author'), active.authorEmail ?? '—'],
                  [t('source'), active.source ?? '—'],
                  active.message ? [t('cmp_message'), active.message] : null,
                ]} />}
        </div>
      </Panel>
    </div>

    <Panel title={t('cmp_versionHistory')} description={t('cmp_versionHistoryHelp')}>
      {versions.isPending ? <SkeletonRows rows={4} columns={6} />
        : versions.isError ? <PanelError error={versions.error} retry={() => void versions.refetch()} />
          : <DataTable label={t('cmp_versionHistory')} columns={versionColumns} minWidth="56rem"
            empty={versionList.length ? undefined : t('cmp_noVersions')}>
            {versionList.map((version) => {
              const traffic = trafficOf(active, version.id);
              return <Table.Row key={version.id}>
                <Table.Cell>
                  <span className="tabular font-medium">{version.number != null ? `#${version.number}` : '—'}</span>
                  <span className="fh-mono ml-2 text-kumo-subtle" title={version.id}>{shortId(version.id)}</span>
                </Table.Cell>
                <Table.Cell><IsoDate value={version.createdOn} /></Table.Cell>
                <Table.Cell><Trunc>{version.authorEmail ?? '—'}</Trunc></Table.Cell>
                <Table.Cell><Trunc>{version.source ?? '—'}</Trunc></Table.Cell>
                <Table.Cell><Trunc title={version.message ?? undefined}>{version.message ?? <span className="text-kumo-subtle">—</span>}</Trunc></Table.Cell>
                <Table.Cell>{traffic > 0 ? <Badge variant="success"><span className="tabular">{traffic}%</span></Badge> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={[
                    canWrite && traffic < 100 && { label: t('cmp_deployThisVersion'), icon: RocketLaunchIcon, onSelect: () => setDeploying(version) },
                    { label: t('cmp_copyVersionId'), icon: CopyIcon, onSelect: () => copyText(version.id, t('cmp_copied')) },
                  ]} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
      {versions.hasNextPage && <div className="flex justify-center border-t border-kumo-hairline p-2.5">
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={versions.isFetchingNextPage} onClick={() => void versions.fetchNextPage()}>{t('cmp_loadMore')}</Button>
      </div>}
    </Panel>

    <Panel title={t('cmp_deploymentHistory')}>
      {deployments.isPending ? <SkeletonRows rows={3} columns={5} />
        : deployments.isError ? <PanelError error={deployments.error} retry={() => void deployments.refetch()} />
          : <DataTable label={t('cmp_deploymentHistory')} columns={deploymentColumns} minWidth="52rem"
            empty={deployments.data.deployments.length ? undefined : t('cmp_noDeployments')}>
            {deployments.data.deployments.map((deployment) => <Table.Row key={deployment.id}>
              <Table.Cell><IsoDate value={deployment.createdOn} /></Table.Cell>
              <Table.Cell>
                <Trunc title={deployment.versions.map((v) => `${v.versionId} ${v.percentage}%`).join(', ')}>
                  <span className="tabular">{deployment.versions.map((v) => `${label(v.versionId)} ${v.percentage}%`).join(' · ')}</span>
                </Trunc>
              </Table.Cell>
              <Table.Cell><Trunc>{deployment.authorEmail ?? '—'}</Trunc></Table.Cell>
              <Table.Cell><Trunc>{deployment.source ?? '—'}</Trunc></Table.Cell>
              <Table.Cell><Trunc title={deployment.message ?? undefined}>{deployment.message ?? deployment.triggeredBy ?? <span className="text-kumo-subtle">—</span>}</Trunc></Table.Cell>
            </Table.Row>)}
          </DataTable>}
    </Panel>
    {deploying && <DeployVersionDialog accountId={accountId} name={name} version={deploying} onClose={() => setDeploying(null)} />}
  </div>;
}

// =======================================================================================
// Code
// =======================================================================================

function EditCodeDialog({ accountId, name, content, initialModule, onClose }: {
  accountId: string;
  name: string;
  content: WorkerContent;
  initialModule: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(content.modules.map((module) => [module.name, module.content ?? ''])));
  const [current, setCurrent] = useState(initialModule);
  const dirty = content.modules.some((module) => (module.content ?? '') !== drafts[module.name]);
  const save = useMutation({
    mutationFn: () => computeApi.putContent(accountId, name, {
      format: content.format ?? 'modules',
      mainModule: content.mainModule ?? content.modules[0]!.name,
      modules: content.modules.map((module) => ({ name: module.name, contentType: module.contentType, content: drafts[module.name] ?? '' })),
    }),
    onSuccess: () => {
      void invalidateWorker(accountId, name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      notify.success(t('cmp_codeDeployed', { name }));
      onClose();
    },
  });
  return <Modal title={t('cmp_editCodeTitle', { name })} description={t('cmp_editCodeDescription')} size="full" busy={save.isPending} onClose={onClose} dirty={dirty}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty) save.mutate(); }}>
      {content.modules.length > 1 && <div className="w-72 max-w-full">
        <Select label={t('cmp_module')} value={current} onChange={setCurrent}
          options={content.modules.map((module) => ({ value: module.name, label: module.name + (module.name === content.mainModule ? ` (${t('cmp_mainModule')})` : '') }))} />
      </div>}
      <InputArea aria-label={t('cmp_module')} className="fh-mono min-h-[28rem] w-full text-xs leading-5" spellCheck={false} rows={24}
        value={drafts[current] ?? ''} onChange={(event) => setDrafts({ ...drafts, [current]: event.target.value })} />
      <ErrorNotice error={save.error} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-kumo-subtle">{dirty ? t('cmp_unsavedChanges') : t('cmp_noChanges')}</span>
        <div className="flex gap-2">
          <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" icon={RocketLaunchIcon} loading={save.isPending} disabled={!dirty}>{t('cmp_saveAndDeploy')}</Button>
        </div>
      </div>
    </form>
  </Modal>;
}

function WorkerCode({ accountId, name }: { accountId: string; name: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const content = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'content'),
    queryFn: ({ signal }) => computeApi.content(accountId, name, signal),
  });
  const data = content.data;
  const module = data?.modules.find((m) => m.name === (selected ?? data.mainModule)) ?? data?.modules[0];
  return <Panel title={t('cmp_code')} description={t('cmp_codeHelp')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={content.isFetching} onClick={() => void content.refetch()}>{t('refresh')}</Button>
      {canWrite && data?.editable && <Button size="sm" variant="primary" icon={PencilSimpleIcon} onClick={() => setEditing(true)}>{t('cmp_editCode')}</Button>}
    </>}>
    <div className="grid gap-3 p-4">
      {content.isPending ? <SkeletonBlock className="h-96" />
        : content.isError ? <ErrorNotice error={content.error} retry={() => void content.refetch()} />
          : data?.truncated ? <Banner variant="alert" size="sm" description={t('cmp_codeTooLarge', { size: formatBytes(data.limitBytes, i18n.resolvedLanguage) })} />
            : data && <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{data.format === 'service-worker' ? t('cmp_formatServiceWorker') : t('cmp_formatModules')}</Badge>
                {data.modules.length > 1 && <div className="w-72 max-w-full">
                  <Select aria-label={t('cmp_module')} size="sm" className="w-full" value={module?.name ?? ''} onChange={setSelected}
                    options={data.modules.map((m) => ({ value: m.name, label: m.name + (m.name === data.mainModule ? ` (${t('cmp_mainModule')})` : '') }))} />
                </div>}
                {!data.editable && canWrite && <span className="text-xs text-kumo-subtle">{t('cmp_codeNotEditable')}</span>}
              </div>
              {!module ? <p className="text-sm text-kumo-subtle">{t('cmp_noModules')}</p>
                : module.content === null ? <EmptyState compact icon={FileCodeIcon} title={t('cmp_binaryModule')}
                  description={t('cmp_binaryModuleHint', { type: module.contentType, size: formatBytes(module.size, i18n.resolvedLanguage) })} />
                  : <CodeViewer name={module.name} content={module.content} size={module.size} />}
            </>}
    </div>
    {editing && data && <EditCodeDialog accountId={accountId} name={name} content={data} initialModule={module?.name ?? data.modules[0]!.name}
      onClose={() => setEditing(false)} />}
  </Panel>;
}

export function DeleteWorkerDialog({ accountId, name, onClose, onDeleted }: {
  accountId: string;
  name: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => computeApi.deleteWorker(accountId, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      queryClient.removeQueries({ queryKey: computeKeys.worker(accountId, name) });
      notify.success(t('cmp_workerDeleted', { name }));
      onDeleted();
    },
  });
  return <TypedConfirm title={t('cmp_deleteWorkerTitle', { name })} description={t('cmp_deleteWorkerDescription')} name={name}
    action={t('cmp_deleteWorker')} busy={remove.isPending} error={remove.error} onClose={onClose} onConfirm={() => remove.mutate()} />;
}

// =======================================================================================
// Detail shell
// =======================================================================================

export function WorkerDetail({ accountId, name, view, onView, onDeleted }: {
  accountId: string;
  name: string;
  view: WorkerView;
  onView: (view: WorkerView) => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [deleting, setDeleting] = useState(false);
  const workers = useQuery({ queryKey: computeKeys.workers(accountId), queryFn: ({ signal }) => computeApi.workers(accountId, signal) });
  const accountSubdomain = useQuery({
    queryKey: computeKeys.workersSubdomain(accountId),
    queryFn: ({ signal }) => computeApi.workersSubdomain(accountId, signal),
    staleTime: 5 * 60_000,
  });
  const subdomain = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'subdomain'),
    queryFn: ({ signal }) => computeApi.subdomain(accountId, name, signal),
  });
  const script = workers.data?.scripts.find((s) => s.id === name);
  const url = subdomain.data?.enabled && accountSubdomain.data?.subdomain ? `https://${name}.${accountSubdomain.data.subdomain}.workers.dev` : null;
  const back = <Link to="/workers" search={{ account: accountId }} className="fh-back-link"><ArrowLeftIcon size={13} aria-hidden />{t('cmp_allWorkers')}</Link>;

  if (workers.isSuccess && !script) {
    return <div className="grid gap-4">
      {back}
      <div className="panel"><EmptyState icon={FileCodeIcon} title={t('cmp_workerNotFound', { name })} description={t('cmp_workerNotFoundHint')} /></div>
    </div>;
  }

  return <div className="grid gap-4">
    <DetailHeader back={back} title={name}
      meta={script?.hasAssets ? <Badge variant="info">{t('cmp_staticAssets')}</Badge> : undefined}
      actions={<>
        {url && <LinkButton href={url} external size="sm" icon={ArrowSquareOutIcon}>{t('cmp_visit')}</LinkButton>}
        {canWrite && <RowActions label={t('cmp_workerActions', { name })} actions={[
          { label: t('cmp_deleteWorker'), icon: TrashIcon, danger: true, onSelect: () => setDeleting(true) },
        ]} />}
      </>} />
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as WorkerView)} tabs={[
      { value: 'overview', label: t('cmp_tabOverview') },
      { value: 'settings', label: t('cmp_tabSettings') },
      { value: 'triggers', label: t('cmp_tabTriggers') },
      { value: 'code', label: t('cmp_tabCode') },
      { value: 'logs', label: t('cmp_tabLogs') },
    ]} />
    {workers.isError && <ErrorNotice error={workers.error} retry={() => void workers.refetch()} />}
    {view === 'overview' && <WorkerOverview accountId={accountId} name={name} script={script} />}
    {view === 'settings' && <WorkerSettingsTab accountId={accountId} name={name} workers={workers.data?.scripts ?? []} />}
    {view === 'triggers' && <WorkerTriggersTab accountId={accountId} name={name} script={script} workers={workers.data?.scripts ?? []}
      accountSubdomain={accountSubdomain.data?.subdomain ?? null} />}
    {view === 'code' && <WorkerCode accountId={accountId} name={name} />}
    {view === 'logs' && <WorkerLogs accountId={accountId} name={name} url={url} />}
    {deleting && <DeleteWorkerDialog accountId={accountId} name={name} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
  </div>;
}
