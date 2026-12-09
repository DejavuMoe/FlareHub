import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, EyeIcon, GearSixIcon, LockKeyIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlayIcon,
  PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useCallback, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AccountPicker, IsoDate, ToneBadge } from '../components/platform-ui';
import { Confirm, DataTable, ErrorNotice, FormActions, Loading, Modal, PageHeading, Select } from '../components/ui';
import { CopyButton, JsonView, Panel, SuccessNote, formatBytes, formatValue } from '../components/workbench-ui';
import {
  D1_READ_ONLY_LEADS, accountsQuery, devPlatformApi, hasCapability, queryClient, zonesQuery,
  type KvPutInput, type PagesProject, type SafeBinding, type WorkerScript,
} from '../lib/api';
import { DEV_TABS, type DevTab } from '../lib/navigation';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/dev');

const devKey = (accountId: string, ...rest: unknown[]) => ['dev', accountId, ...rest] as const;

function PanelError({ error, retry }: { error: unknown; retry?: () => void }) {
  return <div className="p-3 sm:p-4"><ErrorNotice error={error} retry={retry} /></div>;
}

// =======================================================================================
// Workers
// =======================================================================================

function BindingDetail({ binding }: { binding: SafeBinding }) {
  const { t } = useTranslation();
  if (binding.redacted) {
    return <span className="inline-flex items-center gap-1 text-xs text-kumo-subtle"><LockKeyIcon size={13} aria-hidden />{t('redactedSecret')}</span>;
  }
  const { name: _name, type: _type, ...rest } = binding;
  const text = Object.entries(rest).map(([key, value]) => `${key}=${formatValue(value)}`).join(' · ');
  return <code className="text-xs break-all">{text || '—'}</code>;
}

function WorkerSettingsDialog({ accountId, script, onClose }: { accountId: string; script: WorkerScript; onClose: () => void }) {
  const { t } = useTranslation();
  const settings = useQuery({
    queryKey: devKey(accountId, 'workers', script.id, 'settings'),
    queryFn: ({ signal }) => devPlatformApi.workerSettings(accountId, script.id, signal),
  });
  const data = settings.data;
  return <Modal title={t('workerSettingsTitle', { name: script.id })} wide onClose={onClose}>
    {settings.isPending ? <Loading /> : settings.isError ? <ErrorNotice error={settings.error} retry={() => void settings.refetch()} />
      : data && <div className="grid gap-4">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-kumo-subtle">{t('compatibilityDate')}</dt><dd>{data.compatibilityDate ?? '—'}</dd>
          <dt className="text-kumo-subtle">{t('compatibilityFlags')}</dt>
          <dd className="flex flex-wrap gap-1">{data.compatibilityFlags.length
            ? data.compatibilityFlags.map((flag) => <Badge key={flag} variant="outline">{flag}</Badge>) : '—'}</dd>
          <dt className="text-kumo-subtle">{t('usageModel')}</dt><dd>{data.usageModel ?? '—'}</dd>
          <dt className="text-kumo-subtle">{t('logpush')}</dt><dd>{data.logpush == null ? '—' : t(data.logpush ? 'yes' : 'no')}</dd>
        </dl>
        <Banner variant="default" size="sm" description={t('bindingsRedactedNote')} />
        <div className="rounded-lg border border-kumo-line">
          <DataTable title={t('workerBindings')} headers={[t('name'), t('bindingType'), t('details')]}
            empty={data.bindings.length ? undefined : t('noWorkerBindings')}>
            {data.bindings.map((binding) => <Table.Row key={binding.type + ':' + binding.name}>
              <Table.Cell><code className="text-xs">{binding.name}</code></Table.Cell>
              <Table.Cell><Badge variant={binding.redacted ? 'warning' : 'secondary'}>{binding.type}</Badge></Table.Cell>
              <Table.Cell><BindingDetail binding={binding} /></Table.Cell>
            </Table.Row>)}
          </DataTable>
        </div>
        {(data.placement != null || data.observability != null || data.limits != null) && <details>
          <summary className="cursor-pointer text-sm font-medium">{t('advancedSettings')}</summary>
          <JsonView className="mt-2" value={{ placement: data.placement, observability: data.observability, limits: data.limits, tailConsumers: data.tailConsumers }} />
        </details>}
        <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
      </div>}
  </Modal>;
}

