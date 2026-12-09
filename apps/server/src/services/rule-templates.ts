import { isDeepStrictEqual } from 'node:util';
import { RULESET_PHASES } from './rulesets';
import { normalizePlan, type PlanId } from './zone-context';

interface RuleTemplate {
  id: string;
  phase: string;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
  ratelimit?: { characteristics: string[]; period: number; requests_per_period: number; mitigation_timeout: number };
  minPlan: PlanId;
  category: 'security' | 'performance' | 'seo' | 'compliance';
  baseline?: true;
}

export const RULE_TEMPLATES: RuleTemplate[] = [
  {
    id: 'block-probe-scanners',
    phase: 'http_request_firewall_custom',
    title: { zh: '拦截 WordPress 与敏感文件探测', en: 'Block WordPress and secret-file probes' },
    description: {
      zh: '适用于非 WordPress 站点，拦截常见的登录、XML-RPC、.env 与 .git 探测。',
      en: 'On sites without WordPress, block common login, XML-RPC, .env, and .git probes.',
    },
    expression: 'http.request.uri.path in {"/wp-login.php" "/xmlrpc.php" "/.env"} or starts_with(http.request.uri.path, "/.git/") or starts_with(http.request.uri.path, "/wp-admin/")',
    action: 'block',
    minPlan: 'free',
    category: 'security',
  },
  {
    id: 'admin-country',
    phase: 'http_request_firewall_custom',
    title: { zh: '按国家或地区保护后台', en: 'Restrict admin by country' },
    description: { zh: '将 TW、JP 替换为允许访问后台的地区。', en: 'Replace TW and JP with the locations allowed to access admin.' },
    expression: '(http.request.uri.path eq "/admin" or starts_with(http.request.uri.path, "/admin/")) and not ip.src.country in {"TW" "JP"}',
    action: 'block',
    minPlan: 'free',
    category: 'security',
  },
  {
    id: 'admin-ip',
    phase: 'http_request_firewall_custom',
    title: { zh: '用可信 IP 保护后台', en: 'Restrict admin to trusted IPs' },
    description: { zh: '部署前将示例网段换成办公室或 VPN 的公网地址。', en: 'Replace the example network with your office or VPN egress before applying.' },
    expression: '(http.request.uri.path eq "/admin" or starts_with(http.request.uri.path, "/admin/")) and not ip.src in {192.0.2.0/24}',
    action: 'block',
    minPlan: 'free',
    category: 'security',
  },
  {
    id: 'block-ai-crawlers',
    phase: 'http_request_firewall_custom',
    title: { zh: '拦截已识别的 AI 爬虫', en: 'Block verified AI crawlers' },
    description: { zh: '拦截 Cloudflare 归类为 AI Crawler 的已验证机器人。', en: 'Block verified bots Cloudflare classifies as AI Crawler.' },
    expression: 'cf.verified_bot_category eq "AI Crawler"',
    action: 'block',
    minPlan: 'free',
    category: 'security',
  },
  {
    id: 'cache-static-assets',
    phase: 'http_request_cache_settings',
    title: { zh: '长期缓存静态资源', en: 'Cache static assets for longer' },
    description: { zh: '仅在 /assets/ 存放公开且带版本号的文件时启用，边缘缓存一天。', en: 'Cache /assets/ at the edge for one day. Enable for a directory of public, versioned files.' },
    expression: 'starts_with(http.request.uri.path, "/assets/") and http.request.method in {"GET" "HEAD"}',
    action: 'set_cache_settings',
    action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 86400 } },
    minPlan: 'free',
    category: 'performance',
  },
  {
    id: 'bypass-api-cache',
    phase: 'http_request_cache_settings',
    title: { zh: 'API 不使用缓存', en: 'Bypass cache for API routes' },
    description: { zh: '让 /api 与 /api/ 下的请求始终到达源站。', en: 'Bypass the Cloudflare edge cache for /api and paths below it.' },
    expression: 'http.request.uri.path eq "/api" or starts_with(http.request.uri.path, "/api/")',
    action: 'set_cache_settings',
    action_parameters: { cache: false },
    minPlan: 'free',
    category: 'performance',
  },
  {
    id: 'force-https',
    phase: 'http_request_dynamic_redirect',
    title: { zh: '强制使用 HTTPS', en: 'Redirect HTTP to HTTPS' },
    description: { zh: '用 308 跳转保留主机名、请求方法、路径及查询字符串。', en: 'Use a 308 redirect to keep the host, method, path, and query.' },
    expression: 'not ssl',
    action: 'redirect',
    action_parameters: {
      from_value: {
        target_url: { expression: 'concat("https://", http.host, http.request.uri.path)' },
        status_code: 308,
        preserve_query_string: true,
      },
    },
    minPlan: 'free',
    category: 'seo',
    baseline: true,
  },
  {
    id: 'redirect-apex-to-www',
    phase: 'http_request_dynamic_redirect',
    title: { zh: '将根域名重定向到 www', en: 'Redirect the apex to www' },
    description: { zh: '将条件与目标中的 example.com 换成你的域名。', en: 'Replace example.com with your domain in both the match and the destination.' },
    expression: 'http.host eq "example.com"',
    action: 'redirect',
    action_parameters: {
      from_value: {
        target_url: { expression: 'concat("https://www.example.com", http.request.uri.path)' },
        status_code: 301,
        preserve_query_string: true,
      },
    },
    minPlan: 'free',
    category: 'seo',
  },
  {
    id: 'https-security-headers',
    phase: 'http_response_headers_transform',
    title: { zh: '为 HTTPS 添加安全响应标头', en: 'Set HTTPS security headers' },
    description: { zh: 'HTTPS 稳定后启用 HSTS，并阻止其他站点嵌入页面。', en: 'Enable HSTS after HTTPS is stable and allow framing only by the same origin.' },
    expression: 'ssl',
    action: 'rewrite',
    action_parameters: {
      headers: {
        'strict-transport-security': { operation: 'set', value: 'max-age=31536000' },
        'x-frame-options': { operation: 'set', value: 'SAMEORIGIN' },
        'x-content-type-options': { operation: 'set', value: 'nosniff' },
      },
    },
    minPlan: 'free',
    category: 'security',
    baseline: true,
  },
  {
    id: 'referrer-policy',
    phase: 'http_response_headers_transform',
    title: { zh: '限制跨站 Referer 信息', en: 'Limit cross-site referrer data' },
    description: { zh: '跨站请求只发送来源站点，不发送原页面路径或参数。', en: 'Send only the origin on cross-site requests and omit the referrer on HTTPS downgrades.' },
    expression: 'true',
    action: 'rewrite',
    action_parameters: { headers: { 'referrer-policy': { operation: 'set', value: 'strict-origin-when-cross-origin' } } },
    minPlan: 'free',
    category: 'compliance',
    baseline: true,
  },
  {
    id: 'automatic-https-rewrites',
    phase: 'http_config_settings',
    title: { zh: '自动改写混合内容链接', en: 'Rewrite mixed-content links' },
    description: { zh: '为 HTTPS 页面改写 Cloudflare 确认可使用 HTTPS 的资源链接。', en: 'On HTTPS pages, upgrade resource links Cloudflare knows can use HTTPS.' },
    expression: 'ssl',
    action: 'set_config',
    action_parameters: { automatic_https_rewrites: true },
    minPlan: 'free',
    category: 'security',
  },
  {
    id: 'obfuscate-contact-email',
    phase: 'http_config_settings',
    title: { zh: '混淆联系页上的邮箱地址', en: 'Obfuscate contact-page email addresses' },
    description: { zh: '为联系页面开启 Cloudflare 邮箱混淆，减少自动采集。', en: 'Enable Cloudflare email obfuscation on the contact page to deter automated harvesting.' },
    expression: 'http.request.uri.path in {"/contact" "/contact/"}',
    action: 'set_config',
    action_parameters: { email_obfuscation: true },
    minPlan: 'free',
    category: 'compliance',
  },
  {
    id: 'rate-limit-login',
    phase: 'http_ratelimit',
    title: { zh: '限制登录请求频率', en: 'Rate-limit login requests' },
    description: { zh: '同一 IP 在 10 秒内访问 /login 超过 10 次时，拦截 10 秒。可用于免费计划。', en: 'Block requests to /login for 10 seconds after an IP exceeds 10 requests in 10 seconds. Works on Free.' },
    expression: 'http.request.uri.path eq "/login"',
    action: 'block',
    ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 10, mitigation_timeout: 10 },
    minPlan: 'free',
    category: 'security',
  },
];

