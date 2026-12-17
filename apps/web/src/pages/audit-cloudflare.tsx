import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  AUDIT_RANGE_MS, AUDIT_RANGES, CF_AUDIT_ACTION_TYPES, CF_AUDIT_EXPORT_LIMIT, CF_AUDIT_RESULTS, type AuditRange,
  type CfAuditActionType, type CfAuditResult,
} from '@flarehub/shared';
import { ArrowSquareOutIcon, ArrowsClockwiseIcon, BuildingsIcon, CaretDownIcon, CaretRightIcon, ClipboardTextIcon, DownloadSimpleIcon, LockSimpleIcon } from '@phosphor-icons/react';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Fragment, type ReactNode, useDeferredValue, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NoAccess, PermissionScope } from '../components/access';
import { DataTable, LoadMore, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, PageHeader, PanelError, SearchField, SkeletonRows, Toolbar } from '../components/layout';
import { DateValue, Select, StatusBadge } from '../components/ui';
import { downloadText, Segmented } from '../components/workbench-ui';
import { rememberAccount, rememberedAccount } from '../lib/account-context';
import { accountsQuery, ApiError, zonesQuery } from '../lib/api';
import { cfAuditApi, cfAuditKeys, type CfAuditEntry, type CfAuditFilters, type CfAuditMatch } from '../lib/api-cf-audit';
import { can } from '../lib/permissions';
import { useSearchState } from '../lib/search-state';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';

/** Search parameters of the Cloudflare view; all are cleared when the tab changes. */
export const CF_AUDIT_SEARCH_KEYS = ['account', 'cfRange', 'cfActor', 'cfType', 'cfResult', 'cfZone', 'cfVia'] as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Accounts whose Cloudflare log the user may read: a role on the account itself or a global one. */
export function useAuditAccounts() {
  const user = usePrincipal();
  const accounts = useQuery(accountsQuery);
  const readable = (accounts.data?.accounts ?? []).filter((account) => can(user, 'asset:read', { accountId: account.cfAccountId }));
  return { accounts, readable };
}

/** Who acted, in words: an email, a token by name, Cloudflare itself, or the actor id. */
function actorName(entry: CfAuditEntry, t: TFunction) {
  if (entry.actor.email) return entry.actor.email;
  if (entry.actor.tokenName) return t('cfa_tokenNamed', { name: entry.actor.tokenName });
  if (entry.actor.type === 'system' || entry.actor.type === 'cloudflare_admin') return t('cfa_cloudflare');
  return entry.actor.id ?? '—';
}

const contextLabel = (entry: CfAuditEntry, t: TFunction) => (entry.actor.context ? t('cfa_ctx_' + entry.actor.context, { defaultValue: entry.actor.context }) : null);

function CompareCell({ entry, credentialName, onOpenMatch }: { entry: CfAuditEntry; credentialName: string; onOpenMatch: (match: CfAuditMatch) => void }) {
  const { t } = useTranslation();
  if (!entry.viaFlareHub) return null;
  return <span className="flex flex-col items-start gap-1">
    <span title={t('cfa_viaFlarehubHint', { name: credentialName })}><Badge variant="blue">{t('cfa_viaFlarehub')}</Badge></span>
    {entry.match
      ? <button type="button" className="inline-flex items-center gap-1 text-xs text-kumo-link hover:underline"
        title={t('cfa_openMatchHint', { summary: entry.match.summary })} onClick={() => onOpenMatch(entry.match!)}>
        {t('cfa_openMatch')}<ArrowSquareOutIcon size={12} aria-hidden />
      </button>
      : entry.action.type !== 'view' && <span className="text-xs text-kumo-subtle" title={t('cfa_noMatchHint')}>{t('cfa_noMatch')}</span>}
  </span>;
}