function ZoneRoutes({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const zones = useQuery(zonesQuery);
  const accountZones = (zones.data?.zones ?? []).filter((zone) => zone.cfAccountId === accountId);
  const [zoneId, setZoneId] = useState('');
  const routes = useQuery({
    queryKey: ['zone', zoneId, 'workers', 'routes'],
    queryFn: ({ signal }) => devPlatformApi.zoneWorkerRoutes(zoneId, signal),
    enabled: Boolean(zoneId),
  });
  const list = routes.data?.routes ?? [];
  return <Panel title={t('workerRoutes')} description={t('workerRoutesDescription')}
    actions={<div className="w-64"><Select label={t('zone')} value={zoneId} onChange={(event) => setZoneId(event.target.value)}>
      <option value="">{t('choose')}</option>
      {accountZones.map((zone) => <option key={zone.cfZoneId} value={zone.cfZoneId}>{zone.name}</option>)}
    </Select></div>}>
    {!zoneId ? <p className="p-4 text-sm text-kumo-subtle">{t('chooseZoneForRoutes')}</p>
      : routes.isPending ? <Loading /> : routes.isError ? <PanelError error={routes.error} retry={() => void routes.refetch()} />
        : <DataTable title={t('workerRoutes')} headers={[t('routePattern'), t('workerScript')]} empty={list.length ? undefined : t('noRoutes')}>
          {list.map((item) => <Table.Row key={item.id}>
            <Table.Cell><code className="text-xs break-all">{item.pattern}</code></Table.Cell>
            <Table.Cell>{item.script ? <code className="text-xs">{item.script}</code> : <span className="text-kumo-subtle">{t('routeDisabled')}</span>}</Table.Cell>
          </Table.Row>)}
        </DataTable>}
  </Panel>;
}

function WorkersPanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<WorkerScript | null>(null);
  const workers = useQuery({ queryKey: devKey(accountId, 'workers'), queryFn: ({ signal }) => devPlatformApi.workers(accountId, signal) });
  const needle = filter.trim().toLowerCase();
  const list = (workers.data?.scripts ?? []).filter((script) => !needle || script.id.toLowerCase().includes(needle));
  return <>
    <Panel title={t('workers')} description={t('workersDescription')}
      actions={<>
        <Input aria-label={t('filter')} placeholder={t('filter')} value={filter} onChange={(event) => setFilter(event.target.value)} />
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={workers.isFetching} onClick={() => void workers.refetch()}>{t('refresh')}</Button>
      </>}>
      {workers.isPending ? <Loading /> : workers.isError ? <PanelError error={workers.error} retry={() => void workers.refetch()} />
        : <DataTable title={t('workers')} headers={[t('scriptName'), t('handlers'), t('compatibilityDate'), t('usageModel'), t('modified'), t('actions')]}
          empty={list.length ? undefined : t('noWorkers')}>
          {list.map((script) => <Table.Row key={script.id}>
            <Table.Cell className="font-medium">
              <button type="button" className="text-left text-kumo-link hover:underline" onClick={() => setOpen(script)}>{script.id}</button>
              {script.hasAssets && <Badge className="ml-2" variant="info">{t('staticAssets')}</Badge>}
            </Table.Cell>
            <Table.Cell><div className="flex flex-wrap gap-1">{script.handlers.map((handler) => <Badge key={handler} variant="outline">{handler}</Badge>)}</div></Table.Cell>
            <Table.Cell>{script.compatibilityDate ?? '—'}</Table.Cell>
            <Table.Cell>{script.usageModel ?? '—'}</Table.Cell>
            <Table.Cell><IsoDate value={script.modifiedOn} /></Table.Cell>
            <Table.Cell><Button size="sm" icon={GearSixIcon} onClick={() => setOpen(script)}>{t('settings')}</Button></Table.Cell>
          </Table.Row>)}
        </DataTable>}
    </Panel>
    <ZoneRoutes accountId={accountId} />
    {open && <WorkerSettingsDialog accountId={accountId} script={open} onClose={() => setOpen(null)} />}
  </>;
}

// =======================================================================================
// Pages
// =======================================================================================

