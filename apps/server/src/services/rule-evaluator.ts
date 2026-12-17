import { RULE_EXPRESSION_MAX_LENGTH } from '@flarehub/shared';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Script } from 'node:vm';
import { ApiError } from '../lib/errors';

export const MAX_EXPRESSION_LENGTH = RULE_EXPRESSION_MAX_LENGTH;

const fields: Record<string, [zh: string, en: string]> = {
  'http.host': ['主机名', 'Hostname'],
  'http.request.full_uri': ['完整网址', 'Full URL'],
  'http.request.uri': ['请求路径及查询字符串', 'Request URI'],
  'http.request.uri.path': ['请求路径', 'Request path'],
  'http.request.uri.query': ['查询字符串', 'Query string'],
  'http.request.method': ['请求方法', 'Request method'],
  'http.user_agent': ['用户代理', 'User agent'],
  'http.cookie': ['请求 Cookie', 'Request cookie'],
  'ip.src': ['来源 IP', 'Source IP'],
  'ip.src.country': ['来源国家或地区', 'Source country'],
  'ip.src.asnum': ['来源 AS 号', 'Source AS number'],
  'ip.geoip.country': ['来源国家或地区', 'Source country'],
  'cf.threat_score': ['威胁分数', 'Threat score'],
  'cf.bot_management.score': ['机器人分数', 'Bot score'],
  'cf.client.bot': ['已验证的机器人', 'Verified bot'],
  'cf.bot_management.verified_bot': ['已验证的机器人', 'Verified bot'],
  'cf.verified_bot_category': ['已验证的机器人类别', 'Verified bot category'],
  'http.response.code': ['响应状态码', 'Response status code'],
  'cf.response.error_type': ['Cloudflare 错误类型', 'Cloudflare error type'],
  ssl: ['使用 HTTPS', 'Uses HTTPS'],
};

const operators = {
  eq: ['等于', 'equals'],
  ne: ['不等于', 'does not equal'],
  contains: ['包含', 'contains'],
  starts_with: ['开头为', 'starts with'],
  ends_with: ['结尾为', 'ends with'],
  in: ['属于', 'is in'],
  matches: ['匹配正则表达式', 'matches regex'],
  gt: ['大于', 'is greater than'],
  lt: ['小于', 'is less than'],
  ge: ['大于或等于', 'is at least'],
  le: ['小于或等于', 'is at most'],
  wildcard: ['匹配通配符（不区分大小写）', 'matches wildcard (case-insensitive)'],
  'strict wildcard': ['匹配通配符（区分大小写）', 'matches wildcard (case-sensitive)'],
} as const;

/** Cloudflare's managed IP lists (`$cf.<name>`). */
const managedLists: Record<string, [zh: string, en: string]> = {
  'cf.open_proxies': ['开放代理', 'open proxies'],
  'cf.anonymizer': ['匿名服务', 'anonymizers'],
  'cf.vpn': ['VPN', 'VPNs'],
  'cf.malware': ['恶意软件来源', 'malware sources'],
  'cf.botnetcc': ['僵尸网络控制服务器', 'botnet command-and-control servers'],
};

/** A `$name` reference: a custom list, or a managed one with its `cf.` prefix. */
const LIST_REFERENCE = /^\$(?:cf\.)?[a-z0-9_]+$/i;

/** `<field> in $list`, read out. */
function inList(label: string, reference: string, language: 0 | 1) {
  const name = reference.slice(1);
  const managed = managedLists[name];
  if (language === 0) return label + (managed ? ' 在 Cloudflare 托管列表“' + managed[0] + '”中' : ' 在列表 ' + name + ' 中');
  return label + ' is in ' + (managed ? "Cloudflare's list of " + managed[1] : 'list ' + name);
}

type Operator = keyof typeof operators;
type Scalar = string | number | boolean;
type Literal = { raw: string; value: Scalar; quoted: boolean };
type Field = { name: string; header?: string; index?: number };
type Clause = { field: Field; op?: Operator; values: Literal[]; source: string };
type Expression =
  | { kind: 'clause'; clause: Clause }
  | { kind: 'not' | 'group'; child: Expression }
  | { kind: 'and' | 'or'; children: Expression[] };

