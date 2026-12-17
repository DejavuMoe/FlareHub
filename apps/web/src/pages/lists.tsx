import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowRightIcon, ArrowsClockwiseIcon, DownloadSimpleIcon, ListBulletsIcon, PencilSimpleIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import {
  CreateListSchema, LIST_DELETE_PER_REQUEST, LIST_EXPRESSION_FIELD, LIST_KINDS, REDIRECT_STATUS_CODES, UpdateListSchema, listItemKey, listItemSchema,
  type ListItemInput, type ListKind, type RedirectStatusCode,
} from '@flarehub/shared';
import { useInfiniteQuery, useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable, LoadMore } from '../components/data-table';
import {
  DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SearchField, SkeletonBlock, SkeletonRows, SplitView, Toolbar, TypedConfirm,
} from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { SelectAll, Truncate, useDebounced } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Segmented, downloadText } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { listKeys, listsApi, type ListOperation, type ListsOverview, type RuleList, type RuleListItem } from '../lib/api-lists';
import { useFormCheck, issueText } from '../lib/form-check';
import { itemValue, itemsToCsv, parsePasted } from '../lib/lists-model';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/lists');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Item writes finish asynchronously at Cloudflare; the server waits a few seconds, this waits out the rest. */
async function applied(accountId: string, operation: ListOperation): Promise<void> {
  let current = operation;
  for (let attempt = 0; current.status !== 'completed' && attempt < 60; attempt++) {
    if (current.status === 'failed') throw new Error(current.error || 'failed');
    await sleep(1000);
    current = (await listsApi.operation(accountId, current.id)).operation;
  }
  if (current.status === 'failed') throw new Error(current.error || 'failed');
}

const refreshList = (accountId: string, listId: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: listKeys.overview(accountId) }),
  queryClient.invalidateQueries({ queryKey: listKeys.itemsOf(accountId, listId) }),
]);

/** The request field a list of each kind is matched against in a rule expression. */

function KindBadge({ kind }: { kind: ListKind }) {
  const { t } = useTranslation();
  return <Badge variant={kind === 'redirect' ? 'outline' : 'secondary'}>{t('ls_kind_' + kind)}</Badge>;
}

// =======================================================================================
// Create / describe a list
// =======================================================================================

/** Why a list of `kind` cannot be created on this account, if it cannot. */
function blockedKind(overview: ListsOverview, kind: ListKind): 'plan' | 'full' | null {
  if (!overview.quota.kinds.includes(kind)) return 'plan';
  const redirect = kind === 'redirect';
  const used = overview.lists.filter((list) => (list.kind === 'redirect') === redirect).length;
  return used >= (redirect ? overview.quota.redirect : overview.quota.custom).lists ? 'full' : null;
}

