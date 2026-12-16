import type { DemoPlan } from './data';
import { daysAgo, hex } from './util';

/**
 * Cloudflare's WAF managed rulesets as the fake API serves them: real ids and names, a sample of rules each (real
 * Cloudflare rulesets have hundreds) with tags, and which plans may deploy them. Deployments and exceptions live in
 * the zone's `http_request_firewall_managed` entry point (see fake-rulesets.ts).
 */

export const MANAGED_PHASE = 'http_request_firewall_managed';
export const CLOUDFLARE_MANAGED = 'efb7b8c949ac4650a09736fc376e9aee';
export const OWASP = '4814384a9e5d4991b9815dcfc25d2f1f';
export const OWASP_SCORE_RULE = '6179ae15870a4bb7b2d480d4843b323c';
export const EXPOSED_CREDENTIALS = 'c2e184081120413c86c3ab7e14069605';
export const FREE_MANAGED = '77454fe2d30c4220b5701f6fdfb893ba';
/** HTTP DDoS Attack Protection: always on; zones only adjust it in their `ddos_l7` entry point. */
export const DDOS_PHASE = 'ddos_l7';
export const HTTP_DDOS = '4d21379b4f9f4bb088e0729962c8b3cf';

export interface ManagedRule {
  id: string;
  version: string;
  action: string;
  description: string;
  enabled: boolean;
  categories: string[];
  last_updated: string;
}

export interface ManagedRuleset {
  id: string;
  name: string;
  description: string;
  kind: 'managed';
  phase: string;
  version: string;
  last_updated: string;
  plans: DemoPlan[];
  rules: ManagedRule[];
}

type Seed = [description: string, categories: string[], action?: string, enabled?: boolean];

const CLOUDFLARE_SEEDS: Seed[] = [
  ['Log4j Headers', ['cve-2021-44228', 'log4j', 'rce']],
  ['Log4j Body', ['cve-2021-44228', 'log4j', 'rce']],
  ['Log4j URL', ['cve-2021-44228', 'log4j', 'rce']],
  ['Apache Struts - Code Injection - CVE:CVE-2017-5638', ['apache-struts', 'rce']],
  ['Spring - Code Injection - CVE:CVE-2022-22965', ['spring', 'rce']],
  ['Atlassian Confluence - Code Injection - CVE:CVE-2022-26134', ['atlassian-confluence', 'rce']],
  ['Microsoft Exchange - SSRF - CVE:CVE-2021-26855', ['microsoft-exchange', 'ssrf']],
  ['WordPress - Broken Access Control - XMLRPC', ['wordpress', 'broken-access-control']],
  ['WordPress - Dangerous File Upload', ['wordpress', 'file-inclusion']],
  ['WordPress - SQLi - Plugin WP Statistics', ['wordpress', 'sqli']],
  ['WordPress - XSS - Plugin Elementor', ['wordpress', 'xss']],
  ['Drupal - Code Injection - CVE:CVE-2018-7600', ['drupal', 'rce']],
  ['Drupal - SQLi - CVE:CVE-2014-3704', ['drupal', 'sqli']],
  ['Joomla - SQLi - CVE:CVE-2023-23752', ['joomla', 'sqli']],
  ['Magento - Code Injection - CVE:CVE-2022-24086', ['magento', 'rce']],
  ['PHP - Code Injection', ['php', 'rce']],
  ['PHP - Dangerous Functions', ['php', 'rce'], 'log'],
  ['SQLi - Comment', ['sqli']],
  ['SQLi - Tautology - URI', ['sqli']],
  ['SQLi - UNION in MSSQL', ['sqli']],
  ['XSS - Script Tag', ['xss']],
  ['XSS - JavaScript Events', ['xss']],
  ['XSS - HTML Injection', ['xss'], 'log'],
  ['Anomaly:Header:User-Agent - Missing', ['header'], 'log', false],
  ['Anomaly:Method - Unknown HTTP Method', ['header'], 'log', false],
  ['Generic Rules - Command Execution', ['rce']],
  ['Generic Rules - File Inclusion', ['file-inclusion']],
  ['Version Control - Information Disclosure', ['information-disclosure']],
  ['Ivanti - Auth Bypass - CVE:CVE-2023-46805', ['ivanti', 'broken-access-control']],
  ['Citrix - Auth Bypass - CVE:CVE-2023-4966', ['citrix', 'broken-access-control']],
];

