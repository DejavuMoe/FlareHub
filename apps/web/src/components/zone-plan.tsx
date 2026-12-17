import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowSquareOutIcon, ArrowDownIcon, ArrowUpIcon, WarningIcon } from '@phosphor-icons/react';
import {
  CUSTOM_ERROR_LIMITS, PAGE_RULE_LIMITS, SNIPPET_LIMITS, ZONE_SETTINGS, type BillingFrequency, type ZonePlan,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { queryClient, refreshAssets, type Zone } from '../lib/api';
import { billingApi, billingKeys, type AvailableZonePlan } from '../lib/api-billing';
import { notify } from '../lib/toast';
import { SkeletonBlock } from './layout';
import { ErrorNotice, Modal } from './ui';
import { PlanBadge } from './workbench-ui';

const RANK: Record<ZonePlan, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

/** Formats an amount of money in the UI locale (`$25`, `US$25.00`). */
export function useMoney() {
  const { i18n } = useTranslation();
  return (value: number | null | undefined, currency = 'USD') => {
    if (value == null) return '—';
    return new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency, maximumFractionDigits: Number.isInteger(value) ? 0 : 2 }).format(value);
  };
}

/** `$25 / month`, or the plan's "no charge" wording for Free. */
export function usePriceLabel() {
  const { t } = useTranslation();
  const money = useMoney();
  return (price: number | null, currency: string, frequency: BillingFrequency | null) => {
    if (price === 0) return t('bill_noCharge');
    if (price === null) return '—';
    return frequency ? t('bill_pricePer', { price: money(price, currency), period: t('bill_per_' + frequency) }) : money(price, currency);
  };
}

/**
 * What FlareHub knows changes between two plans: zone settings only the higher plan can change, and the quotas of the
 * zone products it manages. Cloudflare's own list is longer; the dialog links to it.
 */
function planDifferences(from: ZonePlan, to: ZonePlan) {
  const [low, high] = RANK[from] < RANK[to] ? [from, to] : [to, from];
  const settings = ZONE_SETTINGS.filter((setting) => RANK[setting.minPlan] > RANK[low] && RANK[setting.minPlan] <= RANK[high]).map((setting) => setting.id);
  const quotas = ([['bill_quotaPageRules', PAGE_RULE_LIMITS], ['bill_quotaSnippets', SNIPPET_LIMITS], ['bill_quotaErrorPages', CUSTOM_ERROR_LIMITS]] as const)
    .map(([label, limits]) => ({ label, from: limits[from], to: limits[to] }))
    .filter((quota) => quota.from !== quota.to);
  return { settings, quotas };
}

