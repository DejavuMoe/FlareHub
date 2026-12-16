import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, AtIcon, CopyIcon, FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions } from '../../components/layout';
import { BadgeSlot, DialogActions, Truncated, notifyError } from '../../components/network-ui';
import { IssueList } from '../../components/platform-ui';
import { ErrorNotice, Modal, Select } from '../../components/ui';
import { SettingRow } from '../../components/workbench-ui';
import { queryClient, type Zone } from '../../lib/api';
import {
  netApi, netKeys, type CatchAllAction, type CatchAllRule, type EmailAction, type EmailRouting, type EmailRule, type EmailRuleInput,
} from '../../lib/api-network';
import { optimistic } from '../../lib/optimistic';
import { sortRows, useUrlSort } from '../../lib/table-sort';
import { notify } from '../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../lib/undo';
import {
  ActionBadge, actionTarget, addressesUnavailable, isCatchAllRule, isSimpleRule, isWranglerManaged, ruleAddress, useCatchAll, useEmailAddresses,
  useEmailRouting, verifiedAddresses, type EmailView,
} from './email-shared';
import { DataTable, tableColumns } from '../../components/data-table';

type ActionKind = 'forward' | 'worker' | 'drop';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i;

function invalidateEmail(zoneId: string) {
  void queryClient.invalidateQueries({ queryKey: netKeys.email(zoneId) });
}

// =======================================================================================
// Destination pickers (verified addresses / Worker scripts)
// =======================================================================================

function useWorkers(accountId: string, enabled: boolean) {
  return useQuery({
    queryKey: netKeys.workers(accountId),
    queryFn: ({ signal }) => netApi.workers(accountId, signal),
    enabled,
    retry: 1,
    staleTime: 5 * 60_000,
  });
}

function DestinationField({ zone, value, onChange, error, onView }: {
  zone: Zone;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  onView?: (view: EmailView) => void;
}) {
  const { t } = useTranslation();
  const addresses = useEmailAddresses(zone.cfAccountId);
  const verified = verifiedAddresses(addresses.data?.addresses);
  const pending = (addresses.data?.addresses ?? []).filter((address) => !address.verified).map((address) => address.email);
  const known = verified.includes(value) || pending.includes(value);
  const unavailable = addressesUnavailable(addresses);
  // Typed address when the account list is unavailable or the rule uses an address that is not listed.
  if (unavailable || (addresses.isSuccess && !verified.length) || (value && addresses.isSuccess && !known)) {
    return <div className="grid gap-2">
      <Input label={t('net_destination')} type="email" value={value} placeholder="me@example.net" autoComplete="off" spellCheck={false}
        error={error} description={unavailable ? t('net_addressesUnavailable') : t('net_destinationTypedHint')}
        onChange={(event) => onChange(event.target.value)} />
      {addresses.isSuccess && !verified.length && <Banner variant="alert" size="sm" description={<span>
        {t('net_noVerifiedAddresses')}{' '}
        {onView && <button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => onView('addresses')}>{t('net_goToAddresses')}</button>}
      </span>} />}
    </div>;
  }
  return <Select label={t('net_destination')} value={value} onChange={onChange}
    placeholder={addresses.isPending ? t('loading') : t('net_chooseDestination')} description={t('net_destinationHint')}
    options={[
      ...verified.map((email) => ({ value: email, label: email })),
      ...pending.map((email) => ({ value: email, label: t('net_pendingAddressOption', { email }), disabled: true })),
    ]} />;
}

function WorkerField({ accountId, value, onChange, error }: { accountId: string; value: string; onChange: (value: string) => void; error?: string }) {
  const { t } = useTranslation();
  const workers = useWorkers(accountId, true);
  const scripts = [...(workers.data?.scripts ?? [])].sort((a, b) =>
    Number(b.handlers.includes('email')) - Number(a.handlers.includes('email')) || a.id.localeCompare(b.id));
  if (workers.isError || (workers.isSuccess && !scripts.length) || (value && workers.isSuccess && !scripts.some((s) => s.id === value))) {
    return <Input label={t('net_worker')} value={value} placeholder="email-worker" className="font-mono" spellCheck={false} autoComplete="off"
      error={error} description={workers.isError ? t('net_workersUnavailable') : t('net_workerTypedHint')} onChange={(event) => onChange(event.target.value)} />;
  }
  return <Select label={t('net_worker')} value={value} onChange={onChange} placeholder={workers.isPending ? t('loading') : t('net_chooseWorker')}
    description={t('net_workerHint')}
    options={scripts.map((script) => ({
      value: script.id,
      label: <span className="flex items-center justify-between gap-3">
        <span className="fh-mono truncate">{script.id}</span>
        {script.handlers.includes('email') && <Badge variant="purple">{t('net_emailHandler')}</Badge>}
      </span>,
    }))} />;
}

