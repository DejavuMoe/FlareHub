/** Every Simplified Chinese string, loaded as its own chunk. Each group has the same keys as its English one. */
import { zhCNBlueprints } from './blueprints';
import { zhCNCerts } from './certs';
import { zhCNCommon } from './common';
import { zhCNCompute } from './compute';
import { zhCNCustomErrors } from './custom-errors';
import { zhCNRuleSettings } from './rule-settings';
import { zhCNPageRules } from './page-rules';
import { zhCNAccountWaf } from './account-waf';
import { zhCNCachePerformance } from './cache-performance';
import { zhCNObservatory } from './observatory';
import { zhCNWebAnalytics } from './web-analytics';
import { zhCNTrafficApps } from './traffic-apps';
import { zhCNTurnstile } from './turnstile';
import { zhCNRulePacks } from './rule-packs';
import { zhCNAccessTokens } from './access-tokens';
import { zhCNSso } from './sso';
import { zhCNLoadBalancing } from './load-balancing';
import { zhCNCustomHostnames } from './custom-hostnames';
import { zhCNLogpush } from './logpush';
import { zhCNMedia } from './media';
import { zhCNZeroTrust } from './zero-trust';
import { zhCNAccess } from './access';
import { zhCNGateway } from './gateway';
import { zhCNWorkerVersions } from './worker-versions';
import { zhCNTransfer } from './transfer';
import { zhCNAiProducts } from './ai-products';
import { zhCNWorkerBindings } from './worker-bindings';
import { zhCNRegistrar } from './registrar';
import { zhCNAlerts } from './alerts';
import { zhCNBilling } from './billing';
import { zhCNCfAudit } from './cf-audit';
import { zhCNMembers } from './members';
import { zhCNApiTokens } from './api-tokens';
import { zhCNQueues } from './queues';
import { zhCNEmailSending } from './email-sending';
import { zhCNDevProducts } from './dev-products';
import { zhCNR2Ops } from './r2-ops';
import { zhCNHttpBreakdown } from './http-breakdown';
import { zhCNJobs } from './jobs';
import { zhCNDns } from './dns';
import { zhCNFirewall } from './firewall';
import { zhCNLists } from './lists';
import { zhCNRedirects } from './redirects';
import { zhCNNetwork } from './network';
import { zhCNRules } from './rules';
import { zhCNSecurity } from './security';
import { zhCNForm } from './form';
import { zhCNShield } from './shield';
import { zhCNSnippets } from './snippets';
import { zhCNStorage } from './storage';
import { zhCNUx } from './ux';
import { zhCNV1 } from './v1';
import { zhCNV2 } from './v2';
import { zhCNV3 } from './v3';
import { zhCNV4 } from './v4';

export default {
  ...zhCNCommon, ...zhCNV1, ...zhCNV2, ...zhCNV3, ...zhCNV4,
  ...zhCNBlueprints, ...zhCNCerts, ...zhCNDns, ...zhCNFirewall, ...zhCNLists, ...zhCNRedirects, ...zhCNCompute, ...zhCNCustomErrors, ...zhCNRuleSettings, ...zhCNPageRules, ...zhCNAccountWaf, ...zhCNCachePerformance, ...zhCNObservatory, ...zhCNWebAnalytics, ...zhCNApiTokens, ...zhCNMembers, ...zhCNBilling, ...zhCNTurnstile, ...zhCNZeroTrust, ...zhCNMedia, ...zhCNCustomHostnames, ...zhCNLogpush, ...zhCNLoadBalancing, ...zhCNTrafficApps, ...zhCNAiProducts, ...zhCNWorkerVersions, ...zhCNWorkerBindings, ...zhCNEmailSending, ...zhCNQueues, ...zhCNCfAudit, ...zhCNRegistrar, ...zhCNAlerts, ...zhCNR2Ops, ...zhCNDevProducts, ...zhCNHttpBreakdown, ...zhCNJobs, ...zhCNNetwork, ...zhCNRules, ...zhCNSecurity, ...zhCNShield, ...zhCNSnippets, ...zhCNForm, ...zhCNStorage, ...zhCNTransfer, ...zhCNUx, ...zhCNRulePacks, ...zhCNAccessTokens, ...zhCNSso,
  ...zhCNAccess,
  ...zhCNGateway,
};
