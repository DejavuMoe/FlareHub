import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ImageIcon, KeyIcon, LockSimpleIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, SlidersIcon, TrashIcon, UploadSimpleIcon } from '@phosphor-icons/react';
import {
  CreateImageVariantSchema, IMAGE_VARIANT_FITS, IMAGE_VARIANT_METADATA, IMAGES_UPLOAD_MAX_BYTES, ImageSigningKeyName, UploadImageFromUrlSchema,
  type ImageVariantFit, type ImageVariantMetadata,
} from '@flarehub/shared';
import { type InfiniteData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { useCan } from '../components/access';
import { DataTable, LoadMore, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, RowActions, SearchField, SkeletonBlock, TypedConfirm } from '../components/layout';
import { AllowanceTile, CopyRow, FileDrop, HiddenSecret, OnceDialog, UploadMeter } from '../components/media-ui';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ProductUnavailable } from '../components/product-unavailable';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Panel, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { imagesApi, imagesKeys, type CfImage, type ImagesPage as ImagesBatch, type ImageVariant, type UploadProgress } from '../lib/api-images';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/images');
const WRITE = 'platform:write' as const;
const VIEWS = ['library', 'variants', 'keys'] as const;
type View = (typeof VIEWS)[number];
type Pages = InfiniteData<ImagesBatch>;

const useOverview = (accountId: string) => useQuery({ queryKey: imagesKeys.overview(accountId), queryFn: ({ signal }) => imagesApi.overview(accountId, signal) });
const useVariants = (accountId: string) => useQuery({ queryKey: imagesKeys.variants(accountId), queryFn: ({ signal }) => imagesApi.variants(accountId, signal) });
const mapImages = (data: Pages, change: (image: CfImage) => CfImage | null): Pages => ({
  ...data, pages: data.pages.map((page) => ({ ...page, images: page.images.map(change).filter((image): image is CfImage => image !== null) })),
});
const refreshLibrary = (accountId: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: imagesKeys.list(accountId) }),
  queryClient.invalidateQueries({ queryKey: imagesKeys.overview(accountId), exact: true }),
]);

// =======================================================================================
// Upload
// =======================================================================================

function UploadDialog({ accountId, onClose, onUploaded }: { accountId: string; onClose: () => void; onUploaded: (image: CfImage) => void }) {
  const { t } = useTranslation();
  const [source, setSource] = useState<'file' | 'url'>('file');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [signed, setSigned] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const abort = useRef<AbortController | null>(null);

  const upload = useMutation({
    mutationFn: async () => {
      if (source === 'url') return (await imagesApi.uploadUrl(accountId, { url, requireSignedURLs: signed })).image;
      abort.current = new AbortController();
      setProgress({ loaded: 0, total: file!.size });
      return (await imagesApi.uploadFile(accountId, file!, signed, abort.current.signal, setProgress)).image;
    },
    onSuccess: async (image) => {
      notify.success(t('img_uploaded'), image.filename ?? image.id);
      onUploaded(image);
      await refreshLibrary(accountId);
    },
    onSettled: () => { abort.current = null; setProgress(null); },
  });
  const check = useFormCheck(UploadImageFromUrlSchema, { url, requireSignedURLs: signed }, upload.error, { fields: ['url'] });
  const cancelled = upload.error instanceof DOMException && upload.error.name === 'AbortError';
  const tooBig = Boolean(file && file.size > IMAGES_UPLOAD_MAX_BYTES);
  const submit = source === 'url' ? check.submit(() => upload.mutate()) : (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (file && !tooBig) upload.mutate();
  };

  return <Modal title={t('img_upload')} description={t('img_uploadHint')} onClose={onClose} busy={upload.isPending} dirty={Boolean(file || url.trim())}>
    <form className="grid gap-4" noValidate onSubmit={submit}>
      <Segmented label={t('img_source')} size="base" fullWidth value={source} onChange={setSource} disabled={upload.isPending}
        options={[{ value: 'file', label: t('img_fromFile') }, { value: 'url', label: t('img_fromUrl') }]} />
      {source === 'file'
        ? <FileDrop label={t('img_file')} accept="image/*" file={file} onFile={setFile} maxBytes={IMAGES_UPLOAD_MAX_BYTES} disabled={upload.isPending}
          hint={t('img_fileHint', { limit: '10 MiB' })} />
        : <Input label={t('img_url')} value={url} autoFocus placeholder="https://example.com/photo.jpg" description={t('img_urlHint')}
          onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />}
      <div className="grid gap-1">
        <Switch size="sm" label={t('img_requireSigned')} checked={signed} onCheckedChange={setSigned} disabled={upload.isPending} />
        <p className="text-xs text-kumo-subtle">{t('img_requireSignedHint')}</p>
      </div>
      {progress && <UploadMeter progress={progress} label={t('img_uploading')} />}
      {!cancelled && <ErrorNotice error={upload.error} fields={source === 'url' ? check.shownAt : undefined} />}
      <div className="flex justify-end gap-2">
        {upload.isPending && source === 'file'
          ? <Button onClick={() => abort.current?.abort()}>{t('img_cancelUpload')}</Button>
          : <Button onClick={onClose}>{t('cancel')}</Button>}
        <Button type="submit" variant="primary" icon={UploadSimpleIcon} loading={upload.isPending} disabled={source === 'file' && (!file || tooBig)}>
          {t('img_uploadAction')}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Library
// =======================================================================================

/** The stored image, through FlareHub; a placeholder when it has no preview. */
function Preview({ accountId, image, className }: { accountId: string; image: CfImage; className: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className={'flex items-center justify-center bg-kumo-tint text-kumo-subtle ' + className}><ImageIcon size={28} aria-hidden /></span>;
  return <img src={imagesApi.previewUrl(accountId, image.id)} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)}
    className={'bg-kumo-tint object-cover ' + className} />;
}

