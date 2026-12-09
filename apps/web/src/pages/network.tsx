import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowDownIcon, ArrowUpIcon, ArrowsClockwiseIcon, FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TrashIcon, WarningIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AccountPicker, IsoDate, IssueList, ToneBadge, ZonePicker } from '../components/platform-ui';
import { Confirm, DataTable, ErrorNotice, FormActions, Loading, Modal, PageHeading, Select } from '../components/ui';
import { Panel, SuccessNote } from '../components/workbench-ui';
import {
  URL_CREDENTIALS_REDACTED, accountsQuery, hasCapability, networkApi, queryClient, zonesQuery,
  type EmailAction, type EmailMatcher, type EmailRule, type EmailRuleInput, type IngressRule, type Tunnel, type TunnelConfig, type TunnelConfigBody,
  type Zone,
} from '../lib/api';
import { NETWORK_TABS } from '../lib/navigation';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/network');

function PanelError({ error, retry }: { error: unknown; retry?: () => void }) {
  return <div className="p-3 sm:p-4"><ErrorNotice error={error} retry={retry} /></div>;
}

// =======================================================================================
// Cloudflare Tunnels
// =======================================================================================

interface RuleDraft {
  /** Stable React key; never sent. */
  uid: number;
  hostname: string;
  path: string;
  service: string;
  /** Other fields of the rule (originRequest …) carried through unchanged. */
  extra: Record<string, unknown>;
}

let nextUid = 1;

function isCatchAll(rule: { hostname?: string; path?: string }) {
  const host = rule.hostname?.trim() ?? '';
  return (host === '' || host === '*') && !rule.path;
}

function toDraft(rule: IngressRule): RuleDraft {
  const { hostname, path, service, ...extra } = rule;
  return { uid: nextUid++, hostname: hostname ?? '', path: path ?? '', service: service ?? '', extra };
}

function fromDraft(rule: RuleDraft): IngressRule {
  const out: IngressRule = { ...rule.extra, service: rule.service.trim() };
  if (rule.hostname.trim()) out.hostname = rule.hostname.trim();
  if (rule.path.trim()) out.path = rule.path.trim();
  return out;
}

/**
 * Paths of every string (or key) in a tunnel configuration that still carries the `[REDACTED]`
 * marker. Mirrors the server's full-config guard: masked values anywhere (originRequest,
 * warp-routing, per-rule options …) would overwrite the real secret if saved back.
 */
export function findRedactedPaths(value: unknown, path = 'config', depth = 0): string[] {
  if (depth > 20) return [];
  if (typeof value === 'string') return value.includes(URL_CREDENTIALS_REDACTED) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((item, i) => findRedactedPaths(item, `${path}[${i}]`, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      const child = `${path}.${key}`;
      return [...(key.includes(URL_CREDENTIALS_REDACTED) ? [child] : []), ...findRedactedPaths(item, child, depth + 1)];
    });
  }
  return [];
}

interface IngressDraft {
  rules: RuleDraft[];
  catchAll: RuleDraft;
  /** The loaded configuration had no trailing catch-all; one was added. */
  addedCatchAll: boolean;
}

function draftFromConfig(config: TunnelConfig): IngressDraft {
  const ingress = Array.isArray(config.config.ingress) ? config.config.ingress : [];
  const last = ingress[ingress.length - 1];
  if (last && isCatchAll(last)) {
    return { rules: ingress.slice(0, -1).map(toDraft), catchAll: toDraft(last), addedCatchAll: false };
  }
  return {
    rules: ingress.map(toDraft),
    catchAll: { uid: nextUid++, hostname: '', path: '', service: 'http_status:404', extra: {} },
    addedCatchAll: true,
  };
}

