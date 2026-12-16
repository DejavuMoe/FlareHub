import { ERROR_CONTENT_TEMPLATES } from '@flarehub/shared';
import type { TFunction } from 'i18next';
import { RULE_PHASES, type RulesetRule } from '../../../lib/api-rules';

/**
 * What each managed phase lets a rule do. Actions follow Cloudflare's Rulesets Engine: zone custom
 * rules (block / challenges / skip / log), rate limiting rules, and one action per transform-style
 * phase. The first action is the default for new rules.
 */
export const PHASE_ACTIONS: Record<string, string[]> = {
  http_request_firewall_custom: ['block', 'managed_challenge', 'js_challenge', 'challenge', 'skip', 'log'],
  http_ratelimit: ['block', 'managed_challenge', 'js_challenge', 'challenge', 'log'],
  http_request_dynamic_redirect: ['redirect'],
  http_request_transform: ['rewrite'],
  http_request_late_transform: ['rewrite'],
  http_response_headers_transform: ['rewrite'],
  http_request_origin: ['route'],
  http_request_cache_settings: ['set_cache_settings'],
  http_config_settings: ['set_config'],
  http_response_compression: ['compress_response'],
  http_custom_errors: ['serve_error'],
};

export const CHALLENGE_ACTIONS = new Set(['managed_challenge', 'js_challenge', 'challenge']);

export function phaseActions(phase: string): string[] {
  return PHASE_ACTIONS[phase] ?? [];
}

export function isKnownPhase(phase: string): boolean {
  return (RULE_PHASES as readonly string[]).includes(phase);
}

export function phaseLabel(t: TFunction, phase: string, fallback?: string): string {
  return t('rul_phase_' + phase, { defaultValue: fallback ?? phase });
}

export function phaseDescription(t: TFunction, phase: string): string {
  return t('rul_phaseDesc_' + phase, { defaultValue: '' });
}

/** Short label for a rule's action (cache rules read as "Bypass cache" / "Eligible for cache"). */
export function actionLabel(t: TFunction, action: string | undefined, parameters?: unknown): string {
  if (!action) return '—';
  if (action === 'set_cache_settings') {
    const cache = (parameters as { cache?: boolean } | undefined)?.cache;
    if (cache === false) return t('rul_act_cache_off');
    if (cache === true) return t('rul_act_cache_on');
  }
  return t('rul_act_' + action, { defaultValue: action });
}

/** Sensible starting parameters when a rule switches to `action` in `phase`. */
export function defaultParams(phase: string, action: string): Record<string, unknown> {
  switch (action) {
    case 'skip':
      return { ruleset: 'current' };
    case 'redirect':
      return { from_value: { status_code: 301, target_url: { value: '' }, preserve_query_string: true } };
    case 'rewrite':
      if (phase === 'http_request_transform') return { uri: { path: { value: '' } } };
      return { headers: {} };
    case 'set_cache_settings':
      return { cache: true };
    case 'compress_response':
      return { algorithms: [{ name: 'default' }] };
    case 'serve_error':
      return { content_type: 'text/html', content: ERROR_CONTENT_TEMPLATES['text/html'] };
    default:
      return {};
  }
}

export function defaultRatelimit(): Record<string, unknown> {
  return { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 50, mitigation_timeout: 10 };
}

/** Blank rule for a phase. */
export function blankRule(phase: string): RulesetRule {
  const action = phaseActions(phase)[0] ?? 'block';
  const params = defaultParams(phase, action);
  return {
    description: '',
    expression: '',
    action,
    enabled: true,
    ...(Object.keys(params).length ? { action_parameters: params } : {}),
    ...(phase === 'http_ratelimit' ? { ratelimit: defaultRatelimit() } : {}),
    ...(action === 'skip' ? { logging: { enabled: true } } : {}),
  };
}
