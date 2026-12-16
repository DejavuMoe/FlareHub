import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { useMutation } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, Modal } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { dnsApi, type DnsFormat, type DnsImportInput, type DnsImportPreview, type DnsRecordInput } from '../../lib/api';

type Row = { kind: 'added' | 'modified' | 'unchanged' | 'removed'; type: string; name: string; before?: string; after?: string; note?: string };

const kinds = ['added', 'modified', 'unchanged', 'removed'] as const;
const swatch: Record<Row['kind'], string> = {
  added: 'bg-kumo-success', modified: 'bg-kumo-warning', unchanged: 'bg-kumo-line', removed: 'bg-kumo-danger',
};

function describe(record: DnsRecordInput & { content?: string }) {
  return `${record.content ?? ''}${record.proxied ? ' ☁' : ''} · TTL ${record.ttl ?? 1}`;
}

function rowsOf(preview: DnsImportPreview): Row[] {
  return [
    ...preview.added.map((r) => ({ kind: 'added' as const, type: r.type, name: r.name, after: describe(r) })),
    ...preview.modified.map((m) => ({
      kind: 'modified' as const, type: m.after.type, name: m.after.name,
      before: describe(m.before), after: describe(m.after), note: m.changes.join(', '),
    })),
    ...preview.removed.map((r) => ({ kind: 'removed' as const, type: r.type, name: r.name, before: describe(r) })),
    ...preview.unchanged.map((r) => ({ kind: 'unchanged' as const, type: r.type, name: r.name, before: describe(r) })),
  ];
}

export function ImportDialog({ zoneId, canWrite, onClose, onApplied, onScan }: {
  zoneId: string;
  canWrite: boolean;
  onClose: () => void;
  onApplied: (message: string) => void;
  /** Switches to Cloudflare's record scan, for a zone without a zone file at hand. */
  onScan?: () => void;
}) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<DnsFormat>('bind');
  const [content, setContent] = useState('');
  const [removeMissing, setRemoveMissing] = useState(false);
  const [filter, setFilter] = useState<Row['kind'] | 'all'>('all');
  const input = (): DnsImportInput => ({ format, content, removeMissing });
  const preview = useMutation({ mutationFn: () => dnsApi.importPreview(zoneId, input()) });
  const apply = useMutation({
    mutationFn: () => dnsApi.importApply(zoneId, input()),
    onSuccess: (result) => onApplied(result.applied
      ? t('importApplied', { created: result.created ?? 0, updated: result.updated ?? 0, deleted: result.deleted ?? 0 }) +
        (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : '')
      : t('importNoChanges')),
  });

  function reset() {
    preview.reset();
    apply.reset();
  }

  async function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    reset();
    if (file.name.endsWith('.json')) setFormat('json');
    setContent(await file.text());
  }

  const data = preview.data;
  const rows = data ? rowsOf(data) : [];
  const visible = rows.filter((row) => filter === 'all' || row.kind === filter);
  const pendingChanges = data ? data.summary.added + data.summary.modified + (removeMissing ? data.summary.removed : 0) : 0;

  return <Modal title={t('importDns')} wide busy={apply.isPending} onClose={onClose}>
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented label={t('format')} value={format} onChange={(value) => { setFormat(value); reset(); }}
          options={[{ value: 'bind', label: 'BIND' }, { value: 'json', label: 'JSON' }]} />
        <label className="text-sm text-kumo-link underline cursor-pointer">
          {t('chooseFile')}
          <input type="file" className="sr-only" accept=".zone,.txt,.db,.json,text/plain,application/json" onChange={(e) => void loadFile(e)} />
        </label>
        {onScan && <span className="ml-auto text-sm text-kumo-subtle">
          {t('dscan_importHint')}{' '}
          <button type="button" className="cursor-pointer text-kumo-link underline" onClick={onScan}>{t('dscan_importLink')}</button>
        </span>}
      </div>
      <textarea className="code-input" aria-label={t('importContent')} spellCheck={false} value={content}
        placeholder={format === 'bind' ? '$ORIGIN example.com.\nwww 300 IN A 192.0.2.10' : '[{"type":"A","name":"www","content":"192.0.2.10","ttl":300}]'}
        onChange={(event) => { setContent(event.target.value); reset(); }} />
      <Checkbox label={t('removeMissing')} checked={removeMissing}
        onCheckedChange={(checked) => { setRemoveMissing(Boolean(checked)); reset(); }} />
      {removeMissing && <Banner variant="alert" size="sm" description={t('removeMissingWarning')} />}
      <ErrorNotice error={preview.error ?? apply.error} />
      {data && <div className="grid gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('diffFilter')}>
          <Button size="sm" variant={filter === 'all' ? 'primary' : 'secondary'} onClick={() => setFilter('all')}>
            {t('all')} · {rows.length}
          </Button>
          {kinds.map((kind) => <Button key={kind} size="sm" variant={filter === kind ? 'primary' : 'secondary'} onClick={() => setFilter(kind)}>
            <span className={'diff-swatch ' + swatch[kind]} aria-hidden />{t('diff_' + kind)} · {data.summary[kind]}
          </Button>)}
        </div>
        {data.parseErrors.length > 0 && <Banner variant="error" size="sm" title={t('parseErrors', { count: data.parseErrors.length })}
          description={<ul className="list-disc pl-4">{data.parseErrors.slice(0, 20).map((error, index) =>
            <li key={index}>{t('lineNumber', { line: error.line })}: {error.message}</li>)}</ul>} />}
        {!removeMissing && data.summary.removed > 0 && <p className="text-xs text-kumo-subtle">{t('removedKept', { count: data.summary.removed })}</p>}
        <div className="max-h-80 overflow-auto rounded-lg border border-kumo-line">
          <table className="diff-table w-full text-sm">
            <thead><tr><th>{t('diffKind')}</th><th>{t('recordType')}</th><th>{t('recordName')}</th><th>{t('before')}</th><th>{t('after')}</th></tr></thead>
            <tbody>
              {visible.map((row, index) => <tr key={index} className={'diff-' + row.kind}>
                <td className="whitespace-nowrap">{t('diff_' + row.kind)}</td>
                <td className="font-mono text-xs">{row.type}</td>
                <td className="break-all">{row.name}</td>
                <td><code className="text-xs break-all">{row.before}</code></td>
                <td>
                  <code className="text-xs break-all">{row.after}</code>
                  {row.note && <div className="text-xs text-kumo-subtle">{t('changedFields')}: {row.note}</div>}
                </td>
              </tr>)}
              {!visible.length && <tr><td colSpan={5} className="text-center text-kumo-subtle">{t('noMatches')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose} disabled={apply.isPending}>{t('cancel')}</Button>
        <Button disabled={!content.trim()} loading={preview.isPending} onClick={() => { apply.reset(); preview.mutate(); }}>
          {t('previewDiff')}
        </Button>
        {canWrite && <Button variant="primary" loading={apply.isPending}
          disabled={!data || data.parseErrors.length > 0 || pendingChanges === 0}
          onClick={() => apply.mutate()}>{t('applyChanges', { count: pendingChanges })}</Button>}
      </div>
    </div>
  </Modal>;
}
