import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowDownIcon, ArrowUpIcon, EyeIcon, EyeSlashIcon, WarningIcon, XIcon } from '@phosphor-icons/react';
import { ACCESS_SESSION_PRESETS, type AccessDecision } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccessDirectory } from '../../components/access-rules-builder';
import { Modal, Select } from '../../components/ui';
import { CopyButton } from '../../components/workbench-ui';
import { accessApi, accessKeys, type AccessServiceTokenWithSecret } from '../../lib/api-access';

/** Shared pieces of the Access page's sections. */

export const accessRoute = getRouteApi('/_app/access');
/** Access decides who reaches internal apps: writes need `zone:manage` (see the server's routes header). */
export const ACCESS_WRITE = 'zone:manage' as const;
export const ACCESS_VIEWS = ['apps', 'policies', 'groups', 'tokens', 'idps'] as const;
export type AccessView = (typeof ACCESS_VIEWS)[number];

/** Every list of the account, each with its own loading and error state; sections take what they need. */
export function useAccessData(accountId: string, enabled: boolean) {
  return {
    apps: useQuery({ queryKey: accessKeys.apps(accountId), queryFn: ({ signal }) => accessApi.apps(accountId, signal), enabled }),
    policies: useQuery({ queryKey: accessKeys.policies(accountId), queryFn: ({ signal }) => accessApi.policies(accountId, signal), enabled }),
    groups: useQuery({ queryKey: accessKeys.groups(accountId), queryFn: ({ signal }) => accessApi.groups(accountId, signal), enabled }),
    tokens: useQuery({ queryKey: accessKeys.tokens(accountId), queryFn: ({ signal }) => accessApi.tokens(accountId, signal), enabled }),
    idps: useQuery({ queryKey: accessKeys.idps(accountId), queryFn: ({ signal }) => accessApi.idps(accountId, signal), enabled }),
  };
}
export type AccessData = ReturnType<typeof useAccessData>;

export function directoryOf(data: AccessData): AccessDirectory {
  return { groups: data.groups.data?.groups ?? [], tokens: data.tokens.data?.tokens ?? [], idps: data.idps.data?.identityProviders ?? [] };
}

const DECISION_VARIANTS: Record<AccessDecision, BadgeVariant> = { allow: 'success', deny: 'error', bypass: 'warning', non_identity: 'info' };

export function DecisionBadge({ decision }: { decision: AccessDecision }) {
  const { t } = useTranslation();
  return <Badge variant={DECISION_VARIANTS[decision]}>{t('zt_decision_' + decision)}</Badge>;
}

/** A duration such as `24h`, with the usual lengths offered as suggestions. */
export function DurationInput({ label, value, onChange, description, placeholder = '24h', field }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  description?: ReactNode;
  placeholder?: string;
  field: { error?: string; 'aria-invalid'?: true };
}) {
  const list = useId();
  return <>
    <Input label={label} value={value} placeholder={placeholder} autoComplete="off" spellCheck={false} className="font-mono" list={list}
      description={description} onChange={(event) => onChange(event.target.value)} {...field} />
    <datalist id={list}>{ACCESS_SESSION_PRESETS.map((preset) => <option key={preset} value={preset} />)}</datalist>
  </>;
}

/**
 * An ordered pick of items (policies on an app): first is evaluated first. Up / down buttons reorder, the select
 * adds one that is not in the list yet.
 */
export function OrderedPicker({ label, hint, value, onChange, options, render, empty, error }: {
  label: string;
  hint?: string;
  value: string[];
  onChange: (next: string[]) => void;
  options: Array<{ value: string; label: string }>;
  render: (id: string) => ReactNode;
  empty: string;
  error?: string;
}) {
  const { t } = useTranslation();
  const move = (index: number, by: number) => {
    const next = [...value];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  const available = options.filter((option) => !value.includes(option.value));
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    {hint && <p className="text-sm text-kumo-subtle">{hint}</p>}
    {value.length > 0 && <ol className="grid gap-1 rounded-lg p-1 ring ring-kumo-hairline">
      {value.map((id, index) => <li key={id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-kumo-tint">
        <span className="w-5 text-right text-xs text-kumo-subtle tabular-nums">{index + 1}</span>
        <span className="flex min-w-0 flex-1 items-center gap-2">{render(id)}</span>
        <Button size="xs" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={t('moveUp')} disabled={index === 0} onClick={() => move(index, -1)} />
        <Button size="xs" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={t('moveDown')} disabled={index === value.length - 1} onClick={() => move(index, 1)} />
        <Button size="xs" variant="ghost" shape="square" icon={XIcon} aria-label={t('remove')} onClick={() => onChange(value.filter((item) => item !== id))} />
      </li>)}
    </ol>}
    <Select size="sm" aria-label={label} value="" placeholder={available.length ? t('zt_attachPolicy') : empty} disabled={!available.length}
      options={available} onChange={(next) => next && onChange([...value, next])} />
    {error && <p className="text-sm text-kumo-danger" role="alert">{error}</p>}
  </div>;
}

function SecretRow({ label, value, sensitive }: { label: string; value: string; sensitive?: boolean }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(!sensitive);
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{label}</span>
    <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
      <code className="min-w-0 flex-1 truncate font-mono text-xs" title={shown ? value : undefined}>
        {shown ? value : <><span aria-hidden>••••••••••••••••••••••••</span><span className="sr-only">{t('zt_secretHidden')}</span></>}
      </code>
      {sensitive && <Button size="xs" variant="ghost" shape="square" icon={shown ? EyeSlashIcon : EyeIcon} aria-label={t(shown ? 'zt_hideSecret' : 'zt_showSecret')}
        onClick={() => setShown(!shown)} />}
      <CopyButton text={value} size="xs" />
    </div>
  </div>;
}

/** A service token's client ID and secret, shown once after it is created or rotated. */
export function TokenSecretDialog({ title, description, result, onClose }: { title: string; description: string; result: AccessServiceTokenWithSecret; onClose: () => void }) {
  const { t } = useTranslation();
  const headers = `CF-Access-Client-Id: ${result.token.clientId}\nCF-Access-Client-Secret: ${result.clientSecret}`;
  return <Modal title={title} description={description} onClose={onClose}>
    <div className="grid gap-4">
      <SecretRow label={t('zt_clientId')} value={result.token.clientId} />
      <SecretRow label={t('zt_clientSecret')} value={result.clientSecret} sensitive />
      <div className="flex items-center justify-between gap-2 text-sm text-kumo-subtle">
        <span>{t('zt_headersHint')}</span>
        <CopyButton text={headers} label={t('zt_copyHeaders')} size="xs" />
      </div>
      <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm text-kumo-default">
        <WarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{t('zt_secretOnce')}
      </p>
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('zt_secretSaved')}</Button></div>
    </div>
  </Modal>;
}

/** Names of the items an object is used by, as links into their section; "Not used" when there are none. */
export function UsedBy({ items, onOpen }: { items: Array<{ id: string; name: string; view: AccessView }>; onOpen: (view: AccessView, id: string) => void }) {
  const { t } = useTranslation();
  if (!items.length) return <span className="text-kumo-subtle">{t('zt_notUsed')}</span>;
  return <span className="flex flex-wrap gap-x-3 gap-y-1">
    {items.map((item) => <button key={item.view + item.id} type="button" className="cursor-pointer text-kumo-link hover:underline"
      onClick={() => onOpen(item.view, item.id)}>{item.name}</button>)}
  </span>;
}

/** The lines of a textarea, trimmed, without empties. */
export const lines = (text: string) => text.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean);