function PlanOption({ plan, selected, onSelect }: { plan: AvailableZonePlan; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  const price = usePriceLabel();
  const disabled = plan.current || !plan.canSubscribe;
  return <label className={'flex items-center gap-3 rounded-lg px-3 py-2.5 ring transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-kumo-brand '
    + (selected ? 'bg-kumo-info-tint ring-kumo-brand' : 'ring-kumo-hairline') + (disabled ? ' cursor-default opacity-70' : ' cursor-pointer hover:bg-kumo-tint')}>
    <input type="radio" name="plan" className="size-4" checked={selected} disabled={disabled} onChange={onSelect} />
    <span className="grid min-w-0 flex-1 gap-0.5">
      <span className="flex items-center gap-2 text-sm font-medium">{plan.name}
        {plan.current && <Badge variant="outline">{t('bill_currentPlan')}</Badge>}
      </span>
      {!plan.canSubscribe && !plan.current && <span className="text-xs text-kumo-subtle">{t('bill_notSelfServe')}</span>}
    </span>
    <span className="text-sm whitespace-nowrap tabular-nums text-kumo-subtle">
      {plan.planId === 'enterprise' ? t('bill_contactSales') : price(plan.price, plan.currency, plan.frequency)}
    </span>
  </label>;
}

/**
 * Changes a zone's plan. The plans come from Cloudflare with their list prices; choosing one shows the monthly
 * difference and what FlareHub knows the move turns on or off. A plan change bills the account at once and a
 * downgrade can reset settings, so the zone name is typed back (no undo: the charge has happened).
 */
export function ChangePlanDialog({ zone, onClose }: { zone: Pick<Zone, 'cfZoneId' | 'name' | 'cfAccountId'>; onClose: () => void }) {
  const { t } = useTranslation();
  const money = useMoney();
  const price = usePriceLabel();
  const plans = useQuery({ queryKey: billingKeys.plans(zone.cfZoneId), queryFn: ({ signal }) => billingApi.plans(zone.cfZoneId, signal) });
  const [choice, setChoice] = useState<ZonePlan | null>(null);
  const [typed, setTyped] = useState('');
  const list = plans.data?.plans ?? [];
  const current = list.find((plan) => plan.current);
  const target = list.find((plan) => plan.planId === choice);
  const change = useMutation({
    mutationFn: (planId: ZonePlan) => billingApi.changePlan(zone.cfZoneId, { planId, confirm: typed }),
    onSuccess: async (result) => {
      notify.success(t('bill_changed', { name: zone.name, plan: result.zone.planName }));
      onClose();
      // Everything that knows the zone's plan: the zone list, the billing page, and every query of this zone.
      await Promise.all([
        refreshAssets(),
        queryClient.invalidateQueries({ queryKey: billingKeys.all }),
        queryClient.invalidateQueries({ predicate: (query) => query.queryKey.includes(zone.cfZoneId) }),
      ]);
    },
  });
  const from = current?.planId ?? null;
  const to = target?.planId ?? null;
  const downgrade = from && to ? RANK[to] < RANK[from] : false;
  const differences = from && to ? planDifferences(from, to) : null;
  const monthly = (plan: AvailableZonePlan | undefined) => (plan ? (plan.frequency === 'yearly' ? plan.price / 12 : plan.price) : 0);
  const delta = target ? monthly(target) - monthly(current) : 0;
  const contract = list.length > 0 && list.every((plan) => !plan.canSubscribe);
  const confirmed = typed.trim().toLowerCase() === zone.name.toLowerCase();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (to && confirmed) change.mutate(to);
  }

  return <Modal title={t('bill_changeTitle', { name: zone.name })} description={t('bill_changeHint')} onClose={onClose} busy={change.isPending} dirty={Boolean(choice)}>
    {plans.isPending ? <div className="grid gap-2"><SkeletonBlock className="h-14" /><SkeletonBlock className="h-14" /><SkeletonBlock className="h-14" /></div>
      : plans.isError ? <ErrorNotice error={plans.error} retry={() => void plans.refetch()} />
        : <form className="grid gap-4" onSubmit={submit}>
          {contract && <Banner variant="default" description={t('bill_contractZone')} />}
          <fieldset className="grid gap-2" aria-label={t('bill_choosePlan')}>
            {list.map((plan) => <PlanOption key={plan.id} plan={plan} selected={plan.planId === choice}
              onSelect={() => { setChoice(plan.planId); change.reset(); }} />)}
          </fieldset>

          {target && current && differences && <div className="grid gap-3 rounded-lg bg-kumo-tint px-3 py-3 text-sm">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {downgrade ? <ArrowDownIcon size={15} aria-hidden className="text-kumo-warning" /> : <ArrowUpIcon size={15} aria-hidden className="text-kumo-brand" />}
              <PlanBadge id={current.planId ?? current.name} /><span aria-hidden>→</span><PlanBadge id={target.planId ?? target.name} />
              <span className="text-kumo-subtle">{price(current.price, current.currency, current.frequency)} → {price(target.price, target.currency, target.frequency)}</span>
              {delta !== 0 && <span className="font-medium tabular-nums">
                {t(delta > 0 ? 'bill_deltaMore' : 'bill_deltaLess', { amount: money(Math.abs(delta), target.currency) })}
              </span>}
            </p>
            {differences.quotas.length > 0 && <ul className="grid gap-1">
              {differences.quotas.map((quota) => <li key={quota.label} className="flex justify-between gap-3">
                <span>{t(quota.label)}</span>
                <span className="tabular-nums">{quota.from} → <strong className={quota.to < quota.from ? 'text-kumo-danger' : ''}>{quota.to}</strong></span>
              </li>)}
            </ul>}
            {differences.settings.length > 0 && <p>
              <span className="font-medium">{t(downgrade ? 'bill_settingsLost' : 'bill_settingsGained', { count: differences.settings.length })}</span>{' '}
              <span className="text-kumo-subtle">{differences.settings.map((id) => t('zs_' + id, { defaultValue: id })).join(t('bill_listSeparator'))}</span>
            </p>}
            <a className="inline-flex w-fit items-center gap-1 text-kumo-link hover:underline" href="https://www.cloudflare.com/plans/" target="_blank" rel="noopener noreferrer">
              {t('bill_comparePlans')}<ArrowSquareOutIcon size={13} aria-hidden />
            </a>
          </div>}

          {target && <p className={'flex gap-2 rounded-lg px-3 py-2.5 text-sm ' + (downgrade ? 'bg-kumo-warning-tint' : 'bg-kumo-info-tint')}>
            <WarningIcon size={16} className={'mt-0.5 flex-none ' + (downgrade ? 'text-kumo-warning' : 'text-kumo-brand')} aria-hidden />
            <span>{downgrade ? t(to === 'free' ? 'bill_downgradeFree' : 'bill_downgradeWarning') : t('bill_upgradeNote')}</span>
          </p>}

          {target && <Input label={t('typeToConfirm', { name: zone.name })} value={typed} autoComplete="off" spellCheck={false} data-unsaved-ignore
            onChange={(event) => setTyped(event.target.value)} />}
          <ErrorNotice error={change.error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose} disabled={change.isPending}>{t('cancel')}</Button>
            <Button type="submit" variant={downgrade ? 'destructive' : 'primary'} loading={change.isPending} disabled={!target || !confirmed}>
              {target ? t('bill_changeTo', { plan: target.name }) : t('bill_changePlan')}
            </Button>
          </div>
        </form>}
  </Modal>;
}
