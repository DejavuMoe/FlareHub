import { describe, expect, test } from 'bun:test';
import { type AccessRule, AccessPolicySchema } from '@flarehub/shared';
import { draftFromRule, draftsFromRules, ruleFromDraft, rulesFromDrafts } from './access-rules-builder';

describe('access rule drafts', () => {
  const rules: AccessRule[] = [
    { type: 'email', email: 'ana@example.com' },
    { type: 'emailDomain', domain: 'example.com' },
    { type: 'everyone' },
    { type: 'ip', ip: '203.0.113.0/24' },
    { type: 'group', id: 'grp-1' },
    { type: 'serviceToken', tokenId: 'tok-1' },
    { type: 'anyValidServiceToken' },
    { type: 'country', countryCode: 'DE' },
    { type: 'githubOrganization', identityProviderId: 'idp-1', name: 'northwind', team: 'platform' },
    { type: 'azureGroup', identityProviderId: 'idp-2', id: 'aad-group' },
    { type: 'other', key: 'saml', value: { attribute_name: 'role', attribute_value: 'admin' } },
  ];

  test('every rule survives a round trip through its draft', () => {
    for (const rule of rules) expect(ruleFromDraft(draftFromRule(rule))).toEqual(rule);
  });

  test('an empty optional GitHub team is left out', () => {
    const draft = draftFromRule({ type: 'githubOrganization', identityProviderId: 'idp-1', name: 'northwind' });
    expect(ruleFromDraft(draft)).toEqual({ type: 'githubOrganization', identityProviderId: 'idp-1', name: 'northwind' });
  });

  test('drafts keep their sections and give each row its own key', () => {
    const drafts = draftsFromRules({ include: [rules[0]!, rules[1]!], require: [], exclude: [rules[7]!] });
    expect(drafts.require).toEqual([]);
    expect(new Set([...drafts.include, ...drafts.exclude].map((draft) => draft.key)).size).toBe(3);
    expect(rulesFromDrafts(drafts)).toEqual({ include: [rules[0]!, rules[1]!], require: [], exclude: [rules[7]!] });
  });

  test('schema issues land on the input of the row', () => {
    const drafts = draftsFromRules({ include: [rules[2]!, { type: 'email', email: 'not an email' }], require: [], exclude: [] });
    const parsed = AccessPolicySchema.safeParse({ name: 'Employees', decision: 'allow', ...rulesFromDrafts(drafts) });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join('.'))).toContain('include.1.email');
  });
});