function IngressEditor({ accountId, tunnel, canWrite }: { accountId: string; tunnel: Tunnel; canWrite: boolean }) {
  const { t } = useTranslation();
  const configKey = ['network', accountId, 'tunnels', tunnel.id, 'config'] as const;
  const config = useQuery({ queryKey: configKey, queryFn: ({ signal }) => networkApi.tunnelConfig(accountId, tunnel.id, signal) });
  const [draft, setDraft] = useState<IngressDraft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const loaded = useMemo(() => (config.data ? draftFromConfig(config.data) : null), [config.data]);
  const current = draft ?? loaded;
  const dirty = draft !== null;

  const buildConfig = (next: IngressDraft): TunnelConfigBody => ({
    ...config.data!.config,
    ingress: [...next.rules.map(fromDraft), fromDraft(next.catchAll)],
  });
  const save = useMutation({
    mutationFn: (next: IngressDraft) => {
      const body = buildConfig(next);
      // Never send a masked value back: it would replace the real secret with the marker.
      if (findRedactedPaths(body).length) throw new Error('redacted');
      return networkApi.updateTunnelConfig(accountId, tunnel.id, body);
    },
    onSuccess: (result) => {
      setConfirming(false);
      setDraft(null);
      queryClient.setQueryData(configKey, result.after);
      setNotice(t('tunnelConfigSaved', { version: result.after.version ?? '?', audit: result.preWriteAuditId }));
    },
  });

  if (config.isPending) return <Panel title={t('ingressRules')}><Loading /></Panel>;
  if (config.isError) return <Panel title={t('ingressRules')}><PanelError error={config.error} retry={() => void config.refetch()} /></Panel>;
  if (!current) return null;

  const update = (next: Partial<IngressDraft>) => {
    setNotice('');
    setDraft({ ...current, ...next });
  };
  const setRule = (index: number, patch: Partial<RuleDraft>) =>
    update({ rules: current.rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)) });
  const move = (index: number, delta: number) => {
    const rules = [...current.rules];
    const [rule] = rules.splice(index, 1);
    rules.splice(index + delta, 0, rule!);
    update({ rules });
  };
  const all = [...current.rules, current.catchAll];
  const redactedPaths = findRedactedPaths(buildConfig(current));
  const redacted = redactedPaths.length > 0;
  const missingService = all.some((rule) => !rule.service.trim());
  const missingHost = current.rules.some((rule) => !rule.hostname.trim() && !rule.path.trim());
  const remoteManaged = tunnel.remoteConfig !== false;
  const editable = canWrite && remoteManaged;

  return <Panel title={t('ingressRules')}
    description={t('ingressDescription', { version: config.data?.version ?? '—', source: config.data?.source ?? '—' })}
    actions={editable && <>
      <Button size="sm" disabled={!dirty || save.isPending} onClick={() => { setDraft(null); save.reset(); }}>{t('discardChanges')}</Button>
      <Button size="sm" variant="primary" icon={FloppyDiskIcon} disabled={!dirty || redacted || missingService || missingHost}
        onClick={() => { save.reset(); setConfirming(true); }}>{t('saveConfig')}</Button>
    </>}>
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      {!remoteManaged && <Banner variant="alert" size="sm" description={t('tunnelLocallyManaged')} />}
      {!canWrite && remoteManaged && <Banner variant="default" size="sm" description={t('tunnelReadOnly')} />}
      {redacted && <Banner variant="alert" size="sm" description={<span className="flex items-start gap-1.5">
        <WarningIcon className="mt-0.5 shrink-0" aria-hidden />
        <span>
          {t('tunnelRedactedWarning', { marker: URL_CREDENTIALS_REDACTED })}
          <span className="mt-1 block font-mono text-xs break-all">{redactedPaths.join(', ')}</span>
        </span>
      </span>} />}
      {current.addedCatchAll && <Banner variant="alert" size="sm" description={t('catchAllAdded')} />}
      <SuccessNote>{notice}</SuccessNote>
    </div>
    <div className="overflow-x-auto">
      <table className="data-table w-full text-sm">
        <thead><tr>
          <th className="w-10">#</th><th>{t('hostname')}</th><th>{t('path')}</th><th>{t('service')}</th>
          {editable && <th className="w-32 text-right">{t('actions')}</th>}
        </tr></thead>
        <tbody>
          {current.rules.map((rule, index) => <tr key={rule.uid}>
            <td className="text-kumo-subtle">{index + 1}</td>
            <td><input className="code-input w-full min-w-40" aria-label={t('hostname')} placeholder="app.example.com" value={rule.hostname}
              disabled={!editable} maxLength={253} onChange={(event) => setRule(index, { hostname: event.target.value })} /></td>
            <td><input className="code-input w-full min-w-24" aria-label={t('path')} placeholder="^/api" value={rule.path}
              disabled={!editable} maxLength={1024} onChange={(event) => setRule(index, { path: event.target.value })} /></td>
            <td><input className="code-input w-full min-w-56" aria-label={t('service')} placeholder="http://localhost:8080" value={rule.service}
              disabled={!editable} maxLength={2048} onChange={(event) => setRule(index, { service: event.target.value })} />
              {Object.keys(rule.extra).length > 0 && <Badge className="mt-1" variant="secondary">{t('extraOptions', { keys: Object.keys(rule.extra).join(', ') })}</Badge>}
            </td>
            {editable && <td><div className="flex justify-end gap-1">
              <Button size="sm" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={t('moveUp')} disabled={index === 0} onClick={() => move(index, -1)} />
              <Button size="sm" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={t('moveDown')}
                disabled={index === current.rules.length - 1} onClick={() => move(index, 1)} />
              <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('remove')}
                onClick={() => update({ rules: current.rules.filter((_, i) => i !== index) })} />
            </div></td>}
          </tr>)}
          <tr className="bg-kumo-tint">
            <td className="text-kumo-subtle">{current.rules.length + 1}</td>
            <td colSpan={2}><Badge variant="info">{t('catchAllRule')}</Badge>
              <span className="ml-2 text-xs text-kumo-subtle">{t('catchAllHint')}</span></td>
            <td><input className="code-input w-full min-w-56" aria-label={t('catchAllService')} value={current.catchAll.service}
              disabled={!editable} maxLength={2048} placeholder="http_status:404"
              onChange={(event) => update({ catchAll: { ...current.catchAll, service: event.target.value } })} /></td>
            {editable && <td />}
          </tr>
        </tbody>
      </table>
    </div>
    {editable && <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line p-3 sm:px-4">
      <Button size="sm" icon={PlusIcon} onClick={() => update({
        rules: [...current.rules, { uid: nextUid++, hostname: '', path: '', service: '', extra: {} }],
      })}>{t('addHostnameRule')}</Button>
      {(missingService || missingHost) && <span className="text-xs text-kumo-danger">{t('ingressIncomplete')}</span>}
    </div>}
    {save.error != null && !confirming && <div className="grid gap-2 p-3 sm:px-4"><ErrorNotice error={save.error} /><IssueList error={save.error} /></div>}
    {confirming && <Confirm title={t('saveTunnelConfigTitle', { name: tunnel.name })}
      description={t('saveTunnelConfigPrompt', {
        count: all.length,
        rules: all.map((rule) => `${rule.hostname.trim() || '*'}${rule.path.trim()} → ${rule.service.trim()}`).join('\n'),
      })}
      action={t('saveConfig')} busy={save.isPending} error={save.error}
      onClose={() => setConfirming(false)} onConfirm={() => save.mutate(current)} />}
  </Panel>;
}

