import { BUILTIN_ROLE_IDS, type Capability } from '@flarehub/shared';

/** i18n key for each capability's human label (shared by RBAC roles and MCP token grants). */
export const CAPABILITY_LABEL_KEYS: Record<Capability, string> = {
  'asset:read': 'capAsset', 'dns:write': 'capDns', 'cache:purge': 'capCache',
  'ssl:write': 'capSsl', 'rulesets:write': 'capRules', 'tweaks:write': 'capTweaks', 'platform:write': 'capPlatform',
  'zone:manage': 'capZoneManage', 'bulk:execute': 'capBulk', 'openapi:read': 'capOpenapi',
  'openapi:execute_write': 'capOpenapiWrite', 'mcp:token_manage': 'capMcp', 'approval:decide': 'capApproval',
  'credential:manage': 'capCredentials', 'system:admin': 'capSystem',
};

/** i18n key for each built-in role's name; custom roles show the name they were given. */
export const ROLE_LABEL_KEYS: Record<string, string> = {
  [BUILTIN_ROLE_IDS.OWNER]: 'owner',
  [BUILTIN_ROLE_IDS.ADMIN]: 'administrator',
  [BUILTIN_ROLE_IDS.OPERATOR]: 'operator',
  [BUILTIN_ROLE_IDS.VIEWER]: 'viewer',
};
