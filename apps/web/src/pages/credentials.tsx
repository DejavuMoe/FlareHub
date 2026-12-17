import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Table } from '@cloudflare/kumo/components/table';
import { type CF_AUTH_TYPES, CreateCredentialSchema, UpdateCredentialSchema } from '@flarehub/shared';
import {
  ArrowClockwiseIcon, ArrowSquareOutIcon, BookOpenTextIcon, CaretDownIcon, GlobeSimpleIcon, KeyIcon, PencilSimpleIcon,
  PlusIcon, SealCheckIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonRows } from '../components/layout';
import { QuotaBar } from '../components/rules-ui';
import { Confirm, DateValue, ErrorNotice, FormActions, Modal, StatusBadge } from '../components/ui';
import { CopyButton, Segmented } from '../components/workbench-ui';
import {
  api, ApiError, credentialsQuery, endpoint, queryClient, refreshAssets, type Credential,
} from '../lib/api';
import { useFormCheck } from '../lib/form-check';
import { hotkey } from '../lib/hotkeys';
import { notify } from '../lib/toast';
import { DataTable, tableColumns } from '../components/data-table';
import { sortRows, useUrlSort } from '../lib/table-sort';

type EgressAddresses = { ipv4: string | null; ipv6: string | null };
const egressQuery = {
  queryKey: ['credentials', 'egress'],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<EgressAddresses>('/credentials/egress-ip', { signal }),
};
const RESTRICT_TOKENS_DOCS = 'https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/';

/** IPv4 / IPv6 chips with one-click copy, shared by the page card and the Add Credential guide. */
function EgressAddressList() {
  const { t } = useTranslation();
  const addresses = useQuery(egressQuery);
  if (addresses.isPending) return <div role="status" aria-label={t('loading')} className="flex gap-2">
    <span className="fh-skeleton h-8 w-48" /><span className="fh-skeleton h-8 w-64" />
  </div>;
  if (addresses.isError) return <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
    <span>{t('egressFailed')}</span>
    <Button size="sm" variant="secondary" onClick={() => void addresses.refetch()}>{t('retry')}</Button>
  </div>;
  return <div className="flex flex-wrap gap-2">
    {([['IPv4', addresses.data.ipv4], ['IPv6', addresses.data.ipv6]] as const).map(([version, ip]) => (
      <div key={version} className="flex min-w-0 items-center gap-2 rounded-lg bg-kumo-base py-1 pr-1 pl-2 ring ring-kumo-hairline">
        <Badge variant="secondary">{version}</Badge>
        <code className="min-w-0 truncate font-mono text-xs text-kumo-default">{ip ?? t('unavailable')}</code>
        {ip && <CopyButton text={ip} label={t('copyIp', { version })} size="xs" />}
      </div>
    ))}
  </div>;
}

function Egress() {
  const { t } = useTranslation();
  return <LayerCard>
    <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2 font-medium">
        <GlobeSimpleIcon size={16} className="text-kumo-subtle" aria-hidden />{t('egress')}
      </span>
      <a className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline" href={RESTRICT_TOKENS_DOCS}
        target="_blank" rel="noreferrer">{t('egressDocs')}<ArrowSquareOutIcon size={13} aria-hidden /></a>
    </LayerCard.Secondary>
    <LayerCard.Primary className="grid gap-3">
      <p className="text-sm text-kumo-subtle">{t('egressHint')}</p>
      <EgressAddressList />
    </LayerCard.Primary>
  </LayerCard>;
}

type AuthType = (typeof CF_AUTH_TYPES)[number];
const AUTH_TYPE_ORDER: readonly AuthType[] = ['account_token', 'user_token', 'global_key'];
const GUIDE_STEPS: Record<AuthType, string[]> = {
  account_token: ['guide_account_token_1', 'guide_ip', 'guide_account_token_3'],
  user_token: ['guide_user_token_1', 'guide_ip', 'guide_user_token_3'],
  global_key: ['guide_global_key_1', 'guide_global_key_2'],
};
const DASHBOARD_LINKS: Record<AuthType, string> = {
  account_token: 'https://dash.cloudflare.com/?to=/:account/api-tokens',
  user_token: 'https://dash.cloudflare.com/profile/api-tokens',
  global_key: 'https://dash.cloudflare.com/profile/api-tokens',
};

