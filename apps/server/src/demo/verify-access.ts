import type { VerifyContext } from './verify-lib';

/** Secret values the demo's fake seeds: identity provider client and SCIM secrets, or any client secret field. */
const SECRET = /ghsecret_|azsecret_|scim_[0-9a-f]{24}|"client_?[sS]ecret"/;
/** A service token client secret as the fake mints it (app audience tags are this long too, so only for tokens). */
const TOKEN_SECRET = /[0-9a-f]{64}(?![0-9a-f])/;

/**
 * Zero Trust Access, called from the hub self-check. Every account reads its organization: Northwind and Aurora have
 * one, Kite has none and is explained rather than failing. On Northwind every list is read without secrets; an app,
 * a policy, a group, a service token and an identity provider are each created, edited and deleted, policies are
 * reordered on an app, and the token is rotated and refreshed. Throwaway objects are removed again.
 */
export async function verifyAccess(ctx: VerifyContext): Promise<void> {
  for (const account of ctx.accounts) {
    const root = `/api/accounts/${account.cfAccountId}/access`;
    const overview = await ctx.get(root);
    if (account.name === 'Kite Labs') {
      ctx.check(overview?.available === false && overview.reason === 'no_organization', 'Kite has no Zero Trust organization', JSON.stringify(overview).slice(0, 160));
      continue;
    }
    ctx.check(overview?.available === true && overview.organization?.authDomain?.endsWith('.cloudflareaccess.com'), `${account.name}: Zero Trust team domain`, JSON.stringify(overview).slice(0, 160));
    if (account.name !== 'Northwind Trading') continue;

    const [apps, policies, groups, tokens, idps] = await Promise.all(['apps', 'policies', 'groups', 'service-tokens', 'identity-providers'].map((sub) => ctx.get(`${root}/${sub}`)));
    ctx.check(apps?.apps?.length === 7 && new Set(apps.apps.map((app: any) => app.type)).size === 6, 'Northwind has seven Access apps of mixed types, the WARP enrollment app among them', JSON.stringify(apps?.apps?.map((app: any) => app.type)));
    ctx.check(policies?.policies?.length === 4 && groups?.groups?.length === 3, 'Northwind has four reusable policies and three groups', '');
    ctx.check(tokens?.tokens?.length === 3 && idps?.identityProviders?.length === 3, 'Northwind has three service tokens and three identity providers', '');
    ctx.check(![apps, policies, groups, tokens, idps].some((body) => SECRET.test(JSON.stringify(body))) && !TOKEN_SECRET.test(JSON.stringify(tokens)), 'Access reads carry no secrets', '');
    const github = idps?.identityProviders?.find((idp: any) => idp.type === 'github')?.id;
    const employees = policies?.policies?.find((policy: any) => policy.name === 'Employees')?.id;
    const embargo = policies?.policies?.find((policy: any) => policy.name === 'Block embargoed countries')?.id;

    // Group and policy
    await ctx.send('POST', `${root}/groups`, { name: 'verify', include: [{ type: 'ip', ip: 'not an ip' }] }, { expect: 400 });
    const group = (await ctx.send('POST', `${root}/groups`, { name: 'verify group', include: [{ type: 'email', email: 'verify@northwind.example' }] }, { expect: 201 }))?.group;
    ctx.check(group?.id, 'an Access group is created', JSON.stringify(group).slice(0, 160));
    const policy = (await ctx.send('POST', `${root}/policies`, { name: 'verify policy', decision: 'allow', include: [{ type: 'group', id: group?.id }] }, { expect: 201 }))?.policy;
    ctx.check(policy?.id && policy.include?.[0]?.id === group?.id, 'a reusable policy is created with a group rule', JSON.stringify(policy).slice(0, 160));
    if (policy?.id) {
      const edited = await ctx.send('PUT', `${root}/policies/${policy.id}`, { name: 'verify policy', decision: 'bypass', include: [{ type: 'everyone' }] });
      ctx.check(edited?.policy?.decision === 'bypass', 'a reusable policy is edited', '');
    }
    if (group?.id) {
      const renamed = await ctx.send('PUT', `${root}/groups/${group.id}`, { name: 'verify group 2', include: [{ type: 'emailDomain', domain: 'northwind.example' }] });
      ctx.check(renamed?.group?.name === 'verify group 2', 'an Access group is edited', '');
    }

    // App with policies
    const app = (await ctx.send('POST', `${root}/apps`, {
      type: 'self_hosted', name: 'verify app', destinations: ['verify.northwind.example'], allowedIdps: github ? [github] : [], policies: [employees, policy?.id].filter(Boolean),
    }, { expect: 201 }))?.app;
    ctx.check(app?.id && app.policies?.length === 2, 'an Access app is created with policies', JSON.stringify(app).slice(0, 160));
    if (app?.id) {
      const order = [policy?.id, employees, embargo].filter(Boolean);
      const reordered = await ctx.send('PUT', `${root}/apps/${app.id}/policies`, { policies: order });
      ctx.check(JSON.stringify(reordered?.app?.policies?.map((item: any) => item.id)) === JSON.stringify(order), 'app policies are reordered', '');
      const edited = await ctx.send('PUT', `${root}/apps/${app.id}`, { type: 'self_hosted', name: 'verify app', destinations: ['verify.northwind.example'], sessionDuration: '1h', policies: order });
      ctx.check(edited?.app?.sessionDuration === '1h', 'an Access app is edited', '');
      await ctx.send('DELETE', `${root}/apps/${app.id}`, undefined, { expect: 204 });
    }
    if (policy?.id) await ctx.send('DELETE', `${root}/policies/${policy.id}`, undefined, { expect: 204 });
    if (group?.id) await ctx.send('DELETE', `${root}/groups/${group.id}`, undefined, { expect: 204 });

    // Service token
    const made = await ctx.send('POST', `${root}/service-tokens`, { name: 'verify token', duration: '720h' }, { expect: 201 });
    ctx.check(made?.token?.id && made.clientSecret, 'a service token is created with its secret shown once', '');
    if (made?.token?.id) {
      const rotated = await ctx.send('POST', `${root}/service-tokens/${made.token.id}/rotate`, { graceHours: 1 });
      ctx.check(rotated?.clientSecret && rotated.clientSecret !== made.clientSecret, 'a service token is rotated to a new secret', '');
      const refreshed = await ctx.send('POST', `${root}/service-tokens/${made.token.id}/refresh`);
      ctx.check(refreshed?.token?.expiresAt && !SECRET.test(JSON.stringify(refreshed)) && !TOKEN_SECRET.test(JSON.stringify(refreshed)), 'a service token is refreshed without its secret', '');
      const listed = await ctx.get(`${root}/service-tokens`);
      ctx.check(!JSON.stringify(listed).includes(rotated?.clientSecret ?? '-'), 'a rotated secret is not in the token list', '');
      await ctx.send('DELETE', `${root}/service-tokens/${made.token.id}`, undefined, { expect: 204 });
    }

    // Identity provider
    await ctx.send('POST', `${root}/identity-providers`, { type: 'github', name: 'verify', clientId: 'x' }, { expect: 400 });
    const idp = (await ctx.send('POST', `${root}/identity-providers`, { type: 'github', name: 'verify GitHub', clientId: 'Iv1.verify', clientSecret: 'verify-secret-value' }, { expect: 201 }))?.identityProvider;
    ctx.check(idp?.id && idp.hasClientSecret && !JSON.stringify(idp).includes('verify-secret-value'), 'an identity provider is added; its secret is not returned', JSON.stringify(idp).slice(0, 160));
    if (idp?.id) {
      const edited = await ctx.send('PUT', `${root}/identity-providers/${idp.id}`, { type: 'github', name: 'verify GitHub 2', clientId: 'Iv1.verify' });
      ctx.check(edited?.identityProvider?.name === 'verify GitHub 2' && edited.identityProvider.hasClientSecret, 'an identity provider is edited, keeping its secret', '');
      const reread = await ctx.get(`${root}/identity-providers`);
      ctx.check(!JSON.stringify(reread).includes('verify-secret-value'), 'identity provider secrets never appear in reads', '');
      await ctx.send('DELETE', `${root}/identity-providers/${idp.id}`, undefined, { expect: 204 });
    }
  }
}
