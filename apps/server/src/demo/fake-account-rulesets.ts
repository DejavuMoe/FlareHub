import type { DemoAccount } from './data';
import { fail, ok, route } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Account rulesets of the WAF custom phase (Enterprise): custom rulesets kept in the account and the account entry
// point that deploys them with `execute` rules. Northwind Trading (an Enterprise zone) starts with two custom
// rulesets, one deployed to every Enterprise zone; the other accounts have no Enterprise zone and are refused.
// ---------------------------------------------------------------------------------------

export const WAF_PHASE = 'http_request_firewall_custom';
const MAX_CUSTOM = 10;
const MAX_RULES = 100;

interface Rule {
  id: string;
  version: string;
  action: string;
  expression: string;
  description: string;
  enabled: boolean;
  ref: string;
  last_updated: string;
  [key: string]: unknown;
}

interface Ruleset {
  id: string;
  name: string;
  description: string;
  kind: 'custom' | 'root';
  phase: string;
  version: number;
  last_updated: string;
  rules: Rule[];
}

interface AccountState {
  custom: Ruleset[];
  entrypoint: Ruleset | null;
}

const state = new Map<string, AccountState>();

const enterprise = (account: DemoAccount) => account.zones.some((zone) => zone.plan === 'enterprise');

type Seed = [description: string, expression: string, action: string, enabled: boolean, ageDays: number];

const BASELINE: Seed[] = [
  ['Block vulnerability scanners', '(http.user_agent contains "sqlmap") or (http.user_agent contains "nikto")', 'block', true, 120],
  ['Challenge WordPress logins', '(http.request.uri.path wildcard "/wp-login*") or (http.request.uri.path eq "/xmlrpc.php")', 'managed_challenge', true, 90],
  ['Log API writes', '(starts_with(http.request.uri.path, "/api/") and http.request.method in {"POST" "PUT" "DELETE"})', 'log', false, 30],
];

const PARTNERS: Seed[] = [
  ['Block partner API without a key', '(starts_with(http.request.uri.path, "/partner/") and not any(http.request.headers.names[*] eq "x-partner-key"))', 'block', true, 14],
];

function seedRuleset(account: DemoAccount, name: string, description: string, seeds: Seed[], age: number): Ruleset {
  const rules = seeds.map(([desc, expression, action, enabled, ageDays], index): Rule => {
    const id = hex(`account-waf-rule:${account.key}:${name}:${index}`);
    return { id, version: '1', action, expression, description: desc, enabled, ref: id, last_updated: daysAgo(ageDays) };
  });
  return {
    id: hex(`account-waf:${account.key}:${name}`), name, description, kind: 'custom', phase: WAF_PHASE,
    version: rules.length, last_updated: daysAgo(Math.min(age, ...seeds.map((seed) => seed[4]))), rules,
  };
}

function stateOf(account: DemoAccount): AccountState {
  let entry = state.get(account.id);
  if (!entry) {
    entry = { custom: [], entrypoint: null };
    if (account.key === 'northwind' && enterprise(account)) {
      const baseline = seedRuleset(account, 'Northwind baseline', 'Rules every Northwind site runs', BASELINE, 120);
      const partners = seedRuleset(account, 'Partner API', 'Rules for partner integrations', PARTNERS, 14);
      entry.custom = [baseline, partners];
      const id = hex(`account-waf-deploy:${account.key}`);
      entry.entrypoint = {
        id: hex(`account-waf-entrypoint:${account.key}`), name: 'default', description: '', kind: 'root', phase: WAF_PHASE,
        version: 1, last_updated: daysAgo(110),
        rules: [{
          id, version: '1', action: 'execute', action_parameters: { id: baseline.id }, expression: '(cf.zone.plan eq "ENT")',
          description: 'Baseline for every Enterprise zone', enabled: true, ref: id, last_updated: daysAgo(110),
        }],
      };
    }
    state.set(account.id, entry);
  }
  return entry;
}

const api = (ruleset: Ruleset) => clone({ ...ruleset, version: String(ruleset.version) });
const summary = ({ rules: _rules, ...rest }: Ruleset) => clone({ ...rest, version: String(rest.version) });

function touch(ruleset: Ruleset) {
  ruleset.version++;
  ruleset.last_updated = nowIso();
}

/** The WAF entry point of an account (the bulk redirect fake answers its own phase). */
export function wafEntrypoint(account: DemoAccount) {
  const entry = stateOf(account).entrypoint;
  return entry ? api(entry) : null;
}

function requireEnterprise(account: DemoAccount) {
  if (!enterprise(account)) fail(403, 20206, 'account custom rulesets need an Enterprise zone');
}

