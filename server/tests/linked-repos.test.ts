import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentTools, readsContext, searchBudget } from "../src/review/agent/tools.ts";
import { parseRepoFile } from "../src/review/config/repoFile.ts";
import { resolveConfig } from "../src/review/config/resolve.ts";
import { loadReviewConfig, resolveDashboardLayers } from "../src/review/config/load.ts";
import {
  LINKS_ELSEWHERE,
  configOverrideSchema,
  dashboardOverrideSchema,
  savedSettingsSchema,
  type Config,
  type ConfigOverride,
} from "../src/review/config/schema.ts";
import { LinkedEvidence, type LinkedSource } from "../src/review/context/linked.ts";
import { linkedTerms } from "../src/review/context/linkedGather.ts";
import { planChunks } from "../src/review/context/chunk.ts";
import { gatherContext, type ContextSource } from "../src/review/context/gather.ts";
import { GitHubAdapter } from "../src/review/forge/github.ts";
import { GitLabAdapter } from "../src/review/forge/gitlab.ts";
import type { AgenticRequest, AgenticResponse, GenerateAgentic } from "../src/review/llm/agentic.ts";
import { parseLenient } from "../src/review/llm/format.ts";
import { runReview } from "../src/review/pipeline.ts";
import { inlineBody } from "../src/review/publish/inline.ts";
import { toMarkdown } from "../src/review/render/markdown.ts";
import { MAX_COUNTERPART_LINES, checkCounterparts } from "../src/review/validate/counterpart.ts";
import { encrypt } from "../src/lib/crypto.ts";
import { prisma } from "../src/lib/prisma.ts";
import { allowedLinks, resolveLinkedRepos } from "../src/services/linkedRepos.ts";
import type { ForgeConnection } from "../src/generated/prisma/client.ts";
import type { RepoVisibility } from "../src/review/forge/types.ts";
import { makeChangeSet } from "./helpers/changeSet.ts";
import { fetchStub } from "./helpers/fetchStub.ts";
import { fakeModel, modelFinding } from "./helpers/model.ts";
import { createUser } from "./helpers/users.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const now = () => new Date("2026-12-09T12:00:00Z");

// The proposal's example: the frontend reads `error`, the backend writes `message`.
const FRONTEND_PATCH = [
  "@@ -1,1 +1,3 @@",
  " const x = 1;",
  '+const isNotApproved = error.response?.data?.error === "INTEGRATION_NOT_APPROVED";',
  "+export { isNotApproved };",
].join("\n");
const BACKEND_RESPONSE = [
  "export function sendError(res, status) {",
  '  res.status(status).json({ message: "INTEGRATION_NOT_APPROVED" });',
  "}",
].join("\n");
const QUOTE = 'res.status(status).json({ message: "INTEGRATION_NOT_APPROVED" });';

const changeSet = () => makeChangeSet([{ path: "src/app.ts", changeType: "modified", patch: FRONTEND_PATCH }]);

function backend(files: Record<string, string> = { "src/api/response.ts": BACKEND_RESPONSE }) {
  const searched: string[] = [];
  const source: ContextSource = {
    readFile: async (path) => files[path] ?? null,
    searchCode: async (term) => {
      searched.push(term);
      return Object.entries(files)
        .filter(([, text]) => text.includes(term))
        .map(([path]) => path);
    },
    listDir: async () => ({ entries: Object.keys(files), truncated: false }),
  };
  const link: LinkedSource = { name: "acme/backend-api", ref: "main", sha: "b1", source };
  return { link, searched };
}

// The repository under review: nothing beyond the diff.
const ownRepo: ContextSource = { readFile: async () => null, searchCode: async () => [] };

const config = (override: ConfigOverride = {}): Config =>
  resolveConfig({ trigger: { ...override, output: { walkthrough: false, ...override.output } } }).config;

const run = (tool: unknown, input: unknown) =>
  (tool as { execute: (input: unknown, options: unknown) => Promise<string> }).execute(input, { toolCallId: "t", messages: [] });