function ImageDetail({ accountId, image, canWrite, onDelete }: { accountId: string; image: CfImage; canWrite: boolean; onDelete: () => void }) {
  const { t } = useTranslation();
  const variants = useVariants(accountId);
  const publicVariants = new Set((variants.data?.variants ?? []).filter((variant) => variant.neverRequireSignedURLs).map((variant) => variant.id));
  const toggle = useMutation(optimistic(imagesKeys.list(accountId), (data: Pages, v: { signed: boolean }) =>
    mapImages(data, (item) => (item.id === image.id ? { ...item, requireSignedURLs: v.signed } : item)), {
    mutationFn: (v) => imagesApi.setSigned(accountId, image.id, v.signed),
    onSuccess: (_, v) => notify.success(v.signed ? t('img_signedOn') : t('img_signedOff'), image.filename ?? image.id),
    invalidate: [imagesKeys.image(accountId, image.id)],
  }));
  const meta = Object.entries(image.meta);
  return <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{image.filename ?? image.id}</span>
    {image.requireSignedURLs && <Badge variant="outline"><span className="inline-flex items-center gap-1"><LockSimpleIcon size={12} aria-hidden />{t('img_signed')}</span></Badge>}</span>}
    actions={canWrite && <RowActions actions={[{ label: t('img_delete'), icon: TrashIcon, danger: true, onSelect: onDelete }]} />}>
    <div className="grid gap-4 p-4">
      <a href={imagesApi.previewUrl(accountId, image.id)} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg" title={t('img_openOriginal')}>
        <Preview accountId={accountId} image={image} className="aspect-video w-full object-contain" />
      </a>
      <div className="grid gap-1">
        <Switch size="sm" label={t('img_requireSigned')} checked={image.requireSignedURLs} disabled={!canWrite || toggle.isPending}
          onCheckedChange={(on) => toggle.mutate({ signed: on })} />
        <p className="text-xs text-kumo-subtle">{image.requireSignedURLs ? t('img_signedOnHint') : t('img_requireSignedHint')}</p>
      </div>
      <DetailList items={[
        [t('img_id'), <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs">{image.id}</code><CopyButton text={image.id} size="xs" label={t('copy')} /></span>],
        [t('img_uploadedAt'), <IsoDate value={image.uploaded} />],
        Boolean(image.creator) && [t('img_creator'), image.creator],
        meta.length > 0 && [t('img_metadata'), <span className="grid gap-0.5">{meta.map(([key, value]) =>
          <span key={key} className="font-mono text-xs"><span className="text-kumo-subtle">{key}:</span> {typeof value === 'string' ? value : JSON.stringify(value)}</span>)}</span>],
      ]} />
    </div>
    <div className="grid gap-2 border-t border-kumo-hairline p-4">
      <h3 className="text-sm font-medium">{t('img_deliveryUrls')}</h3>
      {!image.variants.length && <p className="text-sm text-kumo-subtle">{t('img_noVariants')}</p>}
      {image.variants.map((variant) => <div key={variant.name} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
        <span className="flex items-center gap-2 text-xs font-medium">{variant.name}
          {image.requireSignedURLs && !publicVariants.has(variant.name) && <span className="font-normal text-kumo-subtle">{t('img_needsToken')}</span>}</span>
        <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-xs" title={variant.url}>{variant.url}</code>
          <CopyButton text={variant.url} size="xs" />
        </div>
      </div>)}
    </div>
  </Panel>;
}

