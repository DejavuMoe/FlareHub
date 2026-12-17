import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import {
  ACCESS_IDP_GROUP_RULES, ACCESS_NON_IDENTITY_RULE_TYPES, ACCESS_RULE_TYPES,
  type AccessGroup, type AccessIdentityProvider, type AccessRule, type AccessRuleSet, type AccessRuleType, type AccessServiceToken,
} from '@flarehub/shared';
import type { ClipboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from './ui';

/**
 * Include / require / exclude rule editor for Zero Trust (Access policies and groups; Gateway can reuse it). Rows are
 * edited as drafts (every value a string) and turned into `AccessRule`s for the shared schema, so its issues land on
 * the right input (`include.2.email`). Rule kinds the builder does not edit are kept and shown read-only.
 */

export interface AccessDirectory {
  groups: readonly AccessGroup[];
  tokens: readonly AccessServiceToken[];
  idps: readonly AccessIdentityProvider[];
}

export type RuleDraft =
  | { key: number; type: AccessRuleType; values: Record<string, string> }
  | { key: number; type: 'other'; rule: Extract<AccessRule, { type: 'other' }> };

export type RuleSection = 'include' | 'require' | 'exclude';
export type RuleDrafts = Record<RuleSection, RuleDraft[]>;
export const RULE_SECTIONS: readonly RuleSection[] = ['include', 'require', 'exclude'];

let nextKey = 1;

/** The fields each editable rule kind has. */
const FIELDS: Record<AccessRuleType, readonly string[]> = {
  email: ['email'], emailDomain: ['domain'], everyone: [], ip: ['ip'], group: ['id'], serviceToken: ['tokenId'], anyValidServiceToken: [],
  country: ['countryCode'], devicePosture: ['integrationUid'], loginMethod: ['id'], azureGroup: ['identityProviderId', 'id'],
  githubOrganization: ['identityProviderId', 'name', 'team'], googleGroup: ['identityProviderId', 'email'], oktaGroup: ['identityProviderId', 'name'],
};

/** Kinds where pasting "a, b, c" makes one rule per value. */
const SPLITTABLE: Partial<Record<AccessRuleType, string>> = { email: 'email', emailDomain: 'domain', ip: 'ip', country: 'countryCode' };

export function draftFromRule(rule: AccessRule): RuleDraft {
  if (rule.type === 'other') return { key: nextKey++, type: 'other', rule };
  const values: Record<string, string> = {};
  for (const field of FIELDS[rule.type]) values[field] = String((rule as Record<string, unknown>)[field] ?? '');
  return { key: nextKey++, type: rule.type, values };
}

export function draftsFromRules(set?: AccessRuleSet): RuleDrafts {
  return {
    include: (set?.include ?? []).map(draftFromRule),
    require: (set?.require ?? []).map(draftFromRule),
    exclude: (set?.exclude ?? []).map(draftFromRule),
  };
}

export function ruleFromDraft(draft: RuleDraft): AccessRule {
  if (draft.type === 'other') return draft.rule;
  const out: Record<string, string> = { type: draft.type };
  for (const field of FIELDS[draft.type]) {
    const value = draft.values[field] ?? '';
    if (field === 'team' && !value.trim()) continue;
    out[field] = value;
  }
  return out as unknown as AccessRule;
}

export function rulesFromDrafts(drafts: RuleDrafts): AccessRuleSet {
  return { include: drafts.include.map(ruleFromDraft), require: drafts.require.map(ruleFromDraft), exclude: drafts.exclude.map(ruleFromDraft) };
}

const blank = (type: AccessRuleType): RuleDraft => ({ key: nextKey++, type, values: Object.fromEntries(FIELDS[type].map((field) => [field, ''])) });

/** A rule in one line: "Emails ending in @example.com", "Group: Engineering". */
export function useRuleText(directory: Partial<AccessDirectory>) {
  const { t } = useTranslation();
  const groupName = (id: string) => directory.groups?.find((group) => group.id === id)?.name ?? id;
  const tokenName = (id: string) => directory.tokens?.find((token) => token.id === id)?.name ?? id;
  const idpName = (id: string) => directory.idps?.find((idp) => idp.id === id)?.name ?? id;
  return (rule: AccessRule): string => {
    switch (rule.type) {
      case 'email': return rule.email;
      case 'emailDomain': return t('acr_text_emailDomain', { domain: rule.domain });
      case 'everyone': return t('acr_type_everyone');
      case 'ip': return rule.ip;
      case 'group': return t('acr_text_group', { name: groupName(rule.id) });
      case 'serviceToken': return t('acr_text_serviceToken', { name: tokenName(rule.tokenId) });
      case 'anyValidServiceToken': return t('acr_type_anyValidServiceToken');
      case 'country': return t('acr_text_country', { code: rule.countryCode });
      case 'devicePosture': return t('acr_text_devicePosture', { id: rule.integrationUid });
      case 'loginMethod': return t('acr_text_loginMethod', { name: idpName(rule.id) });
      case 'azureGroup': return t('acr_text_idpGroup', { idp: idpName(rule.identityProviderId), name: rule.id });
      case 'githubOrganization': return t('acr_text_idpGroup', { idp: idpName(rule.identityProviderId), name: rule.team ? `${rule.name}/${rule.team}` : rule.name });
      case 'googleGroup': return t('acr_text_idpGroup', { idp: idpName(rule.identityProviderId), name: rule.email });
      case 'oktaGroup': return t('acr_text_idpGroup', { idp: idpName(rule.identityProviderId), name: rule.name });
      case 'other': return t('acr_text_other', { key: rule.key });
    }
  };
}

/** Read-only rule set: each section with its rules as chips; empty sections are left out. */
export function RuleSetSummary({ set, directory, compact }: { set: AccessRuleSet; directory: Partial<AccessDirectory>; compact?: boolean }) {
  const { t } = useTranslation();
  const text = useRuleText(directory);
  const sections = RULE_SECTIONS.filter((section) => set[section].length > 0);
  if (!sections.length) return <span className="text-sm text-kumo-subtle">{t('acr_noRules')}</span>;
  return <div className={'grid ' + (compact ? 'gap-1.5' : 'gap-3')}>
    {sections.map((section) => <div key={section} className="grid gap-1">
      <span className="text-xs font-medium text-kumo-subtle">{t('acr_section_' + section)}</span>
      <span className="flex flex-wrap gap-1">
        {set[section].map((rule, index) => <Badge key={index} variant={section === 'exclude' ? 'outline' : 'neutral'}>
          <span className="max-w-72 truncate" title={text(rule)}>{text(rule)}</span>
        </Badge>)}
      </span>
    </div>)}
  </div>;
}

type FieldProps = (path: string) => { error?: string; 'aria-invalid'?: true };

/** One rule row: its kind, then the inputs that kind needs. */
function RuleRow({ draft, path, directory, types, field, onChange, onRemove, onSplit, excludeGroupId }: {
  draft: RuleDraft;
  path: string;
  directory: AccessDirectory;
  types: readonly AccessRuleType[];
  field: FieldProps;
  onChange: (next: RuleDraft) => void;
  onRemove: () => void;
  onSplit: (values: string[]) => void;
  excludeGroupId?: string;
}) {
  const { t } = useTranslation();
  const text = useRuleText(directory);
  const remove = <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('acr_removeRule')} onClick={onRemove} />;
  if (draft.type === 'other') {
    return <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 truncate" title={JSON.stringify(draft.rule.value)}>{text(draft.rule)}</span>
      <span className="text-xs text-kumo-subtle">{t('acr_otherHint')}</span>
      {remove}
    </div>;
  }
  const set = (name: string) => (value: string) => onChange({ ...draft, values: { ...draft.values, [name]: value } });
  const err = (name: string) => field(`${path}.${name}`);
  const idpKind = ACCESS_IDP_GROUP_RULES[draft.type];
  const idpOptions = (kind?: string) => directory.idps.filter((idp) => !kind || idp.type === kind).map((idp) => ({ value: idp.id, label: idp.name }));
  const splitPaste = (name: string) => (event: ClipboardEvent<HTMLInputElement>) => {
    if (SPLITTABLE[draft.type] !== name) return;
    const parts = event.clipboardData.getData('text').split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
    if (parts.length < 2) return;
    event.preventDefault();
    onSplit(parts);
  };
  const text1 = (name: string, placeholder: string, extra: { mono?: boolean } = {}) => <Input size="sm" className={'min-w-0 flex-1' + (extra.mono ? ' font-mono' : '')}
    aria-label={t('acr_field_' + name)} placeholder={placeholder} value={draft.values[name] ?? ''} autoComplete="off" spellCheck={false}
    onChange={(event) => set(name)(event.target.value)} onPaste={splitPaste(name)} {...err(name)} />;
  const picker = (name: string, options: Array<{ value: string; label: string }>, empty: string) => <div className="min-w-0 flex-1">
    <Select size="sm" aria-label={t('acr_field_' + name)} className="w-full" value={draft.values[name] ?? ''} onChange={set(name)}
      placeholder={options.length ? t('acr_choose') : empty} disabled={!options.length} options={options} error={err(name).error} />
  </div>;

  let inputs: ReactNode = null;
  switch (draft.type) {
    case 'email': inputs = text1('email', 'name@example.com'); break;
    case 'emailDomain': inputs = text1('domain', 'example.com'); break;
    case 'ip': inputs = text1('ip', '203.0.113.0/24', { mono: true }); break;
    case 'country': inputs = text1('countryCode', 'US', { mono: true }); break;
    case 'devicePosture': inputs = text1('integrationUid', t('acr_postureId'), { mono: true }); break;
    case 'group': inputs = picker('id', directory.groups.filter((group) => group.id !== excludeGroupId).map((group) => ({ value: group.id, label: group.name })), t('acr_noGroups')); break;
    case 'serviceToken': inputs = picker('tokenId', directory.tokens.map((token) => ({ value: token.id, label: token.name })), t('acr_noTokens')); break;
    case 'loginMethod': inputs = picker('id', idpOptions(), t('acr_noIdps')); break;
    case 'azureGroup': inputs = <>{picker('identityProviderId', idpOptions(idpKind), t('acr_noIdpOfKind'))}{text1('id', t('acr_azureGroupId'), { mono: true })}</>; break;
    case 'githubOrganization': inputs = <>{picker('identityProviderId', idpOptions(idpKind), t('acr_noIdpOfKind'))}{text1('name', t('acr_githubOrg'))}{text1('team', t('acr_githubTeam'))}</>; break;
    case 'googleGroup': inputs = <>{picker('identityProviderId', idpOptions(idpKind), t('acr_noIdpOfKind'))}{text1('email', 'team@example.com')}</>; break;
    case 'oktaGroup': inputs = <>{picker('identityProviderId', idpOptions(idpKind), t('acr_noIdpOfKind'))}{text1('name', t('acr_oktaGroup'))}</>; break;
    default: inputs = <span className="flex-1 self-center text-sm text-kumo-subtle">{t('acr_noValue')}</span>;
  }
  return <div className="flex flex-wrap items-start gap-2 sm:flex-nowrap">
    <div className="w-full sm:w-52 sm:flex-none">
      <Select size="sm" aria-label={t('acr_selector')} className="w-full" value={draft.type}
        onChange={(next) => onChange(blank(next as AccessRuleType))}
        options={types.map((type) => ({ value: type, label: t('acr_type_' + type) }))} />
    </div>
    <div className="flex min-w-0 flex-1 flex-wrap gap-2 sm:flex-nowrap">{inputs}</div>
    {remove}
  </div>;
}

