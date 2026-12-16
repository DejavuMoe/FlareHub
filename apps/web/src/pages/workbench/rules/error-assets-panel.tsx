import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, ArrowSquareOutIcon, FileHtmlIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { CreateErrorAssetSchema, ERROR_ASSET_MAX_BYTES, UpdateErrorAssetSchema } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../../components/access';
import { EmptyState, Panel, RowActions, SkeletonRows, Toolbar } from '../../../components/layout';
import { QuotaBar, QuotaCount } from '../../../components/rules-ui';
import { Bytes } from '../../../components/storage-ui';
import { DateValue, ErrorNotice, FormActions, Modal } from '../../../components/ui';
import { formatBytes } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import { errorAssetKeys, errorAssetsApi, type ErrorAsset, type ErrorAssetsOverview } from '../../../lib/api-custom-errors';
import { describeError } from '../../../lib/optimistic';
import { useFormCheck } from '../../../lib/form-check';
import { notify } from '../../../lib/toast';
import { deleteWithUndo } from '../../../lib/undo';

const refresh = (zoneId: string) => queryClient.invalidateQueries({ queryKey: errorAssetKeys.overview(zoneId) });

/**
 * Custom error assets of a zone, under the custom error rules: pages Cloudflare fetches from a URL and stores, with
 * which rules serve each. Add, fetch again, edit and delete (refused while a rule serves the asset).
 */
