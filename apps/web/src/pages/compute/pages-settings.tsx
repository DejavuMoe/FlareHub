import { FORMATS } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { BroomIcon, FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CompatDateField, CompatFlagsField, sourceLabel, Trunc, useCanWriteCompute, VarTypeBadge, VarValue } from '../../components/compute-ui';
import { DetailList, Panel, RowActions } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { Segmented, SettingRow } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  computeApi, computeKeys, invalidateProject, type PagesEnv, type PagesEnvVarItem, type PagesProjectDetail, type PagesProjectPatch,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { DataTable } from '../../components/data-table';
import { GitSourcePanel } from './pages-git';

type PagesVarKind = 'plain_text' | 'secret_text';

/** Mutations of the project return the updated detail: write it to the cache, then refresh the lists. */
function useProjectMutation<T>(accountId: string, name: string, fn: (input: T) => Promise<{ project: PagesProjectDetail } | unknown>,
  success: (input: T) => string, onDone?: () => void) {
  return useMutation({
    mutationFn: fn,
    onSuccess: (result, input) => {
      if (result && typeof result === 'object' && 'project' in result) {
        queryClient.setQueryData(computeKeys.project(accountId, name, 'detail'), result);
      }
      void invalidateProject(accountId, name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.pages(accountId) });
      notify.success(success(input));
      onDone?.();
    },
  });
}

function EnvSwitch({ value, onChange }: { value: PagesEnv; onChange: (env: PagesEnv) => void }) {
  const { t } = useTranslation();
  return <Segmented label={t('environment')} value={value} onChange={onChange} options={[
    { value: 'production', label: t('cmp_envProduction') },
    { value: 'preview', label: t('cmp_envPreview') },
  ]} />;
}

// =======================================================================================
// General & build
// =======================================================================================

function GeneralPanel({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const initial = project.productionBranch ?? '';
  const [branch, setBranch] = useState(initial);
  const dirty = branch.trim() !== '' && branch.trim() !== initial;
  const save = useProjectMutation(accountId, project.name, () => computeApi.updateProject(accountId, project.name, { productionBranch: branch.trim() }),
    () => t('cmp_productionBranchSaved'));
  const source = project.source;
  return <Panel title={t('cmp_general')} description={t('cmp_generalHelp')}>
    <div className="grid gap-5 p-4">
      <DetailList items={[
        [t('source'), sourceLabel(project, t)],
        project.subdomain ? [t('cmp_pagesDevDomain'), <span className="fh-mono">{project.subdomain}</span>] : null,
        project.framework ? [t('cmp_framework'), project.framework] : null,
        [t('cmp_functions'), project.usesFunctions ? t('cmp_functionsEnabled') : t('cmp_functionsNone')],
        source?.type ? [t('cmp_previewDeployments'), source.previewDeploymentSetting ?? '—'] : null,
        [t('created'), <IsoDate value={project.createdOn} />],
      ]} />
      <form className="grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty) save.mutate(undefined); }}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,22rem)_auto] sm:items-end">
          <Input label={t('cmp_productionBranch')} value={branch} required maxLength={255} spellCheck={false} autoComplete="off"
            disabled={!canWrite} onChange={(event) => setBranch(event.target.value)}
            description={source?.type ? t('cmp_productionBranchGitHelp') : t('cmp_productionBranchHelp')} />
          {canWrite && <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}
            className="w-fit sm:mb-6">{t('save')}</Button>}
        </div>
        <ErrorNotice error={save.error} />
      </form>
    </div>
    <UnsavedChangesGuard dirty={branch.trim() !== initial} busy={save.isPending} />
  </Panel>;
}