/** Step-by-step creation guide for the selected auth type, shown inside the Add Credential dialog. */
function TokenGuide({ type }: { type: AuthType }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const steps = GUIDE_STEPS[type];
  return <Collapsible.Root open={open} onOpenChange={setOpen}
    className="rounded-lg bg-kumo-elevated px-3 py-2.5 ring ring-kumo-hairline">
    <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
      <span className="flex items-center gap-2"><BookOpenTextIcon size={16} className="text-kumo-subtle" aria-hidden />{t('tokenGuideTitle')}</span>
      <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (open ? 'rotate-180' : '')} />
    </Collapsible.Trigger>
    <Collapsible.Panel className="grid gap-3 pt-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs text-kumo-subtle">{t('tokenGuidePath')}</span>
        <code className="rounded-md bg-kumo-base px-1.5 py-0.5 text-xs ring ring-kumo-hairline">{t('guidePath_' + type)}</code>
        <a className="inline-flex items-center gap-1 text-xs text-kumo-link hover:underline" href={DASHBOARD_LINKS[type]}
          target="_blank" rel="noreferrer">{t('openDashboard')}<ArrowSquareOutIcon size={12} aria-hidden /></a>
      </div>
      <ol className="grid gap-2">
        {steps.map((key, index) => <li key={key} className="flex gap-2.5">
          <span className="grid size-5 flex-none place-items-center rounded-full bg-kumo-base text-[0.7rem] font-medium text-kumo-subtle ring ring-kumo-hairline">
            {index + 1}
          </span>
          <div className="grid min-w-0 flex-1 gap-2 pt-px">
            <span className="text-kumo-default">{t(key)}</span>
            {key === 'guide_ip' && <EgressAddressList />}
          </div>
        </li>)}
      </ol>
      {type === 'global_key' && <Banner variant="error" size="sm" description={t('globalKeyWarning')} />}
    </Collapsible.Panel>
  </Collapsible.Root>;
}

function CredentialDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (syncFailed: boolean) => void }) {
  const { t } = useTranslation();
  const [type, setType] = useState<AuthType>('account_token');
  const [name, setName] = useState('');
  const [accountId, setAccountId] = useState('');
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const add = useMutation({
    mutationFn: (credential: z.output<typeof CreateCredentialSchema>) =>
      api<{ syncError?: string | null }>('/credentials', { method: 'POST', body: credential }),
    onSuccess: async ({ syncError }) => {
      onAdded(Boolean(syncError));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }),
        refreshAssets(),
      ]);
    },
  });

  // The Account ID is optional for account tokens (the server finds it); a global key needs the account email.
  const check = useFormCheck(CreateCredentialSchema, {
    name, authType: type, secret,
    accountIdHint: type === 'account_token' ? accountId : undefined,
    emailHint: type === 'global_key' ? email : undefined,
  }, add.error);

  return <Modal title={t('addCredential')} busy={add.isPending} onClose={onClose} wide>
    <form className="grid gap-4" noValidate onSubmit={check.submit((credential) => add.mutate(credential))}>
      <div className="grid gap-1.5">
        <span className="text-base font-medium">{t('credentialType')}</span>
        <Segmented label={t('credentialType')} value={type} fullWidth disabled={add.isPending}
          onChange={(value) => {
            if (add.isPending) return;
            setType(value);
            setSecret('');
            add.reset();
          }}
          options={AUTH_TYPE_ORDER.map((kind) => ({ value: kind, label: t(kind) }))} />
        <p className="text-sm text-kumo-subtle">{t('authHint_' + type)}</p>
      </div>
      <TokenGuide type={type} />
      <Input label={t('credentialName')} required maxLength={100} value={name}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      {type === 'account_token' && <Input label={t('accountIdOptional')} autoComplete="off" maxLength={32} value={accountId}
        onChange={(event) => setAccountId(event.target.value)} description={t('accountIdAutoHint')} {...check.field('accountIdHint')} />}
      {type === 'global_key' && <Input label={t('accountEmail')} type="email" required value={email}
        onChange={(event) => setEmail(event.target.value)} {...check.field('emailHint')} />}
      <Input label={t(type === 'global_key' ? 'globalKeySecret' : 'apiTokenSecret')} type="password" required
        autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} {...check.field('secret')} />
      <ErrorNotice error={add.error} fields={check.shownAt} />
      <FormActions submit={t('addCredential')} onClose={onClose} busy={add.isPending} />
    </form>
  </Modal>;
}

