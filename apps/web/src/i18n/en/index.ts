/** Every English string, loaded as its own chunk. Later groups override earlier ones, as before the split. */
import { enBlueprints } from './blueprints';
import { enCerts } from './certs';
import { enCommon } from './common';
import { enCompute } from './compute';
import { enCustomErrors } from './custom-errors';
import { enRuleSettings } from './rule-settings';
import { enPageRules } from './page-rules';
import { enAccountWaf } from './account-waf';
import { enCachePerformance } from './cache-performance';
import { enObservatory } from './observatory';
import { enWebAnalytics } from './web-analytics';
import { enTrafficApps } from './traffic-apps';
import { enTurnstile } from './turnstile';
import { enRulePacks } from './rule-packs';
import { enAccessTokens } from './access-tokens';
import { enSso } from './sso';
import { enLoadBalancing } from './load-balancing';
import { enCustomHostnames } from './custom-hostnames';
import { enLogpush } from './logpush';
import { enMedia } from './media';
import { enZeroTrust } from './zero-trust';
import { enAccess } from './access';
import { enGateway } from './gateway';
import { enWorkerVersions } from './worker-versions';
import { enTransfer } from './transfer';
import { enAiProducts } from './ai-products';
import { enWorkerBindings } from './worker-bindings';
import { enRegistrar } from './registrar';
import { enAlerts } from './alerts';
import { enBilling } from './billing';
import { enCfAudit } from './cf-audit';
import { enMembers } from './members';
import { enApiTokens } from './api-tokens';
import { enQueues } from './queues';
import { enEmailSending } from './email-sending';
import { enDevProducts } from './dev-products';
import { enR2Ops } from './r2-ops';
import { enHttpBreakdown } from './http-breakdown';
import { enJobs } from './jobs';
import { enDns } from './dns';
import { enFirewall } from './firewall';
import { enLists } from './lists';
import { enRedirects } from './redirects';
import { enNetwork } from './network';
import { enRules } from './rules';
import { enSecurity } from './security';
import { enForm } from './form';
import { enShield } from './shield';
import { enSnippets } from './snippets';
import { enStorage } from './storage';
import { enUx } from './ux';
import { enV1 } from './v1';
import { enV2 } from './v2';
import { enV3 } from './v3';
import { enV4 } from './v4';

export default {
  ...enCommon, ...enV1, ...enV2, ...enV3, ...enV4,
  ...enBlueprints, ...enCerts, ...enDns, ...enFirewall, ...enLists, ...enRedirects, ...enCompute, ...enCustomErrors, ...enRuleSettings, ...enPageRules, ...enAccountWaf, ...enCachePerformance, ...enObservatory, ...enWebAnalytics, ...enApiTokens, ...enMembers, ...enBilling, ...enTurnstile, ...enZeroTrust, ...enMedia, ...enCustomHostnames, ...enLogpush, ...enLoadBalancing, ...enTrafficApps, ...enAiProducts, ...enWorkerVersions, ...enWorkerBindings, ...enEmailSending, ...enQueues, ...enCfAudit, ...enRegistrar, ...enAlerts, ...enR2Ops, ...enDevProducts, ...enHttpBreakdown, ...enJobs, ...enNetwork, ...enRules, ...enSecurity, ...enShield, ...enSnippets, ...enForm, ...enStorage, ...enTransfer, ...enUx, ...enRulePacks, ...enAccessTokens, ...enSso,
  ...enAccess,
  ...enGateway,
};