function Deployments({ accountId, project }: { accountId: string; project: PagesProject }) {
  const { t } = useTranslation();
  const deployments = useQuery({
    queryKey: devKey(accountId, 'pages', project.name, 'deployments'),
    queryFn: ({ signal }) => devPlatformApi.pagesDeployments(accountId, project.name, { perPage: 25 }, signal),
  });
  const list = deployments.data?.deployments ?? [];
  return <Panel title={t('recentDeployments', { name: project.name })}
    actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={deployments.isFetching} onClick={() => void deployments.refetch()}>{t('refresh')}</Button>}>
    {deployments.isPending ? <Loading /> : deployments.isError ? <PanelError error={deployments.error} retry={() => void deployments.refetch()} />
      : <DataTable title={t('deployments')} headers={[t('deployment'), t('environment'), t('branchCommit'), t('status'), t('created')]}
        empty={list.length ? undefined : t('noDeployments')}>
        {list.map((item) => <Table.Row key={item.id}>
          <Table.Cell>
            {item.url ? <a className="inline-flex items-center gap-1 text-kumo-link" href={item.url} target="_blank" rel="noreferrer">
              <code className="text-xs">{item.shortId ?? item.id.slice(0, 8)}</code><ArrowSquareOutIcon size={12} aria-hidden />
            </a> : <code className="text-xs">{item.shortId ?? item.id.slice(0, 8)}</code>}
          </Table.Cell>
          <Table.Cell><Badge variant={item.environment === 'production' ? 'info' : 'secondary'}>{item.environment ?? '—'}</Badge></Table.Cell>
          <Table.Cell className="max-w-80">
            <div className="text-xs">{item.trigger.branch ?? '—'}{item.trigger.commitHash && <code className="ml-1.5">{item.trigger.commitHash.slice(0, 7)}</code>}</div>
            {item.trigger.commitMessage && <div className="truncate text-xs text-kumo-subtle" title={item.trigger.commitMessage}>{item.trigger.commitMessage}</div>}
          </Table.Cell>
          <Table.Cell>
            {item.isSkipped ? <ToneBadge value="skipped" /> : <ToneBadge value={item.latestStage?.status} />}
            {item.latestStage?.name && <div className="mt-0.5 text-xs text-kumo-subtle">{item.latestStage.name}</div>}
          </Table.Cell>
          <Table.Cell><IsoDate value={item.createdOn} /></Table.Cell>
        </Table.Row>)}
      </DataTable>}
  </Panel>;
}

function PagesPanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const projects = useQuery({
    queryKey: devKey(accountId, 'pages', page),
    queryFn: ({ signal }) => devPlatformApi.pagesProjects(accountId, { page, perPage: 25 }, signal),
    placeholderData: (previous) => previous,
  });
  const list = projects.data?.projects ?? [];
  const totalPages = projects.data?.resultInfo?.totalPages ?? null;
  const project = list.find((item) => item.name === selected);
  return <>
    <Panel title={t('pagesProjects')} description={t('pagesDescription')}
      actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={projects.isFetching} onClick={() => void projects.refetch()}>{t('refresh')}</Button>}>
      {projects.isPending ? <Loading /> : projects.isError ? <PanelError error={projects.error} retry={() => void projects.refetch()} />
        : <DataTable title={t('pagesProjects')} headers={[t('project'), t('domains'), t('source'), t('productionBranch'), t('latestDeployment')]}
          empty={list.length ? undefined : t('noPagesProjects')}>
          {list.map((item) => <Table.Row key={item.id} className={item.name === selected ? 'bg-kumo-tint' : undefined}>
            <Table.Cell className="font-medium">
              <button type="button" className="text-left text-kumo-link hover:underline" aria-pressed={item.name === selected}
                onClick={() => setSelected(item.name === selected ? null : item.name)}>{item.name}</button>
            </Table.Cell>
            <Table.Cell className="text-xs">{[item.subdomain, ...item.domains.filter((domain) => domain !== item.subdomain)].filter(Boolean).slice(0, 3).join(', ') || '—'}</Table.Cell>
            <Table.Cell className="text-xs">{item.source ? `${item.source.type ?? ''} ${item.source.owner ?? ''}/${item.source.repoName ?? ''}`.trim() : t('directUpload')}</Table.Cell>
            <Table.Cell>{item.productionBranch ?? '—'}</Table.Cell>
            <Table.Cell>
              {item.latestDeployment ? <div className="grid gap-0.5">
                <ToneBadge value={item.latestDeployment.latestStage?.status} />
                <IsoDate value={item.latestDeployment.createdOn} />
              </div> : '—'}
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
      {totalPages != null && totalPages > 1 && <div className="flex items-center justify-end gap-2 border-t border-kumo-line p-2">
        <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('previous')}</Button>
        <span className="text-xs text-kumo-subtle">{t('pageOf', { page, total: totalPages })}</span>
        <Button size="sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>{t('next')}</Button>
      </div>}
    </Panel>
    {project ? <Deployments key={project.name} accountId={accountId} project={project} />
      : list.length > 0 && <p className="text-sm text-kumo-subtle">{t('selectProjectHint')}</p>}
  </>;
}

// =======================================================================================
// KV
// =======================================================================================

interface KvDraft {
  key: string;
  value: string;
  ttl: string;
  metadata: string;
}

function parseKvDraft(draft: KvDraft): KvPutInput {
  const input: KvPutInput = { value: draft.value };
  if (draft.ttl.trim()) input.expirationTtl = Number(draft.ttl);
  if (draft.metadata.trim()) {
    const parsed: unknown = JSON.parse(draft.metadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('metadata');
    input.metadata = parsed as Record<string, unknown>;
  }
  return input;
}

function KvPutDialog({ initial, editingKey, onCancel, onSubmit }: {
  initial: KvDraft;
  editingKey: boolean;
  onCancel: () => void;
  onSubmit: (draft: KvDraft) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      parseKvDraft(draft);
      setInvalid(false);
      onSubmit(draft);
    } catch {
      setInvalid(true);
    }
  }
  return <Modal title={t(editingKey ? 'kvEditValue' : 'kvPutValue')} wide onClose={onCancel}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('kvKey')} required maxLength={512} value={draft.key} disabled={editingKey}
        onChange={(event) => setDraft({ ...draft, key: event.target.value })} />
      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">{t('value')}</span>
        <textarea className="code-input min-h-48" spellCheck={false} value={draft.value}
          onChange={(event) => setDraft({ ...draft, value: event.target.value })} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('kvTtlOptional')} type="number" min={60} step={1} value={draft.ttl}
          onChange={(event) => setDraft({ ...draft, ttl: event.target.value })} />
        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{t('kvMetadataOptional')}</span>
          <textarea className="code-input min-h-10" spellCheck={false} placeholder='{"source": "flarehub"}' value={draft.metadata}
            onChange={(event) => setDraft({ ...draft, metadata: event.target.value })} />
        </label>
      </div>
      {invalid && <Banner variant="error" size="sm" description={t('kvMetadataInvalid')} />}
      <p className="text-xs text-kumo-subtle">{t('kvWriteHint')}</p>
      <FormActions submit={t('continue')} onClose={onCancel} busy={false} />
    </form>
  </Modal>;
}

