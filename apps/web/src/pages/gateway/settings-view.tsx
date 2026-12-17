import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { GatewaySettingsPatchSchema, type GatewaySettings, type GatewaySettingsPatch } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, PanelError, SkeletonBlock } from '../../components/layout';
import { ErrorNotice } from '../../components/ui';
import { Panel, SettingRow, formatValue } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { gatewayApi, gatewayKeys } from '../../lib/api-gateway';
import { useFormCheck } from '../../lib/form-check';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { notifyWithUndo } from '../../lib/undo';

type Toggle = 'tlsDecrypt' | 'activityLog' | 'protocolDetection' | 'urlBrowserIsolationEnabled' | 'nonIdentityEnabled';

/** The settings with one toggle changed, as the page shows them until Cloudflare answers. */
function toggled(settings: GatewaySettings, key: Toggle, on: boolean): GatewaySettings {
  if (key === 'urlBrowserIsolationEnabled' || key === 'nonIdentityEnabled') {
    return { ...settings, browserIsolation: { urlBrowserIsolationEnabled: false, nonIdentityEnabled: false, ...settings.browserIsolation, [key]: on } };
  }
  return { ...settings, [key]: on };
}

const patchOf = (key: Toggle, on: boolean): GatewaySettingsPatch =>
  key === 'urlBrowserIsolationEnabled' || key === 'nonIdentityEnabled' ? { browserIsolation: { [key]: on } } : { [key]: on };

function BlockPageForm({ accountId, settings, canWrite }: { accountId: string; settings: GatewaySettings; canWrite: boolean }) {
  const { t } = useTranslation();
  const page = settings.blockPage;
  const [name, setName] = useState(page.name);
  const [headerText, setHeaderText] = useState(page.headerText);
  const [footerText, setFooterText] = useState(page.footerText);
  const [mailtoAddress, setMailtoAddress] = useState(page.mailtoAddress);
  const [backgroundColor, setBackgroundColor] = useState(page.backgroundColor);
  const values = { blockPage: { name, headerText, footerText, mailtoAddress, backgroundColor } };
  const dirty = name !== page.name || headerText !== page.headerText || footerText !== page.footerText || mailtoAddress !== page.mailtoAddress
    || backgroundColor !== page.backgroundColor;
  const save = useMutation({
    mutationFn: (patch: GatewaySettingsPatch) => gatewayApi.patchSettings(accountId, patch),
    onSuccess: ({ settings: saved }) => {
      queryClient.setQueryData(gatewayKeys.settings(accountId), { settings: saved });
      notify.success(t('saved'), t('gw_blockPage'));
    },
  });
  const check = useFormCheck(GatewaySettingsPatchSchema, values, save.error);
  const locked = !canWrite || page.readOnly;
  return <form className="grid gap-3 p-4" noValidate onSubmit={check.submit((patch) => save.mutate(patch))}>
    {page.mode === 'redirect_uri' && <p className="m-0 text-sm text-kumo-subtle">{t('gw_blockPageRedirects', { uri: page.targetUri })}</p>}
    <fieldset disabled={locked} className="m-0 grid min-w-0 gap-3 border-0 p-0 sm:grid-cols-2">
      <Input label={t('gw_blockPageName')} value={name} onChange={(event) => setName(event.target.value)} {...check.field('blockPage.name')} />
      <Input label={t('gw_blockPageHeader')} value={headerText} onChange={(event) => setHeaderText(event.target.value)} {...check.field('blockPage.headerText')} />
      <Input label={t('gw_blockPageFooter')} value={footerText} onChange={(event) => setFooterText(event.target.value)} {...check.field('blockPage.footerText')} />
      <Input label={t('gw_blockPageMailto')} type="email" value={mailtoAddress} placeholder="it@example.com" onChange={(event) => setMailtoAddress(event.target.value)}
        {...check.field('blockPage.mailtoAddress')} />
      <div className="grid gap-1.5">
        <Input label={t('gw_blockPageColor')} value={backgroundColor} placeholder="#1f2937" className="fh-mono text-xs"
          onChange={(event) => setBackgroundColor(event.target.value)} {...check.field('blockPage.backgroundColor')} />
      </div>
      {/^#[0-9a-f]{6}$/i.test(backgroundColor) && <div className="flex items-end pb-2">
        <span className="flex items-center gap-2 text-xs text-kumo-subtle">
          <span className="size-6 rounded-md ring ring-kumo-hairline" style={{ background: backgroundColor }} aria-hidden />{t('gw_colorPreview')}
        </span>
      </div>}
    </fieldset>
    <ErrorNotice error={save.error} fields={check.shownAt} />
    {!locked && <div className="flex justify-end gap-2">
      {dirty && <Button type="button" onClick={() => {
        setName(page.name); setHeaderText(page.headerText); setFooterText(page.footerText); setMailtoAddress(page.mailtoAddress); setBackgroundColor(page.backgroundColor);
      }} disabled={save.isPending}>{t('gw_reset')}</Button>}
      <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
    </div>}
  </form>;
}

