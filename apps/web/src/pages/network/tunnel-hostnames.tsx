import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowUpIcon, ArrowsClockwiseIcon, CaretDownIcon, CopyIcon, FloppyDiskIcon, GlobeIcon, PencilSimpleIcon, PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions, Section, SkeletonBlock } from '../../components/layout';
import {
  BadgeSlot, DialogActions, DotBadge, NetTable, Truncated, notifyError, useDnsOutcomeToast,
} from '../../components/network-ui';
import { IssueList } from '../../components/platform-ui';
import { ErrorNotice, Modal, Select } from '../../components/ui';
import { ApiError, queryClient, zonesQuery, type Zone } from '../../lib/api';
import {
  URL_CREDENTIALS_REDACTED, isLocallyManaged, netApi, netKeys, tunnelTarget,
  type HostnameDns, type HostnameRuleInput, type IngressRule, type OriginRequest, type Tunnel, type TunnelConfig,
} from '../../lib/api-network';
import { notify } from '../../lib/toast';

// =======================================================================================
// Service (origin) model
// =======================================================================================

type TargetKind = 'address' | 'path' | 'status' | 'raw' | null;
interface ServiceKind {
  kind: string;
  prefix: string;
  target: TargetKind;
  placeholder?: string;
}

/** cloudflared service schemes (docs: "Ingress rules → Supported protocols"). */
export const SERVICE_KINDS: ServiceKind[] = [
  { kind: 'http', prefix: 'http://', target: 'address', placeholder: 'localhost:8080' },
  { kind: 'https', prefix: 'https://', target: 'address', placeholder: 'localhost:8443' },
  { kind: 'tcp', prefix: 'tcp://', target: 'address', placeholder: 'localhost:5432' },
  { kind: 'ssh', prefix: 'ssh://', target: 'address', placeholder: 'localhost:22' },
  { kind: 'rdp', prefix: 'rdp://', target: 'address', placeholder: 'localhost:3389' },
  { kind: 'smb', prefix: 'smb://', target: 'address', placeholder: 'localhost:445' },
  { kind: 'unix', prefix: 'unix:', target: 'path', placeholder: '/run/app.sock' },
  { kind: 'unix+tls', prefix: 'unix+tls:', target: 'path', placeholder: '/run/app.sock' },
  { kind: 'http_status', prefix: 'http_status:', target: 'status', placeholder: '404' },
  { kind: 'hello_world', prefix: 'hello_world', target: null },
  { kind: 'bastion', prefix: 'bastion', target: null },
  { kind: 'socks5', prefix: 'socks5', target: null },
];
const CUSTOM: ServiceKind = { kind: 'custom', prefix: '', target: 'raw', placeholder: 'http://localhost:8080' };
const kindOf = (kind: string) => SERVICE_KINDS.find((item) => item.kind === kind) ?? CUSTOM;

export function parseService(service: string): { kind: string; target: string } {
  const value = service.trim();
  // Longest prefix first: `unix+tls:` before `unix:`.
  const match = [...SERVICE_KINDS].sort((a, b) => b.prefix.length - a.prefix.length)
    .find((item) => (item.target ? value.toLowerCase().startsWith(item.prefix) : value.toLowerCase() === item.prefix));
  if (!match) return { kind: 'custom', target: value };
  return { kind: match.kind, target: match.target ? value.slice(match.prefix.length) : '' };
}

function buildService(kind: string, target: string): string {
  const spec = kindOf(kind);
  if (spec.target === null) return spec.prefix;
  if (spec.target === 'raw') return target.trim();
  // Accept a pasted full URL in the address field.
  const plain = spec.target === 'address' ? target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '') : target.trim();
  return spec.prefix + plain;
}

function serviceIssue(kind: string, target: string): string | null {
  const spec = kindOf(kind);
  const value = target.trim();
  if (spec.target === null) return null;
  if (!value) return 'net_errServiceRequired';
  if (/\s/.test(value)) return 'net_errNoSpaces';
  if (spec.target === 'status' && !/^[1-5]\d\d$/.test(value)) return 'net_errStatus';
  if (spec.target === 'path' && !value.startsWith('/')) return 'net_errSocketPath';
  return null;
}

// =======================================================================================
// Origin request settings
// =======================================================================================

interface OriginDraft {
  noTLSVerify: boolean;
  originServerName: string;
  matchSNItoHost: boolean;
  http2Origin: boolean;
  caPool: string;
  httpHostHeader: string;
  disableChunkedEncoding: boolean;
  connectTimeout: string;
  tlsTimeout: string;
  tcpKeepAlive: string;
  keepAliveTimeout: string;
  keepAliveConnections: string;
  noHappyEyeballs: boolean;
  proxyType: string;
  accessEnabled: boolean;
  accessTeam: string;
  accessAud: string;
  accessRequired: boolean;
  /** Options without a form field, carried through unchanged. */
  extra: Record<string, unknown>;
}