function KvValueView({ accountId, namespaceId, keyName, canWrite, onEdit, onDelete }: {
  accountId: string;
  namespaceId: string;
  keyName: string;
  canWrite: boolean;
  onEdit: (value: string) => void;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const value = useQuery({
    queryKey: devKey(accountId, 'kv', namespaceId, 'value', keyName),
    queryFn: ({ signal }) => devPlatformApi.kvValue(accountId, namespaceId, keyName, signal),
  });
  const data = value.data;
  const pretty = (() => {
    if (!data || data.encoding !== 'utf8' || data.truncated) return null;
    try { return JSON.stringify(JSON.parse(data.value), null, 2); } catch { return null; }
  })();
  return <Panel title={<code className="break-all">{keyName}</code>}
    actions={canWrite && <>
      <Button size="sm" icon={PencilSimpleIcon} disabled={!data || data.encoding !== 'utf8' || data.truncated}
        title={data?.truncated ? t('kvTooLargeToEdit') : undefined} onClick={() => data && onEdit(data.value)}>{t('edit')}</Button>
      <Button size="sm" variant="destructive" icon={TrashIcon} onClick={onDelete}>{t('delete')}</Button>
    </>}>
    {value.isPending ? <Loading /> : value.isError ? <PanelError error={value.error} retry={() => void value.refetch()} />
      : data && <div className="grid gap-2 p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2 text-xs text-kumo-subtle">
          <Badge variant={data.encoding === 'utf8' ? 'secondary' : 'warning'}>{data.encoding === 'utf8' ? 'UTF-8' : 'Base64'}</Badge>
          {data.size != null && <span>{formatBytes(data.size, i18n.resolvedLanguage)}</span>}
          {pretty && <Badge variant="info">JSON</Badge>}
          <span className="ml-auto"><CopyButton text={data.value} size="xs" /></span>
        </div>
        {data.truncated && <Banner variant="alert" size="sm"
          description={t('kvTruncated', { size: formatBytes(data.previewLimitBytes, i18n.resolvedLanguage) })} />}
        <JsonView value={pretty ?? data.value} />
      </div>}
  </Panel>;
}

function KvPanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'openapi:execute_write');
  const [namespaceId, setNamespaceId] = useState('');
  const [prefixInput, setPrefixInput] = useState('');
  const [prefix, setPrefix] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ draft: KvDraft; editingKey: boolean } | null>(null);
  const [confirmPut, setConfirmPut] = useState<{ draft: KvDraft; editingKey: boolean } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const namespaces = useQuery({ queryKey: devKey(accountId, 'kv'), queryFn: ({ signal }) => devPlatformApi.kvNamespaces(accountId, signal) });
  const nsList = namespaces.data?.namespaces ?? [];
  const ns = nsList.find((item) => item.id === namespaceId) ?? nsList[0];
  const activeNs = ns?.id ?? '';

  const keys = useInfiniteQuery({
    queryKey: devKey(accountId, 'kv', activeNs, 'keys', prefix),
    queryFn: ({ pageParam, signal }) => devPlatformApi.kvKeys(accountId, activeNs, { prefix: prefix || undefined, cursor: pageParam, limit: 100 }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
    enabled: Boolean(activeNs),
  });
  const keyList = keys.data?.pages.flatMap((page) => page.keys) ?? [];

  const invalidate = () => queryClient.invalidateQueries({ queryKey: devKey(accountId, 'kv', activeNs) });
  const put = useMutation({
    mutationFn: (draft: KvDraft) => devPlatformApi.kvPut(accountId, activeNs, draft.key, parseKvDraft(draft)),
    onSuccess: async (result) => {
      setConfirmPut(null);
      setNotice(t('kvSaved', { key: result.key }));
      setSelectedKey(result.key);
      await invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (key: string) => devPlatformApi.kvDelete(accountId, activeNs, key),
    onSuccess: async (result) => {
      setDeleting(null);
      setSelectedKey(null);
      setNotice(t('kvDeleted', { key: result.key }));
      await invalidate();
    },
  });

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPrefix(prefixInput.trim());
    setSelectedKey(null);
  }

  if (namespaces.isPending) return <Loading />;
  if (namespaces.isError) return <ErrorNotice error={namespaces.error} retry={() => void namespaces.refetch()} />;
  if (!nsList.length) return <Panel title={t('kvNamespaces')}><p className="p-4 text-sm text-kumo-subtle">{t('noKvNamespaces')}</p></Panel>;

  return <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
    <Panel title={t('kvNamespaces')}>
      <ul className="max-h-[32rem] divide-y divide-kumo-line overflow-y-auto">
        {nsList.map((item) => <li key={item.id}>
          <button type="button" aria-pressed={item.id === activeNs}
            className={'grid w-full gap-0.5 px-3 py-2 text-left text-sm hover:bg-kumo-tint ' + (item.id === activeNs ? 'bg-kumo-tint font-medium' : '')}
            onClick={() => { setNamespaceId(item.id); setSelectedKey(null); setNotice(''); }}>
            <span className="truncate">{item.title}</span>
            <code className="truncate text-[0.7rem] text-kumo-subtle">{item.id}</code>
          </button>
        </li>)}
      </ul>
    </Panel>
    <div className="grid min-w-0 content-start gap-4">
      <Panel title={ns?.title ?? ''} description={t('kvKeysDescription')}
        actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon}
          onClick={() => { put.reset(); setEditor({ draft: { key: prefix, value: '', ttl: '', metadata: '' }, editingKey: false }); }}>{t('kvPutValue')}</Button>}>
        <form className="flex flex-wrap items-end gap-2 border-b border-kumo-line p-3 sm:px-4" onSubmit={search}>
          <div className="min-w-48 grow"><Input label={t('kvPrefix')} value={prefixInput} maxLength={512}
            placeholder="user:" onChange={(event) => setPrefixInput(event.target.value)} /></div>
          <Button type="submit" icon={MagnifyingGlassIcon}>{t('search')}</Button>
        </form>
        <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4"><SuccessNote>{notice}</SuccessNote></div>
        {keys.isPending ? <Loading /> : keys.isError ? <PanelError error={keys.error} retry={() => void keys.refetch()} />
          : <DataTable title={t('kvKeys')} headers={[t('kvKey'), t('expires'), t('actions')]} empty={keyList.length ? undefined : t('noKvKeys')}>
            {keyList.map((item) => <Table.Row key={item.name} className={item.name === selectedKey ? 'bg-kumo-tint' : undefined}>
              <Table.Cell><button type="button" className="text-left text-kumo-link hover:underline" onClick={() => setSelectedKey(item.name)}>
                <code className="text-xs break-all">{item.name}</code>
              </button></Table.Cell>
              <Table.Cell>{item.expiration ? <IsoDate value={new Date(item.expiration * 1000).toISOString()} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
              <Table.Cell><div className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" shape="square" icon={EyeIcon} aria-label={t('view')} onClick={() => setSelectedKey(item.name)} />
                {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('delete')}
                  onClick={() => { remove.reset(); setDeleting(item.name); }} />}
              </div></Table.Cell>
            </Table.Row>)}
          </DataTable>}
        {keys.hasNextPage && <div className="flex justify-center border-t border-kumo-line p-2">
          <Button size="sm" loading={keys.isFetchingNextPage} onClick={() => void keys.fetchNextPage()}>{t('loadMore')}</Button>
        </div>}
      </Panel>
      {selectedKey && <KvValueView key={activeNs + selectedKey} accountId={accountId} namespaceId={activeNs} keyName={selectedKey} canWrite={canWrite}
        onEdit={(value) => { put.reset(); setEditor({ draft: { key: selectedKey, value, ttl: '', metadata: '' }, editingKey: true }); }}
        onDelete={() => { remove.reset(); setDeleting(selectedKey); }} />}
    </div>
    {editor && <KvPutDialog initial={editor.draft} editingKey={editor.editingKey} onCancel={() => setEditor(null)}
      onSubmit={(draft) => { setConfirmPut({ draft, editingKey: editor.editingKey }); setEditor(null); }} />}
    {confirmPut && <Confirm title={t('kvConfirmPutTitle')}
      description={t('kvConfirmPut', { key: confirmPut.draft.key, namespace: ns?.title ?? activeNs, bytes: new TextEncoder().encode(confirmPut.draft.value).length })}
      action={t('kvWrite')} busy={put.isPending} error={put.error}
      onClose={() => { setEditor(confirmPut); setConfirmPut(null); }} onConfirm={() => put.mutate(confirmPut.draft)} />}
    {deleting && <Confirm title={t('kvDeleteTitle')} description={t('kvDeletePrompt', { key: deleting, namespace: ns?.title ?? activeNs })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </div>;
}

// =======================================================================================
// D1
// =======================================================================================

/** Leading statement keyword after comments/whitespace (the server enforces the real guard). */
function sqlLead(sql: string): string {
  const stripped = sql.replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/, '');
  return /^[A-Za-z]+/.exec(stripped)?.[0]?.toUpperCase() ?? '';
}

