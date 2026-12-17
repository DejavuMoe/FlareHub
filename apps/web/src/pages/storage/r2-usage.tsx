/**
 * R2 usage this month against the free tier: account tiles (Standard storage, Class A and Class B operations) with
 * meters, Infrequent Access and unfinished uploads beside them, a per-bucket table on demand, and one bucket's share
 * in its detail. Stat tiles and a table, not a chart: each number is read against one limit.
 */
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CaretDownIcon, ChartBarIcon } from '@phosphor-icons/react';
import type { R2BucketUsage } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { Panel, PanelError, SkeletonBlock, Stat } from '../../components/layout';
import { Truncate } from '../../components/storage-ui';
import { formatBytes } from '../../components/workbench-ui';
import type { BucketRef } from '../../lib/api-storage';
import { r2OpsApi, r2OpsKeys, type R2Usage } from '../../lib/api-r2-ops';

export function useR2Usage(accountId: string) {
  return useQuery({
    queryKey: r2OpsKeys.usage(accountId),
    queryFn: ({ signal }) => r2OpsApi.usage(accountId, signal),
    staleTime: 5 * 60_000,
  });
}

/** Severity of a share of the free tier: the meter's fill and its track are steps of one ramp. */
function tone(ratio: number) {
  if (ratio >= 1) return { indicator: 'from-kumo-danger via-kumo-danger to-kumo-danger', track: 'bg-kumo-danger-tint' };
  if (ratio >= 0.8) return { indicator: 'from-kumo-warning via-kumo-warning to-kumo-warning', track: 'bg-kumo-warning-tint' };
  return { indicator: '', track: '' };
}

function useFormat() {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  return {
    bytes: (n: number) => formatBytes(n, locale),
    count: (n: number) => new Intl.NumberFormat(locale).format(n),
    compact: (n: number) => new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n),
    percent: (ratio: number) => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: ratio < 0.1 ? 1 : 0 }).format(ratio),
    date: (iso: string) => new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(iso)),
  };
}

/** A value read against a free allowance: the number, a meter and what is left (or how far over it is). */
function AllowanceTile({ label, used, limit, format, unavailable }: {
  label: string;
  used: number | null;
  limit: number;
  format: (n: number) => string;
  unavailable?: string | null;
}) {
  const { t } = useTranslation();
  const f = useFormat();
  if (used === null) {
    return <Stat label={label} value={<span className="text-kumo-subtle">—</span>} hint={unavailable ?? t('r2x_unavailable')} />;
  }
  const ratio = limit > 0 ? used / limit : 0;
  const style = tone(ratio);
  return <div className="panel fh-stat">
    <span className="fh-stat-label">{label}</span>
    <span className="fh-stat-value tabular-nums">{format(used)}</span>
    <Meter label={t('r2x_ofFree', { limit: format(limit) })} value={Math.min(100, ratio * 100)} customValue={f.percent(ratio)}
      indicatorClassName={style.indicator} trackClassName={style.track} />
    <span className="text-xs text-kumo-subtle">
      {ratio >= 1 ? t('r2x_overFree', { amount: format(used - limit) }) : t('r2x_leftFree', { amount: format(limit - used) })}
    </span>
  </div>;
}

