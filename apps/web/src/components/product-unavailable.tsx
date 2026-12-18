import { ProhibitInsetIcon } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from './layout';

/**
 * A developer product Cloudflare refuses on this account (not enabled, a plan without it, or a credential without its
 * permission): explained as a state of the account, not shown as an error. `notSubscribed`: Cloudflare's answer says
 * the account has no subscription to it (Images, Stream), so the page says that instead of listing the possibilities.
 */
export function ProductUnavailable({ product, message, notSubscribed = false }: { product: string; message: string; notSubscribed?: boolean }) {
  const { t } = useTranslation();
  return <div className="panel">
    <EmptyState icon={ProhibitInsetIcon} title={t(notSubscribed ? 'dp_notSubscribed' : 'dp_unavailable', { product })}
      description={<>
        <span className="block">{t(notSubscribed ? 'dp_notSubscribedHint' : 'dp_unavailableHint', { product })}</span>
        <span className="mt-2 block font-mono text-xs text-kumo-subtle">{message}</span>
      </>} />
  </div>;
}