function EntryDetails({ entry }: { entry: CfAuditEntry }) {
  const { t } = useTranslation();
  const mono = (value: string | null) => value && <code className="font-mono text-xs break-all">{value}</code>;
  const match = entry.match;
  return <div className="bg-kumo-tint px-4 py-3">
    <DetailList items={[
      Boolean(entry.raw.method || entry.raw.uri) && [t('cfa_detailRequest'), mono(`${entry.raw.method ?? ''} ${entry.raw.uri ?? ''}`.trim())],
      entry.raw.statusCode !== null && [t('cfa_detailStatus'), String(entry.raw.statusCode)],
      Boolean(entry.resource.type || entry.resource.id) && [t('cfa_detailResource'), mono([entry.resource.type, entry.resource.id].filter(Boolean).join(' · '))],
      Boolean(entry.actor.id) && [t('cfa_detailActorId'), mono(entry.actor.id)],
      Boolean(entry.actor.ipAddress) && [t('cfa_detailIp'), mono(entry.actor.ipAddress)],
      Boolean(entry.actor.tokenId) && [t('cfa_detailToken'), mono([entry.actor.tokenName, entry.actor.tokenId].filter(Boolean).join(' · '))],
      Boolean(entry.raw.userAgent) && [t('cfa_detailAgent'), <span className="break-all text-xs">{entry.raw.userAgent}</span>],
      Boolean(entry.raw.cfRayId) && [t('cfa_detailRay'), mono(entry.raw.cfRayId)],
      [t('cfa_detailEntryId'), mono(entry.id)],
      match && [t('cfa_detailMatch'), <span className="grid gap-0.5">
        <span><code className="text-xs">{match.action}</code> · {match.summary}</span>
        <span className="text-xs text-kumo-subtle">{t('cfa_matchDelta', { seconds: Math.round(Math.abs(match.deltaMs) / 100) / 10, who: match.actorEmail ?? t('auditSystem') })}</span>
      </span>],
    ]} />
  </div>;
}

function cfError(error: unknown) {
  return error instanceof ApiError && error.details.cfStatus === 403;
}

/**
 * Cloudflare's audit log of one account, beside FlareHub's. The account and the filters live in the URL; the
 * window is anchored when the filters change (or on Refresh) so pages of one listing stay consistent.
 */