type Operation = { id: string; action: 'verify' | 'sync' | 'delete' };

/** Rename a credential or paste a rotated token; the new secret is verified with Cloudflare before it is stored. */
function EditCredentialDialog({ credential, onClose }: { credential: Credential; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(credential.name);
  const [secret, setSecret] = useState('');
  const save = useMutation({
    mutationFn: (patch: z.output<typeof UpdateCredentialSchema>) =>
      api<{ credential: Credential }>(endpoint('/credentials', credential.id), { method: 'PATCH', body: patch }),
    onSuccess: async () => {
      notify.success(t(secret.trim() ? 'cr_secretReplaced' : 'saved'), name.trim());
      onClose();
      await queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey });
    },
  });
  // Only what changed is sent; Save stays off until something has.
  const renamed = name.trim() !== credential.name;
  const changed = renamed || secret.trim() !== '';
  const check = useFormCheck(UpdateCredentialSchema, {
    name: renamed ? name : undefined,
    secret: secret.trim() ? secret : undefined,
  }, save.error, { fields: ['name', 'secret'] });
  return <Modal title={t('cr_editTitle')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((patch) => { if (changed) save.mutate(patch); })}>
      <Input label={t('credentialName')} value={name} required maxLength={100} onChange={(event) => setName(event.target.value)}
        {...check.field('name')} />
      <Input label={t(credential.authType === 'global_key' ? 'cr_newGlobalKey' : 'cr_newToken')} type="password" autoComplete="off"
        value={secret} description={t('cr_newSecretHint')} onChange={(event) => setSecret(event.target.value)} {...check.field('secret')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!changed}>{t('save')}</Button>
      </div>
    </form>
  </Modal>;
}