function findRuleset(account: DemoAccount, id: string): Ruleset {
  const entry = stateOf(account);
  const ruleset = entry.custom.find((item) => item.id === id) ?? (entry.entrypoint?.id === id ? entry.entrypoint : undefined);
  if (!ruleset) fail(404, 10007, `could not find ruleset ${id}`);
  return ruleset;
}

const READ_ONLY = new Set(['id', 'version', 'last_updated', 'categories', 'position']);

function ruleFrom(entry: AccountState, ruleset: Ruleset, input: unknown, previous?: Rule): Rule {
  if (!input || typeof input !== 'object') fail(400, 20120, 'rule must be an object');
  const body = input as Record<string, unknown>;
  if (typeof body.expression !== 'string' || !body.expression.trim()) fail(400, 20127, "rule is missing a non-empty 'expression'");
  if (typeof body.action !== 'string' || !body.action) fail(400, 20121, "rule is missing an 'action'");
  if (ruleset.kind === 'root') {
    // Like upstream: the account entry point only executes custom rulesets, and only on Enterprise zones.
    const target = (body.action_parameters as { id?: unknown } | undefined)?.id;
    if (body.action !== 'execute') fail(400, 20120, 'rules of the account entry point must use the execute action');
    if (!entry.custom.some((item) => item.id === target)) fail(400, 20120, `execute action references unknown ruleset ${String(target)}`);
    if (!body.expression.includes('cf.zone.plan eq "ENT"')) fail(400, 20120, 'the expression must include cf.zone.plan eq "ENT"');
  } else if (body.action === 'execute') {
    fail(400, 20120, 'a custom ruleset cannot execute another ruleset');
  }
  const id = previous?.id ?? newId('rule');
  const rule: Rule = {
    id,
    version: String(Number(previous?.version ?? 0) + 1),
    action: body.action,
    expression: body.expression,
    description: typeof body.description === 'string' ? body.description : '',
    enabled: body.enabled !== false,
    ref: typeof body.ref === 'string' && body.ref ? body.ref : (previous?.ref ?? id),
    last_updated: nowIso(),
  };
  for (const [key, value] of Object.entries(body)) {
    if (READ_ONLY.has(key) || key in rule || value === undefined || value === null) continue;
    rule[key] = clone(value);
  }
  return rule;
}

function sameContent(a: Rule, b: Rule): boolean {
  const strip = ({ id: _i, version: _v, last_updated: _l, ...rest }: Rule) => JSON.stringify(Object.entries(rest).sort(([x], [y]) => x.localeCompare(y)));
  return strip(a) === strip(b);
}

function place(rules: Rule[], rule: Rule, position: unknown): void {
  const pos = (position && typeof position === 'object' ? position : {}) as { index?: unknown; before?: unknown; after?: unknown };
  let at = rules.length;
  if (typeof pos.index === 'number') at = Math.min(Math.max(pos.index - 1, 0), rules.length);
  else if (typeof pos.before === 'string') {
    const i = rules.findIndex((r) => r.id === pos.before);
    if (i < 0) fail(400, 20138, `position.before references unknown rule ${pos.before}`);
    at = i;
  } else if (typeof pos.after === 'string') {
    const i = rules.findIndex((r) => r.id === pos.after);
    if (i < 0) fail(400, 20138, `position.after references unknown rule ${pos.after}`);
    at = i + 1;
  }
  rules.splice(at, 0, rule);
}

function deployedIn(entry: AccountState, rulesetId: string): boolean {
  return (entry.entrypoint?.rules ?? []).some((rule) => (rule.action_parameters as { id?: unknown } | undefined)?.id === rulesetId);
}

