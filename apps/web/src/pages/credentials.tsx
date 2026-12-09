import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import { CF_AUTH_TYPES, CreateCredentialSchema } from '@flarehub/shared';
import {
  ArrowClockwiseIcon, ArrowSquareOutIcon, BookOpenTextIcon, CaretDownIcon, GlobeSimpleIcon, PlusIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Confirm, DataTable, DateValue, ErrorNotice, FormActions, Loading,
  Modal, PageHeading, StatusBadge, formText,
} from '../components/ui';
import { CopyButton, Segmented } from '../components/workbench-ui';
import {
  api, ApiError, credentialsQuery, endpoint, queryClient, refreshAssets, type Credential,
} from '../lib/api';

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
  if (addresses.isPending) return <p role="status" className="text-sm text-kumo-subtle">{t('loading')}</p>;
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
  const add = useMutation({
    mutationFn: async (form: FormData) => {
      // Account ID is optional for account tokens (the server discovers it), so validate against the
      // plain object schema and only keep the global-key email requirement here.
      const accountIdHint = type === 'account_token' ? formText(form, 'accountId').trim() || undefined : undefined;
      const emailHint = type === 'global_key' ? formText(form, 'email').trim() : undefined;
      const parsed = CreateCredentialSchema.innerType().safeParse({
        name: formText(form, 'name').trim(),
        authType: type,
        secret: formText(form, 'secret').trim(),
        accountIdHint,
        emailHint,
      });
      if (!parsed.success || (type === 'global_key' && !emailHint)) throw new ApiError(400);
      return api<{ syncError?: string | null }>('/credentials', { method: 'POST', body: parsed.data });
    },
    onSuccess: async ({ syncError }) => {
      onAdded(Boolean(syncError));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }),
        refreshAssets(),
      ]);
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    add.mutate(new FormData(event.currentTarget));
  }

  return <Modal title={t('addCredential')} busy={add.isPending} onClose={onClose} wide>
    <form className="grid gap-4" onSubmit={submit}>
      <div className="grid gap-1.5">
        <span className="text-base font-medium">{t('credentialType')}</span>
        <Segmented label={t('credentialType')} value={type} fullWidth disabled={add.isPending}
          onChange={(value) => {
            if (add.isPending) return;
            setType(value);
            add.reset();
          }}
          options={AUTH_TYPE_ORDER.map((kind) => ({ value: kind, label: t(kind) }))} />
        <p className="text-sm text-kumo-subtle">{t('authHint_' + type)}</p>
      </div>
      <TokenGuide type={type} />
      <Input label={t('credentialName')} name="name" required maxLength={100} />
      {type === 'account_token' && <Input label={t('accountIdOptional')} name="accountId" autoComplete="off"
        pattern="[0-9a-fA-F]{32}" description={t('accountIdAutoHint')} />}
      {type === 'global_key' && <Input label={t('accountEmail')} type="email" name="email" required />}
      <Input key={type} label={t(type === 'global_key' ? 'globalKeySecret' : 'apiTokenSecret')} name="secret"
        type="password" required minLength={8} autoComplete="off" />
      <ErrorNotice error={add.error} />
      <FormActions submit={t('addCredential')} onClose={onClose} busy={add.isPending} />
    </form>
  </Modal>;
}

type Operation = { id: string; action: 'verify' | 'sync' | 'delete' };

export function CredentialsPage() {
  const { t } = useTranslation();
  const list = useQuery({ ...credentialsQuery, refetchInterval: 30_000 });
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<Credential>();
  const [notice, setNotice] = useState('');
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
    onMutate: () => {
      setNotice('');
      setIncompleteSync(false);
    },
    onSuccess: (_, { action }) => {
      setNotice(action === 'verify' ? 'verified' : action === 'sync' ? 'synced' : 'removed');
      setDeleting(undefined);
    },
    onSettled: async (_, __, operation) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }),
        operation.action === 'verify' ? undefined : refreshAssets(),
      ]);
    },
  });
  const credentials = list.data?.credentials ?? [];

  return <>
    <PageHeading
      title={t('credentials')}
      description={t('credentialsDescription')}
      actions={<Button variant="primary" icon={PlusIcon} onClick={() => setAdding(true)}>{t('addCredential')}</Button>}
    />
    <Egress />
    {notice && <p role="status" className="text-sm text-kumo-success">{t(notice)}</p>}
    {incompleteSync && <Banner variant="alert" description={t('initialSyncFailed')} />}
    {!deleting && <ErrorNotice error={update.error} />}
    <section className="panel overflow-hidden">
      {list.isPending ? <Loading /> : list.isError ? <div className="p-4">
        <ErrorNotice error={list.error} retry={() => void list.refetch()} />
      </div> : <DataTable
        title={t('credentials')}
        headers={[t('name'), t('status'), t('lastVerified'), t('rateLimit'), t('actions')]}
        empty={credentials.length ? undefined : t('credentialEmpty')}
      >
        {credentials.map((credential) => {
          const rate = credential.rateLimit;
          return <Table.Row key={credential.id}>
            <Table.Cell>
              <div className="font-medium">{credential.name}</div>
              <div className="text-xs text-kumo-subtle">{t(credential.authType)}</div>
            </Table.Cell>
            <Table.Cell><StatusBadge value={credential.status} /></Table.Cell>
            <Table.Cell><DateValue value={credential.lastVerifiedAt} /></Table.Cell>
            <Table.Cell>
              {rate ? <Meter
                className="min-w-36"
                label={t('rateLimit')}
                value={Math.min(100, rate.used / rate.limit * 100)}
                customValue={t('rateLimitUsage', { used: rate.used, limit: rate.limit })}
                indicatorClassName={rate.warning ? 'bg-kumo-warning' : undefined}
              /> : <span className="text-xs text-kumo-subtle">{t('rateLimitUnavailable')}</span>}
            </Table.Cell>
            <Table.Cell>
              <div className="flex justify-end gap-2">
                <Button size="sm" disabled={update.isPending} onClick={() => update.mutate({ id: credential.id, action: 'verify' })}>{t('verify')}</Button>
                <Button size="sm" icon={ArrowClockwiseIcon} disabled={update.isPending}
                  onClick={() => update.mutate({ id: credential.id, action: 'sync' })}>{t('sync')}</Button>
                <Button size="sm" variant="secondary-destructive" disabled={update.isPending}
                  onClick={() => { update.reset(); setDeleting(credential); }}>{t('delete')}</Button>
              </div>
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>}
    </section>
    {adding && <CredentialDialog onClose={() => setAdding(false)} onAdded={(syncFailed) => {
      update.reset();
      setAdding(false);
      setNotice('saved');
      setIncompleteSync(syncFailed);
    }} />}
    {deleting && <Confirm
      title={t('deleteCredential')} description={t('deleteCredentialPrompt', { name: deleting.name })}
      action={t('delete')} onClose={() => { update.reset(); setDeleting(undefined); }}
      onConfirm={() => update.mutate({ id: deleting.id, action: 'delete' })}
      busy={update.isPending} error={update.error}
    />}
  </>;
}
