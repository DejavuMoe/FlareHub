/**
 * Client-side helpers for Cloudflare Rules language (Wirefilter) expressions:
 * - `explainExpression` turns an expression into a short zh-CN / en sentence (instant, offline fallback for
 *   `POST /api/rules/explain`);
 * - `buildExpression` generates a valid expression from the visual condition builder;
 * - `listReferences` finds the custom and managed lists (`$name`) an expression matches against.
 * The parser is deliberately forgiving: anything it does not understand returns `null` instead of guessing.
 */
import { listKindForField } from '@flarehub/shared';

export type Lang = 'zh' | 'en';
export type FieldType = 'string' | 'ip' | 'number' | 'boolean' | 'country';

export interface FieldDef {
  field: string;
  type: FieldType;
  zh: string;
  en: string;
  placeholder?: string;
}

export const RULE_FIELDS: FieldDef[] = [
  { field: 'http.host', type: 'string', zh: '主机名', en: 'Hostname', placeholder: 'www.example.com' },
  { field: 'http.request.uri.path', type: 'string', zh: 'URI 路径', en: 'URI path', placeholder: '/admin' },
  { field: 'http.request.uri.query', type: 'string', zh: '查询字符串', en: 'Query string', placeholder: 'debug=1' },
  { field: 'http.request.full_uri', type: 'string', zh: '完整 URI', en: 'Full URI', placeholder: 'https://example.com/path?x=1' },
  { field: 'http.request.uri.path.extension', type: 'string', zh: '文件扩展名', en: 'File extension', placeholder: 'php' },
  { field: 'http.request.method', type: 'string', zh: '请求方法', en: 'Request method', placeholder: 'POST' },
  { field: 'http.user_agent', type: 'string', zh: 'User-Agent', en: 'User agent', placeholder: 'curl' },
  { field: 'http.referer', type: 'string', zh: 'Referer', en: 'Referer', placeholder: 'example.net' },
  { field: 'http.cookie', type: 'string', zh: 'Cookie', en: 'Cookie', placeholder: 'session=' },
  { field: 'http.x_forwarded_for', type: 'string', zh: 'X-Forwarded-For', en: 'X-Forwarded-For' },
  { field: 'http.request.version', type: 'string', zh: 'HTTP 版本', en: 'HTTP version', placeholder: 'HTTP/1.0' },
  { field: 'ip.src', type: 'ip', zh: '客户端 IP', en: 'Client IP', placeholder: '203.0.113.0/24' },
  { field: 'ip.src.country', type: 'country', zh: '国家/地区', en: 'Country', placeholder: 'CN' },
  { field: 'ip.src.continent', type: 'string', zh: '大洲', en: 'Continent', placeholder: 'EU' },
  { field: 'ip.src.asnum', type: 'number', zh: 'AS 号', en: 'AS number', placeholder: '13335' },
  { field: 'cf.client.bot', type: 'boolean', zh: '已知良性机器人', en: 'Known good bot' },
  { field: 'ssl', type: 'boolean', zh: 'HTTPS 连接', en: 'HTTPS connection' },
];

/** Fields of the response, offered by the builder only in phases that run on responses. */
export const RESPONSE_FIELDS: FieldDef[] = [
  { field: 'http.response.code', type: 'number', zh: '响应状态码', en: 'Response status code', placeholder: '500' },
  { field: 'cf.response.error_type', type: 'string', zh: 'Cloudflare 错误类型', en: 'Cloudflare error type', placeholder: 'waf' },
];

/** Phases that run on responses, where `RESPONSE_FIELDS` exist. */
export const RESPONSE_PHASES: ReadonlySet<string> = new Set(['http_custom_errors', 'http_response_headers_transform']);

/** Fields the builder offers in a phase (the request fields everywhere, plus the response fields where there is a response). */
export function builderFields(phase?: string): FieldDef[] {
  return phase && RESPONSE_PHASES.has(phase) ? [...RULE_FIELDS, ...RESPONSE_FIELDS] : RULE_FIELDS;
}

export type BuilderOperator =
  | 'eq' | 'ne' | 'contains' | 'not_contains' | 'starts_with' | 'ends_with' | 'in' | 'not_in' | 'matches'
  | 'lt' | 'le' | 'gt' | 'ge' | 'is_true' | 'is_false' | 'in_list' | 'not_in_list';