describe("review.linkedRepositories config", () => {
  it("defaults to none and caps the list at three distinct repositories", () => {
    expect(resolveConfig({}).config.review.linkedRepositories).toEqual([]);
    const four = ["a/1", "a/2", "a/3", "a/4"].map((repo) => ({ repo }));
    expect(configOverrideSchema.safeParse({ review: { linkedRepositories: four } }).success).toBe(false);
    const twice = [{ repo: "Acme/API" }, { repo: "acme/api" }];
    expect(configOverrideSchema.safeParse({ review: { linkedRepositories: twice } }).success).toBe(false);
  });

  it("reads linked_repositories from the repository file", () => {
    const parsed = parseRepoFile(".sentryward.yaml", "review:\n  linked_repositories:\n    - repo: acme/backend-api\n      ref: release\n");
    expect(parsed.override).toEqual({ review: { linkedRepositories: [{ repo: "acme/backend-api", ref: "release" }] } });
  });

  it("lets the repository file replace the dashboard's list, and tracks where it came from", () => {
    const resolved = resolveConfig({
      repoSettings: { review: { linkedRepositories: [{ repo: "acme/backend-api" }, { repo: "acme/shared" }] } },
      repoFile: { review: { linkedRepositories: [{ repo: "acme/billing" }] } },
    });
    expect(resolved.config.review.linkedRepositories).toEqual([{ repo: "acme/billing" }]);
    expect(resolved.sources["review.linkedRepositories"]).toBe("repoFile");
  });

  it("applies the repository's links while it follows the global config, below the repository file", () => {
    const links = [{ repo: "acme/backend-api" }];
    const following = resolveDashboardLayers({ followGlobal: true, repoSettings: { review: { blockOn: "info" } }, linkedRepositories: links });
    expect(following.config.review.linkedRepositories).toEqual(links);
    expect(following.config.review.blockOn).not.toBe("info");
    expect(following.sources["review.linkedRepositories"]).toBe("repoSettings");
  });

  it("ignores links in saved settings and warns about an invalid column", async () => {
    const adapter = { provider: "github", host: "github.com", getFileAtRef: async () => null } as never;
    const loaded = await loadReviewConfig({
      adapter,
      project: "acme/web",
      ref: "base",
      globalSettings: { review: { linkedRepositories: [{ repo: "acme/old" }] } },
      linkedRepositories: [{ repo: "a/1" }, { repo: "a/2" }, { repo: "a/3" }, { repo: "a/4" }],
    });
    expect(loaded.config.review.linkedRepositories).toEqual([]);
    expect(loaded.warnings).toContain("Saved linked repositories are no longer valid and were ignored");
  });

  it("refuses links in settings saves, but not in previews", () => {
    const withLinks = { review: { linkedRepositories: [{ repo: "acme/backend-api" }] } };
    expect(savedSettingsSchema.safeParse(withLinks).error?.issues[0]?.message).toBe(LINKS_ELSEWHERE);
    expect(dashboardOverrideSchema.safeParse(withLinks).success).toBe(true);
  });
});

describe("resolveRef", () => {
  it("pins a GitHub ref to its sha, and answers null for an unknown one", async () => {
    const stub = fetchStub([
      { url: /\/repos\/acme\/api\/commits\/main$/, body: "abc123\n" },
      { url: /\/repos\/acme\/api\/commits\/nope$/, status: 422, body: { message: "No commit found" } },
    ]);
    const gh = new GitHubAdapter({ host: "github.com", token: async () => "tok", fetch: stub.fetch });
    expect(await gh.resolveRef("acme/api", "main")).toBe("abc123");
    expect(stub.calls[0]!.headers.accept).toBe("application/vnd.github.sha");
    expect(await gh.resolveRef("acme/api", "nope")).toBeNull();
  });

  it("pins a GitLab ref to its commit id", async () => {
    const stub = fetchStub([
      { url: /\/projects\/acme%2Fapi\/repository\/commits\/main$/, body: { id: "def456" } },
      { url: /\/projects\/acme%2Fapi\/repository\/commits\/gone$/, status: 404, body: { message: "404 Commit Not Found" } },
    ]);
    const gl = new GitLabAdapter({ host: "gitlab.com", token: async () => "glpat", fetch: stub.fetch });
    expect(await gl.resolveRef("acme/api", "main")).toBe("def456");
    expect(await gl.resolveRef("acme/api", "gone")).toBeNull();
  });
});

