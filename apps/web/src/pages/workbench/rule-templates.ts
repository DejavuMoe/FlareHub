import type { LocalizedText, RuleTemplate, RulesetRule } from '../../lib/api';
import type { Lang } from '../../lib/wirefilter';

/**
 * Built-in preset catalog. `GET /api/rules/templates` is authoritative; this list is only the fallback used when
 * that endpoint is unavailable (e.g. a server that predates it), so the drawer is never empty.
 */
export const LOCAL_RULE_TEMPLATES: RuleTemplate[] = [
  {
    id: 'block-countries', category: 'security', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '按国家/地区封禁', en: 'Block countries' },
    description: { zh: '阻止来自指定国家/地区的全部请求（替换 XX 为两位国家代码）。', en: 'Block every request from the listed countries (replace XX with ISO codes).' },
    rule: { description: 'Block selected countries', expression: '(ip.src.country in {"XX"})', action: 'block' },
  },
  {
    id: 'protect-admin', category: 'security', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '保护后台路径', en: 'Protect admin paths' },
    description: { zh: '对 /admin 与 /wp-login.php 发起托管质询。', en: 'Managed challenge for /admin and /wp-login.php.' },
    rule: { description: 'Challenge admin paths', expression: '(starts_with(http.request.uri.path, "/admin")) or (http.request.uri.path eq "/wp-login.php")', action: 'managed_challenge' },
  },
  {
    id: 'block-bad-ua', category: 'security', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '拦截恶意 User-Agent', en: 'Block bad user agents' },
    description: { zh: '阻止常见扫描器与采集工具的 User-Agent。', en: 'Block common scanners and scraping tools by user agent.' },
    rule: { description: 'Block scanners', expression: '(lower(http.user_agent) contains "sqlmap") or (lower(http.user_agent) contains "masscan") or (lower(http.user_agent) contains "nikto")', action: 'block' },
  },
  {
    id: 'block-sensitive-files', category: 'security', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '阻止访问敏感文件', en: 'Block sensitive files' },
    description: { zh: '阻止访问 .env、.git 等泄露风险高的文件。', en: 'Block requests for .env, .git and similar leak-prone files.' },
    rule: { description: 'Block sensitive files', expression: '(http.request.uri.path contains "/.env") or (http.request.uri.path contains "/.git")', action: 'block' },
  },
  {
    id: 'challenge-non-bot-post', category: 'security', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '登录接口质询', en: 'Challenge login POSTs' },
    description: { zh: '对非机器人的登录 POST 请求进行托管质询。', en: 'Managed challenge for login POSTs that are not known bots.' },
    rule: { description: 'Challenge login', expression: '(http.request.method eq "POST") and (http.request.uri.path eq "/login") and (not cf.client.bot)', action: 'managed_challenge' },
  },
  {
    id: 'bypass-cache-api', category: 'performance', phase: 'http_request_cache_settings', freePlan: true,
    title: { zh: 'API 绕过缓存', en: 'Bypass cache for API' },
    description: { zh: '确保 /api/ 下的动态响应永不缓存。', en: 'Never cache dynamic responses under /api/.' },
    rule: { description: 'Bypass cache for API', expression: '(starts_with(http.request.uri.path, "/api/"))', action: 'set_cache_settings', action_parameters: { cache: false } },
  },
  {
    id: 'cache-static', category: 'performance', phase: 'http_request_cache_settings', freePlan: true,
    title: { zh: '缓存静态资源', en: 'Cache static assets' },
    description: { zh: '让常见静态文件扩展名进入边缘缓存。', en: 'Make common static file extensions eligible for edge cache.' },
    rule: { description: 'Cache static assets', expression: '(http.request.uri.path.extension in {"css" "js" "png" "jpg" "svg" "webp" "woff2"})', action: 'set_cache_settings', action_parameters: { cache: true } },
  },
  {
    id: 'redirect-www', category: 'seo', phase: 'http_request_dynamic_redirect', freePlan: true,
    title: { zh: 'www 重定向到根域名', en: 'Redirect www to apex' },
    description: { zh: '301 永久重定向 www 到根域名并保留路径与参数（替换 example.com）。', en: '301 www to the apex domain, keeping path and query (replace example.com).' },
    rule: { description: 'Redirect www to apex', expression: '(http.host eq "www.example.com")', action: 'redirect', action_parameters: { from_value: { status_code: 301, target_url: { expression: 'concat("https://example.com", http.request.uri.path)' }, preserve_query_string: true } } },
  },
  {
    id: 'redirect-legacy-path', category: 'seo', phase: 'http_request_dynamic_redirect', freePlan: true,
    title: { zh: '旧路径永久迁移', en: 'Move a legacy path' },
    description: { zh: '把 /blog 下的旧链接 301 到 /posts。', en: '301 old /blog links to /posts.' },
    rule: { description: 'Move /blog to /posts', expression: '(starts_with(http.request.uri.path, "/blog/"))', action: 'redirect', action_parameters: { from_value: { status_code: 301, target_url: { expression: 'regex_replace(http.request.uri.path, "^/blog/", "/posts/")' }, preserve_query_string: true } } },
  },
  {
    id: 'hsts-header', category: 'compliance', phase: 'http_response_headers_transform', freePlan: true,
    title: { zh: '添加安全响应头', en: 'Add security headers' },
    description: { zh: '为所有响应加上 X-Content-Type-Options 与 Referrer-Policy。', en: 'Add X-Content-Type-Options and Referrer-Policy to every response.' },
    rule: { description: 'Security headers', expression: 'true', action: 'rewrite', action_parameters: { headers: { 'X-Content-Type-Options': { operation: 'set', value: 'nosniff' }, 'Referrer-Policy': { operation: 'set', value: 'strict-origin-when-cross-origin' } } } },
  },
  {
    id: 'geo-compliance-log', category: 'compliance', phase: 'http_request_firewall_custom', freePlan: true,
    title: { zh: '记录受监管地区访问', en: 'Log regulated regions' },
    description: { zh: '对欧盟访问仅记录日志，便于合规审计（Log 动作需企业版，否则请改为 skip）。', en: 'Log EU traffic for compliance audits (Log needs Enterprise; use skip otherwise).' },
    plans: ['enterprise'],
    rule: { description: 'Log EU traffic', expression: '(ip.src.is_in_european_union)', action: 'log' },
  },
];

