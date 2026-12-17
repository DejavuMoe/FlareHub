import { Button } from '@cloudflare/kumo/components/button';
import { PlusIcon } from '@phosphor-icons/react';
import { getRouteApi } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AccountPage } from '../components/platform-ui';
import { LOGPUSH_WRITE, LogpushJobsPanel } from './logpush-jobs';

const route = getRouteApi('/_app/logpush');

/** Account-level Logpush jobs (audit logs, Workers trace events, Zero Trust datasets). Zone jobs live under Analytics → Logs. */
export function LogpushPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_logpush')} description={t('lp_pageDescription')} account={search.account} needs={[LOGPUSH_WRITE.account]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('lp_create')}</Button>}>
    {(accountId) => <LogpushJobsPanel owner={{ scope: 'account', id: accountId }} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
