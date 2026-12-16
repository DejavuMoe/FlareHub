import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CopyIcon, EnvelopeSimpleIcon, PaperPlaneTiltIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions, SearchField, Toolbar } from '../../components/layout';
import { BadgeSlot, DialogActions, DotBadge, Truncated } from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { Confirm, ErrorNotice, Modal } from '../../components/ui';
import { queryClient, type Zone } from '../../lib/api';
import { netApi, netKeys, type EmailAddress } from '../../lib/api-network';
import { describeError } from '../../lib/optimistic';
import { useSearchText } from '../../lib/search-state';
import { sortRows, useUrlSort } from '../../lib/table-sort';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { actionTarget, useEmailAddresses, useEmailRouting } from './email-shared';
import { DataTable, tableColumns } from '../../components/data-table';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 90;

type Dialog = { kind: 'add' } | { kind: 'delete'; address: EmailAddress };

/**
 * Destination addresses belong to the account (shared by every zone in it). The API has no "resend
 * verification" call; for a pending address the console re-adds it, which sends a new verification email.
 */
export function EmailAddressesTab({ zone, canWrite }: { zone: Zone; canWrite: boolean }) {
  const { t, i18n } = useTranslation();
  const accountId = zone.cfAccountId;
  const addresses = useEmailAddresses(accountId);
  const routing = useEmailRouting(zone);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [query, setQuery] = useSearchText();
  const [sort, toggleSort] = useUrlSort();
  const needle = query.trim().toLowerCase();
  const usage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rule of routing.data?.rules ?? []) {
      for (const email of (actionTarget(rule.actions.filter((action) => action.type === 'forward')) ?? '').split(', ').filter(Boolean)) {
        counts.set(email.toLowerCase(), (counts.get(email.toLowerCase()) ?? 0) + 1);
      }
    }
    return counts;
  }, [routing.data]);
  // Without a chosen order, addresses still waiting for verification come first.
  const list = useMemo(() => {
    const matching = (addresses.data?.addresses ?? []).filter((address) => !needle || address.email.toLowerCase().includes(needle));
    return sort ? sortRows(matching, sort, {
      email: (address) => address.email,
      status: (address) => (address.verified ? 1 : 0),
      used: (address) => usage.get(address.email.toLowerCase()) ?? 0,
      created: (address) => Date.parse(address.created ?? '') || null,
      verified: (address) => Date.parse(address.verified ?? '') || null,
    }, i18n.resolvedLanguage)
      : [...matching].sort((a, b) => Number(Boolean(a.verified)) - Number(Boolean(b.verified)) || a.email.localeCompare(b.email));
  }, [addresses.data, needle, sort, usage, i18n.resolvedLanguage]);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: netKeys.addresses(accountId) });

  // An address still used by forwarding rules is confirmed first (those rules stop delivering); any other
  // address is hidden at once and removed after the undo window, so it never has to be verified again.
  const remove = useMutation({
    mutationFn: (address: EmailAddress) => netApi.deleteEmailAddress(accountId, address.id),
    onSuccess: (_, address) => {
      notify.success(t('net_addressDeleted', { email: address.email }));
      refresh();
      setDialog(null);
    },
  });
  const deleteAddress = (address: EmailAddress) => {
    if ((usage.get(address.email.toLowerCase()) ?? 0) > 0) {
      remove.reset();
      setDialog({ kind: 'delete', address });
      return;
    }
    deleteWithUndo<{ addresses: EmailAddress[] }>({
      queryKey: netKeys.addresses(accountId),
      hide: (data) => ({ ...data, addresses: data.addresses.filter((item) => item.id !== address.id) }),
      commit: () => netApi.deleteEmailAddress(accountId, address.id),
      message: t('net_addressDeleted', { email: address.email }),
    });
  };
  // The API has no resend call: removing and re-adding a pending address sends a new link. Nothing is lost,
  // since the address was not verified yet, so this runs without asking.
  const resend = useMutation({
    mutationFn: async (address: EmailAddress) => {
      await netApi.deleteEmailAddress(accountId, address.id);
      return netApi.createEmailAddress(accountId, address.email);
    },
    onSuccess: (_, address) => notify.success(t('net_verificationResent', { email: address.email })),
    onError: (error, address) => notify.error(t('net_resendFailed', { email: address.email }), describeError(error)),
    onSettled: refresh,
  });

  const columns = tableColumns(
    [t('email'), t('status'), t('net_usedByRules'), t('created'), t('net_verifiedAt'), <span className="sr-only">{t('actions')}</span>],
    ['38%', '9.5rem', '7rem', '12rem', '12rem', '3.5rem'], ['email', 'status', 'used', 'created', 'verified'],
  ).map((column, index) => (index === 2 ? { ...column, className: 'text-right' } : column));

  return <Panel title={t('net_destinationAddresses')}
    description={t('net_destinationAddressesDescription', { account: zone.accountName ?? zone.cfAccountId })}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('net_addAddress')}</Button>}>
    <Toolbar end={<Button size="sm" icon={ArrowsClockwiseIcon} loading={addresses.isFetching} onClick={() => void addresses.refetch()}>{t('refresh')}</Button>}>
      <SearchField value={query} onChange={setQuery} placeholder={t('net_searchAddresses')} />
    </Toolbar>
    {addresses.isError ? <PanelError error={addresses.error} retry={() => void addresses.refetch()} />
      : <DataTable label={t('net_destinationAddresses')} columns={columns} loading={addresses.isPending} sort={sort} onSort={toggleSort}
        empty={!list.length ? (needle ? <EmptyState compact title={t('net_noAddressMatch', { query })} />
          : <EmptyState compact icon={EnvelopeSimpleIcon} title={t('net_noAddresses')} description={t('net_noAddressesHint')} />) : undefined}>
        {list.map((address) => {
          const used = usage.get(address.email.toLowerCase()) ?? 0;
          return <Table.Row key={address.id}>
            <Table.Cell><Truncated text={address.email} mono className="font-medium" /></Table.Cell>
            <Table.Cell><BadgeSlot>{address.verified
              ? <DotBadge variant="success">{t('net_addressVerified')}</DotBadge>
              : <DotBadge variant="warning">{t('net_addressPending')}</DotBadge>}</BadgeSlot></Table.Cell>
            <Table.Cell className="tabular text-right">{routing.isPending ? <span className="fh-skeleton inline-block h-4 w-6" /> : used || '—'}</Table.Cell>
            <Table.Cell><IsoDate value={address.created} /></Table.Cell>
            <Table.Cell><IsoDate value={address.verified} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('net_addressActions', { email: address.email })} actions={[
                { label: t('net_copyAddress'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(address.email) },
                canWrite && !address.verified && { label: t('net_resendVerification'), icon: PaperPlaneTiltIcon, disabled: resend.isPending, onSelect: () => resend.mutate(address) },
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => deleteAddress(address) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}

    {dialog?.kind === 'add' && <AddAddressDialog accountId={accountId} existing={addresses.data?.addresses ?? []} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'delete' && <Confirm title={t('net_deleteAddressTitle')} action={t('delete')}
      description={[t('net_deleteAddressPrompt', { email: dialog.address.email }), t('net_deleteAddressInUse', { zone: zone.name })].join('\n\n')}
      busy={remove.isPending} error={remove.error} onClose={() => setDialog(null)} onConfirm={() => remove.mutate(dialog.address)} />}
  </Panel>;
}

function AddAddressDialog({ accountId, existing, onClose }: { accountId: string; existing: EmailAddress[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [touched, setTouched] = useState(false);
  const value = email.trim();
  const duplicate = existing.some((address) => address.email.toLowerCase() === value.toLowerCase());
  const issue = !EMAIL_RE.test(value) ? 'net_errEmail' : value.length > EMAIL_MAX ? 'net_errEmailLength' : duplicate ? 'net_errAddressExists' : null;
  const create = useMutation({
    mutationFn: () => netApi.createEmailAddress(accountId, value),
    onSuccess: ({ address }) => {
      notify.success(t('net_addressAdded', { email: address.email }), t('net_addressAddedHint'));
      void queryClient.invalidateQueries({ queryKey: netKeys.addresses(accountId) });
      onClose();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!issue) create.mutate();
  };
  return <Modal title={t('net_addAddressTitle')} description={t('net_addAddressDescription')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      <Input label={t('email')} type="email" value={email} autoFocus autoComplete="off" spellCheck={false} placeholder="me@example.net"
        maxLength={EMAIL_MAX} error={touched && issue ? t(issue, { max: EMAIL_MAX }) : undefined} onChange={(event) => setEmail(event.target.value)} />
      <ErrorNotice error={create.error} />
      <DialogActions submit={t('net_addAddress')} icon={PlusIcon} onClose={onClose} busy={create.isPending} disabled={touched && Boolean(issue)} />
    </form>
  </Modal>;
}