export function localized(text: LocalizedText | undefined, lang: Lang): string {
  if (!text) return '';
  if (typeof text === 'string') return text;
  return (lang === 'zh' ? text.zh ?? text['zh-CN'] ?? text.en : text.en ?? text.zh ?? text['zh-CN']) ?? '';
}

export function templateTitle(template: RuleTemplate, lang: Lang) {
  return localized(template.title ?? template.name, lang) || template.id;
}

export function templateRule(template: RuleTemplate): RulesetRule {
  if (template.rule) return template.rule;
  const parameters = template.action_parameters ?? template.actionParameters;
  return {
    description: localized(template.title ?? template.name, 'en') || template.id,
    expression: template.expression ?? 'true',
    action: template.action ?? 'block',
    ...(parameters ? { action_parameters: parameters } : {}),
    // Rate-limiting rules (http_ratelimit) are invalid without their counter configuration.
    ...(template.ratelimit ? { ratelimit: template.ratelimit } : {}),
  };
}

export function isFreePlanTemplate(template: RuleTemplate) {
  if (template.freePlan !== undefined) return template.freePlan;
  if (template.free !== undefined) return template.free;
  if (template.minPlan) return template.minPlan === 'free';
  if (template.plans) return template.plans.includes('free');
  return false;
}

export function resolveTemplates(server: RuleTemplate[] | undefined) {
  return server?.length ? server : LOCAL_RULE_TEMPLATES;
}