function Section({ section, drafts, onChange, directory, field, types, excludeGroupId }: {
  section: RuleSection;
  drafts: RuleDraft[];
  onChange: (next: RuleDraft[]) => void;
  directory: AccessDirectory;
  field: FieldProps;
  types: readonly AccessRuleType[];
  excludeGroupId?: string;
}) {
  const { t } = useTranslation();
  const own = field(section);
  return <fieldset className="grid gap-2 rounded-lg p-3 ring ring-kumo-hairline">
    <legend className="px-1 text-sm font-medium">{t('acr_section_' + section)}</legend>
    <p className="-mt-1 text-xs text-kumo-subtle">{t('acr_sectionHint_' + section)}</p>
    {drafts.map((draft, index) => <RuleRow key={draft.key} draft={draft} path={`${section}.${index}`} directory={directory} types={types} field={field}
      excludeGroupId={excludeGroupId}
      onChange={(next) => onChange(drafts.map((item, i) => (i === index ? next : item)))}
      onRemove={() => onChange(drafts.filter((_, i) => i !== index))}
      onSplit={(values) => {
        if (draft.type === 'other') return;
        const name = SPLITTABLE[draft.type]!;
        const rows = values.map((value) => ({ key: nextKey++, type: draft.type, values: { ...draft.values, [name]: value } }) as RuleDraft);
        onChange([...drafts.slice(0, index), ...rows, ...drafts.slice(index + 1)]);
      }} />)}
    {own.error && <p className="text-sm text-kumo-danger" role="alert">{own.error}</p>}
    <div>
      <Button size="sm" variant="ghost" icon={PlusIcon} onClick={() => onChange([...drafts, blank(types[0]!)])}>{t('acr_addRule')}</Button>
    </div>
  </fieldset>;
}

