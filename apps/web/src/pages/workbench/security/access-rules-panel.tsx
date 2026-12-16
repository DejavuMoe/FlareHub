import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, BuildingsIcon, CopyIcon, FloppyDiskIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, type TableColumn } from '../../../components/data-table';
import { DetailList, EmptyState, PanelError, RowActions, SearchField } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { DateValue, ErrorNotice, Modal, Select } from '../../../components/ui';
import { CopyButton, Panel, Segmented } from '../../../components/workbench-ui';
import { hasCapability, queryClient, type PlanId } from '../../../lib/api';
import {
  ACCESS_RULE_MODES, ACCESS_RULE_TARGETS, accessRulesApi, accessRulesKey,
  type AccessRule, type AccessRuleInput, type AccessRuleList, type AccessRuleMode, type AccessRulePatch, type AccessRuleScope, type AccessRuleTarget,
} from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { sortRows, useUrlSort } from '../../../lib/table-sort';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import { countryBlockRefused, editable, guessTarget, matchesQuery, normalizeValue, sortRules, validValue } from './access-model';

const route = getRouteApi('/_app/zones/$zoneId');
export const ACCESS_ITEM = 'access-';
const NEW_ITEM = ACCESS_ITEM + 'new';

function modeVariant(mode: string): BadgeVariant {
  if (mode === 'block') return 'error';
  if (mode === 'whitelist') return 'success';
  return 'warning';
}

/** Country name for a code in the reader's language; T1 (Tor) and XX (unknown) are Cloudflare's own. */
function useRegionLabel() {
  const { t, i18n } = useTranslation();
  return useMemo(() => {
    let names: Intl.DisplayNames | null = null;
    try {
      names = new Intl.DisplayNames([i18n.resolvedLanguage ?? 'en'], { type: 'region' });
    } catch {
      names = null;
    }
    return (code: string) => {
      const upper = code.toUpperCase();
      if (upper === 'T1') return t('fw_tor');
      if (upper === 'XX') return t('fw_unknownCountry');
      try {
        return names?.of(upper) ?? upper;
      } catch {
        return upper;
      }
    };
  }, [t, i18n.resolvedLanguage]);
}

/**
 * IP access rules of a zone, with the account's rules that apply to it as well. `item` = `access-new` (the add
 * dialog) or `access-<rule id>` (one rule: edit it, or read it when it cannot be changed here). Adding takes effect
 * at once and offers Undo; editing shows the change at once; deleting waits out the undo window.
 */
