import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { memoryLedger } from "../src/review/llm/capabilities.ts";
import { DEFAULT_CONFIG } from "../src/review/config/schema.ts";
import { abortableGenerate, callUsage, createGenerate, isAbort, missingKeys, modelChain, spentBy, targetLabels } from "../src/review/llm/providers.ts";
import { fetchStub } from "./helpers/fetchStub.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const request = (model: string) => ({
  model,
  system: "s",
  prompt: "p",
  schema: z.object({ ok: z.boolean() }),
  schemaName: "result",
  temperature: 0,
  maxOutputTokens: 100,
});

// An OpenAI streaming (SSE) body: the engine now streams the proxied path, so
// the stub must speak `text/event-stream`. Each chunk is JSON-stringified onto
// one `data:` line, so prose/fence payloads with newlines never break framing.
const chatCompletionChunk = (extra: Record<string, unknown>) =>
  JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 0,
    model: "cx/gpt-5.6-sol(medium)",
    ...extra,
  });

const sse = (content: string, finishReason = "stop", completionTokens = 3) =>
  [
    `data: ${chatCompletionChunk({
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    })}`,
    `data: ${chatCompletionChunk({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}`,
    `data: ${chatCompletionChunk({
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: completionTokens, total_tokens: 12 + completionTokens },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");

const streamRoute = (url: RegExp, content: string, finishReason = "stop", completionTokens = 3) => ({
  method: "POST",
  url,
  body: sse(content, finishReason, completionTokens),
  headers: { "content-type": "text/event-stream" },
});

describe("createGenerate with an endpoint", () => {
  it("retries an empty length-limited verification reply once at the configured ceiling", async () => {
    const { fetch, calls } = fetchStub([
      { ...streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, "", "length", 1000), times: 1 },
      streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, '{"ok":true}', "stop", 4),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    const response = await generate({
      ...request("openai/cx/gpt-5.6-sol(medium)"),
      maxOutputTokens: 1000,
      maxOutputTokensOnLength: 8000,
    });

    expect(response.object).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0]!.body!).max_tokens).toBe(1000);
    expect(JSON.parse(calls[1]!.body!).max_tokens).toBe(8000);
    expect(response.failedAttempts).toHaveLength(1);
    expect(response.failedAttempts?.[0]?.outputTokens).toBe(1000);
  });

  it("keeps what the first reply cost when the retry at the ceiling is cancelled", async () => {
    const controller = new AbortController();
    const first = fetchStub([streamRoute(/chat\/completions$/, "", "length", 1000)]).fetch;
    let calls = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (++calls === 1) return first(url, init);
      setTimeout(() => controller.abort(new DOMException("Review cancelled", "AbortError")), 5);
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    });

    const generate = abortableGenerate(createGenerate({}, { baseUrl: "http://router.test/v1" }), controller.signal);
    const error = await generate({ ...request("openai/gpt-x"), maxOutputTokensOnLength: 8000 }).catch((err: unknown) => err);

    expect(calls).toBe(2);
    expect(isAbort(error)).toBe(true);
    expect(spentBy(error)).toMatchObject([{ inputTokens: 12, outputTokens: 1000 }]);
  });

  it("does not retry an empty reply that stopped normally", async () => {
    const { fetch, calls } = fetchStub([
      streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, "", "stop", 0),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    await expect(
      generate({ ...request("openai/cx/gpt-5.6-sol(medium)"), maxOutputTokensOnLength: 8000 }),
    ).rejects.toThrow("No object generated");
    expect(calls).toHaveLength(1);
  });

  it("does not retry a length-limited reply when the ceiling is no higher than the cap", async () => {
    const { fetch, calls } = fetchStub([
      streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, "", "length", 1000),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    await expect(
      generate({ ...request("openai/cx/gpt-5.6-sol(medium)"), maxOutputTokens: 1000, maxOutputTokensOnLength: 1000 }),
    ).rejects.toThrow("No object generated");
    expect(calls).toHaveLength(1);
  });

  it("retries a length-limited reply after the endpoint refused thinking options", async () => {
    const url = /^http:\/\/router\.test\/v1\/chat\/completions$/;
    const { fetch, calls } = fetchStub([
      { method: "POST", url, status: 400, body: { error: { message: "Unrecognized request argument: reasoning_effort" } }, times: 1 },
      { ...streamRoute(url, "", "length", 1000), times: 1 },
      streamRoute(url, '{"ok":true}', "stop", 4),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    const response = await generate({
      ...request("openai/gpt-x"),
      thinking: "high",
      maxOutputTokens: 1000,
      maxOutputTokensOnLength: 8000,
    });

    expect(response.object).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[0]!.body!).reasoning_effort).toBeDefined();
    expect(JSON.parse(calls[1]!.body!).reasoning_effort).toBeUndefined();
    expect(JSON.parse(calls[1]!.body!).max_tokens).toBe(1000);
    expect(JSON.parse(calls[2]!.body!).max_tokens).toBe(8000);
    // The refused call and the empty one were both attempted before the answer.
    expect(response.failedAttempts).toHaveLength(2);
    expect(response.failedAttempts?.[1]?.outputTokens).toBe(1000);
  });

  it("does not treat a refused ceiling retry as a refusal of thinking options", async () => {
    const url = /^http:\/\/router\.test\/v1\/chat\/completions$/;
    const { fetch, calls } = fetchStub([
      { ...streamRoute(url, "", "length", 1000), times: 1 },
      { method: "POST", url, status: 400, body: { error: { message: "max_tokens exceeds the limit including the reasoning budget" } } },
    ]);
    vi.stubGlobal("fetch", fetch);
    const { ledger, observations } = memoryLedger();

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" }, {}, { ledger });
    await expect(
      generate({ ...request("openai/gpt-x"), thinking: "high", maxOutputTokens: 1000, maxOutputTokensOnLength: 8000 }),
    ).rejects.toThrow();

    // The first call took the options, so the 400 on the larger one says
    // nothing about thinking and must not be remembered as if it did.
    expect(calls).toHaveLength(2);
    expect(observations.filter((o) => o.capabilities.thinking === "none")).toEqual([]);
  });

  it("sends OpenAI models to its chat completions with the chosen key and the router id", async () => {
    const { fetch, calls } = fetchStub([
      streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, '{"ok":true}'),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate(
      { openai: "sk-real" },
      { baseUrl: "http://router.test/v1", apiKey: "router-key" },
      { openai: "http://credential-host.test/v1" },
    );
    const response = await generate(request("openai/cx/gpt-5.6-sol(medium)"));

    expect(response.object).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe("Bearer router-key");
    expect(JSON.parse(calls[0]!.body!).model).toBe("cx/gpt-5.6-sol(medium)");
  });

  it("sends Anthropic models to the same endpoint in their own format", async () => {
    const { fetch, calls } = fetchStub([{ method: "POST", url: /^http:\/\/router\.test\/v1\/messages$/, status: 400 }]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    await expect(generate({ ...request("anthropic/claude-sonnet-5-5") })).rejects.toThrow();

    expect(calls[0]!.url).toBe("http://router.test/v1/messages");
  });

  it("marks the shared prefix for Anthropic's cache and sends the suffix after it", async () => {
    const { fetch, calls } = fetchStub([{ method: "POST", url: /^http:\/\/router\.test\/v1\/messages$/, status: 400 }]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    await expect(
      generate({ ...request("anthropic/claude-sonnet-5-5"), promptSuffix: "lens", cachePrefix: true }),
    ).rejects.toThrow();

    const body = JSON.parse(calls[0]!.body!);
    expect(body.system).toEqual([expect.objectContaining({ cache_control: { type: "ephemeral" } })]);
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "p", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\n\nlens" },
    ]);
  });

  it("leaves the cache unmarked when no other call reuses the prefix", async () => {
    const { fetch, calls } = fetchStub([{ method: "POST", url: /^http:\/\/router\.test\/v1\/messages$/, status: 400 }]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, { baseUrl: "http://router.test/v1" });
    await expect(generate({ ...request("anthropic/claude-sonnet-5-5"), promptSuffix: "lens" })).rejects.toThrow();

    expect(calls[0]!.body!).not.toContain("cache_control");
    // Nothing to mark, so prompt and suffix go as one text.
    expect(JSON.parse(calls[0]!.body!).messages[0].content).toEqual([{ type: "text", text: "p\n\nlens" }]);
  });

  it("sends prompt and suffix as one string where no cache marker is read", async () => {
    const { fetch, calls } = fetchStub([
      streamRoute(/^http:\/\/ollama\.test\/v1\/chat\/completions$/, '{"ok":true}'),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, undefined, { ollama: "http://ollama.test/v1" });
    await generate({ ...request("ollama/qwen3"), promptSuffix: "lens", cachePrefix: true });

    const body = JSON.parse(calls[0]!.body!);
    expect(body.messages.find((m: { role: string }) => m.role === "user").content).toBe("p\n\nlens");
    expect(calls[0]!.body!).not.toContain("cache_control");
  });

  it("uses an Ollama credential host through chat completions without a key", async () => {
    const { fetch, calls } = fetchStub([
      streamRoute(/^http:\/\/ollama\.test\/v1\/chat\/completions$/, '{"ok":true}'),
    ]);
    vi.stubGlobal("fetch", fetch);

    const generate = createGenerate({}, undefined, { ollama: "http://ollama.test/v1" });
    const response = await generate(request("ollama/qwen3"));

    expect(response.object).toEqual({ ok: true });
    expect(calls[0]!.headers.authorization).toBe("Bearer unused");
    expect(JSON.parse(calls[0]!.body!).model).toBe("qwen3");
  });
});

// The reply 9router gave to a strict json_schema request: it dropped the schema.
const PROSE_REPLY =
  "Added a null check in `UserService.php` before accessing `$user->email`, preventing null-reference errors when no user is found.";

describe("OpenAI prompt cache key", () => {
  const url = /^http:\/\/router\.test\/v1\/chat\/completions$/;

  it("sends the key behind a proxy, next to the thinking options", async () => {
    const { fetch, calls } = fetchStub([streamRoute(url, '{"ok":true}')]);
    vi.stubGlobal("fetch", fetch);

    await createGenerate({}, { baseUrl: "http://router.test/v1" })({
      ...request("openai/cx/gpt-x"),
      cacheKey: "sw-abc",
      thinking: "high",
    });

    const body = JSON.parse(calls[0]!.body!);
    expect(body.prompt_cache_key).toBe("sw-abc");
    expect(body.reasoning_effort).toBeDefined();
  });

  it("sends the key to the official API", async () => {
    const { fetch, calls } = fetchStub([{ method: "POST", url: /^https:\/\/api\.openai\.com\/v1\/responses$/, status: 400 }]);
    vi.stubGlobal("fetch", fetch);

    await expect(createGenerate({ openai: "sk-real" })({ ...request("openai/gpt-5.5"), cacheKey: "sw-abc" })).rejects.toThrow();

    expect(JSON.parse(calls[0]!.body!).prompt_cache_key).toBe("sw-abc");
  });

  it("calls again without the key when a gateway refuses it", async () => {
    const { fetch, calls } = fetchStub([
      { method: "POST", url, status: 400, body: { error: { message: "Unrecognized request argument: prompt_cache_key" } }, times: 1 },
      streamRoute(url, '{"ok":true}'),
    ]);
    vi.stubGlobal("fetch", fetch);

    const response = await createGenerate({}, { baseUrl: "http://router.test/v1" })({
      ...request("openai/cx/gpt-x"),
      cacheKey: "sw-abc",
    });

    expect(response.object).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.body!).prompt_cache_key).toBeUndefined();
    expect(response.failedAttempts).toHaveLength(1);
  });

  it("is not sent to providers that do not read it", async () => {
    const { fetch, calls } = fetchStub([
      { method: "POST", url: /^http:\/\/router\.test\/v1\/messages$/, status: 400 },
      streamRoute(/^http:\/\/ollama\.test\/v1\/chat\/completions$/, '{"ok":true}'),
    ]);
    vi.stubGlobal("fetch", fetch);

    await expect(
      createGenerate({}, { baseUrl: "http://router.test/v1" })({ ...request("anthropic/claude-sonnet-5-5"), cacheKey: "sw-abc" }),
    ).rejects.toThrow();
    await createGenerate({}, undefined, { ollama: "http://ollama.test/v1" })({ ...request("ollama/qwen3"), cacheKey: "sw-abc" });

    expect(calls.every((call) => !call.body!.includes("sw-abc"))).toBe(true);
  });
});

describe("modelChain", () => {
  it("runs specialists on their own model, then the review model's fallbacks", () => {
    const llm = { ...DEFAULT_CONFIG.llm, connection: "anthropic", fallbackModels: ["openai/gpt-5"] };
    const on = (model: string, connection: string | null = "anthropic") => ({ model, connection });
    expect(modelChain(llm, "specialist")).toEqual([on(llm.model), on("openai/gpt-5")]);
    expect(modelChain({ ...llm, specialistModel: "anthropic/claude-haiku-5-5" }, "specialist")).toEqual([
      on("anthropic/claude-haiku-5-5"),
      on("openai/gpt-5"),
    ]);
    expect(modelChain({ ...llm, specialistModel: "anthropic/claude-haiku-5-5" }, "review")[0]).toEqual(on(llm.model));
  });

  it("runs each model on its own connection, defaulting to the primary one", () => {
    const llm = {
      ...DEFAULT_CONFIG.llm,
      model: "openai/gpt-5",
      connection: "proxy",
      verifyModel: "openai/o5",
      verifyConnection: "openai",
      walkthroughConnection: "cheap",
      fallbackModels: ["openai/gpt-5-mini", { model: "openai/gpt-5", connection: "openai" }],
    };
    expect(modelChain(llm, "review")).toEqual([
      { model: "openai/gpt-5", connection: "proxy" },
      { model: "openai/gpt-5-mini", connection: "proxy" },
      // The same model through another connection is what rides out an outage.
      { model: "openai/gpt-5", connection: "openai" },
    ]);
    expect(modelChain(llm, "verify")[0]).toEqual({ model: "openai/o5", connection: "openai" });
    // A purpose connection without a model of its own runs the primary model there.
    expect(modelChain(llm, "walkthrough")[0]).toEqual({ model: "openai/gpt-5", connection: "cheap" });
    expect(modelChain({ ...llm, fallbackModels: [{ model: "openai/gpt-5", connection: "proxy" }] }, "review")).toEqual([
      { model: "openai/gpt-5", connection: "proxy" },
    ]);
  });

  it("names each target's connection in errors only when a chain spans several", () => {
    expect(targetLabels([{ model: "a/x", connection: "p" }, { model: "a/y", connection: "p" }])).toEqual(["a/x", "a/y"]);
    expect(targetLabels([{ model: "a/x", connection: "p" }, { model: "a/x", connection: "q" }])).toEqual([
      "a/x via p",
      "a/x via q",
    ]);
  });
});

describe("createGenerate behind a proxy", () => {
  const router = () => createGenerate({}, { baseUrl: "http://router.test/v1", apiKey: "router-key" });
  const stubReply = (content: string) => {
    const stub = fetchStub([streamRoute(/^http:\/\/router\.test\/v1\/chat\/completions$/, content)]);
    vi.stubGlobal("fetch", stub.fetch);
    return stub;
  };

  it("describes the schema in the prompt instead of relying on response_format", async () => {
    const { calls } = stubReply('{"ok":true}');

    await router()(request("openai/cx/gpt-5.6-sol"));

    const body = JSON.parse(calls[0]!.body!);
    expect(body.response_format).toBeUndefined();
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("Respond with a single JSON object only");
    expect(body.messages[0].content).toContain('"ok":{"type":"boolean"}');
  });

  it("parses JSON wrapped in prose and a code fence", async () => {
    stubReply('Here is the result:\n```json\n{"ok": true}\n```\nDone.');

    const response = await router()(request("openai/cx/gpt-5.6-sol"));

    expect(response.object).toEqual({ ok: true });
    expect(response.inputTokens).toBe(12);
  });

  it("applies the request's repair before validating", async () => {
    stubReply('{"OK": "yes"}');

    const response = await router()({
      ...request("openai/cx/gpt-5.6-sol"),
      repair: (raw) => ({ ok: (raw as { OK: string }).OK === "yes" }),
    });

    expect(response.object).toEqual({ ok: true });
  });

  it("fails a prose reply with an excerpt of what came back", async () => {
    stubReply(PROSE_REPLY);

    await expect(router()(request("openai/cx/gpt-5.6-sol"))).rejects.toThrow(
      /No object generated: reply contained no JSON object\. Reply: Added a null check/,
    );
  });
});

describe("createGenerate against an official API", () => {
  it("keeps the provider's structured output", async () => {
    const { fetch, calls } = fetchStub([
      {
        method: "POST",
        url: /^https:\/\/api\.openai\.com\/v1\/responses$/,
        body: {
          id: "resp_1",
          created_at: 0,
          model: "gpt-5.5",
          output: [
            {
              type: "message",
              id: "msg_1",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: '{"ok":true}', annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 2,
            input_tokens_details: { cached_tokens: 4 },
            output_tokens_details: { reasoning_tokens: 1 },
          },
        },
      },
    ]);
    vi.stubGlobal("fetch", fetch);

    const response = await createGenerate({ openai: "sk-real" })(request("openai/gpt-5.5"));

    expect(response.object).toEqual({ ok: true });
    // Cache reads are reported inside the input total, not on top of it.
    expect(response).toMatchObject({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, reasoningTokens: 1 });
    expect(JSON.parse(calls[0]!.body!).text.format).toMatchObject({ type: "json_schema", name: "result" });
  });
});

describe("missingKeys", () => {
  it("asks for no key behind an endpoint", () => {
    const models = ["openai/gpt-5", "anthropic/claude-sonnet-5-5"];
    expect(missingKeys(models, {}, { baseUrl: "http://router.test/v1" })).toEqual([]);
    expect(missingKeys(models, { openai: "k" })).toEqual(["anthropic"]);
    expect(missingKeys(["ollama/qwen3"], {}, undefined, { ollama: "http://ollama.test/v1" })).toEqual([]);
  });
});

describe("callUsage", () => {
  it("records detail counts only when there were some, with the call's cost", () => {
    const usage = callUsage({
      model: "anthropic/claude-sonnet-5-5",
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
      reasoningTokens: 0,
    });
    expect(usage).toEqual({
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      // claude-sonnet-5-5 at $2 / $10 per million.
      cost: { input: 2, cached: 0, cacheWrite: 0, output: 1, reasoning: 0, total: 3 },
    });
  });

  it("records cache and reasoning tokens, and a $0 cost for an unknown model", () => {
    expect(
      callUsage({ model: "ollama/llama3", inputTokens: 10, cachedInputTokens: 4, cacheWriteTokens: 2, outputTokens: 5, reasoningTokens: 3 }),
    ).toEqual({
      inputTokens: 10,
      cachedInputTokens: 4,
      cacheWriteTokens: 2,
      outputTokens: 5,
      reasoningTokens: 3,
      cost: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 },
    });
  });
});
