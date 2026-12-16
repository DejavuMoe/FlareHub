import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { CreateMcpTokenSchema, MCP_TOKEN_CAPABILITIES, type Capability } from '@flarehub/shared';
import { CheckIcon, KeyIcon, PlusIcon, ProhibitIcon, SealCheckIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, RowActions, SkeletonBlock, SkeletonRows } from '../components/layout';
import { Confirm, DateValue, ErrorNotice, Modal, Select } from '../components/ui';
import { CopyButton, DryRunView, JobStatusBadge, JsonView, Panel, RiskBadge, Segmented } from '../components/workbench-ui';
import {
  accountsQuery, approvalsQuery, mcpApi, queryClient, zonesQuery,
  type Approval, type CreateMcpTokenInput, type McpToken, type RiskLevel,
} from '../lib/api';
import { CAPABILITY_LABEL_KEYS } from '../lib/capabilities';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { DataTable, tableColumns } from '../components/data-table';
import { useSearchState } from '../lib/search-state';
import { sortRows, useUrlSort } from '../lib/table-sort';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const route = getRouteApi('/_app/integrations/mcp');
const tokensKey = ['mcp', 'tokens'] as const;
const TOKEN_CAPS: readonly Capability[] = MCP_TOKEN_CAPABILITIES;
const READ_CAPS: Capability[] = ['asset:read', 'openapi:read'];

type ScopeDraft = { scopeType: 'global' | 'account' | 'zone'; scopeId: string };

function mcpUrl() {
  return window.location.origin + '/mcp';
}