export function ErrorAssetsPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const overview = useQuery({ queryKey: errorAssetKeys.overview(zoneId), queryFn: ({ signal }) => errorAssetsApi.overview(zoneId, signal) });
  const [editing, setEditing] = useState<ErrorAsset | 'new' | null>(null);
  const data = overview.data;
  const atQuota = Boolean(data && data.assets.length >= data.limit);
  const fmt = (bytes: number) => formatBytes(bytes, i18n.resolvedLanguage);

  const refetch = useMutation({
    mutationFn: (asset: ErrorAsset) => errorAssetsApi.update(zoneId, asset.name, { description: asset.description, url: asset.url }),
    onSuccess: ({ asset }) => {
      notify.success(t('cer_refetched', { name: asset.name }), asset.size_bytes !== null ? t('cer_refetchedSize', { size: fmt(asset.size_bytes) }) : undefined);
      void refresh(zoneId);
    },
    onError: (error, asset) => notify.error(t('cer_refetchFailed', { name: asset.name }), describeError(error)),
  });

  const remove = (asset: ErrorAsset) => deleteWithUndo<ErrorAssetsOverview>({
    queryKey: errorAssetKeys.overview(zoneId),
    hide: (cached) => ({ ...cached, assets: cached.assets.filter((item) => item.name !== asset.name) }),
    commit: () => errorAssetsApi.remove(zoneId, asset.name),
    message: t('ux_deleted', { name: asset.name }),
  });

  const add = canWrite && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!data || atQuota}
    title={atQuota && data ? t('cer_quotaReached', { limit: data.limit }) : undefined} onClick={() => setEditing('new')}>{t('cer_add')}</Button>;
  const empty = Boolean(data && !data.assets.length);

  return <Panel title={t('cer_title')} description={t('cer_description', { max: fmt(ERROR_ASSET_MAX_BYTES) })} actions={<>
    <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={overview.isFetching} onClick={() => void overview.refetch()} />
    {!empty && add}
  </>}>
    {overview.isPending ? <SkeletonRows rows={2} columns={5} />
      : overview.isError ? <div className="p-4"><ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></div>
        : <>
          <Toolbar end={<span className="inline-flex items-center gap-2">
            <span className="text-xs text-kumo-subtle">{t('cer_quota')}</span>
            <span className="w-24"><QuotaBar used={data!.assets.length} limit={data!.limit} label={t('cer_quota')} /></span>
            <QuotaCount used={data!.assets.length} limit={data!.limit} />
          </span>} />
          {empty
            ? <EmptyState compact icon={FileHtmlIcon} title={t('cer_emptyTitle')} description={t(canWrite ? 'cer_emptyDescription' : 'cer_emptyReadOnly')}
              action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('cer_add')}</Button>} />
            : <div className="overflow-x-auto">
              <Table layout="fixed" className="data-table min-w-[48rem] text-sm" aria-label={t('cer_title')}>
                <colgroup>
                  <col className="w-[26%]" />
                  <col />
                  <col className="w-24" />
                  <col className="w-40" />
                  <col className="w-32" />
                  <col className="w-14" />
                </colgroup>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>{t('cer_colName')}</Table.Head>
                    <Table.Head>{t('cer_colUrl')}</Table.Head>
                    <Table.Head>{t('cer_colSize')}</Table.Head>
                    <Table.Head>{t('cer_colFetched')}</Table.Head>
                    <Table.Head>{t('cer_colUsedBy')}</Table.Head>
                    <Table.Head><span className="sr-only">{t('moreActions')}</span></Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data!.assets.map((asset) => {
                    const uses = data!.uses.filter((use) => use.asset === asset.name);
                    const busy = refetch.isPending && refetch.variables?.name === asset.name;
                    return <Table.Row key={asset.name}>
                      <Table.Cell>
                        <span className="block truncate font-mono text-sm font-medium" title={asset.name}>{asset.name}</span>
                        {asset.description && <span className="block truncate text-xs text-kumo-subtle" title={asset.description}>{asset.description}</span>}
                      </Table.Cell>
                      <Table.Cell>
                        <a href={asset.url} target="_blank" rel="noreferrer noopener" title={asset.url}
                          className="flex min-w-0 items-center gap-1 font-mono text-xs text-kumo-link hover:underline">
                          <span className="truncate">{asset.url}</span><ArrowSquareOutIcon size={12} className="shrink-0" aria-hidden />
                        </a>
                      </Table.Cell>
                      <Table.Cell><Bytes value={asset.size_bytes} /></Table.Cell>
                      <Table.Cell>{asset.last_updated ? <DateValue value={Date.parse(asset.last_updated)} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                      <Table.Cell>
                        {uses.length
                          ? <span title={uses.map((use) => use.description || use.ruleId).join('\n')}>{t('cer_rules', { count: uses.length })}</span>
                          : <span className="text-kumo-subtle">{t('cer_unused')}</span>}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        <RowActions label={t('cer_actions', { name: asset.name })} actions={[
                          canWrite && { label: t('cer_refetch'), icon: ArrowsClockwiseIcon, disabled: busy, onSelect: () => refetch.mutate(asset) },
                          canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(asset) },
                          canWrite && { label: uses.length ? t('cer_deleteInUse', { count: uses.length }) : t('delete'), icon: TrashIcon, danger: true,
                            separated: true, disabled: uses.length > 0 || busy, onSelect: () => remove(asset) },
                        ]} />
                      </Table.Cell>
                    </Table.Row>;
                  })}
                </Table.Body>
              </Table>
            </div>}
        </>}
    {editing && canWrite && <AssetDialog zoneId={zoneId} asset={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
  </Panel>;
}

/** Add an asset (name, description, URL) or change one; saving makes Cloudflare fetch the page. */
function AssetDialog({ zoneId, asset, onClose }: { zoneId: string; asset?: ErrorAsset; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState(asset?.description ?? '');
  const [url, setUrl] = useState(asset?.url ?? '');
  const save = useMutation({
    mutationFn: (input: { name: string; description: string; url: string }) => asset
      ? errorAssetsApi.update(zoneId, asset.name, { description: input.description, url: input.url })
      : errorAssetsApi.create(zoneId, input),
    onSuccess: ({ asset: saved }) => {
      notify.success(t(asset ? 'cer_saved' : 'cer_created', { name: saved.name }),
        saved.size_bytes !== null ? t('cer_refetchedSize', { size: formatBytes(saved.size_bytes, i18n.resolvedLanguage) }) : undefined);
      onClose();
      void refresh(zoneId);
    },
  });
  const values = { name: asset?.name ?? name, description, url };
  const check = useFormCheck(asset ? UpdateErrorAssetSchema : CreateErrorAssetSchema, values, save.error, { fields: ['name', 'description', 'url'] });
  const dirty = Boolean(name.trim()) || description !== (asset?.description ?? '') || url !== (asset?.url ?? '');

  return <Modal title={asset ? t('cer_editTitle', { name: asset.name }) : t('cer_addTitle')} description={t('cer_dialogDescription')}
    busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate({ name: values.name.trim(), description: description.trim(), url: url.trim() }))}>
      {!asset && <Input label={t('cer_name')} className="w-full font-mono" maxLength={200} autoComplete="off" spellCheck={false} autoFocus
        value={name} placeholder="maintenance_page" description={t('cer_nameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />}
      <Input label={t('cer_url')} type="url" className="w-full" maxLength={2048} autoComplete="off" spellCheck={false} autoFocus={Boolean(asset)}
        value={url} placeholder="https://example.com/errors/500.html" description={t('cer_urlHint')}
        onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />
      <Input label={t('description')} className="w-full" maxLength={500} value={description} placeholder={t('cer_descriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={asset ? t('cer_saveAndFetch') : t('cer_add')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}
