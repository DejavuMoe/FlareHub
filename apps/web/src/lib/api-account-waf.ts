/**
 * Account WAF API client (/api/accounts/:accountId/rules/waf): custom rulesets of the account and their deployments,
 * Enterprise only.
 */
import type { CreateAccountRulesetInput, CreateDeploymentInput, UpdateDeploymentInput } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';
import type { RuleInput, RuleOperationResult, RulePosition, RulesetRule } from './api-rules';

export interface AccountRuleset {
  id: string;
  name: string;
  description: string;
  version: string | null;
  last_updated: string | null;
  rules: RulesetRule[];
}

export interface Deployment {
  /** The entry point rule that executes the ruleset. */
  id: string;
  rulesetId: string | null;
  description: string;
  enabled: boolean;
  expression: string;
  /** `zones: null`: every Enterprise zone; `null`: an expression FlareHub did not write. */
  scope: { zones: string[] | null } | null;
  last_updated: string | null;
}

export interface AccountWafOverview {
  plan: PlanId;
  /** The account has an Enterprise zone: account rulesets run nowhere else. */
  available: boolean;
  limits: { rulesets: number; rulesPerRuleset: number };
  rulesets: AccountRuleset[];
  entrypointId: string | null;
  /** In evaluation order. */
  deployments: Deployment[];
  /** The account's Enterprise zones. */
  zones: string[];
}

const base = (accountId: string) => endpoint('/accounts', accountId) + '/rules/waf';
const rulesetBase = (accountId: string, rulesetId: string) => endpoint(base(accountId) + '/rulesets', rulesetId);
const ruleBase = (accountId: string, rulesetId: string, ruleId: string) => endpoint(rulesetBase(accountId, rulesetId) + '/rules', ruleId);

export const accountWafKeys = {
  overview: (accountId: string) => ['account', accountId, 'waf'] as const,
};

export const accountWafApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<AccountWafOverview>(base(accountId), { signal }),

  createRuleset: (accountId: string, input: CreateAccountRulesetInput) =>
    api<{ ruleset: AccountRuleset }>(base(accountId) + '/rulesets', { method: 'POST', body: input }),
  updateRuleset: (accountId: string, rulesetId: string, input: CreateAccountRulesetInput) =>
    api<{ ruleset: AccountRuleset; changed: boolean }>(rulesetBase(accountId, rulesetId), { method: 'PUT', body: input }),
  removeRuleset: (accountId: string, rulesetId: string) =>
    api<{ deleted: true; id: string }>(rulesetBase(accountId, rulesetId), { method: 'DELETE' }),

  createRule: (accountId: string, rulesetId: string, input: { rule: RuleInput; position?: RulePosition }) =>
    api<RuleOperationResult>(rulesetBase(accountId, rulesetId) + '/rules', { method: 'POST', body: input }),
  updateRule: (accountId: string, rulesetId: string, ruleId: string, input: { rule?: Partial<RuleInput>; position?: RulePosition }) =>
    api<RuleOperationResult>(ruleBase(accountId, rulesetId, ruleId), {
      method: 'PATCH', body: { rule: input.rule ?? {}, ...(input.position ? { position: input.position } : {}) },
    }),
  duplicateRule: (accountId: string, rulesetId: string, ruleId: string, input: { description?: string; enabled?: boolean } = {}) =>
    api<RuleOperationResult>(ruleBase(accountId, rulesetId, ruleId) + '/duplicate', { method: 'POST', body: input }),
  removeRule: (accountId: string, rulesetId: string, ruleId: string) =>
    api<RuleOperationResult>(ruleBase(accountId, rulesetId, ruleId), { method: 'DELETE' }),

  deploy: (accountId: string, input: CreateDeploymentInput) =>
    api<{ deployment: Deployment }>(base(accountId) + '/deployments', { method: 'POST', body: input }),
  updateDeployment: (accountId: string, deploymentId: string, input: UpdateDeploymentInput) =>
    api<{ deployment: Deployment }>(endpoint(base(accountId) + '/deployments', deploymentId), { method: 'PATCH', body: input }),
  removeDeployment: (accountId: string, deploymentId: string) =>
    api<{ deleted: true; id: string }>(endpoint(base(accountId) + '/deployments', deploymentId), { method: 'DELETE' }),
};
