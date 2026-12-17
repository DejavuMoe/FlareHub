import { registerApiTokenRoutes } from './fake-api-tokens';
import { registerClientSecurityRoutes } from './fake-client-security';
import { registerComputeRoutes } from './fake-compute';
import { registerFirewallToolRoutes } from './fake-firewall-tools';
import { registerZoneProtectionRoutes } from './fake-zone-protection';
import { registerNetworkRoutes } from './fake-network';
import { registerStorageRoutes } from './fake-storage';
import { registerStorageTransferRoutes } from './fake-storage-transfer';
import { registerObservatoryRoutes } from './fake-observatory';
import { registerWebAnalyticsRoutes } from './fake-web-analytics';
import { registerTurnstileRoutes } from './fake-turnstile';
import { registerZeroTrustRoutes } from './fake-zero-trust';
import { registerAccessRoutes } from './fake-access';
import { registerGatewayRoutes } from './fake-gateway';
import { registerAiProductRoutes } from './fake-ai-products';
import { registerLoadBalancingRoutes } from './fake-load-balancing';
import { registerCustomHostnameRoutes } from './fake-custom-hostnames';
import { registerLogpushRoutes } from './fake-logpush';
import { registerRegistrarRoutes } from './fake-registrar';
import { registerAlertRoutes } from './fake-alerts';
import { registerBillingRoutes } from './fake-billing';
import { registerAuditLogRoutes } from './fake-audit-logs';
import { registerMemberRoutes } from './fake-members';
import { registerQueueRoutes } from './fake-queues';
import { registerEmailSendingRoutes } from './fake-email-sending';
import { registerHyperdriveRoutes } from './fake-hyperdrive';
import { registerVectorizeRoutes } from './fake-vectorize';
import { registerSecretsStoreRoutes } from './fake-secrets-store';
import { registerR2ExtrasRoutes } from './fake-r2-extras';
import { registerZoneRoutes } from './fake-zone';
import { registerWorkerVersionRoutes } from './fake-worker-versions';
import { registerDurableObjectRoutes } from './fake-durable-objects';
import { registerSpectrumRoutes } from './fake-spectrum';
import { registerWaitingRoomRoutes } from './fake-waiting-room';
import { registerZarazRoutes } from './fake-zaraz';
import { registerImagesRoutes } from './fake-images';
import { registerStreamRoutes } from './fake-stream';

let registered = false;

/**
 * Registers every route of the fake Cloudflare API, once. Kept apart from `installFakeCloudflare` so a test can list
 * the routes (see `registeredRoutes`) without installing the fake on the server's transports.
 */
export function registerFakeRoutes(): void {
  if (registered) return;
  registered = true;
  registerZoneRoutes();
  registerObservatoryRoutes();
  registerWebAnalyticsRoutes();
  registerTurnstileRoutes();
  registerZeroTrustRoutes();
  registerAccessRoutes();
  registerGatewayRoutes();
  registerAiProductRoutes();
  registerLoadBalancingRoutes();
  registerCustomHostnameRoutes();
  registerLogpushRoutes();
  registerRegistrarRoutes();
  registerAlertRoutes();
  registerBillingRoutes();
  registerAuditLogRoutes();
  registerMemberRoutes();
  registerQueueRoutes();
  registerEmailSendingRoutes();
  registerHyperdriveRoutes();
  registerVectorizeRoutes();
  registerSecretsStoreRoutes();
  registerImagesRoutes();
  registerStreamRoutes();
  registerFirewallToolRoutes();
  registerZoneProtectionRoutes();
  registerClientSecurityRoutes();
  registerComputeRoutes();
  registerWorkerVersionRoutes();
  registerDurableObjectRoutes();
  registerStorageRoutes();
  registerR2ExtrasRoutes();
  registerStorageTransferRoutes();
  registerNetworkRoutes();
  registerApiTokenRoutes();
  registerWaitingRoomRoutes();
  registerSpectrumRoutes();
  registerZarazRoutes();
}
