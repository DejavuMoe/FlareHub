import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, buttonVariants } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { TagInput } from '@cloudflare/kumo/components/tag-input';
import {
  ArrowsClockwiseIcon, CaretDownIcon, CheckCircleIcon, IdentificationBadgeIcon, KeyIcon, PlusIcon, ProhibitIcon, TrashIcon, UserIcon,
  VaultIcon, WarningIcon, XIcon,
} from '@phosphor-icons/react';
import {
  CreateApiTokenSchema, isIpOrCidr, type ApiTokenPolicyInput, type ApiTokenResource, type CfAuthType, type PermissionScope,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { NoAccess, useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView, TypedConfirm } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, StatusBadge } from '../components/ui';
import { CopyButton, Panel, Segmented } from '../components/workbench-ui';
import { accountsQuery, api, ApiError, queryClient, zonesQuery } from '../lib/api';
import {
  cfTokenApi, cfTokenKeys, storeInVault, updateVaultSecret, type ApiToken, type ApiTokenContext, type ApiTokenOwner,
  type ApiTokenPermissionGroup, type ApiTokenWithValue,
} from '../lib/api-cf-tokens';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/api-tokens');
const MANAGE = 'credential:manage' as const;
const DAY = 86_400_000;
type TokenList = { tokens: ApiToken[] };

const ownerFrom = (view: string | undefined): ApiTokenOwner => (view === 'user' ? 'user' : 'account');
const refresh = (accountId: string, owner: ApiTokenOwner) => queryClient.invalidateQueries({ queryKey: cfTokenKeys.list(accountId, owner) });
const isRefusal = (error: unknown) => error instanceof ApiError && error.code === 'cf_token_refused';
const daysLeft = (iso: string | null) => (iso ? Math.ceil((Date.parse(iso) - Date.now()) / DAY) : null);
const useAccountName = (accountId: string) =>
  useQuery(accountsQuery).data?.accounts.find((account) => account.cfAccountId === accountId)?.name ?? accountId;

function useContextQuery(accountId: string) {
  return useQuery({ queryKey: cfTokenKeys.context(accountId), queryFn: ({ signal }) => cfTokenApi.context(accountId, signal) });
}

/** Whether a token is the one FlareHub reaches this account with. */
const usedByFlareHub = (context: ApiTokenContext | undefined, owner: ApiTokenOwner, token: ApiToken) =>
  Boolean(context && context.credential.tokenOwner === owner && context.credential.tokenId === token.id);

// =======================================================================================
// Reading a token
// =======================================================================================

function resourceLabel(t: TFunction, resource: ApiTokenResource) {
  switch (resource.kind) {
    case 'account': return t('at_res_account', { name: resource.name ?? resource.id });
    case 'accountZones': return t('at_res_accountZones', { name: resource.name ?? resource.accountId });
    case 'zone': return resource.name ?? resource.id;
    case 'allAccounts': return t('at_res_allAccounts');
    case 'allZones': return t('at_res_allZones');
    case 'user': return t('at_res_user');
    case 'other': return resource.key;
  }
}

function PolicyList({ token }: { token: ApiToken }) {
  const { t } = useTranslation();
  return <ul className="grid gap-3">
    {token.policies.map((policy, index) => <li key={policy.id ?? index} className="grid gap-1.5 rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
      <div className="flex flex-wrap items-center gap-1.5">
        {policy.effect === 'deny' && <Badge variant="error">{t('at_deny')}</Badge>}
        {policy.permissionGroups.map((group) => <Badge key={group.id} variant="secondary">{group.name}</Badge>)}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
        <span className="text-xs text-kumo-subtle">{t('at_appliesTo')}</span>
        {policy.resources.map((resource, at) => <code key={at} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{resourceLabel(t, resource)}</code>)}
      </div>
    </li>)}
  </ul>;
}

function IpList({ ranges }: { ranges: string[] }) {
  return <span className="flex flex-wrap gap-1">
    {ranges.map((range) => <code key={range} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{range}</code>)}
  </span>;
}

function ListMeta({ token }: { token: ApiToken }) {
  const { t } = useTranslation();
  const count = token.policies.reduce((sum, policy) => sum + policy.permissionGroups.length, 0);
  const first = token.policies[0]?.permissionGroups[0]?.name;
  return <span className="truncate">{first ? (count > 1 ? `${first} · ${t('at_permissionCount', { count })}` : first) : t('at_permissionCount', { count })}</span>;
}

