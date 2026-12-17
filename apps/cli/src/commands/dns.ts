import {
  DnsExportQuerySchema, DnsImportSchema, DnsListQuerySchema, DnsRecordPatchSchema, DnsRecordSchema,
  type DnsDeleteResult, type DnsImportPreview, type DnsImportResult, type DnsListResponse, type DnsRecordView,
  type DnsWriteResult, type ZoneView,
} from '@flarehub/shared';
import type { z } from 'zod';
import { bool, type FlagSpecs, int, str } from '../args';
import { seg } from '../client';
import { type Command, type Context, resolveZone } from '../context';
import { CliError, notFound, usageError } from '../errors';
import { formatTtl, json, keyValues, table, truncate } from '../format';

const dnsPath = (zone: ZoneView) => `/zones/${seg(zone.cfZoneId)}/dns`;

/** Schema problems as usage errors: the request never leaves the machine. */
function invalid(issues: readonly z.core.$ZodIssue[]): never {
  throw usageError('Invalid record', issues.map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)));
}

const describe = (r: Pick<DnsRecordView, 'type' | 'name' | 'content'>) => `${r.type} ${r.name}${r.content ? ` → ${r.content}` : ''}`;

/** `www`, `www.example.com`, `www.example.com.` and `@` all name the same records of zone example.com. */
export function recordNameMatches(recordName: string, ref: string, zoneName: string): boolean {
  const name = ref.trim().toLowerCase().replace(/\.$/, '');
  const fqdn = name === '@' ? zoneName : name === zoneName || name.endsWith(`.${zoneName}`) ? name : `${name}.${zoneName}`;
  return recordName.toLowerCase() === fqdn;
}

/** One record of the zone by id or by name (narrowed by `--record-type`); several matches are a usage error listing them. */
async function findRecord(ctx: Context, zone: ZoneView, ref: string): Promise<DnsRecordView> {
  const { records } = await ctx.client().get<DnsListResponse>(dnsPath(zone), { refresh: 'true' });
  const byId = records.filter((r) => r.id === ref);
  if (byId.length) return byId[0]!;
  const type = str(ctx.flags, 'record-type')?.toUpperCase();
  const matches = records.filter((r) => recordNameMatches(r.name, ref, zone.name) && (!type || r.type.toUpperCase() === type));
  if (!matches.length) throw notFound(`No record ${type ? `${type} ` : ''}"${ref}" in ${zone.name}`);
  if (matches.length > 1) {
    throw usageError(`"${ref}" matches ${matches.length} records in ${zone.name}; pass the record id (or --record-type)`,
      matches.map((r) => `${r.id}  ${describe(r)}`));
  }
  return matches[0]!;
}

const recordFlags: FlagSpecs = {
  ttl: { type: 'string', value: '<seconds>', description: 'TTL in seconds; 1 means automatic' },
  proxied: { type: 'boolean', description: 'Proxy through Cloudflare (--no-proxied for DNS only)' },
  priority: { type: 'string', value: '<n>', description: 'Priority (MX, SRV, URI)' },
  comment: { type: 'string', value: '<text>', description: 'A note on the record' },
};

function recordFields(ctx: Context) {
  return {
    ...(int(ctx.flags, 'ttl', { min: 1, max: 86400 }) !== undefined ? { ttl: int(ctx.flags, 'ttl', { min: 1, max: 86400 }) } : {}),
    ...(bool(ctx.flags, 'proxied') !== undefined ? { proxied: bool(ctx.flags, 'proxied') } : {}),
    ...(int(ctx.flags, 'priority', { max: 65535 }) !== undefined ? { priority: int(ctx.flags, 'priority', { max: 65535 }) } : {}),
    ...(str(ctx.flags, 'comment') !== undefined ? { comment: str(ctx.flags, 'comment') } : {}),
  };
}

const writeOut = (ctx: Context, verb: string, result: DnsWriteResult) => {
  if (ctx.json) return ctx.out(json(result));
  ctx.out(`${verb} ${result.record ? describe(result.record) : 'record'}${result.record ? ctx.s.dim(` (${result.record.id})`) : ''}.\n`);
  if (result.snapshotId) ctx.out(ctx.s.dim(`Snapshot ${result.snapshotId}\n`));
};