function clientConfigs(token: string) {
  const url = mcpUrl();
  return {
    claudeCli: `claude mcp add --transport http flarehub ${url} --header "Authorization: Bearer ${token}"`,
    json: JSON.stringify({ mcpServers: { flarehub: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    codex: `# ~/.codex/config.toml  (export FLAREHUB_MCP_TOKEN=${token})\n[mcp_servers.flarehub]\nurl = "${url}"\nbearer_token_env_var = "FLAREHUB_MCP_TOKEN"`,
  };
}

function TokenCreated({ token, onClose }: { token: McpToken & { token: string }; onClose: () => void }) {
  const { t } = useTranslation();
  const [client, setClient] = useState<'claudeCli' | 'json' | 'codex'>('claudeCli');
  const configs = clientConfigs(token.token);
  return <Modal title={t('tokenCreated')} size="xl" onClose={onClose}>
    <div className="grid gap-4">
      <Banner variant="alert" size="sm" description={t('tokenShownOnce')} />
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-kumo-recessed px-3 py-2 font-mono text-xs" title={token.token}>{token.token}</code>
        <CopyButton text={token.token} size="base" />
      </div>
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">{t('mcpClientConfig')}</span>
          <Segmented label={t('mcpClientConfig')} value={client} onChange={setClient}
            options={[{ value: 'claudeCli', label: 'Claude Code CLI' }, { value: 'json', label: '.mcp.json' }, { value: 'codex', label: 'Codex' }]} />
        </div>
        <JsonView value={configs[client]} />
        <div className="flex justify-end"><CopyButton text={configs[client]} /></div>
      </div>
      <div className="flex justify-end"><Button variant="primary" onClick={onClose}>{t('done')}</Button></div>
    </div>
  </Modal>;
}

function CreateTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (token: McpToken & { token: string }) => void }) {
  const { t } = useTranslation();
  const accounts = useQuery(accountsQuery);
  const zones = useQuery(zonesQuery);
  const [risk, setRisk] = useState<RiskLevel>('L0');
  const [rawOpenapi, setRawOpenapi] = useState(false);
  const [autoApproveL1, setAutoApproveL1] = useState(false);
  const [scopes, setScopes] = useState<ScopeDraft[]>([{ scopeType: 'global', scopeId: '' }]);
  const [caps, setCaps] = useState<Capability[] | null>(null);
  const [name, setName] = useState('');
  const [expires, setExpires] = useState('');
  const eligible = TOKEN_CAPS.filter((cap) => (risk !== 'L0' || READ_CAPS.includes(cap)) && (rawOpenapi || cap !== 'openapi:execute_write'));
  const create = useMutation({
    mutationFn: (input: CreateMcpTokenInput) => mcpApi.createToken(input),
    onSuccess: async (token) => {
      await queryClient.invalidateQueries({ queryKey: tokensKey });
      onCreated(token);
    },
  });
  const distinctZones = [...new Map((zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone])).values()];
  // A local date and time becomes an ISO instant; one the browser cannot read is sent as typed and reported.
  const expiresAt = expires ? new Date(expires) : null;
  const check = useFormCheck(CreateMcpTokenSchema, {
    name,
    maxRiskLevel: risk,
    allowRawOpenapi: rawOpenapi,
    autoApproveL1: risk !== 'L0' && autoApproveL1,
    scopes: scopes.map((scope) => scope.scopeType === 'global'
      ? { scopeType: 'global' as const, scopeId: null }
      : { scopeType: scope.scopeType, scopeId: scope.scopeId }),
    capabilities: caps ? caps.filter((cap) => eligible.includes(cap)) : undefined,
    expiresAt: expiresAt ? (Number.isNaN(expiresAt.getTime()) ? expires : expiresAt.toISOString()) : null,
  }, create.error);
  const capabilitiesError = check.error('capabilities');

  return <Modal title={t('createMcpToken')} size="xl" busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => create.mutate(input))}>
      <Input label={t('name')} required maxLength={100} placeholder="claude-code-laptop" value={name}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">{t('maxRiskLevel')}</span>
        <Segmented label={t('maxRiskLevel')} value={risk} onChange={setRisk}
          options={(['L0', 'L1', 'L2'] as const).map((value) => ({ value, label: `${value} · ${t('risk' + value)}` }))} />
        <p className="text-xs text-kumo-subtle">{t('riskHelp_' + risk)}</p>
      </div>
      <Checkbox label={t('allowRawOpenapi')} checked={rawOpenapi} onCheckedChange={(checked) => setRawOpenapi(Boolean(checked))} />
      {rawOpenapi && <p className="-mt-2 text-xs text-kumo-subtle">{t('allowRawOpenapiHelp')}</p>}
      {risk !== 'L0' && <Checkbox label={t('autoApproveL1')} checked={autoApproveL1} onCheckedChange={(checked) => setAutoApproveL1(Boolean(checked))} />}
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('tokenScopes')}</legend>
        {scopes.map((scope, index) => <div key={index} className="flex flex-wrap items-center gap-2">
          <Select aria-label={t('scopeType')} value={scope.scopeType} size="sm" className="min-w-28"
            onChange={(value) => setScopes(scopes.map((item, i) => i === index ? { scopeType: value as ScopeDraft['scopeType'], scopeId: '' } : item))}
            options={[
              { value: 'global', label: t('global') },
              { value: 'account', label: t('account') },
              { value: 'zone', label: t('zone') },
            ]} />
          {scope.scopeType !== 'global' && <Select aria-label={t('scope')} value={scope.scopeId} required size="sm"
            className="w-72 max-w-full" placeholder={t('choose')} error={check.error(`scopes.${index}.scopeId`)}
            onChange={(value) => setScopes(scopes.map((item, i) => i === index ? { ...item, scopeId: value } : item))}
            options={scope.scopeType === 'account'
              ? (accounts.data?.accounts ?? []).map((account) => ({ value: account.cfAccountId, label: account.name }))
              : distinctZones.map((zone) => ({ value: zone.cfZoneId, label: zone.name }))} />}
          <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('remove')} disabled={scopes.length === 1}
            onClick={() => setScopes(scopes.filter((_, i) => i !== index))} />
        </div>)}
        <Button size="sm" className="w-fit" icon={PlusIcon} disabled={scopes.length >= 100}
          onClick={() => setScopes([...scopes, { scopeType: 'zone', scopeId: '' }])}>{t('addScope')}</Button>
      </fieldset>
      <fieldset className="grid gap-2" aria-invalid={capabilitiesError ? true : undefined} tabIndex={capabilitiesError ? -1 : undefined}
        aria-describedby={capabilitiesError ? 'token-capabilities-error' : undefined}>
        <legend className="mb-1 flex items-center gap-3 text-sm font-medium">
          {t('tokenCapabilities')}
          <Checkbox label={t('allEligible')} checked={caps === null} onCheckedChange={(checked) => setCaps(checked ? null : [...eligible])} />
        </legend>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {eligible.map((cap) => <Checkbox key={cap} label={<span className="flex min-w-0 items-baseline gap-2">
            {t(CAPABILITY_LABEL_KEYS[cap])}<code className="truncate text-[0.7rem] text-kumo-subtle">{cap}</code>
          </span>} disabled={caps === null} checked={caps === null || caps.includes(cap)}
            onCheckedChange={(checked) => setCaps((caps ?? []).filter((item) => item !== cap).concat(checked ? [cap] : []))} />)}
        </div>
        {capabilitiesError && <p id="token-capabilities-error" role="alert" className="text-xs text-kumo-danger">{capabilitiesError}</p>}
      </fieldset>
      <Input label={t('expiresAtOptional')} type="datetime-local" value={expires} onChange={(event) => setExpires(event.target.value)}
        {...check.field('expiresAt')} />
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={create.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" loading={create.isPending}>{t('createMcpToken')}</Button>
      </div>
    </form>
  </Modal>;
}

