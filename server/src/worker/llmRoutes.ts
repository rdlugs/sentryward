import type { Config } from "../review/config/schema.ts";
import {
  fallbackTargets,
  missingKeys,
  modelChain,
  providerOf,
  targetKey,
  targetLabels,
  type ApiKeys,
  type Endpoint,
  type ModelTarget,
  type ProviderBaseUrls,
  type ProviderName,
} from "../review/llm/providers.ts";
import type { StoredLlmConnection, StoredLlmConnections } from "../services/llm.ts";

export interface LlmCredentials {
  keys: ApiKeys;
  connections: StoredLlmConnections;
  // Why a provider has no key in `keys` although the workspace saved one.
  keyErrors?: Partial<Record<ProviderName, string>>;
  // Each provider's key for the legacy endpoint fields: the server's, or the
  // connection named after the provider, never a sibling's (llmCredentialsFor).
  legacyKeys?: ApiKeys;
}

// Names come from config files, so a name such as "constructor" must not
// reach Object.prototype.
function connectionNamed(connections: StoredLlmConnections, name: string): StoredLlmConnection | undefined {
  return Object.hasOwn(connections, name) ? connections[name] : undefined;
}

// Where the calls of one connection go, with which keys. Each route gets its
// own Generate, privacy guard and capability ledger, so the same model on two
// connections is checked and recorded against the endpoint it really reaches.
export interface LlmRoute {
  // The connection's name; "" for settings saved with the legacy endpoint
  // fields, which send every model to one endpoint.
  key: string;
  // Empty on an endpoint route: languageModel() falls back to these when the
  // endpoint has no key, and another connection's or the server's key must
  // never leave for a host it was not saved for.
  keys: ApiKeys;
  endpoint: Endpoint | undefined;
  // Always empty: a route is one endpoint or official APIs, never another
  // connection's host (several connections of a provider can have their own).
  baseUrls: ProviderBaseUrls;
}

export function routeKey(target: ModelTarget): string {
  return target.connection ?? "";
}

// A target named for a warning: "model via connection" when it is not on the
// primary's connection, as the fallbacks are named.
export function targetLabel(target: ModelTarget, primary: ModelTarget): string {
  return targetLabels([primary, target])[1]!;
}

export interface ResolvedRoutes {
  routes: Map<string, LlmRoute>;
  // The configured fallbacks that can be called; the rest are named in warnings.
  fallbacks: ModelTarget[];
  // The `optional` targets passed that can be called; the rest are named in
  // warnings, as the fallbacks are.
  optional: ModelTarget[];
  warnings: string[];
}

// Every target a run of this config could call, whatever passes are on.
export function configuredTargets(llm: Config["llm"]): ModelTarget[] {
  return [
    ...modelChain(llm, "review"),
    ...modelChain(llm, "walkthrough"),
    ...modelChain(llm, "verify"),
    ...modelChain(llm, "specialist"),
  ];
}

