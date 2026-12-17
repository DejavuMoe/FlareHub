import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CalendarPlusIcon, KeyIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  ACCESS_TOKEN_DURATIONS, CreateAccessServiceTokenSchema, UpdateAccessServiceTokenSchema, serviceTokenExpiry, type AccessServiceToken,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable, tableColumns } from '../../components/data-table';
import { EmptyState, PanelError, RowActions, TypedConfirm } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { accessApi, accessKeys, type AccessServiceTokenWithSecret, type TokenList } from '../../lib/api-access';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { TokenSecretDialog, accessRoute, type AccessData } from './access-ui';

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: accessKeys.tokens(accountId) });
const GRACE_HOURS = [0, 1, 24, 168] as const;

function useDurationLabel() {
  const { t } = useTranslation();
  return (duration: string | null) => duration ? t('zt_duration_' + duration, { defaultValue: duration }) : '—';
}

// =======================================================================================
// Dialogs
// =======================================================================================

function CreateTokenDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (result: AccessServiceTokenWithSecret) => void }) {
  const { t } = useTranslation();
  const label = useDurationLabel();
  const [name, setName] = useState('');
  const [duration, setDuration] = useState<string>('8760h');
  const create = useMutation({
    mutationFn: (input: { name: string; duration: string }) => accessApi.createToken(accountId, input),
    onSuccess: async (result) => {
      onCreated(result);
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateAccessServiceTokenSchema, { name, duration }, create.error);
  return <Modal title={t('zt_createToken')} description={t('zt_createTokenHint')} onClose={onClose} busy={create.isPending} dirty={Boolean(name.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => create.mutate(input))}>
      <Input label={t('zt_tokenName')} value={name} autoFocus autoComplete="off" placeholder="CI deploy" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Select label={t('zt_tokenDuration')} value={duration} onChange={setDuration} description={t('zt_tokenDurationHint')}
        options={ACCESS_TOKEN_DURATIONS.map((value) => ({ value, label: label(value) }))} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <FormActions submit={t('zt_createToken')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function RenameTokenDialog({ accountId, token, onClose }: { accountId: string; token: AccessServiceToken; onClose: () => void }) {
  const { t } = useTranslation();
  const label = useDurationLabel();
  const [name, setName] = useState(token.name);
  const [duration, setDuration] = useState(token.duration ?? '8760h');
  const initial = useRef(JSON.stringify({ name, duration }));
  const save = useMutation({
    mutationFn: (input: { name: string; duration?: string }) => accessApi.updateToken(accountId, token.id, input),
    onSuccess: async (result) => {
      notify.success(t('saved'), result.token.name);
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(UpdateAccessServiceTokenSchema, { name, duration }, save.error);
  const options = (ACCESS_TOKEN_DURATIONS as readonly string[]).includes(duration) ? ACCESS_TOKEN_DURATIONS : [duration, ...ACCESS_TOKEN_DURATIONS];
  return <Modal title={t('zt_editToken', { name: token.name })} onClose={onClose} busy={save.isPending} dirty={JSON.stringify({ name, duration }) !== initial.current}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('zt_tokenName')} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Select label={t('zt_tokenDuration')} value={duration} onChange={setDuration} description={t('zt_tokenDurationEditHint')}
        options={options.map((value) => ({ value, label: label(value) }))} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RotateTokenDialog({ accountId, token, onClose, onRotated }: {
  accountId: string;
  token: AccessServiceToken;
  onClose: () => void;
  onRotated: (result: AccessServiceTokenWithSecret) => void;
}) {
  const { t } = useTranslation();
  const [grace, setGrace] = useState('24');
  const rotate = useMutation({
    mutationFn: () => accessApi.rotateToken(accountId, token.id, Number(grace)),
    onSuccess: async (result) => {
      onRotated(result);
      await refresh(accountId);
    },
  });
  const now = grace === '0';
  return <Modal title={t('zt_rotateTitle', { name: token.name })} description={t('zt_rotateHint')} onClose={onClose} busy={rotate.isPending}>
    <div className="grid gap-4">
      <Select label={t('zt_rotateGrace')} value={grace} onChange={setGrace}
        options={GRACE_HOURS.map((hours) => ({ value: String(hours), label: t('zt_grace_' + hours) }))} />
      <p className={'-mt-2 text-sm ' + (now ? 'text-kumo-danger' : 'text-kumo-subtle')}>{now ? t('zt_rotateNowHint') : t('zt_rotateGraceHint')}</p>
      <ErrorNotice error={rotate.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={rotate.isPending}>{t('cancel')}</Button>
        <Button variant={now ? 'destructive' : 'primary'} icon={ArrowsClockwiseIcon} loading={rotate.isPending} onClick={() => rotate.mutate()}>{t('zt_rotate')}</Button>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// Section
// =======================================================================================

function ExpiryCell({ token, now }: { token: AccessServiceToken; now: number }) {
  const { t, i18n } = useTranslation();
  const state = serviceTokenExpiry(token, now);
  if (!token.expiresAt) return <span className="text-kumo-subtle">{t('zt_neverExpires')}</span>;
  const days = Math.round((Date.parse(token.expiresAt) - now) / 86_400_000);
  const relative = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' }).format(days, 'day');
  return <span className="grid gap-0.5">
    <span className="flex items-center gap-1.5">
      <IsoDate value={token.expiresAt} />
      {state === 'expired' && <Badge variant="error">{t('zt_expired')}</Badge>}
      {state === 'expiring' && <Badge variant="warning">{t('zt_expiring')}</Badge>}
    </span>
    <span className={'text-xs ' + (state === 'ok' ? 'text-kumo-subtle' : state === 'expired' ? 'text-kumo-danger' : 'text-kumo-warning')}>{relative}</span>
  </span>;
}

type Dialog = { kind: 'create' } | { kind: 'edit' | 'rotate' | 'delete'; token: AccessServiceToken } | { kind: 'secret'; title: string; description: string; result: AccessServiceTokenWithSecret };

export function TokensView({ accountId, data, canWrite, creating, onCreating }: {
  accountId: string;
  data: AccessData;
  canWrite: boolean;
  creating: boolean;
  onCreating: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const search = accessRoute.useSearch();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [now] = useState(() => Date.now());
  const tokens = data.tokens.data?.tokens ?? [];
  const open = creating ? { kind: 'create' as const } : dialog;
  const close = () => { onCreating(false); setDialog(null); };

  // The new expiry is Cloudflare's to compute, so the row updates when the answer arrives.
  const extend = useMutation({
    mutationFn: (token: AccessServiceToken) => accessApi.refreshToken(accountId, token.id),
    onSuccess: (result) => {
      queryClient.setQueryData<TokenList>(accessKeys.tokens(accountId), (list) => list && { tokens: list.tokens.map((item) => (item.id === result.token.id ? result.token : item)) });
      notify.success(t('zt_extended', { name: result.token.name }), result.token.expiresAt ? new Date(result.token.expiresAt).toLocaleDateString(i18n.resolvedLanguage) : t('zt_neverExpires'));
    },
    onError: (error) => notify.error(t('zt_extendFailed'), error instanceof Error ? error.message : undefined),
  });
  const remove = useMutation({
    mutationFn: (token: AccessServiceToken) => accessApi.removeToken(accountId, token.id),
    onSuccess: async (_, token) => {
      notify.success(t('ux_deleted', { name: token.name }));
      close();
      await refresh(accountId);
    },
  });

  if (data.tokens.isError) return <div className="panel"><PanelError error={data.tokens.error} retry={() => void data.tokens.refetch()} /></div>;
  const attention = tokens.filter((token) => serviceTokenExpiry(token, now) !== 'ok');
  const columns = tableColumns([t('zt_tokenName'), t('zt_clientId'), t('zt_expires'), t('zt_tokenLastUsed'), ''], ['', '30%', '13rem', '11rem', '3.5rem']);

  return <>
    {attention.length > 0 && <Banner variant={attention.some((token) => serviceTokenExpiry(token, now) === 'expired') ? 'error' : 'alert'}
      title={t('zt_tokensAttention', { count: attention.length })}
      description={attention.map((token) => token.name).join(' · ') + (canWrite ? ' ' + t('zt_tokensAttentionHint') : '')} />}
    <div className="panel overflow-clip">
      <DataTable label={t('zt_view_tokens')} columns={columns} loading={data.tokens.isPending} minWidth="52rem"
        empty={!data.tokens.isPending && !tokens.length && <EmptyState primary icon={KeyIcon} title={t('zt_noTokens')} description={t('zt_noTokensHint')}
          action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_createToken')}</Button>} />}>
        {tokens.map((token) => <Table.Row key={token.id} data-selected={search.item === token.id || undefined}>
          <Table.Cell>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium">{token.name}</span>
              {!token.enabled && <Badge variant="neutral">{t('zt_disabled')}</Badge>}
              {token.leakReportedAt && <Badge variant="error">{t('zt_leaked')}</Badge>}
            </span>
            <span className="text-xs text-kumo-subtle">{t('zt_tokenDurationShort', { duration: token.duration ? t('zt_duration_' + token.duration, { defaultValue: token.duration }) : '—' })}</span>
          </Table.Cell>
          <Table.Cell>
            <span className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs" title={token.clientId}>{token.clientId}</code><CopyButton text={token.clientId} size="xs" /></span>
          </Table.Cell>
          <Table.Cell><ExpiryCell token={token} now={now} /></Table.Cell>
          <Table.Cell>{token.lastSeenAt ? <IsoDate value={token.lastSeenAt} /> : <span className="text-kumo-subtle">{t('zt_tokenNeverUsed')}</span>}</Table.Cell>
          <Table.Cell className="text-right">
            {canWrite && <RowActions label={t('zt_tokenActions', { name: token.name })} actions={[
              { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', token }) },
              { label: t('zt_extend'), icon: CalendarPlusIcon, disabled: extend.isPending, onSelect: () => extend.mutate(token) },
              { label: t('zt_rotate'), icon: ArrowsClockwiseIcon, onSelect: () => setDialog({ kind: 'rotate', token }) },
              { label: t('zt_deleteToken'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDialog({ kind: 'delete', token }) },
            ]} />}
          </Table.Cell>
        </Table.Row>)}
      </DataTable>
    </div>
    {open?.kind === 'create' && canWrite && <CreateTokenDialog accountId={accountId} onClose={close}
      onCreated={(result) => { onCreating(false); setDialog({ kind: 'secret', title: t('zt_tokenCreatedTitle', { name: result.token.name }), description: t('zt_tokenCreatedHint'), result }); }} />}
    {open?.kind === 'edit' && canWrite && <RenameTokenDialog accountId={accountId} token={open.token} onClose={close} />}
    {open?.kind === 'rotate' && canWrite && <RotateTokenDialog accountId={accountId} token={open.token} onClose={close}
      onRotated={(result) => setDialog({ kind: 'secret', title: t('zt_tokenRotatedTitle', { name: result.token.name }), description: t('zt_tokenRotatedHint'), result })} />}
    {open?.kind === 'delete' && canWrite && <TypedConfirm title={t('zt_deleteTokenTitle', { name: open.token.name })} name={open.token.name}
      description={t('zt_deleteTokenHint')} action={t('zt_deleteToken')} busy={remove.isPending} error={remove.error}
      onClose={close} onConfirm={() => remove.mutate(open.token)} />}
    {open?.kind === 'secret' && <TokenSecretDialog title={open.title} description={open.description} result={open.result} onClose={close} />}
  </>;
}
