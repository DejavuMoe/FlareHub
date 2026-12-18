import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { FingerprintIcon, LockKeyIcon, PlusIcon, ProhibitIcon, ShieldCheckIcon, TerminalWindowIcon, TrashIcon } from '@phosphor-icons/react';
import {
  browserSupportsWebAuthn, startRegistration, type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser';
import {
  ACCESS_TOKEN_EXPIRY_DAYS, ChangePasswordSchema, CreateAccessTokenSchema, keyed, type ChangePasswordResult, type TotpSetupView,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonRows } from '../components/layout';
import { DateValue, ErrorNotice, FormActions, Modal, Select, TotpInput, formText } from '../components/ui';
import { CopyButton, JsonView } from '../components/workbench-ui';
import { accessTokenKeys, accessTokensApi, type AccessTokenView, type CreatedAccessToken } from '../lib/api-access-tokens';
import { api, authQuery, endpoint, mcpApi, mcpTokensKey, queryClient, type Passkey } from '../lib/api';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';

const passkeysKey = ['auth', 'passkeys'];

/** The server's checks, plus typing the new password twice. */
const PasswordFormSchema = ChangePasswordSchema.safeExtend({ confirmPassword: z.string() })
  .refine((form) => form.confirmPassword === form.newPassword, { path: ['confirmPassword'], message: 'Passwords differ', ...keyed('mismatch') });

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // The change revokes every token the user has; say how many before they submit.
  const accessTokens = useQuery({ queryKey: accessTokenKeys.list, queryFn: ({ signal }) => accessTokensApi.list(signal) });
  const mcpTokens = useQuery({ queryKey: mcpTokensKey, queryFn: ({ signal }) => mcpApi.tokens(signal) });
  const live = (tokens: Array<{ expiresAt: number | null; revokedAt?: number | null }> | undefined) =>
    (tokens ?? []).filter((token) => !token.revokedAt && (token.expiresAt === null || token.expiresAt > Date.now())).length;
  const liveAccess = live(accessTokens.data?.tokens);
  const liveMcp = live(mcpTokens.data?.tokens);
  const change = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      api<ChangePasswordResult>('/auth/password', { method: 'POST', body }),
    onSuccess: (result) => {
      const revoked = result.revokedAccessTokens + result.revokedMcpTokens;
      notify.success(t('sec_passwordChanged'), revoked
        ? t('sec_passwordRevoked', { access: result.revokedAccessTokens, mcp: result.revokedMcpTokens })
        : t('sec_otherSessions'));
      void queryClient.invalidateQueries({ queryKey: accessTokenKeys.list });
      void queryClient.invalidateQueries({ queryKey: mcpTokensKey });
      onClose();
    },
  });
  const check = useFormCheck(PasswordFormSchema, { currentPassword, newPassword, confirmPassword }, change.error);
  return <Modal title={t('sec_changePassword')} onClose={onClose} busy={change.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((form) =>
      change.mutate({ currentPassword: form.currentPassword, newPassword: form.newPassword }))}>
      <Input label={t('sec_currentPassword')} type="password" autoComplete="current-password" required value={currentPassword}
        onChange={(event) => setCurrentPassword(event.target.value)} {...check.field('currentPassword')} />
      <Input label={t('sec_newPassword')} type="password" autoComplete="new-password" required description={t('passwordHint')}
        value={newPassword} onChange={(event) => setNewPassword(event.target.value)} {...check.field('newPassword')} />
      <Input label={t('sec_confirmPassword')} type="password" autoComplete="new-password" required value={confirmPassword}
        onChange={(event) => setConfirmPassword(event.target.value)} {...check.field('confirmPassword')} />
      {liveAccess + liveMcp > 0 && <Banner variant="alert" size="sm" description={t('sec_passwordRevokesTokens', { access: liveAccess, mcp: liveMcp })} />}
      <ErrorNotice error={change.error} fields={check.shownAt} />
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
  return <section className="panel overflow-clip">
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
    mutationFn: () => api<TotpSetupView>('/auth/totp/setup', { method: 'POST' }),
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

const NO_EXPIRY = 'never';

function CreateAccessTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (token: CreatedAccessToken) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('90');
  const create = useMutation({
    mutationFn: accessTokensApi.create,
    onSuccess: async (token) => {
      await queryClient.invalidateQueries({ queryKey: accessTokenKeys.list });
      onCreated(token);
    },
  });
  const check = useFormCheck(CreateAccessTokenSchema, { name, expiresInDays: expiry === NO_EXPIRY ? null : Number(expiry) }, create.error);
  return <Modal title={t('pat_create')} onClose={onClose} busy={create.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => create.mutate(input))}>
      <Input label={t('pat_name')} required maxLength={100} autoFocus placeholder={t('pat_namePlaceholder')} description={t('pat_nameHint')}
        value={name} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Select label={t('pat_expiry')} value={expiry} onChange={setExpiry} error={check.error('expiresInDays')}
        description={expiry === NO_EXPIRY ? t('pat_noExpiryWarning') : t('pat_expiryHint')}
        options={[
          ...ACCESS_TOKEN_EXPIRY_DAYS.map((days) => ({ value: String(days), label: t('pat_days', { count: days }) })),
          { value: NO_EXPIRY, label: t('pat_noExpiry') },
        ]} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <FormActions submit={t('pat_create')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

/** The new token, this once, and how to sign in with it. The command leaves the token out of shell history: the CLI asks for it. */
function AccessTokenCreated({ token, onClose }: { token: CreatedAccessToken; onClose: () => void }) {
  const { t } = useTranslation();
  const login = `flarehub login --url ${window.location.origin}`;
  return <Modal title={t('pat_created')} onClose={onClose}>
    <div className="grid gap-4">
      <Banner variant="alert" size="sm" description={t('tokenShownOnce')} />
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-kumo-recessed px-3 py-2 font-mono text-xs" title={token.token}>{token.token}</code>
        <CopyButton text={token.token} size="base" />
      </div>
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">{t('pat_signIn')}</span>
          <CopyButton text={login} />
        </div>
        <JsonView value={login} />
      </div>
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('done')}</Button></div>
    </div>
  </Modal>;
}