const aliases: Record<string, string> = {
  '&&': 'and', '||': 'or', '!': 'not', '==': 'eq', '!=': 'ne', '>': 'gt',
  '<': 'lt', '>=': 'ge', '<=': 'le', '~': 'matches',
};

function tokenize(expression: string) {
  const lex = /\s+|r(#{0,255})"|"(?:(?:[^"\\]|\\[\s\S]))*"|&&|\|\||==|!=|>=|<=|[!~<>(){},[\]]|[^\s"(){}[\],!~<>=&|]+/gy;
  const tokens: { raw: string; start: number; end: number; string?: string }[] = [];
  while (lex.lastIndex < expression.length) {
    const start = lex.lastIndex;
    const m = lex.exec(expression);
    if (!m) throw new Error('Unexpected token at character ' + (start + 1));
    if (!m[0].trim()) continue;
    let value: string | undefined;
    if (m[1] !== undefined) {
      const closing = '"' + m[1];
      const end = expression.indexOf(closing, lex.lastIndex);
      if (end === -1) throw new Error('Unterminated raw string');
      value = expression.slice(lex.lastIndex, end);
      lex.lastIndex = end + closing.length;
    } else if (m[0].startsWith('"')) {
      value = JSON.parse(m[0]) as string;
    }
    tokens.push({ start, end: lex.lastIndex, raw: expression.slice(start, lex.lastIndex), string: value });
  }
  return tokens;
}

function parse(expression: string): Expression {
  if (!expression.trim() || expression.length > MAX_EXPRESSION_LENGTH) throw new Error('Invalid expression length');
  const tokens = tokenize(expression);
  let pos = 0;
  const peek = () => {
    const token = tokens[pos];
    if (!token || token.string !== undefined) return;
    return Object.hasOwn(aliases, token.raw) ? aliases[token.raw] : token.raw;
  };
  const take = (keyword: string) => {
    if (peek() !== keyword) return false;
    pos++;
    return true;
  };
  const expect = (keyword: string) => {
    if (!take(keyword)) throw new Error('Expected ' + keyword);
  };
  function literal(): Literal {
    const token = tokens[pos++];
    if (!token) throw new Error('Expected a value');
    const { raw, string } = token;
    if (string !== undefined) return { raw, value: string, quoted: true };
    if (raw === 'true' || raw === 'false') return { raw, value: raw === 'true', quoted: false };
    if (/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return { raw, value: Number(raw), quoted: false };
    if (parseIpRange(raw) || /^-?\d+\.\.-?\d+$/.test(raw) || LIST_REFERENCE.test(raw)) {
      return { raw, value: raw, quoted: false };
    }
    throw new Error('Expected a quoted string, number, IP, boolean or list name');
  }
  function field(): Field {
    const name = peek();
    if (!name || !/^[a-z_][a-z0-9_.]*$/i.test(name)) throw new Error('Expected a field name');
    pos++;
    if (name === 'http.request.headers' && take('[')) {
      const header = tokens[pos++]?.string;
      if (!header) throw new Error('Expected a quoted header name');
      expect(']');
      expect('[');
      const index = literal().value;
      if (typeof index !== 'number' || index < 0) throw new Error('Expected a non-negative header index');
      expect(']');
      return { name, header: header.toLowerCase(), index };
    }
    return { name };
  }
  function atom(depth: number): Expression {
    if (depth > 32) throw new Error('Expression nesting exceeds 32 levels');
    if (take('not')) return { kind: 'not', child: atom(depth + 1) };
    if (take('(')) {
      const child = chain('or', depth + 1);
      expect(')');
      return { kind: 'group', child };
    }
    const start = tokens[pos]?.start;
    let lhs: Field;
    let op: Operator | undefined;
    const values: Literal[] = [];
    const word = peek();
    if (word === 'starts_with' || word === 'ends_with') {
      pos++;
      expect('(');
      lhs = field();
      expect(',');
      values.push(literal());
      expect(')');
      op = word;
    } else {
      lhs = field();
      const next = peek();
      if (take('strict')) {
        expect('wildcard');
        op = 'strict wildcard';
      } else if (next && Object.hasOwn(operators, next)) {
        pos++;
        op = next as Operator;
      }
      if (op === 'in' && take('{')) {
        while (!take('}')) {
          values.push(literal());
          take(',');
        }
        if (!values.length) throw new Error('Expected at least one value in the set');
      } else if (op) {
        const value = literal();
        if (op === 'in' && (value.quoted || !value.raw.startsWith('$'))) throw new Error('Expected a set or named list after in');
        values.push(value);
      }
    }
    const source = expression.slice(start, tokens[pos - 1]?.end);
    return { kind: 'clause', clause: { field: lhs, op, source, values } };
  }
  function chain(kind: 'and' | 'or', depth: number): Expression {
    const next = kind === 'or' ? () => chain('and', depth) : () => atom(depth);
    const children = [next()];
    while (take(kind)) children.push(next());
    return children.length === 1 ? children[0]! : { kind, children };
  }
  const tree = chain('or', 0);
  if (pos !== tokens.length) throw new Error('Unexpected token ' + tokens[pos]!.raw);
  return tree;
}

function render(tree: Expression, language: 0 | 1, clauses?: string[]): string {
  switch (tree.kind) {
    case 'and':
    case 'or':
      return tree.children
        .map((child) => render(child, language, clauses))
        .join(tree.kind === 'and' ? [' 且 ', ' and '][language] : [' 或 ', ' or '][language]);
    case 'group':
      return '(' + render(tree.child, language, clauses) + ')';
    case 'not':
      return ['不满足：', 'not '][language] + render(tree.child, language, clauses);
    case 'clause': {
      const { field, op, values, source } = tree.clause;
      clauses?.push(source);
      const label = field.header === undefined
        ? (Object.hasOwn(fields, field.name) ? fields[field.name]![language] : field.name)
        : (language === 0 ? '请求标头 ' : 'Request header ') + field.header + '[' + field.index + ']';
      if (!op && field.name === 'true') return language === 0 ? '始终匹配' : 'Always matches';
      if (!op && field.name === 'false') return language === 0 ? '永不匹配' : 'Never matches';
      if (!op) return label;
      if (op === 'in' && values.length === 1 && !values[0]!.quoted && values[0]!.raw.startsWith('$')) return inList(label, values[0]!.raw, language);
      const valueText = values.map((v) => v.raw).join(', ');
      return label + ' ' + operators[op][language] + ' ' + (op === 'in' && !valueText.startsWith('$') ? '{ ' + valueText + ' }' : valueText);
    }
  }
}

function explain(tree: Expression) {
  const clauses: string[] = [];
  return { zh: render(tree, 0, clauses), en: render(tree, 1), clauses };
}

export function explainExpression(expression: string): { zh: string; en: string; clauses: string[] } {
  try {
    return explain(parse(expression));
  } catch (err) {
    throw new ApiError(400, err instanceof Error ? err.message : 'Invalid expression');
  }
}

export interface MockRequest {
  url: string;
  method?: string;
  ip?: string;
  country?: string;
  userAgent?: string;
  headers?: Record<string, string | string[]>;
  cookie?: string;
  threatScore?: number;
  botScore?: number;
  verifiedBot?: boolean;
  verifiedBotCategory?: string;
}

function parseIpRange(value: string) {
  const [address, suffix, extra] = value.split('/');
  if (!address || extra !== undefined || address.includes('%')) return;
  const version = isIP(address);
  if (!version) return;
  const width = version === 4 ? 32 : 128;
  if (suffix !== undefined && (!/^\d{1,3}$/.test(suffix) || Number(suffix) > width)) return;
  return { address, family: version === 4 ? 'ipv4' as const : 'ipv6' as const, bits: suffix === undefined ? width : Number(suffix) };
}

function matchesIp(address: string, expected: string): boolean {
  const range = parseIpRange(expected);
  if (!range) return false;
  const block = new BlockList();
  block.addSubnet(range.address, range.bits, range.family);
  return block.check(address, range.family);
}

function wildcardPattern(value: string): string {
  let lastStar = false;
  let pattern = '^';
  for (const part of value.match(/\\[\\*]|\*|[\s\S]/g) ?? []) {
    if (part === '*' && lastStar) throw new Error('Consecutive wildcards are invalid');
    if (part === '\\') throw new Error('Only an asterisk or backslash can be escaped in a wildcard');
    pattern += part === '*' ? '.*' : part.length === 2 ? part : part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    lastStar = part === '*';
  }
  return pattern + '$(?![\\s\\S])';
}

const boundedRegex = new Script('new RegExp(pattern, flags).test(value)');

function simulate(url: URL, request: MockRequest) {
  const headers = new Map(Object.entries(request.headers ?? {}).map(([name, values]) =>
    [name.toLowerCase(), typeof values === 'string' ? [values] : values] as const
  ));
  const mock: Record<string, Scalar | undefined> = {
    true: true,
    false: false,
    ssl: url.protocol === 'https:',
    'http.host': url.hostname,
    'http.request.full_uri': url.origin + url.pathname + url.search,
    'http.request.uri': url.pathname + url.search,
    'http.request.uri.path': url.pathname,
    'http.request.uri.query': url.search.slice(1),
    'http.request.method': (request.method ?? 'GET').toUpperCase(),
    'http.user_agent': request.userAgent ?? headers.get('user-agent')?.[0] ?? '',
    'http.cookie': request.cookie ?? headers.get('cookie')?.join('; ') ?? '',
    'ip.src': request.ip,
    'ip.src.country': request.country?.toUpperCase(),
    'ip.geoip.country': request.country?.toUpperCase(),
    'cf.threat_score': request.threatScore,
    'cf.bot_management.score': request.botScore,
    'cf.client.bot': request.verifiedBot,
    'cf.bot_management.verified_bot': request.verifiedBot,
    'cf.verified_bot_category': request.verifiedBotCategory,
  };
  let regexBudget = 100;
  function evaluate(tree: Expression, unavailable: Set<string>): boolean | undefined {
    switch (tree.kind) {
      case 'not': {
        const matched = evaluate(tree.child, unavailable);
        return matched === undefined ? undefined : !matched;
      }
      case 'group':
        return evaluate(tree.child, unavailable);
      case 'and':
      case 'or': {
        const decisive = tree.kind === 'or';
        let unknown = false;
        for (const child of tree.children) {
          const matched = evaluate(child, unavailable);
          if (matched === decisive) return decisive;
          if (matched === undefined) unknown = true;
        }
        return unknown ? undefined : !decisive;
      }
      case 'clause': {
        const { field, op, values } = tree.clause;
        const lhs = field.header === undefined
          ? (Object.hasOwn(mock, field.name) ? mock[field.name] : undefined)
          : headers.get(field.header)?.[field.index!];
        if (lhs === undefined) {
          unavailable.add(field.header ? 'header ' + field.header + '[' + field.index + ']' : field.name);
          return;
        }
        if (!op) {
          if (typeof lhs !== 'boolean') throw new Error('Expected a boolean field: ' + field.name);
          return lhs;
        }
        const includes = ({ raw, value, quoted }: Literal) => {
          if (field.name === 'ip.src' && typeof lhs === 'string' && !quoted) return matchesIp(lhs, raw);
          if (op === 'in' && typeof lhs === 'number' && !quoted && raw.includes('..')) {
            const [start, end] = raw.split('..').map(Number);
            return lhs >= start! && lhs <= end!;
          }
          return lhs === value;
        };
        const rhs = values[0]!;
        if (op === 'in') {
          const lists = values.filter((v) => !v.quoted && v.raw.startsWith('$'));
          if (values.some((v) => !lists.includes(v) && includes(v))) return true;
          if (lists.length) {
            for (const v of lists) unavailable.add(v.raw);
            return;
          }
          return false;
        }
        if (op === 'eq') return includes(rhs);
        if (op === 'ne') return !includes(rhs);
        const value = rhs.value;
        if ((typeof lhs === 'number' && typeof value === 'number') || (typeof lhs === 'string' && typeof value === 'string')) {
          if (op === 'gt') return lhs > value;
          if (op === 'ge') return lhs >= value;
          if (op === 'lt') return lhs < value;
          if (op === 'le') return lhs <= value;
        }
        if (typeof lhs !== 'string' || typeof value !== 'string') throw new Error('Invalid operand types for ' + op);
        if (op === 'contains') return lhs.includes(value);
        if (op === 'starts_with') return lhs.startsWith(value);
        if (op === 'ends_with') return lhs.endsWith(value);

        // shortcut: JavaScript regex syntax with a time budget, use a Wirefilter-compatible engine for exact Rust regex parity.
        if (regexBudget < 1) throw new Error('Dry run exceeded its regex time budget');
        const start = performance.now();
        const ignoreCase = op === 'wildcard' || (op === 'matches' && value.startsWith('(?i)'));
        const pattern = op === 'matches' ? (ignoreCase ? value.slice(4) : value) : wildcardPattern(value);
        try {
          return boundedRegex.runInNewContext(
            { pattern, value: lhs, flags: op === 'matches' ? (ignoreCase ? 'iu' : 'u') : (ignoreCase ? 'isu' : 'su') },
            { timeout: Math.min(20, Math.floor(regexBudget)) }
          ) as boolean;
        } finally {
          regexBudget -= performance.now() - start;
        }
      }
    }
  }
  return evaluate;
}

export type DryRunRule = Record<string, unknown>;

interface RuleEvaluation {
  ruleId: string;
  description: string;
  enabled: boolean;
  matched: boolean;
  action: string;
  explanationZh: string;
  explanationEn: string;
  error?: string;
}

const terminating = new Set(['block', 'challenge', 'js_challenge', 'managed_challenge', 'redirect', 'serve_error']);

export function evaluateRulesetDryRun(rules: DryRunRule[], mockRequest: MockRequest): {
  matchedRules: RuleEvaluation[];
  evaluations: RuleEvaluation[];
  finalAction: string | null;
  stoppedAtRuleId: string | null;
} {
  const url = httpUrl(mockRequest.url);
  const evaluate = simulate(url, mockRequest);
  let finalAction: string | null = null;
  let stoppedAtRuleId: string | null = null;
  const evaluations = rules.map((rule, index) => {
    const entry: RuleEvaluation = {
      ruleId: [rule.id, rule.ref].find((value): value is string => typeof value === 'string' && value.length > 0) ?? String(index + 1),
      description: typeof rule.description === 'string' ? rule.description : '',
      enabled: rule.enabled !== false,
      matched: false,
      action: typeof rule.action === 'string' ? rule.action : '',
      explanationZh: '',
      explanationEn: '',
    };
    if (!entry.enabled || stoppedAtRuleId !== null) {
      entry.explanationZh = entry.enabled ? '已被前一条规则跳过' : '规则已停用';
      entry.explanationEn = entry.enabled ? 'Skipped after an earlier rule' : 'Rule is disabled';
      return entry;
    }
    try {
      if (typeof rule.expression !== 'string' || !entry.action) throw new Error('Rule requires an expression and action');
      const tree = parse(rule.expression);
      const summary = explain(tree);
      entry.explanationZh = summary.zh;
      entry.explanationEn = summary.en;
      const unavailable = new Set<string>();
      const matched = evaluate(tree, unavailable);
      if (matched === undefined) throw new Error('Unavailable in dry run: ' + [...unavailable].join(', '));
      entry.matched = matched;
      if (matched && rule.ratelimit) {
        entry.explanationZh += '（已匹配条件，未模拟请求计数）';
        entry.explanationEn += ' (condition matched, rate counter unavailable)';
      } else if (matched) {
        finalAction = entry.action;
        const params = rule.action_parameters as { ruleset?: string } | undefined;
        if (terminating.has(entry.action) || (entry.action === 'skip' && params?.ruleset === 'current')) {
          stoppedAtRuleId = entry.ruleId;
        }
      }
    } catch (err) {
      entry.error = err instanceof Error ? err.message : 'Could not evaluate expression';
      entry.explanationZh ||= '无法解析规则条件';
      entry.explanationEn ||= 'Could not parse rule condition';
    }
    return entry;
  });
  return { matchedRules: evaluations.filter((r) => r.matched), evaluations, finalAction, stoppedAtRuleId };
}

export function httpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(400, 'Invalid URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new ApiError(400, 'Expected an HTTP or HTTPS URL without credentials');
  }
  return url;
}

const privateIps = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) privateIps.addSubnet(network, bits);
privateIps.addAddress('168.63.129.16'); // Azure's host virtual IP, reachable from some guests.
for (const [network, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) privateIps.addSubnet(network, bits, 'ipv6');
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

function isPublicIp(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !privateIps.check(address) :
    family === 6 && globalIpv6.check(address, 'ipv6') && !privateIps.check(address, 'ipv6');
}

async function resolveAddresses(hostname: string): Promise<string[]> {
  return (await lookup(hostname + '.', { all: true })).map(({ address }) => address);
}

function requestPinned(url: URL, address: string, method: 'HEAD' | 'GET', signal: AbortSignal) {
  // Native HTTP does not follow redirects. The vetted IP is used directly, with the original Host and TLS identity.
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<{ status: number; statusText: string; headers: Record<string, string> }>((resolve, reject) => {
    const req = request({
      hostname: address,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      ...(url.protocol === 'https:' ? { servername: url.hostname, rejectUnauthorized: true } : {}),
      path: url.pathname + url.search,
      headers: { Host: url.host },
      method,
      agent: false,
      signal,
    }, (res) => {
      const headers = Object.fromEntries(Object.entries(res.headers).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]]
      ));
      resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers });
      res.destroy();
    });
    req.on('error', reject);
    req.end();
  });
}

