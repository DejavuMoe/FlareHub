import { ERROR_CONTENT_MAX_BYTES, ERROR_CONTENT_TYPES, errorContentBytes } from '@flarehub/shared';
import type { RuleInput, RulesetRule } from '../../../lib/api-rules';
import { CHALLENGE_ACTIONS, defaultParams, defaultRatelimit } from './phases';

/** Mirrors the server: regex operators outside string literals. */
export function usesRegex(expression: string) {
  const stripped = expression.replace(/r(#*)"[\s\S]*?"\1|"(?:[^"\\]|\\.)*"/g, '""');
  return /\bmatches\b|(^|[\s)])~(\s|$|")|\bregex_replace\s*\(/.test(stripped);
}

export const HEADER_PHASES = new Set(['http_request_late_transform', 'http_response_headers_transform']);

export type HeaderOperation = 'set' | 'add' | 'remove';
export interface HeaderRow {
  key: number;
  name: string;
  operation: HeaderOperation;
  mode: 'static' | 'dynamic';
  value: string;
}

/** Editable form of a rule. `params` keeps unknown action parameters so the form never drops them. */
export interface RuleDraft {
  description: string;
  expression: string;
  action: string;
  enabled: boolean;
  params: Record<string, unknown>;
  headers: HeaderRow[];
  ratelimit: Record<string, unknown> | null;
  logging: { enabled: boolean } | null;
  /** Other writable fields (ref, exposed_credential_check …), passed through untouched. */
  extra: Record<string, unknown>;
}

let headerKey = 0;
export const nextHeaderKey = () => ++headerKey;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

function headersToRows(headers: unknown): HeaderRow[] {
  return Object.entries(asObject(headers)).map(([name, spec]) => {
    const value = asObject(spec);
    const operation = (['set', 'add', 'remove'].includes(String(value.operation)) ? value.operation : 'set') as HeaderOperation;
    const dynamic = typeof value.expression === 'string';
    return { key: nextHeaderKey(), name, operation, mode: dynamic ? 'dynamic' : 'static', value: String((dynamic ? value.expression : value.value) ?? '') };
  });
}

function rowsToHeaders(rows: HeaderRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    if (row.operation === 'remove') out[name] = { operation: 'remove' };
    else out[name] = row.mode === 'dynamic' ? { operation: row.operation, expression: row.value } : { operation: row.operation, value: row.value };
  }
  return out;
}

const KNOWN = new Set(['description', 'expression', 'action', 'enabled', 'action_parameters', 'ratelimit', 'logging',
  'id', 'version', 'last_updated', 'categories', 'position']);

export function draftFromRule(rule: RulesetRule, phase: string): RuleDraft {
  const params = asObject(rule.action_parameters);
  const headerPhase = HEADER_PHASES.has(phase) && rule.action === 'rewrite';
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rule)) if (!KNOWN.has(key) && value !== undefined) extra[key] = value;
  return {
    description: typeof rule.description === 'string' ? rule.description : '',
    expression: typeof rule.expression === 'string' ? rule.expression : '',
    action: typeof rule.action === 'string' ? rule.action : '',
    enabled: rule.enabled !== false,
    params,
    headers: headerPhase ? headersToRows(params.headers) : [],
    ratelimit: phase === 'http_ratelimit' ? asObject(rule.ratelimit ?? defaultRatelimit()) : null,
    logging: rule.logging && typeof rule.logging === 'object' ? { enabled: rule.logging.enabled !== false } : null,
    extra,
  };
}

/** Draft after the user picks another action: parameters restart from the action's defaults. */
export function withAction(draft: RuleDraft, phase: string, action: string): RuleDraft {
  if (action === draft.action) return draft;
  return {
    ...draft,
    action,
    params: defaultParams(phase, action),
    headers: HEADER_PHASES.has(phase) ? draft.headers : [],
    logging: action === 'skip' ? { enabled: true } : null,
  };
}

/** Full writable rule body. `action_parameters` is always sent (`{}` clears it on update). */
export function ruleFromDraft(draft: RuleDraft, phase: string): RuleInput {
  const params = HEADER_PHASES.has(phase) && draft.action === 'rewrite'
    ? { ...draft.params, headers: rowsToHeaders(draft.headers) }
    : draft.params;
  const ratelimit = phase === 'http_ratelimit' && draft.ratelimit
    ? { ...draft.ratelimit, ...(CHALLENGE_ACTIONS.has(draft.action) ? { mitigation_timeout: 0 } : {}) }
    : null;
  return {
    ...draft.extra,
    description: draft.description.trim(),
    expression: draft.expression.trim(),
    action: draft.action,
    enabled: draft.enabled,
    action_parameters: params,
    ...(ratelimit ? { ratelimit } : {}),
    ...(draft.action === 'skip' && draft.logging ? { logging: draft.logging } : {}),
  };
}

/** The rule as it will be stored (empty parameters omitted), for previews and templates. */
export function displayRule(rule: RuleInput): RuleInput {
  const { action_parameters: params, ...rest } = rule;
  return params && Object.keys(params).length ? { ...rest, action_parameters: params } : rest;
}

// ---- Validation ------------------------------------------------------------------------------
// Values are i18n keys; keys of the map name the field.