const KNOWN_ORIGIN_KEYS = [
  'noTLSVerify', 'originServerName', 'matchSNItoHost', 'http2Origin', 'caPool', 'httpHostHeader', 'disableChunkedEncoding',
  'connectTimeout', 'tlsTimeout', 'tcpKeepAlive', 'keepAliveTimeout', 'keepAliveConnections', 'noHappyEyeballs', 'proxyType', 'access',
];

function originDraft(origin: OriginRequest | undefined): OriginDraft {
  const o = origin ?? {};
  const num = (value: unknown) => (typeof value === 'number' ? String(value) : '');
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const extra = Object.fromEntries(Object.entries(o).filter(([key]) => !KNOWN_ORIGIN_KEYS.includes(key)));
  return {
    noTLSVerify: o.noTLSVerify === true,
    originServerName: text(o.originServerName),
    matchSNItoHost: o.matchSNItoHost === true,
    http2Origin: o.http2Origin === true,
    caPool: text(o.caPool),
    httpHostHeader: text(o.httpHostHeader),
    disableChunkedEncoding: o.disableChunkedEncoding === true,
    connectTimeout: num(o.connectTimeout),
    tlsTimeout: num(o.tlsTimeout),
    tcpKeepAlive: num(o.tcpKeepAlive),
    keepAliveTimeout: num(o.keepAliveTimeout),
    keepAliveConnections: num(o.keepAliveConnections),
    noHappyEyeballs: o.noHappyEyeballs === true,
    proxyType: text(o.proxyType),
    accessEnabled: Boolean(o.access),
    accessTeam: text(o.access?.teamName),
    accessAud: Array.isArray(o.access?.audTag) ? o.access!.audTag.join(', ') : '',
    accessRequired: o.access?.required === true,
    extra,
  };
}

const NUMBER_FIELDS = ['connectTimeout', 'tlsTimeout', 'tcpKeepAlive', 'keepAliveTimeout', 'keepAliveConnections'] as const;

