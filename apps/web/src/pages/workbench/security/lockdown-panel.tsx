import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowRightIcon, ArrowsClockwiseIcon, FloppyDiskIcon, LockKeyIcon, MagnifyingGlassIcon, PauseIcon, PencilSimpleIcon, PlayIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../../components/data-table';
import { DetailList, EmptyState, PanelError, RowActions, SearchField } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { DateValue, ErrorNotice, Modal } from '../../../components/ui';
import { Panel } from '../../../components/workbench-ui';
import { hasCapability, queryClient } from '../../../lib/api';
import { lockdownInput, lockdownsApi, lockdownsKey, type Lockdown, type LockdownInput, type LockdownList } from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { sortRows, useUrlSort } from '../../../lib/table-sort';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import { lockdownMatches, readLockdownDraft, sortLockdowns } from './firewall-tools-model';
import { CustomRulesTip, shorten, ToolQuota } from './tools-ui';

const route = getRouteApi('/_app/zones/$zoneId');
export const LOCKDOWN_ITEM = 'lockdown-';
const NEW_ITEM = LOCKDOWN_ITEM + 'new';

/** The first entries of a list and how many more there are. */
function Few({ items, max, more }: { items: string[]; max: number; more: (n: number) => string }) {
  return <span className="flex min-w-0 flex-col">
    {items.slice(0, max).map((entry) => <span key={entry} className="fh-mono block truncate" title={entry}>{entry}</span>)}
    {items.length > max && <span className="text-xs text-kumo-subtle" title={items.slice(max).join('\n')}>{more(items.length - max)}</span>}
  </span>;
}

/**
 * Zone Lockdown: URLs that only the listed IP addresses may reach. `item` = `lockdown-new` (the add dialog) or
 * `lockdown-<rule id>`. A Free zone sees why it cannot add one and what to use instead.
 */
