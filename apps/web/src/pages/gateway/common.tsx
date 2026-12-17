import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { normalizeGatewayId, type GatewayCatalog, type GatewayCategory, type GatewayFilter, type GatewayList } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ClampedCode } from '../../components/layout';
import { gatewayApi, gatewayKeys } from '../../lib/api-gateway';
import { parseGatewayExpression, selectorDef, type GatewayCondition } from '../../lib/gateway-expression';

/**
 * Shared pieces of the Gateway page: the capability its writes need, the sections of the policies view, the
 * catalogue and lists every section names things from, and the readable summary of a traffic expression.
 */

/** A Gateway policy reaches every person and device of the organisation: see the routes file for the reasoning. */
export const GATEWAY_WRITE = 'zone:manage' as const;

export const RULE_VIEWS = ['dns', 'network', 'http'] as const;
export type RuleView = (typeof RULE_VIEWS)[number];
export const VIEW_FILTER: Record<RuleView, GatewayFilter> = { dns: 'dns', network: 'l4', http: 'http' };

export function useCatalog(accountId: string) {
  return useQuery({ queryKey: gatewayKeys.catalog(accountId), queryFn: ({ signal }) => gatewayApi.catalog(accountId, signal), staleTime: 60 * 60_000 });
}

export function useGatewayLists(accountId: string) {
  return useQuery({ queryKey: gatewayKeys.lists(accountId), queryFn: ({ signal }) => gatewayApi.lists(accountId, signal) });
}

/** Security categories live under Cloudflare's "Security Risks" category; the rest are content categories. */
export const isSecurityCategory = (category: GatewayCategory) => category.id === 21 || /security/i.test(category.name);

export interface Names {
  category: (id: string) => string;
  application: (id: string) => string;
  list: (id: string) => string;
}

/** Names for the ids an expression holds; ids the catalogue does not know stay as they are. */
export function useNames(catalog: GatewayCatalog | undefined, lists: GatewayList[] | undefined): Names {
  return useMemo(() => {
    const categories = new Map<string, string>();
    for (const category of catalog?.categories ?? []) {
      categories.set(String(category.id), category.name);
      for (const sub of category.subcategories) categories.set(String(sub.id), sub.name);
    }
    const apps = new Map<string, string>();
    for (const app of [...(catalog?.applications ?? []), ...(catalog?.applicationTypes ?? [])]) apps.set(String(app.id), app.name);
    const byList = new Map((lists ?? []).map((list) => [normalizeGatewayId(list.id), list.name]));
    return {
      category: (id) => categories.get(id) ?? `#${id}`,
      application: (id) => apps.get(id) ?? `#${id}`,
      list: (id) => byList.get(normalizeGatewayId(id)) ?? id.slice(0, 8),
    };
  }, [catalog, lists]);
}

/** A condition's values in words: category and application names, a list's name. */
export function conditionValues(filter: GatewayFilter, condition: GatewayCondition, names: Names): string[] {
  const def = selectorDef(filter, condition.selector);
  if (condition.operator === 'inList' || condition.operator === 'notInList') return condition.values.map(names.list);
  if (def?.kind === 'ids') return condition.values.map(condition.selector === 'application' ? names.application : names.category);
  return condition.values;
}

/**
 * A traffic expression in words ("Domain is example.com and Content category is one of Gambling"), or the expression
 * itself when the builder cannot read it.
 */
export function ExpressionSummary({ filter, expression, names, lines = 2 }: { filter: GatewayFilter; expression: string; names: Names; lines?: number }) {
  const { t } = useTranslation();
  const parsed = useMemo(() => parseGatewayExpression(filter, expression), [filter, expression]);
  if (!expression.trim()) return <span className="text-sm text-kumo-subtle">{t('gw_matchesAll')}</span>;
  if (!parsed) return <ClampedCode text={expression} lines={lines} />;
  const join = t(parsed.combiner === 'or' ? 'gw_or' : 'gw_and');
  return <span className="text-sm leading-6">
    {parsed.conditions.map((condition, index) => {
      const values = conditionValues(filter, condition, names);
      const shown = values.slice(0, 3);
      return <Fragment key={index}>
        {index > 0 && <span className="text-kumo-subtle"> {join} </span>}
        <span className="text-kumo-subtle">{t('gw_sel_' + condition.selector)} {t('gw_op_' + condition.operator)} </span>
        {shown.map((value, at) => <Fragment key={at}>{at > 0 && ', '}<span className="font-medium">{value}</span></Fragment>)}
        {values.length > shown.length && <span className="text-kumo-subtle"> {t('gw_andMore', { count: values.length - shown.length })}</span>}
      </Fragment>;
    })}
  </span>;
}

const ACTION_VARIANTS: Record<string, BadgeVariant> = {
  block: 'error', allow: 'success', off: 'warning', noscan: 'warning', noisolate: 'neutral', on: 'info', scan: 'info', isolate: 'purple',
  safesearch: 'teal', ytrestricted: 'teal', override: 'blue', l4_override: 'blue', redirect: 'blue',
};

export function ActionLabel({ action }: { action: string }) {
  const { t } = useTranslation();
  return <Badge variant={ACTION_VARIANTS[action] ?? 'neutral'}>{t('gw_action_' + action, { defaultValue: action })}</Badge>;
}