function ListBadges({ token, inUse }: { token: ApiToken; inUse: boolean }) {
  const { t } = useTranslation();
  const left = token.status === 'active' ? daysLeft(token.expiresOn) : null;
  return <>
    {inUse && <Badge variant="info">{t('at_inUse')}</Badge>}
    {token.status !== 'active' && <StatusBadge value={token.status} />}
    {left !== null && left <= 14 && <Badge variant="warning">{t('at_expiresIn', { count: Math.max(left, 0) })}</Badge>}
  </>;
}

// =======================================================================================
// A value, shown once, and the vault
// =======================================================================================

function ValueRow({ value }: { value: string }) {
  const { t } = useTranslation();
  return <div className="grid gap-1.5">
    <span className="text-sm font-medium">{t('at_valueLabel')}</span>
    <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
      <code className="min-w-0 flex-1 font-mono text-xs break-all">{value}</code>
      <CopyButton text={value} size="xs" />
    </div>
  </div>;
}

/** Adds the new token to the vault through the credentials API, as adding a credential by hand does. */
function StoreInVault({ accountId, owner, result, context }: { accountId: string; owner: ApiTokenOwner; result: ApiTokenWithValue; context?: ApiTokenContext }) {
  const { t } = useTranslation();
  const account = useAccountName(accountId);
  const [name, setName] = useState(result.token.name);
  const authType: CfAuthType = owner === 'account' ? 'account_token' : 'user_token';
  const store = useMutation({
    mutationFn: () => storeInVault({ name: name.trim(), authType, secret: result.value, ...(owner === 'account' ? { accountIdHint: accountId } : {}) }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: cfTokenKeys.context(accountId) }),
  });
  if (store.isSuccess) {
    const stored = store.data.credential?.name ?? name;
    return <p className={'flex items-start gap-2 text-sm ' + (store.data.syncError ? 'text-kumo-warning' : 'text-kumo-default')}>
      {store.data.syncError ? <WarningIcon size={16} className="mt-0.5 flex-none" aria-hidden /> : <CheckCircleIcon size={16} className="mt-0.5 flex-none text-kumo-success" aria-hidden />}
      <span>{t(store.data.syncError ? 'at_storedSyncFailed' : 'at_stored', { name: stored })}{' '}
        <Link to="/credentials" className="text-kumo-link hover:underline">{t('at_openCredentials')}</Link></span>
    </p>;
  }
  return <form className="grid gap-3 rounded-lg px-3 py-3 ring ring-kumo-hairline" noValidate
    onSubmit={(event) => { event.preventDefault(); if (name.trim()) store.mutate(); }}>
    <span className="flex items-center gap-2 text-sm font-medium"><VaultIcon size={16} className="text-kumo-subtle" aria-hidden />{t('at_vault')}</span>
    <p className="-mt-1 text-sm text-kumo-subtle">{t('at_vaultHint')}</p>
    {result.token.ipIn.length > 0 && <Banner variant="alert" size="sm" description={t('at_vaultIpHint')} />}
    {context && <p className="text-xs text-kumo-subtle">{t('at_vaultTakesOver', { account, credential: context.credential.name })}</p>}
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1"><Input label={t('at_vaultName')} value={name} maxLength={100} autoComplete="off" onChange={(event) => setName(event.target.value)} /></div>
      <Button type="submit" icon={VaultIcon} loading={store.isPending} disabled={!name.trim()}>{t('at_storeInVault')}</Button>
    </div>
    <ErrorNotice error={store.error} />
  </form>;
}

/** After rolling the token FlareHub uses, its credential gets the new value at once. */
function UpdateVault({ credential, value }: { credential: { id: string; name: string }; value: string }) {
  const { t } = useTranslation();
  const update = useMutation({ mutationFn: () => updateVaultSecret(credential.id, value) });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    update.mutate();
  }, [update]);
  if (update.isSuccess) {
    return <p className="flex items-start gap-2 text-sm"><CheckCircleIcon size={16} className="mt-0.5 flex-none text-kumo-success" aria-hidden />{t('at_vaultUpdated', { name: credential.name })}</p>;
  }
  if (update.isError) {
    return <div className="grid gap-2">
      <Banner variant="error" size="sm" description={t('at_vaultUpdateFailed', { name: credential.name })} />
      <ErrorNotice error={update.error} />
      <div><Button size="sm" icon={ArrowsClockwiseIcon} onClick={() => update.mutate()}>{t('retry')}</Button></div>
    </div>;
  }
  return <p className="flex items-center gap-2 text-sm text-kumo-subtle" role="status"><VaultIcon size={16} aria-hidden />{t('at_vaultUpdating', { name: credential.name })}</p>;
}

