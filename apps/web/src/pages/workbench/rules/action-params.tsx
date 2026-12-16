import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { ERROR_CONTENT_MAX_BYTES, ERROR_CONTENT_TEMPLATES, ERROR_CONTENT_TYPES, ERROR_TOKENS, errorContentBytes, type ErrorContentType } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { CheckField, CodeArea, Field, FieldMessage } from '../../../components/rules-ui';
import { Select } from '../../../components/ui';
import { Segmented, formatBytes } from '../../../components/workbench-ui';
import type { PlanId } from '../../../lib/api';
import { errorAssetKeys, errorAssetsApi } from '../../../lib/api-custom-errors';
import { CHALLENGE_ACTIONS } from './phases';
import { HEADER_PHASES, nextHeaderKey, type HeaderOperation, type HeaderRow, type RuleDraft } from './rule-model';

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
}

/** Returns `source` with `key` set, or removed when `value` is undefined. */
function put(source: Obj, key: string, value: unknown): Obj {
  const next = { ...source };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

function numberOrUndefined(text: string): number | undefined {
  if (text.trim() === '') return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

export function durationLabel(t: TFunction, seconds: number): string {
  if (seconds === 0) return t('rul_durationNone');
  if (seconds % 86400 === 0) return t('rul_days', { count: seconds / 86400 });
  if (seconds % 3600 === 0) return t('rul_hours', { count: seconds / 3600 });
  if (seconds % 60 === 0) return t('rul_minutes', { count: seconds / 60 });
  return t('rul_seconds', { count: seconds });
}

export interface ParamsProps {
  phase: string;
  plan: PlanId;
  /** The zone the rule belongs to, for parameters that refer to its resources (custom error assets). */
  zoneId?: string;
  draft: RuleDraft;
  onChange: (draft: RuleDraft) => void;
  /** Translated error per field (only populated once the user tried to save). */
  error: (field: string) => string | null;
}

// ---- Block / challenge / log -------------------------------------------------------------------

const CONTENT_TYPES = ['text/html', 'text/plain', 'application/json', 'text/xml'];

function BlockParams({ draft, onChange, error, plan }: ParamsProps) {
  const { t } = useTranslation();
  const response = draft.params.response === undefined ? null : obj(draft.params.response);
  const setResponse = (value: Obj | undefined) => onChange({ ...draft, params: put(draft.params, 'response', value) });
  return <div className="grid gap-3">
    <CheckField label={t('rul_customResponse')} checked={!!response}
      description={plan === 'free' ? t('rul_customResponseFree') : t('rul_customResponseHint')}
      onChange={(on) => setResponse(on ? { status_code: 403, content_type: 'text/html', content: '' } : undefined)} />
    {response && <div className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
      <div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,16rem)]">
        <Input label={t('rul_statusCode')} type="number" min={400} max={499} value={String(response.status_code ?? '')}
          error={error('responseStatus') ?? undefined}
          onChange={(event) => setResponse({ ...response, status_code: numberOrUndefined(event.target.value) })} />
        <Select label={t('rul_contentType')} value={String(response.content_type ?? 'text/html')}
          onChange={(value) => setResponse({ ...response, content_type: value })}
          options={CONTENT_TYPES.map((value) => ({ value, label: value }))} />
      </div>
      <CodeArea label={t('rul_responseBody')} rows={4} value={String(response.content ?? '')} error={error('responseContent')}
        placeholder="<h1>Access denied</h1>" onChange={(content) => setResponse({ ...response, content })} />
    </div>}
  </div>;
}

// ---- Skip --------------------------------------------------------------------------------------

const SKIP_PHASES = ['http_ratelimit', 'http_request_firewall_managed', 'http_request_sbfm'];
const SKIP_PRODUCTS = ['zoneLockdown', 'uaBlock', 'bic', 'hot', 'securityLevel', 'rateLimit', 'waf'];

function toggle(list: unknown, value: string, on: boolean): string[] | undefined {
  const current = Array.isArray(list) ? (list as string[]) : [];
  const next = on ? [...new Set([...current, value])] : current.filter((item) => item !== value);
  return next.length ? next : undefined;
}

function SkipParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const p = draft.params;
  const set = (key: string, value: unknown) => onChange({ ...draft, params: put(p, key, value) });
  const phases = Array.isArray(p.phases) ? (p.phases as string[]) : [];
  const products = Array.isArray(p.products) ? (p.products as string[]) : [];
  return <div className="grid gap-4">
    <CheckField label={t('rul_skipRuleset')} description={t('rul_skipRulesetHint')} checked={p.ruleset === 'current'}
      onChange={(on) => set('ruleset', on ? 'current' : undefined)} />
    <Field label={t('rul_skipPhases')} description={t('rul_skipPhasesHint')}>
      <div className="grid gap-2 sm:grid-cols-2">
        {SKIP_PHASES.map((phase) => <CheckField key={phase} label={t('rul_skipPhase_' + phase)} checked={phases.includes(phase)}
          onChange={(on) => set('phases', toggle(p.phases, phase, on))} />)}
      </div>
    </Field>
    <Field label={t('rul_skipProducts')} description={t('rul_skipProductsHint')}>
      <div className="grid gap-2 sm:grid-cols-2">
        {SKIP_PRODUCTS.map((product) => <CheckField key={product} label={t('rul_product_' + product)} checked={products.includes(product)}
          onChange={(on) => set('products', toggle(p.products, product, on))} />)}
      </div>
    </Field>
    <FieldMessage error={error('skip')} />
    <CheckField label={t('rul_logMatches')} description={t('rul_logMatchesHint')} checked={draft.logging?.enabled !== false}
      onChange={(enabled) => onChange({ ...draft, logging: { enabled } })} />
  </div>;
}

// ---- Redirect ----------------------------------------------------------------------------------

const STATUS_CODES = [301, 302, 303, 307, 308];

function RedirectParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const from = obj(draft.params.from_value);
  const target = obj(from.target_url);
  const dynamic = typeof target.expression === 'string';
  const setFrom = (next: Obj) => onChange({ ...draft, params: { ...draft.params, from_value: next } });
  return <div className="grid gap-4">
    <div className="grid gap-1.5">
      <span className="text-sm font-medium">{t('rul_targetType')}</span>
      <Segmented label={t('rul_targetType')} value={dynamic ? 'dynamic' : 'static'}
        onChange={(mode) => setFrom({ ...from, target_url: mode === 'dynamic' ? { expression: '' } : { value: '' } })}
        options={[{ value: 'static', label: t('rul_static') }, { value: 'dynamic', label: t('rul_dynamic') }]} />
    </div>
    {dynamic
      ? <CodeArea label={t('rul_targetExpression')} rows={3} value={String(target.expression ?? '')} error={error('target')}
        description={t('rul_targetExpressionHint')} placeholder={'concat("https://www.example.com", http.request.uri.path)'}
        onChange={(expression) => setFrom({ ...from, target_url: { expression } })} />
      : <Input label={t('rul_targetUrl')} className="w-full font-mono" value={String(target.value ?? '')} error={error('target') ?? undefined}
        description={t('rul_targetUrlHint')} placeholder="https://www.example.com/new-path"
        onChange={(event) => setFrom({ ...from, target_url: { value: event.target.value } })} />}
    <div className="grid gap-4 sm:grid-cols-2">
      <Select label={t('rul_statusCode')} value={String(from.status_code ?? 301)}
        onChange={(value) => setFrom({ ...from, status_code: Number(value) })}
        options={STATUS_CODES.map((code) => ({ value: String(code), label: `${code} · ${t('rul_status_' + code)}` }))} />
    </div>
    <CheckField label={t('rul_preserveQuery')} description={t('rul_preserveQueryHint')} checked={from.preserve_query_string === true}
      onChange={(on) => setFrom({ ...from, preserve_query_string: on })} />
  </div>;
}

// ---- URL rewrite -------------------------------------------------------------------------------