const dnsLs: Command = {
  name: 'dns ls',
  args: '<zone>',
  summary: 'List the DNS records of a zone',
  flags: {
    type: { type: 'string', value: '<type>', description: 'Only records of this type (A, CNAME, MX, …)' },
    search: { type: 'string', value: '<text>', description: 'Only records whose name or content contains this' },
    refresh: { type: 'boolean', description: 'Read from Cloudflare instead of FlareHub\'s cache' },
  },
  arity: [1, 1],
  async run(ctx, [ref]) {
    const zone = await resolveZone(ctx, ref!);
    const query = DnsListQuerySchema.safeParse({
      type: str(ctx.flags, 'type'), q: str(ctx.flags, 'search'), refresh: ctx.flags.refresh === true ? 'true' : undefined,
    });
    if (!query.success) invalid(query.error.issues);
    const res = await ctx.client().get<DnsListResponse>(dnsPath(zone), query.data);
    if (ctx.json) return ctx.out(json(res));
    if (!res.records.length) return ctx.out(`No records in ${zone.name}${query.data.type || query.data.q ? ' match' : ''}.\n`);
    const wide = !ctx.io.stdoutIsTTY;
    ctx.out(table(['TYPE', 'NAME', 'CONTENT', 'TTL', 'PROXY', 'ID'], res.records.map((r) => [
      r.type, r.name, wide ? r.content : truncate(r.content ?? '', 60), formatTtl(r.ttl),
      r.proxied ? ctx.s.yellow('proxied') : r.proxiable ? 'dns only' : '-', r.id,
    ]), ctx.s));
  },
};

const dnsAdd: Command = {
  name: 'dns add',
  args: '<zone> <type> <name> [content]',
  summary: 'Create a DNS record',
  help: 'Example: flarehub dns add example.com A www 192.0.2.10 --proxied',
  flags: recordFlags,
  arity: [3, 4],
  async run(ctx, [ref, type, name, content]) {
    const parsed = DnsRecordSchema.safeParse({ type, name, ...(content !== undefined ? { content } : {}), ...recordFields(ctx) });
    if (!parsed.success) invalid(parsed.error.issues);
    const zone = await resolveZone(ctx, ref!);
    writeOut(ctx, 'Created', await ctx.client().post<DnsWriteResult>(dnsPath(zone), parsed.data));
  },
};

const dnsEdit: Command = {
  name: 'dns edit',
  args: '<zone> <record>',
  summary: 'Change a DNS record (by id or name); only the given fields change',
  help: 'Example: flarehub dns edit example.com www --content 192.0.2.20 --ttl 300',
  flags: {
    type: { type: 'string', value: '<type>', description: 'New record type' },
    name: { type: 'string', value: '<name>', description: 'New name' },
    content: { type: 'string', value: '<content>', description: 'New content' },
    ...recordFlags,
    'record-type': { type: 'string', value: '<type>', description: 'Which record, when the name has several' },
  },
  arity: [2, 2],
  async run(ctx, [ref, recordRef]) {
    const patch = {
      ...(str(ctx.flags, 'type') !== undefined ? { type: str(ctx.flags, 'type') } : {}),
      ...(str(ctx.flags, 'name') !== undefined ? { name: str(ctx.flags, 'name') } : {}),
      ...(str(ctx.flags, 'content') !== undefined ? { content: str(ctx.flags, 'content') } : {}),
      ...recordFields(ctx),
    };
    if (!Object.keys(patch).length) throw usageError('Nothing to change: pass --content, --ttl, --proxied, … (see flarehub dns edit --help)');
    const zone = await resolveZone(ctx, ref!);
    const record = await findRecord(ctx, zone, recordRef!);
    // A content change is checked against the record's type even when the type is not being changed.
    const parsed = DnsRecordPatchSchema.safeParse(patch.content !== undefined && patch.type === undefined ? { type: record.type, ...patch } : patch);
    if (!parsed.success) invalid(parsed.error.issues);
    writeOut(ctx, 'Updated', await ctx.client().patch<DnsWriteResult>(`${dnsPath(zone)}/${seg(record.id)}`, parsed.data));
  },
};

const dnsRm: Command = {
  name: 'dns rm',
  args: '<zone> <record>',
  summary: 'Delete a DNS record (by id or name); asks first unless --yes',
  flags: {
    'record-type': { type: 'string', value: '<type>', description: 'Which record, when the name has several' },
  },
  arity: [2, 2],
  async run(ctx, [ref, recordRef]) {
    const zone = await resolveZone(ctx, ref!);
    const record = await findRecord(ctx, zone, recordRef!);
    await ctx.confirm(`Delete ${describe(record)} from ${zone.name}?`);
    const res = await ctx.client().del<DnsDeleteResult>(`${dnsPath(zone)}/${seg(record.id)}`);
    if (ctx.json) return ctx.out(json(res));
    ctx.out(`Deleted ${describe(record)}.\n`);
    if (res.snapshotId) ctx.out(ctx.s.dim(`Snapshot ${res.snapshotId} keeps the record; roll back from the zone's Snapshots tab.\n`));
  },
};

