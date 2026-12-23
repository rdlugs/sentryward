import type { AgenticRequest, AgenticResponse, GenerateAgentic } from "../review/llm/agentic.ts";
import type { Config } from "../review/config/schema.ts";
import type { LlmUsage } from "../review/core/models.ts";
import {
  callUsage,
  failedUsage,
  fallbackEntry,
  modelChain,
  spentBy,
  type Generate,
  type GenerateRequest,
  type GenerateResponse,
  type ModelTarget,
} from "../review/llm/providers.ts";
import type { Resolve } from "../lib/hostSafety.ts";
import { auditedGenerate, type AuditContext } from "../services/llmAudit.ts";
import { guardModels, type EffectivePolicy, type ModelGuard, type PolicyViolation } from "../services/privacyPolicy.ts";
import { resolveRoutes, routeKey, type LlmCredentials, type LlmRoute } from "./llmRoutes.ts";


export interface RouteGuards {
  // One guard per route, each checked against the endpoint that route reaches.
  // A route whose host is not allowed has none, and nothing is sent to it.
  byRoute: Map<string, ModelGuard>;
  rejected(target: ModelTarget): PolicyViolation | undefined;
  // Why a target that is not required is left out: the policy refuses it, or
  // its route's host is not allowed.
  skipReason(target: ModelTarget): string | undefined;
}

// The privacy policy checked once per route for the targets sent there. A
// target on a route that was never built is not checked, and the router
// refuses to send it anywhere. A host that is not allowed fails the run only
// when a `required` target goes there: a fallback, or a pass that is off,
// should not fail every review because its host moved.
export async function guardRoutes(
  policy: EffectivePolicy,
  targets: ModelTarget[],
  routes: Map<string, LlmRoute>,
  required: ModelTarget[],
  resolve?: Resolve,
): Promise<RouteGuards> {
  const byRoute = new Map<string, ModelGuard>();
  const unsafe = new Map<string, string>();
  for (const route of routes.values()) {
    const models = targets.filter((target) => routeKey(target) === route.key).map((target) => target.model);
    try {
      byRoute.set(route.key, await guardModels(policy, models, route.endpoint, route.baseUrls, resolve));
    } catch (error) {
      if (required.some((target) => routeKey(target) === route.key)) throw error;
      unsafe.set(route.key, error instanceof Error ? error.message : String(error));
    }
  }
  const rejected = (target: ModelTarget) => byRoute.get(routeKey(target))?.rejected.get(target.model);
  return {
    byRoute,
    rejected,
    skipReason: (target) => rejected(target)?.message ?? unsafe.get(routeKey(target)),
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

// Adds what every call through the result spent to `spent`, so a run cancelled
// part-way still knows its cost. Counted per call rather than read off the
// review's result: a fallback chain or a pass stopped by the cancel throws away
// what its earlier attempts spent. The purpose is not told apart, since only
// the per-model digest is kept (render/json.ts usageDigest).
export function meteredGenerate(generate: Generate, spent: LlmUsage[]): Generate {
  return (request) => metered(generate(request), spent);
}

export function meteredGenerateAgentic(generate: GenerateAgentic, spent: LlmUsage[]): GenerateAgentic {
  return (request) => metered(generate(request), spent);
}

async function metered<R extends GenerateResponse<unknown>>(call: Promise<R>, spent: LlmUsage[]): Promise<R> {
  try {
    const response = await call;
    spent.push(...failedUsage(response.failedAttempts ?? [], "review"), {
      purpose: "review",
      model: response.model,
      ...callUsage(response),
      latencyMs: response.latencyMs,
    });
    return response;
  } catch (err) {
    spent.push(...failedUsage(spentBy(err), "review"));
    throw err;
  }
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
  const guards = await guardRoutes(policy, [primary, ...fallbacks], routes, [primary], resolve);
  const refused = guards.rejected(primary);
  if (refused) return { blocked: refused };
  const allowed = fallbacks.filter((target) => !guards.skipReason(target));
  return {
    config: {
      ...config,
      llm: { ...config.llm, fallbackModels: allowed.map((target) => fallbackEntry(target, config.llm.connection)) },
    },
    generate: (make, audit) => {
      const byRoute = new Map<string, Generate>();
      for (const route of routes.values()) {
        // An unguarded route's targets were left out above.
        const guard = guards.byRoute.get(route.key);
        if (!guard) continue;
        byRoute.set(route.key, auditedGenerate(make(route), guard.target, audit, guard));
      }
      return routedGenerate(byRoute, config.llm.connection ?? "");
    },
  };
}
