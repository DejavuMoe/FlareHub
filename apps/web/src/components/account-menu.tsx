import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { BuildingsIcon, CaretUpDownIcon, CheckIcon, KeyIcon } from '@phosphor-icons/react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { isAccountPage, rememberAccount, useAccountSelection, useOpenZone } from '../lib/account-context';
import type { Principal } from '../lib/api';
import { useCommands } from '../lib/commands';
import { can } from '../lib/permissions';

/** Whether the top bar shows an account for this page: account pages switch it, a zone page names its own. */
export function useAccountMenuShown() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { zone } = useOpenZone();
  return isAccountPage(pathname) || Boolean(zone);
}

/**
 * The account in the top bar, first in the breadcrumb. On an account page (Workers, Pages, KV, D1, R2, Tunnels) it
 * switches the page's account, which the next account page keeps; in a zone it names the zone's account and links to
 * that account's zones. Other pages work across accounts and show none.
 */
export function AccountMenu({ user }: { user: Principal }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const requested = useRouterState({
    select: (state) => {
      const value = (state.location.search as { account?: unknown }).account;
      return typeof value === 'string' ? value : undefined;
    },
  });
  const onAccountPage = isAccountPage(pathname);
  const { list, account } = useAccountSelection(onAccountPage ? requested : undefined);
  const { zone } = useOpenZone();

  // An account's resources differ from the last one's: the open item, view, filter and order do not carry over.
  const switchTo = (accountId: string) => {
    rememberAccount(accountId);
    void navigate({ to: pathname, search: { account: accountId } as never });
  };

  useCommands(onAccountPage ? list.filter((item) => item.cfAccountId !== account?.cfAccountId).map((item) => ({
    id: 'account.switch.' + item.cfAccountId, title: t('acm_switchTo', { name: item.name }), icon: BuildingsIcon,
    keywords: `account switch ${item.name} 账户 切换`, run: () => switchTo(item.cfAccountId),
  })) : []);

  if (!onAccountPage) {
    if (!zone) return null;
    const name = zone.accountName ?? zone.cfAccountId;
    return <Link to="/" search={{ account: zone.cfAccountId }} className="fh-account-trigger" data-tip={t('acm_zonesOf', { name })}>
      <BuildingsIcon size={15} aria-hidden />
      <span className="truncate">{name}</span>
    </Link>;
  }
  if (!account) return null;

  return <DropdownMenu>
    <DropdownMenu.Trigger render={(props) => <button {...props} type="button" className="fh-account-trigger"
      aria-label={t('acm_label', { name: account.name })}>
      <BuildingsIcon size={15} aria-hidden />
      <span className="truncate">{account.name}</span>
      <CaretUpDownIcon size={13} aria-hidden className="shrink-0 text-kumo-subtle" />
    </button>} />
    <DropdownMenu.Content align="start" className="max-h-[min(28rem,70vh)] min-w-60 overflow-y-auto">
      <DropdownMenu.RadioGroup value={account.cfAccountId} onValueChange={(value) => {
        if (typeof value === 'string' && value !== account.cfAccountId) switchTo(value);
      }}>
        <DropdownMenu.Label>{t('accounts')}</DropdownMenu.Label>
        {/* Choosing an account is the whole errand: the menu closes with it. */}
        {list.map((item) => <DropdownMenu.RadioItem key={item.cfAccountId} value={item.cfAccountId} closeOnClick>
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          <DropdownMenu.RadioItemIndicator className="ml-3"><CheckIcon size={14} aria-hidden /></DropdownMenu.RadioItemIndicator>
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      {can(user, 'credential:manage') && <>
        <DropdownMenu.Separator />
        {/* Accounts come from the credentials FlareHub holds. */}
        <DropdownMenu.Item icon={KeyIcon} onClick={() => void navigate({ to: '/credentials' })}>{t('acm_add')}</DropdownMenu.Item>
      </>}
    </DropdownMenu.Content>
  </DropdownMenu>;
}
