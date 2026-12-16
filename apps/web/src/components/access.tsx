/**
 * Why the user cannot do something here: a permission their role lacks on this account or zone, or a feature
 * the zone's plan does not include. Pages declare what they need; these components explain the gap the same
 * way everywhere instead of leaving buttons silently missing.
 *
 * - `PermissionScope` + `useCan`: permission checks that count only the bindings reaching the page's account or
 *   zone, as the server does (a zone-scoped Operator may write DNS on that zone, not on every zone).
 * - `ReadOnlyHint`: a "Read-only" marker for a page header that says which permissions are missing and who has them.
 * - `ReadOnlyNote`: the same, as one sentence inside a panel that needs a different permission than its page.
 * - `NoAccess`: the body of a page the user may not open at all.
 * - `PlanNeedBadge`, `PlanNeeded`, `PlanLocked`: a setting, an option or a whole feature above the zone's plan.
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { buttonVariants } from '@cloudflare/kumo/components/button';
import { Popover } from '@cloudflare/kumo/components/popover';
import { GLOBAL_ONLY_CAPABILITIES, planAllows, type Capability, type PlanTier } from '@flarehub/shared';
import { LockSimpleIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CAPABILITY_LABEL_KEYS, ROLE_LABEL_KEYS } from '../lib/capabilities';
import { can, grantingRoles, missing, rolesAt, type ScopeTarget } from '../lib/permissions';
import { usePrincipal } from '../pages/auth';
import { EmptyState } from './layout';
import { PLAN_BADGE_VARIANTS } from './workbench-ui';

// =======================================================================================
// Permissions
// =======================================================================================

const ScopeContext = createContext<ScopeTarget | undefined>(undefined);

/** The account or zone the page below works on: permission checks inside it count only bindings that reach it. */
export function PermissionScope({ accountId, zoneId, children }: ScopeTarget & { children: ReactNode }) {
  const value = useMemo(() => ({ accountId, zoneId }), [accountId, zoneId]);
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/** A checker for the surrounding scope, for lists whose rows need different permissions. */
export function useCanCheck(): (capability: Capability) => boolean {
  const user = usePrincipal();
  const scope = useContext(ScopeContext);
  return (capability) => can(user, capability, scope);
}

/** Whether the signed-in user holds `capability` on the surrounding account or zone (see `PermissionScope`). */
export function useCan(capability: Capability): boolean {
  return useCanCheck()(capability);
}

function joinList(language: string | undefined, items: string[], type: 'conjunction' | 'disjunction') {
  return new Intl.ListFormat(language, { style: 'long', type }).format(items);
}

function roleLabel(t: TFunction, roleId: string, name: string) {
  const key = ROLE_LABEL_KEYS[roleId];
  return key ? t(key) : name;
}

/** What the user is on this scope, what is missing and who has it. */
function AccessExplanation({ lacking, scope, purpose = 'change' }: {
  lacking: Capability[];
  scope: ScopeTarget | undefined;
  /** Making changes on a page the user can see, or opening one they cannot. */
  purpose?: 'change' | 'open';
}) {
  const { t, i18n } = useTranslation();
  const user = usePrincipal();
  const language = i18n.resolvedLanguage;
  const where = scope?.zoneId ? 'zone' : scope?.accountId ? 'account' : 'global';
  const roles = rolesAt(user, scope).map((role) => roleLabel(t, role.roleId, role.roleName));
  const granting = grantingRoles(lacking).map((id) => roleLabel(t, id, id));
  const globalOnly = lacking.some((capability) => GLOBAL_ONLY_CAPABILITIES.has(capability));
  return <div className="grid gap-2 text-sm text-kumo-default">
    <p className="m-0">{roles.length
      ? t('acc_rolesAt_' + where, { roles: joinList(language, roles, 'conjunction') })
      : t('acc_noRoleAt_' + where)}</p>
    <div>
      <p className="m-0">{t('acc_needs_' + purpose, { count: lacking.length })}</p>
      <ul className="m-0 mt-1 grid list-disc gap-0.5 pl-5">
        {lacking.map((capability) => <li key={capability}>
          {t(CAPABILITY_LABEL_KEYS[capability])} <code className="fh-mono text-xs text-kumo-subtle">{capability}</code>
        </li>)}
      </ul>
    </div>
    <p className="m-0 text-kumo-subtle">{granting.length
      ? t(globalOnly ? 'acc_askGlobal' : 'acc_ask', { roles: joinList(language, granting, 'disjunction') })
      : t('acc_askOwner')}</p>
  </div>;
}

/**
 * "Read-only" marker for a page header (next to the title), shown when the user lacks any of the permissions
 * the page changes things with; "Partly read-only" when they hold some. Clicking it lists what is missing and
 * which roles have it. The page itself hides the buttons that would fail.
 */
export function ReadOnlyHint({ needs }: { needs: readonly Capability[] }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const scope = useContext(ScopeContext);
  const lacking = missing(user, needs, scope);
  if (!lacking.length) return null;
  const label = t(lacking.length < needs.length ? 'acc_partlyReadOnly' : 'acc_readOnly');
  return <Popover>
    <Popover.Trigger render={<button type="button" data-testid="read-only-hint"
      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-kumo-fill bg-kumo-base px-2 py-0.5 text-xs/4 font-medium whitespace-nowrap text-kumo-subtle hover:text-kumo-default focus-visible:outline-2 focus-visible:outline-kumo-brand" />}>
      <LockSimpleIcon size={12} weight="bold" aria-hidden />{label}
    </Popover.Trigger>
    <Popover.Content side="bottom" align="start" className="w-80 max-w-[calc(100vw-2rem)] gap-2">
      <Popover.Title className="text-sm">{label}</Popover.Title>
      <AccessExplanation lacking={lacking} scope={scope} />
    </Popover.Content>
  </Popover>;
}

/** One sentence for a panel that needs a different permission than the rest of its page. Nothing when it is held. */
export function ReadOnlyNote({ needs, className = '' }: { needs: Capability; className?: string }) {
  const { t } = useTranslation();
  if (useCan(needs)) return null;
  return <p className={'m-0 flex items-start gap-1.5 text-xs text-kumo-subtle ' + className}>
    <LockSimpleIcon size={13} className="mt-px shrink-0" aria-hidden />
    {t('acc_changeNeeds', { cap: t(CAPABILITY_LABEL_KEYS[needs]) })}
  </p>;
}

/** Body of a page the user may not open: what it needs, what they are and who can grant it. */
export function NoAccess({ needs, note }: { needs: Capability; note?: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const scope = useContext(ScopeContext);
  return <div className="panel grid justify-items-center gap-3 px-6 py-12 text-center">
    <span className="fh-empty-icon"><LockSimpleIcon size={20} aria-hidden /></span>
    <h2 className="m-0 text-base font-semibold">{t('acc_noAccessTitle')}</h2>
    <div className="w-full max-w-md text-left">
      <AccessExplanation lacking={missing(user, [needs], scope)} scope={scope} purpose="open" />
      {note && <p className="m-0 mt-2 text-sm text-kumo-subtle">{note}</p>}
    </div>
    <Link to="/" search={{}} className={'mt-1 ' + buttonVariants({ size: 'sm' })}>{t('backToZones')}</Link>
  </div>;
}

// =======================================================================================
// Plans
// =======================================================================================

/** "Business or higher" / "Enterprise". */
export function planNeedLabel(t: TFunction, need: PlanTier) {
  return t('acc_planMin_' + need);
}

/** "Needs Business or higher; this domain is on Pro." — `current` is left out when the plan is not known. */
export function planNeedText(t: TFunction, need: PlanTier, current?: PlanTier | null) {
  const needs = t(need === 'enterprise' ? 'acc_planNeedsOnly' : 'acc_planNeedsAtLeast', { plan: t(need) });
  return current ? t('acc_planSentence', { needs, current: t(current) }) : needs;
}

/** Badge next to a setting or option: the lowest plan that includes it, coloured like that plan's badge. */
export function PlanNeedBadge({ need }: { need: PlanTier }) {
  const { t } = useTranslation();
  return <Badge variant={PLAN_BADGE_VARIANTS[need]}>{planNeedLabel(t, need)}</Badge>;
}

/** Small print under a setting the zone's plan does not include. Nothing when the plan is high enough. */
export function PlanNeeded({ need, current, className = '' }: { need: PlanTier; current: PlanTier; className?: string }) {
  const { t } = useTranslation();
  if (planAllows(current, need)) return null;
  return <p className={'m-0 text-xs text-kumo-subtle ' + className}>{planNeedText(t, need, current)}</p>;
}

/** A whole feature above the zone's plan: lock, what it needs, what it would do and the plan the zone is on. */
export function PlanLocked({ need, current, title, description }: {
  need: PlanTier;
  current: PlanTier;
  /** Defaults to "Needs Business or higher". */
  title?: string;
  /** What the feature would do; the plan the zone is on follows it. */
  description?: string;
}) {
  const { t } = useTranslation();
  const plan = t(current);
  return <EmptyState compact icon={LockSimpleIcon} title={title ?? planNeedText(t, need)}
    description={description ? t('acc_planCurrentAfter', { text: description, plan }) : t('acc_planCurrent', { plan })} />;
}
