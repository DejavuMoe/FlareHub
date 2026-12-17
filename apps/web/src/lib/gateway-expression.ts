/**
 * Gateway traffic expressions (Cloudflare's Wirefilter dialect for Zero Trust policies) for the rule editor's builder:
 * the common selectors of each filter, `buildGatewayExpression` writing an expression from conditions, and
 * `parseGatewayExpression` reading one back. Anything the builder cannot represent exactly parses to `null`, so the
 * editor falls back to the raw expression instead of rewriting what it does not understand.
 *
 *   any(dns.domains[*] == "example.com") and not(any(dns.content_category[*] in {99 145}))
 *   net.dst.ip in $<list id> and net.dst.port in {22 3389}
 */
import type { GatewayFilter, GatewayListType } from '@flarehub/shared';
import { z } from 'zod';

export type GatewaySelector =
  | 'domain' | 'host' | 'contentCategory' | 'securityCategory' | 'application' | 'dstIp' | 'dstPort' | 'protocol' | 'sni' | 'url' | 'method';
export type GatewayOperator = 'is' | 'isNot' | 'in' | 'notIn' | 'inList' | 'notInList' | 'matches';
/** How values are written: quoted text, bare addresses, bare numbers, or ids from the catalogue. */
export type GatewayValueKind = 'text' | 'ip' | 'port' | 'ids';

export interface SelectorDef {
  id: GatewaySelector;
  field: string;
  /** An array field, matched with `any(field[*] …)`. */
  array: boolean;
  kind: GatewayValueKind;
  operators: readonly GatewayOperator[];
  /** List types a list match accepts. */
  listTypes?: readonly GatewayListType[];
  /** A closed set of values (protocols, methods). */
  choices?: readonly string[];
}

const TEXT_OPS = ['is', 'isNot', 'in', 'inList', 'notInList', 'matches'] as const;
const ID_OPS = ['in', 'notIn'] as const;

export const GATEWAY_SELECTORS: Record<GatewayFilter, readonly SelectorDef[]> = {
  dns: [
    { id: 'domain', field: 'dns.domains', array: true, kind: 'text', operators: ['is', 'in', 'inList', 'notInList', 'matches'], listTypes: ['DOMAIN'] },
    { id: 'host', field: 'dns.fqdn', array: false, kind: 'text', operators: TEXT_OPS, listTypes: ['DOMAIN'] },
    { id: 'contentCategory', field: 'dns.content_category', array: true, kind: 'ids', operators: ID_OPS },
    { id: 'securityCategory', field: 'dns.security_category', array: true, kind: 'ids', operators: ID_OPS },
    { id: 'application', field: 'app.ids', array: true, kind: 'ids', operators: ID_OPS },
  ],
  l4: [
    { id: 'dstIp', field: 'net.dst.ip', array: false, kind: 'ip', operators: ['is', 'isNot', 'in', 'notIn', 'inList', 'notInList'], listTypes: ['IP'] },
    { id: 'dstPort', field: 'net.dst.port', array: false, kind: 'port', operators: ['is', 'isNot', 'in', 'notIn'] },
    { id: 'protocol', field: 'net.protocol', array: false, kind: 'text', operators: ['is', 'isNot', 'in'], choices: ['tcp', 'udp', 'icmp', 'icmpv6'] },
    { id: 'sni', field: 'net.sni.host', array: false, kind: 'text', operators: TEXT_OPS, listTypes: ['DOMAIN'] },
  ],
  http: [
    { id: 'host', field: 'http.request.host', array: false, kind: 'text', operators: TEXT_OPS, listTypes: ['DOMAIN'] },
    { id: 'url', field: 'http.request.uri', array: false, kind: 'text', operators: ['is', 'isNot', 'inList', 'notInList', 'matches'], listTypes: ['URL'] },
    { id: 'contentCategory', field: 'http.request.uri.content_category', array: true, kind: 'ids', operators: ID_OPS },
    { id: 'application', field: 'app.ids', array: true, kind: 'ids', operators: ID_OPS },
    {
      id: 'method', field: 'http.request.method', array: false, kind: 'text', operators: ['is', 'isNot', 'in', 'notIn'],
      choices: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT'],
    },
  ],
};

export interface GatewayCondition {
  selector: GatewaySelector;
  operator: GatewayOperator;
  /** One value for `is` / `isNot` / `matches`, the list id for list matches, one or more values for `in` / `notIn`. */
  values: string[];
}

export type Combiner = 'and' | 'or';