const OWASP_SEEDS: Seed[] = [
  ['920170: GET or HEAD request with body content', ['paranoia-level-1', 'protocol-enforcement']],
  ['920350: Host header is a numeric IP address', ['paranoia-level-1', 'protocol-enforcement']],
  ['920440: URL file extension is restricted by policy', ['paranoia-level-1', 'protocol-enforcement']],
  ['930100: Path Traversal Attack (/../)', ['paranoia-level-1', 'lfi']],
  ['930120: OS File Access Attempt', ['paranoia-level-1', 'lfi']],
  ['932100: Remote Command Execution: Unix Command Injection', ['paranoia-level-1', 'rce']],
  ['932110: Remote Command Execution: Windows Command Injection', ['paranoia-level-1', 'rce']],
  ['933100: PHP Injection Attack: PHP Open Tag Found', ['paranoia-level-1', 'php']],
  ['941100: XSS Attack Detected via libinjection', ['paranoia-level-1', 'xss']],
  ['941110: XSS Filter - Category 1: Script Tag Vector', ['paranoia-level-1', 'xss']],
  ['942100: SQL Injection Attack Detected via libinjection', ['paranoia-level-1', 'sqli']],
  ['942190: Detects MSSQL code execution and information gathering attempts', ['paranoia-level-1', 'sqli']],
  ['920300: Request Missing an Accept Header', ['paranoia-level-2', 'protocol-enforcement']],
  ['921151: HTTP Header Injection Attack via payload', ['paranoia-level-2', 'protocol-attack']],
  ['932200: RCE Bypass Technique', ['paranoia-level-2', 'rce']],
  ['941320: Possible XSS Attack Detected - HTML Tag Handler', ['paranoia-level-2', 'xss']],
  ['942200: Detects MySQL comment-/space-obfuscated injections', ['paranoia-level-2', 'sqli']],
  ['942430: Restricted SQL Character Anomaly Detection (args)', ['paranoia-level-2', 'sqli']],
  ['920272: Invalid character in request (outside of printable chars below ascii 127)', ['paranoia-level-3', 'protocol-enforcement']],
  ['942490: Detects classic SQL injection probings 3/3', ['paranoia-level-3', 'sqli']],
  ['944250: Remote Command Execution: Suspicious Java method detected', ['paranoia-level-3', 'java']],
  ['920202: Range: Too many fields for pdf request (63 or more)', ['paranoia-level-4', 'protocol-enforcement']],
  ['942460: Meta-Character Anomaly Detection Alert - Repetitive Non-Word Characters', ['paranoia-level-4', 'sqli']],
];

const CREDENTIAL_SEEDS: Seed[] = [
  ['WordPress - Check for exposed credentials', ['wordpress'], 'rewrite'],
  ['Joomla - Check for exposed credentials', ['joomla'], 'rewrite'],
  ['Drupal - Check for exposed credentials', ['drupal'], 'rewrite'],
  ['Generic login form - Check for exposed credentials', ['generic'], 'rewrite'],
];

const FREE_SEEDS: Seed[] = [
  ['Log4j Headers', ['cve-2021-44228', 'log4j']],
  ['Log4j Body', ['cve-2021-44228', 'log4j']],
  ['Apache Struts - Code Injection - CVE:CVE-2017-5638', ['apache-struts']],
  ['Atlassian Confluence - Code Injection - CVE:CVE-2022-26134', ['atlassian-confluence']],
  ['Microsoft Exchange - SSRF - CVE:CVE-2021-26855', ['microsoft-exchange']],
  ['Citrix - Auth Bypass - CVE:CVE-2023-4966', ['citrix']],
];

