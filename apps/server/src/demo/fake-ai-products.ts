import { registerAiGatewayRoutes } from './fake-ai-gateway';
import { registerWorkersAiRoutes } from './fake-workers-ai';
import { registerWorkflowRoutes } from './fake-workflows';

/** Workflows, the Workers AI model catalogue and AI Gateway: the developer AI products of the fake Cloudflare. */
export function registerAiProductRoutes(): void {
  registerWorkflowRoutes();
  registerWorkersAiRoutes();
  registerAiGatewayRoutes();
}