export function selectorDef(filter: GatewayFilter, selector: GatewaySelector): SelectorDef | undefined {
  return GATEWAY_SELECTORS[filter].find((def) => def.id === selector);
}

/** A condition to start from for a selector: its first operator, no value. */
export function blankCondition(filter: GatewayFilter, selector?: GatewaySelector): GatewayCondition {
  const def = (selector && selectorDef(filter, selector)) || GATEWAY_SELECTORS[filter][0]!;
  return { selector: def.id, operator: def.operators[0]!, values: [] };
}

const IP_OR_CIDR = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);
const LIST_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export type ConditionProblem = 'empty' | 'ip' | 'port' | 'id' | 'list' | 'one';

/** What keeps a condition from being written, or `null` when it can be. */
export function conditionProblem(def: SelectorDef, condition: GatewayCondition): ConditionProblem | null {
  const values = condition.values.map((value) => value.trim()).filter(Boolean);
  if (!values.length) return 'empty';
  if (condition.operator === 'inList' || condition.operator === 'notInList') return LIST_ID.test(values[0]!) ? null : 'list';
  if (!['in', 'notIn'].includes(condition.operator) && values.length > 1) return 'one';
  if (condition.operator === 'matches') return null;
  if (def.kind === 'ip' && values.some((value) => !IP_OR_CIDR.safeParse(value).success)) return 'ip';
  if (def.kind === 'port' && values.some((value) => !/^\d{1,5}$/.test(value) || Number(value) > 65535)) return 'port';
  if (def.kind === 'ids' && values.some((value) => !/^\d{1,9}$/.test(value))) return 'id';
  return null;
}

const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function literal(def: SelectorDef, value: string): string {
  return def.kind === 'text' ? quote(value) : value;
}

/** One condition as an expression, or `null` when it is incomplete. */
export function buildGatewayCondition(filter: GatewayFilter, condition: GatewayCondition): string | null {
  const def = selectorDef(filter, condition.selector);
  if (!def?.operators.includes(condition.operator) || conditionProblem(def, condition)) return null;
  const values = condition.values.map((value) => value.trim()).filter(Boolean);
  const subject = def.array ? `${def.field}[*]` : def.field;
  const wrap = (test: string) => (def.array ? `any(${test})` : test);
  const set = `{${values.map((value) => literal(def, value)).join(' ')}}`;
  switch (condition.operator) {
    case 'is': return wrap(`${subject} == ${literal(def, values[0]!)}`);
    case 'isNot': return wrap(`${subject} != ${literal(def, values[0]!)}`);
    case 'in': return wrap(`${subject} in ${set}`);
    case 'notIn': return `not(${wrap(`${subject} in ${set}`)})`;
    case 'inList': return wrap(`${subject} in $${values[0]}`);
    case 'notInList': return `not(${wrap(`${subject} in $${values[0]}`)})`;
    case 'matches': return wrap(`${subject} matches ${quote(values[0]!)}`);
  }
}

/** The conditions joined with `and` / `or`; `null` when one of them is incomplete. No conditions make an empty expression. */
export function buildGatewayExpression(filter: GatewayFilter, conditions: readonly GatewayCondition[], combiner: Combiner): string | null {
  const parts = conditions.map((condition) => buildGatewayCondition(filter, condition));
  if (parts.some((part) => part === null)) return null;
  return parts.join(` ${combiner} `);
}

// =======================================================================================
// Reading an expression back
// =======================================================================================

/** Index just past the bracket that closes the one at `start`, or -1. Quoted strings are skipped. */
function closing(text: string, start: number): number {
  const open = text[start];
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      index++;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      continue;
    }
    if (char === open) depth++;
    else if (char === close && --depth === 0) return index + 1;
  }
  return -1;
}

/** Strips brackets that wrap the whole text: `((a))` → `a`. */
function unwrap(text: string): string {
  let current = text.trim();
  while (current.startsWith('(') && closing(current, 0) === current.length) current = current.slice(1, -1).trim();
  return current;
}