const DDOS_SEEDS: Seed[] = [
  ['HTTP requests with unusual HTTP headers or URI path (signature #11)', ['unusual-requests'], 'ddos_dynamic'],
  ['HTTP requests from known botnet (signature #6)', ['known-botnets'], 'block'],
  ['HTTP requests from known botnet (signature #58)', ['known-botnets'], 'ddos_dynamic'],
  ['HTTP requests trying to impersonate browsers', ['browser-impersonation'], 'managed_challenge'],
  ['HTTP requests with suspicious HTTP/2 behavior', ['unusual-requests', 'http2'], 'ddos_dynamic'],
  ['HTTP flood from an abnormal number of source IPs', ['http-flood'], 'ddos_dynamic'],
  ['Adaptive DDoS Protection based on locations', ['adaptive-ddos'], 'log'],
  ['Adaptive DDoS Protection based on user agents', ['adaptive-ddos'], 'log'],
  ['HTTP requests causing a high number of origin errors', ['origin-errors', 'adaptive-ddos'], 'ddos_dynamic'],
];

function build(rulesetId: string, seeds: Seed[]): ManagedRule[] {
  return seeds.map(([description, categories, action = 'block', enabled = true], index) => ({
    id: hex(`managed-rule:${rulesetId}:${index}`),
    version: '1',
    action,
    description,
    enabled,
    categories,
    last_updated: daysAgo(30 + index * 7),
  }));
}

const PAID: DemoPlan[] = ['pro', 'business', 'enterprise'];

export const MANAGED_RULESETS: ManagedRuleset[] = [
  {
    id: CLOUDFLARE_MANAGED, name: 'Cloudflare Managed Ruleset', description: 'Created by the Cloudflare security team, this ruleset is designed to provide fast and effective protection for all your applications. It is frequently updated to cover new vulnerabilities and reduce false positives.',
    kind: 'managed', phase: MANAGED_PHASE, version: '98', last_updated: daysAgo(2), plans: PAID, rules: build(CLOUDFLARE_MANAGED, CLOUDFLARE_SEEDS),
  },
  {
    id: OWASP, name: 'Cloudflare OWASP Core Ruleset', description: 'Cloudflare\'s implementation of the Open Web Application Security Project (OWASP) ModSecurity Core Rule Set. We routinely monitor for updates from OWASP based on the latest version available from the official code repository.',
    kind: 'managed', phase: MANAGED_PHASE, version: '41', last_updated: daysAgo(9), plans: PAID,
    rules: [
      ...build(OWASP, OWASP_SEEDS),
      { id: OWASP_SCORE_RULE, version: '1', action: 'block', description: '949110: Inbound Anomaly Score Exceeded', enabled: true, categories: [], last_updated: daysAgo(120) },
    ],
  },
  {
    id: EXPOSED_CREDENTIALS, name: 'Cloudflare Exposed Credentials Check Ruleset', description: 'Exposed credentials check rules',
    kind: 'managed', phase: MANAGED_PHASE, version: '12', last_updated: daysAgo(200), plans: PAID, rules: build(EXPOSED_CREDENTIALS, CREDENTIAL_SEEDS),
  },
  {
    id: FREE_MANAGED, name: 'Cloudflare Free Managed Ruleset', description: 'Protection against high-impact and widely exploited vulnerabilities, available on every plan.',
    kind: 'managed', phase: MANAGED_PHASE, version: '33', last_updated: daysAgo(5), plans: ['free', ...PAID], rules: build(FREE_MANAGED, FREE_SEEDS),
  },
  {
    id: HTTP_DDOS, name: 'DDoS L7 ruleset', description: 'Cloudflare\'s HTTP DDoS Attack Protection managed ruleset. It is always on; overrides adjust its sensitivity and actions.',
    kind: 'managed', phase: DDOS_PHASE, version: '2185', last_updated: daysAgo(1), plans: ['free', ...PAID], rules: build(HTTP_DDOS, DDOS_SEEDS),
  },
];

export const managedRuleset = (id: string) => MANAGED_RULESETS.find((ruleset) => ruleset.id === id);

/** A rule of a managed ruleset by its position in the seeds above, for seeding overrides and exceptions. */
export const managedRuleId = (rulesetId: string, index: number) => hex(`managed-rule:${rulesetId}:${index}`);