function originFromDraft(draft: OriginDraft, previousAccess: OriginRequest['access']): OriginRequest | undefined {
  const out: OriginRequest = { ...draft.extra };
  if (draft.noTLSVerify) out.noTLSVerify = true;
  if (draft.originServerName.trim()) out.originServerName = draft.originServerName.trim();
  if (draft.matchSNItoHost) out.matchSNItoHost = true;
  if (draft.http2Origin) out.http2Origin = true;
  if (draft.caPool.trim()) out.caPool = draft.caPool.trim();
  if (draft.httpHostHeader.trim()) out.httpHostHeader = draft.httpHostHeader.trim();
  if (draft.disableChunkedEncoding) out.disableChunkedEncoding = true;
  for (const key of NUMBER_FIELDS) if (draft[key].trim()) out[key] = Number(draft[key]);
  if (draft.noHappyEyeballs) out.noHappyEyeballs = true;
  if (draft.proxyType) out.proxyType = draft.proxyType;
  if (draft.accessEnabled) {
    out.access = {
      ...(previousAccess ?? {}),
      teamName: draft.accessTeam.trim(),
      audTag: draft.accessAud.split(/[\s,]+/).filter(Boolean),
      required: draft.accessRequired,
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function originIssues(draft: OriginDraft): Partial<Record<keyof OriginDraft, string>> {
  const issues: Partial<Record<keyof OriginDraft, string>> = {};
  for (const key of NUMBER_FIELDS) {
    const value = draft[key].trim();
    if (value && (!/^\d+$/.test(value) || Number(value) > 86_400)) issues[key] = 'net_errSeconds';
  }
  if (draft.accessEnabled && !draft.accessTeam.trim()) issues.accessTeam = 'net_errRequired';
  if (draft.accessEnabled && !draft.accessAud.trim()) issues.accessAud = 'net_errRequired';
  return issues;
}

/** Short labels for the table's "Origin settings" column. */
function originSummary(origin: OriginRequest | undefined, t: (key: string, options?: Record<string, unknown>) => string): string[] {
  if (!origin) return [];
  const parts: string[] = [];
  if (origin.noTLSVerify) parts.push(t('net_osNoTlsVerify'));
  if (origin.originServerName) parts.push(t('net_osSni', { value: origin.originServerName }));
  if (origin.httpHostHeader) parts.push(t('net_osHost', { value: origin.httpHostHeader }));
  if (origin.http2Origin) parts.push('HTTP/2');
  if (origin.matchSNItoHost) parts.push(t('net_osMatchSni'));
  if (origin.disableChunkedEncoding) parts.push(t('net_osNoChunked'));
  if (typeof origin.connectTimeout === 'number') parts.push(t('net_osConnect', { value: origin.connectTimeout }));
  if (origin.access) parts.push(t('net_osAccess'));
  if (origin.caPool) parts.push(t('net_osCaPool'));
  const others = Object.keys(origin).filter((key) => ![
    'noTLSVerify', 'originServerName', 'httpHostHeader', 'http2Origin', 'matchSNItoHost', 'disableChunkedEncoding', 'connectTimeout', 'access', 'caPool',
  ].includes(key) && origin[key] !== undefined && origin[key] !== false);
  if (others.length) parts.push(t('net_osOthers', { count: others.length }));
  return parts;
}

// =======================================================================================
// Zones / hostnames
// =======================================================================================

function useAccountZones(accountId: string) {
  const zones = useQuery(zonesQuery);
  const list = useMemo(() => (zones.data?.zones ?? [])
    .filter((zone) => zone.cfAccountId === accountId)
    .sort((a, b) => a.name.localeCompare(b.name)), [zones.data, accountId]);
  return { zones, list };
}

/** Longest zone suffix of a hostname → zone + subdomain (`''` for the apex). */
export function splitHostname(hostname: string, zones: Zone[]): { zone: Zone; sub: string } | null {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const zone = [...zones].sort((a, b) => b.name.length - a.name.length)
    .find((item) => host === item.name.toLowerCase() || host.endsWith('.' + item.name.toLowerCase()));
  if (!zone) return null;
  return { zone, sub: host === zone.name.toLowerCase() ? '' : host.slice(0, -(zone.name.length + 1)) };
}

const SUBDOMAIN_RE = /^(\*|\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const HOSTNAME_RE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

const dnsVariants = { routed: 'success', unproxied: 'warning', elsewhere: 'warning', missing: 'error', no_zone: 'neutral' } as const;

function DnsBadge({ entry, loading }: { entry: HostnameDns | undefined; loading: boolean }) {
  const { t } = useTranslation();
  if (loading) return <span className="fh-skeleton inline-block h-4 w-20" />;
  if (!entry) return <span className="text-kumo-subtle">—</span>;
  return <span title={entry.content ?? undefined}>
    <DotBadge variant={dnsVariants[entry.status]}>{t(`net_dns_${entry.status}`)}</DotBadge>
  </span>;
}

// =======================================================================================
// Public hostnames tab
// =======================================================================================

type Dialog =
  | { kind: 'add' }
  | { kind: 'edit'; index: number; rule: IngressRule }
  | { kind: 'delete'; index: number; rule: IngressRule }
  | { kind: 'catch-all'; rule: IngressRule };

function isCatchAll(rule: IngressRule) {
  const host = rule.hostname?.trim() ?? '';
  return (host === '' || host === '*') && !rule.path;
}

export function PublicHostnamesTab({ accountId, tunnel, canWrite }: { accountId: string; tunnel: Tunnel; canWrite: boolean }) {
  const { t } = useTranslation();
  const config = useQuery({ queryKey: netKeys.config(accountId, tunnel.id), queryFn: ({ signal }) => netApi.tunnelConfig(accountId, tunnel.id, signal) });
  const dns = useQuery({
    queryKey: netKeys.hostnameDns(accountId, tunnel.id),
    queryFn: ({ signal }) => netApi.hostnameDns(accountId, tunnel.id, signal),
    enabled: config.isSuccess,
  });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const ingress = config.data?.config.ingress ?? [];
  const last = ingress[ingress.length - 1];
  const catchAll = last && isCatchAll(last) ? last : null;
  const rules = catchAll ? ingress.slice(0, -1) : ingress;
  const remote = !isLocallyManaged(tunnel);
  const editable = canWrite && remote;
  const dnsByHost = new Map((dns.data?.routes ?? []).map((entry) => [entry.hostname, entry]));

  const move = useMutation({
    mutationFn: ({ index, to }: { index: number; to: number }) =>
      netApi.moveHostname(accountId, tunnel.id, index, to, config.data?.version ?? undefined),
    onSuccess: (result) => {
      queryClient.setQueryData(netKeys.config(accountId, tunnel.id), result.config);
      notify.success(t('net_hostnameMoved'));
    },
    onError: (error) => {
      notifyError(t('net_hostnameMoveFailed'), error);
      void config.refetch();
    },
  });

  const columns = [
    { header: '#', width: '3rem' },
    { header: t('net_hostname'), width: '26%' },
    { header: t('net_path'), width: '11%' },
    { header: t('net_service'), width: '24%' },
    { header: t('net_originSettings'), width: '20%' },
    { header: t('net_dnsRoute'), width: '8.5rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={t('net_publicHostnames')} description={t('net_publicHostnamesDescription')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={config.isFetching || dns.isFetching}
        onClick={() => { void config.refetch(); void dns.refetch(); }}>{t('refresh')}</Button>
      {editable && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!config.isSuccess}
        onClick={() => setDialog({ kind: 'add' })}>{t('net_addHostname')}</Button>}
    </>}>
    {!remote && <div className="px-4 pt-3"><Banner variant="alert" size="sm" description={t('net_locallyManagedHint')} /></div>}
    {config.isError ? <PanelError error={config.error} retry={() => void config.refetch()} />
      : <NetTable label={t('net_publicHostnames')} columns={columns} loading={config.isPending}
        empty={!rules.length && !catchAll ? <EmptyState compact icon={GlobeIcon} title={t('net_noHostnames')} description={t('net_noHostnamesHint')}
          action={editable && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('net_addHostname')}</Button>} /> : undefined}>
        {rules.map((rule, index) => {
          const summary = originSummary(rule.originRequest, t);
          const host = (rule.hostname ?? '').toLowerCase();
          return <Table.Row key={`${index}-${host}-${rule.path ?? ''}`}>
            <Table.Cell className="tabular text-kumo-subtle">{index + 1}</Table.Cell>
            <Table.Cell><Truncated text={rule.hostname} className="font-medium" /></Table.Cell>
            <Table.Cell><Truncated text={rule.path} mono /></Table.Cell>
            <Table.Cell><Truncated text={rule.service} mono /></Table.Cell>
            <Table.Cell>{summary.length ? <Truncated text={summary.join(' · ')} className="text-xs" />
              : <span className="text-xs text-kumo-subtle">{t('net_osDefault')}</span>}</Table.Cell>
            <Table.Cell><DnsBadge entry={dnsByHost.get(host)} loading={dns.isPending && config.isSuccess} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('net_hostnameActions', { hostname: rule.hostname ?? '' })} actions={[
                editable && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', index, rule }) },
                editable && { label: t('net_moveUp'), icon: ArrowUpIcon, disabled: index === 0 || move.isPending, onSelect: () => move.mutate({ index, to: index - 1 }) },
                editable && { label: t('net_moveDown'), icon: ArrowDownIcon, disabled: index === rules.length - 1 || move.isPending, onSelect: () => move.mutate({ index, to: index + 1 }) },
                { label: t('net_copyUrl'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(`https://${rule.hostname ?? ''}${rule.path ?? ''}`) },
                editable && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDialog({ kind: 'delete', index, rule }) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
        {(catchAll || rules.length > 0) && <Table.Row className="bg-kumo-tint/40">
          <Table.Cell className="text-kumo-subtle">*</Table.Cell>
          <Table.Cell colSpan={2}>
            <span className="flex min-w-0 items-center gap-2">
              <Badge variant="secondary">{t('net_catchAll')}</Badge>
              <span className="truncate text-xs text-kumo-subtle" title={t('net_catchAllHint')}>{t('net_catchAllHint')}</span>
            </span>
          </Table.Cell>
          <Table.Cell><Truncated text={catchAll?.service ?? 'http_status:404'} mono /></Table.Cell>
          <Table.Cell><span className="text-xs text-kumo-subtle">{t('net_osDefault')}</span></Table.Cell>
          <Table.Cell><span className="text-kumo-subtle">—</span></Table.Cell>
          <Table.Cell className="text-right">
            <RowActions label={t('net_catchAll')} actions={[
              editable && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'catch-all', rule: catchAll ?? { service: 'http_status:404' } }) },
            ]} />
          </Table.Cell>
        </Table.Row>}
      </NetTable>}
    {config.isSuccess && <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
      {t('net_hostnameFooter', { target: tunnelTarget(tunnel.id), version: config.data.version ?? '—' })}
    </p>}

    {dialog?.kind === 'add' && config.data && <HostnameDialog accountId={accountId} tunnel={tunnel} config={config.data}
      onClose={() => setDialog(null)} />}
    {dialog?.kind === 'edit' && config.data && <HostnameDialog accountId={accountId} tunnel={tunnel} config={config.data}
      index={dialog.index} rule={dialog.rule} dns={dnsByHost.get((dialog.rule.hostname ?? '').toLowerCase())} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'delete' && config.data && <DeleteHostnameDialog accountId={accountId} tunnel={tunnel} config={config.data}
      index={dialog.index} rule={dialog.rule} dns={dnsByHost.get((dialog.rule.hostname ?? '').toLowerCase())} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'catch-all' && config.data && <CatchAllDialog accountId={accountId} tunnel={tunnel} config={config.data}
      rule={dialog.rule} onClose={() => setDialog(null)} />}
  </Panel>;
}

/** Applies a mutation result: new config in the cache, DNS state refreshed. */
function applyConfig(accountId: string, tunnelId: string, config: TunnelConfig) {
  queryClient.setQueryData(netKeys.config(accountId, tunnelId), config);
  void queryClient.invalidateQueries({ queryKey: netKeys.hostnameDns(accountId, tunnelId) });
}

/** A stale-version error: reload the configuration so the next attempt uses the current one. */
function onConfigError(accountId: string, tunnelId: string, error: unknown) {
  if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: netKeys.config(accountId, tunnelId) });
}

// =======================================================================================
// Service fields (shared by the hostname and catch-all dialogs)
// =======================================================================================

function ServiceFields({ kind, target, onKind, onTarget, error, kinds = SERVICE_KINDS }: {
  kind: string;
  target: string;
  onKind: (kind: string) => void;
  onTarget: (target: string) => void;
  error: string | null;
  kinds?: ServiceKind[];
}) {
  const { t } = useTranslation();
  const spec = kindOf(kind);
  const options = [...kinds, ...(kind === 'custom' ? [CUSTOM] : [])].map((item) => ({
    value: item.kind,
    label: <span className="flex flex-col">
      <span>{t(`net_svc_${item.kind.replace('+', '_')}`)}</span>
      <span className="text-xs text-kumo-subtle">{t(`net_svcHint_${item.kind.replace('+', '_')}`)}</span>
    </span>,
  }));
  const redacted = target.includes(URL_CREDENTIALS_REDACTED);
  return <div className="grid gap-4 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
    <Select label={t('net_serviceType')} value={kind} onChange={onKind} options={options} />
    {spec.target
      ? <Input label={t(spec.target === 'status' ? 'net_statusCode' : spec.target === 'path' ? 'net_socketPath' : 'net_serviceUrl')}
        className="font-mono" value={target} placeholder={spec.placeholder} spellCheck={false} autoComplete="off"
        inputMode={spec.target === 'status' ? 'numeric' : undefined}
        description={redacted ? t('net_redactedServiceHint') : spec.target === 'address' ? <span>{t('net_serviceUrlHint')} <code className="fh-mono">{buildService(kind, target || spec.placeholder || '')}</code></span> : undefined}
        error={error ? t(error) : undefined} onChange={(event) => onTarget(event.target.value)} />
      : <div className="flex items-end pb-2 text-sm text-kumo-subtle">{t(`net_svcHint_${spec.kind}`)}</div>}
  </div>;
}

// =======================================================================================
// Add / edit dialog
// =======================================================================================

interface HostnameDialogProps {
  accountId: string;
  tunnel: Tunnel;
  config: TunnelConfig;
  index?: number;
  rule?: IngressRule;
  dns?: HostnameDns;
  onClose: () => void;
}

/** Waits for the account's zones so the form starts with the right zone / subdomain split. */
function HostnameDialog(props: HostnameDialogProps) {
  const { t } = useTranslation();
  const { zones, list } = useAccountZones(props.accountId);
  if (zones.isPending) {
    return <Modal size="xl" title={props.rule ? t('net_editHostnameTitle', { hostname: props.rule.hostname ?? '' }) : t('net_addHostnameTitle')}
      onClose={props.onClose}>
      <SkeletonBlock className="h-80 rounded-lg" />
    </Modal>;
  }
  return <HostnameForm {...props} zoneList={list} />;
}

function HostnameForm({ accountId, tunnel, config, index, rule, dns, zoneList, onClose }: HostnameDialogProps & { zoneList: Zone[] }) {
  const { t } = useTranslation();
  const dnsToast = useDnsOutcomeToast();
  const editing = rule !== undefined && index !== undefined;
  const split = rule?.hostname ? splitHostname(rule.hostname, zoneList) : null;
  const initialService = parseService(rule?.service ?? 'http://');
  const [modeChoice, setMode] = useState<'zone' | 'custom'>((editing && rule?.hostname && !split) || !zoneList.length ? 'custom' : 'zone');
  const mode = zoneList.length ? modeChoice : 'custom';
  const [sub, setSub] = useState(split?.sub ?? '');
  const [zoneId, setZoneId] = useState(split?.zone.cfZoneId ?? '');
  const [custom, setCustom] = useState(rule?.hostname ?? '');
  const [path, setPath] = useState(rule?.path ?? '');
  const [kind, setKind] = useState(rule ? initialService.kind : 'http');
  const [target, setTarget] = useState(rule ? initialService.target : '');
  const [origin, setOrigin] = useState(() => originDraft(rule?.originRequest));
  /** `null` until the user touches the checkbox: then the default follows the hostname. */
  const [dnsChoice, setDnsWanted] = useState<boolean | null>(null);
  const [removeOld, setRemoveOld] = useState(true);
  const [touched, setTouched] = useState(false);
  // Top-level rule fields without a form control are sent back unchanged.
  const ruleExtra = useMemo(() => {
    const { hostname: _h, path: _p, service: _s, originRequest: _o, ...rest } = rule ?? { service: '' };
    return rest;
  }, [rule]);

  const zone = zoneList.find((item) => item.cfZoneId === (zoneId || zoneList[0]?.cfZoneId));
  const hostname = (mode === 'zone' ? (sub.trim() ? `${sub.trim()}.${zone?.name ?? ''}` : zone?.name ?? '') : custom.trim()).toLowerCase();
  const hostIssue = mode === 'zone'
    ? (!zone ? 'net_errZone' : sub.trim() && !SUBDOMAIN_RE.test(sub.trim()) ? 'net_errSubdomain' : null)
    : (!HOSTNAME_RE.test(custom.trim()) ? 'net_errHostname' : null);
  const svcIssue = serviceIssue(kind, target);
  const oIssues = originIssues(origin);
  const invalid = Boolean(hostIssue || svcIssue || Object.keys(oIssues).length);
  const originalHost = (rule?.hostname ?? '').toLowerCase();
  const hostChanged = editing && hostname !== originalHost;
  const oldSplit = editing ? split : null;
  // Zone that holds the CNAME: the picked zone, or the zone a typed hostname falls in.
  const dnsZone = mode === 'zone' ? zone : HOSTNAME_RE.test(custom.trim()) ? splitHostname(custom.trim(), zoneList)?.zone : undefined;
  const showDns = Boolean(dnsZone);
  const dnsWanted = dnsChoice ?? (!editing || hostChanged || dns?.status !== 'routed');
  const advancedSet = Object.keys(rule?.originRequest ?? {}).length > 0;
  const setO = (patch: Partial<OriginDraft>) => setOrigin((prev) => ({ ...prev, ...patch }));

  const save = useMutation({
    mutationFn: () => {
      const next: HostnameRuleInput = {
        ...ruleExtra,
        hostname,
        service: buildService(kind, target),
        ...(path.trim() ? { path: path.trim() } : {}),
      };
      const originRequest = originFromDraft(origin, rule?.originRequest?.access);
      if (originRequest) next.originRequest = originRequest;
      const dnsTarget = dnsWanted && dnsZone ? { zoneId: dnsZone.cfZoneId } : undefined;
      const version = config.version ?? undefined;
      if (editing) {
        const previousDns = hostChanged && removeOld && oldSplit ? { zoneId: oldSplit.zone.cfZoneId } : undefined;
        return netApi.updateHostname(accountId, tunnel.id, index!, { version, rule: next, dns: dnsTarget, previousDns })
          .then((result) => ({ config: result.config, dns: result.dns }));
      }
      return netApi.addHostname(accountId, tunnel.id, { version, rule: next, dns: dnsTarget })
        .then((result) => ({ config: result.config, dns: result.dns ? [result.dns] : [] }));
    },
    onSuccess: (result) => {
      applyConfig(accountId, tunnel.id, result.config);
      notify.success(t(editing ? 'net_hostnameUpdated' : 'net_hostnameAdded', { hostname }));
      result.dns.forEach(dnsToast);
      onClose();
    },
    onError: (error) => onConfigError(accountId, tunnel.id, error),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTouched(true);
    if (!invalid) save.mutate();
  }

  const zoneOptions = zoneList.map((item) => ({ value: item.cfZoneId, label: item.name }));
  const extraKeys = Object.keys(origin.extra);

  return <Modal size="xl" title={editing ? t('net_editHostnameTitle', { hostname: rule?.hostname ?? '' }) : t('net_addHostnameTitle')}
    description={t('net_hostnameDialogDescription', { name: tunnel.name })} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <Section title={t('net_sectionHostname')} description={t('net_sectionHostnameHint')}
        actions={zoneList.length > 0 && <Button type="button" size="xs" variant="ghost" onClick={() => setMode(mode === 'zone' ? 'custom' : 'zone')}>
          {t(mode === 'zone' ? 'net_useCustomHostname' : 'net_useZonePicker')}</Button>}>
        {mode === 'zone'
          ? <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.8fr)]">
            <Input label={t('net_subdomain')} value={sub} placeholder="app" spellCheck={false} autoComplete="off"
              description={t('net_subdomainHint')} error={touched && hostIssue === 'net_errSubdomain' ? t(hostIssue) : undefined}
              onChange={(event) => setSub(event.target.value)} />
            <Select label={t('net_domain')} value={zone?.cfZoneId ?? ''} onChange={setZoneId} options={zoneOptions}
              placeholder={t('choose')} disabled={!zoneOptions.length} />
            <Input label={t('net_pathOptional')} value={path} placeholder="^/api" className="font-mono" spellCheck={false} autoComplete="off"
              description={t('net_pathHint')} onChange={(event) => setPath(event.target.value)} />
          </div>
          : <div className="grid gap-4 sm:grid-cols-[minmax(0,1.8fr)_minmax(0,0.8fr)]">
            <Input label={t('net_hostname')} value={custom} placeholder="app.example.com" spellCheck={false} autoComplete="off"
              description={t('net_customHostnameHint')} error={touched && hostIssue ? t(hostIssue) : undefined}
              onChange={(event) => setCustom(event.target.value)} />
            <Input label={t('net_pathOptional')} value={path} placeholder="^/api" className="font-mono" spellCheck={false} autoComplete="off"
              description={t('net_pathHint')} onChange={(event) => setPath(event.target.value)} />
          </div>}
        {!zoneList.length && <Banner variant="alert" size="sm" description={t('net_noZonesInAccount')} />}
        <p className="truncate text-sm text-kumo-subtle" title={hostname}>
          {t('net_publicUrl')} <code className="fh-mono text-kumo-default">https://{hostname || '…'}{path.trim()}</code>
        </p>
      </Section>

      <Section title={t('net_sectionService')} description={t('net_sectionServiceHint')}>
        <ServiceFields kind={kind} target={target} onKind={(next) => { setKind(next); if (!kindOf(next).target) setTarget(''); }}
          onTarget={setTarget} error={touched ? svcIssue : null} />
      </Section>

      <Collapsible.Root defaultOpen={advancedSet} className="grid gap-4 rounded-lg border border-kumo-hairline p-4">
        <Collapsible.Trigger className="group flex w-full cursor-pointer items-center justify-between gap-2 text-left">
          <span className="min-w-0">
            <span className="fh-section-title block">{t('net_sectionOrigin')}</span>
            <span className="mt-0.5 block text-xs text-kumo-subtle">{t('net_sectionOriginHint')}</span>
          </span>
          <CaretDownIcon size={14} className="shrink-0 transition-transform group-data-[panel-open]:rotate-180" aria-hidden />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-5">
          <OriginGroup title={t('net_groupTls')}>
            <Switch label={t('net_noTlsVerify')} checked={origin.noTLSVerify} onCheckedChange={(value) => setO({ noTLSVerify: value })} />
            <Switch label={t('net_http2Origin')} checked={origin.http2Origin} onCheckedChange={(value) => setO({ http2Origin: value })} />
            <Switch label={t('net_matchSni')} checked={origin.matchSNItoHost} onCheckedChange={(value) => setO({ matchSNItoHost: value })} />
            <Input label={t('net_originServerName')} description={t('net_originServerNameHint')} value={origin.originServerName}
              spellCheck={false} onChange={(event) => setO({ originServerName: event.target.value })} />
            <Input label={t('net_caPool')} description={t('net_caPoolHint')} value={origin.caPool} className="font-mono"
              spellCheck={false} onChange={(event) => setO({ caPool: event.target.value })} />
          </OriginGroup>
          <OriginGroup title={t('net_groupHttp')}>
            <Input label={t('net_httpHostHeader')} description={t('net_httpHostHeaderHint')} value={origin.httpHostHeader}
              spellCheck={false} onChange={(event) => setO({ httpHostHeader: event.target.value })} />
            <Switch label={t('net_disableChunked')} checked={origin.disableChunkedEncoding}
              onCheckedChange={(value) => setO({ disableChunkedEncoding: value })} />
          </OriginGroup>
          <OriginGroup title={t('net_groupConnection')}>
            {NUMBER_FIELDS.map((key) => <Input key={key} label={t(`net_${key}`)} inputMode="numeric" value={origin[key]}
              placeholder={t(`net_${key}Default`)} error={touched && oIssues[key] ? t(oIssues[key]!) : undefined}
              onChange={(event) => setO({ [key]: event.target.value } as Partial<OriginDraft>)} />)}
            <Select label={t('net_proxyType')} value={origin.proxyType} onChange={(value) => setO({ proxyType: value })}
              description={t('net_proxyTypeHint')}
              options={[{ value: '', label: t('net_proxyTypeDefault') }, { value: 'socks', label: 'SOCKS5' }]} />
            <Switch label={t('net_noHappyEyeballs')} checked={origin.noHappyEyeballs} onCheckedChange={(value) => setO({ noHappyEyeballs: value })} />
          </OriginGroup>
          <OriginGroup title={t('net_groupAccess')} description={t('net_groupAccessHint')}>
            <Switch label={t('net_accessProtect')} checked={origin.accessEnabled} onCheckedChange={(value) => setO({ accessEnabled: value })} />
            {origin.accessEnabled && <>
              <Switch label={t('net_accessRequired')} checked={origin.accessRequired} onCheckedChange={(value) => setO({ accessRequired: value })} />
              <Input label={t('net_accessTeam')} value={origin.accessTeam} placeholder="my-team" spellCheck={false}
                error={touched && oIssues.accessTeam ? t(oIssues.accessTeam) : undefined} onChange={(event) => setO({ accessTeam: event.target.value })} />
              <Input label={t('net_accessAud')} value={origin.accessAud} className="font-mono" spellCheck={false} description={t('net_accessAudHint')}
                error={touched && oIssues.accessAud ? t(oIssues.accessAud) : undefined} onChange={(event) => setO({ accessAud: event.target.value })} />
            </>}
          </OriginGroup>
          {extraKeys.length > 0 && <p className="text-xs text-kumo-subtle">{t('net_extraOriginKept', { keys: extraKeys.join(', ') })}</p>}
        </Collapsible.Panel>
      </Collapsible.Root>

      <Section title={t('net_sectionDns')} description={t('net_sectionDnsHint', { target: tunnelTarget(tunnel.id) })}>
        <div className="grid gap-2">
          {showDns
            ? <Checkbox checked={dnsWanted} onCheckedChange={(checked) => setDnsWanted(Boolean(checked))}
              label={t('net_dnsCreateLabel', { hostname: hostname || '…', zone: dnsZone?.name ?? '' })} />
            : <p className="text-sm text-kumo-subtle">{t('net_dnsManual', { target: tunnelTarget(tunnel.id) })}</p>}
          {showDns && editing && !hostChanged && dns?.status === 'routed' && <p className="pl-6 text-xs text-kumo-subtle">{t('net_dnsAlreadyRouted')}</p>}
          {hostChanged && oldSplit && <Checkbox checked={removeOld} onCheckedChange={(checked) => setRemoveOld(Boolean(checked))}
            label={t('net_dnsRemoveOldLabel', { hostname: originalHost })} />}
        </div>
      </Section>

      {save.error != null && <div className="grid gap-2"><ErrorNotice error={save.error} /><IssueList error={save.error} /></div>}
      <DialogActions submit={t(editing ? 'save' : 'net_addHostname')} icon={editing ? FloppyDiskIcon : PlusIcon}
        onClose={onClose} busy={save.isPending} disabled={touched && invalid} />
    </form>
  </Modal>;
}

function OriginGroup({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return <fieldset className="grid gap-3">
    <legend className="mb-1 text-xs font-medium text-kumo-subtle uppercase">{title}</legend>
    {description && <p className="-mt-1 text-xs text-kumo-subtle">{description}</p>}
    <div className="grid items-start gap-4 sm:grid-cols-2">{children}</div>
  </fieldset>;
}

// =======================================================================================
// Delete / catch-all dialogs
// =======================================================================================

function DeleteHostnameDialog({ accountId, tunnel, config, index, rule, dns, onClose }: {
  accountId: string;
  tunnel: Tunnel;
  config: TunnelConfig;
  index: number;
  rule: IngressRule;
  dns?: HostnameDns;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dnsToast = useDnsOutcomeToast();
  const host = (rule.hostname ?? '').toLowerCase();
  const ingress = config.config.ingress ?? [];
  const sharedHost = ingress.some((other, i) => i !== index && (other.hostname ?? '').toLowerCase() === host);
  const canRemoveDns = Boolean(dns?.zoneId) && !sharedHost;
  const [removeDns, setRemoveDns] = useState(canRemoveDns && dns?.status === 'routed');
  const remove = useMutation({
    mutationFn: () => netApi.deleteHostname(accountId, tunnel.id, index, {
      version: config.version ?? undefined,
      dnsZoneId: removeDns && dns?.zoneId ? dns.zoneId : undefined,
    }),
    onSuccess: (result) => {
      applyConfig(accountId, tunnel.id, result.config);
      notify.success(t('net_hostnameDeleted', { hostname: rule.hostname ?? '' }));
      dnsToast(result.dns);
      onClose();
    },
    onError: (error) => onConfigError(accountId, tunnel.id, error),
  });
  return <Modal title={t('net_deleteHostnameTitle')} busy={remove.isPending} onClose={onClose}>
    <div className="grid gap-4">
      <p className="text-sm">{t('net_deleteHostnamePrompt', { hostname: `${rule.hostname ?? ''}${rule.path ?? ''}`, service: rule.service })}</p>
      {canRemoveDns
        ? <Checkbox checked={removeDns} onCheckedChange={(checked) => setRemoveDns(Boolean(checked))}
          label={t('net_dnsDeleteLabel', { hostname: host, zone: dns?.zoneName ?? '' })} />
        : sharedHost && <p className="text-xs text-kumo-subtle">{t('net_dnsSharedHost')}</p>}
      <ErrorNotice error={remove.error} />
      <DialogActions type="button" submit={t('delete')} icon={TrashIcon} variant="destructive" onClose={onClose}
        busy={remove.isPending} onSubmit={() => remove.mutate()} />
    </div>
  </Modal>;
}

const CATCH_ALL_KINDS = SERVICE_KINDS.filter((item) => ['http_status', 'hello_world', 'http', 'https', 'unix', 'unix+tls'].includes(item.kind));

function CatchAllDialog({ accountId, tunnel, config, rule, onClose }: {
  accountId: string;
  tunnel: Tunnel;
  config: TunnelConfig;
  rule: IngressRule;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const initial = parseService(rule.service);
  const [kind, setKind] = useState(initial.kind);
  const [target, setTarget] = useState(initial.target);
  const issue = serviceIssue(kind, target);
  const save = useMutation({
    mutationFn: () => netApi.setCatchAll(accountId, tunnel.id, buildService(kind, target), config.version ?? undefined),
    onSuccess: (result) => {
      applyConfig(accountId, tunnel.id, result.config);
      notify.success(t('net_catchAllSaved'));
      onClose();
    },
    onError: (error) => onConfigError(accountId, tunnel.id, error),
  });
  return <Modal size="xl" title={t('net_editCatchAll')} description={t('net_catchAllDescription')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); if (!issue) save.mutate(); }}>
      <ServiceFields kind={kind} target={target} kinds={CATCH_ALL_KINDS} error={issue}
        onKind={(next) => { setKind(next); if (!kindOf(next).target) setTarget(''); else if (next === 'http_status') setTarget('404'); }}
        onTarget={setTarget} />
      {save.error != null && <div className="grid gap-2"><ErrorNotice error={save.error} /><IssueList error={save.error} /></div>}
      <DialogActions submit={t('save')} icon={FloppyDiskIcon} onClose={onClose} busy={save.isPending} disabled={Boolean(issue)} />
    </form>
  </Modal>;
}