function BuildPanel({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const build = project.buildConfig;
  const git = Boolean(project.source?.type);
  const [command, setCommand] = useState(build.buildCommand ?? '');
  const [output, setOutput] = useState(build.destinationDir ?? '');
  const [root, setRoot] = useState(build.rootDir ?? '');
  const [caching, setCaching] = useState(build.buildCaching === true);
  const patch: NonNullable<PagesProjectPatch['buildConfig']> = {};
  if (command !== (build.buildCommand ?? '')) patch.buildCommand = command;
  if (output !== (build.destinationDir ?? '')) patch.destinationDir = output;
  if (root !== (build.rootDir ?? '')) patch.rootDir = root;
  if (caching !== (build.buildCaching === true)) patch.buildCaching = caching;
  const dirty = Object.keys(patch).length > 0;
  const editable = canWrite && git;
  const save = useProjectMutation(accountId, project.name, () => computeApi.updateProject(accountId, project.name, { buildConfig: patch }),
    () => t('cmp_buildConfigSaved'));
  return <Panel title={t('cmp_buildConfig')} description={git ? t('cmp_buildConfigHelp') : t('cmp_buildConfigDirectUpload')}>
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty && editable) save.mutate(undefined); }}>
      <div className="grid gap-4 p-4 2xl:grid-cols-3 [&>*]:min-w-0">
        <Input label={t('cmp_buildCommand')} value={command} placeholder="npm run build" disabled={!editable} spellCheck={false} autoComplete="off"
          maxLength={1000} className="fh-mono" onChange={(event) => setCommand(event.target.value)} />
        <Input label={t('cmp_outputDir')} value={output} placeholder="dist" disabled={!editable} spellCheck={false} autoComplete="off"
          maxLength={1000} className="fh-mono" onChange={(event) => setOutput(event.target.value)} />
        <Input label={t('cmp_rootDir')} value={root} placeholder="/" disabled={!editable} spellCheck={false} autoComplete="off"
          maxLength={1000} className="fh-mono" onChange={(event) => setRoot(event.target.value)} />
      </div>
      <SettingRow label={t('cmp_buildCaching')} description={t('cmp_buildCachingHelp')}>
        <Switch aria-label={t('cmp_buildCaching')} checked={caching} disabled={!editable} onCheckedChange={setCaching} />
      </SettingRow>
      {editable && <div className="grid gap-3 p-4">
        <ErrorNotice error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={!dirty || save.isPending} onClick={() => {
            setCommand(build.buildCommand ?? ''); setOutput(build.destinationDir ?? ''); setRoot(build.rootDir ?? ''); setCaching(build.buildCaching === true);
          }}>{t('cmp_discard')}</Button>
          <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
        </div>
      </div>}
    </form>
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </Panel>;
}

// =======================================================================================
// Variables & secrets
// =======================================================================================