function UsageTiles({ usage }: { usage: R2Usage }) {
  const { t } = useTranslation();
  const f = useFormat();
  const storage = usage.storage;
  const ops = usage.operations;
  const unfinished = storage ? storage.standard.uploaded.payloadBytes + storage.infrequentAccess.uploaded.payloadBytes : 0;
  const unfinishedCount = storage ? storage.standard.uploaded.objects + storage.infrequentAccess.uploaded.objects : 0;
  const storageNote = usage.storageError ? t('r2x_storageFailed') : null;
  const opsNote = usage.analyticsError ? t('r2x_analyticsFailed') : null;
  return <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
    <AllowanceTile label={t('r2x_standardStorage')} used={storage ? storage.standard.published.payloadBytes : null}
      limit={usage.freeTier.storageBytes} format={f.bytes} unavailable={storageNote} />
    <AllowanceTile label={t('r2x_classA')} used={ops ? ops.classA : null} limit={usage.freeTier.classAOperations} format={f.compact} unavailable={opsNote} />
    <AllowanceTile label={t('r2x_classB')} used={ops ? ops.classB : null} limit={usage.freeTier.classBOperations} format={f.compact} unavailable={opsNote} />
    <Stat label={t('r2x_iaStorage')}
      value={storage ? <span className="tabular-nums">{f.bytes(storage.infrequentAccess.published.payloadBytes)}</span> : <span className="text-kumo-subtle">—</span>}
      hint={<span className="grid gap-0.5">
        <span>{storage ? t('r2x_objectsTotal', { count: storage.standard.published.objects + storage.infrequentAccess.published.objects, n: f.count(storage.standard.published.objects + storage.infrequentAccess.published.objects) }) : storageNote}</span>
        <span>{t('r2x_iaNoFreeTier')}</span>
        {unfinishedCount > 0 && <span className="text-kumo-warning">{t('r2x_unfinishedTotal', { count: unfinishedCount, size: f.bytes(unfinished) })}</span>}
      </span>} />
  </div>;
}

function BucketTable({ buckets, onOpen }: { buckets: R2BucketUsage[]; onOpen?: (name: string) => void }) {
  const { t } = useTranslation();
  const f = useFormat();
  const value = (n: number | null, format: (n: number) => string) => (n === null ? <span className="text-kumo-subtle">—</span> : <span className="tabular-nums">{format(n)}</span>);
  return <DataTable label={t('r2x_byBucket')} minWidth="44rem" columns={[
    { header: t('r2x_bucket') }, { header: t('r2x_stored'), width: '8rem' }, { header: t('r2x_objects'), width: '7rem' },
    { header: t('r2x_classAShort'), width: '7rem' }, { header: t('r2x_classBShort'), width: '7rem' }, { header: t('r2x_unfinished'), width: '7rem' },
  ]}>
    {buckets.map((bucket) => <Table.Row key={bucket.bucketName}>
      <Table.Cell>{onOpen
        ? <button type="button" className="min-w-0 cursor-pointer text-left text-kumo-link hover:underline" onClick={() => onOpen(bucket.bucketName)}><Truncate text={bucket.bucketName} /></button>
        : <Truncate text={bucket.bucketName} />}</Table.Cell>
      <Table.Cell>{value(bucket.payloadBytes, f.bytes)}</Table.Cell>
      <Table.Cell>{value(bucket.objects, f.count)}</Table.Cell>
      <Table.Cell>{value(bucket.classA, f.count)}</Table.Cell>
      <Table.Cell>{value(bucket.classB, f.count)}</Table.Cell>
      <Table.Cell>{bucket.uploads ? <span className="text-kumo-warning tabular-nums">{f.count(bucket.uploads)}</span> : value(bucket.uploads, f.count)}</Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

function Notes({ usage }: { usage: R2Usage }) {
  const { t } = useTranslation();
  return <>
    {usage.storageError && <Banner variant="alert" size="sm" title={t('r2x_storageFailed')} description={usage.storageError} />}
    {usage.analyticsError && <Banner variant="alert" size="sm" title={t('r2x_analyticsFailed')} description={t('r2x_analyticsFailedHint', { reason: usage.analyticsError })} />}
  </>;
}

/** Account usage above the bucket list. The per-bucket table opens on demand. */
export function R2UsagePanel({ accountId, onOpenBucket }: { accountId: string; onOpenBucket: (name: string) => void }) {
  const { t } = useTranslation();
  const f = useFormat();
  const usage = useR2Usage(accountId);
  const [open, setOpen] = useState(false);
  const data = usage.data;
  return <Panel title={<span className="flex items-center gap-2"><ChartBarIcon size={16} className="text-kumo-subtle" aria-hidden />{t('r2x_usageTitle')}</span>}
    description={data ? t('r2x_usagePeriod', { since: f.date(data.period.since) }) : t('r2x_usageHint')}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={usage.isFetching} onClick={() => void usage.refetch()} />}>
    <div className="grid gap-3 p-3">
      {usage.isPending ? <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} className="h-32" />)}</div>
        : usage.isError ? <PanelError error={usage.error} retry={() => void usage.refetch()} />
          : <>
            <UsageTiles usage={usage.data} />
            <Notes usage={usage.data} />
            {usage.data.buckets.length > 0 && <div>
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}
                icon={<CaretDownIcon size={14} aria-hidden className={'transition-transform ' + (open ? 'rotate-180' : '')} />}>
                {t(open ? 'r2x_hideByBucket' : 'r2x_showByBucket', { count: usage.data.buckets.length })}
              </Button>
              {open && <div className="mt-2 overflow-hidden rounded-lg border border-kumo-hairline"><BucketTable buckets={usage.data.buckets} onOpen={onOpenBucket} /></div>}
            </div>}
          </>}
    </div>
  </Panel>;
}

