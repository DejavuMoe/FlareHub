import {
  LIST_ITEM_SCHEMAS, REDIRECT_STATUS_CODES, fieldIssues, listItemKey, type FieldIssue, type ListItemInput, type ListKind,
} from '@flarehub/shared';
import type { ListRedirect, RuleListItem } from './api-lists';

/**
 * Pasted list items, one per line, in the CSV layout Cloudflare's dashboard imports:
 * - IP, hostname and ASN lists: `value,comment` (the comment may contain commas);
 * - redirect lists: `source_url,target_url,status_code,preserve_query_string,include_subdomains,subpath_matching,preserve_path_suffix`
 *   with `TRUE` / `FALSE` flags; everything after the target may be left out.
 * Blank lines, lines starting with `#` and a header row are skipped.
 */

export interface PastedProblem {
  /** 1-based line number in the pasted text. */
  line: number;
  text: string;
  issues: FieldIssue[];
}

const HEADER = /^(?:ip|hostname|asn|source_url)\b/i;
const FLAG = /^(?:true|false|yes|no|1|0)$/i;

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && !field.trim()) quoted = true;
    else if (char === ',') { out.push(field.trim()); field = ''; }
    else field += char;
  }
  out.push(field.trim());
  return out;
}

const flag = (value: string | undefined) => (value && FLAG.test(value) ? /^(?:true|yes|1)$/i.test(value) : undefined);

/** One pasted line as a raw item for `kind` (unchecked). */
export function lineToItem(kind: ListKind, line: string): unknown {
  const fields = splitCsv(line);
  const [first = '', ...rest] = fields;
  const comment = rest.join(', ').trim() || undefined;
  if (kind === 'ip') return { ip: first, comment };
  if (kind === 'hostname') return { hostname: { url_hostname: first }, comment };
  if (kind === 'asn') {
    const digits = first.replace(/^AS/i, '');
    return { asn: /^\d+$/.test(digits) ? Number(digits) : first, comment };
  }
  const [source = '', target = '', status, preserveQuery, subdomains, subpath, preserveSuffix] = fields;
  const redirect: Record<string, unknown> = { source_url: source, target_url: target };
  if (status) redirect.status_code = /^\d+$/.test(status) ? Number(status) : status;
  const flags: Array<[string, string | undefined]> = [
    ['preserve_query_string', preserveQuery], ['include_subdomains', subdomains], ['subpath_matching', subpath], ['preserve_path_suffix', preserveSuffix],
  ];
  for (const [key, value] of flags) if (flag(value) !== undefined) redirect[key] = flag(value);
  return { redirect };
}

/** Pasted text as items, checked against the list's kind; bad and repeated lines come back as problems. */
export function parsePasted(kind: ListKind, text: string): { items: ListItemInput[]; problems: PastedProblem[] } {
  const items: ListItemInput[] = [];
  const problems: PastedProblem[] = [];
  const seen = new Map<string, number>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || (index === 0 && HEADER.test(line) && !/^AS\d/i.test(line))) return;
    const parsed = LIST_ITEM_SCHEMAS[kind].safeParse(lineToItem(kind, line));
    if (!parsed.success) {
      problems.push({ line: index + 1, text: line, issues: fieldIssues(parsed.error.issues) });
      return;
    }
    const item = parsed.data as ListItemInput;
    const key = listItemKey(item as Parameters<typeof listItemKey>[0]);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      problems.push({ line: index + 1, text: line, issues: [{ path: '', code: 'custom', message: 'duplicate', params: { key: 'duplicateLine', line: earlier } }] });
      return;
    }
    seen.set(key, index + 1);
    items.push(item);
  });
  return { items, problems };
}

/** The value that identifies an item (IP, hostname, `AS…`, source URL). */
export function itemValue(item: RuleListItem): string {
  if (item.asn !== undefined) return 'AS' + item.asn;
  return listItemKey(item);
}

const csvField = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
const csvFlag = (value: boolean | undefined) => (value ? 'TRUE' : 'FALSE');

/** Items in the same CSV layout `parsePasted` reads, so an export can be pasted back. */
export function itemsToCsv(kind: ListKind, items: RuleListItem[]): string {
  const rows = items.map((item) => {
    if (kind === 'redirect' && item.redirect) {
      const r: ListRedirect = item.redirect;
      return [r.source_url, r.target_url, String(r.status_code ?? 301), csvFlag(r.preserve_query_string), csvFlag(r.include_subdomains),
        csvFlag(r.subpath_matching), csvFlag(r.preserve_path_suffix ?? true)].map(csvField).join(',');
    }
    return [itemValue(item), item.comment ?? ''].map(csvField).join(',').replace(/,$/, '');
  });
  return rows.join('\n') + (rows.length ? '\n' : '');
}

/** An item as the form edits it, back into what the API takes. */
export function itemInput(item: RuleListItem): ListItemInput {
  const comment = item.comment || undefined;
  if (item.ip !== undefined) return { ip: item.ip, comment };
  if (item.hostname) return { hostname: { ...item.hostname }, comment };
  if (item.asn !== undefined) return { asn: item.asn, comment };
  return { redirect: { ...item.redirect! }, comment };
}

export const STATUS_OPTIONS = REDIRECT_STATUS_CODES;