function quoteIdent(name: string) {
  return '"' + name.replace(/"/g, '""') + '"';
}

function D1Panel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [databaseId, setDatabaseId] = useState('');
  const [sql, setSql] = useState('');
  const databases = useQuery({ queryKey: devKey(accountId, 'd1'), queryFn: ({ signal }) => devPlatformApi.d1Databases(accountId, signal) });
  const dbList = databases.data?.databases ?? [];
  const database = dbList.find((item) => item.uuid === databaseId) ?? dbList[0];
  const activeDb = database?.uuid ?? '';
  const tables = useQuery({
    queryKey: devKey(accountId, 'd1', activeDb, 'tables'),
    queryFn: ({ signal }) => devPlatformApi.d1Tables(accountId, activeDb, signal),
    enabled: Boolean(activeDb),
  });
  const query = useMutation({ mutationFn: (statement: string) => devPlatformApi.d1Query(accountId, activeDb, { sql: statement }) });
  const lead = sqlLead(sql);
  const readOnly = (D1_READ_ONLY_LEADS as readonly string[]).includes(lead);
  const canRun = Boolean(activeDb && sql.trim() && readOnly);

  function run() {
    if (canRun) query.mutate(sql);
  }
  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      run();
    }
  }

  if (databases.isPending) return <Loading />;
  if (databases.isError) return <ErrorNotice error={databases.error} retry={() => void databases.refetch()} />;
  if (!dbList.length) return <Panel title={t('d1Databases')}><p className="p-4 text-sm text-kumo-subtle">{t('noD1Databases')}</p></Panel>;
  const result = query.data;

  return <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
    <div className="grid content-start gap-4">
      <Panel title={t('d1Databases')}>
        <ul className="max-h-64 divide-y divide-kumo-line overflow-y-auto">
          {dbList.map((item) => <li key={item.uuid}>
            <button type="button" aria-pressed={item.uuid === activeDb}
              className={'grid w-full gap-0.5 px-3 py-2 text-left text-sm hover:bg-kumo-tint ' + (item.uuid === activeDb ? 'bg-kumo-tint font-medium' : '')}
              onClick={() => { setDatabaseId(item.uuid); query.reset(); }}>
              <span className="truncate">{item.name}</span>
              <span className="text-[0.7rem] text-kumo-subtle">
                {item.numTables != null && t('tableCount', { count: item.numTables })}
                {item.fileSize != null && ` · ${formatBytes(item.fileSize)}`}
              </span>
            </button>
          </li>)}
        </ul>
      </Panel>
      <Panel title={t('d1Schema')}>
        {tables.isPending ? <Loading /> : tables.isError ? <PanelError error={tables.error} retry={() => void tables.refetch()} />
          : <ul className="max-h-[28rem] divide-y divide-kumo-line overflow-y-auto">
            {(tables.data?.tables ?? []).map((table) => <li key={table.name} className="px-3 py-2">
              <details>
                <summary className="flex cursor-pointer items-center gap-2 text-sm">
                  <code className="truncate">{table.name}</code>
                  <Badge variant={table.type === 'view' ? 'info' : 'secondary'}>{t(table.type === 'view' ? 'd1View' : 'd1Table')}</Badge>
                </summary>
                {table.sql && <pre className="code-block mt-2 max-h-48 overflow-auto text-[0.7rem]">{table.sql}</pre>}
                <Button size="xs" className="mt-2" onClick={() => setSql(`SELECT * FROM ${quoteIdent(table.name)} LIMIT 100;`)}>{t('d1QueryTable')}</Button>
              </details>
            </li>)}
            {!tables.data?.tables.length && <li className="p-4 text-sm text-kumo-subtle">{t('noD1Tables')}</li>}
          </ul>}
      </Panel>
    </div>
    <div className="grid min-w-0 content-start gap-4">
      <Panel title={t('d1Console', { name: database?.name ?? '' })} description={t('d1ReadOnlyHint')}>
        <div className="grid gap-2 p-3 sm:p-4">
          <textarea className="code-input min-h-36" spellCheck={false} aria-label={t('sqlQuery')} value={sql} maxLength={10_000}
            placeholder="SELECT name FROM sqlite_master WHERE type = 'table';" onChange={(event) => setSql(event.target.value)} onKeyDown={keys} />
          {sql.trim() && !readOnly && <Banner variant="error" size="sm" description={t('d1NotReadOnly', { lead: lead || '?' })} />}
          <div className="flex flex-wrap items-center gap-2">
            {D1_READ_ONLY_LEADS.map((item) => <Badge key={item} variant={item === lead ? 'success' : 'outline'}>{item}</Badge>)}
            <Button className="ml-auto" variant="primary" icon={PlayIcon} disabled={!canRun} loading={query.isPending} onClick={run}>{t('runQuery')}</Button>
          </div>
          <ErrorNotice error={query.error} />
        </div>
      </Panel>
      {result && <Panel title={t('queryResult')}
        description={[
          t('rowCount', { count: result.rowCount }),
          result.meta.duration != null ? `${result.meta.duration.toFixed(2)} ms` : null,
          result.meta.rowsRead != null ? t('rowsRead', { count: result.meta.rowsRead }) : null,
        ].filter(Boolean).join(' · ')}>
        {result.truncated && <div className="p-3"><Banner variant="alert" size="sm" description={t('d1Truncated', { count: result.rows.length })} /></div>}
        {result.columns.length ? <DataTable title={t('queryResult')} headers={result.columns.map((column) => <code key={column}>{column}</code>)}>
          {result.rows.map((row, index) => <Table.Row key={index}>
            {result.columns.map((column) => <Table.Cell key={column} className="max-w-96">
              {row[column] === null ? <span className="text-kumo-subtle italic">NULL</span>
                : <code className="text-xs break-all whitespace-pre-wrap">{formatValue(row[column])}</code>}
            </Table.Cell>)}
          </Table.Row>)}
        </DataTable> : <p className="p-4 text-sm text-kumo-subtle">{t('noRowsReturned')}</p>}
      </Panel>}
    </div>
  </div>;
}