function Library({ accountId, canWrite, onUpload }: { accountId: string; canWrite: boolean; onUpload: () => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const q = (search.q ?? '').trim();
  const list = useInfiniteQuery({
    queryKey: imagesKeys.list(accountId),
    queryFn: ({ pageParam, signal }) => imagesApi.list(accountId, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const loaded = list.data?.pages.flatMap((page) => page.images) ?? [];
  const needle = q.toLowerCase();
  const matches = needle ? loaded.filter((image) => image.id.toLowerCase().includes(needle) || (image.filename ?? '').toLowerCase().includes(needle)) : loaded;
  // The API has no name search: an ID not among the loaded images is looked up directly.
  const lookup = useQuery({
    queryKey: imagesKeys.image(accountId, q),
    queryFn: ({ signal }) => imagesApi.get(accountId, q, signal),
    enabled: Boolean(q) && !matches.length && !/\s/.test(q) && q.length >= 6 && list.isSuccess,
    retry: false,
  });
  const images = matches.length || !lookup.data ? matches : [lookup.data.image];
  const selected = images.find((image) => image.id === search.item) ?? images[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }), replace: true });
  const setQuery = (value: string) => void navigate({ search: (prev) => ({ ...prev, q: value || undefined, item: undefined }), replace: true });

  const remove = (image: CfImage) => {
    select(images.find((candidate) => candidate.id !== image.id)?.id);
    deleteWithUndo<Pages>({
      queryKey: imagesKeys.list(accountId),
      hide: (data) => mapImages(data, (item) => (item.id === image.id ? null : item)),
      message: t('ux_deleted', { name: image.filename ?? image.id }),
      commit: () => imagesApi.remove(accountId, image.id),
      invalidate: [imagesKeys.overview(accountId)],
    });
  };

  if (list.isPending) {
    return <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]"><SkeletonBlock className="h-96 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></div>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  if (!loaded.length) {
    return <div className="panel"><EmptyState primary icon={ImageIcon} title={t('img_none')} description={t('img_noneHint')}
      action={canWrite && <Button variant="primary" icon={UploadSimpleIcon} onClick={onUpload}>{t('img_upload')}</Button>} /></div>;
  }
  const searching = lookup.isFetching;
  return <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]">
    <section className="panel overflow-clip">
      <div className="flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-3 py-2">
        <SearchField value={search.q ?? ''} onChange={setQuery} placeholder={t('img_search')} />
        <span className="ml-auto text-xs text-kumo-subtle tabular-nums">
          {q ? t('img_matches', { count: images.length }) : t('img_loaded', { count: loaded.length })}
        </span>
      </div>
      {!images.length
        ? <EmptyState compact icon={MagnifyingGlassIcon} title={searching ? t('img_searching') : t('img_noMatch')}
          description={list.hasNextPage ? t('img_noMatchMore') : t('img_noMatchHint')} />
        : <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-3 p-3" aria-label={t('img_library')}>
          {images.map((image) => <li key={image.id}>
            <button type="button" onClick={() => select(image.id)} aria-current={image.id === selected?.id || undefined}
              className={'group grid w-full cursor-pointer gap-1.5 rounded-lg p-1.5 text-left ring-kumo-brand transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 '
                + (image.id === selected?.id ? 'bg-kumo-tint ring-2' : '')}>
              <span className="relative block overflow-hidden rounded-md">
                <Preview accountId={accountId} image={image} className="aspect-square w-full" />
                {image.requireSignedURLs && <span className="absolute top-1.5 right-1.5 rounded-full bg-kumo-base/90 p-1" title={t('img_signed')}>
                  <LockSimpleIcon size={12} aria-label={t('img_signed')} /></span>}
              </span>
              <span className="truncate text-xs font-medium" title={image.filename ?? image.id}>{image.filename ?? image.id}</span>
            </button>
          </li>)}
        </ul>}
      {!q && <LoadMore hasMore={Boolean(list.hasNextPage)} loading={list.isFetchingNextPage} onLoad={() => void list.fetchNextPage()} />}
    </section>
    <div className="grid min-w-0 content-start gap-4 lg:sticky lg:top-[calc(var(--fh-topbar-height)+1rem)]">
      {selected && <ImageDetail key={selected.id} accountId={accountId} image={selected} canWrite={canWrite} onDelete={() => remove(selected)} />}
    </div>
  </div>;
}