export type DraftErrors = Record<string, string>;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export function validateDraft(draft: RuleDraft, phase: string): DraftErrors {
  const errors: DraftErrors = {};
  const expression = draft.expression.trim();
  if (!expression) errors.expression = 'rul_errExpressionRequired';
  else if (expression.length > 4096) errors.expression = 'rul_errExpressionLong';
  if (!draft.action) errors.action = 'rul_errActionRequired';
  const p = draft.params;

  switch (draft.action) {
    case 'block': {
      const response = asObject(p.response);
      if (p.response !== undefined) {
        const status = num(response.status_code);
        if (status === null || status < 400 || status > 499) errors.responseStatus = 'rul_errResponseStatus';
        if (typeof response.content !== 'string' || !response.content) errors.responseContent = 'rul_errResponseContent';
      }
      break;
    }
    case 'skip': {
      const phases = Array.isArray(p.phases) ? p.phases : [];
      const products = Array.isArray(p.products) ? p.products : [];
      if (p.ruleset !== 'current' && !phases.length && !products.length) errors.skip = 'rul_errSkipRequired';
      break;
    }
    case 'redirect': {
      const target = asObject(asObject(p.from_value).target_url);
      if (typeof target.expression === 'string') {
        if (!target.expression.trim()) errors.target = 'rul_errTargetRequired';
      } else {
        const value = typeof target.value === 'string' ? target.value.trim() : '';
        if (!value) errors.target = 'rul_errTargetRequired';
        else if (!/^https?:\/\/[^\s/]+/i.test(value)) errors.target = 'rul_errTargetUrl';
      }
      break;
    }
    case 'rewrite': {
      if (HEADER_PHASES.has(phase)) {
        if (!draft.headers.length) errors.headers = 'rul_errHeadersRequired';
        const seen = new Set<string>();
        draft.headers.forEach((row, index) => {
          const name = row.name.trim().toLowerCase();
          if (!name || !HEADER_NAME.test(name)) errors[`header.${index}.name`] = 'rul_errHeaderName';
          else if (seen.has(name)) errors[`header.${index}.name`] = 'rul_errHeaderDuplicate';
          seen.add(name);
          if (row.operation !== 'remove' && (row.mode === 'dynamic' ? !row.value.trim() : row.value === '')) {
            errors[`header.${index}.value`] = 'rul_errHeaderValue';
          }
        });
      } else {
        const uri = asObject(p.uri);
        if (!uri.path && !uri.query) errors.uri = 'rul_errRewriteRequired';
        const path = asObject(uri.path);
        if (uri.path) {
          if (typeof path.expression === 'string') { if (!path.expression.trim()) errors.path = 'rul_errDynamicRequired'; }
          else if (typeof path.value !== 'string' || !path.value.startsWith('/')) errors.path = 'rul_errPathSlash';
        }
        const query = asObject(uri.query);
        if (uri.query && typeof query.expression === 'string' && !query.expression.trim()) errors.query = 'rul_errDynamicRequired';
      }
      break;
    }
    case 'route': {
      const origin = asObject(p.origin);
      const sni = asObject(p.sni);
      if (!p.host_header && !origin.host && origin.port === undefined && !sni.value) errors.route = 'rul_errRouteRequired';
      if (origin.port !== undefined) {
        const port = num(origin.port);
        if (port === null || port < 1 || port > 65535 || !Number.isInteger(port)) errors.port = 'rul_errPort';
      }
      break;
    }
    case 'set_cache_settings': {
      const edge = asObject(p.edge_ttl);
      if (edge.mode === 'override_origin' && (num(edge.default) === null || num(edge.default)! < 0)) errors.edgeTtl = 'rul_errTtl';
      const browser = asObject(p.browser_ttl);
      if (browser.mode === 'override_origin' && (num(browser.default) === null || num(browser.default)! < 0)) errors.browserTtl = 'rul_errTtl';
      break;
    }
    case 'set_config':
      if (!Object.keys(p).length) errors.config = 'rul_errConfigRequired';
      break;
    case 'compress_response':
      if (!Array.isArray(p.algorithms) || !p.algorithms.length) errors.algorithms = 'rul_errAlgorithms';
      break;
    case 'serve_error': {
      if (typeof p.asset_name === 'string') {
        if (!p.asset_name) errors.asset = 'rul_errAssetRequired';
      } else if (typeof p.content !== 'string' || !p.content.trim()) errors.content = 'rul_errResponseContent';
      else if (errorContentBytes(p.content) > ERROR_CONTENT_MAX_BYTES) errors.content = 'rul_errContentTooBig';
      if (!(ERROR_CONTENT_TYPES as readonly unknown[]).includes(p.content_type)) errors.contentType = 'rul_errContentType';
      if (p.status_code !== undefined) {
        const status = num(p.status_code);
        if (status === null || !Number.isInteger(status) || status < 400 || status > 999) errors.status = 'rul_errErrorStatus';
      }
      break;
    }
  }

  if (phase === 'http_ratelimit' && draft.ratelimit) {
    const rl = draft.ratelimit;
    const requests = num(rl.requests_per_period);
    if (requests === null || requests < 1 || !Number.isInteger(requests)) errors.requests = 'rul_errRequests';
    const characteristics = Array.isArray(rl.characteristics) ? rl.characteristics : [];
    if (!characteristics.some((item) => item !== 'cf.colo.id')) errors.characteristics = 'rul_errCharacteristics';
  }
  return errors;
}