function tokenStatus(token: McpToken) {
  if (token.revokedAt) return 'revoked';
  if (token.expiresAt && token.expiresAt <= Date.now()) return 'expired';
  return 'active';
}

const RISK_ORDER: Record<RiskLevel, number> = { L0: 0, L1: 1, L2: 2 };
const STATUS_ORDER = { active: 0, expired: 1, revoked: 2 } as const;

function TokensPanel() {
  const { t, i18n } = useTranslation();
  const [sort, toggleSort] = useUrlSort();
  const user = usePrincipal();
  const canCreate = can(user, 'mcp:token_manage');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<(McpToken & { token: string }) | null>(null);
  const [revoking, setRevoking] = useState<McpToken | null>(null);
  const tokens = useQuery({ queryKey: tokensKey, queryFn: ({ signal }) => mcpApi.tokens(signal) });
  const accounts = useQuery(accountsQuery);
  const zones = useQuery(zonesQuery);
  const scopeNames = new Map<string, string>([
    ...(accounts.data?.accounts ?? []).map((account) => [account.cfAccountId, account.name] as const),
    ...(zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone.name] as const),
  ]);
  const revoke = useMutation({
    mutationFn: (token: McpToken) => mcpApi.revokeToken(token.id),
    onSuccess: async (_, token) => {
      setRevoking(null);
      notify.success(t('mcp_revoked'), token.name);
      await queryClient.invalidateQueries({ queryKey: tokensKey });
    },
  });
  const list = sortRows(tokens.data?.tokens ?? [], sort, {
    name: (token) => token.name,
    risk: (token) => RISK_ORDER[token.maxRiskLevel],
    scopes: (token) => token.grants.length,
    used: (token) => token.lastUsedAt,
    expires: (token) => token.expiresAt,
    status: (token) => STATUS_ORDER[tokenStatus(token)],
  }, i18n.resolvedLanguage);

  return <>
    <Panel title={t('mcpTokens')} description={<span className="flex min-w-0 flex-wrap items-center gap-1.5">{t('mcpEndpoint')}:
      <code className="text-xs">{mcpUrl()}</code><CopyButton text={mcpUrl()} size="xs" /></span>}
      actions={canCreate && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('createMcpToken')}</Button>}>
      {tokens.isPending ? <SkeletonRows rows={3} columns={6} /> : tokens.isError ? <PanelError error={tokens.error} retry={() => void tokens.refetch()} />
        : !list.length ? <EmptyState icon={KeyIcon} title={t('mcpTokensEmpty')} description={t('mcp_emptyHint')} />
          : <DataTable label={t('mcpTokens')} minWidth="60rem" sort={sort} onSort={toggleSort}
            columns={tableColumns([t('name'), t('maxRiskLevel'), t('tokenScopes'), t('lastUsed'), t('expires'), t('status'), <span className="sr-only">{t('actions')}</span>],
              ['22%', '9rem', '', '9rem', '9rem', '6rem', '3.5rem'], ['name', 'risk', 'scopes', 'used', 'expires', 'status'])}>
            {list.map((token) => {
              const status = tokenStatus(token);
              return <Table.Row key={token.id}>
                <Table.Cell>
                  <div className="truncate font-medium" title={token.name}>{token.name}</div>
                  <code className="text-xs text-kumo-subtle">{token.tokenPrefix}…</code>
                </Table.Cell>
                <Table.Cell>
                  <RiskBadge level={token.maxRiskLevel} />
                  {(token.allowRawOpenapi || token.autoApproveL1) && <div className="mt-1 flex flex-wrap gap-1">
                    {token.allowRawOpenapi && <Badge variant="secondary">{t('rawOpenapi')}</Badge>}
                    {token.autoApproveL1 && <Badge variant="secondary">{t('autoL1')}</Badge>}
                  </div>}
                </Table.Cell>
                <Table.Cell>
                  <div className="grid gap-1">
                    {token.grants.slice(0, 3).map((grant, index) => {
                      const target = grant.scopeType === 'global' ? t('global') : `${t(grant.scopeType)} · ${scopeNames.get(grant.scopeId ?? '') ?? grant.scopeId}`;
                      return <div key={index} className="flex min-w-0 items-center gap-2 text-xs">
                        <span className="truncate font-medium" title={grant.scopeId ?? undefined}>{target}</span>
                        <span className="shrink-0 text-kumo-subtle" title={grant.capabilities.map((cap) => t(CAPABILITY_LABEL_KEYS[cap as Capability] ?? cap)).join(', ')}>
                          {t('mcp_capCount', { count: grant.capabilities.length })}
                        </span>
                      </div>;
                    })}
                    {token.grants.length > 3 && <span className="text-xs text-kumo-subtle">{t('mcp_moreScopes', { count: token.grants.length - 3 })}</span>}
                  </div>
                </Table.Cell>
                <Table.Cell className="text-kumo-subtle">{token.lastUsedAt ? <DateValue value={token.lastUsedAt} /> : t('mcp_never')}</Table.Cell>
                <Table.Cell className="text-kumo-subtle">{token.expiresAt ? <DateValue value={token.expiresAt} /> : t('neverExpires')}</Table.Cell>
                <Table.Cell><Badge appearance="dot" variant={status === 'active' ? 'success' : 'neutral'}>{t('tok_' + status)}</Badge></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={[status !== 'revoked' && canCreate && {
                    label: t('revoke'), icon: ProhibitIcon, danger: true, onSelect: () => { revoke.reset(); setRevoking(token); },
                  }]} />
                </Table.Cell>
              </Table.Row>;
            })}
          </DataTable>}
    </Panel>
    {creating && <CreateTokenDialog onClose={() => setCreating(false)} onCreated={(token) => { setCreating(false); setCreated(token); }} />}
    {created && <TokenCreated token={created} onClose={() => setCreated(null)} />}
    {revoking && <Confirm title={t('revokeToken')} description={t('revokeTokenPrompt', { name: revoking.name })} action={t('revoke')}
      busy={revoke.isPending} error={revoke.error} onClose={() => setRevoking(null)} onConfirm={() => revoke.mutate(revoking)} />}
  </>;
}