// =======================================================================================
// R2
// =======================================================================================

function R2Domains({ accountId, bucketName }: { accountId: string; bucketName: string }) {
  const { t } = useTranslation();
  const domains = useQuery({
    queryKey: devKey(accountId, 'r2', bucketName, 'domains'),
    queryFn: ({ signal }) => devPlatformApi.r2Domains(accountId, bucketName, signal),
  });
  const list = domains.data?.domains ?? [];
  return <Panel title={t('r2CustomDomains', { name: bucketName })}>
    {domains.isPending ? <Loading /> : domains.isError ? <PanelError error={domains.error} retry={() => void domains.refetch()} />
      : <DataTable title={t('r2CustomDomains', { name: bucketName })}
        headers={[t('domain'), t('enabled'), t('ownership'), t('sslStatus'), t('minTls'), t('zone')]}
        empty={list.length ? undefined : t('noR2Domains')}>
        {list.map((item) => <Table.Row key={item.domain}>
          <Table.Cell><a className="text-kumo-link" href={'https://' + item.domain} target="_blank" rel="noreferrer">{item.domain}</a></Table.Cell>
          <Table.Cell>{item.enabled == null ? '—' : <ToneBadge value={item.enabled ? 'enabled' : 'disabled'} />}</Table.Cell>
          <Table.Cell><ToneBadge value={item.ownershipStatus} /></Table.Cell>
          <Table.Cell><ToneBadge value={item.sslStatus} /></Table.Cell>
          <Table.Cell>{item.minTls ?? '—'}</Table.Cell>
          <Table.Cell className="text-xs">{item.zoneName ?? '—'}</Table.Cell>
        </Table.Row>)}
      </DataTable>}
  </Panel>;
}

