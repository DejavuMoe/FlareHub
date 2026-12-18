/**
 * Sippy incremental migration of one bucket: while it is on, an object R2 does not have yet is fetched from the
 * source bucket (AWS S3 or Google Cloud Storage) on first request and copied into R2. Source credentials are
 * write-only: they go to Cloudflare once and are never shown again.
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { ArrowsLeftRightIcon, PauseIcon, PlayIcon } from '@phosphor-icons/react';
import { EnableR2SippySchema, type EnableR2SippyInput, type R2SippySourceProvider } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, Panel, PanelError, SkeletonRows } from '../../components/layout';
import { useCanWriteStorage } from '../../components/storage-ui';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { r2OpsApi, r2OpsKeys, type R2SippyStatus } from '../../lib/api-r2-ops';
import type { BucketRef } from '../../lib/api-storage';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { changeWithUndo } from '../../lib/undo';

type Destination = 'flarehub' | 'keys';

/** Reads `client_email` and `private_key` out of a pasted service account key file. */
function parseServiceAccount(text: string): { clientEmail: string; privateKey: string } | null {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    if (typeof json.client_email === 'string' && typeof json.private_key === 'string') return { clientEmail: json.client_email, privateKey: json.private_key };
  } catch {
    // not a key file
  }
  return null;
}

function EnableDialog({ accountId, bucket, onClose }: { accountId: string; bucket: BucketRef; onClose: () => void }) {
  const { t } = useTranslation();
  const support = useQuery({ queryKey: r2OpsKeys.multipart(accountId), queryFn: ({ signal }) => r2OpsApi.multipartSupport(accountId, signal), staleTime: Infinity });
  // Only the account's own API token: a Global API Key's dedicated R2 upload token serves multipart uploads alone.
  const tokenUsable = !support.data || support.data.via === 'credential';
  const [provider, setProvider] = useState<R2SippySourceProvider>('aws');
  const [sourceBucket, setSourceBucket] = useState('');
  const [region, setRegion] = useState('us-east-1');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [keyFile, setKeyFile] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [destination, setDestination] = useState<Destination>('flarehub');
  const [r2KeyId, setR2KeyId] = useState('');
  const [r2Secret, setR2Secret] = useState('');
  const mode: Destination = tokenUsable ? destination : 'keys';

  const values: EnableR2SippyInput = {
    source: provider === 'aws'
      ? { provider, bucket: sourceBucket, region, accessKeyId, secretAccessKey }
      : { provider, bucket: sourceBucket, clientEmail, privateKey },
    destination: mode === 'keys' ? { mode, accessKeyId: r2KeyId, secretAccessKey: r2Secret } : { mode },
  };
  const enable = useMutation({
    mutationFn: (input: EnableR2SippyInput) => r2OpsApi.enableSippy(accountId, bucket, input),
    onSuccess: (result) => {
      queryClient.setQueryData(r2OpsKeys.sippy(accountId, bucket), result);
      notify.success(t('r2x_sippyEnabled'), bucket.name);
      onClose();
    },
  });
  const check = useFormCheck(EnableR2SippySchema, values, enable.error);
  const dirty = Boolean(sourceBucket || accessKeyId || secretAccessKey || clientEmail || privateKey || r2KeyId || r2Secret);

  function onKeyFile(text: string) {
    setKeyFile(text);
    const parsed = parseServiceAccount(text);
    if (parsed) {
      setClientEmail(parsed.clientEmail);
      setPrivateKey(parsed.privateKey);
    }
  }

  return <Modal size="xl" title={t('r2x_sippyEnableTitle')} description={t('r2x_sippyEnableHint', { bucket: bucket.name })} busy={enable.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-5" noValidate onSubmit={check.submit((input) => enable.mutate(input))}>
      <fieldset className="grid gap-4">
        <legend className="mb-2 text-sm font-semibold">{t('r2x_sippySource')}</legend>
        <Segmented label={t('r2x_sippyProvider')} value={provider} onChange={setProvider} size="base"
          options={[{ value: 'aws', label: 'Amazon S3' }, { value: 'gcs', label: 'Google Cloud Storage' }]} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('r2x_sippySourceBucket')} value={sourceBucket} autoFocus spellCheck={false} autoComplete="off"
            placeholder={provider === 'aws' ? 'my-legacy-assets' : 'my-gcs-bucket'} {...check.field('source.bucket')}
            onChange={(event) => setSourceBucket(event.target.value)} />
          {provider === 'aws' && <Input label={t('r2x_sippyRegion')} value={region} spellCheck={false} autoComplete="off" placeholder="us-east-1"
            description={t('r2x_sippyRegionHint')} {...check.field('source.region')} onChange={(event) => setRegion(event.target.value)} />}
        </div>
        {provider === 'aws' ? <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('r2x_sippyAccessKeyId')} value={accessKeyId} spellCheck={false} autoComplete="off" placeholder="AKIA…"
            {...check.field('source.accessKeyId')} onChange={(event) => setAccessKeyId(event.target.value)} />
          <SensitiveInput label={t('r2x_sippySecretAccessKey')} value={secretAccessKey} onValueChange={setSecretAccessKey} autoComplete="new-password"
            {...check.field('source.secretAccessKey')} />
          <p className="text-sm text-kumo-subtle sm:col-span-2">{t('r2x_sippyAwsHint')}</p>
        </div> : <div className="grid gap-4">
          <InputArea label={t('r2x_sippyKeyFile')} className="fh-mono text-xs" rows={3} value={keyFile} spellCheck={false}
            description={t('r2x_sippyKeyFileHint')} onChange={(event) => onKeyFile(event.target.value)} />
          <Input label={t('r2x_sippyClientEmail')} value={clientEmail} spellCheck={false} autoComplete="off" placeholder="sippy@project.iam.gserviceaccount.com"
            {...check.field('source.clientEmail')} onChange={(event) => setClientEmail(event.target.value)} />
          <InputArea label={t('r2x_sippyPrivateKey')} className="fh-mono text-xs" rows={3} value={privateKey} spellCheck={false} autoComplete="off"
            placeholder="-----BEGIN PRIVATE KEY-----" {...check.field('source.privateKey')} onChange={(event) => setPrivateKey(event.target.value)} />
        </div>}
      </fieldset>

      <fieldset className="grid gap-3">
        <legend className="mb-2 text-sm font-semibold">{t('r2x_sippyDestination')}</legend>
        <Segmented label={t('r2x_sippyDestination')} value={mode} onChange={setDestination} disabled={!tokenUsable} size="base"
          options={[{ value: 'flarehub', label: t('r2x_sippyDestFlarehub') }, { value: 'keys', label: t('r2x_sippyDestKeys') }]} />
        <p className="text-sm text-kumo-subtle">{t(!tokenUsable ? 'r2x_sippyDestGlobalKey' : mode === 'flarehub' ? 'r2x_sippyDestFlarehubHint' : 'r2x_sippyDestKeysHint')}</p>
        {mode === 'keys' && <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('r2x_sippyR2KeyId')} value={r2KeyId} spellCheck={false} autoComplete="off" {...check.field('destination.accessKeyId')}
            onChange={(event) => setR2KeyId(event.target.value)} />
          <SensitiveInput label={t('r2x_sippyR2Secret')} value={r2Secret} onValueChange={setR2Secret} autoComplete="new-password" {...check.field('destination.secretAccessKey')} />
        </div>}
      </fieldset>

      <p className="text-sm text-kumo-subtle">{t('r2x_sippyWriteOnly')}</p>
      <ErrorNotice error={enable.error} fields={check.shownAt} />
      <FormActions submit={t('r2x_sippyEnable')} onClose={onClose} busy={enable.isPending} />
    </form>
  </Modal>;
}

