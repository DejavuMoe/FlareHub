/**
 * R2 console: bucket list (per jurisdiction, name search, cursor pagination) and bucket detail with object browser,
 * public access, CORS, lifecycle, bucket lock, event notifications, Sippy migration, usage and settings. Account usage
 * against the free tier sits above the bucket list.
 */
import { FORMATS, type R2BucketCreateInput } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ArrowLeftIcon, ArchiveIcon, ArrowsClockwiseIcon, FolderOpenIcon, MagnifyingGlassIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions, SearchField, SkeletonRows, Toolbar, TypedConfirm } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { Truncate, useCanWriteStorage, useDebounced, useJurisdictionLabel, useLocationLabel } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import {
  R2_JURISDICTIONS, R2_LOCATION_HINTS, R2_STORAGE_CLASSES, decodeBucketRef, encodeBucketRef, storageApi, storageKeys,
  type BucketRef, type R2Bucket, type R2Jurisdiction, type R2StorageClass,
} from '../lib/api-storage';
import { notify } from '../lib/toast';
import { R2ObjectsTab } from './storage/r2-objects';
import { R2CorsTab, R2LifecycleTab, R2LockTab } from './storage/r2-policies';
import { R2AccessTab, R2NotificationsTab, R2SettingsTab } from './storage/r2-settings';
import { R2SippyTab } from './storage/r2-sippy';
import { R2BucketUsageTab, R2UsagePanel } from './storage/r2-usage';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable, LoadMore } from '../components/data-table';

const route = getRouteApi('/_app/r2');
const VIEWS = ['objects', 'access', 'cors', 'lifecycle', 'lock', 'notifications', 'migration', 'usage', 'settings'] as const;
type R2View = (typeof VIEWS)[number];
const BUCKET_PAGE_SIZE = 100;

// =======================================================================================
// Create / delete
// =======================================================================================

function CreateBucketDialog({ accountId, initialJurisdiction, onClose, onCreated }: {
  accountId: string;
  initialJurisdiction: R2Jurisdiction;
  onClose: () => void;
  onCreated: (ref: BucketRef) => void;
}) {
  const { t } = useTranslation();
  const locationLabel = useLocationLabel();
  const jurisdictionLabel = useJurisdictionLabel();
  const [name, setName] = useState('');
  const [jurisdiction, setJurisdiction] = useState<R2Jurisdiction>(initialJurisdiction);
  const [hint, setHint] = useState('');
  const [storageClass, setStorageClass] = useState('Standard');
  const [touched, setTouched] = useState(false);
  const nameError = !name ? t('sto_required')
    : name.length < 3 || name.length > 63 ? t('sto_r2BucketLength')
      : !FORMATS.r2Bucket.test(name) ? t('sto_r2BucketInvalid') : null;
  const scoped = jurisdiction !== 'default';
  const create = useMutation({
    mutationFn: () => storageApi.r2Create(accountId, {
      name,
      jurisdiction: scoped ? jurisdiction : undefined,
      locationHint: !scoped && hint ? hint as R2BucketCreateInput['locationHint'] : undefined,
      storageClass: storageClass as R2StorageClass,
    }),
    onSuccess: async () => {
      notify.success(t('sto_r2BucketCreated'), name);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'buckets') });
      onCreated({ name, jurisdiction });
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!nameError) create.mutate();
  }
  return <Modal size="xl" title={t('sto_r2CreateBucket')} description={t('sto_r2CreateHint')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('name')} value={name} autoFocus autoComplete="off" spellCheck={false} maxLength={63} placeholder="my-assets"
        description={t('sto_r2BucketNameHint')} error={touched ? nameError ?? undefined : undefined}
        onChange={(event) => setName(event.target.value.trim().toLowerCase())} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('sto_jurisdiction')} value={jurisdiction} onChange={(value) => setJurisdiction(value as R2Jurisdiction)}
          description={t('sto_r2JurisdictionHint')}
          options={R2_JURISDICTIONS.map((value) => ({ value, label: jurisdictionLabel(value) }))} />
        <Select label={t('sto_locationHint')} value={scoped ? '' : hint} onChange={setHint} disabled={scoped}
          description={t(scoped ? 'sto_r2HintScoped' : 'sto_r2LocationHintHint')}
          options={[{ value: '', label: t('sto_loc_auto') }, ...R2_LOCATION_HINTS.map((value) => ({ value, label: locationLabel(value) }))]} />
        <Select label={t('sto_r2DefaultStorageClass')} value={storageClass} onChange={setStorageClass} className="sm:col-span-2"
          description={t('sto_r2StorageClassHint')}
          options={R2_STORAGE_CLASSES.map((value) => ({ value, label: t('sto_class_' + value) }))} />
      </div>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('sto_r2CreateBucket')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function DeleteBucketDialog({ accountId, bucket, onClose, onDeleted }: {
  accountId: string;
  bucket: BucketRef;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => storageApi.r2Delete(accountId, bucket),
    onSuccess: async () => {
      notify.success(t('sto_r2BucketDeleted'), bucket.name);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'buckets') });
      onDeleted();
    },
  });
  return <TypedConfirm title={t('sto_r2DeleteBucket')} name={bucket.name} action={t('sto_r2DeleteBucket')}
    description={<div className="grid gap-2"><p>{t('sto_r2DeleteBucketPrompt', { name: bucket.name })}</p>
      <p className="text-kumo-subtle">{t('sto_r2DeleteBucketHint')}</p></div>}
    busy={remove.isPending} error={remove.error} onClose={onClose} onConfirm={() => remove.mutate()} />;
}