const APPROVAL_FILTERS = ['pending', 'executed', 'rejected', 'all'] as const;
type ApprovalFilter = typeof APPROVAL_FILTERS[number];

function ApprovalCard({ approval, zoneName, accountName, highlight }: { approval: Approval; zoneName?: string; accountName?: string; highlight: boolean }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canDecide = can(user, 'approval:decide');
  const [open, setOpen] = useState(highlight || approval.status === 'pending');
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => decision === 'approve' ? mcpApi.approve(approval.id) : mcpApi.reject(approval.id),
    onSuccess: (_, decision) => notify.success(t(decision === 'approve' ? 'mcp_approved' : 'mcp_rejected'), approval.actionType),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: approvalsQuery.queryKey }),
      queryClient.invalidateQueries({ queryKey: ['notifications'] }),
    ]),
  });
  const pending = approval.status === 'pending';

  return <article id={'approval-' + approval.id} className={'panel grid gap-3 p-4 ' + (highlight ? 'ring-2 ring-kumo-brand' : '')}>
    <div className="flex flex-wrap items-start gap-2">
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex flex-wrap items-center gap-2">
          <code className="text-sm font-semibold">{approval.actionType}</code>
          <RiskBadge level={approval.riskLevel} />
          <JobStatusBadge value={approval.status} />
        </div>
        <p className="mt-1 text-xs text-kumo-subtle">
          {zoneName ?? approval.cfZoneId ?? t('accountWide')} · {accountName ?? <code>{approval.cfAccountId}</code>}
        </p>
      </div>
      <div className="text-right text-xs text-kumo-subtle">
        <div><DateValue value={approval.createdAt} /></div>
        {pending && <div>{t('expiresAt')} <DateValue value={approval.expiresAt} /></div>}
      </div>
    </div>
    <blockquote className="rounded-md border-l-2 border-kumo-brand bg-kumo-recessed px-3 py-2 text-sm">
      <span className="block text-xs font-medium text-kumo-subtle">{t('aiReason')}</span>
      {approval.reason}
    </blockquote>
    <button type="button" className="w-fit text-sm text-kumo-link underline" onClick={() => setOpen(!open)} aria-expanded={open}>
      {open ? t('hideDryRun') : t('showDryRun')}
    </button>
    {open && <DryRunView value={approval.dryRunDiff} />}
    {approval.executionResult != null && <details>
      <summary className="cursor-pointer text-sm text-kumo-subtle">{t('executionResult')}</summary>
      <JsonView value={approval.executionResult} className="mt-2" />
    </details>}
    {approval.decidedAt && <p className="text-xs text-kumo-subtle">
      {t('decidedVia', { via: approval.decidedVia ?? '—' })} · <DateValue value={approval.decidedAt} />
    </p>}
    <ErrorNotice error={decide.error} />
    {pending && canDecide && <div className="flex justify-end gap-2">
      <Button variant="secondary-destructive" icon={XIcon} loading={decide.isPending && decide.variables === 'reject'}
        disabled={decide.isPending} onClick={() => decide.mutate('reject')}>{t('reject')}</Button>
      <Button variant="primary" icon={CheckIcon} loading={decide.isPending && decide.variables === 'approve'}
        disabled={decide.isPending} onClick={() => decide.mutate('approve')}>{t('approve')}</Button>
    </div>}
  </article>;
}

