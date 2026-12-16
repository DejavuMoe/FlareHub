import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowRightIcon, ArrowUpIcon, ArrowsSplitIcon, PencilSimpleIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { CreateBulkRedirectSchema } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable } from '../components/data-table';
import { EmptyState, Panel, RowActions, SkeletonBlock } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { Truncate } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { queryClient } from '../lib/api';
import {
  listKeys, listsApi, redirectKeys, redirectsApi, type BulkRedirectRule, type BulkRedirectsOverview, type RuleList,
} from '../lib/api-lists';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/bulk-redirects');

/** A rule's name in messages: its description, else the list it uses. */
function useRuleName() {
  const { t } = useTranslation();
  return (rule: BulkRedirectRule) => rule.description || t('br_unnamed', { list: rule.list ?? '—' });
}

/** Writes the cached rules (an optimistic change) and returns the previous ones to put back. */
function setRules(accountId: string, update: (rules: BulkRedirectRule[]) => BulkRedirectRule[]) {
  const key = redirectKeys.overview(accountId);
  const previous = queryClient.getQueryData<BulkRedirectsOverview>(key);
  if (previous) queryClient.setQueryData<BulkRedirectsOverview>(key, { ...previous, rules: update(previous.rules) });
  return previous;
}

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: listKeys.all(accountId) });