export function registerAccountRulesetRoutes(): void {
  route('GET', '/accounts/:accountId/rulesets', (req) => {
    const entry = stateOf(req.account);
    const list = [...entry.custom, ...(entry.entrypoint ? [entry.entrypoint] : [])].map(summary);
    return ok(list, { result_info: { cursors: {}, count: list.length, per_page: 50 } });
  });

  route('POST', '/accounts/:accountId/rulesets', (req) => {
    requireEnterprise(req.account);
    const entry = stateOf(req.account);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.phase !== WAF_PHASE) fail(400, 20001, `the demo keeps account rulesets of the ${WAF_PHASE} phase only`);
    if (typeof body.name !== 'string' || !body.name.trim()) fail(400, 20002, "'name' is required");
    const now = nowIso();
    if (body.kind === 'root') {
      if (entry.entrypoint) fail(400, 20020, 'an entry point ruleset already exists for this phase');
      const ruleset: Ruleset = { id: newId('ruleset'), name: body.name, description: String(body.description ?? ''), kind: 'root', phase: WAF_PHASE, version: 0, last_updated: now, rules: [] };
      entry.entrypoint = ruleset;
      try {
        for (const input of Array.isArray(body.rules) ? body.rules : []) ruleset.rules.push(ruleFrom(entry, ruleset, input));
      } catch (err) {
        entry.entrypoint = null;
        throw err;
      }
      touch(ruleset);
      return api(ruleset);
    }
    if (body.kind !== 'custom') fail(400, 20001, "'kind' must be custom or root");
    if (entry.custom.length >= MAX_CUSTOM) fail(400, 20217, `exceeded maximum number of custom rulesets: ${MAX_CUSTOM}`);
    const ruleset: Ruleset = { id: newId('ruleset'), name: body.name, description: String(body.description ?? ''), kind: 'custom', phase: WAF_PHASE, version: 0, last_updated: now, rules: [] };
    for (const input of Array.isArray(body.rules) ? body.rules : []) ruleset.rules.push(ruleFrom(entry, ruleset, input));
    entry.custom.push(ruleset);
    touch(ruleset);
    return api(ruleset);
  });

  route('GET', '/accounts/:accountId/rulesets/:rulesetId', (req) => api(findRuleset(req.account, req.params.rulesetId ?? '')));

  route('PUT', '/accounts/:accountId/rulesets/:rulesetId', (req) => {
    const ruleset = findRuleset(req.account, req.params.rulesetId ?? '');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const inputs = Array.isArray(body.rules) ? body.rules : [];
    if (inputs.length > MAX_RULES) fail(400, 20217, `exceeded maximum number of rules: ${MAX_RULES}`);
    const byRef = new Map(ruleset.rules.map((rule) => [rule.ref, rule]));
    ruleset.rules = inputs.map((input) => {
      const ref = (input as { ref?: unknown })?.ref;
      const previous = typeof ref === 'string' ? byRef.get(ref) : undefined;
      const next = ruleFrom(stateOf(req.account), ruleset, input, previous);
      return previous && sameContent(previous, next) ? previous : next;
    });
    if (typeof body.name === 'string' && body.name.trim()) ruleset.name = body.name;
    if (typeof body.description === 'string') ruleset.description = body.description;
    touch(ruleset);
    return api(ruleset);
  });

  route('DELETE', '/accounts/:accountId/rulesets/:rulesetId', (req) => {
    const entry = stateOf(req.account);
    const ruleset = findRuleset(req.account, req.params.rulesetId ?? '');
    if (ruleset.kind === 'root') {
      entry.entrypoint = null;
      return null;
    }
    if (deployedIn(entry, ruleset.id)) fail(400, 20023, `ruleset ${ruleset.id} is referenced by the entry point ruleset and cannot be deleted`);
    entry.custom = entry.custom.filter((item) => item !== ruleset);
    return null;
  });

  route('POST', '/accounts/:accountId/rulesets/:rulesetId/rules', (req) => {
    const ruleset = findRuleset(req.account, req.params.rulesetId ?? '');
    if (ruleset.rules.length >= MAX_RULES) fail(400, 20217, `exceeded maximum number of rules: ${MAX_RULES}`);
    place(ruleset.rules, ruleFrom(stateOf(req.account), ruleset, req.body), req.body?.position);
    touch(ruleset);
    return api(ruleset);
  });

  route('PATCH', '/accounts/:accountId/rulesets/:rulesetId/rules/:ruleId', (req) => {
    const ruleset = findRuleset(req.account, req.params.rulesetId ?? '');
    const index = ruleset.rules.findIndex((rule) => rule.id === req.params.ruleId);
    if (index < 0) fail(404, 10007, `could not find rule ${req.params.ruleId}`);
    const previous = ruleset.rules[index]!;
    const next = ruleFrom(stateOf(req.account), ruleset, req.body, previous);
    const updated = sameContent(previous, next) ? previous : next;
    ruleset.rules.splice(index, 1);
    if (req.body?.position) place(ruleset.rules, updated, req.body.position);
    else ruleset.rules.splice(index, 0, updated);
    touch(ruleset);
    return api(ruleset);
  });

  route('DELETE', '/accounts/:accountId/rulesets/:rulesetId/rules/:ruleId', (req) => {
    const ruleset = findRuleset(req.account, req.params.rulesetId ?? '');
    const index = ruleset.rules.findIndex((rule) => rule.id === req.params.ruleId);
    if (index < 0) fail(404, 10007, `could not find rule ${req.params.ruleId}`);
    ruleset.rules.splice(index, 1);
    touch(ruleset);
    return api(ruleset);
  });
}