function ValueDialog({ accountId, owner, title, result, context, onClose }: {
  accountId: string;
  owner: ApiTokenOwner;
  title: string;
  result: ApiTokenWithValue;
  context?: ApiTokenContext;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return <Modal title={title} onClose={onClose}>
    <div className="grid gap-4">
      <ValueRow value={result.value} />
      <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm text-kumo-default">
        <WarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{t('at_valueOnce')}
      </p>
      {result.credential
        ? <UpdateVault credential={result.credential} value={result.value} />
        : <StoreInVault accountId={accountId} owner={owner} result={result} context={context} />}
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('at_done')}</Button></div>
    </div>
  </Modal>;
}

// =======================================================================================
// Create a token
// =======================================================================================

/** Quick starts, by Cloudflare's permission group names. */
const TEMPLATES: Record<string, string[]> = {
  dns: ['DNS Write', 'Zone Read'],
  analytics: ['Analytics Read', 'Account Analytics Read'],
  workers: ['Workers Scripts Write', 'Workers Routes Write'],
  purge: ['Cache Purge'],
};
const SCOPE_ORDER: PermissionScope[] = ['account', 'zone', 'user'];

function PermissionPicker({ groups, selected, onChange, owner, accountName, error }: {
  groups: ApiTokenPermissionGroup[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  owner: ApiTokenOwner;
  accountName: string;
  error?: string;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const scopes = SCOPE_ORDER.filter((scope) => scope !== 'user' || owner === 'user');
  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id); else next.delete(id);
    onChange(next);
  };
  const chosen = groups.filter((group) => selected.has(group.id));
  const visible = (scope: PermissionScope) => groups
    .filter((group) => group.scope === scope && (!q || group.name.toLowerCase().includes(q) || (group.category ?? '').replace(/_/g, ' ').includes(q)))
    .sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name));
  const anyVisible = scopes.some((scope) => visible(scope).length > 0);

  return <div className="grid gap-2" data-fh-invalid-target={error ? 'at-permission-search' : undefined}>
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-sm font-medium">{t('at_permissions')}</span>
      <span className="text-xs text-kumo-subtle tabular-nums">{t('at_selected', { count: chosen.length })}</span>
    </div>
    <p className="-mt-1 text-sm text-kumo-subtle">{t('at_permissionsHint')}</p>
    {chosen.length > 0 && <div className="flex flex-wrap gap-1.5">
      {chosen.map((group) => <span key={group.id} className="inline-flex items-center gap-1 rounded-md bg-kumo-tint py-0.5 pr-0.5 pl-2 text-xs">
        <span className="text-kumo-subtle">{t('at_scope_' + group.scope)}</span>{group.name}
        <Button size="xs" variant="ghost" shape="square" icon={XIcon} aria-label={t('at_removePermission', { name: group.name })} onClick={() => toggle(group.id, false)} />
      </span>)}
    </div>}
    <Input id="at-permission-search" size="sm" aria-label={t('at_searchPermissions')} placeholder={t('at_searchPermissions')} value={query}
      autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
    <div className="max-h-72 overflow-y-auto rounded-lg ring ring-kumo-hairline">
      {!anyVisible && <p className="px-3 py-6 text-center text-sm text-kumo-subtle">{t('at_noMatch', { q: query.trim() })}</p>}
      {scopes.map((scope) => {
        const items = visible(scope);
        if (!items.length) return null;
        return <section key={scope} className="border-b border-kumo-hairline last:border-b-0">
          <header className="sticky top-0 z-10 flex items-baseline justify-between gap-2 bg-kumo-elevated px-3 py-1.5">
            <span className="text-xs font-semibold">{t('at_scope_' + scope)}</span>
            <span className="truncate text-xs text-kumo-subtle">{t('at_scopeHint_' + scope, { account: accountName })}</span>
          </header>
          <div className="grid gap-1 px-3 py-2 sm:grid-cols-2">
            {items.map((group) => <label key={group.id} className="flex min-w-0 items-start gap-2 py-0.5" title={group.selectable ? undefined : t('at_notGrantable')}>
              <Checkbox aria-label={group.name} checked={selected.has(group.id)} disabled={!group.selectable} onCheckedChange={(value) => toggle(group.id, value === true)} />
              <span className="grid min-w-0 leading-tight">
                <span className={'truncate text-sm ' + (group.selectable ? '' : 'text-kumo-subtle')}>{group.name}</span>
                <span className="truncate text-xs text-kumo-subtle">{group.selectable ? t('at_cat_' + (group.category ?? 'other'), { defaultValue: group.category ?? '' }) : t('at_notGrantable')}</span>
              </span>
            </label>)}
          </div>
        </section>;
      })}
    </div>
    {error && <p className="text-sm text-kumo-danger">{error}</p>}
  </div>;
}