function ShareTile({ label, value, share, hint }: { label: string; value: ReactNode; share: number | null; hint: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  return <Stat label={label} value={value} hint={share === null ? hint : `${hint} · ${t('r2x_shareOfAccount', { share: f.percent(share) })}`} />;
}

/** One bucket's usage this month, as a share of the account's. */
export function R2BucketUsageTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const f = useFormat();
  const usage = useR2Usage(accountId);
  if (usage.isPending) return <Panel><div className="grid gap-3 p-3 sm:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map((i) => <SkeletonBlock key={i} className="h-24" />)}</div></Panel>;
  if (usage.isError) return <Panel><PanelError error={usage.error} retry={() => void usage.refetch()} /></Panel>;
  const data = usage.data;
  const row = data.buckets.find((entry) => entry.bucketName === bucket.name);
  const ops = data.operations;
  const totalBytes = data.buckets.reduce((sum, entry) => sum + (entry.payloadBytes ?? 0), 0);
  const share = (part: number | null | undefined, whole: number | undefined) => (part != null && whole ? part / whole : null);
  return <Panel title={t('r2x_bucketUsageTitle')} description={t('r2x_usagePeriod', { since: f.date(data.period.since) })}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} loading={usage.isFetching} onClick={() => void usage.refetch()} />}>
    <div className="grid gap-3 p-3">
      {!row && !data.analyticsError ? <p className="text-sm text-kumo-subtle">{t('r2x_bucketNoData')}</p> : <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <ShareTile label={t('r2x_stored')} value={row?.payloadBytes != null ? f.bytes(row.payloadBytes) : '—'} share={share(row?.payloadBytes, totalBytes)}
          hint={row?.objects != null ? t('r2x_objectsTotal', { count: row.objects, n: f.count(row.objects) }) : t('r2x_unavailable')} />
        <ShareTile label={t('r2x_classA')} value={row ? f.count(row.classA) : '—'} share={share(row?.classA, ops?.classA)} hint={t('r2x_classAHint')} />
        <ShareTile label={t('r2x_classB')} value={row ? f.count(row.classB) : '—'} share={share(row?.classB, ops?.classB)} hint={t('r2x_classBHint')} />
        <Stat label={t('r2x_unfinished')} value={row?.uploads != null ? f.count(row.uploads) : '—'} hint={t('r2x_unfinishedHint')} />
      </div>}
      <Notes usage={data} />
      <p className="text-xs text-kumo-subtle">{t('r2x_freeTierNote', { storage: f.bytes(data.freeTier.storageBytes), a: f.compact(data.freeTier.classAOperations), b: f.compact(data.freeTier.classBOperations) })}</p>
    </div>
  </Panel>;
}