/** Where redirect lists are made: the step before a first rule. */
function OpenLists({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return <Button variant="primary" onClick={() => void navigate({ to: '/lists', search: { account: accountId } })}>
    {t('br_openLists')}<ArrowRightIcon size={14} aria-hidden />
  </Button>;
}

// =======================================================================================
// Create / edit a rule
// =======================================================================================

function RuleDialog({ accountId, rule, preset, lists, onClose }: {
  accountId: string;
  /** Edit when set, create otherwise. */
  rule?: BulkRedirectRule;
  /** List to start a new rule with, as the lists page passes it. */
  preset?: string;
  lists: RuleList[];
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const redirectLists = lists.filter((list) => list.kind === 'redirect');
  const [description, setDescription] = useState(rule?.description ?? '');
  const [list, setList] = useState(rule?.list
    ?? (redirectLists.some((item) => item.name === preset) ? preset!
      : redirectLists.length === 1 ? redirectLists[0]!.name : ''));
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  const save = useMutation({
    mutationFn: async (input: { description: string; list: string; enabled: boolean }) => {
      if (!rule) return (await redirectsApi.create(accountId, input)).rule;
      const patch = {
        ...(input.description !== rule.description ? { description: input.description } : {}),
        ...(input.list !== rule.list ? { list: input.list } : {}),
      };
      return Object.keys(patch).length ? (await redirectsApi.update(accountId, rule.id, patch)).rule : rule;
    },
    onSuccess: async (saved) => {
      notify.success(rule ? t('saved') : t('br_created'), saved.description || saved.list || undefined);
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateBulkRedirectSchema, { description, list, enabled }, save.error);
  const resetsExpression = Boolean(rule?.customExpression && list && list !== rule.list);

  // Nothing to pick: say what comes first instead of showing a form that cannot be sent.
  if (!redirectLists.length) {
    return <Modal title={rule ? t('br_edit') : t('br_create')} onClose={onClose}>
      <div className="grid gap-4">
        <Banner variant="alert" size="sm" title={t('br_needList')} description={t('br_needListHint')} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <OpenLists accountId={accountId} />
        </div>
      </div>
    </Modal>;
  }

  return <Modal title={rule ? t('br_edit') : t('br_create')} onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Select label={t('br_list')} value={list} onChange={setList} placeholder={t('choose')}
        description={t('br_listHint')} options={redirectLists.map((candidate) => ({
          value: candidate.name, label: `${candidate.name} · ${t('br_redirectCount', { count: candidate.num_items, n: fmt(candidate.num_items) })}`,
        }))} {...check.field('list')} />
      {resetsExpression && <p className="text-xs text-kumo-subtle">{t('br_resetsExpression', { expression: rule!.expression })}</p>}
      <Input label={t('description')} maxLength={500} value={description} placeholder={t('br_descriptionPlaceholder')}
        onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      {!rule && <Checkbox label={t('br_enableNow')} checked={enabled} onCheckedChange={(on) => setEnabled(Boolean(on))} />}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={rule ? t('save') : t('br_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Rules
// =======================================================================================

function RulesTable({ accountId, overview, lists, canWrite, onEdit }: {
  accountId: string;
  overview: BulkRedirectsOverview;
  lists: RuleList[];
  canWrite: boolean;
  onEdit: (rule: BulkRedirectRule) => void;
}) {
  const { t, i18n } = useTranslation();
  const ruleName = useRuleName();
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);
  const rules = overview.rules;
  const byName = new Map(lists.map((list) => [list.name, list]));

  const toggle = useMutation({
    mutationFn: ({ rule, enabled }: { rule: BulkRedirectRule; enabled: boolean }) => redirectsApi.update(accountId, rule.id, { enabled }),
    onMutate: ({ rule, enabled }) => ({ previous: setRules(accountId, (all) => all.map((r) => (r.id === rule.id ? { ...r, enabled } : r))) }),
    onSuccess: (_, { rule, enabled }) => notifyWithUndo(t(enabled ? 'br_enabledToast' : 'br_disabledToast', { name: ruleName(rule) }),
      () => toggle.mutate({ rule: { ...rule, enabled }, enabled: !enabled })),
    onError: (error, _, context) => {
      if (context?.previous) queryClient.setQueryData(redirectKeys.overview(accountId), context.previous);
      notify.error(t('br_saveFailed'), error instanceof Error ? error.message : undefined);
    },
    onSettled: () => refresh(accountId),
  });

  const reorder = useMutation({
    mutationFn: (ids: string[]) => redirectsApi.reorder(accountId, ids),
    onMutate: (ids) => {
      const position = new Map(ids.map((id, index) => [id, index]));
      return { previous: setRules(accountId, (all) => [...all].sort((a, b) => position.get(a.id)! - position.get(b.id)!)) };
    },
    onError: (error, _, context) => {
      if (context?.previous) queryClient.setQueryData(redirectKeys.overview(accountId), context.previous);
      notify.error(t('br_saveFailed'), error instanceof Error ? error.message : undefined);
    },
    onSettled: () => refresh(accountId),
  });

  const move = (index: number, by: -1 | 1) => {
    const ids = rules.map((rule) => rule.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    reorder.mutate(ids);
  };

  const remove = (rule: BulkRedirectRule) => deleteWithUndo<BulkRedirectsOverview>({
    queryKey: redirectKeys.overview(accountId),
    hide: (data) => ({ ...data, rules: data.rules.filter((r) => r.id !== rule.id) }),
    message: t('ux_deleted', { name: ruleName(rule) }),
    commit: () => redirectsApi.remove(accountId, rule.id),
    invalidate: [listKeys.all(accountId)],
  });

  const columns = [
    { header: <span className="sr-only">{t('br_order')}</span>, width: '3rem' },
    { header: t('br_rule') },
    { header: t('br_list'), width: '30%' },
    { header: t('br_enabled'), width: '6rem' },
    { header: t('ls_modified'), width: '10.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <DataTable label={t('br_rules')} columns={columns}>
    {rules.map((rule, index) => {
      const list = rule.list ? byName.get(rule.list) : undefined;
      const busy = reorder.isPending || (toggle.isPending && toggle.variables?.rule.id === rule.id);
      return <Table.Row key={rule.id} data-disabled={!rule.enabled || undefined}>
        <Table.Cell className="tabular-nums text-kumo-subtle">{index + 1}</Table.Cell>
        <Table.Cell>
          <div className="grid min-w-0 gap-0.5">
            {rule.description ? <Truncate text={rule.description} /> : <span className="text-kumo-subtle">{t('br_noDescription')}</span>}
            {rule.customExpression && <span className="flex min-w-0 items-center gap-1.5">
              <Badge variant="outline">{t('br_customExpression')}</Badge>
              <Truncate mono text={rule.expression} className="text-xs text-kumo-subtle" />
            </span>}
          </div>
        </Table.Cell>
        <Table.Cell>
          {rule.list ? <div className="grid min-w-0 gap-0.5">
            {list ? <Link to="/lists" search={{ account: accountId, item: list.id }} className="truncate font-mono text-sm hover:underline">{rule.list}</Link>
              : <span className="truncate font-mono text-sm">{rule.list}</span>}
            <span className="text-xs text-kumo-subtle">{list ? t('br_redirectCount', { count: list.num_items, n: fmt(list.num_items) }) : t('br_listMissing')}</span>
          </div> : <span className="text-kumo-subtle">—</span>}
        </Table.Cell>
        <Table.Cell>
          <Switch size="sm" aria-label={t('br_toggle', { name: ruleName(rule) })} checked={rule.enabled} disabled={!canWrite || busy}
            onCheckedChange={(enabled) => toggle.mutate({ rule, enabled })} />
        </Table.Cell>
        <Table.Cell><IsoDate value={rule.last_updated} /></Table.Cell>
        <Table.Cell className="text-right">
          <RowActions actions={[
            canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => onEdit(rule) },
            canWrite && rules.length > 1 && { label: t('br_moveUp'), icon: ArrowUpIcon, disabled: index === 0 || reorder.isPending, separated: true, onSelect: () => move(index, -1) },
            canWrite && rules.length > 1 && { label: t('br_moveDown'), icon: ArrowDownIcon, disabled: index === rules.length - 1 || reorder.isPending, onSelect: () => move(index, 1) },
            canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
          ]} />
        </Table.Cell>
      </Table.Row>;
    })}
  </DataTable>;
}

interface Creating {
  /** List to preselect, from `?view=new&item=<list>`. */
  list?: string;
}

function RedirectsConsole({ accountId, creating, onCreating }: { accountId: string; creating: Creating | null; onCreating: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const [editing, setEditing] = useState<BulkRedirectRule | null>(null);
  const overview = useQuery({ queryKey: redirectKeys.overview(accountId), queryFn: ({ signal }) => redirectsApi.overview(accountId, signal) });
  const lists = useQuery({ queryKey: listKeys.overview(accountId), queryFn: ({ signal }) => listsApi.overview(accountId, signal) });
  const fmt = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage).format(n);

  if (overview.isPending || lists.isPending) return <SkeletonBlock className="h-72 rounded-xl" />;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (lists.isError) return <ErrorNotice error={lists.error} retry={() => void lists.refetch()} />;

  const allLists = lists.data.lists;
  const redirectLists = allLists.filter((list) => list.kind === 'redirect');
  const redirects = redirectLists.reduce((sum, list) => sum + list.num_items, 0);
  const rules = overview.data.rules;
  const full = rules.length >= overview.data.limit;
  const quota = lists.data.quota.redirect;

  return <>
    <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle tabular-nums">
      <span className={full ? 'text-kumo-danger' : undefined}>{t('br_quotaRules', { rules: fmt(rules.length), max: fmt(overview.data.limit) })}</span>
      <span>{t('ls_quotaRedirect', { lists: fmt(redirectLists.length), maxLists: fmt(quota.lists), items: fmt(redirects), maxItems: fmt(quota.items) })}</span>
    </p>
    {!rules.length
      ? <div className="panel">
        {redirectLists.length
          ? <EmptyState primary icon={ArrowsSplitIcon} title={t('br_none')} description={t('br_noneHint')}
            action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('br_create')}</Button>} />
          : <EmptyState primary icon={ArrowsSplitIcon} title={t('br_none')} description={t('br_noListsHint')}
            action={<OpenLists accountId={accountId} />} />}
      </div>
      : <Panel title={t('br_rules')} description={t('br_rulesHint')}>
        {full && canWrite && <div className="px-4 pt-3"><Banner variant="alert" size="sm" description={t('br_full', { count: overview.data.limit })} /></div>}
        <RulesTable accountId={accountId} overview={overview.data} lists={allLists} canWrite={canWrite} onEdit={setEditing} />
      </Panel>}
    {creating && canWrite && (full
      ? <FullDialog limit={overview.data.limit} onClose={() => onCreating(false)} />
      : <RuleDialog accountId={accountId} preset={creating.list} lists={allLists} onClose={() => onCreating(false)} />)}
    {editing && <RuleDialog accountId={accountId} rule={editing} lists={allLists} onClose={() => setEditing(null)} />}
  </>;
}

/** Shown in place of the form when the account has as many rules as its plan allows. */
function FullDialog({ limit, onClose }: { limit: number; onClose: () => void }) {
  const { t } = useTranslation();
  return <Modal title={t('br_create')} onClose={onClose}>
    <div className="grid gap-4">
      <p className="text-sm">{t('br_full', { count: limit })}</p>
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}

export function BulkRedirectsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // The lists page opens the create dialog with its list chosen; the link is used once.
  const [creating, setCreating] = useState<Creating | null>(search.view === 'new' ? { list: search.item } : null);
  const onCreating = (open: boolean) => {
    setCreating(open ? {} : null);
    if (!open && search.view) void navigate({ search: (prev) => ({ ...prev, view: undefined, item: undefined }), replace: true });
  };
  return <AccountPage title={t('nav_bulkRedirects')} description={t('br_pageDescription')} account={search.account} needs={['rulesets:write']}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('br_create')}</Button>}>
    {(accountId) => <RedirectsConsole accountId={accountId} creating={creating} onCreating={onCreating} />}
  </AccountPage>;
}