export function LockdownPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = hasCapability(usePrincipal(), 'rulesets:write');
  const { item, q = '' } = route.useSearch();
  const navigate = useNavigate();
  const [sort, toggleSort] = useUrlSort();
  const key = lockdownsKey(zoneId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => lockdownsApi.list(zoneId, signal) });
  const data = list.data;

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });
  const setQuery = (next: string) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, q: next || undefined }), replace: true,
  });
  const nameOf = (rule: Pick<Lockdown, 'description' | 'urls'>) => shorten(rule.description || rule.urls.join(', '));

  const removeNow = useMutation(optimistic(key, (cached: LockdownList, rule: Lockdown) => ({
    ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id),
  }), { mutationFn: (rule) => lockdownsApi.remove(zoneId, rule.id) }));

  const create = useMutation({
    mutationFn: (input: LockdownInput) => lockdownsApi.create(zoneId, input),
    onSuccess: ({ rule }) => {
      queryClient.setQueryData<LockdownList>(key, (cached) => cached && { ...cached, rules: [rule, ...cached.rules.filter((entry) => entry.id !== rule.id)] });
      void queryClient.invalidateQueries({ queryKey: key });
      setItem(undefined);
      notifyWithUndo(t('zl_added', { name: nameOf(rule) }), () => removeNow.mutate(rule));
    },
  });

  type UpdateInput = { rule: Lockdown; input: LockdownInput; previous: LockdownInput; message: string };
  const update = useMutation(optimistic(key, (cached: LockdownList, { rule, input }: UpdateInput) => ({
    ...cached, rules: cached.rules.map((entry) => (entry.id === rule.id ? { ...entry, ...input } : entry)),
  }), {
    mutationFn: ({ rule, input }) => lockdownsApi.update(zoneId, rule.id, input),
    onSuccess: (result, vars) => {
      queryClient.setQueryData<LockdownList>(key, (cached) => cached && result.rule
        ? { ...cached, rules: cached.rules.map((entry) => (entry.id === result.rule.id ? result.rule : entry)) } : cached);
      notifyWithUndo(vars.message, () => update.mutate({
        rule: { ...vars.rule, ...vars.input }, input: vars.previous, previous: vars.input, message: t('zl_updated', { name: nameOf(vars.previous) }),
      }));
    },
  }));

  const togglePaused = (rule: Lockdown, paused: boolean) => update.mutate({
    rule, input: { ...lockdownInput(rule), paused }, previous: lockdownInput(rule),
    message: t(paused ? 'ft_pausedRule' : 'ft_resumedRule', { name: nameOf(rule) }),
  });

  const remove = (rule: Lockdown) => {
    if (item === LOCKDOWN_ITEM + rule.id) setItem(undefined);
    deleteWithUndo<LockdownList>({
      queryKey: key,
      hide: (cached) => ({ ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id) }),
      commit: () => lockdownsApi.remove(zoneId, rule.id),
      message: t('zl_removed', { name: nameOf(rule) }),
    });
  };

  const full = data ? data.rules.length >= data.limit : false;
  const canAdd = canWrite && data && !full;
  useCommands([
    canAdd && { id: 'lockdown.add', title: t('zl_addTitle'), icon: PlusIcon, shortcut: 'c',
      keywords: 'zone lockdown allowlist admin staging ip restrict 区域锁定 锁定 白名单 后台', run: () => setItem(NEW_ITEM) },
    { id: 'lockdown.refresh', title: t('zl_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload zone lockdown 刷新', run: () => void list.refetch() },
  ]);

  const rules = data ? sortLockdowns(data.rules) : [];
  const shown = rules.filter((rule) => lockdownMatches(rule, q));
  const sorted = sortRows(shown, sort, {
    enabled: (rule) => (rule.paused ? 1 : 0),
    urls: (rule) => rule.urls[0] ?? '',
    priority: (rule) => rule.priority,
  }, i18n.resolvedLanguage);
  const open = item?.startsWith(LOCKDOWN_ITEM) && item !== NEW_ITEM ? data?.rules.find((rule) => LOCKDOWN_ITEM + rule.id === item) : undefined;
  const locked = data !== undefined && data.limit === 0;

  const columns: TableColumn[] = [
    { header: t('ft_enabled'), width: '6rem', sortKey: 'enabled' },
    { header: t('zl_urls'), width: '32%', sortKey: 'urls' },
    { header: t('zl_addresses'), width: '22%' },
    { header: t('zl_priority'), width: '7rem', sortKey: 'priority' },
    { header: t('ft_description') },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];
  const more = (n: number) => t('zl_more', { n });

  return <Panel title={<span className="inline-flex items-center gap-2"><LockKeyIcon size={16} aria-hidden />{t('zl_title')}</span>}
    description={t('zl_description')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching && !list.isPending} onClick={() => void list.refetch()} {...hotkey('r')}>{t('refresh')}</Button>
      {canWrite && data && !locked && <Button size="sm" variant="primary" icon={PlusIcon} disabled={full} title={full ? t('ft_quotaFull', { limit: data.limit }) : undefined}
        onClick={() => setItem(NEW_ITEM)} {...hotkey('c')}>{t('fw_add')}</Button>}
    </>}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
      : locked && !rules.length ? <EmptyState icon={LockKeyIcon} title={t('zl_lockedTitle')} description={t('zl_lockedDescription', { zone: data.zone.name })}
        action={<Button variant="secondary" icon={ArrowRightIcon}
          onClick={() => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'rulesets' } })}>{t('fw_openCustomRules')}</Button>} />
        : <>
          {data && <div className="flex flex-wrap items-center gap-3 border-b border-kumo-hairline px-4 py-2.5">
            {rules.length > 0 && <SearchField value={q} onChange={setQuery} placeholder={t('zl_search')} />}
            {q && rules.length > 0 && <span className="text-xs text-kumo-subtle tabular">{t('fw_shownOf', { shown: shown.length, n: rules.length })}</span>}
            <ToolQuota used={rules.length} limit={data.limit} plan={data.zone.plan} />
          </div>}
          <DataTable label={t('zl_title')} columns={columns} loading={list.isPending} sort={sort} onSort={toggleSort}
            empty={!rules.length ? <EmptyState compact icon={LockKeyIcon} title={t('zl_emptyTitle')} description={t('zl_emptyDescription')} />
              : !shown.length ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('zl_noMatches', { q })} /> : undefined}>
            {sorted.map((rule) => {
              const name = nameOf(rule);
              return <Table.Row key={rule.id} className={rule.paused ? 'opacity-70' : undefined}>
                <Table.Cell>
                  <Switch aria-label={t(rule.paused ? 'ft_resumeNamed' : 'ft_pauseNamed', { name })} checked={!rule.paused} disabled={!canWrite}
                    onCheckedChange={(checked) => togglePaused(rule, !checked)} />
                </Table.Cell>
                <Table.Cell>
                  <button type="button" className="flex min-w-0 max-w-full cursor-pointer flex-col items-start text-left" {...rowAction('open')}
                    onClick={() => setItem(LOCKDOWN_ITEM + rule.id)}>
                    <span className="fh-mono block max-w-full truncate text-kumo-link hover:underline" title={rule.urls.join('\n')}>{rule.urls[0] ?? '—'}</span>
                    {(rule.urls.length > 1 || rule.paused) && <span className="text-xs text-kumo-subtle">
                      {[rule.urls.length > 1 && more(rule.urls.length - 1), rule.paused && t('ft_pausedLabel')].filter(Boolean).join(' · ')}
                    </span>}
                  </button>
                </Table.Cell>
                <Table.Cell><Few items={rule.addresses} max={2} more={more} /></Table.Cell>
                <Table.Cell>
                  {rule.priority === null ? <span className="text-kumo-subtle">—</span> : <span className="tabular">{rule.priority}</span>}
                </Table.Cell>
                <Table.Cell><span className="block truncate text-kumo-subtle" title={rule.description || undefined}>{rule.description || '—'}</span></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions label={t('ft_ruleActions', { name })} actions={[
                    { label: canWrite ? t('edit') : t('zl_viewTitle'), icon: PencilSimpleIcon, onSelect: () => setItem(LOCKDOWN_ITEM + rule.id) },
                    canWrite && { label: t(rule.paused ? 'ft_resume' : 'ft_pause'), icon: rule.paused ? PlayIcon : PauseIcon, onSelect: () => togglePaused(rule, !rule.paused) },
                    canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
                  ]} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>
          <CustomRulesTip zoneId={zoneId} text={t('zl_tip')} />
        </>}

    {item === NEW_ITEM && canAdd && <LockdownDialog key="new" zoneName={data.zone.name} busy={create.isPending} error={create.error}
      onClose={() => { create.reset(); setItem(undefined); }} onSubmit={(input) => create.mutate(input)} />}
    {open && data && <LockdownDialog key={open.id} zoneName={data.zone.name} rule={open} readOnly={!canWrite}
      onClose={() => setItem(undefined)}
      onSubmit={(input) => {
        update.mutate({ rule: open, input, previous: lockdownInput(open), message: t('zl_updated', { name: nameOf(input) }) });
        setItem(undefined);
      }}
      onDelete={() => remove(open)} />}
  </Panel>;
}

function LockdownDialog({ zoneName, rule, readOnly = false, busy = false, error, onClose, onSubmit, onDelete }: {
  zoneName: string;
  rule?: Lockdown;
  readOnly?: boolean;
  busy?: boolean;
  error?: unknown;
  onClose: () => void;
  onSubmit: (input: LockdownInput) => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [urlText, setUrlText] = useState(rule?.urls.join('\n') ?? '');
  const [addressText, setAddressText] = useState(rule?.addresses.join('\n') ?? '');
  const [priority, setPriority] = useState(rule?.priority === null || rule?.priority === undefined ? '' : String(rule.priority));
  const [description, setDescription] = useState(rule?.description ?? '');
  const [enabled, setEnabled] = useState(!(rule?.paused ?? false));
  const [touched, setTouched] = useState(false);

  const draft = readLockdownDraft(urlText, addressText, zoneName);
  const priorityValue = priority.trim() === '' ? null : Number(priority);
  const priorityIssue = priorityValue !== null && (!Number.isInteger(priorityValue) || priorityValue < 0 || priorityValue > 1_000_000) ? t('zl_priorityInvalid') : null;
  const urlIssue = draft.badUrls.length ? t('zl_badUrls', { zone: zoneName, list: draft.badUrls.join(', ') })
    : !draft.urls.length ? t('zl_urlsRequired') : draft.urls.length > 100 ? t('zl_tooMany', { n: 100 }) : null;
  const addressIssue = draft.badAddresses.length ? t('zl_badAddresses', { list: draft.badAddresses.join(', ') })
    : !draft.addresses.length ? t('zl_addressesRequired') : draft.addresses.length > 500 ? t('zl_tooMany', { n: 500 }) : null;
  const input: LockdownInput = { description: description.trim(), urls: draft.urls, addresses: draft.addresses, priority: priorityValue, paused: !enabled };
  const changed = rule ? JSON.stringify(input) !== JSON.stringify(lockdownInput(rule)) : Boolean(urlText.trim() || addressText.trim() || description.trim());
  const invalid = Boolean(urlIssue || addressIssue || priorityIssue) || (rule ? !changed : false);

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid || readOnly) return;
    onSubmit(input);
  }

  return <Modal size="lg" title={t(rule ? (readOnly ? 'zl_viewTitle' : 'zl_editTitle') : 'zl_addTitle')} busy={busy} dirty={!readOnly && changed} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      {readOnly && rule ? <>
        <DetailList items={[
          [t('zl_urls'), <span className="grid gap-0.5">{rule.urls.map((url) => <span key={url} className="fh-mono [overflow-wrap:anywhere]">{url}</span>)}</span>],
          [t('zl_addresses'), <span className="grid gap-0.5">{rule.addresses.map((address) => <span key={address} className="fh-mono">{address}</span>)}</span>],
          [t('zl_priority'), rule.priority ?? t('zl_noPriority')],
          [t('ft_enabled'), rule.paused ? <Badge variant="neutral">{t('ft_pausedLabel')}</Badge> : t('ft_activeLabel')],
          [t('ft_description'), <span className="[overflow-wrap:anywhere]">{rule.description || '—'}</span>],
          Boolean(rule.modifiedOn) && [t('fw_modified'), <DateValue value={Date.parse(rule.modifiedOn!)} />],
        ]} />
        <p className="-mt-2 text-xs text-kumo-subtle">{t('zl_readOnly')}</p>
      </> : <>
        <Banner variant="alert" size="sm" description={t('zl_1106')} />
        <InputArea label={t('zl_urlsLabel')} value={urlText} rows={3} autoFocus={!rule} spellCheck={false} className="fh-mono"
          placeholder={`${zoneName}/admin/*\n*.${zoneName}/wp-login.php`}
          description={draft.urls.length && !draft.badUrls.length ? t('zl_urlsCount', { count: draft.urls.length }) : t('zl_urlsHint', { zone: zoneName })}
          error={(touched || draft.badUrls.length > 0) && urlIssue ? urlIssue : undefined}
          onChange={(event) => setUrlText(event.target.value)} />
        <InputArea label={t('zl_addressesLabel')} value={addressText} rows={3} spellCheck={false} className="fh-mono"
          placeholder={'198.51.100.4\n198.51.100.0/24\n2001:db8::/48'}
          description={draft.addresses.length && !draft.badAddresses.length ? t('zl_addressesCount', { count: draft.addresses.length }) : t('zl_addressesHint')}
          error={(touched || draft.badAddresses.length > 0) && addressIssue ? addressIssue : undefined}
          onChange={(event) => setAddressText(event.target.value)} />
        <Input label={t('zl_priorityOptional')} value={priority} inputMode="numeric" autoComplete="off" placeholder={t('zl_noPriority')}
          description={t('zl_priorityHint')} error={priorityIssue ?? undefined} onChange={(event) => setPriority(event.target.value)} />
        <Input label={t('ft_descriptionOptional')} value={description} maxLength={1024} placeholder={t('zl_descriptionPlaceholder')}
          onChange={(event) => setDescription(event.target.value)} />
        <div className="grid gap-1">
          <Switch label={t('ft_enabled')} checked={enabled} onCheckedChange={setEnabled} />
          <span className="text-xs text-kumo-subtle">{t('ft_enabledHint')}</span>
        </div>
      </>}
      {error != null && <ErrorNotice error={error} />}
      {readOnly ? <div className="flex justify-end"><Button type="button" onClick={onClose}>{t('close')}</Button></div>
        : <div className="flex flex-wrap items-center gap-2">
          {rule && onDelete && <Button type="button" variant="ghost" icon={TrashIcon} className="text-kumo-danger" onClick={onDelete}>{t('delete')}</Button>}
          <div className="ml-auto">
            <DialogActions submit={rule ? t('save') : t('fw_add')} icon={rule ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={busy}
              disabled={rule ? invalid : touched && invalid} />
          </div>
        </div>}
    </form>
  </Modal>;
}
