import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../src/review/config/schema.ts";
import { languageModel, modelChain, type GenerateRequest, type GenerateResponse } from "../src/review/llm/providers.ts";
import { resolveRoutes, type LlmCredentials } from "../src/worker/llmRoutes.ts";
import { routedGenerate } from "../src/worker/llmStack.ts";

function withLlm(llm: Partial<Config["llm"]>): Config {
  return { ...DEFAULT_CONFIG, llm: { ...DEFAULT_CONFIG.llm, ...llm } };
}

const credentials: LlmCredentials = {
  keys: { anthropic: "env-anthropic" },
  connections: {
    anthropic: { provider: "anthropic", apiKey: "sk-ant" },
    "anthropic-team": { provider: "anthropic", apiKey: "sk-ant-team" },
    proxy: { provider: "openai", apiKey: "proxy-key", baseUrl: "http://proxy.test/v1" },
    "proxy-b": { provider: "openai", baseUrl: "http://proxy-b.test/v1" },
    broken: { provider: "openai", error: "The stored broken API key can't be decrypted; re-enter it in Settings > API keys" },
  },
};

const primaryOf = (config: Config) => [modelChain(config.llm, "review")[0]!];

describe("resolveRoutes", () => {
  it("gives each connection its own endpoint and key", () => {
    const config = withLlm({
      model: "openai/gpt-5",
      connection: "proxy",
      fallbackModels: [{ model: "anthropic/claude-sonnet-5-5", connection: "anthropic-team" }],
    });
    const { routes, fallbacks, warnings } = resolveRoutes(config, primaryOf(config), credentials);

    expect(routes.get("proxy")).toEqual({
      key: "proxy",
      keys: {},
      endpoint: { baseUrl: "http://proxy.test/v1", apiKey: "proxy-key" },
      baseUrls: {},
    });
    // An official connection sends its own key, not the provider's default one.
    expect(routes.get("anthropic-team")).toMatchObject({ endpoint: undefined, baseUrls: {} });
    expect(routes.get("anthropic-team")!.keys.anthropic).toBe("sk-ant-team");
    expect(fallbacks).toEqual([{ model: "anthropic/claude-sonnet-5-5", connection: "anthropic-team" }]);
    expect(warnings).toEqual([]);
  });

  it("lets two connections of one provider reach different hosts", () => {
    const config = withLlm({
      model: "openai/gpt-5",
      connection: "proxy",
      fallbackModels: [{ model: "openai/gpt-5", connection: "proxy-b" }],
    });
    const { routes } = resolveRoutes(config, primaryOf(config), credentials);

    expect(routes.get("proxy")!.endpoint!.baseUrl).toBe("http://proxy.test/v1");
    expect(routes.get("proxy-b")!.endpoint).toEqual({ baseUrl: "http://proxy-b.test/v1", apiKey: undefined });
  });

  it("fails a required model whose connection is missing, unreadable or the wrong official API", () => {
    const fail = (llm: Partial<Config["llm"]>) => () => {
      const config = withLlm(llm);
      resolveRoutes(config, primaryOf(config), credentials);
    };
    expect(fail({ connection: "gone" })).toThrow("The selected gone LLM connection no longer exists");
    // A name on Object.prototype is not a connection either.
    expect(fail({ connection: "constructor" })).toThrow("The selected constructor LLM connection no longer exists");
    expect(fail({ model: "openai/gpt-5", connection: "broken" })).toThrow("The stored broken API key can't be decrypted");
    expect(fail({ model: "openai/gpt-5", connection: "anthropic-team" })).toThrow(
      "The anthropic-team LLM connection uses its official API and cannot run model openai/gpt-5",
    );
    expect(fail({})).toThrow("No LLM connection selected");
  });

  it("skips a fallback it cannot call, naming its connection when the chain spans several", () => {
    const config = withLlm({
      connection: "anthropic",
      fallbackModels: [
        { model: "openai/gpt-5", connection: "gone" },
        { model: "openai/gpt-5", connection: "broken" },
        "anthropic/claude-haiku-5-5",
      ],
    });
    const { fallbacks, warnings } = resolveRoutes(config, primaryOf(config), credentials);

    expect(fallbacks).toEqual([{ model: "anthropic/claude-haiku-5-5", connection: "anthropic" }]);
    expect(warnings).toEqual([
      "Fallback model openai/gpt-5 via gone skipped: the selected gone LLM connection no longer exists: configure it in settings",
      "Fallback model openai/gpt-5 via broken skipped: the stored broken API key can't be decrypted; re-enter it in Settings > API keys",
    ]);
  });

  it("checks only the models a run needs, so a purpose connection that is gone fails nothing while its pass is off", () => {
    const config = withLlm({ connection: "anthropic", verifyConnection: "gone" });
    const { routes } = resolveRoutes(config, primaryOf(config), credentials);

    expect([...routes.keys()]).toEqual(["anthropic"]);
    expect(() => resolveRoutes(config, [modelChain(config.llm, "verify")[0]!], credentials)).toThrow(
      "The selected gone LLM connection no longer exists",
    );
  });

  it("names an optional target's connection when only the connection is the problem", () => {
    const config = withLlm({ connection: "anthropic" });
    const { optional, warnings } = resolveRoutes(config, primaryOf(config), credentials, {
      optional: [{ model: "anthropic/claude-sonnet-5-5", connection: "gone" }],
      optionalLabel: "Specialist model",
    });

    expect(optional).toEqual([]);
    expect(warnings).toEqual([
      "Specialist model anthropic/claude-sonnet-5-5 via gone skipped: the selected gone LLM connection no longer exists: configure it in settings",
    ]);
  });

  it("keeps the legacy single endpoint for settings saved before connections", () => {
    const config = withLlm({ baseUrl: "http://llm.internal/v1", endpointKey: "anthropic" });
    const { routes } = resolveRoutes(config, primaryOf(config), credentials);

    expect(routes.get("")).toEqual({
      key: "",
      keys: {},
      endpoint: { baseUrl: "http://llm.internal/v1", apiKey: "env-anthropic" },
      baseUrls: {},
    });
  });

  it("never sends another key to a connection's host that has none of its own", () => {
    // A keyless LAN host picked for an Anthropic model, as a repo file may do.
    const config = withLlm({
      model: "anthropic/claude-sonnet-5-5",
      connection: "anthropic",
      walkthroughModel: "anthropic/claude-sonnet-5-5",
      walkthroughConnection: "proxy-b",
    });
    const { routes } = resolveRoutes(config, primaryOf(config), credentials);
    const route = routes.get("proxy-b")!;

    expect(route.keys).toEqual({});
    // The header the SDK would send to proxy-b's host.
    const resolved = languageModel("anthropic/claude-sonnet-5-5", route.keys, route.endpoint, route.baseUrls);
    const headers = (resolved.model as unknown as { config: { headers: () => Record<string, string> } }).config.headers();
    expect(headers["x-api-key"]).toBe("unused");
  });

  it("uses only the legacy key for the legacy endpoint, not a sibling connection's", () => {
    const config = withLlm({ baseUrl: "http://llm.internal/v1", endpointKey: "openai" });
    // Only openai-backup holds an OpenAI key: the openai connection was deleted.
    const sibling: LlmCredentials = {
      keys: { openai: "sk-backup" },
      legacyKeys: {},
      connections: { "openai-backup": { provider: "openai", apiKey: "sk-backup" } },
    };
    expect(() => resolveRoutes(config, primaryOf(config), sibling)).toThrow("No API key for openai");

    const own = { ...sibling, legacyKeys: { openai: "sk-own" } };
    expect(resolveRoutes(config, primaryOf(config), own).routes.get("")!.endpoint).toEqual({
      baseUrl: "http://llm.internal/v1",
      apiKey: "sk-own",
    });
  });

  it("fails the legacy endpoint with the decrypt error when its provider's own connection can't be read", () => {
    const config = withLlm({ baseUrl: "http://llm.internal/v1", endpointKey: "openai" });
    const error = "The stored openai API key can't be decrypted; re-enter it in Settings > API keys";
    expect(() => resolveRoutes(config, primaryOf(config), { ...credentials, keyErrors: { openai: error } })).toThrow(
      error,
    );
  });
});

describe("routedGenerate", () => {
  const answer = (label: string) =>
    (async (request: GenerateRequest<unknown>) =>
      ({ object: label, model: request.model, inputTokens: 0, outputTokens: 0, latencyMs: 0 }) as GenerateResponse<unknown>) as never;

  it("sends each call to its own connection, and calls that name none to the primary one", async () => {
    const generate = routedGenerate(new Map([["proxy", answer("proxy")], ["anthropic", answer("anthropic")]]), "proxy");
    const request = { model: "openai/gpt-5" } as GenerateRequest<unknown>;

    expect((await generate(request)).object).toBe("proxy");
    expect((await generate({ ...request, connection: "anthropic" })).object).toBe("anthropic");
    await expect(generate({ ...request, connection: "gone" })).rejects.toThrow(
      'No LLM connection "gone" is set up for model openai/gpt-5',
    );
  });
});
