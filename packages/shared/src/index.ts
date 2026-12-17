/**
 * @flarehub/shared: the contract between the server, the web app and the `flarehub` CLI.
 *
 * Convention for API types (one source of truth, so the two ends cannot drift apart silently):
 * - Request bodies and query strings are zod schemas here (`XxxSchema`); the server validates with
 *   `jsonBody(XxxSchema)` and clients type what they send as `z.input<typeof XxxSchema>` (exported as `XxxInput`).
 * - Response shapes are plain interfaces here (`XxxView`, or the feature's own noun). The server builds them in
 *   `serialize*` functions with an explicit return type, or checks a route's answer with `satisfies`, so a server
 *   change that breaks the contract fails `tsc`. Clients import the same types and never redeclare them.
 * - Each feature keeps its schemas and views in `src/<feature>.ts`, re-exported below. Names are global across the
 *   package (`export *`), so prefix them with the feature. Types only the UI needs stay in the web app.
 */
import { z } from 'zod';
import { CapabilitySchema, ScopeTypeSchema } from './rbac';
import { formatted, keyed, optionalFormatted } from './validation';

export * from './rbac';

export const CF_AUTH_TYPES = ['user_token', 'account_token', 'global_key'] as const;
export type CfAuthType = (typeof CF_AUTH_TYPES)[number];
export const CfAuthTypeSchema = z.enum(CF_AUTH_TYPES);

/** Passwords: at least 10 characters (FlareHub accounts are admin accounts); 256 keeps hashing cheap. */
const NewPasswordSchema = z.string().min(10, 'Password must be at least 10 characters').max(256);

export const BootstrapOwnerSchema = z.object({
  email: z.string().trim().email(),
  password: NewPasswordSchema,
  displayName: z.string().trim().min(1).max(80).optional(),
});

/** First-run setup: the owner account, plus the setup token when `FLAREHUB_SETUP_TOKEN` is set. */
export const BootstrapRequestSchema = BootstrapOwnerSchema.extend({
  setupToken: z.string().max(512).optional(),
});

export const LoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(512),
  totpCode: formatted('totp').optional(),
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: NewPasswordSchema,
}).refine((body) => body.newPassword !== body.currentPassword, {
  path: ['newPassword'],
  message: 'The new password must differ from the current one',
  ...keyed('samePassword'),
});

export const CreateCredentialSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    authType: CfAuthTypeSchema,
    secret: z.string().trim().min(8).max(500),
    /** The account an account token belongs to; found by the server when left out. */
    accountIdHint: optionalFormatted('cfId'),
    emailHint: z.string().trim().email().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.authType === 'global_key' && !val.emailHint) {
      ctx.addIssue({
        code: 'custom',
        path: ['emailHint'],
        message: 'Global API Key requires Cloudflare account email',
        ...keyed('required'),
      });
    }
  });

export const UpdateCredentialSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    /** Replacement secret (token rotation). Verified with Cloudflare before it is stored. */
    secret: z.string().trim().min(8).max(500).optional(),
  })
  .refine((body) => body.name !== undefined || body.secret !== undefined, { message: 'Nothing to update', ...keyed('nothingToUpdate') });

/** A role granted at a scope: everywhere, in one Cloudflare account, or on one zone. */
export const RoleBindingSchema = z
  .object({
    roleId: z.string().min(1),
    scopeType: ScopeTypeSchema,
    scopeId: z.string().trim().nullable().optional(),
  })
  .refine((binding) => binding.scopeType === 'global' || Boolean(binding.scopeId), {
    path: ['scopeId'],
    message: 'Choose the account or zone this role applies to',
    ...keyed('scopeRequired'),
  });

export const CreateUserSchema = z.object({
  email: z.string().trim().email(),
  password: NewPasswordSchema,
  displayName: z.string().trim().min(1).max(80).optional(),
  bindings: z.array(RoleBindingSchema).min(1),
});

export const CreateRoleSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(240).optional(),
  capabilities: z.array(CapabilitySchema).min(1),
});

export const UpdateUserBindingsSchema = z.object({
  bindings: z.array(RoleBindingSchema).min(1),
});
export * from './zone-settings';
export * from './validation';
export * from './mcp';
export * from './dns';
export * from './core-api';
export * from './access-tokens';
export * from './lists';
export * from './snippets';
export * from './custom-errors';
export * from './rule-settings';
export * from './page-rules';
export * from './account-waf';
export * from './cache-performance';
export * from './observatory';
export * from './http-breakdown';
export * from './web-analytics';
export * from './audit';
export * from './turnstile';
export * from './email-sending';
export * from './worker-tail';
export * from './registrar';
export * from './alerts';
export * from './billing';
export * from './cf-audit';
export * from './members';
export * from './api-tokens';
export * from './queues';
export * from './worker-versions';
export * from './hyperdrive';
export * from './vectorize';
export * from './secrets-store';
export * from './r2';
export * from './pages-git';
export * from './storage-transfer';
export * from './ai-products';
export * from './worker-bindings';
export * from './load-balancing';
export * from './health-checks';
export * from './waiting-room';
export * from './spectrum';
export * from './zaraz';
export * from './custom-hostnames';
export * from './logpush';
export * from './images';
export * from './stream';
export * from './zero-trust';
export * from './access';
export * from './gateway';
export * from './rule-packs';
export * from './sso';
export * from './tweaks';
export * from './openapi';
export * from './security';
export * from './compute';
export * from './storage';
export * from './zones';
export * from './ssl';
export * from './analytics';
export * from './dns-settings';
export * from './rulesets';
export * from './network';
