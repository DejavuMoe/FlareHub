import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import { CF_AUTH_TYPES, CfAuthTypeSchema, CreateCredentialSchema } from '@flarehub/shared';
import { ArrowClockwiseIcon, CheckIcon, CopyIcon, PlusIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Confirm, DataTable, DateValue, ErrorNotice, FormActions, Loading,
  Modal, PageHeading, Select, StatusBadge, formText,
} from '../components/ui';
import {
  api, ApiError, credentialsQuery, endpoint, queryClient, refreshAssets, type Credential,
} from '../lib/api';

function Egress() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<string>();
  const [failed, setFailed] = useState(false);
  const addresses = useQuery({
    queryKey: ['credentials', 'egress'],
    queryFn: ({ signal }) => api<{ ipv4: string | null; ipv6: string | null }>('/credentials/egress-ip', { signal }),
  });

  async function copy(version: string, ip: string) {
    setFailed(false);
    try {
      await navigator.clipboard.writeText(ip);
      setCopied(version);
    } catch {
      setCopied(undefined);
      setFailed(true);
    }
  }

  return <Banner
    title={t('egress')}
    description={<div className="grid gap-3">
      <p>{t('egressHint')} <a className="font-medium underline"
        href="https://developers.cloudflare.com/fundamentals/api/how-to/restrict-tokens/"
        target="_blank" rel="noreferrer">{t('egressDocs')}</a></p>
      {addresses.isPending ? <p role="status">{t('loading')}</p> : addresses.isError
        ? <div className="flex items-center gap-2">
          <span>{t('egressFailed')}</span>
          <Button size="sm" onClick={() => void addresses.refetch()}>{t('retry')}</Button>
        </div>
        : <div className="flex flex-wrap gap-3">
          {([['IPv4', addresses.data.ipv4], ['IPv6', addresses.data.ipv6]] as const).map(([version, ip]) => (
            <div key={version} className="flex flex-wrap items-center gap-2 rounded-md border border-kumo-line bg-kumo-base px-2.5 py-1.5 text-kumo-default">
              <strong className="text-xs">{version}</strong>
              <code className="text-xs">{ip ?? t('unavailable')}</code>
              {ip && <Button
                size="sm" variant="ghost" icon={copied === version ? CheckIcon : CopyIcon}
                aria-label={t('copyIp', { version })} onClick={() => void copy(version, ip)}
              >{copied === version ? t('copied') : t('copy')}</Button>}
            </div>
          ))}
        </div>}
      <span className="sr-only" role="status">{copied ? t('copied') : ''}</span>
      {failed && <p role="alert">{t('copyFailed')}</p>}
    </div>}
  />;
}

function CredentialDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (syncFailed: boolean) => void }) {
  const { t } = useTranslation();
  const [type, setType] = useState<(typeof CF_AUTH_TYPES)[number]>('user_token');
  const add = useMutation({
    mutationFn: async (form: FormData) => {
      const parsed = CreateCredentialSchema.safeParse({
        name: formText(form, 'name').trim(),
        authType: type,
        secret: formText(form, 'secret').trim(),
        accountIdHint: type === 'account_token' ? formText(form, 'accountId').trim() : undefined,
        emailHint: type === 'global_key' ? formText(form, 'email').trim() : undefined,
      });
      if (!parsed.success) throw new ApiError(400);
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

  return <Modal title={t('addCredential')} busy={add.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('credentialName')} name="name" required maxLength={100} />
      <Select label={t('credentialType')} value={type} onChange={(event) => {
        setType(CfAuthTypeSchema.parse(event.target.value));
      }}>
        {CF_AUTH_TYPES.map((kind) => <option key={kind} value={kind}>{t(kind)}</option>)}
      </Select>
      {type === 'account_token' && <Input label={t('accountId')} name="accountId" required />}
      {type === 'global_key' && <>
        <Banner variant="error" size="sm" description={t('globalKeyWarning')} />
        <Input label={t('accountEmail')} type="email" name="email" required />
      </>}
      <Input key={type} label={t('secret')} name="secret" type="password" required minLength={8} autoComplete="off" />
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