function R2Panel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [filterInput, setFilterInput] = useState('');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const buckets = useInfiniteQuery({
    queryKey: devKey(accountId, 'r2', 'buckets', filter),
    queryFn: ({ pageParam, signal }) => devPlatformApi.r2Buckets(accountId, { cursor: pageParam, nameContains: filter || undefined, perPage: 100 }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const list = buckets.data?.pages.flatMap((page) => page.buckets) ?? [];
  return <>
    <Panel title={t('r2Buckets')} description={t('r2Description')}
      actions={<form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); setFilter(filterInput.trim()); }}>
        <Input aria-label={t('filter')} placeholder={t('filter')} maxLength={64} value={filterInput} onChange={(event) => setFilterInput(event.target.value)} />
        <Button type="submit" size="sm" icon={MagnifyingGlassIcon}>{t('search')}</Button>
      </form>}>
      {buckets.isPending ? <Loading /> : buckets.isError ? <PanelError error={buckets.error} retry={() => void buckets.refetch()} />
        : <DataTable title={t('r2Buckets')} headers={[t('bucket'), t('location'), t('storageClass'), t('jurisdiction'), t('created')]}
          empty={list.length ? undefined : t('noR2Buckets')}>
          {list.map((bucket) => <Table.Row key={bucket.name} className={bucket.name === selected ? 'bg-kumo-tint' : undefined}>
            <Table.Cell className="font-medium">
              <button type="button" className="text-left text-kumo-link hover:underline" aria-pressed={bucket.name === selected}
                onClick={() => setSelected(bucket.name === selected ? null : bucket.name)}>{bucket.name}</button>
            </Table.Cell>
            <Table.Cell>{bucket.location ?? '—'}</Table.Cell>
            <Table.Cell>{bucket.storageClass ?? '—'}</Table.Cell>
            <Table.Cell>{bucket.jurisdiction ?? 'default'}</Table.Cell>
            <Table.Cell><IsoDate value={bucket.creationDate} /></Table.Cell>
          </Table.Row>)}
        </DataTable>}
      {buckets.hasNextPage && <div className="flex justify-center border-t border-kumo-line p-2">
        <Button size="sm" loading={buckets.isFetchingNextPage} onClick={() => void buckets.fetchNextPage()}>{t('loadMore')}</Button>
      </div>}
    </Panel>
    {selected ? <R2Domains key={selected} accountId={accountId} bucketName={selected} />
      : list.length > 0 && <p className="text-sm text-kumo-subtle">{t('selectBucketHint')}</p>}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