function RewritePart({ part, uri, onChange, error }: { part: 'path' | 'query'; uri: Obj; onChange: (uri: Obj) => void; error: string | null }) {
  const { t } = useTranslation();
  const spec = uri[part] === undefined ? null : obj(uri[part]);
  const mode = !spec ? 'preserve' : typeof spec.expression === 'string' ? 'dynamic' : 'static';
  return <div className="grid gap-2">
    <Select label={t('rul_rewrite_' + part)} value={mode}
      onChange={(next) => onChange(put(uri, part, next === 'preserve' ? undefined : next === 'dynamic' ? { expression: '' } : { value: part === 'path' ? '/' : '' }))}
      options={[
        { value: 'preserve', label: t('rul_rewritePreserve') },
        { value: 'static', label: t('rul_rewriteStatic') },
        { value: 'dynamic', label: t('rul_rewriteDynamic') },
      ]} />
    {mode === 'static' && <Input aria-label={t('rul_rewrite_' + part)} className="w-full font-mono" value={String(spec?.value ?? '')}
      error={error ?? undefined} description={t(part === 'path' ? 'rul_rewritePathHint' : 'rul_rewriteQueryHint')}
      placeholder={part === 'path' ? '/new/path' : 'lang=en'} onChange={(event) => onChange({ ...uri, [part]: { value: event.target.value } })} />}
    {mode === 'dynamic' && <CodeArea label={t('rul_expression')} rows={2} value={String(spec?.expression ?? '')} error={error}
      placeholder={part === 'path' ? 'regex_replace(http.request.uri.path, "^/old/", "/new/")' : 'concat("ref=", http.host)'}
      onChange={(expression) => onChange({ ...uri, [part]: { expression } })} />}
  </div>;
}

function UrlRewriteParams({ draft, onChange, error }: ParamsProps) {
  const uri = obj(draft.params.uri);
  const setUri = (next: Obj) => onChange({ ...draft, params: put(draft.params, 'uri', next) });
  return <div className="grid gap-4">
    <RewritePart part="path" uri={uri} onChange={setUri} error={error('path')} />
    <RewritePart part="query" uri={uri} onChange={setUri} error={error('query')} />
    <FieldMessage error={error('uri')} />
  </div>;
}

// ---- Header transforms ---------------------------------------------------------------------

