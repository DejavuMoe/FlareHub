import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ListChecksIcon, ListBulletsIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  CreateGatewayListSchema, GATEWAY_EDITABLE_LIST_TYPES, GATEWAY_LIST_MAX_ITEMS, UpdateGatewayListSchema, gatewayListReferences, isGatewayListValue,
  normalizeGatewayId, normalizeGatewayListValue, splitGatewayListText,
  type GatewayEditableListType, type GatewayList, type GatewayListType, type GatewayRule,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SearchField, SkeletonBlock, SkeletonRows, SplitView, Toolbar } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { queryClient } from '../../lib/api';
import { gatewayApi, gatewayKeys, type ListDetail, type ListList } from '../../lib/api-gateway';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { useGatewayLists } from './common';

const editable = (type: GatewayListType) => (GATEWAY_EDITABLE_LIST_TYPES as readonly string[]).includes(type);

/** The rules whose expressions match against the list (`$<list id>`). */
export function rulesUsing(list: GatewayList, rules: readonly GatewayRule[]): GatewayRule[] {
  const id = normalizeGatewayId(list.id);
  return rules.filter((rule) => [rule.traffic, rule.identity, rule.devicePosture].some((expression) => gatewayListReferences(expression).includes(id)));
}

/** Pasted text as values, and the lines that do not fit the list type. */
function readPasted(type: GatewayListType, text: string) {
  const values: string[] = [];
  const problems: string[] = [];
  for (const entry of splitGatewayListText(text)) {
    const value = normalizeGatewayListValue(type, entry);
    if (isGatewayListValue(type, value)) {
      if (!values.includes(value)) values.push(value);
    } else problems.push(entry);
  }
  return { values, problems };
}

function PasteProblems({ type, problems }: { type: GatewayListType; problems: string[] }) {
  const { t } = useTranslation();
  if (!problems.length) return null;
  return <Banner variant="error" size="sm" description={<div className="grid gap-1">
    <p className="font-medium">{t('gw_pasteProblems', { count: problems.length, type: t('gw_listType_' + type) })}</p>
    <ul className="grid gap-0.5 text-xs">
      {problems.slice(0, 8).map((problem, index) => <li key={index}><code>{problem.length > 70 ? problem.slice(0, 67) + '…' : problem}</code></li>)}
    </ul>
  </div>} />;
}

const refreshLists = (accountId: string) => queryClient.invalidateQueries({ queryKey: gatewayKeys.lists(accountId) });

// =======================================================================================
// Dialogs
// =======================================================================================

function CreateListDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (list: GatewayList) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<GatewayEditableListType>('DOMAIN');
  const [pasted, setPasted] = useState('');
  const parsed = useMemo(() => readPasted(type, pasted), [type, pasted]);
  const values = { name, description, type, items: parsed.values.map((value) => ({ value })) };
  const save = useMutation({
    mutationFn: () => gatewayApi.createList(accountId, values),
    onSuccess: async ({ list }) => {
      notify.success(t('gw_listCreated'), list.name);
      onCreated(list);
      onClose();
      await refreshLists(accountId);
    },
  });
  const check = useFormCheck(CreateGatewayListSchema, values, save.error, { fields: ['name', 'description', 'type', 'items'] });
  const tooMany = parsed.values.length > GATEWAY_LIST_MAX_ITEMS;
  return <Modal title={t('gw_newList')} onClose={onClose} busy={save.isPending} dirty={Boolean(name.trim() || pasted.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => { if (!parsed.problems.length && !tooMany) save.mutate(); })}>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
        <Input label={t('gw_listName')} value={name} autoFocus autoComplete="off" placeholder={t('gw_listNamePlaceholder')}
          onChange={(event) => setName(event.target.value)} {...check.field('name')} />
        <Select label={t('gw_listType')} value={type} onChange={(next) => setType(next as GatewayEditableListType)}
          options={GATEWAY_EDITABLE_LIST_TYPES.map((value) => ({ value, label: t('gw_listType_' + value) }))} />
      </div>
      <Input label={t('gw_description')} value={description} autoComplete="off" onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <InputArea label={t('gw_listItems')} className="fh-mono min-h-40 text-xs leading-5" rows={8} spellCheck={false} value={pasted}
        placeholder={t('gw_pastePlaceholder_' + type)} description={t('gw_pasteHint', { max: GATEWAY_LIST_MAX_ITEMS })}
        aria-invalid={parsed.problems.length || tooMany ? true : undefined} onChange={(event) => setPasted(event.target.value)} />
      <PasteProblems type={type} problems={parsed.problems} />
      {tooMany && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('gw_tooManyItems', { max: GATEWAY_LIST_MAX_ITEMS })}</p>}
      {pasted.trim() !== '' && !parsed.problems.length && !tooMany && <p className="m-0 text-sm text-kumo-subtle">{t('gw_pasteReady', { count: parsed.values.length })}</p>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('gw_createList')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RenameListDialog({ accountId, list, onClose }: { accountId: string; list: GatewayList; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(list.name);
  const [description, setDescription] = useState(list.description);
  const save = useMutation({
    mutationFn: (input: { name: string; description: string }) => gatewayApi.updateList(accountId, list.id, input),
    onSuccess: async ({ list: saved }) => {
      notify.success(t('saved'), saved.name);
      onClose();
      await Promise.all([refreshLists(accountId), queryClient.invalidateQueries({ queryKey: gatewayKeys.list(accountId, list.id) })]);
    },
  });
  const values = { name, description };
  const check = useFormCheck(UpdateGatewayListSchema, values, save.error);
  return <Modal title={t('gw_renameList')} onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('gw_listName')} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Input label={t('gw_description')} value={description} autoComplete="off" onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function AddItemsDialog({ accountId, list, onClose }: { accountId: string; list: GatewayList; onClose: () => void }) {
  const { t } = useTranslation();
  const [pasted, setPasted] = useState('');
  const parsed = useMemo(() => readPasted(list.type, pasted), [list.type, pasted]);
  const tooMany = parsed.values.length > GATEWAY_LIST_MAX_ITEMS;
  const save = useMutation({
    mutationFn: () => gatewayApi.patchItems(accountId, list.id, { append: parsed.values.map((value) => ({ value })) }),
    onSuccess: async (detail) => {
      queryClient.setQueryData<ListDetail>(gatewayKeys.list(accountId, list.id), detail);
      notify.success(t('gw_itemsAdded', { count: parsed.values.length }), list.name);
      onClose();
      await refreshLists(accountId);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (parsed.values.length && !parsed.problems.length && !tooMany) save.mutate();
  };
  return <Modal title={t('gw_addItemsTo', { name: list.name })} size="xl" onClose={onClose} busy={save.isPending} dirty={Boolean(pasted.trim())}>
    <form className="grid gap-3" noValidate onSubmit={submit}>
      <InputArea label={t('gw_pasteItems', { type: t('gw_listType_' + list.type) })} className="fh-mono min-h-56 text-xs leading-5" rows={10} spellCheck={false}
        autoFocus value={pasted} placeholder={t('gw_pastePlaceholder_' + list.type)} description={t('gw_pasteHint', { max: GATEWAY_LIST_MAX_ITEMS })}
        aria-invalid={parsed.problems.length || tooMany ? true : undefined} onChange={(event) => setPasted(event.target.value)} />
      <PasteProblems type={list.type} problems={parsed.problems} />
      {tooMany && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('gw_tooManyItems', { max: GATEWAY_LIST_MAX_ITEMS })}</p>}
      {pasted.trim() !== '' && !parsed.problems.length && !tooMany && <p className="m-0 text-sm text-kumo-subtle">{t('gw_pasteReady', { count: parsed.values.length })}</p>}
      <ErrorNotice error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!parsed.values.length || parsed.problems.length > 0 || tooMany}>
          {t('gw_addCount', { count: parsed.values.length })}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// A list
// =======================================================================================

function ItemsPanel({ accountId, list, canWrite }: { accountId: string; list: GatewayList; canWrite: boolean }) {
  const { t } = useTranslation();
  const key = gatewayKeys.list(accountId, list.id);
  const detail = useQuery({ queryKey: key, queryFn: ({ signal }) => gatewayApi.list(accountId, list.id, signal) });
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const writable = canWrite && editable(list.type);
  const items = detail.data?.items ?? [];
  const needle = search.trim().toLowerCase();
  const shown = needle ? items.filter((item) => `${item.value} ${item.description}`.toLowerCase().includes(needle)) : items;

  const remove = (value: string) => deleteWithUndo<ListDetail>({
    queryKey: key,
    hide: (data) => {
      const rest = data.items.filter((item) => item.value !== value);
      return { list: { ...data.list, count: rest.length }, items: rest };
    },
    message: t('ux_deleted', { name: value }),
    commit: () => gatewayApi.patchItems(accountId, list.id, { remove: [value] }),
    invalidate: [gatewayKeys.lists(accountId)],
  });

  const columns = [
    { header: t('gw_value_' + list.type, { defaultValue: t('gw_value') }) },
    { header: t('gw_description'), width: '34%' },
    { header: t('gw_added'), width: '10.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  return <Panel title={t('gw_listItems')} description={t(editable(list.type) ? 'gw_itemsHint' : 'gw_itemsManaged')}
    actions={writable && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setAdding(true)}>{t('gw_addItems')}</Button>}>
    {items.length > 0 && <Toolbar end={<span className="text-xs tabular-nums text-kumo-subtle">{t('gw_itemCount', { count: items.length })}</span>}>
      <SearchField value={search} onChange={setSearch} placeholder={t('gw_searchItems')} label={t('gw_searchItems')} />
    </Toolbar>}
    {detail.isPending ? <SkeletonRows rows={4} columns={3} />
      : detail.isError ? <PanelError error={detail.error} retry={() => void detail.refetch()} />
        : <DataTable label={t('gw_listItems')} columns={columns} minWidth="36rem" empty={shown.length ? undefined
          : <EmptyState compact icon={needle ? MagnifyingGlassIcon : ListBulletsIcon} title={t(needle ? 'noMatches' : 'gw_noItems')}
            description={needle ? undefined : t(writable ? 'gw_noItemsHint' : 'gw_noItemsReadOnly')}
            action={needle ? <Button size="sm" onClick={() => setSearch('')}>{t('ux_clearFilters')}</Button> : undefined} />}>
          {shown.map((item) => <Table.Row key={item.value}>
            <Table.Cell><code className="block truncate font-mono text-xs" title={item.value}>{item.value}</code></Table.Cell>
            <Table.Cell><span className="block truncate text-kumo-subtle" title={item.description}>{item.description || '—'}</span></Table.Cell>
            <Table.Cell><IsoDate value={item.createdAt} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('gw_itemActions', { value: item.value })} actions={[
                writable && { label: t('gw_removeItem'), icon: TrashIcon, danger: true, onSelect: () => remove(item.value) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {adding && <AddItemsDialog accountId={accountId} list={list} onClose={() => setAdding(false)} />}
  </Panel>;
}

function ListPanel({ accountId, list, users, canWrite, onRename, onDelete }: {
  accountId: string;
  list: GatewayList;
  users: GatewayRule[] | undefined;
  canWrite: boolean;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const inUse = Boolean(users?.length);
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{list.name}</span>
      <Badge variant="neutral">{t('gw_listType_' + list.type)}</Badge></span>}
      description={list.description || undefined}
      actions={canWrite && editable(list.type) && <RowActions size="base" label={t('gw_listActions', { name: list.name })} actions={[
        { label: t('gw_renameList'), icon: PencilSimpleIcon, onSelect: onRename },
        { label: inUse ? t('gw_deleteInUse') : t('gw_deleteList'), icon: TrashIcon, danger: true, separated: true, disabled: inUse, onSelect: onDelete },
      ]} />}>
      <div className="px-4 py-3">
        <DetailList items={[
          [t('gw_usedBy'), users === undefined ? <SkeletonBlock className="h-4 w-40" />
            : users.length ? <span className="grid gap-1">{users.map((rule) => <span key={rule.id} className="flex min-w-0 items-center gap-1.5">
              <Badge variant="outline">{t('gw_filter_' + rule.filter, { defaultValue: rule.filter })}</Badge><span className="truncate">{rule.name}</span>
            </span>)}</span>
              : <span className="text-kumo-subtle">{t('gw_notUsed')}</span>],
          [t('gw_created'), <IsoDate value={list.createdAt} />],
          Boolean(list.updatedAt) && list.updatedAt !== list.createdAt && [t('gw_modified'), <IsoDate value={list.updatedAt} />],
        ]} />
        {inUse && canWrite && <p className="m-0 mt-2 text-xs text-kumo-subtle">{t('gw_inUseHint')}</p>}
      </div>
    </Panel>
    <ItemsPanel key={list.id} accountId={accountId} list={list} canWrite={canWrite} />
  </>;
}

// =======================================================================================
// The section
// =======================================================================================

export function ListsView({ accountId, canWrite, item, onItem }: { accountId: string; canWrite: boolean; item: string | undefined; onItem: (id: string | undefined) => void }) {
  const { t } = useTranslation();
  const lists = useGatewayLists(accountId);
  const rules = useQuery({ queryKey: gatewayKeys.rules(accountId), queryFn: ({ signal }) => gatewayApi.rules(accountId, signal) });
  const [dialog, setDialog] = useState<{ kind: 'create' } | { kind: 'rename'; list: GatewayList } | null>(null);
  const all = lists.data?.lists ?? [];
  const selected = all.find((list) => list.id === item) ?? all[0];
  const usage = useMemo(() => new Map(all.map((list) => [list.id, rules.data ? rulesUsing(list, rules.data.rules) : undefined])), [all, rules.data]);

  const remove = (list: GatewayList) => {
    onItem(all.find((other) => other.id !== list.id)?.id);
    deleteWithUndo<ListList>({
      queryKey: gatewayKeys.lists(accountId),
      hide: (data) => ({ lists: data.lists.filter((other) => other.id !== list.id) }),
      message: t('ux_deleted', { name: list.name }),
      commit: () => gatewayApi.removeList(accountId, list.id),
    });
  };

  if (lists.isPending) return <SplitView list={<SkeletonBlock className="h-64 rounded-xl" />}><SkeletonBlock className="h-40 rounded-xl" /><SkeletonBlock className="h-64 rounded-xl" /></SplitView>;
  if (lists.isError) return <ErrorNotice error={lists.error} retry={() => void lists.refetch()} />;

  const create = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'create' })}>{t('gw_newList')}</Button>;
  return <>
    {!all.length
      ? <div className="panel"><EmptyState icon={ListChecksIcon} title={t('gw_noLists')} description={t('gw_noListsHint')} action={create} /></div>
      : <SplitView listWidth="17rem" list={<Panel title={t('gw_lists')} actions={canWrite && <Button size="sm" variant="ghost" shape="square" icon={PlusIcon}
        aria-label={t('gw_newList')} title={t('gw_newList')} onClick={() => setDialog({ kind: 'create' })} />}>
        <nav className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto" aria-label={t('gw_lists')}>
          {all.map((list) => <ListItem key={list.id} selected={list.id === selected?.id} onSelect={() => onItem(list.id)} title={list.name}
            meta={<span className="truncate">{t('gw_listType_' + list.type)} · {t('gw_itemCount', { count: list.count })}</span>}
            trailing={usage.get(list.id)?.length ? <Badge variant="outline">{t('gw_inUse')}</Badge> : undefined} />)}
        </nav>
      </Panel>}>
        {selected && <ListPanel key={selected.id} accountId={accountId} list={selected} users={usage.get(selected.id)} canWrite={canWrite}
          onRename={() => setDialog({ kind: 'rename', list: selected })} onDelete={() => remove(selected)} />}
      </SplitView>}
    {dialog?.kind === 'create' && <CreateListDialog accountId={accountId} onClose={() => setDialog(null)} onCreated={(list) => onItem(list.id)} />}
    {dialog?.kind === 'rename' && <RenameListDialog accountId={accountId} list={dialog.list} onClose={() => setDialog(null)} />}
  </>;
}
