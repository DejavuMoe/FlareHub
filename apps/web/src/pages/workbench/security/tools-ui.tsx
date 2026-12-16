import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { QuotaBar } from '../../../components/rules-ui';
import type { PlanId } from '../../../lib/api';

/** A long value (a user agent, a URL list) cut down for a toast or an aria label. */
export function shorten(text: string, max = 48) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** "3 of 10 rules on the Free plan" with a bar; at the limit it says what to do instead. */
export function ToolQuota({ used, limit, plan }: { used: number; limit: number; plan: PlanId }) {
  const { t } = useTranslation();
  const full = used >= limit;
  return <span className="ml-auto inline-flex items-center gap-2.5 text-xs" title={full ? t('ft_quotaFull', { limit }) : undefined}>
    <span className={'tabular ' + (full ? 'text-kumo-warning' : 'text-kumo-subtle')}>
      {t('ft_quota', { used, limit, plan: t(plan) })}{full && ' · ' + t('ft_quotaReached')}
    </span>
    <span className="w-20"><QuotaBar used={used} limit={limit} label={t('ft_quota', { used, limit, plan: t(plan) })} /></span>
  </span>;
}

/** Cloudflare's advice under each tool, with a link to the zone's custom rules. */
export function CustomRulesTip({ zoneId, text }: { zoneId: string; text: string }) {
  const { t } = useTranslation();
  return <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
    {text}{' '}
    <Link to="/zones/$zoneId" params={{ zoneId }} search={{ tab: 'rulesets' }} className="text-kumo-link hover:underline">{t('fw_openCustomRules')}</Link>
  </p>;
}