function ApprovalsPanel({ highlight }: { highlight?: string }) {
  const { t } = useTranslation();
  const [search, update] = useSearchState({ status: 'pending' });
  const filter: ApprovalFilter = (APPROVAL_FILTERS as readonly string[]).includes(search.status) ? search.status as ApprovalFilter : 'pending';
  const approvals = useQuery(approvalsQuery);
  const zones = useQuery(zonesQuery);
  const accounts = useQuery(accountsQuery);
  const zoneNames = new Map((zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone.name]));
  const accountNames = new Map((accounts.data?.accounts ?? []).map((account) => [account.cfAccountId, account.name]));
  const list = approvals.data?.approvals ?? [];
  const counts = {
    pending: list.filter((a) => a.status === 'pending').length,
    executed: list.filter((a) => a.status === 'executed' || a.status === 'approved').length,
    rejected: list.filter((a) => a.status === 'rejected').length,
    all: list.length,
  };
  const filtered = list.filter((approval) => filter === 'all' || approval.status === filter ||
    (filter === 'executed' && approval.status === 'approved') || approval.id === highlight);

  return <div className="grid gap-3">
    <div className="flex flex-wrap items-center gap-3">
      <Segmented label={t('approvalFilter')} value={filter} onChange={(status) => update({ status })}
        options={APPROVAL_FILTERS.map((value) => ({
          value, label: <>{t('appr_' + value)}<span className="ml-1.5 text-kumo-subtle tabular-nums">{counts[value]}</span></>,
        }))} />
      <span className="ml-auto text-xs text-kumo-subtle">{t('autoRefresh30')}</span>
    </div>
    {approvals.isPending ? <SkeletonBlock className="h-40" /> : approvals.isError ? <ErrorNotice error={approvals.error} retry={() => void approvals.refetch()} />
      : filtered.length ? filtered.map((approval) => <ApprovalCard key={approval.id} approval={approval}
        zoneName={approval.cfZoneId ? zoneNames.get(approval.cfZoneId) : undefined}
        accountName={accountNames.get(approval.cfAccountId)} highlight={approval.id === highlight} />)
        : <Panel><EmptyState icon={SealCheckIcon} title={t('approvalsEmpty')} /></Panel>}
  </div>;
}

export function McpPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tab = 'tokens', approval } = route.useSearch();
  const approvals = useQuery(approvalsQuery);
  const pending = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  return <>
    <PageHeader title={t('mcpGateway')} description={t('mcpGatewayDescription')} meta={<ReadOnlyHint needs={['mcp:token_manage', 'approval:decide']} />} />
    <Tabs variant="underline" value={tab}
      onValueChange={(value) => void navigate({ to: '/integrations/mcp', search: { tab: value === 'approvals' ? 'approvals' : 'tokens' }, replace: true })}
      tabs={[
        { value: 'tokens', label: t('mcpTokens') },
        { value: 'approvals', label: <span className="flex items-center gap-1.5">{t('approvalQueue')}{pending > 0 && <span className="fh-nav-count">{pending}</span>}</span> },
      ]} />
    {tab === 'approvals' ? <ApprovalsPanel highlight={approval} /> : <TokensPanel />}
  </>;
}
