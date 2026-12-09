import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import type { Capability } from '@flarehub/shared';
import { CheckIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DataTable, DateValue, ErrorNotice, Loading, Modal, PageHeading } from '../components/ui';
import { CopyButton, DryRunView, JobStatusBadge, JsonView, Panel, RiskBadge, Segmented } from '../components/workbench-ui';
import {
  ApiError, accountsQuery, approvalsQuery, hasCapability, mcpApi, queryClient, zonesQuery,
  type Approval, type CreateMcpTokenInput, type McpToken, type RiskLevel,
} from '../lib/api';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/integrations/mcp');
const tokensKey = ['mcp', 'tokens'] as const;
const TOKEN_CAPS: Capability[] = [
  'asset:read', 'openapi:read', 'dns:write', 'cache:purge', 'ssl:write', 'rulesets:write', 'tweaks:write', 'openapi:execute_write',
];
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
  return <Modal title={t('tokenCreated')} wide onClose={onClose}>
    <div className="grid gap-4">
      <Banner variant="alert" size="sm" description={t('tokenShownOnce')} />
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 rounded-md border border-kumo-line bg-kumo-elevated px-3 py-2 text-xs break-all">{token.token}</code>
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
  const eligible = TOKEN_CAPS.filter((cap) => (risk !== 'L0' || READ_CAPS.includes(cap)) && (rawOpenapi || cap !== 'openapi:execute_write'));
  const create = useMutation({
    mutationFn: (form: FormData) => {
      const expires = String(form.get('expiresAt') ?? '');
      const input: CreateMcpTokenInput = {
        name: String(form.get('name') ?? '').trim(),
        maxRiskLevel: risk,
        allowRawOpenapi: rawOpenapi,
        autoApproveL1: risk !== 'L0' && autoApproveL1,
        scopes: scopes.map((scope) => scope.scopeType === 'global'
          ? { scopeType: 'global' as const, scopeId: null }
          : { scopeType: scope.scopeType, scopeId: scope.scopeId }),
        capabilities: caps ? caps.filter((cap) => eligible.includes(cap)) : undefined,
        expiresAt: expires ? new Date(expires).toISOString() : null,
      };
      if (scopes.some((scope) => scope.scopeType !== 'global' && !scope.scopeId)) throw new ApiError(400);
      if (input.capabilities && !input.capabilities.length) throw new ApiError(400);
      return mcpApi.createToken(input);
    },
    onSuccess: async (token) => {
      await queryClient.invalidateQueries({ queryKey: tokensKey });
      onCreated(token);
    },
  });
  const distinctZones = [...new Map((zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone])).values()];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    create.mutate(new FormData(event.currentTarget));
  }

  return <Modal title={t('createMcpToken')} wide busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('name')} name="name" required maxLength={100} placeholder="claude-code-laptop" />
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
          <select className="native-select w-auto" aria-label={t('scopeType')} value={scope.scopeType}
            onChange={(event) => setScopes(scopes.map((item, i) => i === index ? { scopeType: event.target.value as ScopeDraft['scopeType'], scopeId: '' } : item))}>
            <option value="global">{t('global')}</option>
            <option value="account">{t('account')}</option>
            <option value="zone">{t('zone')}</option>
          </select>
          {scope.scopeType !== 'global' && <select className="native-select max-w-72" aria-label={t('scope')} value={scope.scopeId} required
            onChange={(event) => setScopes(scopes.map((item, i) => i === index ? { ...item, scopeId: event.target.value } : item))}>
            <option value="">{t('choose')}</option>
            {scope.scopeType === 'account'
              ? (accounts.data?.accounts ?? []).map((account) => <option key={account.cfAccountId} value={account.cfAccountId}>{account.name}</option>)
              : distinctZones.map((zone) => <option key={zone.cfZoneId} value={zone.cfZoneId}>{zone.name}</option>)}
          </select>}
          <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('remove')} disabled={scopes.length === 1}
            onClick={() => setScopes(scopes.filter((_, i) => i !== index))} />
        </div>)}
        <Button size="sm" className="w-fit" icon={PlusIcon} disabled={scopes.length >= 100}
          onClick={() => setScopes([...scopes, { scopeType: 'zone', scopeId: '' }])}>{t('addScope')}</Button>
      </fieldset>
      <fieldset className="grid gap-2">
        <legend className="mb-1 flex items-center gap-3 text-sm font-medium">
          {t('tokenCapabilities')}
          <Checkbox label={t('allEligible')} checked={caps === null} onCheckedChange={(checked) => setCaps(checked ? null : [...eligible])} />
        </legend>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {eligible.map((cap) => <Checkbox key={cap} label={cap} disabled={caps === null} checked={caps === null || caps.includes(cap)}
            onCheckedChange={(checked) => setCaps((caps ?? []).filter((item) => item !== cap).concat(checked ? [cap] : []))} />)}
        </div>
      </fieldset>
      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">{t('expiresAtOptional')}</span>
        <input className="native-select" type="datetime-local" name="expiresAt" />
      </label>
      <ErrorNotice error={create.error} />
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

