/**
 * Account members API client (/api/accounts/:accountId/members): the people on a Cloudflare account (not FlareHub
 * users), with their roles or policies, and what the invite and edit forms choose from.
 */
import type { AccountMember, AccountMembersOverview, InviteMemberInput, MemberOptions, UpdateMemberInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AccountMember, AccountMembersOverview, MemberOptions };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/members';
const memberBase = (accountId: string, memberId: string) => endpoint(base(accountId), memberId);

export const memberKeys = {
  list: (accountId: string) => ['account', accountId, 'members'] as const,
  options: (accountId: string) => ['account', accountId, 'member-options'] as const,
};

export const membersApi = {
  list: (accountId: string, signal?: AbortSignal) => api<AccountMembersOverview>(base(accountId), { signal }),
  options: (accountId: string, signal?: AbortSignal) => api<MemberOptions>(base(accountId) + '/options', { signal }),
  invite: (accountId: string, input: InviteMemberInput) => api<{ member: AccountMember }>(base(accountId), { method: 'POST', body: input }),
  update: (accountId: string, memberId: string, input: UpdateMemberInput) =>
    api<{ member: AccountMember }>(memberBase(accountId, memberId), { method: 'PUT', body: input }),
  remove: (accountId: string, memberId: string) => api<void>(memberBase(accountId, memberId), { method: 'DELETE' }),
};