const PROVIDER_LABELS: Record<string, string> = { aws: 'Amazon S3', gcs: 'Google Cloud Storage', s3: 'S3-compatible', azure: 'Azure Blob Storage' };

export function R2SippyTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const [enabling, setEnabling] = useState(false);
  const key = r2OpsKeys.sippy(accountId, bucket);
  const sippy = useQuery({ queryKey: key, queryFn: ({ signal }) => r2OpsApi.sippy(accountId, bucket, signal) });
  const status = sippy.data?.sippy;

  // Nothing is sent until the undo window has passed: turning Sippy back on would need the source credentials again.
  const disable = () => changeWithUndo<{ sippy: R2SippyStatus }>({
    queryKey: key,
    hide: () => ({ sippy: { enabled: false, source: null, destination: null } }),
    commit: () => r2OpsApi.disableSippy(accountId, bucket),
    message: t('r2x_sippyDisabled', { bucket: bucket.name }),
  });

  const source = status?.source;
  const sourceName = source ? source.bucket ?? source.container ?? source.bucketUrl ?? '—' : '—';
  return <Panel title={<span className="flex items-center gap-2"><ArrowsLeftRightIcon size={16} className="text-kumo-subtle" aria-hidden />{t('r2x_sippyTitle')}
    {status?.enabled && <Badge variant="success">{t('r2x_sippyOn')}</Badge>}</span>}
    description={t('r2x_sippyHint')}
    actions={canWrite && status && (status.enabled
      ? <Button size="sm" icon={PauseIcon} onClick={disable}>{t('r2x_sippyDisable')}</Button>
      : <Button size="sm" variant="primary" icon={PlayIcon} onClick={() => setEnabling(true)}>{t('r2x_sippyEnable')}</Button>)}>
    {sippy.isPending ? <SkeletonRows rows={3} columns={2} />
      : sippy.isError ? <PanelError error={sippy.error} retry={() => void sippy.refetch()} />
        : status?.enabled ? <div className="grid gap-3 p-4">
          <DetailList items={[
            [t('r2x_sippyProvider'), source ? PROVIDER_LABELS[source.provider] ?? source.provider : '—'],
            [t('r2x_sippySourceBucket'), <code className="text-xs break-all">{sourceName}</code>],
            source?.region ? [t('r2x_sippyRegion'), <code className="text-xs">{source.region}</code>] : null,
            [t('r2x_sippyWriter'), status.destination?.accessKeyId ? <code className="text-xs break-all">{status.destination.accessKeyId}</code> : '—'],
          ]} />
          <p className="text-sm text-kumo-subtle">{t('r2x_sippyOnHint')}</p>
          {!canWrite && <p className="text-xs text-kumo-subtle">{t('r2x_readOnly')}</p>}
        </div>
          : <EmptyState compact icon={ArrowsLeftRightIcon} title={t('r2x_sippyOff')} description={t('r2x_sippyOffHint')}
            action={canWrite ? <Button variant="primary" icon={PlayIcon} onClick={() => setEnabling(true)}>{t('r2x_sippyEnable')}</Button> : <span className="text-xs text-kumo-subtle">{t('r2x_readOnly')}</span>} />}
    {enabling && <EnableDialog accountId={accountId} bucket={bucket} onClose={() => setEnabling(false)} />}
  </Panel>;
}