export function SettingsView({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const key = gatewayKeys.settings(accountId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => gatewayApi.settings(accountId, signal) });

  const toggle = useMutation(optimistic(key, (data: { settings: GatewaySettings }, v: { key: Toggle; on: boolean }) => ({ settings: toggled(data.settings, v.key, v.on) }), {
    mutationFn: (v) => gatewayApi.patchSettings(accountId, patchOf(v.key, v.on)),
    failed: t('gw_settingFailed'),
    onSuccess: (_result, v) => notifyWithUndo(t(v.on ? 'gw_settingOn' : 'gw_settingOff', { name: t('gw_set_' + v.key) }), () => toggle.mutate({ key: v.key, on: !v.on })),
  }));

  if (query.isPending) return <div className="grid gap-4"><SkeletonBlock className="h-48 rounded-xl" /><SkeletonBlock className="h-64 rounded-xl" /></div>;
  if (query.isError) return <div className="panel"><PanelError error={query.error} retry={() => void query.refetch()} /></div>;
  const settings = query.data.settings;

  // `note` explains a dependency (not an error), so it reads as a caution under the hint rather than in red.
  const row = (setting: Toggle, checked: boolean, note?: string) => <SettingRow label={t('gw_set_' + setting)}
    description={<>{t('gw_setHint_' + setting)}{note && <span className="mt-1 block font-medium text-kumo-warning">{note}</span>}</>}>
    <Switch size="sm" aria-label={t('gw_set_' + setting)} checked={checked} disabled={!canWrite} onCheckedChange={(on) => toggle.mutate({ key: setting, on })} />
  </SettingRow>;
  const isolationNeedsTls = settings.browserIsolation?.urlBrowserIsolationEnabled === true;

  return <div className="grid gap-4">
    <Panel title={t('gw_inspection')} description={t('gw_inspectionHint')}>
      {row('tlsDecrypt', settings.tlsDecrypt, settings.tlsDecrypt && isolationNeedsTls ? t('gw_tlsNeededByIsolation') : undefined)}
      {row('protocolDetection', settings.protocolDetection)}
      {row('activityLog', settings.activityLog)}
    </Panel>
    {settings.browserIsolation && <Panel title={t('gw_isolation')} description={t('gw_isolationHint')}>
      {row('urlBrowserIsolationEnabled', settings.browserIsolation.urlBrowserIsolationEnabled, !settings.tlsDecrypt ? t('gw_isolationNeedsTls') : undefined)}
      {row('nonIdentityEnabled', settings.browserIsolation.nonIdentityEnabled)}
    </Panel>}
    <Panel title={t('gw_blockPage')} description={t(settings.blockPage.readOnly ? 'gw_blockPageShared' : 'gw_blockPageHint')}>
      <SettingRow label={t('gw_set_blockPage')} description={t('gw_setHint_blockPage')}>
        <BlockPageSwitch accountId={accountId} settings={settings} disabled={!canWrite || settings.blockPage.readOnly} />
      </SettingRow>
      {settings.blockPage.enabled && <BlockPageForm key={JSON.stringify(settings.blockPage)} accountId={accountId} settings={settings} canWrite={canWrite} />}
    </Panel>
    {settings.other.length > 0 && <Panel title={t('gw_otherSettingsTitle')} description={t('gw_otherSettingsHint')}>
      <div className="px-4 py-3">
        <DetailList items={settings.other.map(({ key: name, value }) => [<code key={name} className="font-mono text-xs">{name}</code>,
          <code key={name + ':v'} className="block font-mono text-xs break-all text-kumo-subtle">{formatValue(value)}</code>])} />
      </div>
    </Panel>}
  </div>;
}

function BlockPageSwitch({ accountId, settings, disabled }: { accountId: string; settings: GatewaySettings; disabled: boolean }) {
  const { t } = useTranslation();
  const key = gatewayKeys.settings(accountId);
  const change = useMutation(optimistic(key, (data: { settings: GatewaySettings }, on: boolean) => ({ settings: { ...data.settings, blockPage: { ...data.settings.blockPage, enabled: on } } }), {
    mutationFn: (on: boolean) => gatewayApi.patchSettings(accountId, { blockPage: { enabled: on } }),
    failed: t('gw_settingFailed'),
    onSuccess: (_result, on) => notifyWithUndo(t(on ? 'gw_settingOn' : 'gw_settingOff', { name: t('gw_set_blockPage') }), () => change.mutate(!on)),
  }));
  return <Switch size="sm" aria-label={t('gw_set_blockPage')} checked={settings.blockPage.enabled} disabled={disabled} onCheckedChange={(on) => change.mutate(on)} />;
}