// Where each target a job will call is reached, and with which keys. Throws
// before anything is posted when a target the job needs cannot be called;
// only the `required` targets throw, so a model for a pass that is off never
// fails the job. Fallbacks and `optional` targets that cannot be called are
// left out with a warning (`optionalLabel` names what it was for,
// `optionalInstead` what runs instead). Routes are built for every connection
// the config names that can be reached, so a guard can check every target a
// pass may be sent to.
export function resolveRoutes(
  config: Config,
  required: ModelTarget[],
  credentials: LlmCredentials,
  options: { optional?: ModelTarget[]; optionalLabel?: string; optionalInstead?: string } = {},
): ResolvedRoutes {
  const routes = new Map<string, LlmRoute>();
  const routeErrors = new Map<string, string>();
  const routeFor = (key: string): LlmRoute | string => {
    const known = routes.get(key) ?? routeErrors.get(key);
    if (known !== undefined) return known;
    const built = buildRoute(config, key, credentials);
    if (typeof built === "string") routeErrors.set(key, built);
    else routes.set(key, built);
    return built;
  };
  // Why a target cannot be called, or nothing when it can.
  const unusable = (target: ModelTarget): string | undefined => {
    const route = routeFor(routeKey(target));
    if (typeof route === "string") return route;
    const official = target.connection ? connectionNamed(credentials.connections, target.connection) : undefined;
    if (official && !official.baseUrl && providerOf(target.model) !== official.provider) {
      return `The ${target.connection} LLM connection uses its official API and cannot run model ${target.model}`;
    }
    if (missingKeys([target.model], route.keys, route.endpoint, route.baseUrls).length > 0) {
      return `No API key for ${providerOf(target.model)}: store one in settings or configure it on the server`;
    }
    return undefined;
  };

  for (const target of required) {
    const reason = unusable(target);
    if (reason) throw new Error(reason);
  }
  const warnings: string[] = [];
  const fallbackList = fallbackTargets(config.llm);
  const labels = targetLabels([{ model: config.llm.model, connection: config.llm.connection }, ...fallbackList]).slice(1);
  const fallbacks = fallbackList.filter((target, i) => {
    const reason = unusable(target);
    if (reason) warnings.push(`Fallback model ${labels[i]} skipped: ${lowerFirst(reason)}`);
    return !reason;
  });
  const primaryTarget = { model: config.llm.model, connection: config.llm.connection };
  const optional = (options.optional ?? []).filter((target) => {
    const reason = unusable(target);
    if (reason) {
      warnings.push(
        `${options.optionalLabel ?? "Model"} ${targetLabel(target, primaryTarget)} skipped: ${lowerFirst(reason)}${options.optionalInstead ? `; ${options.optionalInstead}` : ""}`,
      );
    }
    return !reason;
  });
  // The rest of the config's connections get routes too when they can, so
  // every target a pass may name has a guard; one that cannot be reached is
  // never called (its pass is off, or its target was dropped above).
  for (const target of configuredTargets(config.llm)) routeFor(routeKey(target));
  return { routes, fallbacks, optional, warnings };
}

// The reasons below are sentences for a failed job; as a skipped fallback's
// reason they continue one.
function lowerFirst(reason: string): string {
  if (reason.startsWith("No API key for ")) return "no API key for its provider";
  const sentence = reason.charAt(0).toLowerCase() + reason.slice(1);
  return sentence.replace(/ cannot run model \S+$/, " cannot run it");
}

function buildRoute(config: Config, key: string, credentials: LlmCredentials): LlmRoute | string {
  const { keys, connections, keyErrors } = credentials;
  if (key) {
    const selected = connectionNamed(connections, key);
    if (!selected) return `The selected ${key} LLM connection no longer exists: configure it in settings`;
    if (selected.error) return selected.error;
    if (selected.baseUrl) {
      return { key, keys: {}, endpoint: { baseUrl: selected.baseUrl, apiKey: selected.apiKey }, baseUrls: {} };
    }
    // Official API: this connection's key for its provider, so two
    // connections of one provider bill to their own keys.
    const provider = selected.provider;
    return { key, keys: { ...keys, [provider]: selected.apiKey ?? keys[provider] }, endpoint: undefined, baseUrls: {} };
  }
  const { baseUrl, endpointKey } = config.llm;
  if (baseUrl) {
    // Compatibility for settings saved before connections were referenced live.
    // The key is the one those settings always meant (the server's or the
    // connection named after the provider), so deleting that connection fails
    // the review rather than billing a sibling's key.
    const legacyKeys = credentials.legacyKeys ?? keys;
    const keyError = endpointKey ? keyErrors?.[endpointKey] : undefined;
    if (keyError) return keyError;
    if (endpointKey && !legacyKeys[endpointKey]) {
      return `No API key for ${endpointKey}: store one in settings or configure it on the server`;
    }
    return {
      key,
      keys: {},
      endpoint: { baseUrl, apiKey: endpointKey ? legacyKeys[endpointKey] : undefined },
      baseUrls: {},
    };
  }
  return "No LLM connection selected: choose one in Configuration > LLM Config";
}

// Targets deduplicated in order, as a pass would try them.
export function uniqueTargets(targets: ModelTarget[]): ModelTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = targetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