function HeaderParams({ phase, draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const rows = draft.headers;
  const setRows = (headers: HeaderRow[]) => onChange({ ...draft, headers });
  const update = (key: number, patch: Partial<HeaderRow>) => setRows(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const operations: HeaderOperation[] = ['set', 'add', 'remove'];
  return <div className="grid gap-3">
    <p className="m-0 text-xs text-kumo-subtle">{t(phase === 'http_response_headers_transform' ? 'rul_headersResponseHint' : 'rul_headersRequestHint')}</p>
    {rows.map((row, index) => <div key={row.key} className="grid items-start gap-2 rounded-lg border border-kumo-hairline p-2.5 sm:grid-cols-[minmax(0,1fr)_7.5rem_7.5rem_minmax(0,1.3fr)_2rem]">
      <Input size="sm" aria-label={t('rul_headerName')} placeholder={t('rul_headerName')} className="w-full font-mono" value={row.name}
        error={error(`header.${index}.name`) ?? undefined} onChange={(event) => update(row.key, { name: event.target.value })} />
      <Select size="sm" aria-label={t('rul_headerOperation')} className="w-full" value={row.operation}
        onChange={(value) => update(row.key, { operation: value as HeaderOperation })}
        options={operations.map((op) => ({ value: op, label: t('rul_headerOp_' + op) }))} />
      {row.operation === 'remove' ? <span className="self-center text-xs text-kumo-subtle sm:col-span-2">{t('rul_headerRemoveHint')}</span> : <>
        <Select size="sm" aria-label={t('rul_valueType')} className="w-full" value={row.mode}
          onChange={(value) => update(row.key, { mode: value as HeaderRow['mode'] })}
          options={[{ value: 'static', label: t('rul_static') }, { value: 'dynamic', label: t('rul_dynamic') }]} />
        <Input size="sm" aria-label={t('rul_headerValue')} className="w-full font-mono" value={row.value}
          placeholder={row.mode === 'dynamic' ? 'ip.src' : t('rul_headerValue')}
          error={error(`header.${index}.value`) ?? undefined} onChange={(event) => update(row.key, { value: event.target.value })} />
      </>}
      <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('rul_removeHeader')}
        onClick={() => setRows(rows.filter((item) => item.key !== row.key))} />
    </div>)}
    <div>
      <Button size="sm" icon={PlusIcon} onClick={() => setRows([...rows, { key: nextHeaderKey(), name: '', operation: 'set', mode: 'static', value: '' }])}>
        {t('rul_addHeader')}
      </Button>
    </div>
    <FieldMessage error={error('headers')} />
  </div>;
}

// ---- Origin rules ------------------------------------------------------------------------------

function RouteParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const p = draft.params;
  const origin = obj(p.origin);
  const sni = obj(p.sni);
  const set = (next: Obj) => onChange({ ...draft, params: next });
  const setOrigin = (key: 'host' | 'port', value: unknown) => {
    const next = put(origin, key, value);
    set(put(p, 'origin', Object.keys(next).length ? next : undefined));
  };
  return <div className="grid gap-4">
    <div className="grid gap-4 sm:grid-cols-2">
      <Input label={t('rul_resolveOverride')} className="w-full font-mono" value={String(origin.host ?? '')}
        description={t('rul_resolveOverrideHint')} placeholder="origin.example.com"
        onChange={(event) => setOrigin('host', event.target.value.trim() || undefined)} />
      <Input label={t('rul_destPort')} type="number" min={1} max={65535} className="w-full" value={origin.port === undefined ? '' : String(origin.port)}
        description={t('rul_destPortHint')} error={error('port') ?? undefined} placeholder="8443"
        onChange={(event) => setOrigin('port', numberOrUndefined(event.target.value))} />
      <Input label={t('rul_hostHeader')} className="w-full font-mono" value={String(p.host_header ?? '')}
        description={t('rul_hostHeaderHint')} placeholder="app.example.net"
        onChange={(event) => set(put(p, 'host_header', event.target.value.trim() || undefined))} />
      <Input label={t('rul_sniOverride')} className="w-full font-mono" value={String(sni.value ?? '')}
        description={t('rul_sniOverrideHint')} placeholder="app.example.net"
        onChange={(event) => set(put(p, 'sni', event.target.value.trim() ? { value: event.target.value.trim() } : undefined))} />
    </div>
    <FieldMessage error={error('route')} />
  </div>;
}

// ---- Cache rules -------------------------------------------------------------------------------

function CacheParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const p = draft.params;
  const set = (next: Obj) => onChange({ ...draft, params: next });
  const edge = obj(p.edge_ttl);
  const browser = obj(p.browser_ttl);
  const cacheKey = obj(p.cache_key);
  const custom = obj(cacheKey.custom_key);
  const query = obj(custom.query_string);
  const ignoresQuery = obj(query.exclude).all === true;
  const setCacheKey = (next: Obj) => set(put(p, 'cache_key', Object.keys(next).length ? next : undefined));
  const ttlInput = (field: 'edge' | 'browser', spec: Obj, key: 'edge_ttl' | 'browser_ttl') => <Input
    label={t('rul_ttlSeconds')} type="number" min={0} className="w-full" value={spec.default === undefined ? '' : String(spec.default)}
    description={typeof spec.default === 'number' && spec.default > 0 ? durationLabel(t, spec.default) : t('rul_ttlHint')}
    error={error(field === 'edge' ? 'edgeTtl' : 'browserTtl') ?? undefined}
    onChange={(event) => set({ ...p, [key]: put(spec, 'default', numberOrUndefined(event.target.value)) })} />;

  return <div className="grid gap-4">
    <div className="grid gap-1.5">
      <span className="text-sm font-medium">{t('rul_cacheEligibility')}</span>
      <Segmented label={t('rul_cacheEligibility')} value={p.cache === false ? 'bypass' : 'eligible'}
        onChange={(mode) => set(mode === 'bypass' ? { cache: false } : { ...p, cache: true })}
        options={[{ value: 'eligible', label: t('rul_act_cache_on') }, { value: 'bypass', label: t('rul_act_cache_off') }]} />
      <span className="text-xs text-kumo-subtle">{t(p.cache === false ? 'rul_cacheBypassHint' : 'rul_cacheEligibleHint')}</span>
    </div>
    {p.cache !== false && <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('rul_edgeTtl')} value={String(edge.mode ?? '')}
          onChange={(mode) => set(put(p, 'edge_ttl', mode ? { ...edge, mode } : undefined))}
          options={['', 'respect_origin', 'override_origin', 'bypass_by_default'].map((value) => ({ value, label: t('rul_ttl_' + (value || 'unset')) }))} />
        {(edge.mode === 'override_origin' || edge.mode === 'respect_origin') ? ttlInput('edge', edge, 'edge_ttl') : <span />}
        <Select label={t('rul_browserTtl')} value={String(browser.mode ?? '')}
          onChange={(mode) => set(put(p, 'browser_ttl', mode ? { ...browser, mode } : undefined))}
          options={['', 'respect_origin', 'override_origin', 'bypass'].map((value) => ({ value, label: t('rul_ttl_' + (value || 'unset')) }))} />
        {browser.mode === 'override_origin' ? ttlInput('browser', browser, 'browser_ttl') : <span />}
      </div>
      <Select label={t('rul_cacheKeyQuery')} value={ignoresQuery ? 'ignore' : 'all'}
        description={t('rul_cacheKeyQueryHint')}
        onChange={(mode) => {
          const nextCustom = put(custom, 'query_string', mode === 'ignore' ? { exclude: { all: true } } : undefined);
          setCacheKey(put(cacheKey, 'custom_key', Object.keys(nextCustom).length ? nextCustom : undefined));
        }}
        options={[{ value: 'all', label: t('rul_queryAll') }, { value: 'ignore', label: t('rul_queryIgnore') }]} />
      <div className="grid gap-3 sm:grid-cols-2">
        <CheckField label={t('rul_cacheDeceptionArmor')} checked={cacheKey.cache_deception_armor === true}
          onChange={(on) => setCacheKey(put(cacheKey, 'cache_deception_armor', on || undefined))} />
        <CheckField label={t('rul_ignoreQueryOrder')} checked={cacheKey.ignore_query_strings_order === true}
          onChange={(on) => setCacheKey(put(cacheKey, 'ignore_query_strings_order', on || undefined))} />
        <CheckField label={t('rul_respectStrongEtags')} checked={p.respect_strong_etags === true}
          onChange={(on) => set(put(p, 'respect_strong_etags', on || undefined))} />
        <CheckField label={t('rul_originErrorPassthru')} checked={p.origin_error_page_passthru === true}
          onChange={(on) => set(put(p, 'origin_error_page_passthru', on || undefined))} />
        <CheckField label={t('rul_disableServeStale')} checked={obj(p.serve_stale).disable_stale_while_updating === true}
          onChange={(on) => set(put(p, 'serve_stale', on ? { disable_stale_while_updating: true } : undefined))} />
      </div>
    </>}
  </div>;
}

// ---- Configuration rules -------------------------------------------------------------------

const CONFIG_BOOLEANS = ['automatic_https_rewrites', 'email_obfuscation', 'rocket_loader', 'mirage', 'hotlink_protection',
  'opportunistic_encryption', 'server_side_excludes', 'bic', 'fonts', 'sxg'];
const CONFIG_DISABLES = ['disable_apps', 'disable_zaraz', 'disable_rum'];
const CONFIG_ENUMS: Record<string, string[]> = {
  security_level: ['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack'],
  ssl: ['off', 'flexible', 'full', 'strict', 'origin_pull'],
  polish: ['off', 'lossless', 'lossy', 'webp'],
};

function ConfigParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const p = draft.params;
  const set = (key: string, value: unknown) => onChange({ ...draft, params: put(p, key, value) });
  const unset = { value: '', label: t('rul_cfgUnset') };
  return <div className="grid gap-4">
    <p className="m-0 text-xs text-kumo-subtle">{t('rul_configHint')}</p>
    <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
      {Object.entries(CONFIG_ENUMS).map(([key, values]) => <Select key={key} label={t('rul_cfg_' + key)} value={String(p[key] ?? '')}
        onChange={(value) => set(key, value || undefined)}
        options={[unset, ...values.map((value) => ({ value, label: t(`rul_cfgv_${key}_${value}`) }))]} />)}
      {CONFIG_BOOLEANS.map((key) => <Select key={key} label={t('rul_cfg_' + key)} value={p[key] === true ? 'on' : p[key] === false ? 'off' : ''}
        onChange={(value) => set(key, value === '' ? undefined : value === 'on')}
        options={[unset, { value: 'on', label: t('rul_cfgOn') }, { value: 'off', label: t('rul_cfgOff') }]} />)}
      {CONFIG_DISABLES.map((key) => <Select key={key} label={t('rul_cfg_' + key)} value={p[key] === true ? 'on' : ''}
        onChange={(value) => set(key, value === 'on' ? true : undefined)}
        options={[unset, { value: 'on', label: t('rul_cfgDisable') }]} />)}
    </div>
    <FieldMessage error={error('config')} />
  </div>;
}

// ---- Compression rules ---------------------------------------------------------------------

const COMPRESSION_PRESETS: Record<string, string[]> = {
  default: ['default'],
  none: ['none'],
  auto: ['auto'],
  brotli_gzip: ['brotli', 'gzip'],
  zstd_brotli_gzip: ['zstd', 'brotli', 'gzip'],
  gzip: ['gzip'],
};