interface AuditableRuleset {
  phase: string;
  rules: Array<Record<string, unknown>>;
}

function expressionKey(expression: unknown): string {
  return typeof expression === 'string' ? expression.trim() : '';
}

const planOrder: PlanId[] = ['free', 'pro', 'business', 'enterprise'];

export function auditZoneRulesets(zonePlan: string, rulesets: AuditableRuleset[]) {
  const plan = normalizePlan(zonePlan);
  const disabledRules: { phase: string; ruleId: string }[] = [];
  const duplicateExpressions: { phase: string; expression: string; ruleIds: string[] }[] = [];
  const activeRules = new Map<string, AuditableRuleset['rules']>();
  const quota = rulesets.map(({ phase, rules }) => {
    const limit = Object.hasOwn(RULESET_PHASES, phase) ? RULESET_PHASES[phase]!.limits[plan] : null;
    const byExpression = new Map<string, string[]>();
    activeRules.set(phase, rules.filter((rule) => rule.enabled !== false));
    rules.forEach((rule, i) => {
      const ruleId = [rule.id, rule.ref].find((value): value is string => typeof value === 'string' && value.length > 0) ?? String(i + 1);
      if (rule.enabled === false) disabledRules.push({ phase, ruleId });
      const expression = expressionKey(rule.expression);
      if (!expression) return;
      const ids = byExpression.get(expression) ?? [];
      ids.push(ruleId);
      byExpression.set(expression, ids);
    });
    for (const [expression, ruleIds] of byExpression) {
      if (ruleIds.length > 1) duplicateExpressions.push({ phase, expression, ruleIds });
    }
    return {
      phase, used: rules.length, limit,
      remaining: limit === null ? null : Math.max(0, limit - rules.length),
      overQuota: limit !== null && rules.length > limit,
    };
  });
  const recommendations = RULE_TEMPLATES.filter((template) =>
    template.baseline &&
    planOrder.indexOf(template.minPlan) <= planOrder.indexOf(plan) &&
    !activeRules.get(template.phase)?.some((rule) =>
      rule.action === template.action && expressionKey(rule.expression) === template.expression &&
      Object.entries(template.action_parameters ?? {}).every(([key, value]) =>
        isDeepStrictEqual((rule.action_parameters as Record<string, unknown> | undefined)?.[key], value)
      )
    )
  );
  return { plan, quota, disabledRules, duplicateExpressions, recommendations };
}
