import type { AgenticRequest, AgenticResponse, GenerateAgentic } from "../review/llm/agentic.ts";
import type { Config } from "../review/config/schema.ts";
import {
  fallbackEntry,
  modelChain,
  type Generate,
  type GenerateRequest,
  type ModelTarget,
} from "../review/llm/providers.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { auditedGenerate, type AuditContext } from "../services/llmAudit.ts";
import { guardModels, type EffectivePolicy, type ModelGuard, type PolicyViolation } from "../services/privacyPolicy.ts";
import { resolveRoutes, routeKey, type LlmCredentials, type LlmRoute } from "./llmRoutes.ts";


export interface RouteGuards {
  // One guard per route, each checked against the endpoint that route reaches.
  byRoute: Map<string, ModelGuard>;
  rejected(target: ModelTarget): PolicyViolation | undefined;
}

// The privacy policy checked once per route for the targets sent there. A
// target on a route that was never built is not checked, and the router
// refuses to send it anywhere.
export async function guardRoutes(
  policy: EffectivePolicy,
  targets: ModelTarget[],
  routes: Map<string, LlmRoute>,
  resolve?: Resolve,
): Promise<RouteGuards> {
  const byRoute = new Map<string, ModelGuard>();
  for (const route of routes.values()) {
    const models = targets.filter((target) => routeKey(target) === route.key).map((target) => target.model);
    byRoute.set(route.key, await guardModels(policy, models, route.endpoint, route.baseUrls, resolve));
  }
  return {
    byRoute,
    rejected: (target) => byRoute.get(routeKey(target))?.rejected.get(target.model),
  };
}

// The route a request goes to: its own connection, or the primary one when it
// names none. Unknown routes fail closed, like an unchecked model does.
function pick<G>(byRoute: Map<string, G>, primary: string, request: GenerateRequest<unknown>): G {
  const key = request.connection === undefined ? primary : (request.connection ?? "");
  const routed = byRoute.get(key);
  if (!routed) throw new Error(`No LLM connection ${key ? `"${key}" ` : ""}is set up for model ${request.model}`);
  return routed;
}

export function routedGenerate(byRoute: Map<string, Generate>, primary: string): Generate {
  return async (request) => pick(byRoute, primary, request)(request);
}

export function routedGenerateAgentic(byRoute: Map<string, GenerateAgentic>, primary: string): GenerateAgentic {
  return async <T>(request: AgenticRequest<T>): Promise<AgenticResponse<T>> =>
    pick(byRoute, primary, request as GenerateRequest<unknown>)(request);
}

// One call on the review chain (a thread answer, a rule suggestion, a
// remembered rule): its primary target must be callable and allowed, its
// fallbacks are kept when they are.
export type ReviewChainStack =
  | { blocked: PolicyViolation }
  | {
      // The config with only the fallbacks that can be called.
      config: Config;
      // Builds the audited, routed Generate; `make` builds one route's own
      // Generate (wrapped in an abort signal when the caller has one).
      generate: (make: (route: LlmRoute) => Generate, audit: AuditContext) => Generate;
    };

export async function reviewChainStack(
  config: Config,
  credentials: LlmCredentials,
  policy: EffectivePolicy,
  resolve?: Resolve,
): Promise<ReviewChainStack> {
  const primary = modelChain(config.llm, "review")[0]!;
  const { routes, fallbacks } = resolveRoutes(config, [primary], credentials);
  const guards = await guardRoutes(policy, [primary, ...fallbacks], routes, resolve);
  const refused = guards.rejected(primary);
  if (refused) return { blocked: refused };
  const allowed = fallbacks.filter((target) => !guards.rejected(target));
  return {
    config: {
      ...config,
      llm: { ...config.llm, fallbackModels: allowed.map((target) => fallbackEntry(target, config.llm.connection)) },
    },
    generate: (make, audit) => {
      const byRoute = new Map<string, Generate>();
      for (const route of routes.values()) {
        const guard = guards.byRoute.get(route.key)!;
        byRoute.set(route.key, auditedGenerate(make(route), guard.target, audit, guard));
      }
      return routedGenerate(byRoute, config.llm.connection ?? "");
    },
  };
}