export const OPERATORS_BY_TYPE: Record<FieldType, BuilderOperator[]> = {
  string: ['eq', 'ne', 'contains', 'not_contains', 'starts_with', 'ends_with', 'in', 'not_in', 'matches'],
  country: ['eq', 'ne', 'in', 'not_in'],
  ip: ['eq', 'ne', 'in', 'not_in'],
  number: ['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'in', 'not_in'],
  boolean: ['is_true', 'is_false'],
};

export interface Condition {
  field: string;
  operator: BuilderOperator;
  value: string;
}

export function fieldDef(field: string) {
  return RULE_FIELDS.find((item) => item.field === field) ?? RESPONSE_FIELDS.find((item) => item.field === field);
}

/** Operators the builder offers for a field: its type's, plus list membership where a list kind fits the field. */
export function operatorsFor(field: string): BuilderOperator[] {
  const ops = OPERATORS_BY_TYPE[fieldDef(field)?.type ?? 'string'];
  return listKindForField(field) ? [...ops, 'in_list', 'not_in_list'] : ops;
}

/** A custom list name (`office_networks`) or a managed one (`cf.open_proxies`), without the `$`. */
export const LIST_REFERENCE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/;

function quote(value: string) {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function listValues(value: string) {
  return value.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean);
}

/** One condition → Wirefilter, or `null` while it is still incomplete. */
export function buildCondition({ field, operator, value }: Condition): string | null {
  const def = fieldDef(field);
  const type = def?.type ?? 'string';
  if (type === 'boolean') return operator === 'is_false' ? `not ${field}` : field;
  const raw = value.trim();
  if (!raw) return null;
  if (operator === 'in_list' || operator === 'not_in_list') {
    const name = raw.replace(/^\$/, '');
    if (!LIST_REFERENCE.test(name)) return null;
    return operator === 'in_list' ? `${field} in $${name}` : `not ${field} in $${name}`;
  }
  const literal = (item: string) => {
    if (type === 'ip' || type === 'number') return item;
    if (type === 'country') return quote(item.toUpperCase());
    return quote(item);
  };
  switch (operator) {
    case 'in':
    case 'not_in': {
      const items = listValues(raw);
      if (!items.length) return null;
      const set = `${field} in {${items.map(literal).join(' ')}}`;
      return operator === 'in' ? set : `not ${set}`;
    }
    case 'starts_with':
    case 'ends_with':
      return `${operator}(${field}, ${quote(raw)})`;
    case 'not_contains':
      return `not ${field} contains ${quote(raw)}`;
    case 'matches':
      return `${field} matches ${quote(raw)}`;
    case 'is_true':
    case 'is_false':
      return null;
    default:
      if (type === 'number' && !/^-?\d+$/.test(raw)) return null;
      return `${field} ${operator} ${literal(raw)}`;
  }
}

export function buildExpression(conditions: Condition[], combiner: 'and' | 'or'): string | null {
  const parts = conditions.map(buildCondition);
  if (!parts.length || parts.some((part) => part === null)) return null;
  if (parts.length === 1) return `(${parts[0]})`;
  return parts.map((part) => `(${part})`).join(` ${combiner} `);
}

// ---- Parser ------------------------------------------------------------------------------

/** A `list` token keeps its `$`, so a list named like a keyword (`$and`) is never read as one. */
type Token = { type: 'str' | 'word' | 'punct' | 'op' | 'list'; value: string };

function tokenize(input: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const char = input[i]!;
    if (/\s/.test(char)) { i++; continue; }
    const raw = /^r(#*)"/.exec(input.slice(i));
    if (raw) {
      const end = input.indexOf('"' + raw[1], i + raw[0].length);
      if (end < 0) return null;
      tokens.push({ type: 'str', value: input.slice(i + raw[0].length, end) });
      i = end + 1 + raw[1]!.length;
      continue;
    }
    if (char === '"') {
      let j = i + 1;
      let value = '';
      while (j < input.length && input[j] !== '"') {
        if (input[j] === '\\' && j + 1 < input.length) j++;
        value += input[j];
        j++;
      }
      if (j >= input.length) return null;
      tokens.push({ type: 'str', value });
      i = j + 1;
      continue;
    }
    const op = /^(==|!=|>=|<=|&&|\|\||\^\^|[<>~!])/.exec(input.slice(i));
    if (op) { tokens.push({ type: 'op', value: op[1]! }); i += op[1]!.length; continue; }
    if ('(){}[],'.includes(char)) { tokens.push({ type: 'punct', value: char }); i++; continue; }
    if (char === '$') {
      const name = /^\$([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)/.exec(input.slice(i));
      if (!name) return null;
      tokens.push({ type: 'list', value: name[0] });
      i += name[0].length;
      continue;
    }
    const word = /^[A-Za-z0-9_.:/*-]+/.exec(input.slice(i));
    if (!word) return null;
    tokens.push({ type: 'word', value: word[0] });
    i += word[0].length;
  }
  return tokens;
}

type Value = { kind: 'str'; value: string } | { kind: 'raw'; value: string } | { kind: 'set'; items: Value[] } | { kind: 'list'; name: string };
type Operand = { kind: 'field'; name: string } | { kind: 'fn'; name: string; args: Array<Operand | Value> };
type Node =
  | { kind: 'and' | 'or' | 'xor'; items: Node[] }
  | { kind: 'not'; item: Node }
  | { kind: 'cmp'; left: Operand; op?: string; right?: Value };

const COMPARISON = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'contains', 'matches', 'in', 'wildcard', 'strict',
  '==', '!=', '<', '<=', '>', '>=', '~']);
const SYMBOL_OPS: Record<string, string> = { '==': 'eq', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '~': 'matches' };

class Parser {
  private index = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0) { return this.tokens[this.index + offset]; }
  private next() { return this.tokens[this.index++]; }
  private is(value: string) { return this.peek()?.value === value && this.peek()?.type !== 'str'; }
  private expect(value: string) {
    if (!this.is(value)) throw new Error('expected ' + value);
    this.index++;
  }

  parse(): Node {
    const node = this.or();
    if (this.index !== this.tokens.length) throw new Error('trailing tokens');
    return node;
  }

  private chain(kind: 'and' | 'or' | 'xor', words: string[], inner: () => Node): Node {
    const items = [inner()];
    while (this.peek() && words.includes(this.peek()!.value) && this.peek()!.type !== 'str') {
      this.index++;
      items.push(inner());
    }
    return items.length === 1 ? items[0]! : { kind, items };
  }

  private or(): Node { return this.chain('or', ['or', '||'], () => this.xor()); }
  private xor(): Node { return this.chain('xor', ['xor', '^^'], () => this.and()); }
  private and(): Node { return this.chain('and', ['and', '&&'], () => this.not()); }

  private not(): Node {
    if (this.is('not') || this.is('!')) {
      this.index++;
      return { kind: 'not', item: this.not() };
    }
    return this.primary();
  }

  private primary(): Node {
    if (this.is('(')) {
      this.index++;
      const node = this.or();
      this.expect(')');
      return node;
    }
    const left = this.operand();
    const token = this.peek();
    if (token && token.type !== 'str' && COMPARISON.has(token.value)) {
      this.index++;
      let op = SYMBOL_OPS[token.value] ?? token.value;
      if (op === 'strict' && this.is('wildcard')) { this.index++; op = 'strict wildcard'; }
      return { kind: 'cmp', left, op, right: this.value() };
    }
    return { kind: 'cmp', left };
  }

  private operand(): Operand {
    const token = this.next();
    if (token?.type !== 'word') throw new Error('expected field');
    if (this.is('(')) {
      this.index++;
      const args: Array<Operand | Value> = [];
      while (!this.is(')')) {
        const arg = this.peek();
        if (!arg) throw new Error('unterminated call');
        if (arg.type === 'word' && /^[a-z_]/i.test(arg.value) && !/^\d/.test(arg.value)) args.push(this.operand());
        else args.push(this.value());
        if (this.is(',')) this.index++;
        else if (!this.is(')')) throw new Error('expected , or )');
      }
      this.expect(')');
      return { kind: 'fn', name: token.value, args };
    }
    let name = token.value;
    while (this.is('[')) {
      this.index++;
      const key = this.next();
      this.expect(']');
      name += key?.type === 'str' ? `["${key.value}"]` : `[${key?.value ?? ''}]`;
    }
    return { kind: 'field', name };
  }

  private value(): Value {
    const token = this.next();
    if (!token) throw new Error('expected value');
    if (token.type === 'str') return { kind: 'str', value: token.value };
    if (token.type === 'list') return { kind: 'list', name: token.value.slice(1) };
    if (token.value === '{') {
      const items: Value[] = [];
      while (!this.is('}')) {
        if (!this.peek()) throw new Error('unterminated set');
        items.push(this.value());
        if (this.is(',')) this.index++;
      }
      this.index++;
      return { kind: 'set', items };
    }
    if (token.type === 'word') return { kind: 'raw', value: token.value };
    throw new Error('unexpected ' + token.value);
  }
}

export function parseExpression(expression: string): Node | null {
  const tokens = tokenize(expression);
  if (!tokens?.length) return null;
  try {
    return new Parser(tokens).parse();
  } catch {
    return null;
  }
}

// ---- Rendering ---------------------------------------------------------------------------

const OP_TEXT: Record<string, [zh: string, en: string]> = {
  eq: ['等于', 'equals'],
  ne: ['不等于', 'does not equal'],
  lt: ['小于', 'is less than'],
  le: ['小于或等于', 'is at most'],
  gt: ['大于', 'is greater than'],
  ge: ['大于或等于', 'is at least'],
  contains: ['包含', 'contains'],
  matches: ['匹配正则', 'matches the regex'],
  in: ['属于', 'is one of'],
  wildcard: ['匹配通配符', 'matches the wildcard'],
  'strict wildcard': ['严格匹配通配符', 'strictly matches the wildcard'],
};

const NEG_TEXT: Record<string, [zh: string, en: string]> = {
  eq: ['不等于', 'does not equal'],
  ne: ['等于', 'equals'],
  lt: ['不小于', 'is not less than'],
  le: ['大于', 'is greater than'],
  gt: ['不大于', 'is not greater than'],
  ge: ['小于', 'is less than'],
  contains: ['不包含', 'does not contain'],
  matches: ['不匹配正则', 'does not match the regex'],
  in: ['不属于', 'is not one of'],
  wildcard: ['不匹配通配符', 'does not match the wildcard'],
  'strict wildcard': ['不严格匹配通配符', 'does not strictly match the wildcard'],
};

const NOT_BOOLEAN_TEXT: Record<string, [zh: string, en: string]> = {
  'cf.client.bot': ['请求并非来自已知良性机器人', 'the request is not from a known good bot'],
  ssl: ['请求未使用 HTTPS', 'the request does not use HTTPS'],
  'cf.bot_management.verified_bot': ['请求并非来自已验证机器人', 'the request is not from a verified bot'],
};

const BOOLEAN_TEXT: Record<string, [zh: string, en: string]> = {
  'cf.client.bot': ['请求来自已知良性机器人', 'the request comes from a known good bot'],
  ssl: ['请求使用 HTTPS', 'the request uses HTTPS'],
  'cf.bot_management.verified_bot': ['请求来自已验证机器人', 'the request comes from a verified bot'],
  'http.request.headers.truncated': ['请求头被截断', 'request headers were truncated'],
  true: ['所有请求', 'every request'],
};

function regionName(code: string, lang: Lang) {
  try {
    const name = new Intl.DisplayNames([lang === 'zh' ? 'zh-CN' : 'en'], { type: 'region' }).of(code.toUpperCase());
    return name && name !== code.toUpperCase() ? `${name} (${code.toUpperCase()})` : code;
  } catch {
    return code;
  }
}

function fieldText(name: string, lang: Lang) {
  const def = fieldDef(name);
  // English labels are title-cased for the builder; lower-case them mid-sentence ("Hostname" → "hostname", not "URI").
  if (def) return lang === 'zh' ? def.zh : /^[A-Z][a-z]/.test(def.en) ? def.en.charAt(0).toLowerCase() + def.en.slice(1) : def.en;
  const header = /^http\.request\.headers\["([^"]+)"\]/.exec(name);
  if (header) return lang === 'zh' ? `请求头 ${header[1]}` : `request header ${header[1]}`;
  const cookie = /^http\.request\.cookies\["([^"]+)"\]/.exec(name);
  if (cookie) return lang === 'zh' ? `Cookie ${cookie[1]}` : `cookie ${cookie[1]}`;
  return name;
}

const MANAGED_LIST_TEXT: Record<string, [zh: string, en: string]> = {
  'cf.open_proxies': ['开放代理', 'open proxies'],
  'cf.anonymizer': ['匿名服务', 'anonymizers'],
  'cf.vpn': ['VPN', 'VPNs'],
  'cf.malware': ['恶意软件来源', 'malware sources'],
  'cf.botnetcc': ['僵尸网络控制服务器', 'botnet command-and-control servers'],
};

function listText(name: string, lang: Lang) {
  const managed = MANAGED_LIST_TEXT[name];
  if (managed) return lang === 'zh' ? ` Cloudflare 托管列表“${managed[0]}”` : `Cloudflare's list of ${managed[1]}`;
  return lang === 'zh' ? `列表 ${name} ` : `the list ${name}`;
}

function valueText(value: Value, lang: Lang, field?: string): string {
  if (value.kind === 'list') return listText(value.name, lang).trim();
  if (value.kind === 'set') {
    const items = value.items.map((item) => valueText(item, lang, field));
    return lang === 'zh' ? `{${items.join('、')}}` : `{${items.join(', ')}}`;
  }
  const isCountry = field === 'ip.src.country' && /^[A-Za-z]{2}$/.test(value.value);
  if (isCountry) return regionName(value.value, lang);
  return value.kind === 'str' ? (lang === 'zh' ? `“${value.value}”` : `"${value.value}"`) : value.value;
}

function operandText(operand: Operand | Value, lang: Lang): string {
  if (operand.kind === 'field') return fieldText(operand.name, lang);
  if (operand.kind !== 'fn') return valueText(operand, lang);
  const [first, ...rest] = operand.args;
  const inner = first ? operandText(first, lang) : '';
  switch (operand.name) {
    case 'lower': return lang === 'zh' ? `${inner}（小写）` : `${inner} (lowercased)`;
    case 'upper': return lang === 'zh' ? `${inner}（大写）` : `${inner} (uppercased)`;
    case 'len': return lang === 'zh' ? `${inner} 的长度` : `the length of ${inner}`;
    case 'url_decode': return lang === 'zh' ? `${inner}（URL 解码后）` : `${inner} (URL-decoded)`;
    case 'concat': return operand.args.map((arg) => operandText(arg, lang)).join(' + ');
    default: return `${operand.name}(${[inner, ...rest.map((arg) => operandText(arg, lang))].join(', ')})`;
  }
}

function leftField(operand: Operand) {
  if (operand.kind === 'field') return operand.name;
  const first = operand.args[0];
  return first && first.kind === 'field' ? first.name : undefined;
}

/** Chinese subject + predicate, spaced when the subject ends in Latin text ("客户端 IP 属于", not "客户端 IP属于"). */
function zhJoin(subject: string, predicate: string) {
  return /[A-Za-z0-9)\]"]$/.test(subject) && !predicate.startsWith(' ') ? `${subject} ${predicate}` : subject + predicate;
}

function render(node: Node, lang: Lang, parent?: Node['kind']): string {
  switch (node.kind) {
    case 'and':
    case 'or':
    case 'xor': {
      const joiner = {
        and: lang === 'zh' ? '，且' : ' and ',
        or: lang === 'zh' ? '，或' : ' or ',
        xor: lang === 'zh' ? '，异或' : ' xor ',
      }[node.kind];
      const text = node.items.map((item) => render(item, lang, node.kind)).join(joiner);
      return parent && parent !== node.kind ? (lang === 'zh' ? `（${text}）` : `(${text})`) : text;
    }
    case 'not': {
      const item = node.item;
      if (item.kind === 'cmp' && item.op === 'in' && item.right?.kind === 'list') {
        const subject = operandText(item.left, lang);
        return lang === 'zh' ? zhJoin(subject, `不在${listText(item.right.name, lang)}中`) : `${subject} is not in ${listText(item.right.name, lang)}`;
      }
      if (item.kind === 'cmp' && item.op && NEG_TEXT[item.op] && item.right) {
        const field = leftField(item.left);
        const words = NEG_TEXT[item.op]!;
        const subject = operandText(item.left, lang);
        return lang === 'zh' ? zhJoin(subject, `${words[0]} ${valueText(item.right, lang, field)}`)
          : `${subject} ${words[1]} ${valueText(item.right, lang, field)}`;
      }
      if (item.kind === 'cmp' && !item.op && item.left.kind === 'fn' && ['starts_with', 'ends_with'].includes(item.left.name)) {
        const [first, second] = item.left.args;
        const subject = first ? operandText(first, lang) : '';
        const target = second ? operandText(second, lang) : '';
        const starts = item.left.name === 'starts_with';
        return lang === 'zh' ? zhJoin(subject, `不以 ${target} ${starts ? '开头' : '结尾'}`) : `${subject} does not ${starts ? 'start' : 'end'} with ${target}`;
      }
      if (item.kind === 'cmp' && !item.op && item.left.kind === 'field' && NOT_BOOLEAN_TEXT[item.left.name]) {
        return NOT_BOOLEAN_TEXT[item.left.name]![lang === 'zh' ? 0 : 1];
      }
      const text = render(item, lang, 'not');
      return lang === 'zh' ? `并非（${text}）` : `not (${text})`;
    }
    case 'cmp': {
      const { left, op, right } = node;
      if (!op || !right) {
        if (left.kind === 'field') {
          const known = BOOLEAN_TEXT[left.name];
          return known ? known[lang === 'zh' ? 0 : 1] : (lang === 'zh' ? `${fieldText(left.name, lang)} 为真` : `${fieldText(left.name, lang)} is true`);
        }
        const [first, second] = left.args;
        const subject = first ? operandText(first, lang) : '';
        const target = second ? operandText(second, lang) : '';
        if (left.name === 'starts_with') return lang === 'zh' ? zhJoin(subject, `以 ${target} 开头`) : `${subject} starts with ${target}`;
        if (left.name === 'ends_with') return lang === 'zh' ? zhJoin(subject, `以 ${target} 结尾`) : `${subject} ends with ${target}`;
        if (left.name === 'any') return lang === 'zh' ? `任一 ${subject}` : `any of ${subject}`;
        if (left.name === 'all') return lang === 'zh' ? `全部 ${subject}` : `all of ${subject}`;
        return operandText(left, lang);
      }
      const subject = operandText(left, lang);
      if (op === 'in' && right.kind === 'list') {
        return lang === 'zh' ? zhJoin(subject, `在${listText(right.name, lang)}中`) : `${subject} is in ${listText(right.name, lang)}`;
      }
      const words = OP_TEXT[op] ?? [op, op];
      const field = leftField(left);
      return lang === 'zh' ? zhJoin(subject, `${words[0]} ${valueText(right, lang, field)}`) : `${subject} ${words[1]} ${valueText(right, lang, field)}`;
    }
  }
}

export interface ListReference {
  /** Without the `$`: `office_networks`, `cf.open_proxies`. */
  name: string;
  /** The field matched against it, when the expression could be read. */
  field?: string;
}

/** The lists an expression matches against, once each per field; unreadable expressions still yield their `$names`. */
export function listReferences(expression: string): ListReference[] {
  const found = new Map<string, ListReference>();
  const add = (ref: ListReference) => found.set(ref.name + ' ' + (ref.field ?? ''), ref);
  const walk = (node: Node): void => {
    if (node.kind === 'not') return walk(node.item);
    if (node.kind !== 'cmp') return node.items.forEach(walk);
    if (node.right?.kind === 'list') add({ name: node.right.name, field: leftField(node.left) });
  };
  const node = expression.trim() ? parseExpression(expression.trim()) : null;
  if (node) walk(node);
  else for (const token of tokenize(expression) ?? []) if (token.type === 'list') add({ name: token.value.slice(1) });
  return [...found.values()];
}

/** Natural-language condition for an expression, or `null` when it cannot be parsed confidently. */
export function explainExpression(expression: string, lang: Lang): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const node = parseExpression(trimmed);
  if (!node) return null;
  const text = render(node, lang);
  // A sentence starts with a capital, unless it starts with a raw field or function name ("ip.geoip.country …").
  return lang === 'en' && !/^[a-z0-9_]+[.([]/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

const ACTION_TEXT: Record<string, [zh: string, en: string]> = {
  block: ['阻止请求', 'block the request'],
  challenge: ['显示交互式质询', 'show an interactive challenge'],
  managed_challenge: ['显示托管质询', 'issue a managed challenge'],
  js_challenge: ['显示 JS 质询', 'issue a JS challenge'],
  log: ['仅记录日志', 'only log it'],
  skip: ['跳过其余规则', 'skip the remaining rules'],
  allow: ['放行', 'allow it'],
  redirect: ['重定向', 'redirect it'],
  rewrite: ['重写请求', 'rewrite the request'],
  route: ['改写源站路由', 're-route to another origin'],
  set_config: ['调整配置', 'override settings'],
  compress_response: ['设置压缩', 'set compression'],
  serve_error: ['返回自定义错误', 'serve a custom error'],
  execute: ['执行托管规则集', 'run a managed ruleset'],
};

export function explainAction(action: string | undefined, parameters: unknown, lang: Lang): string | null {
  if (!action) return null;
  if (action === 'set_cache_settings') {
    const cache = (parameters as { cache?: boolean } | undefined)?.cache;
    if (cache === false) return lang === 'zh' ? '绕过缓存' : 'bypass the cache';
    if (cache === true) return lang === 'zh' ? '纳入缓存' : 'make it eligible for cache';
    return lang === 'zh' ? '调整缓存设置' : 'adjust cache settings';
  }
  const text = ACTION_TEXT[action];
  return text ? text[lang === 'zh' ? 0 : 1] : action;
}

export function langOf(language: string | undefined): Lang {
  return language?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