function PagesVariableDialog({ accountId, project, env, existing, taken, onClose }: {
  accountId: string;
  project: PagesProjectDetail;
  env: PagesEnv;
  existing: PagesEnvVarItem | null;
  taken: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<PagesEnv>(env);
  const [kind, setKind] = useState<PagesVarKind>(existing?.type === 'secret_text' ? 'secret_text' : 'plain_text');
  const [varName, setVarName] = useState(existing?.name ?? '');
  const [value, setValue] = useState(existing && !existing.redacted ? existing.value ?? '' : '');
  const trimmed = varName.trim();
  const nameError = trimmed && !FORMATS.varName.test(trimmed) ? t('cmp_varNameInvalid')
    : !existing && taken.includes(trimmed) ? t('cmp_varNameTaken') : undefined;
  const save = useProjectMutation(accountId, project.name,
    () => computeApi.putEnvVar(accountId, project.name, target, trimmed, { type: kind, value }),
    () => t(existing ? 'cmp_varUpdated' : 'cmp_varAdded', { name: trimmed }), onClose);
  const invalid = !trimmed || Boolean(nameError) || (kind === 'secret_text' && !value);
  const editingSecret = Boolean(existing && existing.type === 'secret_text');
  return <Modal title={t(existing ? 'cmp_editVariable' : 'cmp_addVariable')} description={t('cmp_pagesVariableHelp')} size="xl"
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (!invalid) save.mutate(undefined); }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('environment')} value={target} onChange={(next) => setTarget(next as PagesEnv)} disabled={Boolean(existing)}
          options={[{ value: 'production', label: t('cmp_envProduction') }, { value: 'preview', label: t('cmp_envPreview') }]} />
        <Select label={t('cmp_type')} value={kind} onChange={(next) => { setKind(next as PagesVarKind); if (next === 'secret_text' && editingSecret) setValue(''); }}
          options={[{ value: 'plain_text', label: t('cmp_typePlain') }, { value: 'secret_text', label: t('cmp_typeSecret') }]}
          description={kind === 'secret_text' ? t('cmp_pagesSecretHelp') : undefined} />
      </div>
      <Input label={t('name')} value={varName} required disabled={Boolean(existing)} autoComplete="off" spellCheck={false} maxLength={128}
        placeholder="API_HOST" onChange={(event) => setVarName(event.target.value)} error={nameError} description={t('cmp_varNameHelp')} />
      {kind === 'secret_text'
        ? <SensitiveInput label={t('value')} value={value} onValueChange={setValue} autoComplete="new-password"
          description={editingSecret ? t('cmp_secretReplaceHelp') : t('cmp_secretHelp')} />
        : <InputArea label={t('value')} className="fh-mono text-xs" rows={3} value={value} spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
          description={editingSecret ? t('cmp_secretToPlainHelp') : t('cmp_plainHelp')} />}
      <ErrorNotice error={save.error} />
      <FormActions submit={t(existing ? 'save' : 'cmp_addVariable')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function PagesVariablesPanel({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [env, setEnv] = useState<PagesEnv>('production');
  const [editing, setEditing] = useState<PagesEnvVarItem | 'new' | null>(null);
  const rows = project.deploymentConfigs[env].envVars;
  // A deleted secret cannot be read back, so the delete waits out the undo window before it is sent.
  const remove = (v: PagesEnvVarItem, target: PagesEnv) => deleteWithUndo<{ project: PagesProjectDetail }>({
    queryKey: computeKeys.project(accountId, project.name, 'detail'),
    hide: (data) => {
      const config = data.project.deploymentConfigs[target];
      return { ...data, project: { ...data.project, deploymentConfigs: {
        ...data.project.deploymentConfigs, [target]: { ...config, envVars: config.envVars.filter((item) => item.name !== v.name) },
      } } };
    },
    commit: () => computeApi.deleteEnvVar(accountId, project.name, target, v.name),
    message: t('cmp_varDeleted', { name: v.name }),
    invalidate: [computeKeys.pages(accountId)],
  });
  return <Panel title={t('cmp_varsAndSecrets')} description={t('cmp_pagesVarsHelp')}
    actions={<>
      <EnvSwitch value={env} onChange={setEnv} />
      {canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setEditing('new')}>{t('cmp_addVariable')}</Button>}
    </>}>
    <DataTable label={t('cmp_varsAndSecrets')} minWidth="40rem" columns={[
      { header: t('name'), width: '30%' },
      { header: t('cmp_type'), width: '8.5rem' },
      { header: t('value') },
      { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
    ]} empty={rows.length ? undefined : t('cmp_noVariablesEnv', { env: env === 'production' ? t('cmp_envProduction') : t('cmp_envPreview') })}>
      {rows.map((v) => <Table.Row key={v.name}>
        <Table.Cell><Trunc mono>{v.name}</Trunc></Table.Cell>
        <Table.Cell><VarTypeBadge type={v.type} /></Table.Cell>
        <Table.Cell><VarValue secret={v.type === 'secret_text' || Boolean(v.redacted)} value={v.value} /></Table.Cell>
        <Table.Cell className="text-right">
          <RowActions actions={canWrite ? [
            { label: t(v.type === 'secret_text' ? 'cmp_rotateSecret' : 'edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(v) },
            { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(v, env) },
          ] : []} />
        </Table.Cell>
      </Table.Row>)}
    </DataTable>
    {editing && <PagesVariableDialog accountId={accountId} project={project} env={env} existing={editing === 'new' ? null : editing}
      taken={rows.map((v) => v.name)} onClose={() => setEditing(null)} />}
  </Panel>;
}

// =======================================================================================
// Runtime & bindings
// =======================================================================================

function RuntimeForm({ accountId, project, env }: { accountId: string; project: PagesProjectDetail; env: PagesEnv }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const config = project.deploymentConfigs[env];
  const [date, setDate] = useState(config.compatibilityDate ?? '');
  const [flags, setFlags] = useState<string[]>(config.compatibilityFlags);
  const change: { compatibilityDate?: string; compatibilityFlags?: string[] } = {};
  if (date && date !== (config.compatibilityDate ?? '')) change.compatibilityDate = date;
  if (flags.join(',') !== config.compatibilityFlags.join(',')) change.compatibilityFlags = flags;
  const dirty = Object.keys(change).length > 0;
  const save = useProjectMutation(accountId, project.name,
    () => computeApi.updateProject(accountId, project.name, { deploymentConfigs: { [env]: change } }), () => t('cmp_runtimeSavedPages'));
  return <form className="grid gap-5 p-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty) save.mutate(undefined); }}>
    {config.alwaysUseLatestCompatibilityDate && <p className="m-0 text-xs text-kumo-subtle">{t('cmp_alwaysLatestCompat')}</p>}
    <div className="grid gap-5 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
      <CompatDateField value={date} onChange={setDate} disabled={!canWrite} />
      <CompatFlagsField value={flags} onChange={setFlags} disabled={!canWrite} />
    </div>
    <p className="m-0 text-xs text-kumo-subtle">{t('cmp_pagesRuntimeNextDeploy')}</p>
    <ErrorNotice error={save.error} />
    {canWrite && <div className="flex justify-end gap-2">
      <Button type="button" disabled={!dirty || save.isPending} onClick={() => { setDate(config.compatibilityDate ?? ''); setFlags(config.compatibilityFlags); }}>
        {t('cmp_discard')}</Button>
      <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
    </div>}
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </form>;
}

function RuntimePanel({ accountId, project }: { accountId: string; project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const [env, setEnv] = useState<PagesEnv>('production');
  const config = project.deploymentConfigs[env];
  const stamp = JSON.stringify([env, config.compatibilityDate, config.compatibilityFlags]);
  return <Panel title={t('cmp_runtime')} description={t('cmp_pagesRuntimeHelp')} actions={<EnvSwitch value={env} onChange={setEnv} />}>
    <RuntimeForm key={stamp} accountId={accountId} project={project} env={env} />
  </Panel>;
}

function PagesBindingsPanel({ project }: { project: PagesProjectDetail }) {
  const { t } = useTranslation();
  const rows = (['production', 'preview'] as const).flatMap((env) => project.deploymentConfigs[env].bindings.map((b) => ({ ...b, env })));
  return <Panel title={t('cmp_bindings')} description={t('cmp_pagesBindingsHelp')}>
    <DataTable label={t('cmp_bindings')} minWidth="36rem" columns={[
      { header: t('name'), width: '35%' },
      { header: t('cmp_type') },
      { header: t('environment'), width: '9rem' },
    ]} empty={rows.length ? undefined : t('cmp_noBindings')}>
      {rows.map((b) => <Table.Row key={b.env + ':' + b.type + ':' + b.name}>
        <Table.Cell><Trunc mono>{b.name}</Trunc></Table.Cell>
        <Table.Cell><Badge variant="outline">{b.type}</Badge></Table.Cell>
        <Table.Cell><Badge variant={b.env === 'production' ? 'info' : 'secondary'}>{b.env === 'production' ? t('cmp_envProduction') : t('cmp_envPreview')}</Badge></Table.Cell>
      </Table.Row>)}
    </DataTable>
  </Panel>;
}

// =======================================================================================
// Tab
// =======================================================================================

export function PagesSettingsTab({ accountId, project, onPurge, onDelete }: {
  accountId: string;
  project: PagesProjectDetail;
  onPurge: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const b = project.buildConfig;
  const buildStamp = JSON.stringify([b.buildCommand, b.destinationDir, b.rootDir, b.buildCaching]);
  return <div className="grid gap-4">
    {!canWrite && <Banner variant="default" size="sm" description={t('cmp_readOnlyNotice')} />}
    <div className="grid gap-4 xl:grid-cols-2">
      <GeneralPanel key={'g' + (project.productionBranch ?? '')} accountId={accountId} project={project} />
      <BuildPanel key={'b' + buildStamp} accountId={accountId} project={project} />
    </div>
    <GitSourcePanel key={'s' + JSON.stringify(project.source)} accountId={accountId} project={project} />
    <PagesVariablesPanel accountId={accountId} project={project} />
    <RuntimePanel accountId={accountId} project={project} />
    <PagesBindingsPanel project={project} />
    {canWrite && <Panel title={t('cmp_dangerZone')}>
      <SettingRow label={t('cmp_purgeBuildCache')} description={t('cmp_purgeBuildCacheHelp')}>
        <Button size="sm" icon={BroomIcon} onClick={onPurge}>{t('cmp_purgeBuildCache')}</Button>
      </SettingRow>
      <SettingRow label={t('cmp_deleteProject')} description={t('cmp_deleteProjectHelp')}>
        <Button size="sm" variant="destructive" icon={TrashIcon} onClick={onDelete}>{t('cmp_deleteProject')}</Button>
      </SettingRow>
    </Panel>}
  </div>;
}