const dnsExport: Command = {
  name: 'dns export',
  args: '<zone>',
  summary: 'Export the records of a zone (BIND zone file, or JSON)',
  flags: {
    format: { type: 'string', value: 'bind|json', description: 'File format (default bind; --json implies json)' },
    output: { type: 'string', short: 'o', value: '<file>', description: 'Write to a file instead of stdout' },
  },
  arity: [1, 1],
  async run(ctx, [ref]) {
    const query = DnsExportQuerySchema.safeParse({ format: str(ctx.flags, 'format') ?? (ctx.json ? 'json' : undefined) });
    if (!query.success) throw usageError('--format must be bind or json');
    const zone = await resolveZone(ctx, ref!);
    const text = await ctx.client().text(`${dnsPath(zone)}/export`, query.data);
    const body = query.data.format === 'json' ? json(JSON.parse(text)) : text;
    const output = str(ctx.flags, 'output');
    if (output && output !== '-') {
      await ctx.io.writeFile(output, body);
      ctx.io.stderr(`Wrote ${zone.name} to ${output}\n`);
    } else {
      ctx.out(body);
    }
  },
};

const dnsImport: Command = {
  name: 'dns import',
  args: '<zone> <file>',
  summary: 'Import records from a BIND zone file or JSON; shows the changes and asks first',
  help: 'The file is compared with the zone: new records are added and changed ones updated. With --remove-missing,\n' +
    'records the file does not hold are deleted. Use - to read the file from stdin.',
  flags: {
    format: { type: 'string', value: 'bind|json', description: 'File format (default: from the file extension, else bind)' },
    'remove-missing': { type: 'boolean', description: 'Also delete records the file does not hold' },
    'dry-run': { type: 'boolean', description: 'Show what would change and stop' },
  },
  arity: [2, 2],
  async run(ctx, [ref, file]) {
    const content = file === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(file!).catch((err: Error) => {
      throw notFound(`Cannot read ${file}: ${err.message}`);
    });
    const format = str(ctx.flags, 'format') ?? (file!.toLowerCase().endsWith('.json') ? 'json' : 'bind');
    const body = DnsImportSchema.safeParse({ format, content, removeMissing: ctx.flags['remove-missing'] === true });
    if (!body.success) throw usageError('Invalid import', body.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
    const zone = await resolveZone(ctx, ref!);
    const client = ctx.client();
    const preview = await client.post<DnsImportPreview>(`${dnsPath(zone)}/import/preview`, body.data);
    const removing = body.data.removeMissing ? preview.removed.length : 0;
    if (preview.parseErrors.length) {
      throw new CliError(`${file} has ${preview.parseErrors.length} line(s) that could not be read`,
        undefined, undefined, preview.parseErrors.map((e) => `line ${e.line}: ${e.message}`));
    }
    const nothing = !preview.added.length && !preview.modified.length && !removing;
    if (ctx.flags['dry-run'] === true || nothing) {
      if (ctx.json) return ctx.out(json(preview));
      printPreview(ctx, preview, removing);
      if (nothing) ctx.out('Nothing to change.\n');
      return;
    }
    if (!ctx.json) printPreview(ctx, preview, removing);
    await ctx.confirm(`Apply ${preview.added.length + preview.modified.length + removing} change(s) to ${zone.name}?`);
    const result = await client.post<DnsImportResult>(`${dnsPath(zone)}/import/apply`, body.data);
    if (ctx.json) return ctx.out(json(result));
    ctx.out(`Imported into ${zone.name}: ${result.created ?? 0} created, ${result.updated ?? 0} updated, ${result.deleted ?? 0} deleted.\n`);
    if (result.snapshotId) ctx.out(ctx.s.dim(`Snapshot ${result.snapshotId}\n`));
  },
};

function printPreview(ctx: Context, preview: DnsImportPreview, removing: number) {
  const rows = [
    ...preview.added.map((r) => [ctx.s.green('+ add'), r.type, r.name, r.content]),
    ...preview.modified.map((m) => [ctx.s.yellow('~ change'), m.after.type, m.after.name, `${m.after.content} (${m.changes.join(', ')})`]),
    ...(removing ? preview.removed.map((r) => [ctx.s.red('- delete'), r.type, r.name, r.content]) : []),
  ];
  if (rows.length) ctx.out(table(['CHANGE', 'TYPE', 'NAME', 'CONTENT'], rows, ctx.s));
  ctx.out(keyValues([
    ['Add', String(preview.summary.added)],
    ['Change', String(preview.summary.modified)],
    ['Unchanged', String(preview.summary.unchanged)],
    ['Delete', removing ? String(removing) : preview.removed.length ? `0 (${preview.removed.length} not in the file; --remove-missing deletes them)` : '0'],
  ], ctx.s));
}

export const dnsCommands = [dnsLs, dnsAdd, dnsEdit, dnsRm, dnsExport, dnsImport];