// =======================================================================================
// Variants
// =======================================================================================

function VariantDialog({ accountId, variant, onClose }: { accountId: string; variant?: ImageVariant; onClose: () => void }) {
  const { t } = useTranslation();
  const [id, setId] = useState(variant?.id ?? '');
  const [fit, setFit] = useState<ImageVariantFit>(variant?.fit ?? 'scale-down');
  const [width, setWidth] = useState(String(variant?.width ?? 1200));
  const [height, setHeight] = useState(String(variant?.height ?? 800));
  const [metadata, setMetadata] = useState<ImageVariantMetadata>(variant?.metadata ?? 'none');
  const [alwaysPublic, setAlwaysPublic] = useState(variant?.neverRequireSignedURLs ?? false);
  const values = { id, fit, width: Number(width), height: Number(height), metadata, neverRequireSignedURLs: alwaysPublic };
  const save = useMutation({
    mutationFn: async () => {
      const { id: name, ...fields } = CreateImageVariantSchema.parse(values);
      return variant ? (await imagesApi.updateVariant(accountId, variant.id, fields)).variant : (await imagesApi.createVariant(accountId, { id: name, ...fields })).variant;
    },
    onSuccess: async (saved) => {
      notify.success(t('saved'), saved.id);
      onClose();
      await queryClient.invalidateQueries({ queryKey: imagesKeys.variants(accountId) });
      await queryClient.invalidateQueries({ queryKey: imagesKeys.list(accountId) });
    },
  });
  const check = useFormCheck(CreateImageVariantSchema, values, save.error);
  const dirty = variant
    ? fit !== variant.fit || values.width !== variant.width || values.height !== variant.height || metadata !== variant.metadata || alwaysPublic !== variant.neverRequireSignedURLs
    : Boolean(id.trim());
  return <Modal title={variant ? t('img_editVariant', { name: variant.id }) : t('img_createVariant')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate())}>
      {!variant && <Input label={t('img_variantName')} value={id} autoFocus autoComplete="off" placeholder="thumbnail" description={t('img_variantNameHint')}
        onChange={(event) => setId(event.target.value)} {...check.field('id')} />}
      <Select label={t('img_fit')} value={fit} onChange={(next) => setFit(next as ImageVariantFit)} description={t('img_fitHint_' + fit)}
        options={IMAGE_VARIANT_FITS.map((value) => ({ value, label: t('img_fit_' + value) }))} />
      <div className="grid grid-cols-2 gap-3">
        <Input label={t('img_width')} type="number" min={1} inputMode="numeric" value={width} onChange={(event) => setWidth(event.target.value)} {...check.field('width')} />
        <Input label={t('img_height')} type="number" min={1} inputMode="numeric" value={height} onChange={(event) => setHeight(event.target.value)} {...check.field('height')} />
      </div>
      <Select label={t('img_metadataKeep')} value={metadata} onChange={(next) => setMetadata(next as ImageVariantMetadata)}
        options={IMAGE_VARIANT_METADATA.map((value) => ({ value, label: t('img_meta_' + value) }))} />
      <div className="grid gap-1">
        <Switch size="sm" label={t('img_alwaysPublic')} checked={alwaysPublic} onCheckedChange={setAlwaysPublic} />
        <p className="text-xs text-kumo-subtle">{t('img_alwaysPublicHint')}</p>
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={variant ? t('save') : t('img_createVariant')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function VariantsTab({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const variants = useVariants(accountId);
  const [editing, setEditing] = useState<ImageVariant | 'new' | null>(null);
  const remove = (variant: ImageVariant) => deleteWithUndo<{ variants: ImageVariant[] }>({
    queryKey: imagesKeys.variants(accountId),
    hide: (data) => ({ variants: data.variants.filter((item) => item.id !== variant.id) }),
    message: t('ux_deleted', { name: variant.id }),
    commit: () => imagesApi.removeVariant(accountId, variant.id),
    invalidate: [imagesKeys.list(accountId)],
  });
  const add = canWrite && <Button icon={PlusIcon} onClick={() => setEditing('new')}>{t('img_createVariant')}</Button>;
  if (variants.isError) return <ErrorNotice error={variants.error} retry={() => void variants.refetch()} />;
  const list = variants.data?.variants ?? [];
  return <Panel title={t('img_variants')} description={t('img_variantsHint')} actions={list.length > 0 && add}>
    {!variants.isPending && !list.length
      ? <EmptyState icon={SlidersIcon} title={t('img_noVariantsYet')} description={t('img_noVariantsYetHint')} action={add} />
      : <DataTable label={t('img_variants')} loading={variants.isPending} minWidth="40rem" columns={tableColumns(
        [t('img_variantName'), t('img_fit'), t('img_size'), t('img_metadataKeep'), t('img_alwaysPublic'), <span key="a" className="sr-only">{t('actions')}</span>],
        ['22%', '', '', '', '', '3.5rem'],
      )}>
        {list.map((variant) => <Table.Row key={variant.id}>
          <Table.Cell><code className="font-mono text-sm">{variant.id}</code></Table.Cell>
          <Table.Cell>{t('img_fit_' + variant.fit)}</Table.Cell>
          <Table.Cell className="tabular-nums">{variant.width} × {variant.height}</Table.Cell>
          <Table.Cell>{t('img_meta_' + variant.metadata)}</Table.Cell>
          <Table.Cell>{variant.neverRequireSignedURLs ? t('yes') : t('no')}</Table.Cell>
          <Table.Cell className="text-right">
            <RowActions actions={canWrite ? [
              { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(variant) },
              { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(variant) },
            ] : []} />
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {editing && canWrite && <VariantDialog key={editing === 'new' ? 'new' : editing.id} accountId={accountId}
      variant={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
  </Panel>;
}

// =======================================================================================
// Signing keys
// =======================================================================================

const KeyNameSchema = z.object({ name: ImageSigningKeyName });

function KeyDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (name: string, value: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => imagesApi.createKey(accountId, name.trim()),
    onSuccess: async (result) => {
      onCreated(result.key.name, result.value);
      await queryClient.invalidateQueries({ queryKey: imagesKeys.keys(accountId) });
    },
  });
  const check = useFormCheck(KeyNameSchema, { name }, create.error);
  return <Modal title={t('img_createKey')} description={t('img_createKeyHint')} onClose={onClose} busy={create.isPending} dirty={Boolean(name.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => create.mutate())}>
      <Input label={t('img_keyName')} value={name} autoFocus autoComplete="off" placeholder="partners" description={t('img_keyNameHint')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <FormActions submit={t('img_createKey')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function KeyRow({ accountId, name, canWrite, onDelete }: { accountId: string; name: string; canWrite: boolean; onDelete: () => void }) {
  const { t } = useTranslation();
  const reveal = useMutation({ mutationFn: () => imagesApi.revealKey(accountId, name) });
  return <li className="grid gap-3 px-4 py-3">
    <div className="flex items-center gap-2">
      <KeyIcon size={16} className="text-kumo-subtle" aria-hidden />
      <code className="font-mono text-sm font-medium">{name}</code>
      <span className="ml-auto">{canWrite && <RowActions actions={[{ label: t('img_deleteKey'), icon: TrashIcon, danger: true, onSelect: onDelete }]} />}</span>
    </div>
    {reveal.data
      ? <CopyRow label={t('img_keyValue')} value={reveal.data.value} />
      : <HiddenSecret label={t('img_keyValue')} canReveal={canWrite} onReveal={() => reveal.mutate()} pending={reveal.isPending} error={reveal.error}
        needsHint={t('img_revealNeedsWrite')} />}
  </li>;
}

function DeleteKeyDialog({ accountId, name, onClose }: { accountId: string; name: string; onClose: () => void }) {
  const { t } = useTranslation();
  const remove = useMutation({
    mutationFn: () => imagesApi.removeKey(accountId, name),
    onSuccess: async () => {
      notify.success(t('ux_deleted', { name }));
      onClose();
      await queryClient.invalidateQueries({ queryKey: imagesKeys.keys(accountId) });
    },
  });
  return <TypedConfirm title={t('img_deleteKeyTitle', { name })} name={name} action={t('img_deleteKey')} busy={remove.isPending} error={remove.error}
    description={<div className="grid gap-2"><p>{t('img_deleteKeyPrompt')}</p><p className="text-kumo-subtle">{t('img_deleteKeyLast')}</p></div>}
    onClose={onClose} onConfirm={() => remove.mutate()} />;
}

function KeysTab({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const keys = useQuery({ queryKey: imagesKeys.keys(accountId), queryFn: ({ signal }) => imagesApi.keys(accountId, signal) });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  if (keys.isPending) return <SkeletonBlock className="h-48 rounded-xl" />;
  if (keys.isError) return <ErrorNotice error={keys.error} retry={() => void keys.refetch()} />;
  return <Panel title={t('img_keys')} description={t('img_keysHint')}
    actions={canWrite && <Button icon={PlusIcon} onClick={() => setCreating(true)}>{t('img_createKey')}</Button>}>
    {!keys.data.keys.length
      ? <EmptyState icon={KeyIcon} title={t('img_noKeys')} description={t('img_noKeysHint')} />
      : <ul className="divide-y divide-kumo-hairline">
        {keys.data.keys.map((key) => <KeyRow key={key.name} accountId={accountId} name={key.name} canWrite={canWrite} onDelete={() => setDeleting(key.name)} />)}
      </ul>}
    {creating && canWrite && <KeyDialog accountId={accountId} onClose={() => setCreating(false)}
      onCreated={(name, value) => { setCreating(false); setCreated({ name, value }); }} />}
    {created && <OnceDialog title={t('img_keyCreated', { name: created.name })} description={t('img_keyCreatedHint')} onClose={() => setCreated(null)}
      warning={t('img_keyOnce')}>
      <CopyRow label={t('img_keyValue')} value={created.value} />
    </OnceDialog>}
    {deleting && canWrite && <DeleteKeyDialog accountId={accountId} name={deleting} onClose={() => setDeleting(null)} />}
  </Panel>;
}

// =======================================================================================
// Page
// =======================================================================================

function ImagesConsole({ accountId, view, onView, uploading, onUploading }: {
  accountId: string;
  view: View;
  onView: (view: View) => void;
  uploading: boolean;
  onUploading: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const overview = useOverview(accountId);
  if (overview.isPending) return <><SkeletonBlock className="h-28 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) return <ProductUnavailable product="Cloudflare Images" message={overview.data.message} notSubscribed={overview.data.notSubscribed} />;
  const count = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const { stats } = overview.data;
  return <>
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <AllowanceTile label={t('img_stored')} used={stats.current} limit={stats.allowed || null} format={count}
        hint={stats.allowed ? t('img_storedLeft', { count: Math.max(0, stats.allowed - stats.current), formatted: count(Math.max(0, stats.allowed - stats.current)) }) : undefined} />
    </div>
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as View)} tabs={VIEWS.map((value) => ({ value, label: t('img_tab_' + value) }))}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }} />
    {view === 'library' && <Library accountId={accountId} canWrite={canWrite} onUpload={() => onUploading(true)} />}
    {view === 'variants' && <VariantsTab accountId={accountId} canWrite={canWrite} />}
    {view === 'keys' && <KeysTab accountId={accountId} canWrite={canWrite} />}
    {uploading && canWrite && <UploadDialog accountId={accountId} onClose={() => onUploading(false)}
      onUploaded={(image) => {
        onUploading(false);
        void navigate({ search: (prev) => ({ account: prev.account, item: image.id }), replace: true });
      }} />}
  </>;
}

/** The header's upload button, gone where the account has no Images subscription. */
function UploadButton({ accountId, onClick }: { accountId: string; onClick: () => void }) {
  const { t } = useTranslation();
  const overview = useOverview(accountId);
  if (!overview.data?.available) return null;
  return <Button variant="primary" icon={UploadSimpleIcon} onClick={onClick}>{t('img_upload')}</Button>;
}

export function ImagesPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const view: View = VIEWS.find((value) => value === search.view) ?? 'library';
  const [uploading, setUploading] = useState(false);
  const onView = (next: View) => void navigate({ search: (prev) => ({ account: prev.account, view: next === 'library' ? undefined : next }), replace: true });
  return <AccountPage title={t('nav_images')} description={t('img_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(accountId, canWrite) => canWrite && view === 'library' && <UploadButton accountId={accountId} onClick={() => setUploading(true)} />}>
    {(accountId) => <ImagesConsole accountId={accountId} view={view} onView={onView} uploading={uploading} onUploading={setUploading} />}
  </AccountPage>;
}