/**
 * The three rule sections of a policy or group. `nonIdentity` limits the selectors to those a service auth policy
 * may use; `excludeGroupId` keeps a group from referencing itself.
 */
export function AccessRulesBuilder({ value, onChange, directory, field, nonIdentity, excludeGroupId }: {
  value: RuleDrafts;
  onChange: (next: RuleDrafts) => void;
  directory: AccessDirectory;
  field: FieldProps;
  nonIdentity?: boolean;
  excludeGroupId?: string;
}) {
  const { t } = useTranslation();
  const types = nonIdentity ? ACCESS_RULE_TYPES.filter((type) => ACCESS_NON_IDENTITY_RULE_TYPES.includes(type)) : ACCESS_RULE_TYPES;
  const extra = (['require', 'exclude'] as const).filter((section) => !value[section].length);
  return <div className="grid gap-3">
    {RULE_SECTIONS.filter((section) => section === 'include' || value[section].length > 0).map((section) => <Section key={section} section={section}
      drafts={value[section]} directory={directory} field={field} types={types} excludeGroupId={excludeGroupId}
      onChange={(next) => onChange({ ...value, [section]: next })} />)}
    {extra.length > 0 && <div className="flex flex-wrap gap-2">
      {extra.map((section) => <Button key={section} size="sm" icon={PlusIcon}
        onClick={() => onChange({ ...value, [section]: [blank(types[0]!)] })}>{t('acr_add_' + section)}</Button>)}
    </div>}
  </div>;
}