function TunnelsPanel({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const [selected, setSelected] = useState<string | null>(null);
  const tunnels = useQuery({ queryKey: ['network', accountId, 'tunnels'], queryFn: ({ signal }) => networkApi.tunnels(accountId, signal) });
  const list = tunnels.data?.tunnels ?? [];
  const tunnel = list.find((item) => item.id === selected);
  return <>
    <Panel title={t('cfTunnels')} description={t('tunnelsDescription')}
      actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={tunnels.isFetching} onClick={() => void tunnels.refetch()}>{t('refresh')}</Button>}>
      {tunnels.isPending ? <Loading /> : tunnels.isError ? <PanelError error={tunnels.error} retry={() => void tunnels.refetch()} />
        : <DataTable title={t('cfTunnels')} headers={[t('name'), t('status'), t('connections'), t('tunnelType'), t('configSource'), t('created')]}
          empty={list.length ? undefined : t('noTunnels')}>
          {list.map((item) => {
            const colos = [...new Set(item.connections.map((conn) => conn.coloName).filter(Boolean))];
            return <Table.Row key={item.id} className={item.id === selected ? 'bg-kumo-tint' : undefined}>
              <Table.Cell className="font-medium">
                <button type="button" className="text-left text-kumo-link hover:underline" aria-pressed={item.id === selected}
                  onClick={() => setSelected(item.id === selected ? null : item.id)}>{item.name}</button>
                <div><code className="text-[0.7rem] font-normal text-kumo-subtle">{item.id}</code></div>
              </Table.Cell>
              <Table.Cell><ToneBadge value={item.status} /></Table.Cell>
              <Table.Cell>
                <span className="font-medium">{item.connections.length}</span>
                {colos.length > 0 && <span className="ml-1.5 text-xs text-kumo-subtle">{colos.join(', ')}</span>}
              </Table.Cell>
              <Table.Cell>{item.tunType ?? '—'}</Table.Cell>
              <Table.Cell>{item.remoteConfig == null ? '—' : <Badge variant={item.remoteConfig ? 'info' : 'secondary'}>
                {t(item.remoteConfig ? 'remoteManaged' : 'locallyManaged')}</Badge>}</Table.Cell>
              <Table.Cell><IsoDate value={item.createdAt} /></Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
    </Panel>
    {tunnel ? <IngressEditor key={tunnel.id} accountId={accountId} tunnel={tunnel} canWrite={canWrite} />
      : list.length > 0 && <p className="text-sm text-kumo-subtle">{t('selectTunnelHint')}</p>}
  </>;
}

// =======================================================================================
// Email Routing
// =======================================================================================

type MatcherKind = 'all' | 'literal';
type ActionKind = 'forward' | 'worker' | 'drop';

function describeMatchers(rule: EmailRule, t: (key: string) => string) {
  return rule.matchers.map((m) => (m.type === 'all' ? t('emailMatchAll') : `${m.field ?? 'to'} = ${m.value ?? ''}`)).join(' & ') || '—';
}

function describeActions(rule: EmailRule, t: (key: string) => string) {
  return rule.actions.map((a) => (a.type === 'drop' ? t('emailActionDrop')
    : `${t('emailAction_' + (a.type ?? 'unknown'))}: ${a.value.join(', ')}`)).join('; ') || '—';
}

/**
 * Whether the single-matcher/single-action editor can represent a rule losslessly. Compound
 * rules (several matchers or actions) and unknown matcher/action types are never opened in it,
 * so saving can never silently drop part of a rule.
 */
export function isSimpleEmailRule(rule: EmailRule) {
  if (rule.matchers.length !== 1 || rule.actions.length !== 1) return false;
  const [matcher] = rule.matchers;
  const [action] = rule.actions;
  const matcherOk = matcher!.type === 'all' || (matcher!.type === 'literal' && (matcher!.field ?? 'to') === 'to');
  const actionOk = action!.type === 'forward' || action!.type === 'drop' || (action!.type === 'worker' && action!.value.length === 1);
  return matcherOk && actionOk;
}

function EmailRuleDialog({ zoneId, rule, onClose, onSaved }: { zoneId: string; rule?: EmailRule; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const firstMatcher = rule?.matchers[0];
  const firstAction = rule?.actions[0];
  const [matcher, setMatcher] = useState<MatcherKind>(firstMatcher?.type === 'all' ? 'all' : 'literal');
  const [action, setAction] = useState<ActionKind>(
    firstAction?.type === 'worker' || firstAction?.type === 'drop' ? firstAction.type : 'forward',
  );
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const complex = Boolean(rule && !isSimpleEmailRule(rule));
  const save = useMutation({
    mutationFn: (form: FormData) => {
      if (complex) throw new Error('compound rule');
      const text = (name: string) => String(form.get(name) ?? '').trim();
      const matchers: EmailMatcher[] = [matcher === 'all' ? { type: 'all' } : { type: 'literal', field: 'to', value: text('to') }];
      const targets = text('target').split(/[\s,;]+/).filter(Boolean);
      const actions: EmailAction[] = [action === 'drop' ? { type: 'drop' }
        : action === 'worker' ? { type: 'worker', value: [targets[0] ?? ''] } : { type: 'forward', value: targets }];
      const priority = text('priority');
      const input: EmailRuleInput = {
        name: text('name') || undefined, enabled, matchers, actions, priority: priority ? Number(priority) : undefined,
      };
      return rule ? networkApi.updateEmailRule(zoneId, rule.id, input) : networkApi.createEmailRule(zoneId, input);
    },
    onSuccess: onSaved,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate(new FormData(event.currentTarget));
  }
  if (complex) {
    return <Modal title={t('editEmailRule')} onClose={onClose}>
      <div className="grid gap-4">
        <Banner variant="alert" size="sm" description={t('emailRuleComplex')} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('close')}</Button>
          <Link to="/openapi" search={{ q: 'email routing rules' }} className="inline-flex items-center text-sm text-kumo-link underline">
            {t('openOpenapiExplorer')}
          </Link>
        </div>
      </div>
    </Modal>;
  }
  return <Modal title={t(rule ? 'editEmailRule' : 'addEmailRule')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('nameOptional')} name="name" maxLength={256} defaultValue={rule?.name ?? ''} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('emailMatcher')} value={matcher} onChange={(event) => setMatcher(event.target.value as MatcherKind)}>
          <option value="literal">{t('emailMatchLiteral')}</option>
          <option value="all">{t('emailMatchAll')}</option>
        </Select>
        {matcher === 'literal' && <Input label={t('emailCustomAddress')} name="to" type="email" required maxLength={320}
          defaultValue={firstMatcher?.type === 'literal' ? firstMatcher.value ?? '' : ''} placeholder="hello@example.com" />}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('emailActionLabel')} value={action} onChange={(event) => setAction(event.target.value as ActionKind)}>
          <option value="forward">{t('emailAction_forward')}</option>
          <option value="worker">{t('emailAction_worker')}</option>
          <option value="drop">{t('emailActionDrop')}</option>
        </Select>
        {action !== 'drop' && <Input label={t(action === 'forward' ? 'emailForwardTo' : 'emailWorkerName')} name="target" required
          maxLength={action === 'forward' ? 8000 : 255}
          defaultValue={firstAction?.type === action ? firstAction.value.join(', ') : ''}
          placeholder={action === 'forward' ? 'me@example.org' : 'email-worker'} />}
      </div>
      {action === 'forward' && <p className="-mt-2 text-xs text-kumo-subtle">{t('emailForwardHint')}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('priorityOptional')} name="priority" type="number" min={0} max={1_000_000} defaultValue={rule?.priority ?? ''} />
        <div className="flex items-end pb-2"><Checkbox label={t('enabled')} checked={enabled} onCheckedChange={(checked) => setEnabled(Boolean(checked))} /></div>
      </div>
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function EmailRoutingPanel({ zone }: { zone: Zone }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'dns:write');
  const key = ['network', 'email', zone.cfZoneId] as const;
  const routing = useQuery({ queryKey: key, queryFn: ({ signal }) => networkApi.emailRouting(zone.cfZoneId, signal) });
  const addresses = useQuery({
    queryKey: ['network', zone.cfAccountId, 'email-addresses'],
    queryFn: ({ signal }) => networkApi.emailAddresses(zone.cfAccountId, signal),
  });
  const [editing, setEditing] = useState<EmailRule | 'new' | null>(null);
  const [deleting, setDeleting] = useState<EmailRule | null>(null);
  const [notice, setNotice] = useState('');
  const remove = useMutation({
    mutationFn: (rule: EmailRule) => networkApi.deleteEmailRule(zone.cfZoneId, rule.id),
    onSuccess: async () => {
      setDeleting(null);
      setNotice(t('emailRuleDeleted'));
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const settings = routing.data?.settings;
  const rules = [...(routing.data?.rules ?? [])].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  const addressList = addresses.data?.addresses ?? [];

  return <>
    <Panel title={t('emailRouting')} description={zone.name}
      actions={<>
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={routing.isFetching} onClick={() => void routing.refetch()}>{t('refresh')}</Button>
        {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('addEmailRule')}</Button>}
      </>}>
      {routing.isPending ? <Loading /> : routing.isError ? <PanelError error={routing.error} retry={() => void routing.refetch()} /> : <>
        <div className="flex flex-wrap items-center gap-3 border-b border-kumo-line p-3 text-sm sm:px-4">
          <span className="font-medium">{t('emailRoutingStatus')}</span>
          {settings?.enabled == null ? '—' : <ToneBadge value={settings.enabled ? 'enabled' : 'disabled'} />}
          {settings?.status && <ToneBadge value={settings.status} />}
          {settings?.modified && <span className="text-xs text-kumo-subtle">{t('modified')}: <IsoDate value={settings.modified} /></span>}
        </div>
        {settings?.enabled === false && <div className="p-3 sm:px-4"><Banner variant="alert" size="sm" description={t('emailRoutingDisabled')} /></div>}
        <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4"><SuccessNote>{notice}</SuccessNote></div>
        <DataTable title={t('emailRules')} headers={[t('name'), t('emailMatcher'), t('emailActionLabel'), t('priority'), t('enabled'), t('actions')]}
          empty={rules.length ? undefined : t('noEmailRules')}>
          {rules.map((rule) => <Table.Row key={rule.id}>
            <Table.Cell className="font-medium">
              {rule.name || <span className="text-kumo-subtle">—</span>}
              {!isSimpleEmailRule(rule) && <span className="ml-2" title={t('emailRuleCompoundHint')}>
                <Badge variant="warning">{t('emailRuleCompound')}</Badge>
              </span>}
            </Table.Cell>
            <Table.Cell><code className="text-xs break-all">{describeMatchers(rule, t)}</code></Table.Cell>
            <Table.Cell className="text-xs break-all">{describeActions(rule, t)}</Table.Cell>
            <Table.Cell>{rule.priority ?? '—'}</Table.Cell>
            <Table.Cell>{rule.enabled == null ? '—' : <ToneBadge value={rule.enabled ? 'enabled' : 'disabled'} />}</Table.Cell>
            <Table.Cell>{canWrite && <div className="flex justify-end gap-1">
              {isSimpleEmailRule(rule)
                ? <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('edit')} onClick={() => setEditing(rule)} />
                : <Link to="/openapi" search={{ q: 'email routing rules' }} title={t('emailRuleCompoundHint')}
                  className="inline-flex items-center gap-1 px-1 text-xs text-kumo-link underline">{t('editInOpenapi')}</Link>}
              <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('delete')} onClick={() => { remove.reset(); setDeleting(rule); }} />
            </div>}</Table.Cell>
          </Table.Row>)}
        </DataTable>
      </>}
    </Panel>
    <Panel title={t('emailDestinations')} description={t('emailDestinationsDescription', { account: zone.accountName ?? zone.cfAccountId })}>
      {addresses.isPending ? <Loading /> : addresses.isError ? <PanelError error={addresses.error} retry={() => void addresses.refetch()} />
        : <DataTable title={t('emailDestinations')} headers={[t('email'), t('verification'), t('created')]}
          empty={addressList.length ? undefined : t('noEmailAddresses')}>
          {addressList.map((address) => <Table.Row key={address.id}>
            <Table.Cell><code className="text-xs">{address.email}</code></Table.Cell>
            <Table.Cell>{address.verified ? <span className="flex flex-wrap items-center gap-1.5"><ToneBadge value="verified" /><IsoDate value={address.verified} /></span>
              : <ToneBadge value="pending" />}</Table.Cell>
            <Table.Cell><IsoDate value={address.created} /></Table.Cell>
          </Table.Row>)}
        </DataTable>}
    </Panel>
    {editing && <EmailRuleDialog zoneId={zone.cfZoneId} rule={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
      onSaved={() => {
        setEditing(null);
        setNotice(t('saved'));
        void queryClient.invalidateQueries({ queryKey: key });
      }} />}
    {deleting && <Confirm title={t('deleteEmailRule')}
      description={t('deleteEmailRulePrompt', { name: deleting.name || describeMatchers(deleting, t), zone: zone.name })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </>;
}

function EmailTab({ zoneId, onZone }: { zoneId: string | undefined; onZone: (zone: Zone) => void }) {
  const zones = useQuery(zonesQuery);
  const active = zones.data?.zones.find((item) => item.cfZoneId === zoneId);
  return <>
    <ZonePicker value={zoneId} onChange={onZone} />
    {active && <EmailRoutingPanel key={active.cfZoneId} zone={active} />}
  </>;
}

export function NetworkPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { account, zone, tab = 'tunnels' } = route.useSearch();
  const accounts = useQuery(accountsQuery);
  const validAccount = Boolean(account && accounts.data?.accounts.some((item) => item.cfAccountId === account));
  const setAccount = useCallback((next: string) => {
    void navigate({ to: '/network', search: { account: next, zone, tab }, replace: true });
  }, [navigate, zone, tab]);
  const setZone = useCallback((next: Zone) => {
    void navigate({ to: '/network', search: { account, zone: next.cfZoneId, tab }, replace: true });
  }, [navigate, account, tab]);
  return <>
    <PageHeading title={t('networkTunnels')} description={t('networkDescription')} />
    <Tabs variant="underline" value={tab}
      onValueChange={(value) => {
        const next = NETWORK_TABS.find((item) => item === value);
        if (next) void navigate({ to: '/network', search: { account, zone, tab: next }, replace: true });
      }}
      tabs={NETWORK_TABS.map((value) => ({ value, label: t('net_' + value) }))} />
    <div role="tabpanel" aria-label={t('net_' + tab)} className="grid gap-4">
      {tab === 'tunnels' ? <>
        <AccountPicker value={account} onChange={setAccount} />
        {validAccount && account ? <TunnelsPanel key={account} accountId={account} /> : accounts.isPending && <Loading />}
      </> : <EmailTab zoneId={zone} onZone={setZone} />}
    </div>
  </>;
}