/** Splits at top-level `and` / `or`; `null` when both are used (precedence the builder cannot show). */
function splitTop(text: string): { parts: string[]; combiner: Combiner } | null {
  const parts: string[] = [];
  const joins = new Set<Combiner>();
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      index++;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      index++;
      continue;
    }
    if (char === '(' || char === '{') {
      const end = closing(text, index);
      if (end < 0) return null;
      index = end;
      continue;
    }
    const join = /^\s+(and|or|&&|\|\|)\s+/i.exec(text.slice(index));
    if (join && /\s/.test(char)) {
      parts.push(text.slice(start, index));
      joins.add(/^(and|&&)$/i.test(join[1]!) ? 'and' : 'or');
      index += join[0].length;
      start = index;
      continue;
    }
    index++;
  }
  parts.push(text.slice(start));
  if (joins.size > 1) return null;
  return { parts: parts.map((part) => part.trim()), combiner: joins.has('or') ? 'or' : 'and' };
}

const TOKEN = /"((?:[^"\\]|\\.)*)"|([^\s{}"]+)/g;
const unquote = (value: string) => value.replace(/\\(.)/g, '$1');

/** A value as written: `"text"`, `{a b}`, `$list`, or a bare word; `quoted` tells strings from bare values. */
function readValue(raw: string): { values: string[]; quoted: boolean[]; set: boolean; list: boolean } | null {
  const text = raw.trim();
  if (text.startsWith('$')) return LIST_ID.test(text.slice(1)) ? { values: [text.slice(1)], quoted: [false], set: false, list: true } : null;
  const set = text.startsWith('{');
  if (set && closing(text, 0) !== text.length) return null;
  const body = set ? text.slice(1, -1) : text;
  const values: string[] = [];
  const quoted: boolean[] = [];
  let consumed = '';
  for (const match of body.matchAll(TOKEN)) {
    values.push(match[1] !== undefined ? unquote(match[1]) : match[2]!);
    quoted.push(match[1] !== undefined);
    consumed += match[0];
  }
  if (consumed.replace(/\s/g, '').length !== body.replace(/\s/g, '').length) return null;
  if (!values.length || (!set && values.length !== 1)) return null;
  return { values, quoted, set, list: false };
}

function parseTerm(filter: GatewayFilter, term: string): GatewayCondition | null {
  let text = unwrap(term);
  let negated = false;
  const not = /^(?:not\b|!)\s*/i.exec(text);
  if (not) {
    negated = true;
    text = unwrap(text.slice(not[0].length));
  }
  let array = false;
  const any = /^any\s*\(/i.exec(text);
  if (any) {
    if (closing(text, any[0].length - 1) !== text.length) return null;
    array = true;
    text = text.slice(any[0].length, -1).trim();
  }
  const match = /^([a-z_][a-z0-9_.]*)(\[\*\])?\s+(==|!=|eq|ne|in|matches|~)\s+([\s\S]+)$/i.exec(text);
  if (!match || Boolean(match[2]) !== array) return null;
  const def = GATEWAY_SELECTORS[filter].find((candidate) => candidate.field === match[1] && candidate.array === array);
  if (!def) return null;
  const value = readValue(match[4]!);
  if (!value) return null;
  const op = match[3]!.toLowerCase();
  let operator: GatewayOperator;
  if (op === '==' || op === 'eq') operator = negated ? 'isNot' : 'is';
  else if (op === '!=' || op === 'ne') {
    if (negated) return null;
    operator = 'isNot';
  } else if (op === 'in') operator = value.list ? (negated ? 'notInList' : 'inList') : (negated ? 'notIn' : 'in');
  else {
    if (negated) return null;
    operator = 'matches';
  }
  if (!def.operators.includes(operator)) return null;
  // The shape of the value must fit the operator and the field's kind (strings quoted, the rest bare).
  if ((operator === 'in' || operator === 'notIn') !== value.set) return null;
  if (!value.list) {
    const quotedKind = def.kind === 'text' || operator === 'matches';
    if (value.quoted.some((isQuoted) => isQuoted !== quotedKind)) return null;
  }
  const condition: GatewayCondition = { selector: def.id, operator, values: value.values };
  return conditionProblem(def, condition) ? null : condition;
}

/**
 * The conditions an expression is made of, or `null` when the builder cannot show it exactly (other fields,
 * functions, mixed `and` / `or`, nesting). An empty expression has no conditions.
 */
export function parseGatewayExpression(filter: GatewayFilter, expression: string): { conditions: GatewayCondition[]; combiner: Combiner } | null {
  const text = expression.trim();
  if (!text) return { conditions: [], combiner: 'and' };
  const split = splitTop(unwrap(text));
  if (!split) return null;
  const conditions: GatewayCondition[] = [];
  for (const part of split.parts) {
    const condition = parseTerm(filter, part);
    if (!condition) return null;
    conditions.push(condition);
  }
  return { conditions, combiner: split.combiner };
}