function ActionFields({ zone, kind, onKind, destination, onDestination, worker, onWorker, touched, onView, allowDrop = true }: {
  zone: Zone;
  kind: ActionKind;
  onKind: (kind: ActionKind) => void;
  destination: string;
  onDestination: (value: string) => void;
  worker: string;
  onWorker: (value: string) => void;
  touched: boolean;
  onView?: (view: EmailView) => void;
  allowDrop?: boolean;
}) {
  const { t } = useTranslation();
  const kinds: ActionKind[] = allowDrop ? ['forward', 'worker', 'drop'] : ['forward', 'worker'];
  return <div className="grid gap-4 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
    <Select label={t('net_emailActionLabel')} value={kind} onChange={(next) => onKind(next as ActionKind)}
      options={kinds.map((item) => ({
        value: item,
        label: <span className="flex flex-col">
          <span>{t(`net_emailAction_${item}`)}</span>
          <span className="text-xs text-kumo-subtle">{t(`net_emailActionHint_${item}`)}</span>
        </span>,
      }))} />
    {kind === 'forward' && <DestinationField zone={zone} value={destination} onChange={onDestination} onView={onView}
      error={touched && !EMAIL_RE.test(destination.trim()) ? t('net_errEmail') : undefined} />}
    {kind === 'worker' && <WorkerField accountId={zone.cfAccountId} value={worker} onChange={onWorker}
      error={touched && !worker.trim() ? t('net_errRequired') : undefined} />}
    {kind === 'drop' && <div className="flex items-end pb-2 text-sm text-kumo-subtle">{t('net_emailActionHint_drop')}</div>}
  </div>;
}

function actionValid(kind: ActionKind, destination: string, worker: string) {
  return kind === 'drop' || (kind === 'forward' ? EMAIL_RE.test(destination.trim()) : worker.trim().length > 0);
}

// =======================================================================================
// Rules tab
// =======================================================================================

