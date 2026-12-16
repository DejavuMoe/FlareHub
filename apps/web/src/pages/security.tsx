import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { FingerprintIcon, LockKeyIcon, PlusIcon, ShieldCheckIcon, TrashIcon } from '@phosphor-icons/react';
import {
  browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonRows } from '../components/layout';
import { Confirm, DateValue, ErrorNotice, FormActions, Modal, TotpInput, formText } from '../components/ui';
import { ApiError, api, authQuery, endpoint, queryClient, type Passkey } from '../lib/api';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';

const passkeysKey = ['auth', 'passkeys'];

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const change = useMutation({
    mutationFn: (form: FormData) => {
      const currentPassword = formText(form, 'currentPassword');
      const newPassword = formText(form, 'newPassword');
      if (newPassword !== formText(form, 'confirmPassword')) throw new ApiError(400, 'password_mismatch', t('sec_mismatch'));
      return api('/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
    },
    onSuccess: () => {
      notify.success(t('sec_passwordChanged'), t('sec_otherSessions'));
      onClose();
    },
  });
  return <Modal title={t('sec_changePassword')} onClose={onClose} busy={change.isPending}>
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); change.mutate(new FormData(event.currentTarget)); }}>
      <Input label={t('sec_currentPassword')} name="currentPassword" type="password" autoComplete="current-password" required />
      <Input label={t('sec_newPassword')} name="newPassword" type="password" autoComplete="new-password" required minLength={10}
        description={t('passwordHint')} />
      <Input label={t('sec_confirmPassword')} name="confirmPassword" type="password" autoComplete="new-password" required minLength={10} />
      <ErrorNotice error={change.error} />
      <FormActions submit={t('sec_changePassword')} onClose={onClose} busy={change.isPending} />
    </form>
  </Modal>;
}

/** One security factor: icon, title (+ status badge), description, action on the right; optional body below. */
function FactorCard({ icon: IconComponent, title, badge, description, action, children }: {
  icon: typeof ShieldCheckIcon;
  title: string;
  badge?: ReactNode;
  description: string;
  action: ReactNode;
  children?: ReactNode;
}) {
  return <section className="panel overflow-hidden">
    <div className="flex flex-wrap items-start justify-between gap-4 p-5">
      <div className="flex min-w-0 flex-1 basis-80 items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-kumo-recessed text-kumo-strong"><IconComponent size={18} aria-hidden /></span>
        <div className="min-w-0">
          <h2 className="flex flex-wrap items-center gap-2 font-semibold">{title}{badge}</h2>
          <p className="mt-1 text-sm text-kumo-subtle">{description}</p>
        </div>
      </div>
      {action}
    </div>
    {children}
  </section>;
}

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
      notify.success(t(enabled ? 'sec_totpDisabled' : 'sec_totpEnabled'));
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
      notify.success(t('sec_passkeyAdded'));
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
  const [passwordOpen, setPasswordOpen] = useState(false);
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
      notify.success(t('sec_passkeyRemoved'));
      await queryClient.invalidateQueries({ queryKey: passkeysKey });
      setRemoving(undefined);
    },
  });
  const supportsPasskeys = browserSupportsWebAuthn();
  const list = passkeys.data?.passkeys ?? [];

  return <>
    <PageHeader title={t('security')} description={t('securityDescription')} />
    <FactorCard icon={LockKeyIcon} title={t('password')} description={t('sec_passwordDescription')}
      action={<Button onClick={() => setPasswordOpen(true)}>{t('sec_changePassword')}</Button>} />
    <FactorCard icon={ShieldCheckIcon} title={t('totp')} description={t('totpDescription')}
      badge={<Badge variant={user.totpEnabled ? 'success' : 'neutral'}>{t(user.totpEnabled ? 'enabled' : 'disabled')}</Badge>}
      action={<Button variant={user.totpEnabled ? 'secondary' : 'primary'} onClick={() => setTotpOpen(true)}>{t(user.totpEnabled ? 'disableTotp' : 'enableTotp')}</Button>} />
    <FactorCard icon={FingerprintIcon} title={t('passkeys')} description={t('passkeysDescription')}
      badge={passkeys.data && <Badge variant={list.length ? 'success' : 'neutral'}>{list.length}</Badge>}
      action={<Button icon={PlusIcon} disabled={!supportsPasskeys} title={!supportsPasskeys ? t('passkeyUnsupported') : undefined}
        onClick={() => setPasskeyOpen(true)}>{t('addPasskey')}</Button>}>
      <div className="border-t border-kumo-hairline">
        {passkeys.isPending ? <SkeletonRows rows={2} columns={3} /> : passkeys.isError ? <PanelError error={passkeys.error} retry={() => void passkeys.refetch()} />
          : !list.length ? <EmptyState icon={FingerprintIcon} title={t('emptyPasskeys')} compact />
            : <DataTable label={t('passkeys')} minWidth="32rem" columns={tableColumns([t('name'), t('created'), <span className="sr-only">{t('actions')}</span>], ['', '12rem', '3.5rem'])}>
              {list.map((passkey) => <Table.Row key={passkey.id}>
                <Table.Cell><span className="block truncate font-medium">{passkey.name}</span></Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={passkey.createdAt} /></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={[{ label: t('remove'), icon: TrashIcon, danger: true, onSelect: () => { remove.reset(); setRemoving(passkey); } }]} />
                </Table.Cell>
              </Table.Row>)}
            </DataTable>}
      </div>
    </FactorCard>
    {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)} />}
    {totpOpen && <TotpDialog enabled={user.totpEnabled} onClose={() => setTotpOpen(false)} />}
    {passkeyOpen && <PasskeyDialog onClose={() => setPasskeyOpen(false)} />}
    {removing && <Confirm
      title={t('removePasskey')} description={t('removePasskeyPrompt', { name: removing.name })}
      action={t('remove')} onClose={() => setRemoving(undefined)} onConfirm={() => remove.mutate(removing.id)}
      busy={remove.isPending} error={remove.error}
    />}
  </>;
}