function CreateListDialog({ accountId, overview, onClose, onCreated }: {
  accountId: string;
  overview: ListsOverview;
  onClose: () => void;
  onCreated: (list: RuleList) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ListKind>(() => LIST_KINDS.find((value) => !blockedKind(overview, value)) ?? 'ip');
  const [description, setDescription] = useState('');
  const blocked = blockedKind(overview, kind);
  const quota = kind === 'redirect' ? overview.quota.redirect : overview.quota.custom;
  const create = useMutation({
    mutationFn: (input: { name: string; kind: ListKind; description: string }) => listsApi.create(accountId, input),
    onSuccess: async ({ list }) => {
      notify.success(t('ls_created'), list.name);
      await queryClient.invalidateQueries({ queryKey: listKeys.overview(accountId) });
      onCreated(list);
    },
  });
  const check = useFormCheck(CreateListSchema, { name, kind, description }, create.error);
  return <Modal title={t('ls_create')} onClose={onClose} busy={create.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => { if (!blocked) create.mutate(input); })}>
      <Input label={t('name')} required maxLength={50} value={name} autoComplete="off" spellCheck={false}
        placeholder="office_networks" description={t('ls_nameHint')}
        onChange={(event) => setName(event.target.value.toLowerCase().replace(/[\s-]+/g, '_'))} {...check.field('name')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">{t('ls_kind')}</span>
        <Segmented label={t('ls_kind')} size="base" value={kind} onChange={setKind} fullWidth
          options={LIST_KINDS.map((value) => ({ value, label: t('ls_kind_' + value) }))} />
        {blocked ? <p className="text-xs text-kumo-danger" role="status">
          {blocked === 'plan' ? t('ls_kindEnterprise') : t(kind === 'redirect' ? 'ls_redirectQuotaFull' : 'ls_customQuotaFull', { count: quota.lists })}
        </p> : <p className="text-xs text-kumo-subtle">{t('ls_kindHint_' + kind)}</p>}
      </div>
      <Input label={t('description')} maxLength={500} value={description} onChange={(event) => setDescription(event.target.value)}
        {...check.field('description')} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <FormActions submit={t('ls_create')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function DescriptionDialog({ accountId, list, onClose }: { accountId: string; list: RuleList; onClose: () => void }) {
  const { t } = useTranslation();
  const [description, setDescription] = useState(list.description);
  const save = useMutation({
    mutationFn: (value: string) => listsApi.update(accountId, list.id, value),
    onSuccess: async () => {
      notify.success(t('saved'));
      onClose();
      await queryClient.invalidateQueries({ queryKey: listKeys.overview(accountId) });
    },
  });
  const check = useFormCheck(UpdateListSchema, { description }, save.error);
  return <Modal title={t('ls_editDescription', { name: list.name })} onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input.description))}>
      <Input label={t('description')} maxLength={500} value={description} autoFocus onChange={(event) => setDescription(event.target.value)}
        {...check.field('description')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Add or edit items
// =======================================================================================

type Draft = {
  value: string;
  comment: string;
  includeRoot: boolean;
  target: string;
  status: RedirectStatusCode;
  includeSubdomains: boolean;
  subpathMatching: boolean;
  preserveQuery: boolean;
  preserveSuffix: boolean;
};

function draftOf(item?: RuleListItem): Draft {
  const redirect = item?.redirect;
  return {
    value: item ? itemValue(item) : '',
    comment: item?.comment ?? '',
    includeRoot: item?.hostname ? item.hostname.exclude_exact_hostname === false : false,
    target: redirect?.target_url ?? '',
    status: redirect?.status_code ?? 301,
    includeSubdomains: redirect?.include_subdomains ?? false,
    subpathMatching: redirect?.subpath_matching ?? false,
    preserveQuery: redirect?.preserve_query_string ?? false,
    preserveSuffix: redirect?.preserve_path_suffix ?? true,
  };
}

function draftInput(kind: ListKind, draft: Draft): unknown {
  const comment = draft.comment;
  if (kind === 'ip') return { ip: draft.value, comment };
  if (kind === 'asn') {
    const digits = draft.value.trim().replace(/^AS/i, '');
    return { asn: /^\d+$/.test(digits) ? Number(digits) : undefined, comment };
  }
  if (kind === 'hostname') {
    const wildcard = draft.value.trim().startsWith('*.');
    return { hostname: { url_hostname: draft.value, ...(wildcard ? { exclude_exact_hostname: !draft.includeRoot } : {}) }, comment };
  }
  return {
    redirect: {
      source_url: draft.value, target_url: draft.target, status_code: draft.status, include_subdomains: draft.includeSubdomains,
      subpath_matching: draft.subpathMatching, preserve_query_string: draft.preserveQuery,
      ...(draft.subpathMatching ? { preserve_path_suffix: draft.preserveSuffix } : {}),
    },
    comment,
  };
}

/** Field paths of a single item, for `useFormCheck`. */
const ITEM_FIELDS: Record<ListKind, string[]> = {
  ip: ['ip', 'comment'],
  asn: ['asn', 'comment'],
  hostname: ['hostname', 'comment'],
  redirect: ['redirect', 'comment'],
};
const VALUE_PATH: Record<ListKind, string> = { ip: 'ip', asn: 'asn', hostname: 'hostname.url_hostname', redirect: 'redirect.source_url' };

/** Whether two items have the same value, i.e. one replaces the other when added. */
const sameValue = (a: ListItemInput | RuleListItem, b: ListItemInput | RuleListItem) =>
  listItemKey(a).toLowerCase() === listItemKey(b).toLowerCase();

function ItemDialog({ accountId, list, item, onClose }: { accountId: string; list: RuleList; item?: RuleListItem; onClose: () => void }) {
  const { t } = useTranslation();
  const kind = list.kind;
  const schema = listItemSchema(kind);
  const [mode, setMode] = useState<'one' | 'paste'>('one');
  const [draft, setDraft] = useState(() => draftOf(item));
  const [pasted, setPasted] = useState('');
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const parsed = useMemo(() => parsePasted(kind, pasted), [kind, pasted]);
  const values = draftInput(kind, draft);
  const drafted = schema.safeParse(values);
  const renamed = Boolean(item && drafted.success && !sameValue(drafted.data, item));

  const save = useMutation({
    mutationFn: async (items: ListItemInput[]) => {
      const { operation } = await listsApi.addItems(accountId, list.id, items);
      await applied(accountId, operation);
      // A changed value is a different item: the old one goes once the new one is in.
      if (item && items.length === 1 && !sameValue(items[0]!, item)) {
        const removal = await listsApi.removeItems(accountId, list.id, [item.id]);
        await applied(accountId, removal.operation);
      }
      return items.length;
    },
    onSuccess: async (count) => {
      notify.success(item ? t('saved') : t('ls_itemsAdded', { count }), list.name);
      onClose();
      await refreshList(accountId, list.id);
    },
  });

  const check = useFormCheck(schema, values, save.error, { fields: ITEM_FIELDS[kind] });
  const field = (path: string) => check.field(path);
  const valueField = field(VALUE_PATH[kind]);
  const wildcard = kind === 'hostname' && draft.value.trim().startsWith('*.');
  const pasteProblems = parsed.problems.slice(0, 8);

  const submitPaste = (event: FormEvent) => {
    event.preventDefault();
    if (parsed.items.length && !parsed.problems.length) save.mutate(parsed.items);
  };

  return <Modal title={item ? t('ls_editItem') : t('ls_addItems', { name: list.name })} size={kind === 'redirect' || mode === 'paste' ? 'xl' : 'lg'}
    onClose={onClose} busy={save.isPending}>
    {!item && <Segmented className="mb-4" label={t('ls_addMode')} value={mode} onChange={setMode}
      options={[{ value: 'one', label: t('ls_addOne') }, { value: 'paste', label: t('ls_addPaste') }]} />}
    {mode === 'one'
      ? <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate([input]))}>
        {kind === 'redirect' ? <>
          <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
            <Input label={t('ls_sourceUrl')} required value={draft.value} spellCheck={false} placeholder="example.com/old-path"
              onChange={(event) => set('value', event.target.value)} {...valueField} />
            <ArrowRightIcon size={16} className="mt-9 hidden text-kumo-subtle sm:block" aria-hidden />
            <Input label={t('ls_targetUrl')} required value={draft.target} spellCheck={false} placeholder="https://example.com/new-path"
              onChange={(event) => set('target', event.target.value)} {...field('redirect.target_url')} />
          </div>
          <Select label={t('ls_statusCode')} value={String(draft.status)} onChange={(value) => set('status', Number(value) as RedirectStatusCode)}
            options={REDIRECT_STATUS_CODES.map((code) => ({ value: String(code), label: t('ls_status_' + code) }))} />
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{t('ls_redirectOptions')}</legend>
            <Checkbox label={t('ls_includeSubdomains')} checked={draft.includeSubdomains} onCheckedChange={(on) => set('includeSubdomains', Boolean(on))} />
            <Checkbox label={t('ls_subpathMatching')} checked={draft.subpathMatching} onCheckedChange={(on) => set('subpathMatching', Boolean(on))} />
            {draft.subpathMatching && <div className="pl-6"><Checkbox label={t('ls_preserveSuffix')} checked={draft.preserveSuffix}
              onCheckedChange={(on) => set('preserveSuffix', Boolean(on))} /></div>}
            <Checkbox label={t('ls_preserveQuery')} checked={draft.preserveQuery} onCheckedChange={(on) => set('preserveQuery', Boolean(on))} />
          </fieldset>
        </> : <Input label={t('ls_value_' + kind)} required value={draft.value} spellCheck={false} autoFocus
          placeholder={t('ls_placeholder_' + kind)} onChange={(event) => set('value', event.target.value)} {...valueField} />}
        {wildcard && <Checkbox label={t('ls_includeRoot', { root: draft.value.trim().slice(2) || 'example.com' })} checked={draft.includeRoot}
          onCheckedChange={(on) => set('includeRoot', Boolean(on))} />}
        <Input label={t('ls_comment')} maxLength={500} value={draft.comment} onChange={(event) => set('comment', event.target.value)} {...field('comment')} />
        {renamed && <p className="text-xs text-kumo-subtle">{t('ls_valueChanged')}</p>}
        <ErrorNotice error={save.error} fields={check.shownAt} />
        <FormActions submit={item ? t('save') : t('ls_addItem')} onClose={onClose} busy={save.isPending} />
      </form>
      : <form className="grid gap-3" noValidate onSubmit={submitPaste}>
        <InputArea label={t('ls_pasteLabel')} className="fh-mono min-h-56 text-xs leading-5" rows={10} spellCheck={false} value={pasted} autoFocus
          placeholder={t('ls_pasteExample_' + kind)} description={t('ls_pasteHint_' + kind)} onChange={(event) => setPasted(event.target.value)}
          aria-invalid={parsed.problems.length ? true : undefined} />
        {pasteProblems.length > 0 && <Banner variant="error" size="sm" description={<div className="grid gap-1">
          <p className="font-medium">{t('ls_pasteProblems', { count: parsed.problems.length })}</p>
          <ul className="grid gap-0.5 text-xs">
            {pasteProblems.map((problem) => <li key={problem.line} className="break-words">
              <span className="font-medium tabular-nums">{t('ls_line', { line: problem.line })}</span>{' '}
              <code className="mr-1.5">{problem.text.length > 60 ? problem.text.slice(0, 57) + '…' : problem.text}</code>
              {problem.issues[0] ? issueText(t, problem.issues[0]) : null}
            </li>)}
          </ul>
        </div>} />}
        {pasted.trim() !== '' && !parsed.problems.length && <p className="text-sm text-kumo-subtle">{t('ls_pasteReady', { count: parsed.items.length })}</p>}
        <ErrorNotice error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!parsed.items.length || parsed.problems.length > 0}>
            {t('ls_addCount', { count: parsed.items.length })}
          </Button>
        </div>
      </form>}
  </Modal>;
}