export function EmailRulesTab({ zone, canWrite, onView }: { zone: Zone; canWrite: boolean; onView: (view: EmailView) => void }) {
  const { t, i18n } = useTranslation();
  const routing = useEmailRouting(zone);
  const [sort, toggleSort] = useUrlSort();
  const [dialog, setDialog] = useState<{ kind: 'add' } | { kind: 'edit'; rule: EmailRule } | null>(null);
  // Rules run in priority order, so that is the order shown until another column is chosen.
  const custom = (routing.data?.rules ?? []).filter((rule) => !isCatchAllRule(rule));
  const rules = sort ? sortRows(custom, sort, {
    address: (rule) => ruleAddress(rule) ?? null,
    action: (rule) => rule.actions[0]?.type ?? null,
    destination: (rule) => actionTarget(rule.actions) || null,
    priority: (rule) => rule.priority ?? null,
    enabled: (rule) => (rule.enabled === false ? 0 : 1),
  }, i18n.resolvedLanguage)
    : [...custom].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0) || (ruleAddress(a) ?? '').localeCompare(ruleAddress(b) ?? ''));
  // The switch flips at once; a failure flips it back, and the toast's Undo flips it again.
  const toggle = useMutation(optimistic(netKeys.email(zone.cfZoneId), (data: EmailRouting, { rule, enabled }: { rule: EmailRule; enabled: boolean }) => ({
    ...data, rules: data.rules.map((item) => item.id === rule.id ? { ...item, enabled } : item),
  }), {
    mutationFn: ({ rule, enabled }) => netApi.toggleEmailRule(zone.cfZoneId, rule.id, enabled),
    failed: t('net_ruleToggleFailed'),
    onSuccess: (result, vars) => {
      queryClient.setQueryData(netKeys.email(zone.cfZoneId), (previous: EmailRouting | undefined) =>
        previous ? { ...previous, rules: previous.rules.map((rule) => (rule.id === result.rule.id ? result.rule : rule)) } : previous);
      notifyWithUndo(t(result.rule.enabled ? 'net_ruleEnabled' : 'net_ruleDisabled', { address: ruleAddress(result.rule) ?? result.rule.name ?? '' }),
        () => toggle.mutate({ ...vars, enabled: !vars.enabled }));
    },
  }));
  const remove = (rule: EmailRule) => deleteWithUndo<EmailRouting>({
    queryKey: netKeys.email(zone.cfZoneId),
    hide: (data) => ({ ...data, rules: data.rules.filter((item) => item.id !== rule.id) }),
    commit: () => netApi.deleteEmailRule(zone.cfZoneId, rule.id),
    message: t('net_ruleDeleted', { address: ruleAddress(rule) ?? rule.name ?? rule.id }),
  });

  const columns = tableColumns(
    [t('net_customAddress'), t('net_emailActionLabel'), t('net_destination'), t('priority'), t('enabled'), <span className="sr-only">{t('actions')}</span>],
    ['28%', '9.5rem', '30%', '6rem', '6.5rem', '3.5rem'], ['address', 'action', 'destination', 'priority', 'enabled'],
  ).map((column, index) => (index === 3 ? { ...column, className: 'text-right' } : column));

  return <div className="grid gap-4">
    <Panel title={t('net_customAddresses')} description={t('net_customAddressesDescription', { zone: zone.name })}
      actions={<>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={routing.isFetching} onClick={() => void routing.refetch()}>{t('refresh')}</Button>
        {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('net_addRule')}</Button>}
      </>}>
      {routing.isError ? <PanelError error={routing.error} retry={() => void routing.refetch()} />
        : <DataTable label={t('net_customAddresses')} columns={columns} loading={routing.isPending} sort={sort} onSort={toggleSort}
          empty={!rules.length ? <EmptyState compact icon={AtIcon} title={t('net_noRules')} description={t('net_noRulesHint', { zone: zone.name })} /> : undefined}>
          {rules.map((rule) => {
            const address = ruleAddress(rule);
            const managed = isWranglerManaged(rule.source);
            const simple = isSimpleRule(rule);
            const editable = canWrite && !managed;
            return <Table.Row key={rule.id}>
              <Table.Cell>
                <span className="flex min-w-0 flex-col">
                  <span className="flex min-w-0 items-center gap-2">
                    <Truncated text={address ?? t('net_compoundMatcher')} mono className="font-medium" />
                    {managed && <Badge variant="outline">{t('net_wrangler')}</Badge>}
                  </span>
                  {rule.name && <span className="truncate text-xs text-kumo-subtle" title={rule.name}>{rule.name}</span>}
                </span>
              </Table.Cell>
              <Table.Cell><BadgeSlot><ActionBadge action={rule.actions[0]} /></BadgeSlot></Table.Cell>
              <Table.Cell><Truncated text={actionTarget(rule.actions)} mono /></Table.Cell>
              <Table.Cell className="tabular text-right">{rule.priority ?? '—'}</Table.Cell>
              <Table.Cell>
                <Switch aria-label={t('net_ruleEnabledLabel', { address: address ?? rule.id })} checked={rule.enabled !== false}
                  disabled={!editable} title={managed ? t('net_wranglerHint') : undefined}
                  onCheckedChange={(value) => toggle.mutate({ rule, enabled: value })} />
              </Table.Cell>
              <Table.Cell className="text-right">
                <RowActions label={t('net_ruleActions', { address: address ?? rule.id })} actions={[
                  editable && simple && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', rule }) },
                  address ? { label: t('net_copyAddress'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(address) } : null,
                  editable && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
                ]} />
              </Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
      {rules.some((rule) => !isSimpleRule(rule) || isWranglerManaged(rule.source)) && <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
        {t('net_rulesReadOnlyNote')}
      </p>}
    </Panel>

    <CatchAllPanel zone={zone} canWrite={canWrite} onView={onView} />

    {(dialog?.kind === 'add' || dialog?.kind === 'edit') && <RuleDialog zone={zone} rule={dialog.kind === 'edit' ? dialog.rule : undefined}
      existing={rules} onView={onView} onClose={() => setDialog(null)} />}
  </div>;
}

function RuleDialog({ zone, rule, existing, onView, onClose }: {
  zone: Zone;
  rule?: EmailRule;
  existing: EmailRule[];
  onView: (view: EmailView) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const domain = zone.name.toLowerCase();
  const original = rule ? ruleAddress(rule) ?? '' : '';
  const action = rule?.actions[0];
  const [local, setLocal] = useState(original.toLowerCase().endsWith('@' + domain) ? original.slice(0, -(domain.length + 1)) : original);
  const [kind, setKind] = useState<ActionKind>((action?.type as ActionKind | null) ?? 'forward');
  const [destination, setDestination] = useState(action?.type === 'forward' ? action.value[0] ?? '' : '');
  const extraDestinations = action?.type === 'forward' ? action.value.slice(1) : [];
  const [worker, setWorker] = useState(action?.type === 'worker' ? action.value[0] ?? '' : '');
  const [name, setName] = useState(rule?.name ?? '');
  const [priority, setPriority] = useState(rule?.priority != null ? String(rule.priority) : '');
  const [enabled, setEnabled] = useState(rule?.enabled !== false);
  const [touched, setTouched] = useState(false);

  const trimmed = local.trim();
  const address = trimmed.includes('@') ? trimmed.toLowerCase() : `${trimmed.toLowerCase()}@${domain}`;
  const localIssue = !trimmed ? 'net_errRequired'
    : trimmed.includes('@') ? (!EMAIL_RE.test(trimmed) ? 'net_errEmail' : !trimmed.toLowerCase().endsWith('@' + domain) ? 'net_errOtherDomain' : null)
      : !LOCAL_RE.test(trimmed) ? 'net_errLocalPart' : null;
  const duplicate = existing.some((other) => other.id !== rule?.id && (ruleAddress(other) ?? '').toLowerCase() === address);
  const priorityIssue = priority.trim() && (!/^\d+$/.test(priority.trim()) || Number(priority) > 1_000_000) ? 'net_errPriority' : null;
  const invalid = Boolean(localIssue || duplicate || priorityIssue || !actionValid(kind, destination, worker));

  const save = useMutation({
    mutationFn: () => {
      const actions: EmailAction[] = [kind === 'drop' ? { type: 'drop' }
        : kind === 'worker' ? { type: 'worker', value: [worker.trim()] }
          : { type: 'forward', value: [destination.trim(), ...extraDestinations] }];
      const input: EmailRuleInput = {
        enabled,
        matchers: [{ type: 'literal', field: 'to', value: address }],
        actions,
        ...(name.trim() ? { name: name.trim() } : rule?.name ? { name: '' } : {}),
        ...(priority.trim() ? { priority: Number(priority) } : {}),
      };
      return rule ? netApi.updateEmailRule(zone.cfZoneId, rule.id, input) : netApi.createEmailRule(zone.cfZoneId, input);
    },
    onSuccess: () => {
      notify.success(t(rule ? 'net_ruleUpdated' : 'net_ruleCreated', { address }));
      invalidateEmail(zone.cfZoneId);
      onClose();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!invalid) save.mutate();
  };

  return <Modal size="xl" title={rule ? t('net_editRuleTitle', { address: original }) : t('net_addRuleTitle')}
    description={t('net_ruleDialogDescription', { zone: zone.name })} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Input label={t('net_customAddress')} value={local} placeholder="hello" autoFocus autoComplete="off" spellCheck={false}
          description={<span>{t('net_customAddressHint')} <code className="fh-mono">{trimmed ? address : `…@${domain}`}</code></span>}
          error={touched && (localIssue || duplicate) ? t(duplicate ? 'net_errDuplicateRule' : localIssue!, { domain }) : undefined}
          onChange={(event) => setLocal(event.target.value)} />
        <Input label={t('net_ruleNameOptional')} value={name} maxLength={256} placeholder={t('net_ruleNamePlaceholder')}
          onChange={(event) => setName(event.target.value)} />
      </div>
      <ActionFields zone={zone} kind={kind} onKind={setKind} destination={destination} onDestination={setDestination}
        worker={worker} onWorker={setWorker} touched={touched} onView={(view) => { onClose(); onView(view); }} />
      {extraDestinations.length > 0 && kind === 'forward' && <p className="text-xs text-kumo-subtle">
        {t('net_extraDestinationsKept', { addresses: extraDestinations.join(', ') })}</p>}
      <div className="grid items-end gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
        <Input label={t('net_priorityOptional')} inputMode="numeric" value={priority} placeholder="0"
          error={touched && priorityIssue ? t(priorityIssue) : undefined} onChange={(event) => setPriority(event.target.value)} />
        <div className="pb-2"><Switch label={t('net_ruleActive')} checked={enabled} onCheckedChange={setEnabled} /></div>
      </div>
      {save.error != null && <div className="grid gap-2"><ErrorNotice error={save.error} /><IssueList error={save.error} /></div>}
      <DialogActions submit={rule ? t('save') : t('net_addRule')} icon={rule ? FloppyDiskIcon : PlusIcon} onClose={onClose}
        busy={save.isPending} disabled={touched && invalid} />
    </form>
  </Modal>;
}

// =======================================================================================
// Catch-all
// =======================================================================================

function catchAllAction(rule: CatchAllRule | undefined): CatchAllAction {
  const action = rule?.actions[0];
  if (action?.type === 'forward' && action.value[0]) return { type: 'forward', value: [action.value[0]] };
  if (action?.type === 'worker' && action.value[0]) return { type: 'worker', value: [action.value[0]] };
  return { type: 'drop' };
}

function CatchAllPanel({ zone, canWrite, onView }: { zone: Zone; canWrite: boolean; onView: (view: EmailView) => void }) {
  const { t } = useTranslation();
  const catchAll = useCatchAll(zone);
  const [editing, setEditing] = useState(false);
  const rule = catchAll.data?.rule;
  const managed = isWranglerManaged(rule?.source);
  const current = catchAllAction(rule);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => netApi.updateCatchAll(zone.cfZoneId, { enabled, action: current }),
    onSuccess: (result) => {
      queryClient.setQueryData(netKeys.catchAll(zone.cfZoneId), result);
      notify.success(t(result.rule.enabled ? 'net_catchAllEnabled' : 'net_catchAllDisabled'));
    },
    onError: (error) => notifyError(t('net_catchAllFailed'), error),
  });
  const target = current.type === 'drop' ? null : current.value[0];

  return <Panel title={t('net_catchAllAddress')} description={t('net_catchAllAddressDescription', { zone: zone.name })}
    actions={canWrite && !managed && <Button size="sm" icon={PencilSimpleIcon} disabled={!rule} onClick={() => setEditing(true)}>{t('edit')}</Button>}>
    {catchAll.isError ? <PanelError error={catchAll.error} retry={() => void catchAll.refetch()} />
      : <SettingRow label={<span className="flex items-center gap-2">{t('net_catchAllStatus')}{managed && <Badge variant="outline">{t('net_wrangler')}</Badge>}</span>}
        description={rule ? <span className="flex min-w-0 flex-wrap items-center gap-2">
          <ActionBadge action={{ type: current.type, value: target ? [target] : [] }} />
          {target && <span className="fh-mono truncate" title={target}>{target}</span>}
        </span> : <span className="fh-skeleton inline-block h-3 w-40" />}>
        <Switch label={t(rule?.enabled ? 'enabled' : 'disabled')} checked={rule?.enabled === true}
          disabled={!canWrite || managed || !rule || toggle.isPending} onCheckedChange={(value) => toggle.mutate(value)} />
      </SettingRow>}
    {editing && rule && <CatchAllDialog zone={zone} rule={rule} onView={onView} onClose={() => setEditing(false)} />}
  </Panel>;
}

function CatchAllDialog({ zone, rule, onView, onClose }: { zone: Zone; rule: CatchAllRule; onView: (view: EmailView) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const current = catchAllAction(rule);
  const [enabled, setEnabled] = useState(rule.enabled === true);
  const [kind, setKind] = useState<ActionKind>(current.type);
  const [destination, setDestination] = useState(current.type === 'forward' ? current.value[0] : '');
  const [worker, setWorker] = useState(current.type === 'worker' ? current.value[0] : '');
  const [touched, setTouched] = useState(false);
  const invalid = !actionValid(kind, destination, worker);
  const save = useMutation({
    mutationFn: () => netApi.updateCatchAll(zone.cfZoneId, {
      enabled,
      action: kind === 'drop' ? { type: 'drop' } : kind === 'worker' ? { type: 'worker', value: [worker.trim()] } : { type: 'forward', value: [destination.trim()] },
    }),
    onSuccess: (result) => {
      queryClient.setQueryData(netKeys.catchAll(zone.cfZoneId), result);
      notify.success(t('net_catchAllSavedEmail'));
      onClose();
    },
  });
  return <Modal size="xl" title={t('net_editCatchAllEmail')} description={t('net_catchAllAddressDescription', { zone: zone.name })}
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-5" noValidate onSubmit={(event) => { event.preventDefault(); setTouched(true); if (!invalid) save.mutate(); }}>
      <Switch label={t('net_catchAllEnable')} checked={enabled} onCheckedChange={setEnabled} />
      <ActionFields zone={zone} kind={kind} onKind={setKind} destination={destination} onDestination={setDestination}
        worker={worker} onWorker={setWorker} touched={touched} onView={(view) => { onClose(); onView(view); }} />
      {save.error != null && <div className="grid gap-2"><ErrorNotice error={save.error} /><IssueList error={save.error} /></div>}
      <DialogActions submit={t('save')} icon={FloppyDiskIcon} onClose={onClose} busy={save.isPending} disabled={touched && invalid} />
    </form>
  </Modal>;
}
