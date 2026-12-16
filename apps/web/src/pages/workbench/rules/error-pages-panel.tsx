import { Badge } from '@cloudflare/kumo/components/badge';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, ArrowSquareOutIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { Button } from '@cloudflare/kumo/components/button';
import { ERROR_ASSET_MAX_BYTES, ERROR_PAGE_SKIPPED_STATUSES, UpdateErrorPageSchema } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../../components/access';
import { Panel, RowActions, SkeletonRows } from '../../../components/layout';
import { CopyIconButton } from '../../../components/network-ui';
import { DateValue, ErrorNotice, FormActions, Modal } from '../../../components/ui';
import { formatBytes } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import { errorPageKeys, errorPagesApi, type ErrorPage, type ErrorPagesOverview } from '../../../lib/api-custom-errors';
import { useFormCheck } from '../../../lib/form-check';
import { describeError } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { changeWithUndo } from '../../../lib/undo';

const refresh = (zoneId: string) => queryClient.invalidateQueries({ queryKey: errorPageKeys.overview(zoneId) });

/**
 * Error Pages of a zone, under the custom error rules and assets: the pages Cloudflare serves for its own errors,
 * challenges and blocks. Each uses Cloudflare's default or a page fetched from a URL; fetch again, change the URL,
 * or return to the default page (recallable for a few seconds).
 */
export function ErrorPagesPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const overview = useQuery({ queryKey: errorPageKeys.overview(zoneId), queryFn: ({ signal }) => errorPagesApi.overview(zoneId, signal) });
  const [editing, setEditing] = useState<ErrorPage | null>(null);
  const name = (page: ErrorPage) => t('cep_page_' + page.id, { defaultValue: page.description || page.id });
  const skipped = new Intl.ListFormat(i18n.resolvedLanguage, { style: 'long', type: 'conjunction' }).format(ERROR_PAGE_SKIPPED_STATUSES.map(String));

  const refetch = useMutation({
    mutationFn: (page: ErrorPage) => errorPagesApi.update(zoneId, page.id, { state: 'customized', url: page.url }),
    onSuccess: (_, page) => {
      notify.success(t('cep_refetched', { name: name(page) }));
      void refresh(zoneId);
    },
    onError: (error, page) => notify.error(t('cep_refetchFailed', { name: name(page) }), describeError(error)),
  });

  const reset = (page: ErrorPage) => changeWithUndo<ErrorPagesOverview>({
    queryKey: errorPageKeys.overview(zoneId),
    hide: (cached) => ({ ...cached, pages: cached.pages.map((item) => item.id === page.id ? { ...item, state: 'default' } : item) }),
    commit: () => errorPagesApi.update(zoneId, page.id, { state: 'default' }),
    message: t('cep_resetDone', { name: name(page) }),
  });

  return <Panel title={t('cep_title')} description={t('cep_description', { statuses: skipped })}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={overview.isFetching} onClick={() => void overview.refetch()} />}>
    {overview.isPending ? <SkeletonRows rows={4} columns={5} />
      : overview.isError ? <div className="p-4"><ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></div>
        : <div className="overflow-x-auto">
          <Table layout="fixed" className="data-table min-w-[52rem] text-sm" aria-label={t('cep_title')}>
            <colgroup>
              <col className="w-[28%]" />
              <col className="w-28" />
              <col />
              <col className="w-56" />
              <col className="w-40" />
              <col className="w-14" />
            </colgroup>
            <Table.Header>
              <Table.Row>
                <Table.Head>{t('cep_colPage')}</Table.Head>
                <Table.Head>{t('cep_colState')}</Table.Head>
                <Table.Head>{t('cep_colSource')}</Table.Head>
                <Table.Head>{t('cep_colTokens')}</Table.Head>
                <Table.Head>{t('cep_colModified')}</Table.Head>
                <Table.Head><span className="sr-only">{t('moreActions')}</span></Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {overview.data.pages.map((page) => {
                const custom = page.state === 'customized';
                const busy = refetch.isPending && refetch.variables?.id === page.id;
                return <Table.Row key={page.id}>
                  <Table.Cell>
                    <span className="block truncate font-medium" title={name(page)}>{name(page)}</span>
                    <span className="block truncate text-xs text-kumo-subtle" title={t('cep_when_' + page.id, { defaultValue: '' })}>{t('cep_when_' + page.id, { defaultValue: '' })}</span>
                  </Table.Cell>
                  <Table.Cell>{custom ? <Badge variant="info">{t('cep_stateCustom')}</Badge> : <Badge variant="outline">{t('cep_stateDefault')}</Badge>}</Table.Cell>
                  <Table.Cell>
                    {custom && page.url
                      ? <a href={page.url} target="_blank" rel="noreferrer noopener" title={page.url}
                        className="flex min-w-0 items-center gap-1 font-mono text-xs text-kumo-link hover:underline">
                        <span className="truncate">{page.url}</span><ArrowSquareOutIcon size={12} className="shrink-0" aria-hidden />
                      </a>
                      : <span className="text-kumo-subtle">{t('cep_cloudflareDefault')}</span>}
                  </Table.Cell>
                  <Table.Cell>
                    {page.required_tokens.length
                      ? <span className="flex min-w-0 flex-wrap items-center gap-1">
                        {page.required_tokens.map((token) => <span key={token} className="inline-flex min-w-0 items-center gap-0.5">
                          <code className="truncate font-mono text-xs" title={token}>{token}</code>
                          <CopyIconButton text={token} label={t('cep_copyToken', { token })} />
                        </span>)}
                      </span>
                      : <span className="text-kumo-subtle">—</span>}
                  </Table.Cell>
                  <Table.Cell>{custom && page.modified_on ? <DateValue value={Date.parse(page.modified_on)} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                  <Table.Cell className="text-right">
                    <RowActions label={t('cep_actions', { name: name(page) })} actions={[
                      canWrite && !custom && { label: t('cep_useCustom'), icon: PencilSimpleIcon, onSelect: () => setEditing(page) },
                      canWrite && custom && { label: t('cep_refetch'), icon: ArrowsClockwiseIcon, disabled: busy, onSelect: () => refetch.mutate(page) },
                      canWrite && custom && { label: t('cep_changeUrl'), icon: PencilSimpleIcon, onSelect: () => setEditing(page) },
                      canWrite && custom && { label: t('cep_reset'), icon: ArrowCounterClockwiseIcon, separated: true, disabled: busy, onSelect: () => reset(page) },
                    ]} />
                  </Table.Cell>
                </Table.Row>;
              })}
            </Table.Body>
          </Table>
        </div>}
    {editing && canWrite && <ErrorPageDialog zoneId={zoneId} page={editing} name={name(editing)} onClose={() => setEditing(null)} />}
  </Panel>;
}