export function CredentialsPage() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const list = useQuery({ ...credentialsQuery, refetchInterval: 30_000 });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Credential>();
  const [deleting, setDeleting] = useState<Credential>();
  const [incompleteSync, setIncompleteSync] = useState(false);
  const update = useMutation({
    mutationFn: async ({ id, action }: Operation) => {
      const path = endpoint('/credentials', id);
      if (action === 'verify') {
        const { verification } = await api<{ verification: { valid: boolean } }>(
          path + '/verify', { method: 'POST' },
        );
        if (!verification.valid) throw new ApiError(400, 'verify_failed');
      } else if (action === 'delete') {
        await api(path, { method: 'DELETE' });
      } else {
        await api(path + '/sync', { method: 'POST' });
      }
    },
    onMutate: () => setIncompleteSync(false),
    onSuccess: (_, { action }) => {
      notify.success(t(action === 'verify' ? 'verified' : action === 'sync' ? 'synced' : 'removed'));
      setDeleting(undefined);
    },
    onError: (error, { action }) => {
      if (action !== 'delete') notify.error(t(action === 'verify' ? 'verifyFailed' : 'syncFailed'), error instanceof ApiError ? error.detail : undefined);
    },
    onSettled: async (_, __, operation) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }),
        operation.action === 'verify' ? undefined : refreshAssets(),
      ]);
    },
  });
  const credentials = sortRows(list.data?.credentials ?? [], sort, {
    name: (credential) => credential.name,
    assets: (credential) => credential.zoneCount ?? null,
    status: (credential) => credential.status,
    verified: (credential) => credential.lastVerifiedAt,
    rate: (credential) => (credential.rateLimit ? credential.rateLimit.used / Math.max(1, credential.rateLimit.limit) : null),
  }, i18n.resolvedLanguage);
  const busyId = update.isPending ? update.variables?.id : undefined;

  return <>
    <PageHeader
      title={t('credentials')}
      description={t('credentialsDescription')}
      primaryAction={<Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setAdding(true)}>{t('addCredential')}</Button>}
    />
    <Egress />
    {incompleteSync && <Banner variant="alert" description={t('initialSyncFailed')} />}
    <section className="panel overflow-clip">
      {list.isPending ? <SkeletonRows rows={3} columns={5} /> : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : !credentials.length ? <EmptyState primary icon={KeyIcon} title={t('cr_emptyTitle')} description={t('credentialEmpty')}
          action={<Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setAdding(true)}>{t('addCredential')}</Button>} />
          : <DataTable label={t('credentials')} minWidth="64rem" sort={sort} onSort={toggleSort}
            columns={tableColumns([t('name'), t('cr_assets'), t('status'), t('lastVerified'), t('rateLimit'), <span className="sr-only">{t('actions')}</span>],
              ['', '11rem', '7rem', '11rem', '11rem', '8rem'], ['name', 'assets', 'status', 'verified', 'rate'])}>
            {credentials.map((credential) => {
              const rate = credential.rateLimit;
              return <Table.Row key={credential.id}>
                <Table.Cell>
                  <div className="truncate font-medium" title={credential.name}>{credential.name}</div>
                  <div className="truncate text-xs text-kumo-subtle">{t(credential.authType)}</div>
                  {credential.lastError && credential.status !== 'active' && <div className="truncate text-xs text-kumo-danger" title={credential.lastError}>{credential.lastError}</div>}
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap text-sm tabular-nums text-kumo-strong">
                  {t('cr_assetCount', { accounts: credential.accountCount ?? 0, zones: credential.zoneCount ?? 0 })}
                </Table.Cell>
                <Table.Cell><StatusBadge value={credential.status} /></Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={credential.lastVerifiedAt} /></Table.Cell>
                <Table.Cell>
                  {rate ? <div className="grid gap-1.5" title={t('rateLimit')}>
                    <span className={'text-xs tabular-nums ' + (rate.warning ? 'text-kumo-warning' : 'text-kumo-strong')}>
                      {t('rateLimitUsage', { used: rate.used, limit: rate.limit })}
                    </span>
                    <QuotaBar used={rate.used} limit={rate.limit} label={t('rateLimit')} />
                  </div> : <span className="text-xs text-kumo-subtle">{t('rateLimitUnavailable')}</span>}
                </Table.Cell>
                <Table.Cell>
                  <div className="flex items-center justify-end gap-1">
                    <Button size="sm" icon={ArrowClockwiseIcon} loading={busyId === credential.id && update.variables?.action === 'sync'}
                      disabled={update.isPending} onClick={() => update.mutate({ id: credential.id, action: 'sync' })}>{t('sync')}</Button>
                    <RowActions actions={[
                      { label: t('verify'), icon: SealCheckIcon, disabled: update.isPending, onSelect: () => update.mutate({ id: credential.id, action: 'verify' }) },
                      { label: t('cr_edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(credential) },
                      { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { update.reset(); setDeleting(credential); } },
                    ]} />
                  </div>
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
    </section>
    {adding && <CredentialDialog onClose={() => setAdding(false)} onAdded={(syncFailed) => {
      update.reset();
      setAdding(false);
      notify.success(t('saved'));
      setIncompleteSync(syncFailed);
    }} />}
    {editing && <EditCredentialDialog credential={editing} onClose={() => setEditing(undefined)} />}
    {deleting && <Confirm
      title={t('deleteCredential')} description={t('deleteCredentialPrompt', { name: deleting.name })}
      action={t('delete')} onClose={() => { update.reset(); setDeleting(undefined); }}
      onConfirm={() => update.mutate({ id: deleting.id, action: 'delete' })}
      busy={update.isPending} error={update.error}
    />}
  </>;
}