function AccessTokensCard() {
  const { t } = useTranslation();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedAccessToken | null>(null);
  const tokens = useQuery({ queryKey: accessTokenKeys.list, queryFn: ({ signal }) => accessTokensApi.list(signal) });
  const list = tokens.data?.tokens ?? [];
  const revoke = (token: AccessTokenView) => deleteWithUndo<{ tokens: AccessTokenView[] }>({
    queryKey: accessTokenKeys.list,
    hide: (data) => ({ ...data, tokens: data.tokens.filter((item) => item.id !== token.id) }),
    commit: () => accessTokensApi.revoke(token.id),
    message: t('pat_revoked', { name: token.name }),
  });
  return <>
    <FactorCard icon={TerminalWindowIcon} title={t('pat_title')} description={t('pat_description')}
      badge={tokens.data && <Badge variant={list.length ? 'success' : 'neutral'}>{list.length}</Badge>}
      action={<Button icon={PlusIcon} onClick={() => setCreating(true)}>{t('pat_create')}</Button>}>
      <div className="border-t border-kumo-hairline">
        {tokens.isPending ? <SkeletonRows rows={2} columns={5} /> : tokens.isError ? <PanelError error={tokens.error} retry={() => void tokens.refetch()} />
          : !list.length ? <EmptyState icon={TerminalWindowIcon} title={t('pat_empty')} description={t('pat_emptyHint')} compact />
            : <DataTable label={t('pat_title')} minWidth="58rem" columns={tableColumns(
              [t('pat_name'), t('pat_prefix'), t('pat_lastUsed'), t('pat_expiry'), t('created'), <span className="sr-only">{t('actions')}</span>],
              ['', '9rem', '11rem', '11rem', '11rem', '3.5rem'])}>
              {list.map((token) => <Table.Row key={token.id}>
                <Table.Cell><span className="block truncate font-medium">{token.name}</span></Table.Cell>
                <Table.Cell><code className="font-mono text-xs text-kumo-subtle">{token.tokenPrefix}…</code></Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={token.lastUsedAt} /></Table.Cell>
                <Table.Cell className="text-kumo-subtle">{token.expiresAt === null
                  ? <span className="text-kumo-subtle">{t('pat_noExpiry')}</span> : <DateValue value={token.expiresAt} />}</Table.Cell>
                <Table.Cell className="text-kumo-subtle"><DateValue value={token.createdAt} /></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={[{ label: t('pat_revoke'), icon: ProhibitIcon, danger: true, onSelect: () => revoke(token) }]} />
                </Table.Cell>
              </Table.Row>)}
            </DataTable>}
      </div>
    </FactorCard>
    {creating && <CreateAccessTokenDialog onClose={() => setCreating(false)} onCreated={(token) => { setCreating(false); setCreated(token); }} />}
    {created && <AccessTokenCreated token={created} onClose={() => setCreated(null)} />}
  </>;
}

export function SecurityPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  const [passkeyOpen, setPasskeyOpen] = useState(false);
  const passkeys = useQuery({
    queryKey: passkeysKey,
    queryFn: ({ signal }) => api<{ passkeys: Passkey[] }>('/auth/passkeys', { signal }),
  });
  const remove = (passkey: Passkey) => deleteWithUndo<{ passkeys: Passkey[] }>({
    queryKey: passkeysKey,
    hide: (data) => ({ ...data, passkeys: data.passkeys.filter((item) => item.id !== passkey.id) }),
    commit: () => api(endpoint('/auth/passkeys', passkey.id), { method: 'DELETE' }),
    message: t('sec_passkeyRemovedNamed', { name: passkey.name }),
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
                  <RowActions actions={[{ label: t('remove'), icon: TrashIcon, danger: true, onSelect: () => remove(passkey) }]} />
                </Table.Cell>
              </Table.Row>)}
            </DataTable>}
      </div>
    </FactorCard>
    <AccessTokensCard />
    {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)} />}
    {totpOpen && <TotpDialog enabled={user.totpEnabled} onClose={() => setTotpOpen(false)} />}
    {passkeyOpen && <PasskeyDialog onClose={() => setPasskeyOpen(false)} />}
  </>;
}
