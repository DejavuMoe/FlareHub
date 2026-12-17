import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { MagnifyingGlassIcon, PlusIcon, TrashIcon, VectorThreeIcon } from '@phosphor-icons/react';
import {
  CreateVectorizeIndexSchema, CreateVectorizeMetadataIndexSchema, VECTORIZE_MAX_DIMENSIONS, VECTORIZE_MAX_LOOKUP_IDS, VECTORIZE_METADATA_TYPES, VECTORIZE_METRICS,
  VECTORIZE_PRESET_DIMENSIONS, VECTORIZE_PRESETS, VectorizeLookupSchema, type CreateVectorizeIndexInput, type VectorizeMetadataType, type VectorizeMetric,
  type VectorizePreset,
} from '@flarehub/shared';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SkeletonRows, SplitView, TypedConfirm } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ProductUnavailable } from '../components/product-unavailable';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, Panel, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { vectorizeApi, vectorizeKeys, type VectorizeIndex, type VectorizeIndexDetail, type VectorizeOverview, type VectorizeVector } from '../lib/api-vectorize';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/vectorize');
const WRITE = 'platform:write' as const;

const shape = (index: VectorizeIndex, t: TFunction) =>
  [index.dimensions !== null && t('vz_dims', { count: index.dimensions }), index.metric && t('vz_metric_' + index.metric)].filter(Boolean).join(' · ');
const splitIds = (text: string) => text.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);

// =======================================================================================
// Create an index
// =======================================================================================

function IndexDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (index: VectorizeIndex) => void }) {
  const { t, i18n } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [source, setSource] = useState<'preset' | 'custom'>('preset');
  const [preset, setPreset] = useState<VectorizePreset>('@cf/baai/bge-base-en-v1.5');
  const [dimensions, setDimensions] = useState('');
  const [metric, setMetric] = useState<VectorizeMetric>('cosine');
  const values: CreateVectorizeIndexInput = {
    name, description: description || undefined, source,
    ...(source === 'preset' ? { preset } : { dimensions: dimensions.trim() ? Number(dimensions) : undefined, metric }),
  };
  const save = useMutation({
    mutationFn: (input: CreateVectorizeIndexInput) => vectorizeApi.create(accountId, input),
    onSuccess: async ({ index }) => {
      notify.success(t('vz_created', { name: index.name }));
      onCreated(index);
      await queryClient.invalidateQueries({ queryKey: vectorizeKeys.overview(accountId) });
    },
  });
  const check = useFormCheck(CreateVectorizeIndexSchema, values, save.error);
  return <Modal title={t('vz_create')} onClose={onClose} busy={save.isPending} dirty={Boolean(name.trim() || description.trim() || dimensions.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('vz_name')} value={name} autoFocus autoComplete="off" spellCheck={false} placeholder="docs-search"
        description={t('vz_nameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Input label={t('vz_description')} value={description} autoComplete="off" placeholder={t('vz_descriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('vz_shape')}</span>
        <Segmented label={t('vz_shape')} size="base" fullWidth value={source} onChange={setSource}
          options={[{ value: 'preset', label: t('vz_source_preset') }, { value: 'custom', label: t('vz_source_custom') }]} />
        <p className="text-sm text-kumo-subtle">{t('vz_shapeHint')}</p>
      </div>
      {source === 'preset'
        ? <Select label={t('vz_preset')} value={preset} onChange={(next) => setPreset(next as VectorizePreset)}
          description={t('vz_presetHint', { dims: VECTORIZE_PRESET_DIMENSIONS[preset].toLocaleString(i18n.language) })}
          options={VECTORIZE_PRESETS.map((value) => ({ value, label: value }))} {...check.field('preset')} />
        : <div className="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
          <Input label={t('vz_dimensions')} inputMode="numeric" value={dimensions} placeholder="768"
            description={t('vz_dimensionsHint', { max: VECTORIZE_MAX_DIMENSIONS })} onChange={(event) => setDimensions(event.target.value)} {...check.field('dimensions')} />
          <div className="grid content-start gap-1.5">
            <span className="text-sm font-medium" aria-hidden>{t('vz_metric')}</span>
            <Segmented label={t('vz_metric')} size="base" fullWidth value={metric} onChange={setMetric}
              options={VECTORIZE_METRICS.map((value) => ({ value, label: t('vz_metric_' + value) }))} />
            <p className="text-sm text-kumo-subtle">{t('vz_metricHint_' + metric)}</p>
          </div>
        </div>}
      <p className="text-sm text-kumo-subtle">{t('vz_fixedHint')}</p>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('vz_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Metadata indexes
// =======================================================================================

function MetadataDialog({ accountId, index, onClose }: { accountId: string; index: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [propertyName, setPropertyName] = useState('');
  const [indexType, setIndexType] = useState<VectorizeMetadataType>('string');
  const values = { propertyName, indexType };
  const key = vectorizeKeys.index(accountId, index);
  const save = useMutation({
    mutationFn: (input: typeof values) => vectorizeApi.addMetadataIndex(accountId, index, input),
    onSuccess: ({ metadataIndex }) => {
      // Cloudflare applies the change asynchronously; the answer already says what it will be.
      queryClient.setQueryData<VectorizeIndexDetail>(key, (data) => data && {
        ...data, metadataIndexes: [...data.metadataIndexes, metadataIndex].sort((a, b) => a.propertyName.localeCompare(b.propertyName)),
      });
      notify.success(t('vz_metadataAdded', { name: metadataIndex.propertyName }), t('vz_metadataAsync'));
      onClose();
    },
  });
  const check = useFormCheck(CreateVectorizeMetadataIndexSchema, values, save.error);
  return <Modal title={t('vz_addMetadata')} description={t('vz_metadataHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(propertyName.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('vz_property')} value={propertyName} autoFocus autoComplete="off" spellCheck={false} placeholder="lang"
        onChange={(event) => setPropertyName(event.target.value)} {...check.field('propertyName')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('vz_propertyType')}</span>
        <Segmented label={t('vz_propertyType')} size="base" fullWidth value={indexType} onChange={setIndexType}
          options={VECTORIZE_METADATA_TYPES.map((value) => ({ value, label: t('vz_type_' + value) }))} />
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('vz_addMetadata')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function MetadataPanel({ accountId, index, detail, canWrite }: { accountId: string; index: string; detail: VectorizeIndexDetail; canWrite: boolean }) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const remove = (propertyName: string) => deleteWithUndo<VectorizeIndexDetail>({
    queryKey: vectorizeKeys.index(accountId, index),
    hide: (data) => ({ ...data, metadataIndexes: data.metadataIndexes.filter((item) => item.propertyName !== propertyName) }),
    message: t('vz_metadataRemoved', { name: propertyName }),
    commit: async () => { await vectorizeApi.removeMetadataIndex(accountId, index, propertyName); },
  });
  return <Panel title={t('vz_metadata')} description={t('vz_metadataHint')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setAdding(true)}>{t('vz_addMetadata')}</Button>}>
    {detail.metadataIndexes.length
      ? <ul className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
        {detail.metadataIndexes.map((item) => <li key={item.propertyName} className="flex items-center gap-3 px-4 py-2.5">
          <code className="min-w-0 flex-1 truncate font-mono text-sm">{item.propertyName}</code>
          <Badge variant="outline">{t('vz_type_' + item.indexType)}</Badge>
          {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('vz_removeMetadata', { name: item.propertyName })}
            onClick={() => remove(item.propertyName)} />}
        </li>)}
      </ul>
      : <EmptyState compact title={t('vz_noMetadata')} description={t('vz_noMetadataHint')} />}
    {adding && <MetadataDialog accountId={accountId} index={index} onClose={() => setAdding(false)} />}
  </Panel>;
}

// =======================================================================================
// Look vectors up by ID
// =======================================================================================

function VectorCard({ vector }: { vector: VectorizeVector }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const preview = all ? vector.values : vector.values.slice(0, 8);
  return <div className="grid gap-2 rounded-lg p-3 ring ring-kumo-hairline">
    <div className="flex flex-wrap items-center gap-2">
      <code className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{vector.id}</code>
      {vector.namespace && <Badge variant="outline">{t('vz_namespace', { name: vector.namespace })}</Badge>}
      <CopyButton text={JSON.stringify(vector.values)} label={t('vz_copyValues')} size="xs" />
    </div>
    {vector.metadata && Object.keys(vector.metadata).length > 0
      ? <JsonView value={vector.metadata} className="max-h-48 overflow-auto text-xs" />
      : <p className="text-xs text-kumo-subtle">{t('vz_noVectorMetadata')}</p>}
    <p className="font-mono text-xs break-all text-kumo-subtle">
      [{preview.join(', ')}{!all && vector.values.length > preview.length && ', …'}]
      {vector.values.length > 8 && <button type="button" className="ml-2 cursor-pointer text-kumo-link hover:underline" onClick={() => setAll(!all)}>
        {all ? t('showLess') : t('vz_allValues', { count: vector.values.length })}
      </button>}
    </p>
  </div>;
}

function LookupPanel({ accountId, index }: { accountId: string; index: VectorizeIndex }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const ids = splitIds(text);
  const lookup = useMutation({ mutationFn: (list: string[]) => vectorizeApi.lookup(accountId, index.name, list) });
  const check = useFormCheck(VectorizeLookupSchema, { ids }, lookup.error);
  const browse = useInfiniteQuery({
    queryKey: vectorizeKeys.ids(accountId, index.name),
    queryFn: ({ pageParam, signal }) => vectorizeApi.ids(accountId, index.name, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: (index.vectorCount ?? 1) > 0,
  });
  const known = browse.data?.pages.flatMap((page) => page.ids) ?? [];
  const add = (id: string) => setText((current) => (splitIds(current).includes(id) ? current : [...splitIds(current), id].join('\n')));
  const found = lookup.data?.vectors ?? [];
  const missing = lookup.isSuccess ? (lookup.variables ?? []).filter((id) => !found.some((vector) => vector.id === id)) : [];

  return <Panel title={t('vz_lookup')} description={t('vz_lookupHint', { max: VECTORIZE_MAX_LOOKUP_IDS })}>
    <form className="grid gap-3 p-4" noValidate onSubmit={check.submit((input) => lookup.mutate(input.ids))}>
      <InputArea label={t('vz_ids')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={text}
        placeholder={known.slice(0, 2).join('\n') || 'vector-id'} onChange={(event) => setText(event.target.value)} {...check.field('ids')} />
      {index.vectorCount === 0
        ? <p className="text-sm text-kumo-subtle">{t('vz_emptyIndex')}</p>
        : browse.isPending ? <SkeletonRows rows={1} columns={4} />
          : browse.isError ? <ErrorNotice error={browse.error} retry={() => void browse.refetch()} />
            : <div className="grid gap-1.5">
              <span className="text-xs font-medium text-kumo-subtle">{t('vz_pickIds', { count: browse.data.pages[0]?.totalCount ?? known.length })}</span>
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                {known.map((id) => <button key={id} type="button" onClick={() => add(id)}
                  className="cursor-pointer rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs hover:bg-kumo-line aria-pressed:bg-kumo-brand aria-pressed:text-white"
                  aria-pressed={ids.includes(id)}>{id}</button>)}
                {browse.hasNextPage && <Button size="xs" variant="ghost" loading={browse.isFetchingNextPage} onClick={() => void browse.fetchNextPage()}>{t('vz_moreIds')}</Button>}
              </div>
            </div>}
      <div className="flex justify-end">
        <Button type="submit" icon={MagnifyingGlassIcon} loading={lookup.isPending}>{t('vz_lookupAction')}</Button>
      </div>
      <ErrorNotice error={lookup.error} fields={check.shownAt} />
      {lookup.isSuccess && <div className="grid gap-3">
        {found.map((vector) => <VectorCard key={vector.id} vector={vector} />)}
        {missing.length > 0 && <p className="text-sm text-kumo-subtle">{t('vz_missing', { count: missing.length, ids: missing.join(', ') })}</p>}
      </div>}
    </form>
  </Panel>;
}

// =======================================================================================
// One index
// =======================================================================================

function DeleteIndex({ accountId, index, onClose, onDeleted }: { accountId: string; index: VectorizeIndex; onClose: () => void; onDeleted: () => void }) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => vectorizeApi.remove(accountId, index.name),
    onSuccess: () => {
      queryClient.setQueryData<VectorizeOverview>(vectorizeKeys.overview(accountId), (data) => data?.available
        ? { ...data, indexes: data.indexes.filter((item) => item.name !== index.name) } : data);
      queryClient.removeQueries({ queryKey: vectorizeKeys.index(accountId, index.name) });
      notify.success(t('vz_deleted', { name: index.name }));
      onDeleted();
      void queryClient.invalidateQueries({ queryKey: vectorizeKeys.overview(accountId) });
    },
  });
  return <TypedConfirm title={t('vz_deleteTitle', { name: index.name })}
    description={index.vectorCount ? t('vz_deleteDescription', { count: index.vectorCount }) : t('vz_deleteDescriptionEmpty')}
    name={index.name} action={t('vz_delete')} busy={remove.isPending} error={remove.error} onClose={onClose} onConfirm={() => remove.mutate()} />;
}

function IndexDetail({ accountId, index, canWrite, onDelete }: { accountId: string; index: VectorizeIndex; canWrite: boolean; onDelete: () => void }) {
  const { t, i18n } = useTranslation();
  const detail = useQuery({ queryKey: vectorizeKeys.index(accountId, index.name), queryFn: ({ signal }) => vectorizeApi.detail(accountId, index.name, signal) });
  const current = detail.data?.index ?? index;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{current.name}</span>
      {current.preset && <Badge variant="neutral">{t('vz_fromPreset')}</Badge>}</span>}
      description={current.description ?? undefined}
      actions={canWrite && <RowActions actions={[{ label: t('vz_delete'), icon: TrashIcon, danger: true, onSelect: onDelete }]} />}>
      <div className="p-4">
        <DetailList items={[
          [t('vz_dimensions'), current.dimensions?.toLocaleString(i18n.language) ?? '—'],
          [t('vz_metric'), current.metric ? t('vz_metric_' + current.metric) : '—'],
          current.preset && [t('vz_preset'), <code className="font-mono text-xs">{current.preset}</code>],
          [t('vz_vectors'), current.vectorCount === null ? '—' : current.vectorCount.toLocaleString(i18n.language)],
          Boolean(current.processedUpTo) && [t('vz_processed'), <IsoDate value={current.processedUpTo} />],
          [t('vz_createdOn'), <IsoDate value={current.createdOn} />],
        ]} />
      </div>
    </Panel>
    {detail.isPending ? <SkeletonBlock className="h-40 rounded-xl" />
      : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
        : <MetadataPanel accountId={accountId} index={index.name} detail={detail.data} canWrite={canWrite} />}
    <LookupPanel accountId={accountId} index={current} />
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

function VectorizeConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [deleting, setDeleting] = useState<VectorizeIndex | null>(null);
  const overview = useQuery({ queryKey: vectorizeKeys.overview(accountId), queryFn: ({ signal }) => vectorizeApi.overview(accountId, signal) });
  const indexes = overview.data?.available ? overview.data.indexes : [];
  const selected = indexes.find((index) => index.name === search.item) ?? indexes[0];
  const select = (name: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: name }) });

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-48 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) return <ProductUnavailable product="Vectorize" message={overview.data.message} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('vz_create')}</Button>;
  return <>
    {!indexes.length
      ? <div className="panel"><EmptyState primary icon={VectorThreeIcon} title={t('vz_none')} description={t('vz_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {indexes.map((index) => <ListItem key={index.name} selected={index.name === selected?.name} onSelect={() => select(index.name)}
            title={index.name} meta={<span className="truncate">{shape(index, t)}</span>}
            trailing={index.vectorCount !== null ? <span className="text-xs text-kumo-subtle tabular-nums">{t('vz_vectorCount', { count: index.vectorCount, value: index.vectorCount.toLocaleString(i18n.language) })}</span> : undefined} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('vz_count', { count: indexes.length })}</div>
      </div>}>
        {selected && <IndexDetail key={selected.name} accountId={accountId} index={selected} canWrite={canWrite} onDelete={() => setDeleting(selected)} />}
      </SplitView>}
    {creating && canWrite && <IndexDialog accountId={accountId} onClose={() => onCreating(false)}
      onCreated={(index) => { onCreating(false); select(index.name); }} />}
    {deleting && canWrite && <DeleteIndex accountId={accountId} index={deleting} onClose={() => setDeleting(null)}
      onDeleted={() => { setDeleting(null); select(indexes.find((index) => index.name !== deleting.name)?.name); }} />}
  </>;
}

/** The header's create button, gone where Cloudflare refuses Vectorize to the account. */
function CreateButton({ accountId, onClick }: { accountId: string; onClick: () => void }) {
  const { t } = useTranslation();
  const overview = useQuery({ queryKey: vectorizeKeys.overview(accountId), queryFn: ({ signal }) => vectorizeApi.overview(accountId, signal) });
  if (overview.data && !overview.data.available) return null;
  return <Button variant="primary" icon={PlusIcon} onClick={onClick}>{t('vz_create')}</Button>;
}

export function VectorizePage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_vectorize')} description={t('vz_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(accountId, canWrite) => canWrite && <CreateButton accountId={accountId} onClick={() => setCreating(true)} />}>
    {(accountId) => <VectorizeConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