export function AccessRulesPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const user = usePrincipal();
  const canWriteZone = hasCapability(user, 'rulesets:write');
  const { item, q = '' } = route.useSearch();
  const navigate = useNavigate();
  const [sort, toggleSort] = useUrlSort();
  const regionLabel = useRegionLabel();
  const key = accessRulesKey(zoneId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => accessRulesApi.list(zoneId, signal) });
  const data = list.data;
  const canWriteAccount = data?.account.canWrite ?? false;

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });
  const setQuery = (next: string) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, q: next || undefined }), replace: true,
  });

  const ownerOf = (rule: Pick<AccessRule, 'scope'>) => (rule.scope === 'zone' ? { zoneId } : { accountId: data?.account.id ?? '' });
  const valueText = (rule: Pick<AccessRule, 'target' | 'value'>) =>
    rule.target === 'country' ? `${regionLabel(rule.value)} (${rule.value})` : rule.value;
  const modeLabel = (mode: string) => t('fw_mode_' + mode, { defaultValue: mode });

  const removeNow = useMutation(optimistic(key, (cached: AccessRuleList, rule: AccessRule) => ({
    ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id),
  }), { mutationFn: (rule) => accessRulesApi.remove(ownerOf(rule), rule.id) }));

  const create = useMutation({
    mutationFn: ({ scope, input }: { scope: AccessRuleScope; input: AccessRuleInput }) => accessRulesApi.create(ownerOf({ scope }), input),
    onSuccess: ({ rule }, { scope }) => {
      queryClient.setQueryData<AccessRuleList>(key, (cached) => cached && { ...cached, rules: [rule, ...cached.rules.filter((entry) => entry.id !== rule.id)] });
      void queryClient.invalidateQueries({ queryKey: key });
      setItem(undefined);
      notifyWithUndo(t(scope === 'account' ? 'fw_addedAccount' : 'fw_added', { mode: modeLabel(rule.mode), value: valueText(rule) }), () => removeNow.mutate(rule));
    },
  });

  type UpdateInput = { rule: AccessRule; patch: AccessRulePatch; previous: AccessRulePatch };
  const update = useMutation(optimistic(key, (cached: AccessRuleList, { rule, patch }: UpdateInput) => ({
    ...cached, rules: cached.rules.map((entry) => (entry.id === rule.id ? { ...entry, ...patch } : entry)),
  }), {
    mutationFn: ({ rule, patch }) => accessRulesApi.update(ownerOf(rule), rule.id, patch),
    onSuccess: (result, vars) => {
      queryClient.setQueryData<AccessRuleList>(key, (cached) => cached && result.rule
        ? { ...cached, rules: cached.rules.map((entry) => (entry.id === result.rule.id ? result.rule : entry)) } : cached);
      notifyWithUndo(t('fw_updated', { value: valueText(vars.rule) }),
        () => update.mutate({ rule: { ...vars.rule, ...vars.patch }, patch: vars.previous, previous: vars.patch }));
    },
  }));

  const remove = (rule: AccessRule) => {
    if (item === ACCESS_ITEM + rule.id) setItem(undefined);
    deleteWithUndo<AccessRuleList>({
      queryKey: key,
      hide: (cached) => ({ ...cached, rules: cached.rules.filter((entry) => entry.id !== rule.id) }),
      commit: () => accessRulesApi.remove(ownerOf(rule), rule.id),
      message: t('fw_removed', { value: valueText(rule) }),
    });
  };

  const canAdd = canWriteZone || canWriteAccount;
  useCommands([
    canAdd && data && { id: 'access.add', title: t('fw_addTitle'), icon: PlusIcon, shortcut: 'c',
      keywords: 'ip access rule block allow challenge whitelist asn country firewall 访问规则 封禁 放行 拉黑 白名单', run: () => setItem(NEW_ITEM) },
    { id: 'access.refresh', title: t('fw_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh reload ip access rules 刷新', run: () => void list.refetch() },
  ]);

  const rules = data ? sortRules(data.rules) : [];
  const shown = rules.filter((rule) => matchesQuery(rule, q, rule.target === 'country' ? regionLabel(rule.value) : ''));
  const sorted = sortRows(shown, sort, {
    mode: (rule) => modeLabel(rule.mode),
    value: (rule) => valueText(rule),
    scope: (rule) => ({ zone: 0, account: 1, user: 2 })[rule.scope],
    created: (rule) => (rule.createdOn ? Date.parse(rule.createdOn) : null),
  }, i18n.resolvedLanguage);
  const open = item?.startsWith(ACCESS_ITEM) && item !== NEW_ITEM ? data?.rules.find((rule) => ACCESS_ITEM + rule.id === item) : undefined;

  const columns: TableColumn[] = [
    { header: t('fw_action'), width: '10rem', sortKey: 'mode' },
    { header: t('fw_value'), width: '30%', sortKey: 'value' },
    { header: t('fw_notes') },
    { header: t('fw_scope'), width: '12rem', sortKey: 'scope' },
    { header: t('fw_created'), width: '9.5rem', sortKey: 'created' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={<span className="inline-flex items-center gap-2"><ShieldCheckIcon size={16} aria-hidden />{t('fw_accessTitle')}</span>}
    description={t('fw_accessDescription')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching && !list.isPending} onClick={() => void list.refetch()} {...hotkey('r')}>{t('refresh')}</Button>
      {canAdd && data && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setItem(NEW_ITEM)} {...hotkey('c')}>{t('fw_add')}</Button>}
    </>}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} /> : <>
      {rules.length > 0 && <div className="flex flex-wrap items-center gap-3 border-b border-kumo-hairline px-4 py-2.5">
        <SearchField value={q} onChange={setQuery} placeholder={t('fw_search')} />
        <span className="text-xs text-kumo-subtle tabular">{shown.length === rules.length ? t('fw_total', { n: rules.length }) : t('fw_shownOf', { shown: shown.length, n: rules.length })}</span>
      </div>}
      <DataTable label={t('fw_accessTitle')} columns={columns} loading={list.isPending} sort={sort} onSort={toggleSort}
        empty={!rules.length ? <EmptyState compact icon={ShieldCheckIcon} title={t('fw_emptyTitle')} description={t('fw_emptyDescription')} />
          : !shown.length ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('fw_noMatches', { q })} /> : undefined}>
        {sorted.map((rule) => {
          const writable = editable(rule, canWriteZone, canWriteAccount);
          const value = valueText(rule);
          return <Table.Row key={rule.id}>
            <Table.Cell><Badge variant={modeVariant(rule.mode)}>{modeLabel(rule.mode)}</Badge></Table.Cell>
            <Table.Cell>
              <button type="button" className="flex min-w-0 max-w-full cursor-pointer flex-col items-start text-left" {...rowAction('open')}
                onClick={() => setItem(ACCESS_ITEM + rule.id)}>
                <span className="fh-mono block max-w-full truncate text-kumo-link hover:underline" title={value}>{value}</span>
                <span className="text-xs text-kumo-subtle">{t('fw_target_' + rule.target, { defaultValue: rule.target })}</span>
              </button>
            </Table.Cell>
            <Table.Cell><span className="block truncate text-kumo-subtle" title={rule.notes || undefined}>{rule.notes || '—'}</span></Table.Cell>
            <Table.Cell>
              {rule.scope === 'zone' ? <span className="text-kumo-subtle">{t('fw_scope_zone')}</span>
                : <span className="flex min-w-0 items-center gap-1.5" title={rule.scope === 'account' ? data?.account.name ?? undefined : undefined}>
                  <BuildingsIcon size={14} aria-hidden className="shrink-0 text-kumo-subtle" />
                  <span className="truncate">{t('fw_scope_' + rule.scope)}</span>
                </span>}
            </Table.Cell>
            <Table.Cell>{rule.createdOn ? <DateValue value={Date.parse(rule.createdOn)} /> : '—'}</Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('fw_ruleActions', { value })} actions={[
                { label: writable ? t('edit') : t('fw_viewTitle'), icon: PencilSimpleIcon, onSelect: () => setItem(ACCESS_ITEM + rule.id) },
                { label: t('fw_copyValue'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(rule.value).then(() => notify.success(t('ux_copied', { name: rule.value }))) },
                writable && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>
      <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
        {t('fw_customRulesTip')}{' '}
        <Link to="/zones/$zoneId" params={{ zoneId }} search={{ tab: 'rulesets' }} className="text-kumo-link hover:underline">{t('fw_openCustomRules')}</Link>
      </p>
    </>}

    {item === NEW_ITEM && data && canAdd && <AccessRuleDialog key="new" data={data} canWriteZone={canWriteZone}
      busy={create.isPending} error={create.error} regionLabel={regionLabel}
      onClose={() => { create.reset(); setItem(undefined); }}
      onCreate={(scope, input) => create.mutate({ scope, input })} />}
    {open && data && <AccessRuleDialog key={open.id} data={data} rule={open} canWriteZone={canWriteZone} regionLabel={regionLabel}
      onClose={() => setItem(undefined)}
      onSave={(patch, previous) => { update.mutate({ rule: open, patch, previous }); setItem(undefined); }}
      onDelete={() => remove(open)} />}
  </Panel>;
}

function AccessRuleDialog({ data, rule, canWriteZone, busy = false, error, regionLabel, onClose, onCreate, onSave, onDelete }: {
  data: AccessRuleList;
  /** The rule to edit; without one the dialog adds a rule. */
  rule?: AccessRule;
  canWriteZone: boolean;
  busy?: boolean;
  error?: unknown;
  regionLabel: (code: string) => string;
  onClose: () => void;
  onCreate?: (scope: AccessRuleScope, input: AccessRuleInput) => void;
  onSave?: (patch: AccessRulePatch, previous: AccessRulePatch) => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const plan: PlanId = data.zone.plan;
  const scopes: AccessRuleScope[] = [...(canWriteZone ? ['zone' as const] : []), ...(data.account.canWrite ? ['account' as const] : [])];
  const [scope, setScope] = useState<AccessRuleScope>(rule?.scope ?? scopes[0] ?? 'zone');
  const [value, setValue] = useState('');
  const [target, setTarget] = useState<AccessRuleTarget>('ip');
  const [targetChosen, setTargetChosen] = useState(false);
  const [mode, setMode] = useState<AccessRuleMode>((rule?.mode as AccessRuleMode | undefined) ?? 'block');
  const [notes, setNotes] = useState(rule?.notes ?? '');
  const [touched, setTouched] = useState(false);

  const writable = rule ? editable(rule, canWriteZone, data.account.canWrite) : true;
  const ruleTarget = (rule?.target ?? target) as AccessRuleTarget;
  const refused = countryBlockRefused(mode, ruleTarget, plan, scope);
  const normalized = normalizeValue(target, value);
  const valueIssue = rule ? null : !value.trim() ? t('fw_valueRequired') : !validValue(target, value) ? t('fw_targetInvalid_' + target) : null;
  const duplicate = !rule && !valueIssue && data.rules.some((entry) => entry.scope === scope && entry.target === target
    && entry.value.toLowerCase() === normalized.toLowerCase());
  const patch: AccessRulePatch = rule ? {
    ...(mode !== rule.mode ? { mode } : {}),
    ...(notes.trim() !== rule.notes ? { notes: notes.trim() } : {}),
  } : {};
  const previous: AccessRulePatch = rule ? {
    ...(patch.mode !== undefined ? { mode: rule.mode as AccessRuleMode } : {}),
    ...(patch.notes !== undefined ? { notes: rule.notes } : {}),
  } : {};
  const changed = Object.keys(patch).length > 0;
  const dirty = rule ? changed : Boolean(value.trim() || notes.trim());
  const invalid = refused || (rule ? !changed : Boolean(valueIssue || duplicate));
  const detected = !rule && value.trim() && !valueIssue ? guessTarget(value) : null;

  function changeValue(next: string) {
    setValue(next);
    const guess = guessTarget(next);
    if (!targetChosen && guess) setTarget(guess);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid || !writable) return;
    if (rule) onSave?.(patch, previous);
    else onCreate?.(scope, { mode, configuration: { target, value: normalized }, ...(notes.trim() ? { notes: notes.trim() } : {}) });
  }

  const modeField = <Select label={t('fw_action')} value={mode} onChange={(next) => setMode(next as AccessRuleMode)} className="w-full sm:w-72"
    description={refused ? <span className="text-kumo-danger">{t('fw_countryBlockEnterprise')}</span> : t('fw_modeHint_' + mode)}
    options={ACCESS_RULE_MODES.map((item) => ({ value: item, label: t('fw_mode_' + item) }))} />;
  const notesField = <InputArea label={t('fw_notesOptional')} value={notes} maxLength={500} rows={2} placeholder={t('fw_notesPlaceholder')}
    onChange={(event) => setNotes(event.target.value)} />;
  const shownValue = rule ? (rule.target === 'country' ? `${regionLabel(rule.value)} (${rule.value})` : rule.value) : '';
  const scopeText = (item: AccessRuleScope) => item === 'account' && data.account.name ? `${t('fw_scope_account')} · ${data.account.name}` : t('fw_scope_' + item);

  return <Modal size="lg" title={t(rule ? (writable ? 'fw_editTitle' : 'fw_viewTitle') : 'fw_addTitle')} busy={busy} dirty={dirty} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      {rule ? <>
        <DetailList items={[
          [t('fw_value'), <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="fh-mono [overflow-wrap:anywhere]">{shownValue}</span><CopyButton text={rule.value} size="xs" /></span>],
          [t('fw_target'), t('fw_target_' + rule.target, { defaultValue: rule.target })],
          [t('fw_scope'), scopeText(rule.scope)],
          !writable && [t('fw_action'), <Badge variant={modeVariant(rule.mode)}>{t('fw_mode_' + rule.mode, { defaultValue: rule.mode })}</Badge>],
          !writable && [t('fw_notes'), <span className="[overflow-wrap:anywhere]">{rule.notes || '—'}</span>],
          Boolean(rule.createdOn) && [t('fw_created'), <DateValue value={Date.parse(rule.createdOn!)} />],
          Boolean(rule.modifiedOn) && [t('fw_modified'), <DateValue value={Date.parse(rule.modifiedOn!)} />],
        ]} />
        {writable ? <>
          <p className="-mt-2 text-xs text-kumo-subtle">{t('fw_targetFixed')}</p>
          {rule.scope === 'account' && <Banner variant="alert" size="sm" description={t('fw_accountChange', { account: data.account.name ?? t('fw_scope_account') })} />}
          {modeField}
          {notesField}
        </> : <p className="-mt-2 text-xs text-kumo-subtle">{t('fw_readOnly_' + rule.scope)}</p>}
      </> : <>
        {scopes.length > 1 && <div className="grid gap-1.5">
          <span className="text-sm font-medium">{t('fw_scope')}</span>
          <Segmented label={t('fw_scope')} value={scope} onChange={setScope} fullWidth
            options={scopes.map((item) => ({ value: item, label: t('fw_scope_' + item) }))} />
          <span className="text-xs text-kumo-subtle">
            {scope === 'account' ? t('fw_scopeHint_account', { account: data.account.name ?? t('fw_scope_account') }) : t('fw_scopeHint_zone', { zone: data.zone.name })}
          </span>
        </div>}
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)]">
          <Input label={t('fw_valueLabel')} value={value} autoFocus autoComplete="off" spellCheck={false} className="fh-mono"
            placeholder={t('fw_valuePlaceholder')}
            description={detected ? (detected === 'country' && target === 'country'
              ? t('fw_recognisedCountry', { name: regionLabel(normalized) }) : t('fw_recognised', { target: t('fw_target_' + detected) })) : undefined}
            error={touched && (valueIssue || duplicate) ? valueIssue ?? t('fw_duplicate', { value: normalized }) : undefined}
            onChange={(event) => changeValue(event.target.value)} />
          <Select label={t('fw_target')} value={target} onChange={(next) => { setTarget(next as AccessRuleTarget); setTargetChosen(true); }}
            options={ACCESS_RULE_TARGETS.map((item) => ({ value: item, label: t('fw_target_' + item) }))} />
        </div>
        {modeField}
        {notesField}
      </>}
      {error != null && <ErrorNotice error={error} />}
      {writable ? <div className="flex flex-wrap items-center gap-2">
        {rule && onDelete && <Button type="button" variant="ghost" icon={TrashIcon} className="text-kumo-danger" onClick={onDelete}>{t('delete')}</Button>}
        <div className="ml-auto">
          <DialogActions submit={rule ? t('save') : t('fw_add')} icon={rule ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={busy}
            disabled={refused || (rule ? invalid : touched && invalid)} />
        </div>
      </div> : <div className="flex justify-end"><Button type="button" onClick={onClose}>{t('close')}</Button></div>}
    </form>
  </Modal>;
}