export function CloudflareAudit({ tabs, onOpenMatch }: { tabs: ReactNode; onOpenMatch: (match: CfAuditMatch) => void }) {
  const { t } = useTranslation();
  const [search, update] = useSearchState({ account: '', cfRange: '7d', cfActor: '', cfType: '', cfResult: '', cfZone: '', cfVia: '' });
  const { accounts, readable } = useAuditAccounts();
  const zones = useQuery(zonesQuery);
  const has = (id: string | undefined) => Boolean(id && readable.some((account) => account.cfAccountId === id));
  const remembered = rememberedAccount();
  const accountId = has(search.account) ? search.account : has(remembered) ? remembered : readable[0]?.cfAccountId;
  const range: AuditRange = AUDIT_RANGES.find((value) => value === search.cfRange) ?? '7d';
  const actionType = CF_AUDIT_ACTION_TYPES.find((value) => value === search.cfType);
  const result = CF_AUDIT_RESULTS.find((value) => value === search.cfResult);
  const [actorInput, setActorInput] = useState(search.cfActor);
  const actorTyped = useDeferredValue(actorInput.trim().toLowerCase());
  const actorEmail = EMAIL.test(actorTyped) ? actorTyped : '';
  const via = search.cfVia === '1';
  const [anchor, setAnchor] = useState(() => Date.now());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState(false);
  const accountZones = (zones.data?.zones ?? []).filter((zone) => zone.cfAccountId === accountId);
  const zoneName = accountZones.some((zone) => zone.name === search.cfZone) ? search.cfZone : '';

  const filters: CfAuditFilters = useMemo(() => ({
    since: new Date(anchor - AUDIT_RANGE_MS[range]).toISOString(),
    before: new Date(anchor + 60_000).toISOString(),
    ...(actorEmail ? { actorEmail } : {}),
    ...(actionType ? { actionType: actionType as CfAuditActionType } : {}),
    ...(result ? { result: result as CfAuditResult } : {}),
    ...(zoneName ? { zoneName } : {}),
    ...(via ? { via: 'flarehub' as const } : {}),
  }), [anchor, range, actorEmail, actionType, result, zoneName, via]);
  const setFilter = (patch: Record<string, string | undefined>) => {
    setAnchor(Date.now());
    update(patch);
  };

  const log = useInfiniteQuery({
    queryKey: cfAuditKeys.list(accountId ?? '', filters),
    queryFn: ({ pageParam, signal }) => cfAuditApi.list(accountId!, filters, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
    enabled: Boolean(accountId),
    placeholderData: keepPreviousData,
  });
  const entries = log.data?.pages.flatMap((page) => page.entries) ?? [];
  const identity = log.data?.pages[0]?.identity;
  const filtered = Boolean(actorEmail || actionType || result || zoneName || via);

  const toggle = (id: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const exportAs = async (format: 'csv' | 'json') => {
    if (!accountId) return;
    setExporting(true);
    try {
      const content = await cfAuditApi.export(accountId, filters, format);
      downloadText(`cloudflare-audit-${new Date().toISOString().slice(0, 10)}.${format}`, content, format === 'csv' ? 'text/csv' : 'application/json');
      const count = format === 'json' ? (JSON.parse(content) as { entries: unknown[] }).entries.length : content.trim().split(/\r?\n/).length - 1;
      if (count >= CF_AUDIT_EXPORT_LIMIT) notify.info(t('cfa_exportTruncated', { count }));
      else notify.success(t('cfa_exported', { count }));
    } catch (error) {
      notify.error(t('au_exportFailed'), error instanceof Error ? error.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  const header = <PageHeader title={t('audit')} description={t('cfa_description')} actions={accountId && <DropdownMenu>
    <DropdownMenu.Trigger render={(props) => <Button {...props} icon={DownloadSimpleIcon} loading={exporting}
      disabled={!entries.length}>{t('au_export')}<CaretDownIcon size={12} aria-hidden /></Button>} />
    <DropdownMenu.Content align="end">
      <DropdownMenu.Group>
        <DropdownMenu.Label>{t('cfa_exportHint', { count: CF_AUDIT_EXPORT_LIMIT })}</DropdownMenu.Label>
        <DropdownMenu.Item onClick={() => void exportAs('csv')}>CSV</DropdownMenu.Item>
        <DropdownMenu.Item onClick={() => void exportAs('json')}>JSON</DropdownMenu.Item>
      </DropdownMenu.Group>
    </DropdownMenu.Content>
  </DropdownMenu>} />;

  if (accounts.isPending) return <>{header}{tabs}<SkeletonRows rows={8} columns={6} /></>;
  if (accounts.isError) return <>{header}{tabs}<PanelError error={accounts.error} retry={() => void accounts.refetch()} /></>;
  if (!accountId) {
    return <>{header}{tabs}{accounts.data.accounts.length
      ? <PermissionScope accountId={accounts.data.accounts[0]?.cfAccountId}><NoAccess needs="asset:read" note={t('cfa_noAccountAccess')} /></PermissionScope>
      : <div className="panel"><EmptyState icon={BuildingsIcon} title={t('noAccounts')} description={t('noAccountsHint')} /></div>}</>;
  }

  return <>
    {header}
    {tabs}
    <section className="panel overflow-clip">
      <Toolbar end={<Button size="sm" variant="ghost" icon={ArrowsClockwiseIcon} loading={log.isFetching && !log.isFetchingNextPage}
        onClick={() => setAnchor(Date.now())}>{t('cfa_refresh')}</Button>}>
        <Select aria-label={t('cfa_account')} size="sm" className="w-full sm:w-52" value={accountId}
          options={readable.map((account) => ({ value: account.cfAccountId, label: account.name }))}
          onChange={(value) => { rememberAccount(value); setFilter({ account: value, cfZone: undefined }); }} />
        <Segmented label={t('au_range')} value={range} onChange={(value) => setFilter({ cfRange: value })}
          options={AUDIT_RANGES.map((value) => ({ value, label: t(`au_range_${value}`) }))} />
        <div className="grid w-full gap-0.5 sm:w-60">
          <SearchField value={actorInput} placeholder={t('cfa_actorFilter')} className="w-full" onChange={(value) => {
            setActorInput(value);
            const email = value.trim().toLowerCase();
            if (!email || EMAIL.test(email)) setFilter({ cfActor: email || undefined });
          }} />
          {actorTyped && !actorEmail && <span className="text-xs text-kumo-subtle">{t('cfa_actorIncomplete')}</span>}
        </div>
        <Select aria-label={t('cfa_colAction')} size="sm" className="w-full sm:w-36" value={actionType ?? ''}
          options={[{ value: '', label: t('cfa_allTypes') }, ...CF_AUDIT_ACTION_TYPES.map((value) => ({ value, label: t('cfa_type_' + value) }))]}
          onChange={(value) => setFilter({ cfType: value || undefined })} />
        <Select aria-label={t('cfa_colResult')} size="sm" className="w-full sm:w-32" value={result ?? ''}
          options={[{ value: '', label: t('cfa_allResults') }, ...CF_AUDIT_RESULTS.map((value) => ({ value, label: t('cfa_result_' + value) }))]}
          onChange={(value) => setFilter({ cfResult: value || undefined })} />
        {accountZones.length > 0 && <Select aria-label={t('cfa_colResource')} size="sm" className="w-full sm:w-52" value={zoneName}
          options={[{ value: '', label: t('cfa_allZones') }, ...accountZones.map((zone) => ({ value: zone.name, label: zone.name }))]}
          onChange={(value) => setFilter({ cfZone: value || undefined })} />}
        <Switch size="sm" label={t('cfa_onlyFlarehub')} checked={via} disabled={identity?.known === false}
          onCheckedChange={(checked) => setFilter({ cfVia: checked ? '1' : undefined })} />
      </Toolbar>
      {identity?.known && <p className="m-0 border-b border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">
        {t('cfa_identityHint', { name: identity.credentialName, by: t('cfa_by_' + identity.kind) })}
      </p>}
      {identity?.known === false && <Banner variant="alert" size="sm" className="m-3" description={t('cfa_identityUnknown')} />}
      {log.isPending ? <SkeletonRows rows={10} columns={6} />
        : log.isError ? cfError(log.error)
          ? <EmptyState icon={LockSimpleIcon} title={t('cfa_noPermission')} description={t('cfa_noPermissionHint')}
            action={<Button onClick={() => void log.refetch()}>{t('retry')}</Button>} />
          : <PanelError error={log.error} retry={() => void log.refetch()} />
          : !entries.length ? <EmptyState icon={ClipboardTextIcon} title={t(filtered ? 'noMatches' : 'cfa_empty')} description={filtered ? undefined : t('cfa_emptyHint')}
            action={filtered ? <Button onClick={() => { setActorInput(''); setFilter({ cfActor: undefined, cfType: undefined, cfResult: undefined, cfZone: undefined, cfVia: undefined }); }}>{t('ux_clearFilters')}</Button> : undefined} />
            : <div className={log.isPlaceholderData ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
              <DataTable label={t('cfa_tabCloudflare')} minWidth="64rem" columns={tableColumns(
                [<span className="sr-only">{t('cfa_details')}</span>, t('cfa_colTime'), t('cfa_colActor'), t('cfa_colAction'), t('cfa_colResource'), t('cfa_colResult'), t('cfa_colCompare')],
                ['2.5rem', '10rem', '20%', '', '20%', '6.5rem', '9rem'],
              )}>
                {entries.map((entry) => {
                  const expanded = open.has(entry.id);
                  const who = actorName(entry, t);
                  const how = [contextLabel(entry, t), entry.actor.ipAddress, entry.actor.email && entry.actor.tokenName ? t('cfa_tokenNamed', { name: entry.actor.tokenName }) : null].filter(Boolean).join(' · ');
                  const what = entry.action.description ?? entry.action.type;
                  const target = entry.zone?.name ?? entry.resource.product ?? '—';
                  const targetDetail = [entry.resource.type, entry.resource.id].filter(Boolean).join(' · ');
                  return <Fragment key={entry.id}>
                    <Table.Row>
                      <Table.Cell>
                        <Button size="xs" variant="ghost" shape="square" aria-expanded={expanded} aria-label={t(expanded ? 'cfa_hideDetails' : 'cfa_details')}
                          icon={expanded ? CaretDownIcon : CaretRightIcon} onClick={() => toggle(entry.id)} />
                      </Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-kumo-subtle tabular-nums"><DateValue value={Date.parse(entry.time)} /></Table.Cell>
                      <Table.Cell>
                        <span className="block truncate" title={who}>{who}</span>
                        {how && <span className="block truncate text-xs text-kumo-subtle" title={how}>{how}</span>}
                      </Table.Cell>
                      <Table.Cell>
                        <span className="block truncate" title={what}>{what}</span>
                        <code className="block truncate text-xs text-kumo-subtle">{entry.action.type}</code>
                      </Table.Cell>
                      <Table.Cell>
                        <span className="block truncate" title={target}>{target}</span>
                        {targetDetail && <span className="block truncate font-mono text-xs text-kumo-subtle" title={targetDetail}>{targetDetail}</span>}
                      </Table.Cell>
                      <Table.Cell>{entry.action.result && <StatusBadge value={entry.action.result === 'success' ? 'ok' : entry.action.result === 'failure' ? 'error' : entry.action.result} />}</Table.Cell>
                      <Table.Cell><CompareCell entry={entry} credentialName={identity?.credentialName ?? ''} onOpenMatch={onOpenMatch} /></Table.Cell>
                    </Table.Row>
                    {expanded && <Table.Row>
                      <Table.Cell colSpan={7} className="p-0"><EntryDetails entry={entry} /></Table.Cell>
                    </Table.Row>}
                  </Fragment>;
                })}
              </DataTable>
            </div>}
      {log.data && entries.length > 0 && <LoadMore hasMore={Boolean(log.hasNextPage)} loading={log.isFetchingNextPage}
        onLoad={() => void log.fetchNextPage()} summary={t('cfa_shown', { count: entries.length })} />}
    </section>
  </>;
}
