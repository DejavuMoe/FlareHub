import type { PlanId } from './zone-context';

/**
 * Plan-aware guard for the Rulesets Engine (SPEC §2.5): rule quotas per phase and plan, and
 * expression features (regex) that the Free plan rejects. Validated locally so users get an
 * actionable message instead of a Cloudflare 400/403 after submitting.
 */
export interface PhaseInfo {
  label: string;
  limits: Record<PlanId, number>;
}

const STANDARD: Record<PlanId, number> = { free: 10, pro: 25, business: 50, enterprise: 300 };

export const RULESET_PHASES: Record<string, PhaseInfo> = {
  http_request_firewall_custom: {
    label: 'Custom WAF Rules',
    limits: { free: 5, pro: 20, business: 100, enterprise: 1000 },
  },
  http_config_settings: { label: 'Configuration Rules', limits: STANDARD },
  http_request_cache_settings: { label: 'Cache Rules', limits: STANDARD },
  http_request_dynamic_redirect: { label: 'Single Redirects', limits: STANDARD },
  http_request_transform: { label: 'URL Rewrite Rules', limits: STANDARD },
  http_request_late_transform: { label: 'Request Header Transform Rules', limits: STANDARD },
  http_response_headers_transform: { label: 'Response Header Transform Rules', limits: STANDARD },
  http_request_origin: { label: 'Origin Rules', limits: { free: 10, pro: 25, business: 50, enterprise: 300 } },
  http_ratelimit: { label: 'Rate Limiting Rules', limits: { free: 1, pro: 2, business: 5, enterprise: 100 } },
};

export const SUPPORTED_PHASES = Object.keys(RULESET_PHASES);

/** Plans whose rule expressions may use regular expressions (`matches` / `~`, `regex_replace`). */
const REGEX_PLANS: ReadonlySet<PlanId> = new Set<PlanId>(['business', 'enterprise']);

export function regexAllowed(plan: PlanId): boolean {
  return REGEX_PLANS.has(plan);
}

export interface RulesetIssue {
  code: 'unknown_phase' | 'quota_exceeded' | 'regex_not_allowed' | 'invalid_rule' | 'ratelimit_free_restriction';
  message: string;
  ruleIndex?: number;
}

/** Removes string literals (`"..."`, raw `r"..."` / `r#"..."#`) so operators inside strings are ignored. */
export function stripStringLiterals(expression: string): string {
  return expression
    .replace(/r(#+)"[\s\S]*?"\1/g, '""')
    .replace(/r"[^"]*"/g, '""')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/** True when a Rules language expression uses a regex operator or function. */
export function usesRegex(expression: string): { uses: boolean; operator?: string } {
  const code = stripStringLiterals(expression);
  if (/\bmatches\b/.test(code)) return { uses: true, operator: 'matches' };
  if (/(^|[\s)])~(\s|$|")/.test(code)) return { uses: true, operator: '~' };
  if (/\bregex_replace\s*\(/.test(code)) return { uses: true, operator: 'regex_replace()' };
  return { uses: false };
}

function ruleLabel(rule: Record<string, unknown>, index: number): string {
  const desc = typeof rule.description === 'string' && rule.description ? ` ('${rule.description}')` : '';
  return `Rule #${index + 1}${desc}`;
}

/** Collects expressions of a rule, including those embedded in action parameters. */
function expressionsOf(rule: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof rule.expression === 'string') out.push(rule.expression);
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || !v || typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'expression' && typeof val === 'string') out.push(val);
      else walk(val, depth + 1);
    }
  };
  walk(rule.action_parameters, 0);
  return out;
}

export function validateRuleset(phase: string, plan: PlanId, rules: Array<Record<string, unknown>>): RulesetIssue[] {
  const info = RULESET_PHASES[phase];
  if (!info) {
    return [
      {
        code: 'unknown_phase',
        message: `Unsupported phase '${phase}'. Supported phases: ${SUPPORTED_PHASES.join(', ')}.`,
      },
    ];
  }
  const issues: RulesetIssue[] = [];
  const limit = info.limits[plan];
  if (rules.length > limit) {
    const excess = rules.length - limit;
    issues.push({
      code: 'quota_exceeded',
      message: `The ${plan} plan allows at most ${limit} ${info.label} (${phase}); you submitted ${rules.length}. Remove ${excess} rule(s), merge conditions with 'or' / 'in {…}' into fewer rules, or upgrade the plan.`,
    });
  }

  rules.forEach((rule, index) => {
    if (!rule || typeof rule !== 'object') {
      issues.push({ code: 'invalid_rule', message: `Rule #${index + 1} must be an object`, ruleIndex: index });
      return;
    }
    if (typeof rule.expression !== 'string' || !rule.expression.trim()) {
      issues.push({ code: 'invalid_rule', message: `${ruleLabel(rule, index)} needs a non-empty 'expression'`, ruleIndex: index });
    }
    if (typeof rule.action !== 'string' || !rule.action) {
      issues.push({ code: 'invalid_rule', message: `${ruleLabel(rule, index)} needs an 'action'`, ruleIndex: index });
    }
    if (!regexAllowed(plan)) {
      for (const expr of expressionsOf(rule)) {
        const r = usesRegex(expr);
        if (r.uses) {
          issues.push({
            code: 'regex_not_allowed',
            message: `${ruleLabel(rule, index)} uses the regular-expression operator '${r.operator}', which is not available on the ${plan} plan. Rewrite it with 'contains', 'wildcard', 'starts_with()' / 'ends_with()' or 'in {…}', or upgrade to Business.`,
            ruleIndex: index,
          });
          break;
        }
      }
    }
    if (phase === 'http_ratelimit' && plan === 'free') {
      const rl = (rule.ratelimit ?? {}) as { period?: unknown; characteristics?: unknown; mitigation_timeout?: unknown };
      if (rl.period !== undefined && rl.period !== 10) {
        issues.push({
          code: 'ratelimit_free_restriction',
          message: `${ruleLabel(rule, index)}: the Free plan only supports a 10-second rate-limiting period (got ${String(rl.period)}).`,
          ruleIndex: index,
        });
      }
      const chars = Array.isArray(rl.characteristics) ? (rl.characteristics as unknown[]) : [];
      const extra = chars.filter((ch) => ch !== 'ip.src' && ch !== 'cf.colo.id');
      if (extra.length) {
        issues.push({
          code: 'ratelimit_free_restriction',
          message: `${ruleLabel(rule, index)}: the Free plan only counts requests by IP ('ip.src' + 'cf.colo.id'); remove ${extra.map(String).join(', ')}.`,
          ruleIndex: index,
        });
      }
    }
  });
  return issues;
}
