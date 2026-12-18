import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input, Textarea } from '@cloudflare/kumo/components/input';
import {
  ArrowRightIcon, ArrowSquareOutIcon, DownloadSimpleIcon, EyeIcon, LinkIcon, LockSimpleIcon, PackageIcon, PlayIcon, StackIcon,
  TrashIcon, UploadSimpleIcon,
} from '@phosphor-icons/react';
import { RulePackSchema, planAllows, type Capability, type PlanTier, type RulePack } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { PlanNeedBadge, planNeedText, useCan, useCanCheck } from '../../components/access';
import { EmptyState, RowActions, SearchField, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { ErrorNotice, Modal } from '../../components/ui';
import { Panel, PlanBadge, downloadText, formatValue } from '../../components/workbench-ui';
import { ApiError, queryClient, snapshotsApi, zonesQuery } from '../../lib/api';
import {
  packFile, rulePackKeys, rulePacksApi, type RulePackApplyResult, type RulePackDryRun, type RulePackPreviewItem, type RulePackSummary,
} from '../../lib/api-rule-packs';
import { CAPABILITY_LABEL_KEYS } from '../../lib/capabilities';
import { issueText, type FieldIssue } from '../../lib/form-check';
import { hotkey } from '../../lib/hotkeys';
import { notify } from '../../lib/toast';
import { deferWithUndo, deleteWithUndo, notifyWithUndo } from '../../lib/undo';

// =======================================================================================
// Rule packs in the Power Tweaks tab: named, versioned bundles of settings and rules. A pack is previewed against
// the zone (current → target per item, plan and quota gating), the chosen items are applied in one go, and applying
// again only changes what differs. Admins import and delete packs; any pack can be exported as a file.
// =======================================================================================

type PackList = { packs: RulePackSummary[] };

/** Built-in packs ship with translations; imported packs are shown as their author wrote them. */
function packText(t: TFunction, pack: { id: string; source: string }, key: string, fallback: string) {
  return pack.source === 'builtin' ? t(`rpk_${pack.id}_${key}`, { defaultValue: fallback }) : fallback;
}

function Counts({ pack }: { pack: RulePackSummary }) {
  const { t } = useTranslation();
  return <span>{[
    pack.counts.settings ? t('rp_settingsCount', { count: pack.counts.settings }) : null,
    pack.counts.rules ? t('rp_rulesCount', { count: pack.counts.rules }) : null,
  ].filter(Boolean).join(' · ')}</span>;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Puts back what an apply changed: the first snapshot of every resource it wrote, newest resource first. */
async function undoApply(result: RulePackApplyResult) {
  const first = new Map<string, string>();
  for (const item of result.items) if (item.snapshotId && !first.has(item.resource)) first.set(item.resource, item.snapshotId);
  for (const id of [...first.values()].reverse()) await snapshotsApi.rollback(id);
}

// =======================================================================================
// One item of the apply preview
// =======================================================================================

function ItemValue({ item }: { item: RulePackPreviewItem }) {
  const { t } = useTranslation();
  if (item.kind !== 'rule') {
    return <span className="fh-tweak-values" role="group"
      aria-label={t('currentValue') + ' ' + formatValue(item.current) + ', ' + t('rp_target') + ' ' + formatValue(item.desired)}>
      {/* Object values (HSTS and the like) are long: keep the column narrow so the explanation keeps its width. */}
      <code data-tip={t('currentValue')} className="max-w-28 truncate" title={formatValue(item.current)}>{item.status === 'blocked' && item.current === null ? '—' : formatValue(item.current)}</code>
      <ArrowRightIcon aria-hidden className="text-kumo-inactive" />
      <code data-tip={t('rp_target')} data-recommended className="max-w-28 truncate" title={formatValue(item.desired)}>{formatValue(item.desired)}</code>
    </span>;
  }
  const now = item.current ? (item.status === 'unchanged' ? t('rp_ruleInPlace') : t('rp_ruleDiffers')) : t('rp_ruleMissing');
  const next = item.ruleAction === 'update' ? t('rp_ruleUpdate') : item.status === 'unchanged' ? t('rp_ruleInPlace') : t('rp_ruleCreate');
  return <span className="fh-tweak-values" role="group" aria-label={now + ', ' + next}>
    <code>{now}</code>
    {item.status !== 'unchanged' && <><ArrowRightIcon aria-hidden className="text-kumo-inactive" /><code data-recommended>{next}</code></>}
  </span>;
}

function PreviewItem({ item, pack, plan, checked, selectable, missingCap, onToggle }: {
  item: RulePackPreviewItem;
  pack: RulePackSummary;
  plan: PlanTier;
  checked: boolean;
  selectable: boolean;
  missingCap: Capability | null;
  onToggle: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const title = packText(t, pack, item.id, item.title);
  const explain = packText(t, pack, item.id + '_x', item.explain);
  const reason = item.blockedBy === 'plan' ? planNeedText(t, item.minPlan, plan)
    : item.blockedBy === 'quota' ? t('rp_blockedQuota', { phase: t('rul_phase_' + item.target, { defaultValue: item.target }) })
      : item.reason;
  const rule = item.kind === 'rule' ? item.desired as Record<string, unknown> : null;
  return <li className={'grid gap-x-6 gap-y-2 px-4 py-3.5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start ' + (item.status === 'blocked' || item.status === 'error' ? 'opacity-70' : '')}>
    <div className="flex min-w-0 gap-3">
      <Checkbox aria-label={title} checked={checked} disabled={!selectable} onCheckedChange={(next) => onToggle(Boolean(next))} />
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
          {title}
          <Badge variant="outline">{item.kind === 'rule' ? t('rul_phase_' + item.target, { defaultValue: item.target }) : t('rp_kind_' + item.kind)}</Badge>
          {item.minPlan !== 'free' && <PlanNeedBadge need={item.minPlan} />}
          {item.optional && <Badge variant="neutral">{t('rp_optional')}</Badge>}
        </h3>
        <p className="mt-1 max-w-[76ch] text-xs leading-relaxed text-kumo-subtle">{explain}</p>
        {item.kind !== 'rule' && <code className="mt-1.5 block truncate text-[0.7rem] text-kumo-inactive" title={item.api}>{item.target}</code>}
        {rule && <details className="mt-1.5 text-xs">
          <summary className="cursor-pointer text-kumo-subtle hover:text-kumo-default">{t('rp_showRule')}</summary>
          <dl className="mt-2 grid gap-1.5 rounded-md bg-kumo-tint p-2.5">
            <dt className="text-kumo-subtle">{t('rp_expression')}</dt>
            <dd><code className="block font-mono text-[0.7rem] break-all whitespace-pre-wrap">{String(rule.expression)}</code></dd>
            <dt className="text-kumo-subtle">{t('rp_action')}</dt>
            <dd><code className="font-mono text-[0.7rem]">{String(rule.action)}</code></dd>
            {rule.action_parameters !== undefined && <>
              <dt className="text-kumo-subtle">{t('rp_parameters')}</dt>
              <dd><code className="block font-mono text-[0.7rem] break-all whitespace-pre-wrap">{JSON.stringify(rule.action_parameters, null, 2)}</code></dd>
            </>}
            {rule.ratelimit !== undefined && <>
              <dt className="text-kumo-subtle">{t('rp_ratelimit')}</dt>
              <dd><code className="block font-mono text-[0.7rem] break-all whitespace-pre-wrap">{JSON.stringify(rule.ratelimit, null, 2)}</code></dd>
            </>}
            <dt className="text-kumo-subtle">{t('rp_tag')}</dt>
            <dd><code className="font-mono text-[0.7rem]">{String(rule.ref)}</code></dd>
          </dl>
        </details>}
        {reason && <p className="mt-1.5 flex items-start gap-1.5 text-xs text-kumo-subtle"><LockSimpleIcon size={13} className="mt-px shrink-0" aria-hidden />{reason}</p>}
        {!reason && missingCap && item.status === 'change' && <p className="mt-1.5 flex items-start gap-1.5 text-xs text-kumo-subtle">
          <LockSimpleIcon size={13} className="mt-px shrink-0" aria-hidden />{t('acc_changeNeeds', { cap: t(CAPABILITY_LABEL_KEYS[missingCap]) })}
        </p>}
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-3 pl-8 lg:justify-end lg:pl-0">
      <ItemValue item={item} />
      <Badge variant={item.status === 'change' ? 'info' : item.status === 'unchanged' ? 'success' : item.status === 'error' ? 'error' : 'neutral'}>
        {t('rp_st_' + item.status)}
      </Badge>
    </div>
  </li>;
}

// =======================================================================================
// Preview and apply on this zone
// =======================================================================================

function ApplyDialog({ zoneId, pack, onClose }: { zoneId: string; pack: RulePackSummary; onClose: () => void }) {
  const { t } = useTranslation();
  const canDo = useCanCheck();
  const preview = useQuery({ queryKey: rulePackKeys.preview(zoneId, pack.id), queryFn: ({ signal }) => rulePacksApi.preview(zoneId, pack.id, signal) });
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const items = preview.data?.items ?? [];
  const selectable = (item: RulePackPreviewItem) => item.status === 'change' && canDo(item.capability as Capability);
  // Until the user touches a box: every change that is not optional.
  const chosen = picked ?? new Set(items.filter((item) => selectable(item) && !item.optional).map((item) => item.id));
  const name = packText(t, pack, 'name', pack.name);

  const apply = useMutation({
    mutationFn: () => rulePacksApi.apply(zoneId, pack.id, items.filter((item) => chosen.has(item.id)).map((item) => item.id)),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['zone', zoneId] });
      onClose();
      const { changed, failed } = result.summary;
      if (failed) notify.warning(t('rp_applyFailed', { count: failed }), result.items.find((item) => item.status === 'failed')?.error ?? undefined);
      if (!changed) {
        if (!failed) notify.info(t('rp_appliedNothing'));
        return;
      }
      // Every write left a snapshot: undo rolls each resource back to where it was before the pack.
      notifyWithUndo(t('rp_applied', { name, count: changed }), () => {
        undoApply(result).then(
          () => notify.success(t('rp_undone')),
          () => notify.error(t('rp_undoFailed')),
        ).finally(() => void queryClient.invalidateQueries({ queryKey: ['zone', zoneId] }));
      });
    },
  });

  const toggle = (id: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };
  const available = items.filter(selectable);
  // Each new rule fits on its own (the preview blocks those whose phase is full); together they may not.
  const overQuota = (preview.data?.quota ?? []).flatMap((entry) => {
    const adding = items.filter((item) => chosen.has(item.id) && item.ruleAction === 'create' && item.target === entry.phase).length;
    return entry.used + adding > entry.limit ? [{ ...entry, adding }] : [];
  });

  return <Modal size="xl" title={t('rp_applyTitle', { name, zone: preview.data?.zone.name ?? '' })} description={t('rp_applyHint')} onClose={onClose} busy={apply.isPending}>
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); if (chosen.size && !overQuota.length) apply.mutate(); }}>
      {preview.isPending ? <SkeletonRows rows={5} columns={3} />
        : preview.isError ? <ErrorNotice error={preview.error} retry={() => void preview.refetch()} />
          : <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
              <PlanBadge id={preview.data.zone.plan} />
              <span>{t('rp_available', { count: available.length, total: items.length })}</span>
              {preview.data.installedRules.length > 0 && <span>· {t('rp_installed', { count: preview.data.installedRules.length })}</span>}
              {available.length > 0 && <span className="ml-auto flex gap-1">
                <Button type="button" size="sm" variant="ghost" onClick={() => setPicked(new Set(available.map((item) => item.id)))}>{t('rp_selectAll')}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setPicked(new Set())}>{t('rp_selectNone')}</Button>
              </span>}
            </div>
            {!available.length && <Banner variant="default" size="sm" title={t('rp_nothingToApply')} />}
            <ul className="max-h-[min(60vh,36rem)] divide-y divide-kumo-line overflow-y-auto rounded-lg border border-kumo-line">
              {items.map((item) => {
                const missing = item.status === 'change' && !canDo(item.capability as Capability) ? item.capability as Capability : null;
                return <PreviewItem key={item.id} item={item} pack={pack} plan={preview.data.zone.plan} checked={chosen.has(item.id)}
                  selectable={selectable(item)} missingCap={missing} onToggle={(on) => toggle(item.id, on)} />;
              })}
            </ul>
          </>}
      {overQuota.map((entry) => <Banner key={entry.phase} variant="error" size="sm" title={t('rp_overQuota', {
        phase: t('rul_phase_' + entry.phase, { defaultValue: entry.phase }), count: entry.adding, free: Math.max(0, entry.limit - entry.used), limit: entry.limit,
      })} />)}
      <ErrorNotice error={apply.error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-sm text-kumo-subtle tabular-nums">{t('rp_selected', { count: chosen.size })}</span>
        <Button type="button" onClick={onClose} disabled={apply.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={PlayIcon} loading={apply.isPending} disabled={!chosen.size || overQuota.length > 0}>
          {t('rp_apply', { count: chosen.size })}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Import
// =======================================================================================

type Parsed = { pack: RulePack } | { issues: FieldIssue[] } | { invalid: 'json' | 'size' } | null;

const MAX_FILE = 256 * 1024;

function parsePack(text: string): Parsed {
  if (!text.trim()) return null;
  if (new TextEncoder().encode(text).byteLength > MAX_FILE) return { invalid: 'size' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { invalid: 'json' };
  }
  const parsed = RulePackSchema.safeParse(raw);
  if (parsed.success) return { pack: parsed.data };
  return { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code, message: issue.message, ...('params' in issue && issue.params ? { params: issue.params } : {}) }) as FieldIssue) };
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [tried, setTried] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const empty = tried && !text.trim();
  const parsed = useMemo(() => parsePack(text), [text]);

  // The browser fetches the file: the FlareHub server never requests addresses users type in.
  const load = useMutation({
    mutationFn: async () => {
      const response = await fetch(url.trim(), { credentials: 'omit', redirect: 'follow' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.text();
      if (body.length > MAX_FILE * 2) throw new Error(t('rp_tooLarge'));
      return body;
    },
    onSuccess: (body) => { setText(body); setTried(true); },
  });
  const save = useMutation({
    mutationFn: (replace: boolean) => rulePacksApi.import({ pack: (parsed as { pack: RulePack }).pack, replace }),
    onSuccess: ({ pack, replaced }) => {
      void queryClient.invalidateQueries({ queryKey: rulePackKeys.list });
      notify.success(replaced ? t('rp_replacedToast', { name: pack.name, from: replaced, to: pack.version }) : t('rp_importedToast', { name: pack.name }));
      onClose();
    },
  });
  const conflict = save.error instanceof ApiError && save.error.status === 409 ? save.error : null;
  const exists = conflict?.code === 'pack_exists';

  return <Modal size="xl" title={t('rp_importTitle')} description={t('rp_importHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(text.trim())}>
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      setTried(true);
      if (parsed && 'pack' in parsed) save.mutate(false);
      else if (!text.trim()) textarea.current?.focus();
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <Input className="min-w-0 flex-1" label={t('rp_url')} type="url" placeholder="https://…/pack.json" value={url}
          onChange={(event) => { setUrl(event.target.value); load.reset(); }} />
        <Button type="button" icon={LinkIcon} disabled={!/^https?:\/\//.test(url.trim())} loading={load.isPending} onClick={() => load.mutate()}>{t('rp_load')}</Button>
        <Button type="button" icon={UploadSimpleIcon} onClick={() => file.current?.click()}>{t('rp_chooseFile')}</Button>
      </div>
      <p className="-mt-2 text-xs text-kumo-subtle">{t('rp_urlHint')}</p>
      {load.error && <p className="text-sm text-kumo-danger">{t('rp_loadFailed', { message: load.error instanceof Error ? load.error.message : String(load.error) })}</p>}
      <input ref={file} type="file" accept="application/json,.json" className="sr-only" tabIndex={-1} aria-hidden
        onChange={async (event) => {
          const picked = event.target.files?.[0];
          if (picked) { setText(await picked.text()); setTried(true); save.reset(); }
          event.target.value = '';
        }} />
      <Textarea ref={textarea} aria-label={t('rp_importTitle')} aria-invalid={empty || undefined} aria-describedby={empty ? 'rp-empty' : undefined} rows={12} className="font-mono text-xs" spellCheck={false} value={text}
        placeholder={'{\n  "schemaVersion": 1,\n  "id": "my-pack",\n  "name": "…",\n  "items": [ … ]\n}'}
        onChange={(event) => { setText(event.target.value); save.reset(); }} />
      {parsed && 'pack' in parsed && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-kumo-tint px-3 py-2.5 text-sm">
        <PackageIcon size={16} aria-hidden className="text-kumo-subtle" />
        <strong>{parsed.pack.name}</strong><code className="text-xs">{parsed.pack.version}</code>
        <span className="text-kumo-subtle">{t('rp_by', { author: parsed.pack.author })}</span>
        <span className="text-kumo-subtle"><Counts pack={{
          counts: { settings: parsed.pack.items.filter((item) => item.kind !== 'rule').length, rules: parsed.pack.items.filter((item) => item.kind === 'rule').length },
        } as RulePackSummary} /></span>
      </div>}
      {empty && <p id="rp-empty" className="-mt-2 text-sm text-kumo-danger">{t('rp_empty')}</p>}
      {tried && parsed && 'invalid' in parsed && <p className="text-sm text-kumo-danger">{t(parsed.invalid === 'json' ? 'rp_notJson' : 'rp_tooLarge')}</p>}
      {tried && parsed && 'issues' in parsed && <div className="grid gap-1.5 text-sm" role="alert">
        <p className="font-medium text-kumo-danger">{t('rp_issues')}</p>
        <ul className="grid max-h-40 gap-1 overflow-y-auto">
          {parsed.issues.slice(0, 20).map((issue, index) => <li key={index} className="flex gap-2">
            <code className="shrink-0 text-xs text-kumo-subtle">{issue.path || '/'}</code>
            <span>{issueText(t, issue)}</span>
          </li>)}
        </ul>
      </div>}
      {exists && <Banner variant="alert" title={t('rp_exists', { id: (parsed as { pack: RulePack }).pack.id, version: String(conflict?.details.version ?? '') })}
        action={<Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate(true)}>{t('rp_replace')}</Button>} />}
      {conflict?.code === 'pack_builtin' && <p className="text-sm text-kumo-danger">{t('rp_builtinTaken', { id: (parsed as { pack: RulePack }).pack.id })}</p>}
      {!conflict && <ErrorNotice error={save.error} />}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={UploadSimpleIcon} loading={save.isPending && !exists} disabled={!text.trim() || exists}>{t('rp_importAction')}</Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Roll out to many zones (a bulk job)
// =======================================================================================

function RollOutDialog({ pack, onClose }: { pack: RulePackSummary; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const detail = useQuery({ queryKey: rulePackKeys.detail(pack.id), queryFn: ({ signal }) => rulePacksApi.get(pack.id, signal) });
  const zones = useQuery(zonesQuery);
  const [itemIds, setItemIds] = useState<Set<string> | null>(null);
  const [zoneIds, setZoneIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const packItems = detail.data?.pack.pack.items ?? [];
  const items = itemIds ?? new Set(packItems.filter((item) => !item.optional).map((item) => item.id));
  const dryRun = useMutation({ mutationFn: () => rulePacksApi.dryRun(pack.id, [...zoneIds], [...items]) });
  const start = useMutation({
    mutationFn: () => rulePacksApi.rollOut(pack.id, [...zoneIds], [...items]),
    onSuccess: ({ jobId }) => {
      onClose();
      notify.success(t('rp_started'));
      void navigate({ to: '/jobs', search: { item: jobId } });
    },
  });
  const name = packText(t, pack, 'name', pack.name);

  const grouped = useMemo(() => {
    const seen = new Set<string>();
    const needle = filter.trim().toLowerCase();
    const map = new Map<string, Array<{ id: string; name: string }>>();
    for (const zone of zones.data?.zones ?? []) {
      if (seen.has(zone.cfZoneId)) continue;
      seen.add(zone.cfZoneId);
      if (needle && !zone.name.toLowerCase().includes(needle)) continue;
      const account = zone.accountName ?? zone.cfAccountId;
      map.set(account, [...(map.get(account) ?? []), { id: zone.cfZoneId, name: zone.name }]);
    }
    return [...map];
  }, [zones.data, filter]);

  const flip = <T,>(set: Set<T>, values: T[], on: boolean) => {
    const next = new Set(set);
    for (const value of values) {
      if (on) next.add(value);
      else next.delete(value);
    }
    return next;
  };

  return <Modal size="xl" title={t('rp_rollOutTitle', { name })} description={t('rp_rollOutHint')} onClose={onClose} busy={start.isPending}>
    <div className="grid gap-5">
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-medium">{t('rp_items')}</legend>
        {detail.isPending ? <SkeletonBlock className="h-24" /> : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
          : <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
            {packItems.map((item) => <Checkbox key={item.id} label={<span className="truncate">{packText(t, pack, item.id, item.title)}</span>}
              checked={items.has(item.id)} onCheckedChange={(on) => { dryRun.reset(); setItemIds(flip(items, [item.id], Boolean(on))); }} />)}
          </div>}
      </fieldset>
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 flex w-full items-center gap-3 text-sm font-medium">{t('rp_zones')}
          <span className="font-normal text-kumo-subtle tabular-nums">{t('bp_zonesSelected', { count: zoneIds.size })}</span></legend>
        <SearchField value={filter} onChange={setFilter} placeholder={t('bp_filterZones')} className="w-full sm:w-72" />
        {zones.isPending ? <SkeletonBlock className="h-32" /> : zones.isError ? <ErrorNotice error={zones.error} /> : <div className="-mx-1.5 grid max-h-60 gap-4 overflow-y-auto px-1.5 py-1">
          {grouped.map(([account, accountZones]) => {
            const ids = accountZones.map((zone) => zone.id);
            const all = ids.every((id) => zoneIds.has(id));
            return <fieldset key={account} className="grid gap-2">
              <legend className="mb-1.5"><Checkbox label={<span className="font-medium">{account}</span>} checked={all}
                indeterminate={!all && ids.some((id) => zoneIds.has(id))} onCheckedChange={(on) => { dryRun.reset(); setZoneIds(flip(zoneIds, ids, Boolean(on))); }} /></legend>
              <div className="grid gap-x-4 gap-y-2 pl-6 sm:grid-cols-2 xl:grid-cols-3">
                {accountZones.map((zone) => <Checkbox key={zone.id} label={<span className="truncate">{zone.name}</span>}
                  checked={zoneIds.has(zone.id)} onCheckedChange={(on) => { dryRun.reset(); setZoneIds(flip(zoneIds, [zone.id], Boolean(on))); }} />)}
              </div>
            </fieldset>;
          })}
          {!grouped.length && <p className="text-sm text-kumo-subtle">{t('bp_noZones')}</p>}
        </div>}
      </fieldset>
      <ErrorNotice error={dryRun.error ?? start.error} />
      {dryRun.data && <DryRunTable result={dryRun.data} pack={pack} />}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-kumo-hairline pt-4">
        {!dryRun.data && zoneIds.size > 0 && <span className="mr-auto text-xs text-kumo-subtle">{t('bp_previewFirst')}</span>}
        <Button type="button" onClick={onClose} disabled={start.isPending}>{t('cancel')}</Button>
        <Button icon={EyeIcon} disabled={!zoneIds.size || !items.size} loading={dryRun.isPending}
          data-tip={zoneIds.size ? undefined : t('bp_selectZonesFirst')} onClick={() => dryRun.mutate()}>{t('bp_preview')}</Button>
        <Button variant="primary" icon={PlayIcon} disabled={!dryRun.data} loading={start.isPending}
          data-tip={dryRun.data ? undefined : t('bp_previewFirst')} onClick={() => start.mutate()}>{t('rp_start')}</Button>
      </div>
    </div>
  </Modal>;
}

function DryRunTable({ result, pack }: { result: RulePackDryRun; pack: RulePackSummary }) {
  const { t } = useTranslation();
  // Rules beyond a zone's rule quota are skipped there; say so up front rather than only in the job afterwards.
  const overQuota = result.zones.flatMap((zone) => {
    if ('error' in zone) return [];
    const titles = zone.items.filter((item) => item.blockedBy === 'quota').map((item) => packText(t, pack, item.id, item.title));
    return titles.length ? [{ zone: zone.zoneName, titles }] : [];
  });
  return <div className="grid gap-3">
    {overQuota.length > 0 && <Banner variant="alert" size="sm" title={t('rp_dryRunOverQuota')} description={<ul className="grid gap-0.5">
      {overQuota.map((entry) => <li key={entry.zone}><span className="font-medium">{entry.zone}</span>: {entry.titles.join(', ')}</li>)}
    </ul>} />}
    <div className="overflow-hidden rounded-lg border border-kumo-line">
      <table className="data-table w-full table-fixed text-sm">
        <colgroup><col /><col className="w-28" /><col className="w-24" /><col className="w-24" /><col className="w-24" /></colgroup>
        <thead><tr><th>{t('zone')}</th><th>{t('rp_plan')}</th><th>{t('rp_colChanges')}</th><th>{t('rp_colUnchanged')}</th><th>{t('rp_colBlocked')}</th></tr></thead>
        <tbody>
          {result.zones.map((zone) => 'error' in zone
            ? <tr key={zone.cfZoneId}><td className="truncate">{zone.cfZoneId}</td><td colSpan={4} className="text-kumo-danger"><span className="line-clamp-2">{zone.error}</span></td></tr>
            : <tr key={zone.cfZoneId}>
              <td className="truncate font-medium">{zone.zoneName}</td>
              <td><PlanBadge id={zone.plan} /></td>
              <td className="tabular-nums text-kumo-info">{zone.changes}</td>
              <td className="tabular-nums">{zone.unchanged}</td>
              <td className="tabular-nums" title={zone.items.filter((item) => item.reason).map((item) => `${item.title}: ${item.reason}`).join('\n') || undefined}>{zone.blocked}</td>
            </tr>)}
        </tbody>
      </table>
    </div>
  </div>;
}

// =======================================================================================
// The panel
// =======================================================================================

function PackRow({ pack, plan, onApply, actions }: { pack: RulePackSummary; plan: PlanTier; onApply: () => void; actions: ReactNode }) {
  const { t } = useTranslation();
  const fits = planAllows(plan, pack.minPlan);
  return <li className="grid gap-x-8 gap-y-3 px-4 py-3.5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
    <div className="flex min-w-0 gap-3">
      <StackIcon size={18} className="mt-0.5 shrink-0 text-kumo-subtle" aria-hidden />
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
          {packText(t, pack, 'name', pack.name)}
          <code className="text-xs font-normal text-kumo-subtle">{pack.version}</code>
          <Badge variant={pack.source === 'builtin' ? 'secondary' : 'info'}>{t(pack.source === 'builtin' ? 'rp_builtin' : 'rp_imported')}</Badge>
          {pack.minPlan !== 'free' && <PlanNeedBadge need={pack.minPlan} />}
        </h3>
        <p className="mt-1 max-w-[76ch] text-xs leading-relaxed text-kumo-subtle">{packText(t, pack, 'desc', pack.description)}</p>
        <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-kumo-subtle">
          <Counts pack={pack} />
          <span>{t('rp_by', { author: pack.author })}</span>
          {pack.homepage && <a href={pack.homepage} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 hover:text-kumo-default">
            {hostOf(pack.homepage)}<ArrowSquareOutIcon size={12} aria-hidden /></a>}
          {!fits && <span>{t('rp_partlyAvailable')}</span>}
        </p>
      </div>
    </div>
    <div className="flex items-center gap-2 pl-7 lg:justify-end lg:pl-0">
      <Button size="sm" icon={EyeIcon} onClick={onApply}>{t('rp_preview')}</Button>
      {actions}
    </div>
  </li>;
}

export function RulePacksPanel({ zoneId, plan }: { zoneId: string; plan: PlanTier }) {
  const { t } = useTranslation();
  const isAdmin = useCan('system:admin');
  const canBulk = useCan('bulk:execute');
  const canRules = useCan('rulesets:write');
  const list = useQuery({ queryKey: rulePackKeys.list, queryFn: ({ signal }) => rulePacksApi.list(signal) });
  const [applying, setApplying] = useState<RulePackSummary | null>(null);
  const [rolling, setRolling] = useState<RulePackSummary | null>(null);
  const [importing, setImporting] = useState(false);

  const exportPack = async (pack: RulePackSummary) => {
    try {
      const { pack: detail } = await rulePacksApi.get(pack.id);
      downloadText(`${pack.id}-${pack.version}.rulepack.json`, packFile(detail.pack), 'application/json');
    } catch (error) {
      notify.error(t('rp_exportFailed'), error instanceof Error ? error.message : undefined);
    }
  };

  const removeRules = (pack: RulePackSummary) => {
    const name = packText(t, pack, 'name', pack.name);
    deferWithUndo({
      message: t('rp_rulesRemoving', { name }),
      commit: () => rulePacksApi.removeRules(zoneId, pack.id).then((result) => {
        if (result.failed.length) notify.warning(t('rp_removeFailed', { count: result.failed.length }), result.failed[0]!.error);
        else if (result.removed.length) notify.success(t('rp_rulesRemoved', { count: result.removed.length }));
        else notify.info(t('rp_noRulesToRemove'));
      }),
      invalidate: [['zone', zoneId]],
    });
  };

  const deletePack = (pack: RulePackSummary) => deleteWithUndo<PackList>({
    queryKey: rulePackKeys.list,
    hide: (data) => ({ ...data, packs: data.packs.filter((item) => item.id !== pack.id) }),
    commit: () => rulePacksApi.remove(pack.id),
    message: t('ux_deleted', { name: pack.name }),
  });

  return <>
    <Panel title={t('rp_title')} description={t('rp_description')}
      actions={isAdmin && <Button size="sm" icon={UploadSimpleIcon} {...hotkey('i')} onClick={() => setImporting(true)}>{t('rp_import')}</Button>}>
      {list.isPending ? <SkeletonRows rows={4} columns={2} />
        : list.isError ? <div className="p-4"><ErrorNotice error={list.error} retry={() => void list.refetch()} /></div>
          : !list.data.packs.length ? <EmptyState compact icon={StackIcon} title={t('rp_none')} />
            : <ul className="divide-y divide-kumo-line">
              {list.data.packs.map((pack) => <PackRow key={pack.id} pack={pack} plan={plan} onApply={() => setApplying(pack)}
                actions={<RowActions actions={[
                  { label: t('rp_export'), icon: DownloadSimpleIcon, onSelect: () => void exportPack(pack) },
                  canBulk && { label: t('rp_rollOut'), icon: PlayIcon, onSelect: () => setRolling(pack) },
                  pack.counts.rules > 0 && canRules && { label: t('rp_removeRules'), icon: TrashIcon, separated: true, onSelect: () => removeRules(pack) },
                  isAdmin && pack.source === 'imported' && { label: t('rp_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => deletePack(pack) },
                ]} />} />)}
            </ul>}
    </Panel>
    {applying && <ApplyDialog zoneId={zoneId} pack={applying} onClose={() => setApplying(null)} />}
    {rolling && <RollOutDialog pack={rolling} onClose={() => setRolling(null)} />}
    {importing && <ImportDialog onClose={() => setImporting(false)} />}
  </>;
}