/** Use a custom page, or change its URL: Cloudflare fetches it on save. Lists what the page must hold. */
function ErrorPageDialog({ zoneId, page, name, onClose }: { zoneId: string; page: ErrorPage; name: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [url, setUrl] = useState(page.url);
  const save = useMutation({
    mutationFn: (value: string) => errorPagesApi.update(zoneId, page.id, { state: 'customized', url: value }),
    onSuccess: () => {
      notify.success(t('cep_saved', { name }));
      onClose();
      void refresh(zoneId);
    },
  });
  const values = { state: 'customized' as const, url };
  const check = useFormCheck(UpdateErrorPageSchema, values, save.error, { fields: ['url'] });
  const tokens = page.required_tokens;

  return <Modal title={t('cep_dialogTitle', { name })} description={t('cep_dialogDescription')} busy={save.isPending}
    dirty={url !== page.url} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate(url.trim()))}>
      <Input label={t('cep_url')} type="url" className="w-full" maxLength={2048} autoComplete="off" spellCheck={false} autoFocus
        value={url} placeholder="https://example.com/errors/blocked.html" description={t('cep_urlHint')}
        onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />
      <div className="grid gap-2 rounded-lg border border-kumo-line bg-kumo-elevated p-3 text-sm">
        <span className="font-medium">{t('cep_requirements')}</span>
        <ul className="grid list-disc gap-1 pl-5 text-kumo-subtle">
          {tokens.length > 0 && <li>
            {t('cep_reqTokens', { count: tokens.length })}{' '}
            {tokens.map((token) => <span key={token} className="inline-flex items-center gap-0.5 align-middle">
              <code className="font-mono text-xs text-kumo-default">{token}</code>
              <CopyIconButton text={token} label={t('cep_copyToken', { token })} />
            </span>)}
          </li>}
          <li>{t('cep_reqHead')}</li>
          <li>{t('cep_reqSize', { max: formatBytes(ERROR_ASSET_MAX_BYTES, i18n.resolvedLanguage) })}</li>
          <li>{t('cep_reqReferrer')}</li>
        </ul>
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('cep_saveAndFetch')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}