// =======================================================================================
// Bucket list
// =======================================================================================

function BucketList({ accountId, jurisdiction, onJurisdiction, onOpen, onCreate }: {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  onJurisdiction: (value: R2Jurisdiction) => void;
  onOpen: (ref: BucketRef) => void;
  onCreate: () => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteStorage();
  const locationLabel = useLocationLabel();
  const jurisdictionLabel = useJurisdictionLabel();
  const [search, setSearch] = useState('');
  const nameContains = useDebounced(search.trim());
  const [deleting, setDeleting] = useState<BucketRef | null>(null);
  const buckets = useInfiniteQuery({
    queryKey: storageKeys.r2(accountId, 'buckets', jurisdiction, nameContains),
    queryFn: ({ pageParam, signal }) => storageApi.r2Buckets(accountId, {
      cursor: pageParam, nameContains: nameContains || undefined, perPage: BUCKET_PAGE_SIZE, jurisdiction,
    }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const list = buckets.data?.pages.flatMap((page) => page.buckets) ?? [];
  const refOf = (bucket: R2Bucket): BucketRef => ({ name: bucket.name, jurisdiction: (bucket.jurisdiction as R2Jurisdiction | null) ?? jurisdiction });
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  return <Panel>
    <Toolbar end={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')}
      loading={buckets.isFetching && !buckets.isFetchingNextPage} onClick={() => void buckets.refetch()} />}>
      <SearchField value={search} onChange={setSearch} label={t('sto_r2SearchBuckets')} placeholder={t('sto_r2SearchBuckets')} className="w-full sm:w-72" />
      <Select size="sm" aria-label={t('sto_jurisdiction')} className="w-48" value={jurisdiction} onChange={(value) => onJurisdiction(value as R2Jurisdiction)}
        options={R2_JURISDICTIONS.map((value) => ({ value, label: jurisdictionLabel(value) }))} />
    </Toolbar>
    {buckets.isPending ? <SkeletonRows rows={6} columns={4} />
      : buckets.isError ? <PanelError error={buckets.error} retry={() => void buckets.refetch()} />
        : <DataTable label={t('sto_r2Buckets')} minWidth="50rem" columns={[
          { header: t('name') }, { header: t('sto_r2Location'), width: '15rem' }, { header: t('sto_r2StorageClass'), width: '10rem' },
          { header: t('sto_created'), width: '11.5rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.length ? undefined : <EmptyState primary={!nameContains} icon={nameContains ? MagnifyingGlassIcon : ArchiveIcon}
          title={t(nameContains ? 'sto_r2NoBucketsMatch' : 'sto_r2NoBuckets')}
          description={nameContains ? t('sto_r2NoBucketsMatchHint', { q: nameContains }) : t('sto_r2NoBucketsHint')}
          action={nameContains ? <Button onClick={() => setSearch('')}>{t('ux_clearFilters')}</Button>
            : canWrite ? <Button variant="primary" icon={PlusIcon} onClick={onCreate}>{t('sto_r2CreateBucket')}</Button> : undefined} />}>
          {list.map((bucket) => <Table.Row key={bucket.name}>
            <Table.Cell>
              <button type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-left text-kumo-link hover:underline"
                onClick={() => onOpen(refOf(bucket))}>
                <ArchiveIcon size={15} className="shrink-0 text-kumo-subtle" aria-hidden />
                <Truncate text={bucket.name} className="font-medium" />
              </button>
            </Table.Cell>
            <Table.Cell><Truncate text={locationLabel(bucket.location)} className="text-xs" /></Table.Cell>
            <Table.Cell className="text-xs">{bucket.storageClass ? t('sto_class_' + bucket.storageClass, { defaultValue: bucket.storageClass }) : '—'}</Table.Cell>
            <Table.Cell><IsoDate value={bucket.creationDate} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                { label: t('sto_r2OpenBucket'), icon: FolderOpenIcon, onSelect: () => onOpen(refOf(bucket)) },
                canWrite && { label: t('sto_r2DeleteBucket'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDeleting(refOf(bucket)) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {!buckets.isPending && !buckets.isError && <LoadMore hasMore={Boolean(buckets.hasNextPage)} loading={buckets.isFetchingNextPage}
      onLoad={() => void buckets.fetchNextPage()} summary={list.length ? t('sto_r2BucketCount', { count: list.length, n: fmt(list.length) }) : undefined} />}
    {deleting && <DeleteBucketDialog accountId={accountId} bucket={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
  </Panel>;
}

// =======================================================================================
// Bucket detail
// =======================================================================================

function BucketDetail({ accountId, bucket, view, prefix, onView, onPrefix, onBack }: {
  accountId: string;
  bucket: BucketRef;
  view: R2View;
  prefix: string;
  onView: (view: R2View) => void;
  onPrefix: (prefix: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const locationLabel = useLocationLabel();
  const jurisdictionLabel = useJurisdictionLabel();
  const [deleting, setDeleting] = useState(false);
  const detail = useQuery({
    queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'detail'),
    queryFn: ({ signal }) => storageApi.r2Bucket(accountId, bucket, signal),
  });
  const info = detail.data?.bucket;

  return <>
    <div><Button size="sm" variant="ghost" icon={ArrowLeftIcon} onClick={onBack}>{t('sto_r2AllBuckets')}</Button></div>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><ArchiveIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden />
      <span className="truncate" title={bucket.name}>{bucket.name}</span>
      {bucket.jurisdiction !== 'default' && <Badge variant="outline">{jurisdictionLabel(bucket.jurisdiction)}</Badge>}
      {info?.storageClass === 'InfrequentAccess' && <Badge variant="info">{t('sto_class_InfrequentAccess')}</Badge>}</span>}
      description={<span className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-1.5">
        {detail.isPending ? <span className="fh-skeleton inline-block h-3 w-56" />
          : detail.isError ? <span className="text-kumo-danger">{t('sto_r2DetailFailed')}</span>
            : <>{locationLabel(info?.location)}<span aria-hidden>·</span>{t('sto_createdAt')} <IsoDate value={info?.creationDate} /></>}
      </span>}
      actions={<>
        <CopyButton text={bucket.name} size="sm" label={t('sto_copyName')} />
        <RowActions actions={[
          canWrite && { label: t('sto_r2DeleteBucket'), icon: TrashIcon, danger: true, onSelect: () => setDeleting(true) },
        ]} />
      </>}>
      <div className="overflow-x-auto px-3">
        <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as R2View)} tabs={[
          { value: 'objects', label: t('sto_r2Objects') },
          { value: 'access', label: t('sto_r2PublicAccess') },
          { value: 'cors', label: 'CORS' },
          { value: 'lifecycle', label: t('sto_r2Lifecycle') },
          { value: 'lock', label: t('sto_r2Lock') },
          { value: 'notifications', label: t('sto_r2Notifications') },
          { value: 'migration', label: t('r2x_tabMigration') },
          { value: 'usage', label: t('r2x_tabUsage') },
          { value: 'settings', label: t('sto_settings') },
        ]} />
      </div>
    </Panel>
    {detail.isError && <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />}
    {view === 'objects' && <R2ObjectsTab accountId={accountId} bucket={bucket} prefix={prefix} onPrefix={onPrefix} />}
    {view === 'access' && <R2AccessTab accountId={accountId} bucket={bucket} />}
    {view === 'cors' && <R2CorsTab accountId={accountId} bucket={bucket} />}
    {view === 'lifecycle' && <R2LifecycleTab accountId={accountId} bucket={bucket} />}
    {view === 'lock' && <R2LockTab accountId={accountId} bucket={bucket} />}
    {view === 'notifications' && <R2NotificationsTab accountId={accountId} bucket={bucket} />}
    {view === 'migration' && <R2SippyTab accountId={accountId} bucket={bucket} />}
    {view === 'usage' && <R2BucketUsageTab accountId={accountId} bucket={bucket} />}
    {view === 'settings' && <R2SettingsTab accountId={accountId} bucket={bucket} info={info} onDelete={() => setDeleting(true)} />}
    {deleting && <DeleteBucketDialog accountId={accountId} bucket={bucket} onClose={() => setDeleting(false)} onDeleted={onBack} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

function R2Console({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const navigate = useNavigate();
  const search = route.useSearch();
  const [jurisdiction, setJurisdiction] = useState<R2Jurisdiction>('default');
  const bucket = search.item ? decodeBucketRef(search.item) : null;
  const validBucket = bucket && (R2_JURISDICTIONS as readonly string[]).includes(bucket.jurisdiction) ? bucket : null;
  const view: R2View = (VIEWS as readonly string[]).includes(search.view ?? '') ? search.view as R2View : 'objects';

  const open = (ref: BucketRef) => void navigate({ to: '/r2', search: (prev) => ({ account: prev.account, item: encodeBucketRef(ref) }) });
  const back = () => void navigate({ to: '/r2', search: (prev) => ({ account: prev.account }) });
  const setView = (next: R2View) => void navigate({
    to: '/r2', search: (prev) => ({ ...prev, view: next === 'objects' ? undefined : next, q: next === 'objects' ? prev.q : undefined }),
  });
  const setPrefix = (q: string) => void navigate({ to: '/r2', search: (prev) => ({ ...prev, view: undefined, q: q || undefined }) });

  return <>
    {validBucket
      ? <BucketDetail key={search.item} accountId={accountId} bucket={validBucket} view={view} prefix={search.q ?? ''}
        onView={setView} onPrefix={setPrefix} onBack={back} />
      : <>
        <R2UsagePanel accountId={accountId} onOpenBucket={(name) => open({ name, jurisdiction: 'default' })} />
        <BucketList accountId={accountId} jurisdiction={jurisdiction} onJurisdiction={setJurisdiction} onOpen={open} onCreate={() => onCreating(true)} />
      </>}
    {creating && <CreateBucketDialog accountId={accountId} initialJurisdiction={jurisdiction} onClose={() => onCreating(false)}
      onCreated={(ref) => { onCreating(false); open(ref); }} />}
  </>;
}

export function R2Page() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_r2')} description={t('r2PageDescription')} account={search.account} needs={['platform:write']}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('sto_r2CreateBucket')}</Button>}>
    {(accountId) => <R2Console accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
