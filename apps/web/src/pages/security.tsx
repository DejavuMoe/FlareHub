import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { FingerprintIcon, ShieldCheckIcon } from '@phosphor-icons/react';
import {
  browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Confirm, DataTable, DateValue, ErrorNotice, FormActions, Loading, Modal, PageHeading, TotpInput, formText,
} from '../components/ui';
import { api, authQuery, endpoint, queryClient, type Passkey } from '../lib/api';
import { usePrincipal } from './auth';

const passkeysKey = ['auth', 'passkeys'];

function TotpDialog({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string }>();
  const setupRequest = useMutation({
    mutationFn: () => api<{ secret: string; otpauthUrl: string }>('/auth/totp/setup', { method: 'POST' }),
    onSuccess: setSetup,
  });
  const change = useMutation({
    mutationFn: (code: string) => api('/auth/totp/' + (enabled ? 'disable' : 'enable'), {
      method: 'POST', body: { code },
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: authQuery.queryKey });
      onClose();
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    change.mutate(formText(new FormData(event.currentTarget), 'code'));
  }

  const title = t(enabled ? 'disableTotp' : 'enableTotp');
  return <Modal title={title} onClose={onClose} busy={change.isPending || setupRequest.isPending}>
    {!enabled && !setup ? <div className="grid gap-4">
      <p className="text-sm text-kumo-subtle">{t('totpDescription')}</p>
      <ErrorNotice error={setupRequest.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={setupRequest.isPending}>{t('cancel')}</Button>
        <Button variant="primary" loading={setupRequest.isPending} onClick={() => setupRequest.mutate()}>{t('enableTotp')}</Button>
      </div>
    </div> : <form className="grid gap-4" onSubmit={submit}>
      {setup && <>
        <p className="text-sm text-kumo-subtle">{t('totpInstructions')}</p>
        <Input label={t('setupKey')} value={setup.secret} readOnly spellCheck={false} autoComplete="off" />
        {setup.otpauthUrl.startsWith('otpauth://totp/') && (
          <a className="text-sm text-kumo-link underline" href={setup.otpauthUrl}>{t('openAuthenticator')}</a>
        )}
      </>}
      <TotpInput required />
      <ErrorNotice error={change.error} />
      <FormActions submit={t(enabled ? 'disable' : 'enable')} onClose={onClose} busy={change.isPending} />
    </form>}
  </Modal>;
}

function PasskeyDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const register = useMutation({
    mutationFn: async (name: string) => {
      const options = await api<PublicKeyCredentialCreationOptionsJSON>(
        '/auth/passkey/register/options', { method: 'POST', body: {} },
      );
      const response = await startRegistration({ optionsJSON: options })
        .catch(() => { throw new Error('passkeyFailed'); });
      await api('/auth/passkey/register/verify', { method: 'POST', body: { response, name } });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: passkeysKey });
      onClose();
    },
  });

  return <Modal title={t('addPasskey')} onClose={onClose} busy={register.isPending}>
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      register.mutate(formText(new FormData(event.currentTarget), 'name').trim() || t('unnamedPasskey'));
    }}>
      <Input label={t('passkeyName')} name="name" maxLength={80} />
      <ErrorNotice error={register.error} />
      <FormActions submit={t('addPasskey')} onClose={onClose} busy={register.isPending} />
    </form>
  </Modal>;
}

export function SecurityPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const [totpOpen, setTotpOpen] = useState(false);
  const [passkeyOpen, setPasskeyOpen] = useState(false);
  const [removing, setRemoving] = useState<Passkey>();
  const passkeys = useQuery({
    queryKey: passkeysKey,
    queryFn: ({ signal }) => api<{ passkeys: Passkey[] }>('/auth/passkeys', { signal }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(endpoint('/auth/passkeys', id), { method: 'DELETE' }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: passkeysKey });
      setRemoving(undefined);
    },
  });
  const supportsPasskeys = browserSupportsWebAuthn();

  return <>
    <PageHeading title={t('security')} description={t('securityDescription')} />
    <section className="panel flex flex-wrap items-start justify-between gap-4 p-5">
      <div className="flex items-start gap-3">
        <ShieldCheckIcon size={21} className="mt-0.5 text-kumo-info" aria-hidden />
        <div>
          <h2 className="flex flex-wrap items-center gap-2 font-semibold">
            {t('totp')}
            <Badge variant={user.totpEnabled ? 'success' : 'neutral'}>{t(user.totpEnabled ? 'enabled' : 'disabled')}</Badge>
          </h2>
          <p className="mt-1 text-sm text-kumo-subtle">{t('totpDescription')}</p>
        </div>
      </div>
      <Button onClick={() => setTotpOpen(true)}>{t(user.totpEnabled ? 'disableTotp' : 'enableTotp')}</Button>
    </section>
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-4 p-5">
        <div className="flex items-start gap-3">
          <FingerprintIcon size={21} className="mt-0.5 text-kumo-info" aria-hidden />
          <div>
            <h2 className="font-semibold">{t('passkeys')}</h2>
            <p className="mt-1 text-sm text-kumo-subtle">{t('passkeysDescription')}</p>
          </div>
        </div>
        <Button
          disabled={!supportsPasskeys}
          title={!supportsPasskeys ? t('passkeyUnsupported') : undefined}
          onClick={() => setPasskeyOpen(true)}
        >{t('addPasskey')}</Button>
      </div>
      {passkeys.isPending ? <Loading /> : passkeys.isError ? <div className="p-4">
        <ErrorNotice error={passkeys.error} retry={() => void passkeys.refetch()} />
      </div> : <DataTable
        title={t('passkeys')}
        headers={[t('name'), t('timestamp'), t('actions')]}
        empty={passkeys.data.passkeys.length ? undefined : t('emptyPasskeys')}
      >
        {passkeys.data.passkeys.map((passkey) => <Table.Row key={passkey.id}>
          <Table.Cell>{passkey.name}</Table.Cell>
          <Table.Cell><DateValue value={passkey.createdAt} /></Table.Cell>
          <Table.Cell className="text-right">
            <Button size="sm" variant="secondary-destructive" onClick={() => {
              remove.reset();
              setRemoving(passkey);
            }}>{t('remove')}</Button>
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    </section>
    {totpOpen && <TotpDialog enabled={user.totpEnabled} onClose={() => setTotpOpen(false)} />}
    {passkeyOpen && <PasskeyDialog onClose={() => setPasskeyOpen(false)} />}
    {removing && <Confirm
      title={t('removePasskey')} description={t('removePasskeyPrompt', { name: removing.name })}
      action={t('remove')} onClose={() => setRemoving(undefined)} onConfirm={() => remove.mutate(removing.id)}
      busy={remove.isPending} error={remove.error}
    />}
  </>;
}