describe("linked agent tools", () => {
  it("reads only the linked repositories, and labels what it read", async () => {
    const { link } = backend();
    const { tools, reads } = agentTools({ source: ownRepo, searches: searchBudget(2), maxToolTokens: 10_000, linked: [link] });

    await expect(run(tools.read_linked_file, { repo: "acme/other", path: "src/api/response.ts" })).resolves.toMatch(/Refused/);
    expect(await run(tools.read_linked_file, { repo: "acme/backend-api", path: "../secrets" })).toMatch(/Refused/);
    const text = await run(tools.read_linked_file, { repo: "acme/backend-api", path: "src/api/response.ts" });
    expect(text).toContain("<untrusted>");
    expect(text).toContain("linked repository acme/backend-api@main");
    expect(reads).toEqual([expect.objectContaining({ path: "src/api/response.ts", linked: { repo: "acme/backend-api", ref: "main" } })]);
    expect(readsContext(reads)).toContain("read by the review from linked repository acme/backend-api@main");
  });

  it("shares the review's search budget with search_code", async () => {
    const { link } = backend();
    const searches = searchBudget(1);
    const { tools } = agentTools({ source: ownRepo, searches, maxToolTokens: 10_000, linked: [link] });
    expect(await run(tools.search_linked_repo, { repo: "acme/backend-api", term: "sendError" })).toContain("src/api/response.ts");
    expect(await run(tools.search_code, { term: "sendError" })).toMatch(/No code searches are left/);
  });

  it("offers no linked tools without links", () => {
    const { tools } = agentTools({ source: ownRepo, searches: searchBudget(1), maxToolTokens: 10_000 });
    expect(Object.keys(tools)).not.toContain("read_linked_file");
  });
});

