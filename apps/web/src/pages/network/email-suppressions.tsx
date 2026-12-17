import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CopyIcon, PencilSimpleIcon, PlusIcon, ProhibitIcon, ShieldSlashIcon, TrashIcon } from '@phosphor-icons/react';
import {
  CreateSuppressionSchema, SUPPRESSION_NOTE_MAX, SUPPRESSION_REASONS, UpdateSuppressionSchema, type SuppressionScope,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, tableColumns } from '../../components/data-table';
import { EmptyState, Panel, PanelError, RowActions, SearchField, Toolbar } from '../../components/layout';
import { BadgeSlot, DotBadge, Truncated } from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { useDebounced } from '../../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { queryClient, type Zone } from '../../lib/api';
import { sendingApi, sendingKeys, type Suppression, type SuppressionList } from '../../lib/api-email-sending';
import { useFormCheck } from '../../lib/form-check';
import { useSearchText } from '../../lib/search-state';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { useSendingOverview } from './email-sending';

const reasonVariants: Record<string, 'error' | 'warning' | 'neutral' | 'info' | 'purple'> = {
  hard_bounce: 'error', soft_bounce: 'warning', complaint: 'purple', manual: 'neutral', policy: 'info',
};

/** Expiry choices as days from now; `never` is a permanent suppression. */
const EXPIRY_CHOICES = ['never', '7', '30', '90', '365'] as const;
type Expiry = (typeof EXPIRY_CHOICES)[number];
const expiryDate = (choice: Expiry) => (choice === 'never' ? undefined : new Date(Date.now() + Number(choice) * 86_400_000).toISOString());

function ReasonBadge({ reason }: { reason: string }) {
  const { t } = useTranslation();
  return <DotBadge variant={reasonVariants[reason] ?? 'neutral'}>{t(`es_reason_${reason}`, { defaultValue: reason })}</DotBadge>;
}

function ScopeText({ scope }: { scope: SuppressionScope }) {
  const { t } = useTranslation();
  return scope.type === 'account' ? <span className="text-kumo-subtle">{t('es_scopeAccount')}</span> : <Truncated text={scope.value} mono />;
}

// =======================================================================================
// Add / edit
// =======================================================================================

