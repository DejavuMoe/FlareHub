import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { ArrowsClockwiseIcon, DownloadSimpleIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DateValue, ErrorNotice, Loading } from '../../components/ui';
import { CopyButton, Panel, downloadText } from '../../components/workbench-ui';
import { hotkey } from '../../lib/hotkeys';
import { TERRAFORM_SECTIONS, findZoneByCfId, terraformApi, zonesQuery, type TerraformSection } from '../../lib/api';

/** `cloudflare-<zone>.tf` with anything outside a conservative filename alphabet replaced. */
export function terraformFilename(zoneName: string) {
  return 'cloudflare-' + (zoneName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'zone') + '.tf';
}

export function TerraformTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const zones = useQuery(zonesQuery);
  const zoneName = findZoneByCfId(zones.data?.zones, zoneId)?.name ?? zoneId;
  const [sections, setSections] = useState<TerraformSection[]>([...TERRAFORM_SECTIONS]);
  const ordered = TERRAFORM_SECTIONS.filter((section) => sections.includes(section));
  const exported = useQuery({
    queryKey: ['zone', zoneId, 'terraform', ordered.join(',')],
    queryFn: ({ signal }) => terraformApi.export(zoneId, ordered, signal),
    // Read-only and cheap: the tab shows the HCL right away instead of an empty panel behind a button.
    enabled: ordered.length > 0,
    staleTime: 60_000,
    retry: false,
  });
  const data = exported.data;

  function toggle(section: TerraformSection, checked: boolean) {
    setSections((prev) => (checked ? [...new Set([...prev, section])] : prev.filter((item) => item !== section)));
  }

  return <>
    <Panel title={t('terraformExport')} description={t('terraformDescription')}
      actions={<Button size="sm" icon={ArrowsClockwiseIcon} disabled={!ordered.length} loading={exported.isFetching}
        {...hotkey('r')} onClick={() => void exported.refetch()}>
        {t('regenerate')}
      </Button>}>
      <fieldset className="flex flex-wrap gap-x-6 gap-y-2 p-3 sm:px-4">
        <legend className="sr-only">{t('terraformSections')}</legend>
        {TERRAFORM_SECTIONS.map((section) => <Checkbox key={section} label={t('tf_' + section)} checked={sections.includes(section)}
          onCheckedChange={(checked) => toggle(section, Boolean(checked))} />)}
      </fieldset>
      {!ordered.length && <div className="px-3 pb-3 sm:px-4"><Banner variant="alert" size="sm" description={t('terraformPickSection')} /></div>}
    </Panel>
    {ordered.length > 0 && <Panel
      title={<span className="flex flex-wrap items-center gap-2">
        <code>{terraformFilename(zoneName)}</code>
        {data && <Badge variant="info">{t('resourceCount', { count: data.resourceCount })}</Badge>}
      </span>}
      description={data ? <>{t('generatedAt')} <DateValue value={data.generatedAt} /></> : undefined}
      actions={data && <>
        <CopyButton text={data.hcl} label={t('copyHcl')} />
        <Button size="sm" icon={DownloadSimpleIcon} onClick={() => downloadText(terraformFilename(zoneName), data.hcl)}>
          {t('downloadTf', { file: terraformFilename(zoneName) })}
        </Button>
      </>}>
      {exported.isPending && exported.isFetching ? <Loading />
        : exported.isError ? <div className="p-3 sm:p-4"><ErrorNotice error={exported.error} retry={() => void exported.refetch()} /></div>
          : data && <div className="grid gap-2 p-3 sm:p-4">
            <p className="text-xs text-kumo-subtle">{t('terraformImportHint')}</p>
            <pre className="code-block max-h-[40rem] overflow-auto text-xs" role="region" aria-label={t('terraformHcl')} tabIndex={0}>{data.hcl}</pre>
          </div>}
    </Panel>}
  </>;
}
