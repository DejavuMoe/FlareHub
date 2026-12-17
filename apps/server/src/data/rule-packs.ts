import type { z } from 'zod';
import type { RulePackSchema } from '@flarehub/shared';

/**
 * Rule packs that ship with FlareHub. Each is a plain pack file (the same format people import and export), checked
 * against `RulePackSchema` when the server loads it and in the tests.
 *
 * Setting ids, values, ruleset phases, actions and action parameters follow the Cloudflare API schema
 * (`zones_setting` variants, `rulesets_RulesetPhase`, `rulesets_*Rule`). Rules use only operators and functions that
 * every plan has (`in`, `eq`, `contains`, `starts_with()`), so the Free plan can take every rule in these packs.
 */
type PackInput = z.input<typeof RulePackSchema>;

const STATIC_EXTENSIONS = ['css', 'js', 'mjs', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'mp4', 'webm'];

export const BUILTIN_RULE_PACKS: readonly PackInput[] = [
  {
    schemaVersion: 1,
    id: 'static-site-hardening',
    name: 'Static site hardening',
    description: 'HTTPS everywhere, modern TLS, a read-only edge and standard security headers for sites that only serve files (Pages, R2, object storage, a static build behind any web server).',
    author: 'FlareHub',
    version: '1.0.0',
    items: [
      {
        id: 'https-only',
        kind: 'setting',
        title: 'Always use HTTPS',
        explain: 'Redirects every http:// request to https:// with a permanent redirect. A static site has no reason to answer over plain HTTP.',
        setting: 'always_use_https',
        value: 'on',
      },
      {
        id: 'min-tls',
        kind: 'setting',
        title: 'Require TLS 1.2 or newer',
        explain: 'Refuses TLS 1.0 and 1.1 connections, which have known weaknesses. Every current browser and operating system supports TLS 1.2; only very old clients lose access.',
        setting: 'min_tls_version',
        value: '1.2',
      },
      {
        id: 'tls13',
        kind: 'setting',
        title: 'Enable TLS 1.3',
        explain: 'Offers the newest TLS version, which is faster to set up and drops outdated ciphers. Older clients keep using TLS 1.2.',
        setting: 'tls_1_3',
        value: 'on',
      },
      {
        id: 'https-rewrites',
        kind: 'setting',
        title: 'Automatic HTTPS Rewrites',
        explain: 'Rewrites http:// links in your HTML to https:// when the linked resource is known to work over HTTPS, so pages do not load mixed content.',
        setting: 'automatic_https_rewrites',
        value: 'on',
      },
      {
        id: 'hsts',
        kind: 'setting',
        title: 'HSTS for six months',
        explain: 'Tells browsers to use HTTPS for this hostname for the next six months without asking, and sends X-Content-Type-Options: nosniff. Browsers remember this even if you turn it off again, so only choose it once every page works over HTTPS. Subdomains are not included.',
        optional: true,
        setting: 'security_header',
        value: { strict_transport_security: { enabled: true, max_age: 15552000, include_subdomains: false, preload: false, nosniff: true } },
      },
      {
        id: 'read-only-methods',
        kind: 'rule',
        title: 'Allow only GET, HEAD and OPTIONS',
        explain: 'A static site only answers reads. This custom rule blocks POST, PUT, DELETE and every other method at the edge, so form spam and exploit attempts never reach the origin. Leave it out if a form on the site posts to the same hostname (for example through a Worker or a Pages Function).',
        phase: 'http_request_firewall_custom',
        rule: {
          description: 'Static site: allow only GET, HEAD and OPTIONS',
          expression: 'not http.request.method in {"GET" "HEAD" "OPTIONS"}',
          action: 'block',
        },
      },
      {
        id: 'probe-paths',
        kind: 'rule',
        title: 'Block common vulnerability probes',
        explain: 'Scanners ask every site for leaked .env files, .git folders and WordPress login pages. A static site has none of them, so these requests are blocked instead of reaching the origin and filling the logs.',
        phase: 'http_request_firewall_custom',
        rule: {
          description: 'Static site: block .env, .git and WordPress probes',
          expression: 'starts_with(http.request.uri.path, "/.env") or starts_with(http.request.uri.path, "/.git") or http.request.uri.path in {"/wp-login.php" "/xmlrpc.php" "/wp-admin/"}',
          action: 'block',
        },
      },
      {
        id: 'security-headers',
        kind: 'rule',
        title: 'Standard security headers',
        explain: 'Adds X-Content-Type-Options, X-Frame-Options (pages may only be framed by the same site), a Referrer-Policy that sends only the origin to other sites, and a Permissions-Policy that turns off camera, microphone and location access. If you embed the site in a frame elsewhere, change X-Frame-Options after applying.',
        phase: 'http_response_headers_transform',
        rule: {
          description: 'Static site: security headers',
          expression: 'true',
          action: 'rewrite',
          action_parameters: {
            headers: {
              'X-Content-Type-Options': { operation: 'set', value: 'nosniff' },
              'X-Frame-Options': { operation: 'set', value: 'SAMEORIGIN' },
              'Referrer-Policy': { operation: 'set', value: 'strict-origin-when-cross-origin' },
              'Permissions-Policy': { operation: 'set', value: 'camera=(), microphone=(), geolocation=()' },
            },
          },
        },
      },
    ],
  },
  {
    schemaVersion: 1,
    id: 'wordpress-basics',
    name: 'WordPress basics',
    description: 'Protects the WordPress login and admin area, keeps logged-in pages out of the cache and keeps Rocket Loader away from the editor.',
    author: 'FlareHub',
    version: '1.0.0',
    items: [
      {
        id: 'login-challenge',
        kind: 'rule',
        title: 'Challenge visitors to the login and admin pages',
        explain: 'Shows a Managed Challenge before wp-login.php and /wp-admin/. People usually pass without clicking anything; password-guessing bots do not. admin-ajax.php stays open because themes and plugins call it from public pages.',
        phase: 'http_request_firewall_custom',
        rule: {
          description: 'WordPress: challenge login and admin',
          expression: 'http.request.uri.path eq "/wp-login.php" or (starts_with(http.request.uri.path, "/wp-admin/") and http.request.uri.path ne "/wp-admin/admin-ajax.php")',
          action: 'managed_challenge',
        },
      },
      {
        id: 'block-xmlrpc',
        kind: 'rule',
        title: 'Block xmlrpc.php',
        explain: 'xmlrpc.php lets a single request try hundreds of passwords and is abused for pingback floods. Jetpack and the WordPress mobile apps still use it, so leave this out if you rely on them.',
        optional: true,
        phase: 'http_request_firewall_custom',
        rule: {
          description: 'WordPress: block xmlrpc.php',
          expression: 'http.request.uri.path eq "/xmlrpc.php"',
          action: 'block',
        },
      },
      {
        id: 'bypass-logged-in',
        kind: 'rule',
        title: 'Never cache logged-in or admin pages',
        explain: 'Requests from logged-in users, visitors of password-protected posts and commenters, and the admin and login pages always go to the origin. The rule is added after your other cache rules, so it wins over a broader "cache everything" rule above it.',
        phase: 'http_request_cache_settings',
        rule: {
          description: 'WordPress: bypass cache for logged-in users and admin',
          expression: 'http.cookie contains "wordpress_logged_in_" or http.cookie contains "wp-postpass_" or http.cookie contains "comment_author_" or starts_with(http.request.uri.path, "/wp-admin/") or http.request.uri.path eq "/wp-login.php"',
          action: 'set_cache_settings',
          action_parameters: { cache: false },
        },
      },
      {
        id: 'admin-no-rocket',
        kind: 'rule',
        title: 'Keep Rocket Loader out of the admin area',
        explain: 'Rocket Loader changes how scripts load and often breaks the block editor and plugin settings pages. This configuration rule turns it off under /wp-admin/ even when it is on for the rest of the site.',
        phase: 'http_config_settings',
        rule: {
          description: 'WordPress: no Rocket Loader in wp-admin',
          expression: 'starts_with(http.request.uri.path, "/wp-admin/")',
          action: 'set_config',
          action_parameters: { rocket_loader: false },
        },
      },
      {
        id: 'brotli',
        kind: 'setting',
        title: 'Brotli compression',
        explain: 'Compresses HTML, CSS and JavaScript with Brotli for browsers that support it, which is smaller than gzip.',
        setting: 'brotli',
        value: 'on',
      },
      {
        id: 'polish',
        kind: 'setting',
        title: 'Polish images (lossless)',
        explain: 'Strips metadata from images and recompresses them without visible change, so uploads straight from a camera load faster. Needs the Pro plan or higher.',
        optional: true,
        setting: 'polish',
        value: 'lossless',
      },
    ],
  },
  {
    schemaVersion: 1,
    id: 'api-only-origin',
    name: 'API-only origin',
    description: 'For hostnames that serve only an API: nothing is cached, plain HTTP is refused instead of redirected, and browser-oriented features that get in the way of API clients are turned off.',
    author: 'FlareHub',
    version: '1.0.0',
    items: [
      {
        id: 'no-cache',
        kind: 'rule',
        title: 'Bypass the cache for every request',
        explain: 'API responses are usually per user or change constantly. This cache rule sends every request to the origin, so a response is never served to the wrong client, even if the origin sends cacheable headers by mistake. Do not apply it to a zone that also serves a website or static files.',
        phase: 'http_request_cache_settings',
        rule: {
          description: 'API: bypass cache',
          expression: 'true',
          action: 'set_cache_settings',
          action_parameters: { cache: false },
        },
      },
      {
        id: 'https-or-block',
        kind: 'rule',
        title: 'Refuse plain HTTP',
        explain: 'Many HTTP clients follow a redirect by turning POST into GET and dropping the body, and the API token has already crossed the network unencrypted by then. Blocking http:// requests makes a misconfigured client fail clearly instead.',
        phase: 'http_request_firewall_custom',
        rule: {
          description: 'API: block plain HTTP',
          expression: 'not ssl',
          action: 'block',
        },
      },
      {
        id: 'no-browser-check',
        kind: 'setting',
        title: 'Turn off Browser Integrity Check',
        explain: 'Browser Integrity Check challenges requests with a missing or unusual User-Agent header, which many SDKs, scripts and server-to-server clients send. API clients cannot solve a challenge, so they would just fail.',
        setting: 'browser_check',
        value: 'off',
      },
      {
        id: 'no-email-obfuscation',
        kind: 'setting',
        title: 'Turn off Email Obfuscation',
        explain: 'Email Obfuscation rewrites addresses in HTML responses and injects a script. An API has no use for it, and turning it off guarantees that error pages served as HTML reach clients unchanged.',
        setting: 'email_obfuscation',
        value: 'off',
      },
      {
        id: 'min-tls',
        kind: 'setting',
        title: 'Require TLS 1.2 or newer',
        explain: 'Refuses TLS 1.0 and 1.1. Current HTTP libraries all speak TLS 1.2; a client that cannot is due for an update anyway.',
        setting: 'min_tls_version',
        value: '1.2',
      },
      {
        id: 'rate-limit',
        kind: 'rule',
        title: 'Basic per-IP rate limit',
        explain: 'Blocks an IP address for 10 seconds once it sends more than 50 requests within 10 seconds to one Cloudflare data center. Adjust the numbers to your API before relying on it; the Free plan allows one rate limiting rule with a 10-second window.',
        optional: true,
        phase: 'http_ratelimit',
        rule: {
          description: 'API: 50 requests per 10 seconds per IP',
          expression: 'http.request.uri.path contains "/"',
          action: 'block',
          ratelimit: { characteristics: ['ip.src', 'cf.colo.id'], period: 10, requests_per_period: 50, mitigation_timeout: 10 },
        },
      },
    ],
  },
  {
    schemaVersion: 1,
    id: 'static-assets-caching',
    name: 'Aggressive caching for static assets',
    description: 'Keeps images, fonts, scripts and stylesheets at Cloudflare for a month and in browsers for a day, with Tiered Cache, Brotli and Early Hints to cut origin load and speed up page loads.',
    author: 'FlareHub',
    version: '1.0.0',
    items: [
      {
        id: 'cache-static-assets',
        kind: 'rule',
        title: 'Cache static files for 30 days',
        explain: 'Files with common static extensions (CSS, JavaScript, images, fonts, video) are cached at Cloudflare for 30 days and in browsers for one day, whatever the origin says. If file names do not change when their content does, purge the cache after each deploy.',
        phase: 'http_request_cache_settings',
        rule: {
          description: 'Static assets: edge 30 days, browser 1 day',
          expression: `http.request.uri.path.extension in {${STATIC_EXTENSIONS.map((ext) => `"${ext}"`).join(' ')}}`,
          action: 'set_cache_settings',
          action_parameters: {
            cache: true,
            edge_ttl: { mode: 'override_origin', default: 2592000 },
            browser_ttl: { mode: 'override_origin', default: 86400 },
          },
        },
      },
      {
        id: 'tiered-cache',
        kind: 'tweak',
        title: 'Tiered Cache',
        explain: 'A cache miss is first looked up in a larger upper-tier data center instead of going straight to your origin, so far fewer requests reach the origin.',
        tweak: 'tiered_cache',
        value: 'on',
      },
      {
        id: 'brotli',
        kind: 'setting',
        title: 'Brotli compression',
        explain: 'Compresses text assets with Brotli for browsers that support it, which is smaller than gzip.',
        setting: 'brotli',
        value: 'on',
      },
      {
        id: 'early-hints',
        kind: 'setting',
        title: 'Early Hints',
        explain: 'Sends a 103 Early Hints response with the preload links of a page, so browsers start fetching stylesheets and fonts while the page itself is still on its way.',
        setting: 'early_hints',
        value: 'on',
      },
      {
        id: 'always-online',
        kind: 'setting',
        title: 'Always Online',
        explain: 'When the origin is down, visitors get a copy of the page from the Internet Archive instead of an error. The copy may be out of date, and the Internet Archive will crawl your site to keep it.',
        optional: true,
        setting: 'always_online',
        value: 'on',
      },
    ],
  },
];