function AddSuppressionDialog({ accountId, domains, onClose }: { accountId: string; domains: string[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [scopeType, setScopeType] = useState<'account' | 'sending_domain'>('account');
  const [domain, setDomain] = useState(domains[0] ?? '');
  const [note, setNote] = useState('');
  const [expiry, setExpiry] = useState<Expiry>('never');
  const values = {
    email, scope: scopeType === 'account' ? { type: 'account' as const } : { type: 'sending_domain' as const, value: domain },
    ...(note.trim() ? { note } : {}), ...(expiry !== 'never' ? { expiresAt: expiryDate(expiry) } : {}),
  };
  const create = useMutation({
    mutationFn: () => sendingApi.createSuppression(accountId, { ...values, expiresAt: expiryDate(expiry) }),
    onSuccess: ({ suppression }) => {
      notify.success(t('es_suppressed', { email: suppression.email }));
      void queryClient.invalidateQueries({ queryKey: sendingKeys.suppressionsAll(accountId) });
      onClose();
    },
  });
  const check = useFormCheck(CreateSuppressionSchema, values, create.error, { fields: ['email', 'scope', 'note', 'expiresAt'] });
  return <Modal title={t('es_suppressTitle')} description={t('es_suppressDescription')} busy={create.isPending} dirty={Boolean(email.trim() || note.trim())} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => create.mutate())}>
      <Input label={t('email')} type="email" value={email} autoFocus autoComplete="off" spellCheck={false} placeholder="someone@example.org"
        onChange={(event) => setEmail(event.target.value)} {...check.field('email')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('es_scope')}</span>
        <Segmented label={t('es_scope')} size="base" fullWidth value={scopeType} onChange={setScopeType}
          options={[{ value: 'account', label: t('es_scopeAccount') }, { value: 'sending_domain', label: t('es_scopeDomain') }]} />
        <p className="text-sm text-kumo-subtle">{t(scopeType === 'account' ? 'es_scopeAccountHint' : 'es_scopeDomainHint')}</p>
      </div>
      {scopeType === 'sending_domain' && (domains.length
        ? <Select label={t('es_sendingDomain')} value={domain} onChange={setDomain} options={domains.map((value) => ({ value, label: value }))}
          {...check.field('scope.value')} />
        : <Input label={t('es_sendingDomain')} value={domain} autoComplete="off" spellCheck={false} placeholder="mail.example.org"
          onChange={(event) => setDomain(event.target.value)} {...check.field('scope.value')} />)}
      <InputArea label={t('es_note')} rows={2} value={note} maxLength={SUPPRESSION_NOTE_MAX} placeholder={t('es_notePlaceholder')}
        description={t('es_noteHint')} onChange={(event) => setNote(event.target.value)} {...check.field('note')} />
      <Select label={t('es_expiry')} value={expiry} onChange={(next) => setExpiry(next as Expiry)} description={t('es_expiryHint')}
        options={EXPIRY_CHOICES.map((value) => ({ value, label: t(`es_expiry_${value}`) }))} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <FormActions submit={t('es_suppress')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function EditSuppressionDialog({ accountId, row, onClose }: { accountId: string; row: Suppression; onClose: () => void }) {
  const { t } = useTranslation();
  const [note, setNote] = useState(row.note ?? '');
  const [expiry, setExpiry] = useState<Expiry | 'keep'>('keep');
  const values = {
    ...(note.trim() !== (row.note ?? '') ? { note: note.trim() } : {}),
    ...(expiry === 'keep' ? {} : { expiresAt: expiry === 'never' ? null : expiryDate(expiry) }),
  };
  const save = useMutation({
    mutationFn: () => sendingApi.updateSuppression(accountId, row.id, values),
    onSuccess: ({ suppression }) => {
      notify.success(t('saved'), suppression.email);
      void queryClient.invalidateQueries({ queryKey: sendingKeys.suppressionsAll(accountId) });
      onClose();
    },
  });
  const check = useFormCheck(UpdateSuppressionSchema, values, save.error, { fields: ['note', 'expiresAt'] });
  const dirty = Object.keys(values).length > 0;
  return <Modal title={t('es_editSuppression')} description={row.email} busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={(event) => {
      if (dirty) return check.submit(() => save.mutate())(event);
      // Nothing changed: there is nothing to send.
      event.preventDefault();
      onClose();
    }}>
      <InputArea label={t('es_note')} rows={3} value={note} autoFocus maxLength={SUPPRESSION_NOTE_MAX} placeholder={t('es_notePlaceholder')}
        description={t('es_noteClearHint')} onChange={(event) => setNote(event.target.value)} {...check.field('note')} />
      <Select label={t('es_expiry')} value={expiry} onChange={(next) => setExpiry(next as Expiry | 'keep')}
        description={row.expiresAt ? t('es_expiresOn', { date: new Date(row.expiresAt).toLocaleDateString() }) : t('es_permanent')}
        options={[{ value: 'keep', label: t('es_expiry_keep') }, ...EXPIRY_CHOICES.map((value) => ({ value, label: t(`es_expiry_${value}`) }))]} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Tab
// =======================================================================================

type Dialog = { kind: 'add' } | { kind: 'edit'; row: Suppression };

/**
 * The account's suppression list: addresses Email Sending skips after a bounce, a complaint, a policy decision or
 * by hand. Search and the reason filter run at Cloudflare, so they reach past the first thousand entries.
 */
export function EmailSuppressionsTab({ zone, canWrite }: { zone: Zone; canWrite: boolean }) {
  const { t } = useTranslation();
  const accountId = zone.cfAccountId;
  const [text, setText] = useSearchText();
  const [reason, setReason] = useState('');
  const search = useDebounced(text.trim(), 300);
  const filter = { search: search || undefined, reason: reason || undefined };
  const key = sendingKeys.suppressions(accountId, filter);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => sendingApi.suppressions(accountId, filter, signal), placeholderData: (previous) => previous });
  // The zone's sending subdomains, offered when a suppression is meant for one of them.
  const overview = useSendingOverview(zone.cfZoneId);
  const domains = overview.data?.available ? overview.data.subdomains.map((sub) => sub.name) : [];
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const data = list.data;
  const rows = data?.available ? data.suppressions : [];
  const filtered = Boolean(search || reason);

  const remove = (row: Suppression) => deleteWithUndo<SuppressionList>({
    queryKey: key,
    hide: (current) => (current.available ? { ...current, suppressions: current.suppressions.filter((item) => item.id !== row.id) } : current),
    message: t('es_lifted', { email: row.email }),
    commit: () => sendingApi.removeSuppression(accountId, row.id),
    invalidate: [sendingKeys.suppressionsAll(accountId)],
  });

  if (data && !data.available) {
    return <div className="panel"><EmptyState icon={ProhibitIcon} title={t('es_unavailable')} description={<>{t('es_unavailableHint')}<span className="mt-1 block text-xs">{data.message}</span></>} /></div>;
  }

  const columns = tableColumns(
    [t('email'), t('es_reason'), t('es_scope'), t('es_note'), t('es_expires'), t('es_added'), <span className="sr-only">{t('actions')}</span>],
    ['26%', '9rem', '16%', '20%', '9rem', '11rem', '3.5rem'],
  );
  return <Panel title={t('es_suppressionsTitle')} description={t('es_suppressionsDescription', { account: zone.accountName ?? accountId })}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('es_suppress')}</Button>}>
    <Toolbar end={<Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching} onClick={() => void list.refetch()}>{t('refresh')}</Button>}>
      <SearchField value={text} onChange={setText} placeholder={t('es_searchSuppressions')} />
      <Select aria-label={t('es_reason')} size="sm" value={reason} onChange={setReason}
        options={[{ value: '', label: t('es_allReasons') }, ...SUPPRESSION_REASONS.map((value) => ({ value, label: t(`es_reason_${value}`) }))]} />
    </Toolbar>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
      : <DataTable label={t('es_suppressionsTitle')} columns={columns} loading={list.isPending} minWidth="56rem"
        empty={!rows.length ? (filtered ? <EmptyState compact title={t('es_noSuppressionMatch')} />
          : <EmptyState compact icon={ShieldSlashIcon} title={t('es_noSuppressions')} description={t('es_noSuppressionsHint')} />) : undefined}>
        {rows.map((row) => <Table.Row key={row.id}>
          <Table.Cell><Truncated text={row.email} mono className="font-medium" /></Table.Cell>
          <Table.Cell><BadgeSlot width="w-32"><ReasonBadge reason={row.reason} /></BadgeSlot></Table.Cell>
          <Table.Cell><ScopeText scope={row.scope} /></Table.Cell>
          <Table.Cell>{row.readOnly ? <span className="text-xs text-kumo-subtle">{t('es_managedByCloudflare')}</span> : <Truncated text={row.note} />}</Table.Cell>
          <Table.Cell>{row.expiresAt ? <IsoDate value={row.expiresAt} /> : <span className="text-kumo-subtle">{t('es_permanent')}</span>}</Table.Cell>
          <Table.Cell><IsoDate value={row.createdAt} /></Table.Cell>
          <Table.Cell className="text-right">
            <RowActions label={t('es_suppressionActions', { email: row.email })} actions={[
              { label: t('net_copyAddress'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(row.email) },
              canWrite && !row.readOnly && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', row }) },
              canWrite && !row.readOnly && { label: t('es_lift'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(row) },
            ]} />
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {data?.available && data.truncated && <p className="border-t border-kumo-hairline px-4 py-3 text-sm text-kumo-subtle">{t('es_truncated', { count: rows.length })}</p>}
    {dialog?.kind === 'add' && canWrite && <AddSuppressionDialog accountId={accountId} domains={domains} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'edit' && canWrite && <EditSuppressionDialog accountId={accountId} row={dialog.row} onClose={() => setDialog(null)} />}
  </Panel>;
}
