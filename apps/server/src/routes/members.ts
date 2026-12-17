import { InviteMemberSchema, UpdateMemberSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { getMember, inviteMember, listMembers, memberOptions, removeMember, updateMember } from '../services/members';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare account members — `/api/accounts/:accountId/members`
//
//   GET                      { members, selfKnown }    the people on the Cloudflare account
//   GET    /options          { roles, permissionGroups, zones }   what the invite / edit forms choose from
//   POST   /                 { member }                 invite (roles, or policies limited to zones)
//   GET    /:memberId        { member }
//   PUT    /:memberId        { member }                 replace the member's roles or policies
//   DELETE /:memberId                                   remove a member, or withdraw an invitation
//
// Deciding who may sign in to a Cloudflare account is account administration, so writes need `zone:manage`, the
// capability that already adds and removes the account's zones. It can be granted on one account (an account
// admin), unlike `credential:manage` and `system:admin`, which are global-only and would keep account admins out;
// operators and viewers do not hold it. Reads need `asset:read` on the account. The member behind FlareHub's own
// credential cannot be changed or removed here (409).
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;
const memberId = (value: string | undefined) => assertPathSegment('memberId', value);

export const memberRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await listMembers(await accountFromRequest(c))))

  .get('/options', async (c) => c.json(await memberOptions(await accountFromRequest(c))))

  .post('/', jsonBody(InviteMemberSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ member: await inviteMember(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/:memberId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ member: await getMember(ctx, memberId(c.req.param('memberId'))) });
  })

  .put('/:memberId', jsonBody(UpdateMemberSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ member: await updateMember(ctx, actorFrom(c), memberId(c.req.param('memberId')), c.req.valid('json')) });
  })

  .delete('/:memberId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await removeMember(ctx, actorFrom(c), memberId(c.req.param('memberId')));
    return c.body(null, 204);
  });