// =======================================================================================
// Items
// =======================================================================================

type ItemPages = InfiniteData<{ items: RuleListItem[]; cursor: string | null }>;

function RedirectCell({ item }: { item: RuleListItem }) {
  const { t } = useTranslation();
  const redirect = item.redirect!;
  const details = [
    String(redirect.status_code ?? 301),
    redirect.include_subdomains && t('ls_flag_subdomains'),
    redirect.subpath_matching && t('ls_flag_subpath'),
    redirect.subpath_matching && redirect.preserve_path_suffix !== false && t('ls_flag_suffix'),
    redirect.preserve_query_string && t('ls_flag_query'),
  ].filter((detail): detail is string => Boolean(detail));
  return <div className="grid min-w-0 gap-0.5">
    <Truncate mono text={redirect.source_url} />
    <span className="flex min-w-0 items-center gap-1.5"><ArrowRightIcon size={12} className="shrink-0 text-kumo-subtle" aria-label={t('ls_targetUrl')} />
      <Truncate mono text={redirect.target_url} /></span>
    <span className="truncate text-xs text-kumo-subtle" title={details.join(' · ')}>{details.join(' · ')}</span>
  </div>;
}

function ItemsPanel({ accountId, list, canWrite }: { accountId: string; list: RuleList; canWrite: boolean }) {
  const { t, i18n } = useTranslation();
  const [input, setInput] = useState('');
  const search = useDebounced(input.trim());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<{ item?: RuleListItem } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear the selection when the listing changes
  useEffect(() => setSelected(new Set()), [search, list.id]);

  const items = useInfiniteQuery({
    queryKey: listKeys.items(accountId, list.id, search),
    queryFn: ({ pageParam, signal }) => listsApi.items(accountId, list.id, { cursor: pageParam, search: search || undefined }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const rows = items.data?.pages.flatMap((page) => page.items) ?? [];
  const count = selected.size;
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  const remove = (targets: RuleListItem[]) => {
    const gone = new Set(targets.map((item) => item.id));
    setSelected(new Set());
    deleteWithUndo<ItemPages>({
      queryKey: listKeys.items(accountId, list.id, search),
      hide: (data) => ({ ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => !gone.has(item.id)) })) }),
      message: targets.length === 1 ? t('ux_deleted', { name: itemValue(targets[0]!) }) : t('ux_deletedCount', { count: targets.length }),
      commit: async () => {
        const { operation } = await listsApi.removeItems(accountId, list.id, [...gone]);
        await applied(accountId, operation);
      },
      invalidate: [listKeys.overview(accountId), listKeys.itemsOf(accountId, list.id)],
    });
  };

  const toggle = (id: string, on: boolean) => setSelected((current) => {
    const next = new Set(current);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  const valueHeader = t('ls_value_' + list.kind);
  const columns = [
    { header: canWrite ? <SelectAll label={t('selectAll')} total={rows.length} selected={count}
      onChange={(all) => setSelected(all ? new Set(rows.slice(0, LIST_DELETE_PER_REQUEST).map((item) => item.id)) : new Set())} /> : null, width: '2.75rem' },
    { header: list.kind === 'redirect' ? t('ls_redirect') : valueHeader },
    { header: t('ls_comment'), width: list.kind === 'redirect' ? '18%' : '36%' },
    { header: t('ls_modified'), width: '10.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={t('ls_items')} description={t('ls_itemsHint_' + list.kind)}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({})}>{t('ls_addItem')}</Button>}>
    <Toolbar end={<>
      {canWrite && count > 0 && <>
        <span className="text-sm text-kumo-subtle">{t('selectedCount', { count })}</span>
        <Button size="sm" variant="secondary-destructive" icon={TrashIcon} onClick={() => remove(rows.filter((item) => selected.has(item.id)))}>{t('delete')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>{t('clearSelection')}</Button>
      </>}
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={items.isFetching && !items.isFetchingNextPage}
        onClick={() => void items.refetch()} />
    </>}>
      <SearchField value={input} onChange={setInput} placeholder={t('ls_searchItems_' + list.kind)} label={t('ls_searchItems')} className="w-full sm:w-80" />
    </Toolbar>
    {items.isPending ? <SkeletonRows rows={6} columns={4} />
      : items.isError ? <PanelError error={items.error} retry={() => void items.refetch()} />
        : <DataTable label={t('ls_items')} columns={columns} empty={rows.length ? undefined : <EmptyState compact icon={ListBulletsIcon}
          title={t(search ? 'ls_noMatches' : 'ls_noItems')} description={search ? t('ls_noMatchesHint', { search }) : t('ls_noItemsHint_' + list.kind)}
          action={search ? <Button size="sm" onClick={() => setInput('')}>{t('ux_clearFilters')}</Button>
            : canWrite ? <Button size="sm" icon={PlusIcon} onClick={() => setDialog({})}>{t('ls_addItem')}</Button> : undefined} />}>
          {rows.map((item) => <Table.Row key={item.id} data-selected={selected.has(item.id) || undefined}>
            <Table.Cell>{canWrite && <Checkbox aria-label={t('sto_selectItem', { name: itemValue(item) })} checked={selected.has(item.id)}
              disabled={!selected.has(item.id) && count >= LIST_DELETE_PER_REQUEST} onCheckedChange={(on) => toggle(item.id, Boolean(on))} />}</Table.Cell>
            <Table.Cell>{item.redirect ? <RedirectCell item={item} />
              : <span className="flex min-w-0 items-center gap-2"><Truncate mono text={itemValue(item)} />
                {item.hostname?.url_hostname.startsWith('*.') && <Badge variant="outline">
                  {t(item.hostname.exclude_exact_hostname === false ? 'ls_withRoot' : 'ls_subdomainsOnly')}</Badge>}</span>}</Table.Cell>
            <Table.Cell>{item.comment ? <Truncate text={item.comment} className="text-kumo-subtle" /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
            <Table.Cell><IsoDate value={item.modified_on ?? item.created_on} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ item }) },
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove([item]) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {!items.isPending && !items.isError && <LoadMore hasMore={Boolean(items.hasNextPage)} loading={items.isFetchingNextPage}
      onLoad={() => void items.fetchNextPage()} summary={rows.length ? t('ls_shownOf', { shown: fmt(rows.length), total: fmt(list.num_items), count: list.num_items }) : undefined} />}
    {dialog && <ItemDialog accountId={accountId} list={list} item={dialog.item} onClose={() => setDialog(null)} />}
  </Panel>;
}

// =======================================================================================
// A list, and the console
// =======================================================================================

function ListDetail({ accountId, list, canWrite, onEdit, onDelete }: {
  accountId: string;
  list: RuleList;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      const all: RuleListItem[] = [];
      let cursor: string | undefined;
      do {
        const page = await listsApi.items(accountId, list.id, { cursor });
        all.push(...page.items);
        cursor = page.cursor ?? undefined;
      } while (cursor);
      downloadText(`${list.name}.csv`, itemsToCsv(list.kind, all), 'text/csv');
    } catch (error) {
      notify.error(t('ls_exportFailed'), error instanceof Error ? error.message : undefined);
    } finally {
      setExporting(false);
    }
  };
  const reference = list.kind === 'redirect' ? null : `${LIST_EXPRESSION_FIELD[list.kind]} in $${list.name}`;
  const used = list.num_referencing_filters;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate font-mono" title={list.name}>{list.name}</span><KindBadge kind={list.kind} /></span>}
      description={list.description || undefined}
      actions={<>
        <Button size="sm" icon={DownloadSimpleIcon} loading={exporting} disabled={!list.num_items} onClick={() => void exportCsv()}>{t('ls_exportCsv')}</Button>
        <RowActions actions={[
          canWrite && { label: t('ls_editDescriptionAction'), icon: PencilSimpleIcon, onSelect: onEdit },
          canWrite && { label: t('ls_delete'), icon: TrashIcon, danger: true, separated: true, disabled: used > 0, onSelect: onDelete },
        ]} />
      </>}>
      <div className="px-4 py-3">
        <DetailList items={[
          reference !== null && [t('ls_reference'), <span className="flex min-w-0 items-center gap-2"><code className="truncate">{reference}</code><CopyButton size="xs" text={reference} /></span>],
          [t('ls_itemCount'), <span className="tabular-nums">{list.num_items}</span>],
          [t('ls_usedBy'), <span>
            {!used ? <span className="text-kumo-subtle">{t('ls_unused')}</span>
              : list.kind === 'redirect' ? <Link to="/bulk-redirects" search={{ account: accountId }} className="font-medium hover:underline">{t('ls_usedByCount', { count: used })}</Link>
                : t('ls_usedByCount', { count: used })}
            {used > 0 && canWrite && <span className="text-kumo-subtle"> · {t('ls_usedByNote')}</span>}
            {!used && list.kind === 'redirect' && canWrite && <> · <Link to="/bulk-redirects" search={{ account: accountId, view: 'new', item: list.name }} className="hover:underline">{t('ls_useInBulkRedirect')}</Link></>}
          </span>],
          [t('ls_modified'), <IsoDate value={list.modified_on} />],
        ]} />
      </div>
    </Panel>
    <ItemsPanel key={list.id} accountId={accountId} list={list} canWrite={canWrite} />
  </>;
}

function QuotaLine({ overview }: { overview: ListsOverview }) {
  const { t, i18n } = useTranslation();
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const usage = (redirect: boolean) => {
    const lists = overview.lists.filter((list) => (list.kind === 'redirect') === redirect);
    const quota = redirect ? overview.quota.redirect : overview.quota.custom;
    return t(redirect ? 'ls_quotaRedirect' : 'ls_quotaCustom', {
      lists: fmt(lists.length), maxLists: fmt(quota.lists), items: fmt(lists.reduce((sum, list) => sum + list.num_items, 0)), maxItems: fmt(quota.items),
    });
  };
  return <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle tabular-nums"><span>{usage(false)}</span><span>{usage(true)}</span></p>;
}

function ListsConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = route.useSearch();
  const canWrite = useCan('rulesets:write');
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<RuleList | null>(null);
  const [deleting, setDeleting] = useState<RuleList | null>(null);

  const overview = useQuery({ queryKey: listKeys.overview(accountId), queryFn: ({ signal }) => listsApi.overview(accountId, signal) });
  const lists = useMemo(() => [...(overview.data?.lists ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [overview.data]);
  const selected = lists.find((list) => list.id === search.item) ?? lists[0];
  const needle = filter.trim().toLowerCase();
  const visible = needle ? lists.filter((list) => list.name.includes(needle) || list.description.toLowerCase().includes(needle)) : lists;
  const select = (id: string | undefined) => void navigate({ to: '/lists', search: (prev) => ({ account: prev.account, item: id }) });

  const remove = useMutation({
    mutationFn: (list: RuleList) => listsApi.remove(accountId, list.id),
    onSuccess: async (_, list) => {
      setDeleting(null);
      notify.success(t('ls_deleted'), list.name);
      select(undefined);
      await queryClient.invalidateQueries({ queryKey: listKeys.all(accountId) });
    },
  });

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('ls_create')}</Button>;

  return <>
    {overview.isPending ? <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-32 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></SplitView>
      : overview.isError ? <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />
        : <>
          <QuotaLine overview={overview.data} />
          {!lists.length ? <div className="panel"><EmptyState primary icon={ListBulletsIcon} title={t('ls_none')} description={t('ls_noneHint')} action={createButton} /></div>
            : <SplitView list={<div className="panel overflow-clip">
              <div className="border-b border-kumo-hairline p-2.5">
                <SearchField className="w-full" value={filter} onChange={setFilter} placeholder={t('ls_searchLists')} />
              </div>
              <div className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto">
                {visible.map((list) => <ListItem key={list.id} selected={list.id === selected?.id} onSelect={() => select(list.id)}
                  title={<span className="font-mono">{list.name}</span>}
                  meta={<span className="truncate">{t('ls_itemsCount', { count: list.num_items })}{list.num_referencing_filters > 0 && ' · ' + t('ls_usedByCount', { count: list.num_referencing_filters })}</span>}
                  trailing={<KindBadge kind={list.kind} />} />)}
                {!visible.length && <p className="p-3 text-sm text-kumo-subtle">{t('noMatches')}</p>}
              </div>
              <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('ls_listCount', { count: lists.length })}</div>
            </div>}>
              {selected && <ListDetail key={selected.id} accountId={accountId} list={selected} canWrite={canWrite}
                onEdit={() => setEditing(selected)} onDelete={() => { remove.reset(); setDeleting(selected); }} />}
            </SplitView>}
        </>}
    {creating && overview.data && <CreateListDialog accountId={accountId} overview={overview.data} onClose={() => onCreating(false)}
      onCreated={(list) => { onCreating(false); select(list.id); }} />}
    {editing && <DescriptionDialog accountId={accountId} list={editing} onClose={() => setEditing(null)} />}
    {deleting && <TypedConfirm title={t('ls_delete')} name={deleting.name} action={t('ls_delete')}
      description={t('ls_deletePrompt', { name: deleting.name, count: deleting.num_items })} busy={remove.isPending} error={remove.error}
      onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </>;
}

export function ListsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_lists')} description={t('ls_pageDescription')} account={search.account} needs={['rulesets:write']}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('ls_create')}</Button>}>
    {(accountId) => <ListsConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