const panels: Record<DevTab, (props: { accountId: string }) => React.JSX.Element> = {
  workers: WorkersPanel, pages: PagesPanel, kv: KvPanel, d1: D1Panel, r2: R2Panel,
};

export function DevPlatformPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { account, tab = 'workers' } = route.useSearch();
  const setAccount = useCallback((next: string) => {
    void navigate({ to: '/dev', search: { account: next, tab }, replace: true });
  }, [navigate, tab]);
  const accounts = useQuery(accountsQuery);
  const valid = Boolean(account && accounts.data?.accounts.some((item) => item.cfAccountId === account));
  const TabPanel = panels[tab];
  return <>
    <PageHeading title={t('devPlatform')} description={t('devPlatformDescription')}
      actions={<Button icon={ArrowsClockwiseIcon} disabled={!account}
        onClick={() => account && void queryClient.invalidateQueries({ queryKey: ['dev', account] })}>{t('refresh')}</Button>} />
    <AccountPicker value={account} onChange={setAccount} />
    <Tabs variant="underline" value={tab}
      onValueChange={(value) => {
        const next = DEV_TABS.find((item) => item === value);
        if (next) void navigate({ to: '/dev', search: { account, tab: next }, replace: true });
      }}
      tabs={DEV_TABS.map((value) => ({ value, label: t('dev_' + value) }))} />
    <div role="tabpanel" aria-label={t('dev_' + tab)} className="grid gap-4">
      {valid && account ? <TabPanel key={account + tab} accountId={account} /> : accounts.isPending && <Loading />}
    </div>
  </>;
}