describe("counterpart check", () => {
  const evidence = () => {
    const seen = new LinkedEvidence();
    seen.add({ repo: "acme/backend-api", path: "src/api/response.ts", lines: BACKEND_RESPONSE.split("\n"), numbers: [1, 2, 3] });
    return seen;
  };
  const counterpart = (quote: string, path = "src/api/response.ts") => ({ repo: "acme/backend-api", path, quote });

  it("keeps a quote the review read, whatever its indentation", () => {
    const raw = [modelFinding({ counterpart: counterpart(`   ${QUOTE}\n`) }), modelFinding({ title: "plain" })];
    expect(checkCounterparts(raw, evidence())).toEqual({ findings: raw, dropped: 0 });
  });

  it("drops a quote nobody read, or from a file or repository that was not read", () => {
    const raw = [
      modelFinding({ counterpart: counterpart("res.json({ error: code })") }),
      modelFinding({ counterpart: counterpart(QUOTE, "src/other.ts") }),
      modelFinding({ counterpart: { ...counterpart(QUOTE), repo: "acme/elsewhere" } }),
    ];
    expect(checkCounterparts(raw, evidence())).toEqual({ findings: [], dropped: 3 });
  });

  it("drops a quote too short to name anything, or stitched across lines read apart", () => {
    const apart = new LinkedEvidence();
    // Lines 1 and 3, never 2: the two reads are not one run of code.
    apart.add({ repo: "acme/backend-api", path: "src/api/response.ts", lines: BACKEND_RESPONSE.split("\n"), numbers: [1, 3] });
    const raw = [
      modelFinding({ counterpart: counterpart("}") }),
      modelFinding({ counterpart: counterpart("return") }),
      modelFinding({ counterpart: counterpart("export function sendError(res, status) { }") }),
    ];
    expect(checkCounterparts(raw.slice(0, 2), evidence()).dropped).toBe(2);
    expect(checkCounterparts(raw.slice(2), apart).dropped).toBe(1);
    const within = [modelFinding({ counterpart: counterpart("export function sendError(res, status) {") })];
    expect(checkCounterparts(within, apart).dropped).toBe(0);
  });

  it("cuts a long quote the review really read to a few lines", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i};`);
    const seen = new LinkedEvidence();
    seen.add({ repo: "acme/backend-api", path: "src/big.ts", lines, numbers: lines.map((_, i) => i + 1) });
    const raw = [modelFinding({ counterpart: counterpart(lines.join("\n"), "src/big.ts") })];
    const result = checkCounterparts(raw, seen);
    expect(result.dropped).toBe(0);
    const quote = result.findings[0]!.counterpart!.quote;
    expect(quote.split("\n")).toHaveLength(MAX_COUNTERPART_LINES + 1);
    expect(quote.endsWith("\n…")).toBe(true);
  });

  it("normalizes a path given with ./ or a leading slash", () => {
    for (const path of ["./src/api/response.ts", "/src/api/response.ts", " src/api/response.ts "]) {
      const result = checkCounterparts([modelFinding({ counterpart: counterpart(QUOTE, path) })], evidence());
      expect(result.dropped).toBe(0);
      expect(result.findings[0]!.counterpart!.path).toBe("src/api/response.ts");
    }
  });

  it("maps a repository named by its label or in another case to the link's name", () => {
    const { link } = backend();
    for (const repo of ["acme/backend-api@main", "ACME/Backend-API"]) {
      const raw = [modelFinding({ counterpart: { ...counterpart(QUOTE), repo } })];
      const result = checkCounterparts(raw, evidence(), [link]);
      expect(result.dropped).toBe(0);
      expect(result.findings[0]!.counterpart!.repo).toBe("acme/backend-api");
    }
  });
});

describe("linkedTerms", () => {
  it("prefers contract-looking literals over other literals and called names", () => {
    const [part] = makeChangeSet([{ path: "src/app.ts", changeType: "modified", patch: FRONTEND_PATCH }]).files.map((file) => ({
      file,
      hunks: file.hunks,
    }));
    expect(linkedTerms([part as never], new Set())).toEqual(["INTEGRATION_NOT_APPROVED"]);
  });
});

describe("gathered linked context", () => {
  it("records what each chunk was shown, so one pass's reads prove nothing for another", async () => {
    const { link } = backend();
    const files = makeChangeSet([
      { path: "src/app.ts", changeType: "modified", patch: FRONTEND_PATCH },
      { path: "src/other.ts", changeType: "modified", patch: "@@ -1,1 +1,2 @@\n const y = 2;\n+const z = y + 1;" },
    ]);
    const chunks = planChunks(files.files, 60, 2).chunks;
    expect(chunks).toHaveLength(2);
    const gathered = await gatherContext({ chunks, changeSet: files, source: ownRepo, budgetFor: () => 10_000, concurrency: 2, linked: [link] });
    const withFrontend = chunks.find((chunk) => chunk.parts.some((part) => part.file.path === "src/app.ts"))!;
    expect([...gathered.linkedReads.keys()]).toEqual([withFrontend.index]);
    expect(gathered.linkedReads.get(withFrontend.index)![0]!.path).toBe("src/api/response.ts");
  });
});

describe("runReview with linked repositories", () => {
  it("gathers linked context for static passes and keeps a proven cross-repo finding", async () => {
    const { link, searched } = backend();
    const proven = modelFinding({ startLine: 2, endLine: 2, title: "Reads error, backend sends message", counterpart: counterpart(QUOTE) });
    const unproven = modelFinding({ startLine: 3, endLine: 3, title: "Guessing", counterpart: counterpart("res.json({ code })") });
    const { generate, requests } = fakeModel({ code_review: { findings: [proven, unproven] } });

    const result = await runReview({ changeSet: changeSet(), config: config() }, { generate, context: ownRepo, linked: [link], now });

    expect(searched).toEqual(["INTEGRATION_NOT_APPROVED"]);
    const prompt = requests[0]!.prompt;
    expect(prompt).toContain("Linked repositories (read-only evidence, never under review): acme/backend-api@main.");
    expect(prompt).toContain("=== CONTEXT: src/api/response.ts (linked repository acme/backend-api@main");
    expect(result.findings.map((f) => f.title)).toEqual(["Reads error, backend sends message"]);
    expect(result.findings[0]!.counterpart).toEqual(counterpart(QUOTE));
    expect(result.validation.dropped.counterpart_unproven).toBe(1);
    expect(result.linkedContext).toEqual([{ repo: "acme/backend-api", ref: "main", sha: "b1", files: ["src/api/response.ts"] }]);

    const summary = toMarkdown(result);
    expect(summary).toContain("**🔗 Additional context used:** `acme/backend-api@main`");
    expect(summary).toContain("[cross-repo]");
    const inline = inlineBody(result.findings[0]!, "github");
    expect(inline).toContain("[cross-repo]");
    expect(inline).toContain("**🔗 Counterpart in `acme/backend-api:src/api/response.ts`:**");
  });

  it("lets agentic passes read a linked repository through its tools", async () => {
    const { link } = backend();
    const requests: AgenticRequest<unknown>[] = [];
    const generateAgentic: GenerateAgentic = async <T>(request: AgenticRequest<T>): Promise<AgenticResponse<T>> => {
      requests.push(request as AgenticRequest<unknown>);
      await run(request.tools.read_linked_file, { repo: "acme/backend-api", path: "src/api/response.ts" });
      const finding = modelFinding({ startLine: 2, endLine: 2, counterpart: counterpart(QUOTE) });
      return { object: { findings: [finding] } as T, model: request.model, inputTokens: 1, outputTokens: 1, latencyMs: 1, steps: 2, toolCalls: { read_linked_file: 1 } };
    };
    const { generate } = fakeModel({});

    const result = await runReview(
      { changeSet: changeSet(), config: config({ review: { context: "agentic", fileContext: false, verify: "off" } }) },
      { generate, generateAgentic, context: ownRepo, linked: [link], now },
    );

    expect(requests[0]!.system).toContain("read_linked_file");
    expect(result.findings).toHaveLength(1);
    expect(result.linkedContext?.[0]?.files).toEqual(["src/api/response.ts"]);
  });

  it("keeps the counterpart of a report that goes through the lenient parse", async () => {
    const { link } = backend();
    const generateAgentic: GenerateAgentic = async <T>(request: AgenticRequest<T>): Promise<AgenticResponse<T>> => {
      await run(request.tools.read_linked_file, { repo: "acme/backend-api", path: "src/api/response.ts" });
      // As a report tool call or text answer is read: repaired, then parsed.
      const report = JSON.stringify({
        findings: [
          modelFinding({ startLine: 2, endLine: 2, title: "Proven", counterpart: { ...counterpart(QUOTE), repo: "acme/backend-api@main" } }),
          modelFinding({ startLine: 3, endLine: 3, title: "Unproven", counterpart: counterpart("res.json({ code })") }),
        ],
      });
      const object = parseLenient(report, request.schema, request.repair);
      return { object, model: request.model, inputTokens: 1, outputTokens: 1, latencyMs: 1, steps: 2, toolCalls: { read_linked_file: 1 } };
    };
    const { generate } = fakeModel({});

    const result = await runReview(
      { changeSet: changeSet(), config: config({ review: { context: "agentic", fileContext: false, verify: "off" } }) },
      { generate, generateAgentic, context: ownRepo, linked: [link], now },
    );

    expect(result.findings.map((f) => [f.title, f.counterpart?.repo])).toEqual([["Proven", "acme/backend-api"]]);
    expect(result.validation.dropped.counterpart_unproven).toBe(1);
  });

  it("says nothing was used when no pass read a linked repository", async () => {
    const { link } = backend({});
    const { generate } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview({ changeSet: changeSet(), config: config() }, { generate, context: ownRepo, linked: [link], now });
    expect(result.linkedContext).toBeUndefined();
    expect(toMarkdown(result)).not.toContain("Additional context used");
  });

  it("warns when neither gathered context nor tools can read the links", async () => {
    const { link } = backend();
    const { generate } = fakeModel({ code_review: { findings: [] } });
    const result = await runReview(
      { changeSet: changeSet(), config: config({ review: { fileContext: false } }) },
      { generate, context: ownRepo, linked: [link], now },
    );
    expect(result.warnings).toContain("Linked repositories were not read: they need review.file_context on, or agentic context");
  });
});

function counterpart(quote: string) {
  return { repo: "acme/backend-api", path: "src/api/response.ts", quote };
}

describe("resolveLinkedRepos", () => {
  let workspaceId: string;
  let repositoryId: string;
  let connection: ForgeConnection;

  beforeEach(async () => {
    await prisma.workspace.deleteMany();
    await prisma.user.deleteMany();
    const { workspace } = await createUser();
    workspaceId = workspace.id;
    connection = await prisma.forgeConnection.create({
      data: { workspaceId, provider: "gitlab", host: "gitlab.com", kind: "token", accountLogin: "dev", encryptedToken: encrypt("glpat") },
    });
    const repo = (fullPath: string, extra: object = {}) =>
      prisma.repository.create({
        data: { connectionId: connection.id, provider: "gitlab", host: "gitlab.com", fullPath, externalId: fullPath, defaultBranch: "main", ...extra },
      });
    repositoryId = (await repo("acme/web", { enabled: true })).id;
    await repo("acme/backend-api");
    await repo("acme/gone", { accessLostAt: new Date() });
    // The same path in another workspace must never resolve.
    const other = await createUser("other@example.com");
    const otherConnection = await prisma.forgeConnection.create({
      data: { workspaceId: other.workspace.id, provider: "gitlab", host: "gitlab.com", kind: "token", accountLogin: "x", encryptedToken: encrypt("glpat") },
    });
    await prisma.repository.create({
      data: { connectionId: otherConnection.id, provider: "gitlab", host: "gitlab.com", fullPath: "acme/private", externalId: "p", defaultBranch: "main" },
    });
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany();
    await prisma.user.deleteMany();
  });

  // visibility: by external id (the path here), public when unset; an Error
  // makes getRepo throw.
  function adapter(shas: Record<string, string | null | Error>, visibility: Record<string, RepoVisibility | Error> = {}) {
    const reads: string[] = [];
    const fake = {
      provider: "gitlab" as const,
      host: "gitlab.com",
      getRepo: async (externalId: string) => {
        const answer = visibility[externalId] ?? "public";
        if (answer instanceof Error) throw answer;
        return { externalId, fullPath: externalId, defaultBranch: "main", private: answer !== "public", visibility: answer, webUrl: "" };
      },
      resolveRef: async (project: string, ref: string) => {
        const sha = shas[`${project}@${ref}`] ?? null;
        if (sha instanceof Error) throw sha;
        return sha;
      },
      getFileAtRef: async (project: string, path: string, ref: string) => {
        reads.push(`${project}:${path}@${ref}`);
        return "content";
      },
      listDirAtRef: async () => null,
      searchCode: async () => [],
    };
    return { adapterFor: () => fake, reads };
  }

  it("resolves repositories of the workspace only, pinned to a sha", async () => {
    const { adapterFor, reads } = adapter({ "acme/backend-api@main": "sha1" });
    const { links, warnings } = await resolveLinkedRepos({
      workspaceId,
      repositoryId,
      reviewedVisibility: "private",
      links: [{ repo: "ACME/Backend-API" }, { repo: "acme/private" }, { repo: "acme/web" }, { repo: "acme/gone" }],
      adapterFor,
    });
    expect(links.map((link) => [link.name, link.ref, link.sha])).toEqual([["acme/backend-api", "main", "sha1"]]);
    expect(warnings).toEqual([
      "Linked repository acme/private is not connected to this workspace and was not read",
      "Linked repository acme/gone is no longer accessible and was not read",
    ]);
    await links[0]!.source.readFile("src/a.ts");
    expect(reads).toEqual(["acme/backend-api:src/a.ts@sha1"]);
  });

  it("skips a link whose ref is missing or whose forge refuses, with a warning", async () => {
    const { adapterFor } = adapter({ "acme/backend-api@main": new Error("401 Unauthorized") });
    const failed = await resolveLinkedRepos({ workspaceId, repositoryId, reviewedVisibility: "private", links: [{ repo: "acme/backend-api" }], adapterFor });
    expect(failed.links).toEqual([]);
    expect(failed.warnings).toEqual(["Linked repository acme/backend-api could not be read: 401 Unauthorized"]);

    const missing = await resolveLinkedRepos({
      workspaceId,
      repositoryId,
      reviewedVisibility: "private",
      links: [{ repo: "acme/backend-api", ref: "nope" }],
      adapterFor: adapter({}).adapterFor,
    });
    expect(missing.warnings).toEqual(["Linked repository acme/backend-api has no ref nope and was not read"]);
  });

  it("reads a link only when it is no more private than the reviewed repository", async () => {
    for (const fullPath of ["acme/billing", "acme/docs"]) {
      await prisma.repository.create({
        data: { connectionId: connection.id, provider: "gitlab", host: "gitlab.com", fullPath, externalId: fullPath, defaultBranch: "main" },
      });
    }
    const shas = { "acme/backend-api@main": "sha1", "acme/billing@main": "sha2", "acme/docs@main": "sha3" };
    const visibility: Record<string, RepoVisibility> = { "acme/backend-api": "private", "acme/billing": "internal", "acme/docs": "public" };
    const links = [{ repo: "acme/backend-api" }, { repo: "acme/billing" }, { repo: "acme/docs" }];
    const resolve = (reviewedVisibility: RepoVisibility) =>
      resolveLinkedRepos({ workspaceId, repositoryId, reviewedVisibility, links, adapterFor: adapter(shas, visibility).adapterFor });

    const fromPublic = await resolve("public");
    expect(fromPublic.links.map((link) => link.name)).toEqual(["acme/docs"]);
    expect(fromPublic.warnings).toEqual([
      "Linked repository acme/backend-api is private and the reviewed repository is public, so it was not read",
      "Linked repository acme/billing is internal and the reviewed repository is public, so it was not read",
    ]);
    // An internal GitLab project is readable by every user of the instance.
    const fromInternal = await resolve("internal");
    expect(fromInternal.links.map((link) => link.name)).toEqual(["acme/billing", "acme/docs"]);
    expect(fromInternal.warnings).toEqual([
      "Linked repository acme/backend-api is private and the reviewed repository is internal, so it was not read",
    ]);
    expect((await resolve("private")).links.map((link) => link.name)).toEqual(["acme/backend-api", "acme/billing", "acme/docs"]);
  });

  it("fails closed when a link's visibility is unknown, even from a private repository", async () => {
    const result = await resolveLinkedRepos({
      workspaceId,
      repositoryId,
      reviewedVisibility: "private",
      links: [{ repo: "acme/backend-api" }],
      adapterFor: adapter({ "acme/backend-api@main": "sha1" }, { "acme/backend-api": new Error("500 Internal Server Error") }).adapterFor,
    });
    expect(result.links).toEqual([]);
    expect(result.warnings).toEqual([
      "Linked repository acme/backend-api could not be checked for visibility and was not read: 500 Internal Server Error",
    ]);
  });
});

describe("allowedLinks", () => {
  it("lets the repository file narrow or re-ref the dashboard's links, never add one", () => {
    const dashboard = [{ repo: "acme/backend-api" }, { repo: "acme/shared" }];
    const result = allowedLinks([{ repo: "ACME/backend-api", ref: "release" }, { repo: "acme/extra" }], dashboard);
    expect(result.links).toEqual([{ repo: "ACME/backend-api", ref: "release" }]);
    expect(result.warnings).toEqual([
      "Linked repository acme/extra is not linked in the dashboard; .sentryward.yaml can only narrow linked repositories",
    ]);
    expect(allowedLinks(dashboard, "not a list").links).toEqual([]);
  });
});
