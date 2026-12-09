import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowSquareOutIcon, FloppyDiskIcon, KeyIcon, PlusIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TypedConfirm } from '../../components/layout';
import { CommandBlock, DialogActions, notifyError } from '../../components/network-ui';
import { ErrorNotice, Modal } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { netApi, netKeys, tunnelTarget, type Tunnel } from '../../lib/api-network';
import { notify } from '../../lib/toast';

const NAME_MAX = 255;

export function CreateTunnelDialog({ accountId, onClose, onCreated }: {
  accountId: string;
  onClose: () => void;
  onCreated: (tunnel: Tunnel) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => netApi.createTunnel(accountId, name.trim()),
    onSuccess: ({ tunnel }) => {
      notify.success(t('net_tunnelCreated', { name: tunnel.name }));
      void queryClient.invalidateQueries({ queryKey: netKeys.account(accountId) });
      onCreated(tunnel);
    },
  });
  return <Modal title={t('net_createTunnel')} description={t('net_createTunnelDescription')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); if (name.trim()) create.mutate(); }}>
      <Input label={t('net_tunnelName')} description={t('net_tunnelNameHint')} value={name} maxLength={NAME_MAX} required autoFocus
        placeholder="home-lab" autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} />
      <ErrorNotice error={create.error} />
      <DialogActions submit={t('net_createTunnelSubmit')} icon={PlusIcon} onClose={onClose} busy={create.isPending} disabled={!name.trim()} />
    </form>
  </Modal>;
}

export function RenameTunnelDialog({ accountId, tunnel, onClose }: { accountId: string; tunnel: Tunnel; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(tunnel.name);
  const rename = useMutation({
    mutationFn: () => netApi.renameTunnel(accountId, tunnel.id, name.trim()),
    onSuccess: ({ tunnel: next }) => {
      notify.success(t('net_tunnelRenamed', { name: next.name }));
      queryClient.setQueryData(netKeys.tunnel(accountId, tunnel.id), { tunnel: next });
      void queryClient.invalidateQueries({ queryKey: netKeys.account(accountId) });
      onClose();
    },
  });
  const unchanged = name.trim() === tunnel.name;
  return <Modal title={t('net_renameTunnel')} busy={rename.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); if (name.trim() && !unchanged) rename.mutate(); }}>
      <Input label={t('net_tunnelName')} value={name} maxLength={NAME_MAX} required autoFocus autoComplete="off" spellCheck={false}
        onChange={(event) => setName(event.target.value)} />
      <ErrorNotice error={rename.error} />
      <DialogActions submit={t('save')} icon={FloppyDiskIcon} onClose={onClose} busy={rename.isPending} disabled={!name.trim() || unchanged} />
    </form>
  </Modal>;
}

export function DeleteTunnelDialog({ accountId, tunnel, onClose, onDeleted }: {
  accountId: string;
  tunnel: Tunnel;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const [cleanup, setCleanup] = useState(true);
  const remove = useMutation({
    mutationFn: () => netApi.deleteTunnel(accountId, tunnel.id, cleanup),
    onSuccess: () => {
      notify.success(t('net_tunnelDeleted', { name: tunnel.name }));
      queryClient.removeQueries({ queryKey: netKeys.tunnel(accountId, tunnel.id) });
      void queryClient.invalidateQueries({ queryKey: netKeys.account(accountId) });
      onDeleted();
    },
  });
  return <TypedConfirm title={t('net_deleteTunnelTitle', { name: tunnel.name })} name={tunnel.name} action={t('delete')}
    busy={remove.isPending} error={remove.error} onClose={onClose} onConfirm={() => remove.mutate()}
    description={<div className="grid gap-3">
      <p>{t('net_deleteTunnelPrompt')}</p>
      <p className="text-xs text-kumo-subtle">{t('net_deleteTunnelDnsNote', { target: tunnelTarget(tunnel.id) })}</p>
      <Checkbox label={t('net_deleteTunnelCleanup')} checked={cleanup} onCheckedChange={(checked) => setCleanup(Boolean(checked))} />
    </div>} />;
}

type Platform = 'docker' | 'service' | 'windows' | 'run';

const COMMANDS: Record<Platform, (token: string) => string> = {
  docker: (token) => `docker run -d --name cloudflared --restart unless-stopped cloudflare/cloudflared:latest tunnel --no-autoupdate run --token ${token}`,
  service: (token) => `sudo cloudflared service install ${token}`,
  windows: (token) => `cloudflared.exe service install ${token}`,
  run: (token) => `cloudflared tunnel --no-autoupdate run --token ${token}`,
};

const DOWNLOADS_URL = 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

/**
 * Connector install commands. The token is fetched only when the user asks for it, kept in this dialog's state
 * (never in the query cache) and shown masked unless revealed; copying always copies the full command.
 */
export function InstallConnectorDialog({ accountId, tunnel, onClose }: { accountId: string; tunnel: Tunnel; onClose: () => void }) {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState<Platform>('docker');
  const [reveal, setReveal] = useState(false);
  const token = useMutation({
    mutationFn: () => netApi.tunnelToken(accountId, tunnel.id),
    onError: (error) => notifyError(t('net_tokenFailed'), error),
  });
  const value = token.data?.token;
  const masked = value ? `${value.slice(0, 6)}${'•'.repeat(12)}${value.slice(-4)}` : '<TOKEN>';
  const shown = value && reveal ? value : masked;
  return <Modal size="xl" title={t('net_installConnectorTitle', { name: tunnel.name })} description={t('net_installConnectorDescription')} onClose={onClose}>
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented label={t('net_platform')} value={platform} onChange={setPlatform} options={[
          { value: 'docker', label: 'Docker' },
          { value: 'service', label: t('net_platformService') },
          { value: 'windows', label: 'Windows' },
          { value: 'run', label: t('net_platformRun') },
        ]} />
        <a href={DOWNLOADS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
          {t('net_downloadCloudflared')}<ArrowSquareOutIcon size={13} aria-hidden />
        </a>
      </div>
      <p className="text-sm text-kumo-subtle">{t(`net_platformHint_${platform}`)}</p>
      {value
        ? <CommandBlock display={COMMANDS[platform](shown)} copyText={COMMANDS[platform](value)} />
        : <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-kumo-line p-4">
          <span className="text-sm text-kumo-subtle">{t('net_tokenOnDemand')}</span>
          <Button variant="primary" icon={KeyIcon} loading={token.isPending} onClick={() => token.mutate()}>{t('net_getToken')}</Button>
        </div>}
      {value && <div className="flex flex-wrap items-center justify-between gap-3">
        <Switch label={t('net_showToken')} checked={reveal} onCheckedChange={setReveal} />
        <span className="text-xs text-kumo-subtle">{t('net_tokenCopyHint')}</span>
      </div>}
      <Banner variant="alert" size="sm" description={t('net_tokenWarning')} />
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}