function TokensPanel() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canCreate = hasCapability(user, 'mcp:token_manage');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<(McpToken & { token: string }) | null>(null);
  const [revoking, setRevoking] = useState<McpToken | null>(null);
  const tokens = useQuery({ queryKey: tokensKey, queryFn: ({ signal }) => mcpApi.tokens(signal) });
  const revoke = useMutation({
    mutationFn: (token: McpToken) => mcpApi.revokeToken(token.id),
    onSuccess: async () => { setRevoking(null); await queryClient.invalidateQueries({ queryKey: tokensKey }); },
  });
  const list = tokens.data?.tokens ?? [];

  return <>
    <Panel title={t('mcpTokens')} description={<>{t('mcpEndpoint')}: <code className="text-xs">{mcpUrl()}</code></>}
      actions={canCreate && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('createMcpToken')}</Button>}>
      {tokens.isPending ? <Loading /> : tokens.isError ? <div className="p-4"><ErrorNotice error={tokens.error} retry={() => void tokens.refetch()} /></div>
        : <DataTable title={t('mcpTokens')}
          headers={[t('name'), t('maxRiskLevel'), t('tokenScopes'), t('created'), t('lastUsed'), t('expires'), t('status'), t('actions')]}
          empty={list.length ? undefined : t('mcpTokensEmpty')}>
          {list.map((token) => {
            const status = tokenStatus(token);
            return <Table.Row key={token.id}>
              <Table.Cell>
                <div className="font-medium">{token.name}</div>
                <code className="text-xs text-kumo-subtle">{token.tokenPrefix}…</code>
              </Table.Cell>
              <Table.Cell>
                <RiskBadge level={token.maxRiskLevel} />
                <div className="mt-1 flex flex-wrap gap-1">
                  {token.allowRawOpenapi && <Badge variant="secondary">{t('rawOpenapi')}</Badge>}
                  {token.autoApproveL1 && <Badge variant="secondary">{t('autoL1')}</Badge>}
                </div>
              </Table.Cell>
              <Table.Cell className="max-w-64 text-xs">
                {token.grants.map((grant, index) => <div key={index} className="break-all">
                  <strong>{grant.scopeType === 'global' ? t('global') : `${t(grant.scopeType)} ${grant.scopeId}`}</strong>
                  <span className="text-kumo-subtle"> · {grant.capabilities.join(', ')}</span>
                </div>)}
              </Table.Cell>
              <Table.Cell><DateValue value={token.createdAt} /></Table.Cell>
              <Table.Cell><DateValue value={token.lastUsedAt} /></Table.Cell>
              <Table.Cell>{token.expiresAt ? <DateValue value={token.expiresAt} /> : <span className="text-kumo-subtle">{t('neverExpires')}</span>}</Table.Cell>
              <Table.Cell><Badge appearance="dot" variant={status === 'active' ? 'success' : 'neutral'}>{t('tok_' + status)}</Badge></Table.Cell>
              <Table.Cell>
                {status !== 'revoked' && <Button size="sm" variant="secondary-destructive" onClick={() => { revoke.reset(); setRevoking(token); }}>{t('revoke')}</Button>}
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

type ApprovalFilter = 'pending' | 'executed' | 'rejected' | 'all';

function ApprovalCard({ approval, zoneName, highlight }: { approval: Approval; zoneName?: string; highlight: boolean }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canDecide = hasCapability(user, 'approval:decide');
  const [open, setOpen] = useState(highlight || approval.status === 'pending');
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => decision === 'approve' ? mcpApi.approve(approval.id) : mcpApi.reject(approval.id),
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
          {zoneName ?? approval.cfZoneId ?? t('accountWide')} · {t('account')} <code>{approval.cfAccountId}</code>
        </p>
      </div>
      <div className="text-right text-xs text-kumo-subtle">
        <div><DateValue value={approval.createdAt} /></div>
        {pending && <div>{t('expiresAt')} <DateValue value={approval.expiresAt} /></div>}
      </div>
    </div>
    <blockquote className="rounded-md border-l-4 border-kumo-brand bg-kumo-elevated px-3 py-2 text-sm">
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
  const [filter, setFilter] = useState<ApprovalFilter>('pending');
  const approvals = useQuery(approvalsQuery);
  const zones = useQuery(zonesQuery);
  const zoneNames = new Map((zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone.name]));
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
      <Segmented label={t('approvalFilter')} value={filter} onChange={setFilter}
        options={(['pending', 'executed', 'rejected', 'all'] as const).map((value) => ({ value, label: `${t('appr_' + value)} · ${counts[value]}` }))} />
      <span className="ml-auto text-xs text-kumo-subtle">{t('autoRefresh30')}</span>
    </div>
    {approvals.isPending ? <Loading /> : approvals.isError ? <ErrorNotice error={approvals.error} retry={() => void approvals.refetch()} />
      : filtered.length ? filtered.map((approval) => <ApprovalCard key={approval.id} approval={approval}
        zoneName={approval.cfZoneId ? zoneNames.get(approval.cfZoneId) : undefined} highlight={approval.id === highlight} />)
        : <Panel><p className="p-6 text-center text-sm text-kumo-subtle">{t('approvalsEmpty')}</p></Panel>}
  </div>;
}

export function McpPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tab = 'tokens', approval } = route.useSearch();
  const approvals = useQuery(approvalsQuery);
  const pending = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  return <>
    <PageHeading title={t('mcpGateway')} description={t('mcpGatewayDescription')} />
    <Tabs variant="underline" value={tab}
      onValueChange={(value) => void navigate({ to: '/integrations/mcp', search: { tab: value === 'approvals' ? 'approvals' : 'tokens' }, replace: true })}
      tabs={[
        { value: 'tokens', label: t('mcpTokens') },
        { value: 'approvals', label: <span className="flex items-center gap-1.5">{t('approvalQueue')}{pending > 0 && <span className="nav-badge ml-0">{pending}</span>}</span> },
      ]} />
    {tab === 'approvals' ? <ApprovalsPanel highlight={approval} /> : <TokensPanel />}
  </>;
}