function CompressionParams({ draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const names = Array.isArray(draft.params.algorithms)
    ? (draft.params.algorithms as unknown[]).map((item) => String(obj(item).name ?? '')) : [];
  const current = Object.entries(COMPRESSION_PRESETS).find(([, list]) => list.join(',') === names.join(','))?.[0] ?? (names.length ? 'custom' : '');
  return <div className="grid gap-2">
    <Select label={t('rul_compression')} value={current} description={t('rul_compressionHint')}
      onChange={(key) => COMPRESSION_PRESETS[key] && onChange({
        ...draft, params: { ...draft.params, algorithms: COMPRESSION_PRESETS[key]!.map((name) => ({ name })) },
      })}
      options={[
        ...Object.keys(COMPRESSION_PRESETS).map((key) => ({ value: key, label: t('rul_compress_' + key) })),
        ...(current === 'custom' ? [{ value: 'custom', label: names.join(' → ') }] : []),
      ]} />
    <FieldMessage error={error('algorithms')} />
  </div>;
}

// ---- Custom error ------------------------------------------------------------------------------

/** What a custom error rule serves: an inline body of a content type, or a stored asset; optionally another status. */
function ServeErrorParams({ zoneId, draft, onChange, error }: ParamsProps) {
  const { t, i18n } = useTranslation();
  const p = draft.params;
  const set = (next: Obj) => onChange({ ...draft, params: next });
  const fromAsset = typeof p.asset_name === 'string';
  const contentType = (ERROR_CONTENT_TYPES as readonly string[]).includes(String(p.content_type)) ? String(p.content_type) as ErrorContentType : 'text/html';
  const content = typeof p.content === 'string' ? p.content : '';
  const assets = useQuery({
    queryKey: errorAssetKeys.overview(zoneId ?? ''),
    queryFn: ({ signal }) => errorAssetsApi.overview(zoneId!, signal),
    enabled: Boolean(zoneId) && fromAsset,
  });
  const fmt = (bytes: number) => formatBytes(bytes, i18n.resolvedLanguage);
  const list = assets.data?.assets ?? [];
  const current = typeof p.asset_name === 'string' ? p.asset_name : '';

  return <div className="grid gap-4">
    <Field label={t('rul_errorSource')}>
      <Segmented label={t('rul_errorSource')} value={fromAsset ? 'asset' : 'inline'}
        options={[{ value: 'inline', label: t('rul_errorInline') }, { value: 'asset', label: t('rul_errorAsset') }]}
        onChange={(source) => set(source === 'asset'
          ? { ...put(put(p, 'content', undefined), 'asset_name', list.length === 1 ? list[0]!.name : ''), content_type: 'text/html' }
          : { ...put(p, 'asset_name', undefined), content: ERROR_CONTENT_TEMPLATES[contentType] })} />
    </Field>
    {fromAsset
      ? <div className="grid gap-1.5">
        <Select label={t('rul_errorAssetPick')} value={current} placeholder={t('choose')} disabled={assets.isPending && Boolean(zoneId)}
          description={assets.data && !list.length ? t('rul_errorNoAssets') : t('rul_errorAssetHint')}
          options={[
            ...list.map((asset) => ({ value: asset.name, label: `${asset.name}${asset.size_bytes !== null ? ' · ' + fmt(asset.size_bytes) : ''}` })),
            ...(current && !list.some((asset) => asset.name === current) ? [{ value: current, label: current }] : []),
          ]}
          onChange={(name) => set({ ...p, asset_name: name })} error={error('asset') ?? undefined} />
      </div>
      : <>
        <div className="max-w-xs">
          <Select label={t('rul_contentType')} value={contentType} error={error('contentType') ?? undefined}
            onChange={(next) => set({
              ...p,
              content_type: next,
              // A body still equal to the starting template follows the type; anything typed is kept.
              ...(content === ERROR_CONTENT_TEMPLATES[contentType] ? { content: ERROR_CONTENT_TEMPLATES[next as ErrorContentType] } : {}),
            })}
            options={ERROR_CONTENT_TYPES.map((value) => ({ value, label: value }))} />
        </div>
        <CodeArea label={t('rul_responseBody')} rows={8} value={content} error={error('content')}
          description={<span className="flex flex-wrap justify-between gap-2">
            <span>{t('rul_errorTokens', { tokens: ERROR_TOKENS.join(' ') })}</span>
            <span className={'tabular-nums ' + (errorContentBytes(content) > ERROR_CONTENT_MAX_BYTES ? 'text-kumo-danger' : '')}>
              {fmt(errorContentBytes(content))} / {fmt(ERROR_CONTENT_MAX_BYTES)}
            </span>
          </span>}
          onChange={(next) => set({ ...p, content: next })} />
      </>}
    <div className="max-w-xs">
      <Input label={t('rul_errorStatus')} type="number" min={400} max={999} value={p.status_code === undefined ? '' : String(p.status_code)}
        placeholder={t('rul_errorStatusKeep')} description={t('rul_errorStatusHint')} error={error('status') ?? undefined}
        onChange={(event) => set(put(p, 'status_code', numberOrUndefined(event.target.value)))} />
    </div>
  </div>;
}

/** Parameters of the selected action. Actions without parameters render a short note. */
export function ActionParams(props: ParamsProps) {
  const { t } = useTranslation();
  switch (props.draft.action) {
    case 'block': return <BlockParams {...props} />;
    case 'skip': return <SkipParams {...props} />;
    case 'redirect': return <RedirectParams {...props} />;
    case 'rewrite': return HEADER_PHASES.has(props.phase) ? <HeaderParams {...props} /> : <UrlRewriteParams {...props} />;
    case 'route': return <RouteParams {...props} />;
    case 'set_cache_settings': return <CacheParams {...props} />;
    case 'set_config': return <ConfigParams {...props} />;
    case 'compress_response': return <CompressionParams {...props} />;
    case 'serve_error': return <ServeErrorParams {...props} />;
    default: return <p className="m-0 text-xs text-kumo-subtle">
      {CHALLENGE_ACTIONS.has(props.draft.action) ? t('rul_challengeHint') : props.draft.action === 'log' ? t('rul_logHint') : t('rul_noParams')}
    </p>;
  }
}

// ---- Rate limiting -------------------------------------------------------------------------

const CHARACTERISTICS = ['ip.src', 'cf.unique_visitor_id', 'ip.src.asnum', 'ip.src.country', 'http.host', 'cf.bot_management.ja3_hash', 'cf.bot_management.ja4'];
const PERIODS = [10, 60, 120, 300, 600, 3600];
const TIMEOUTS = [10, 60, 120, 300, 600, 3600, 86400];

/** "When rate exceeds…": counting characteristics, period, threshold, duration. */
export function RateLimitFields({ plan, draft, onChange, error }: ParamsProps) {
  const { t } = useTranslation();
  const rl = draft.ratelimit ?? {};
  const set = (key: string, value: unknown) => onChange({ ...draft, ratelimit: put(rl, key, value) });
  const characteristics = Array.isArray(rl.characteristics) ? (rl.characteristics as string[]) : ['cf.colo.id'];
  const custom = characteristics.filter((item) => item !== 'cf.colo.id' && !CHARACTERISTICS.includes(item));
  const free = plan === 'free';
  const challenge = CHALLENGE_ACTIONS.has(draft.action);
  const setCharacteristics = (list: string[]) => set('characteristics', ['cf.colo.id', ...new Set(list.filter((item) => item && item !== 'cf.colo.id'))]);
  const known = characteristics.filter((item) => CHARACTERISTICS.includes(item));

  return <div className="grid gap-4">
    <Field label={t('rul_characteristics')} description={free ? t('rul_characteristicsFree') : t('rul_characteristicsHint')} error={error('characteristics')}>
      <div className="grid gap-2 sm:grid-cols-2">
        {CHARACTERISTICS.map((item) => <CheckField key={item} label={t('rul_char_' + item.replace(/\./g, '_'))}
          disabled={free && item !== 'ip.src'} checked={characteristics.includes(item)}
          onChange={(on) => setCharacteristics(on ? [...known, item, ...custom] : [...known.filter((value) => value !== item), ...custom])} />)}
      </div>
    </Field>
    {!free && <CodeArea label={t('rul_customCharacteristics')} rows={2} value={custom.join('\n')}
      description={t('rul_customCharacteristicsHint')} placeholder={'http.request.headers["x-api-key"]'}
      onChange={(text) => setCharacteristics([...known, ...text.split('\n').map((line) => line.trim())])} />}
    <div className="grid gap-4 sm:grid-cols-3">
      <Input label={t('rul_requests')} type="number" min={1} className="w-full" value={rl.requests_per_period === undefined ? '' : String(rl.requests_per_period)}
        error={error('requests') ?? undefined} onChange={(event) => set('requests_per_period', numberOrUndefined(event.target.value))} />
      <Select label={t('rul_period')} value={String(rl.period ?? 10)} onChange={(value) => set('period', Number(value))}
        options={PERIODS.map((seconds) => ({ value: String(seconds), label: durationLabel(t, seconds), disabled: free && seconds !== 10 }))} />
      <Select label={t('rul_mitigationTimeout')} value={String(challenge ? 0 : rl.mitigation_timeout ?? 10)} disabled={challenge}
        description={challenge ? t('rul_mitigationChallenge') : undefined}
        onChange={(value) => set('mitigation_timeout', Number(value))}
        options={[...(challenge ? [0] : []), ...TIMEOUTS].map((seconds) => ({ value: String(seconds), label: durationLabel(t, seconds), disabled: free && seconds !== 10 && seconds !== 0 }))} />
    </div>
    {!free && <CodeArea label={t('rul_countingExpression')} rows={2} value={String(rl.counting_expression ?? '')}
      description={t('rul_countingExpressionHint')} placeholder={'http.request.uri.path eq "/login" and http.response.code eq 401'}
      onChange={(text) => set('counting_expression', text.trim() ? text : undefined)} />}
  </div>;
}