/** `YYYY-MM-DD` (UTC) to the start or the end of that day. */
const dayToIso = (day: string, end: boolean) => (day ? `${day}T${end ? '23:59:59' : '00:00:00'}Z` : undefined);

function CreateDialog({ accountId, owner, onClose, onCreated }: {
  accountId: string;
  owner: ApiTokenOwner;
  onClose: () => void;
  onCreated: (result: ApiTokenWithValue) => void;
}) {
  const { t } = useTranslation();
  const accountName = useAccountName(accountId);
  const groups = useQuery({ queryKey: cfTokenKeys.groups(accountId, owner), queryFn: ({ signal }) => cfTokenApi.groups(accountId, owner, signal), staleTime: 10 * 60_000 });
  const zones = (useQuery(zonesQuery).data?.zones ?? []).filter((zone) => zone.cfAccountId === accountId);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [zoneMode, setZoneMode] = useState<'all' | 'some'>('all');
  const [zoneIds, setZoneIds] = useState<string[]>([]);
  const [notBefore, setNotBefore] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [ipIn, setIpIn] = useState<string[]>([]);
  const [ipNotIn, setIpNotIn] = useState<string[]>([]);
  const [advanced, setAdvanced] = useState(false);
  const catalogue = groups.data?.groups ?? [];
  const byId = useMemo(() => new Map(catalogue.map((group) => [group.id, group])), [catalogue]);

  const ids = (scope: PermissionScope) => [...selected].filter((id) => byId.get(id)?.scope === scope);
  const policies: ApiTokenPolicyInput[] = [];
  if (ids('account').length) policies.push({ permissionGroupIds: ids('account'), resources: { kind: 'account' } });
  const zoneIndex = ids('zone').length ? policies.length : -1;
  if (zoneIndex >= 0) policies.push({ permissionGroupIds: ids('zone'), resources: zoneMode === 'all' ? { kind: 'allZones' } : { kind: 'zones', zoneIds } });
  if (owner === 'user' && ids('user').length) policies.push({ permissionGroupIds: ids('user'), resources: { kind: 'user' } });
  const values = { name, policies, notBefore: dayToIso(notBefore, false), expiresOn: dayToIso(expiresOn, true), ipIn, ipNotIn };

  const save = useMutation({
    mutationFn: (input: typeof values) => cfTokenApi.create(accountId, owner, input),
    onSuccess: async (result) => {
      onCreated(result);
      await refresh(accountId, owner);
    },
  });
  const check = useFormCheck(CreateApiTokenSchema, values, save.error);
  const egress = useMutation({
    mutationFn: () => api<{ ipv4: string | null; ipv6: string | null }>('/credentials/egress-ip'),
    onSuccess: ({ ipv4, ipv6 }) => setIpIn((current) => [...new Set([...current, ...[ipv4, ipv6].filter((ip): ip is string => Boolean(ip))])]),
  });

  const applyTemplate = (names: string[]) => {
    const next = new Set(selected);
    for (const group of catalogue) if (names.includes(group.name) && group.selectable && (owner === 'user' || group.scope !== 'user')) next.add(group.id);
    setSelected(next);
  };
  const templates = Object.entries(TEMPLATES).filter(([, names]) => names.some((group) => catalogue.some((item) => item.name === group)));
  const dirty = Boolean(name.trim() || selected.size || ipIn.length || ipNotIn.length || expiresOn || notBefore);
  const restricted = Boolean(notBefore || expiresOn || ipIn.length || ipNotIn.length);
  const ipLabels = (label: string) => ({
    input: label,
    removeValue: (value: string) => t('at_removeIp', { value }),
    invalidValue: (value: string) => t('at_ipInvalid', { value }),
  });

  return <Modal title={t('at_create')} description={t('at_owner_' + owner) + ' · ' + accountName}
    onClose={onClose} busy={save.isPending} dirty={dirty} wide>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input as typeof values))}>
      <Input label={t('at_name')} value={name} autoFocus autoComplete="off" maxLength={120} placeholder={t('at_namePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />

      {groups.isPending ? <SkeletonBlock className="h-72 rounded-lg" />
        : groups.isError ? <ErrorNotice error={groups.error} retry={() => void groups.refetch()} />
          : <>
            {templates.length > 0 && <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs text-kumo-subtle">{t('at_templates')}</span>
              {templates.map(([key, names]) => <Button key={key} type="button" size="xs" variant="secondary" onClick={() => applyTemplate(names)}>{t('at_tpl_' + key)}</Button>)}
            </div>}
            <PermissionPicker groups={catalogue.filter((group) => group.scope !== 'other')} selected={selected} onChange={setSelected} owner={owner}
              accountName={accountName} error={check.error('policies') && !(zoneIndex >= 0 && check.error(`policies.${zoneIndex}.resources`)) ? check.error('policies') : undefined} />
          </>}

      {zoneIndex >= 0 && <div className="grid gap-2">
        <span className="text-sm font-medium" aria-hidden>{t('at_zones')}</span>
        <Segmented label={t('at_zones')} size="base" fullWidth value={zoneMode} onChange={setZoneMode}
          options={[{ value: 'all', label: t('at_zonesAll') }, { value: 'some', label: t('at_zonesSome') }]} />
        {zoneMode === 'some' && (zones.length
          ? <div className="grid max-h-48 gap-1 overflow-y-auto rounded-lg px-3 py-2 ring ring-kumo-hairline sm:grid-cols-2">
            {zones.map((zone) => <Checkbox key={zone.cfZoneId} label={zone.name} checked={zoneIds.includes(zone.cfZoneId)}
              onCheckedChange={(on) => setZoneIds((current) => (on === true ? [...current, zone.cfZoneId] : current.filter((id) => id !== zone.cfZoneId)))} />)}
          </div>
          : <p className="text-sm text-kumo-subtle">{t('at_zonesNone')}</p>)}
        {check.error(`policies.${zoneIndex}.resources`) && <p className="text-sm text-kumo-danger">{check.error(`policies.${zoneIndex}.resources`)}</p>}
      </div>}

      <Collapsible.Root open={advanced || Boolean(check.error('expiresOn') || check.error('ipIn') || check.error('ipNotIn'))} onOpenChange={setAdvanced}
        className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('at_validity')}{restricted && !advanced && <Badge variant="outline">{t('at_validityOn')}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-4 pt-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input type="date" label={t('at_notBeforeField')} value={notBefore} onChange={(event) => setNotBefore(event.target.value)} {...check.field('notBefore')} />
            <Input type="date" label={t('at_expiresField')} value={expiresOn} onChange={(event) => setExpiresOn(event.target.value)} {...check.field('expiresOn')} />
          </div>
          <div className="grid gap-1.5">
            <TagInput label={t('at_ipInField')} description={t('at_ipHint')} value={ipIn} onValueChange={setIpIn} placeholder="203.0.113.0/24"
              validateValue={isIpOrCidr} labels={ipLabels(t('at_ipInField'))} />
            <div><Button type="button" size="xs" variant="secondary" loading={egress.isPending} onClick={() => egress.mutate()}>{t('at_addEgress')}</Button></div>
            {egress.isError && <ErrorNotice error={egress.error} />}
            {check.error('ipIn') && <p className="text-sm text-kumo-danger">{check.error('ipIn')}</p>}
          </div>
          <div className="grid gap-1.5">
            <TagInput label={t('at_ipNotInField')} value={ipNotIn} onValueChange={setIpNotIn} placeholder="203.0.113.66"
              validateValue={isIpOrCidr} labels={ipLabels(t('at_ipNotInField'))} />
            {check.error('ipNotIn') && <p className="text-sm text-kumo-danger">{check.error('ipNotIn')}</p>}
          </div>
        </Collapsible.Panel>
      </Collapsible.Root>

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('at_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Roll and delete
// =======================================================================================

function RollDialog({ accountId, owner, token, credential, onClose, onRolled }: {
  accountId: string;
  owner: ApiTokenOwner;
  token: ApiToken;
  /** The FlareHub credential that uses the token, if any. */
  credential: string | null;
  onClose: () => void;
  onRolled: (result: ApiTokenWithValue) => void;
}) {
  const { t } = useTranslation();
  const roll = useMutation({
    mutationFn: () => cfTokenApi.roll(accountId, owner, token.id),
    onSuccess: async (result) => {
      onRolled(result);
      await refresh(accountId, owner);
    },
  });
  return <Modal title={t('at_rollTitle', { name: token.name })} description={t('at_rollHint')} onClose={onClose} busy={roll.isPending}>
    <div className="grid gap-4">
      <p className="text-sm text-kumo-danger">{t('at_rollWarn')}</p>
      {credential && <Banner variant="alert" size="sm" description={t('at_rollInUse', { credential })} />}
      <ErrorNotice error={roll.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={roll.isPending}>{t('cancel')}</Button>
        <Button variant="destructive" icon={ArrowsClockwiseIcon} loading={roll.isPending} onClick={() => roll.mutate()}>{t('at_roll')}</Button>
      </div>
    </div>
  </Modal>;
}

function DeleteInUseDialog({ accountId, owner, token, credential, onClose, onDeleted }: {
  accountId: string;
  owner: ApiTokenOwner;
  token: ApiToken;
  credential: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const account = useAccountName(accountId);
  const remove = useMutation({
    mutationFn: () => cfTokenApi.remove(accountId, owner, token.id, token.name),
    onSuccess: async () => {
      notify.success(t('ux_deleted', { name: token.name }));
      onDeleted();
      await Promise.all([refresh(accountId, owner), queryClient.invalidateQueries({ queryKey: cfTokenKeys.context(accountId) })]);
    },
  });
  return <TypedConfirm title={t('at_deleteInUseTitle')} name={token.name} action={t('at_delete')} busy={remove.isPending} error={remove.error}
    description={t('at_deleteInUseHint', { account, name: token.name, credential })} onClose={onClose} onConfirm={() => remove.mutate()} />;
}

// =======================================================================================
// One token
// =======================================================================================

function TokenDetail({ accountId, owner, token, inUse, credential, onRoll, onDelete }: {
  accountId: string;
  owner: ApiTokenOwner;
  token: ApiToken;
  inUse: boolean;
  credential: string;
  onRoll: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const key = cfTokenKeys.list(accountId, owner);
  const toggle = useMutation(optimistic(key, (cached: TokenList, { token: target, status }: { token: ApiToken; status: 'active' | 'disabled' }) => ({
    tokens: cached.tokens.map((item) => (item.id === target.id ? { ...item, status } : item)),
  }), {
    mutationFn: ({ token: target, status }) => cfTokenApi.setStatus(accountId, owner, target.id, status),
    onSuccess: (_, { token: target, status }) => notifyWithUndo(t(status === 'active' ? 'at_enabledToast' : 'at_disabledToast', { name: target.name }),
      () => toggle.mutate({ token: target, status: status === 'active' ? 'disabled' : 'active' })),
  }));
  const expired = token.status === 'expired';
  const locked = inUse || expired;

  return <Panel
    title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{token.name}</span>
      {inUse ? <Badge variant="info">{t('at_inUse')}</Badge> : <StatusBadge value={token.status} />}</span>}
    description={inUse ? t('at_inUseHint', { credential }) : undefined}
    actions={<div className="flex items-center gap-2">
      <Switch size="sm" label={t('at_enabledLabel')} checked={token.status === 'active'} disabled={locked}
        onCheckedChange={(on) => toggle.mutate({ token, status: on ? 'active' : 'disabled' })} />
      <RowActions actions={[
        { label: t('at_roll'), icon: ArrowsClockwiseIcon, onSelect: onRoll },
        { label: t('at_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />
    </div>}>
    {locked && !inUse && <p className="flex items-center gap-1.5 px-4 pt-3 text-xs text-kumo-subtle"><ProhibitIcon size={13} aria-hidden />{t('at_cannotEnableExpired')}</p>}
    <div className="grid gap-2 p-4">
      <span className="text-sm font-medium">{t('at_permissions')}</span>
      <PolicyList token={token} />
    </div>
    <div className="border-t border-kumo-hairline px-4 py-3">
      <DetailList items={[
        [t('at_ipIn'), token.ipIn.length ? <IpList ranges={token.ipIn} /> : <span className="text-kumo-subtle">{t('at_anyIp')}</span>],
        token.ipNotIn.length > 0 && [t('at_ipNotIn'), <IpList ranges={token.ipNotIn} />],
        Boolean(token.notBefore) && [t('at_notBefore'), <IsoDate value={token.notBefore} />],
        [t('at_expiresOn'), token.expiresOn ? <IsoDate value={token.expiresOn} /> : <span className="text-kumo-subtle">{t('at_never')}</span>],
        [t('at_lastUsed'), token.lastUsedOn ? <IsoDate value={token.lastUsedOn} /> : <span className="text-kumo-subtle">{t('at_neverUsed')}</span>],
        [t('at_issued'), <IsoDate value={token.issuedOn} />],
        Boolean(token.modifiedOn) && token.modifiedOn !== token.issuedOn && [t('at_modified'), <IsoDate value={token.modifiedOn} />],
        Boolean(token.hint) && [t('at_hint'), <code className="font-mono text-xs">{token.hint}</code>],
        [t('at_id'), <span className="flex items-center gap-1"><code className="truncate font-mono text-xs">{token.id}</code><CopyButton text={token.id} size="xs" /></span>],
      ]} />
    </div>
  </Panel>;
}

// =======================================================================================
// The list of one owner
// =======================================================================================

function Refused({ error, authType, retry }: { error: unknown; authType: CfAuthType | undefined; retry: () => void }) {
  const { t } = useTranslation();
  const errors = error instanceof ApiError && Array.isArray(error.details.cfErrors) ? error.details.cfErrors as Array<{ message?: string }> : [];
  return <div className="panel grid justify-items-center gap-3 px-6 py-10 text-center">
    <span className="fh-empty-icon"><KeyIcon size={20} aria-hidden /></span>
    <h2 className="m-0 text-base font-semibold">{t('at_refusedTitle')}</h2>
    <p className="m-0 max-w-xl text-sm text-kumo-subtle">{t('at_refusedHint_' + (authType ?? 'user_token'))}</p>
    {errors[0]?.message && <p className="m-0 text-xs text-kumo-subtle">{t('at_cloudflareSaid', { message: errors[0].message })}</p>}
    <div className="flex gap-2">
      <Button size="sm" icon={ArrowsClockwiseIcon} onClick={retry}>{t('retry')}</Button>
      <Link to="/credentials" className={buttonVariants({ size: 'sm' })}>{t('at_openCredentials')}</Link>
    </div>
  </div>;
}

type Dialog = { kind: 'roll'; token: ApiToken } | { kind: 'deleteInUse'; token: ApiToken } | { kind: 'value'; title: string; result: ApiTokenWithValue };

function TokenList({ accountId, owner, context, creating, onCreating }: {
  accountId: string;
  owner: ApiTokenOwner;
  context: ApiTokenContext | undefined;
  creating: boolean;
  onCreating: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const list = useQuery({ queryKey: cfTokenKeys.list(accountId, owner), queryFn: ({ signal }) => cfTokenApi.list(accountId, owner, signal) });
  const tokens = list.data?.tokens ?? [];
  const selected = tokens.find((token) => token.id === search.item) ?? tokens[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: id }) });
  const credentialName = context?.credential.name ?? '';

  const remove = (token: ApiToken) => {
    if (usedByFlareHub(context, owner, token)) {
      setDialog({ kind: 'deleteInUse', token });
      return;
    }
    select(tokens.find((candidate) => candidate.id !== token.id)?.id);
    deleteWithUndo<TokenList>({
      queryKey: cfTokenKeys.list(accountId, owner),
      hide: (data) => ({ tokens: data.tokens.filter((item) => item.id !== token.id) }),
      message: t('ux_deleted', { name: token.name }),
      commit: () => cfTokenApi.remove(accountId, owner, token.id),
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-80 rounded-xl" /></SplitView>;
  }
  if (list.isError) {
    return isRefusal(list.error)
      ? <Refused error={list.error} authType={context?.credential.authType} retry={() => void list.refetch()} />
      : <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  }

  const createButton = <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('at_create')}</Button>;
  return <>
    {!tokens.length
      ? <div className="panel"><EmptyState primary icon={IdentificationBadgeIcon} title={t('at_none_' + owner)} description={t('at_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto">
          {tokens.map((token) => <ListItem key={token.id} selected={token.id === selected?.id} onSelect={() => select(token.id)}
            title={token.name} meta={<ListMeta token={token} />} trailing={<ListBadges token={token} inUse={usedByFlareHub(context, owner, token)} />} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('at_count', { count: tokens.length })}</div>
      </div>}>
        {selected && <TokenDetail key={selected.id} accountId={accountId} owner={owner} token={selected} inUse={usedByFlareHub(context, owner, selected)}
          credential={credentialName} onRoll={() => setDialog({ kind: 'roll', token: selected })} onDelete={() => remove(selected)} />}
      </SplitView>}
    {creating && <CreateDialog accountId={accountId} owner={owner} onClose={() => onCreating(false)}
      onCreated={(result) => {
        onCreating(false);
        select(result.token.id);
        setDialog({ kind: 'value', title: t('at_createdTitle', { name: result.token.name }), result });
      }} />}
    {dialog?.kind === 'roll' && <RollDialog accountId={accountId} owner={owner} token={dialog.token}
      credential={usedByFlareHub(context, owner, dialog.token) ? credentialName : null} onClose={() => setDialog(null)}
      onRolled={(result) => setDialog({ kind: 'value', title: t('at_rolledTitle', { name: result.token.name }), result })} />}
    {dialog?.kind === 'deleteInUse' && <DeleteInUseDialog accountId={accountId} owner={owner} token={dialog.token} credential={credentialName}
      onClose={() => setDialog(null)} onDeleted={() => setDialog(null)} />}
    {dialog?.kind === 'value' && <ValueDialog accountId={accountId} owner={owner} title={dialog.title} result={dialog.result} context={context}
      onClose={() => setDialog(null)} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

function OwnerBar({ accountId, owner, context }: { accountId: string; owner: ApiTokenOwner; context: ApiTokenContext | undefined }) {
  const { t } = useTranslation();
  const navigate = route.useNavigate();
  const account = useAccountName(accountId);
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Segmented label={t('at_owner')} size="base" value={owner}
        onChange={(next) => void navigate({ search: (prev) => ({ account: prev.account, view: next === 'user' ? 'user' : undefined }) })}
        options={[
          { value: 'account', label: <span className="flex items-center gap-1.5"><IdentificationBadgeIcon size={15} aria-hidden />{t('at_owner_account')}</span> },
          { value: 'user', label: <span className="flex items-center gap-1.5"><UserIcon size={15} aria-hidden />{t('at_owner_user')}</span> },
        ]} />
      {context && <span className="text-xs text-kumo-subtle">{t('at_via', { credential: context.credential.name, type: t(context.credential.authType) })}</span>}
    </div>
    <p className="m-0 text-sm text-kumo-subtle">{t('at_ownerHint_' + owner, { account, credential: context?.credential.name ?? '…' })}</p>
  </div>;
}

function ApiTokensConsole({ accountId, owner, creating, onCreating }: {
  accountId: string;
  owner: ApiTokenOwner;
  creating: boolean;
  onCreating: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const canManage = useCan(MANAGE);
  const account = useAccountName(accountId);
  const context = useContextQuery(accountId);
  if (!canManage) return <NoAccess needs={MANAGE} note={t('at_noAccessNote')} />;
  if (context.isError && !isRefusal(context.error)) return <ErrorNotice error={context.error} retry={() => void context.refetch()} />;
  const noUser = owner === 'user' && context.data && !context.data.userTokens;
  return <>
    <OwnerBar accountId={accountId} owner={owner} context={context.data} />
    {context.isPending ? <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-80 rounded-xl" /></SplitView>
      : noUser ? <div className="panel"><EmptyState icon={UserIcon} title={t('at_noUserTitle')} description={t('at_noUserHint', { account })}
        action={<Link to="/credentials" className={buttonVariants({ size: 'sm' })}>{t('at_openCredentials')}</Link>} /></div>
        : <TokenList key={owner} accountId={accountId} owner={owner} context={context.data} creating={creating} onCreating={onCreating} />}
  </>;
}

/** The header's create button: only where tokens can be listed (an account token has no user tokens). */
function CreateButton({ accountId, owner, onClick }: { accountId: string; owner: ApiTokenOwner; onClick: () => void }) {
  const { t } = useTranslation();
  const context = useContextQuery(accountId);
  const list = useQuery({ queryKey: cfTokenKeys.list(accountId, owner), queryFn: ({ signal }) => cfTokenApi.list(accountId, owner, signal),
    enabled: owner === 'account' || Boolean(context.data?.userTokens) });
  if (!context.data || (owner === 'user' && !context.data.userTokens) || !list.data?.tokens.length) return null;
  return <Button variant="primary" icon={PlusIcon} onClick={onClick}>{t('at_create')}</Button>;
}

export function ApiTokensPage(): ReactNode {
  const { t } = useTranslation();
  const search = route.useSearch();
  const owner = ownerFrom(search.view);
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_apiTokens')} description={t('at_pageDescription')} account={search.account} needs={[MANAGE]}
    actions={(accountId, allowed) => allowed && <CreateButton accountId={accountId} owner={owner} onClick={() => setCreating(true)} />}>
    {(accountId) => <ApiTokensConsole accountId={accountId} owner={owner} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