export async function probeLiveUrl(
  zoneName: string,
  targetUrl: string,
  method: 'HEAD' | 'GET',
  deps = { resolveAddresses, requestPinned }
) {
  const url = httpUrl(targetUrl);
  const hostname = url.hostname;
  const zone = zoneName.toLowerCase().replace(/\.$/, '');
  if (method !== 'HEAD' && method !== 'GET') throw new ApiError(400, 'Expected HEAD or GET');
  if (!zone || !hostname.includes('.') || hostname.endsWith('.') || hostname.endsWith('.localhost') ||
      isIP(hostname) || (hostname !== zone && !hostname.endsWith('.' + zone))) {
    throw new ApiError(400, 'Probe URL must target the zone or one of its subdomains');
  }
  const started = performance.now();
  const signal = AbortSignal.timeout(8000);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new ApiError(504, 'Live probe timed out')), { once: true });
  });
  try {
    const addresses = await Promise.race([deps.resolveAddresses(hostname), expired]);
    if (!addresses.length || addresses.some((address) => !isPublicIp(address))) {
      throw new ApiError(400, 'Probe hostname must resolve only to public IP addresses');
    }
    const address = addresses.find((ip) => isIP(ip) === 4) ?? addresses[0]!;
    const response = await Promise.race([deps.requestPinned(url, address, method, signal), expired]);
    const { headers } = response;
    return {
      ...response,
      latencyMs: Math.round(performance.now() - started),
      cfCacheStatus: headers['cf-cache-status'] ?? null,
      cfRay: headers['cf-ray'] ?? null,
      server: headers.server ?? null,
      location: headers.location ?? null,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw signal.aborted ? new ApiError(504, 'Live probe timed out') : new ApiError(502, 'Live probe failed');
  }
}
