import { ProhibitInsetIcon } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from './layout';

/**
 * A developer product Cloudflare refuses on this account (not enabled, a plan without it, or a credential without its
 * permission): explained as a state of the account, not shown as an error.
 */
export function ProductUnavailable({ product, message }: { product: string; message: string }) {
  const { t } = useTranslation();
  return <div className="panel">
    <EmptyState icon={ProhibitInsetIcon} title={t('dp_unavailable', { product })}
      description={<>
        <span className="block">{t('dp_unavailableHint', { product })}</span>
        <span className="mt-2 block font-mono text-xs text-kumo-subtle">{message}</span>
      </>} />
  </div>;
}
