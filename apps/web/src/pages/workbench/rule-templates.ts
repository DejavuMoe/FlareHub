import type { RuleInput, RuleTemplate, RulesetRule, TemplateRule } from '../../lib/api-rules';

/**
 * Rule templates are user-managed (`/api/rules/templates`); nothing is hardcoded here. These helpers
 * convert between a template's rule and the rule editor.
 */

/** Rule to prefill the editor with when a template is used. */
export function ruleFromTemplate(template: RuleTemplate): RulesetRule {
  const { rule } = template;
  return {
    description: rule.description || template.name,
    expression: rule.expression,
    action: rule.action,
    enabled: rule.enabled,
    ...(rule.action_parameters ? { action_parameters: rule.action_parameters } : {}),
    ...(rule.ratelimit ? { ratelimit: rule.ratelimit } : {}),
    ...(rule.logging ? { logging: rule.logging } : {}),
  };
}

/** Template rule from an existing rule (drops ids, versions and other non-portable fields). */
export function templateRuleFrom(rule: RulesetRule | RuleInput): Partial<TemplateRule> {
  return {
    description: typeof rule.description === 'string' ? rule.description : '',
    expression: typeof rule.expression === 'string' ? rule.expression : '',
    action: typeof rule.action === 'string' ? rule.action : '',
    enabled: rule.enabled !== false,
    ...(rule.action_parameters && Object.keys(rule.action_parameters).length ? { action_parameters: rule.action_parameters } : {}),
    ...(rule.ratelimit ? { ratelimit: rule.ratelimit } : {}),
    ...(rule.logging ? { logging: rule.logging } : {}),
  };
}
