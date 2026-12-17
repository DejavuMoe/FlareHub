import { WorkersSubdomainSchema } from '@flarehub/shared';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { GlobeIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCanWriteCompute } from '../../components/compute-ui';
import { ErrorNotice, Modal } from '../../components/ui';
import { queryClient } from '../../lib/api';
import { computeKeys } from '../../lib/api-compute';
import { workerBindingApi } from '../../lib/api-worker-bindings';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';

/**
 * Registers or changes the account's `<subdomain>.workers.dev`. Changing it moves every Worker's workers.dev and
 * preview URLs at once and the old ones stop answering, so a change asks for the current subdomain to be typed.
 */
export function WorkersSubdomainDialog({ accountId, current, onClose }: { accountId: string; current: string | null; onClose: () => void }) {
  const { t } = useTranslation();
  const [subdomain, setSubdomain] = useState(current ?? '');
  const [typed, setTyped] = useState('');
  const save = useMutation({
    mutationFn: (value: string) => workerBindingApi.setAccountSubdomain(accountId, value),
    onSuccess: (result) => {
      queryClient.setQueryData(computeKeys.workersSubdomain(accountId), result);
      // Every Worker's URL changed with it.
      void queryClient.invalidateQueries({ queryKey: ['compute', accountId] });
      notify.success(t(current ? 'wb_subdomainChanged' : 'wb_subdomainCreated', { url: `${result.subdomain}.workers.dev` }));
      onClose();
    },
  });
  const check = useFormCheck(WorkersSubdomainSchema, { subdomain }, save.error);
  const next = subdomain.trim().toLowerCase();
  const unchanged = Boolean(current) && next === current;
  const confirmed = !current || typed === current;
  return <Modal title={t(current ? 'wb_subdomainChangeTitle' : 'wb_subdomainCreateTitle')} description={t('wb_subdomainHelp')} busy={save.isPending}
    onClose={onClose} dirty={next !== (current ?? '')}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((data) => { if (confirmed && !unchanged) save.mutate(data.subdomain); })}>
      <Input label={t('wb_subdomain')} value={subdomain} autoFocus autoComplete="off" spellCheck={false} maxLength={63} placeholder="my-team"
        onChange={(event) => setSubdomain(event.target.value)} {...check.field('subdomain')}
        description={<span className="fh-mono break-all">{`https://<worker>.${next || 'my-team'}.workers.dev`}</span>} />
      {current && <>
        <Banner variant="error" size="sm" title={t('wb_subdomainBreakTitle')}
          description={t('wb_subdomainBreak', { current: `${current}.workers.dev` })} />
        <Input label={t('typeToConfirm', { name: current })} value={typed} autoComplete="off" spellCheck={false} data-unsaved-ignore
          onChange={(event) => setTyped(event.target.value)} />
      </>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant={current ? 'destructive' : 'primary'} loading={save.isPending} disabled={!confirmed || unchanged}>
          {t(current ? 'wb_subdomainChange' : 'wb_subdomainCreate')}
        </Button>
      </div>
    </form>
  </Modal>;
}

/** The account's workers.dev subdomain as a toolbar control: shows it, and lets writers set it up or change it. */
export function WorkersSubdomainButton({ accountId, subdomain, loaded }: { accountId: string; subdomain: string | null; loaded: boolean }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [open, setOpen] = useState(false);
  if (!loaded) return null;
  const label = subdomain ? `${subdomain}.workers.dev` : t('wb_subdomainNone');
  return <>
    {canWrite
      ? <Button size="sm" variant="ghost" icon={subdomain ? PencilSimpleIcon : GlobeIcon} title={t('cmp_accountSubdomainHelp')} onClick={() => setOpen(true)}>
        <span className={subdomain ? 'fh-mono' : undefined}>{subdomain ? label : t('wb_subdomainSetUp')}</span>
      </Button>
      : <span className="hidden items-center gap-1.5 text-xs text-kumo-subtle md:inline-flex" title={t('cmp_accountSubdomainHelp')}>
        <GlobeIcon size={14} aria-hidden /><span className={subdomain ? 'fh-mono' : undefined}>{label}</span>
      </span>}
    {open && <WorkersSubdomainDialog accountId={accountId} current={subdomain} onClose={() => setOpen(false)} />}
  </>;
}
