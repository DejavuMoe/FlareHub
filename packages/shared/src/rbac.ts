import { z } from 'zod';

/**
 * Granular RBAC capabilities defined in SPEC.md Section 5.1
 */
export const CAPABILITIES = [
  'asset:read',
  'dns:write',
  'cache:purge',
  'ssl:write',
  'rulesets:write',
  'tweaks:write',
  'platform:write',
  'zone:manage',
  'bulk:execute',
  'openapi:read',
  'openapi:execute_write',
  'mcp:token_manage',
  'approval:decide',
  'credential:manage',
  'system:admin',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export const CapabilitySchema = z.enum(CAPABILITIES);

/**
 * System-wide capabilities that only make sense globally: a binding scoped to an account or zone never
 * grants them (otherwise a zone-scoped Admin could manage users or credentials).
 */
export const GLOBAL_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'system:admin',
  'credential:manage',
]);

export const SCOPE_TYPES = ['global', 'account', 'zone'] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];
export const ScopeTypeSchema = z.enum(SCOPE_TYPES);

export const BUILTIN_ROLE_IDS = {
  OWNER: 'role_owner',
  ADMIN: 'role_admin',
  OPERATOR: 'role_operator',
  VIEWER: 'role_viewer',
} as const;

export const BUILTIN_ROLES: Array<{
  id: string;
  name: string;
  description: string;
  capabilities: Capability[];
}> = [
  {
    id: BUILTIN_ROLE_IDS.OWNER,
    name: 'Owner',
    description: 'Full unrestricted system ownership',
    capabilities: [...CAPABILITIES],
  },
  {
    id: BUILTIN_ROLE_IDS.ADMIN,
    name: 'Admin',
    description: 'Manage accounts, credentials, users, approvals, and all operations',
    capabilities: [...CAPABILITIES],
  },
  {
    id: BUILTIN_ROLE_IDS.OPERATOR,
    name: 'Operator',
    description: 'Read & operate DNS, cache, SSL, rulesets, tweaks, and scoped MCP tokens',
    capabilities: [
      'asset:read',
      'dns:write',
      'cache:purge',
      'ssl:write',
      'rulesets:write',
      'tweaks:write',
      'bulk:execute',
      'openapi:read',
      'mcp:token_manage',
    ],
  },
  {
    id: BUILTIN_ROLE_IDS.VIEWER,
    name: 'Viewer',
    description: 'Read-only access to assets, analytics, OpenAPI schema, and read-only MCP tokens',
    capabilities: ['asset:read', 'openapi:read', 'mcp:token_manage'],
  },
];
