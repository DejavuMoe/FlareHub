import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowLeftIcon, ArrowSquareOutIcon, ArrowsClockwiseIcon, FileCodeIcon, GitBranchIcon, PencilSimpleIcon, RocketLaunchIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeViewer, DetailHeader, useCanWriteCompute } from '../../components/compute-ui';
import { DetailList, EmptyState, Panel, RowActions, SkeletonBlock, TypedConfirm } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, Modal, Select } from '../../components/ui';
import { formatBytes } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  computeApi, computeKeys, invalidateWorker, type ComputeWorker, type WorkerContent,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { WorkerSettingsTab } from './worker-settings';
import { WorkerLogs } from './worker-logs';
import { WorkerTriggersTab } from './worker-triggers';
import { WorkerAnalyticsTab } from './worker-analytics';
import { byAge, SplitBar, useReleases, versionColor, WorkerVersionsTab } from './worker-versions';

export type WorkerView = 'overview' | 'versions' | 'analytics' | 'settings' | 'triggers' | 'code' | 'logs';

// =======================================================================================
// Overview: details and the active deployment (versions, rollouts and history live in the Versions tab)
// =======================================================================================

function WorkerOverview({ accountId, name, script, onView }: {
  accountId: string;
  name: string;
  script: ComputeWorker | undefined;
  onView: (view: WorkerView) => void;
}) {
  const { t } = useTranslation();
  const { deployments, versions, versionList, active, numberOf, label } = useReleases(accountId, name);
  const messageOf = (id: string) => versionList.find((v) => v.id === id)?.message ?? null;

  return <div className="grid gap-4 xl:grid-cols-2">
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
      actions={<Button size="sm" icon={GitBranchIcon} onClick={() => onView('versions')}>{t('wv_manageVersions')}</Button>}>
      <div className="grid gap-4 p-4">
        {deployments.isPending || versions.isPending ? <SkeletonBlock className="h-40" />
          : deployments.isError ? <ErrorNotice error={deployments.error} retry={() => void deployments.refetch()} />
            : !active ? <p className="text-sm text-kumo-subtle">{t('cmp_noDeployments')}</p>
              : <>
                <SplitBar split={byAge(active.versions, numberOf)} label={label} colorOf={versionColor(active, numberOf)} describe={messageOf} />
                <DetailList items={[
                  [t('cmp_deployedAt'), <IsoDate value={active.createdOn} />],
                  [t('cmp_author'), active.authorEmail ?? '—'],
                  [t('source'), active.source ?? '—'],
                  active.message ? [t('cmp_message'), active.message] : null,
                ]} />
              </>}
      </div>
    </Panel>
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
      { value: 'versions', label: t('wv_tabVersions') },
      { value: 'analytics', label: t('wa_tab') },
      { value: 'settings', label: t('cmp_tabSettings') },
      { value: 'triggers', label: t('cmp_tabTriggers') },
      { value: 'code', label: t('cmp_tabCode') },
      { value: 'logs', label: t('cmp_tabLogs') },
    ]} />
    {workers.isError && <ErrorNotice error={workers.error} retry={() => void workers.refetch()} />}
    {view === 'overview' && <WorkerOverview accountId={accountId} name={name} script={script} onView={onView} />}
    {view === 'versions' && <WorkerVersionsTab accountId={accountId} name={name} onView={onView} />}
    {view === 'analytics' && <WorkerAnalyticsTab accountId={accountId} name={name} onView={onView} />}
    {view === 'settings' && <WorkerSettingsTab accountId={accountId} name={name} workers={workers.data?.scripts ?? []} />}
    {view === 'triggers' && <WorkerTriggersTab accountId={accountId} name={name} script={script} workers={workers.data?.scripts ?? []}
      accountSubdomain={accountSubdomain.data?.subdomain ?? null} />}
    {view === 'code' && <WorkerCode accountId={accountId} name={name} />}
    {view === 'logs' && <WorkerLogs accountId={accountId} name={name} url={url} />}
    {deleting && <DeleteWorkerDialog accountId={accountId} name={name} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
  </div>;
}
