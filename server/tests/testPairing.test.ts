import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentTools,
  BUDGET_SPENT,
  FIND_TESTS_SPENT,
  MAX_FIND_TESTS_CALLS,
  searchBudget,
} from "../src/review/agent/tools.ts";
import { parseRepoFile } from "../src/review/config/repoFile.ts";
import { resolveConfig } from "../src/review/config/resolve.ts";
import type { Config, ConfigOverride } from "../src/review/config/schema.ts";
import { TEST_PATH } from "../src/review/context/chunk.ts";
import { fillContext } from "../src/review/context/gather.ts";
import type { ContextSource, DirListing } from "../src/review/context/gather.ts";
import {
  pairLevel,
  pairTests,
  rankTests,
  sourceNames,
  sourceStem,
  testBlock,
  testNames,
  testStem,
  untestedFacts,
} from "../src/review/context/tests.ts";
import type { ChangedFile } from "../src/review/core/models.ts";
import { toChangedFile } from "../src/review/diff/parse.ts";
import { agenticSystemPrompt } from "../src/review/llm/agentic.ts";
import { reviewSystemPrompt } from "../src/review/llm/prompt.ts";
import { runReview } from "../src/review/pipeline.ts";
import { walkthroughMarkdown } from "../src/review/render/markdown.ts";
import { APP_PATCH, makeChangeSet } from "./helpers/changeSet.ts";
import { fakeModel, WALKTHROUGH } from "./helpers/model.ts";

const call = <T>(fn: () => Promise<T>) => fn();

// A function the change edits, so the test block has a name to look for.
const PARSE_PATCH = [
  "@@ -1,3 +1,3 @@",
  " export function parseAmount(text: string) {",
  "-  return Number(text);",
  "+  return Number(text.trim());",
  " }",
].join("\n");

const REMOVAL_PATCH = ["@@ -1,2 +1,1 @@", " const a = 1;", "-const b = 2;"].join("\n");

const changed = (path: string, patch = PARSE_PATCH, changeType: ChangedFile["changeType"] = "modified") =>
  toChangedFile({ path, changeType, patch });

// A repository as a list of file paths, listed the way the forge does:
// directories end in "/". A truncated directory lists only its first entry,
// as a forge does past its page limit.
function repo(paths: string[], options: { fail?: string[]; truncated?: string[] } = {}) {
  const listed: string[] = [];
  const listDir = async (dir: string): Promise<DirListing | null> => {
    listed.push(dir);
    if (options.fail?.includes(dir)) throw new Error("rate limited");
    const prefix = dir ? `${dir}/` : "";
    const entries = new Set<string>();
    for (const path of paths) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      entries.add(slash === -1 ? rest : `${rest.slice(0, slash)}/`);
    }
    if (!entries.size) return null;
    if (options.truncated?.includes(dir)) return { entries: [...entries].slice(0, 1), truncated: true };
    return { entries: [...entries], truncated: false };
  };
  return { listDir, listed };
}

const TEST_FILE = [
  'import { parseAmount } from "../src/money.ts";',
  "",
  'describe("parseAmount", () => {',
  '  it("parses", () => {',
  '    expect(parseAmount("12")).toBe(12);',
  "  });",
  "});",
];

describe("TEST_PATH", () => {
  it("recognises test files across conventions, case-sensitively for class names", () => {
    for (const path of [
      "src/money.test.ts",
      "src/money.spec.tsx",
      "src/__tests__/money.ts",
      "server/tests/money.test.ts",
      "pkg/money_test.go",
      "tests/test_money.py",
      "app/money_test.py",
      "spec/money_spec.rb",
      "src/test/java/com/acme/MoneyTest.java",
      "Tests/MoneyTests.swift",
    ]) {
      expect(TEST_PATH.test(path), path).toBe(true);
    }
    expect(TEST_PATH.test("src/test/kotlin/MoneySpec.kt")).toBe(true);
    for (const path of [
      "src/latest.java",
      "src/contest.ts",
      "src/Attestation.java",
      "src/money.ts",
      "docs/testing.md",
      // Production types named *Spec, not tests.
      "src/main/java/io/k8s/PodSpec.java",
      "src/Api/OpenApiSpec.cs",
      "src/JobSpec.kt",
    ]) {
      expect(TEST_PATH.test(path), path).toBe(false);
    }
  });
});

describe("testStem and sourceStem", () => {
  it("name the same thing for a source file and its tests", () => {
    expect(sourceStem("src/money.ts")).toBe("money");
    expect(testStem("src/money.test.ts")).toBe("money");
    expect(testStem("src/money.integration.test.ts")).toBe("money");
    expect(testStem("pkg/money_test.go")).toBe("money");
    expect(testStem("tests/test_money.py")).toBe("money");
    expect(testStem("spec/money_spec.rb")).toBe("money");
    expect(testStem("src/test/java/MoneyTest.java")).toBe("money");
    expect(testStem("tests/money.ts")).toBe("money");
    expect(sourceStem("src/user-service.ts")).toBe(testStem("tests/user_service.test.ts"));
  });

  it("use the directory for a generic file name", () => {
    expect(sourceStem("src/auth/index.ts")).toBe("auth");
    expect(testStem("src/auth/__tests__/index.test.ts")).toBe("auth");
    expect(sourceStem("index.ts")).toBeUndefined();
  });

  it("is undefined for a file that is not a test", () => {
    expect(testStem("src/money.ts")).toBeUndefined();
    expect(testStem("tests/fixtures/data.json")).toBeUndefined();
  });

  it("keep the whole name before the extension as well as the first part", () => {
    expect(sourceNames("src/user.service.ts")).toEqual({ full: "user.service", base: "user" });
    expect(testNames("src/user.controller.spec.ts")).toEqual({ full: "user.controller", base: "user" });
    expect(testNames("pkg/money_test.go")).toEqual({ full: "money", base: "money" });
    expect(testNames("src/auth/__tests__/index.test.ts")).toEqual({ full: "auth", base: "auth" });
  });
});

describe("pairLevel", () => {
  const level = (source: string, test: string) => pairLevel(sourceNames(source)!, testNames(test)!);

  it("prefers the whole name, accepts a shared base when one side has nothing after it", () => {
    expect(level("src/user.service.ts", "src/user.service.spec.ts")).toBe(2);
    expect(level("src/money.ts", "src/money.test.ts")).toBe(2);
    expect(level("src/money.ts", "src/money.integration.test.ts")).toBe(1);
    expect(level("src/user.service.ts", "src/user.spec.ts")).toBe(1);
    expect(level("src/user.service.ts", "src/user.controller.spec.ts")).toBe(0);
  });
});

describe("rankTests", () => {
  it("puts the closest test first", () => {
    expect(rankTests("server/src/review/money.ts", ["tests/money.test.ts", "server/tests/review/money.test.ts"])).toEqual([
      "server/tests/review/money.test.ts",
      "tests/money.test.ts",
    ]);
    expect(rankTests("src/a/money.ts", ["src/b/money.test.ts", "src/a/money.test.ts"])[0]).toBe("src/a/money.test.ts");
  });
});

describe("pairTests", () => {
  it("finds sibling, __tests__ and ancestor test directories", async () => {
    const { listDir } = repo([
      "web/src/money.ts",
      "web/src/money.test.ts",
      "web/src/auth/index.ts",
      "web/src/auth/__tests__/index.test.ts",
      "server/src/review/context/history.ts",
      "server/tests/history.test.ts",
      "server/tests/helpers/model.ts",
    ]);
    const files = [
      changed("web/src/money.ts"),
      changed("web/src/auth/index.ts"),
      changed("server/src/review/context/history.ts"),
    ];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.get("web/src/money.ts")).toEqual({ tests: ["web/src/money.test.ts"], changed: [] });
    expect(paired.pairs.get("web/src/auth/index.ts")?.tests).toEqual(["web/src/auth/__tests__/index.test.ts"]);
    expect(paired.pairs.get("server/src/review/context/history.ts")?.tests).toEqual(["server/tests/history.test.ts"]);
    expect(paired.untested.map((file) => file.path)).toEqual([
      "web/src/money.ts",
      "web/src/auth/index.ts",
      "server/src/review/context/history.ts",
    ]);
    expect(paired.noTests).toEqual([]);
    expect(paired.warnings).toEqual([]);
  });

  it("follows mirrored test trees, Java and Python style", async () => {
    const { listDir } = repo([
      "src/main/java/com/acme/Money.java",
      "src/test/java/com/acme/MoneyTest.java",
      "pkg/billing/money.py",
      "tests/billing/test_money.py",
    ]);
    const files = [changed("src/main/java/com/acme/Money.java"), changed("pkg/billing/money.py")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.get("src/main/java/com/acme/Money.java")?.tests).toEqual(["src/test/java/com/acme/MoneyTest.java"]);
    expect(paired.pairs.get("pkg/billing/money.py")?.tests).toEqual(["tests/billing/test_money.py"]);
  });

  it("pairs a changed test without listing anything and does not report the source", async () => {
    const { listDir, listed } = repo(["src/money.ts", "src/money.test.ts"]);
    const files = [changed("src/money.ts"), changed("src/money.test.ts", APP_PATCH)];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.get("src/money.ts")).toEqual({ tests: [], changed: ["src/money.test.ts"] });
    expect(paired.untested).toEqual([]);
    expect(listed).toEqual([]);
  });

  it("lists source with no test found, but not a pure deletion, docs, config or tests", async () => {
    const { listDir } = repo(["src/money.ts", "src/old.ts", "README.md", "config.yml"]);
    const files = [
      changed("src/money.ts"),
      changed("src/old.ts", REMOVAL_PATCH),
      changed("README.md", APP_PATCH),
      changed("config.yml", APP_PATCH),
      changed("src/gone.ts", REMOVAL_PATCH, "deleted"),
      changed("src/types.d.ts"),
    ];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.noTests).toEqual(["src/money.ts"]);
    expect(paired.untested).toEqual([]);
  });

  it("stops at the listing cap with a warning and claims nothing it did not finish", async () => {
    const { listDir, listed } = repo(["a/b/c/d/money.ts", "a/b/c/d/money.test.ts"]);
    const files = [changed("a/b/c/d/money.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call, maxListings: 2 });

    expect(listed).toEqual(["a/b/c/d", "a/b/c"]);
    expect(paired.pairs.get("a/b/c/d/money.ts")?.tests).toEqual(["a/b/c/d/money.test.ts"]);
    expect(paired.warnings[0]).toMatch(/stopped after listing 2 directories/);

    const missing = await pairTests({
      files: [changed("a/b/c/d/other.ts")],
      changed: [],
      listDir: repo(["a/b/c/d/other.ts"]).listDir,
      call,
      maxListings: 1,
    });
    expect(missing.noTests).toEqual([]);
  });

  it("never pairs files named for different things after the same first part", async () => {
    const { listDir } = repo(["src/user.service.ts", "src/user.controller.ts", "src/user.controller.spec.ts"]);
    const files = [changed("src/user.service.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.has("src/user.service.ts")).toBe(false);
    expect(paired.noTests).toEqual(["src/user.service.ts"]);
  });

  it("keeps the whole-name match over a looser one", async () => {
    const { listDir } = repo(["src/user.service.ts", "src/user.spec.ts", "src/user.service.spec.ts"]);
    const files = [changed("src/user.service.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.get("src/user.service.ts")?.tests).toEqual(["src/user.service.spec.ts"]);
  });

  it("does not count another file's changed test as a test change", async () => {
    const { listDir, listed } = repo(["src/user.service.ts", "src/user.controller.spec.ts"]);
    const files = [changed("src/user.service.ts"), changed("src/user.controller.spec.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.has("src/user.service.ts")).toBe(false);
    expect(paired.noTests).toEqual(["src/user.service.ts"]);
    expect(listed).toContain("src");
  });

  it("never reports a file as having no test when a listing was cut off", async () => {
    const { listDir } = repo(["src/a.ts", "src/money.ts", "src/money.test.ts"], { truncated: ["src"] });
    const files = [changed("src/money.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.has("src/money.ts")).toBe(false);
    expect(paired.noTests).toEqual([]);
    expect(paired.warnings).toEqual([
      "Some directories were listed only in part for test pairing, so some changed files may be shown without their tests",
    ]);

    // A test that made it into the partial listing is still paired.
    const kept = await pairTests({
      files,
      changed: files,
      listDir: repo(["src/money.test.ts", "src/money.ts", "src/z.ts"], { truncated: ["src"] }).listDir,
      call,
    });
    expect(kept.pairs.get("src/money.ts")?.tests).toEqual(["src/money.test.ts"]);
    expect(kept.untested).toEqual([{ path: "src/money.ts", tests: ["src/money.test.ts"] }]);
  });

  it("warns when a listing fails and carries on", async () => {
    const { listDir } = repo(["src/money.ts", "src/money.test.ts"], { fail: [""] });
    const files = [changed("src/money.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.get("src/money.ts")?.tests).toEqual(["src/money.test.ts"]);
    expect(paired.warnings).toEqual(["Some directories could not be listed for test pairing: rate limited"]);
  });

  it("never reports a file with a failed listing as having no test", async () => {
    const { listDir } = repo(["src/money.ts", "tests/money.test.ts"], { fail: ["tests"] });
    const files = [changed("src/money.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(paired.pairs.has("src/money.ts")).toBe(false);
    expect(paired.noTests).toEqual([]);
    expect(paired.warnings).toEqual(["Some directories could not be listed for test pairing: rate limited"]);
  });

  it("searches preferred files first, so the cap falls on the others", async () => {
    const paths = ["a/x/one.ts", "a/x/one.test.ts", "b/y/two.ts", "b/y/two.test.ts"];
    const files = [changed("a/x/one.ts"), changed("b/y/two.ts")];

    const preferred = await pairTests({
      files,
      changed: files,
      listDir: repo(paths).listDir,
      call,
      maxListings: 3,
      prefer: new Set(["b/y/two.ts"]),
    });
    expect(preferred.pairs.get("b/y/two.ts")?.tests).toEqual(["b/y/two.test.ts"]);
    expect(preferred.pairs.has("a/x/one.ts")).toBe(false);
    // Cut short by the cap, so never claimed to have no test.
    expect(preferred.noTests).toEqual([]);
    // Results keep file order whatever was searched first.
    expect(preferred.untested.map((file) => file.path)).toEqual(["b/y/two.ts"]);

    const plain = await pairTests({ files, changed: files, listDir: repo(paths).listDir, call, maxListings: 3 });
    expect(plain.pairs.get("a/x/one.ts")?.tests).toEqual(["a/x/one.test.ts"]);
    expect(plain.pairs.has("b/y/two.ts")).toBe(false);
  });

  it("only searches folders TEST_PATH treats as tests", async () => {
    const { listDir, listed } = repo(["src/money.ts", "specs/money.ts", "__test__/money.ts"]);
    const files = [changed("src/money.ts")];

    const paired = await pairTests({ files, changed: files, listDir, call });

    expect(listed).not.toContain("specs");
    expect(listed).not.toContain("__test__");
    expect(paired.pairs.has("src/money.ts")).toBe(false);
  });
});

describe("testBlock", () => {
  it("shows where the test calls what the change edits", () => {
    const block = testBlock("src/money.ts", changed("src/money.ts").hunks, "tests/money.test.ts", TEST_FILE)!;
    expect(block.label).toBe("tests of src/money.ts, calling parseAmount");
    expect(block.text).toContain('expect(parseAmount("12")).toBe(12);');
    expect(fillContext([block], 10_000)).toBe(block.text);
    expect(fillContext([block], 5)).toBe("");
  });

  it("falls back to the test names when nothing changed is called", () => {
    const lines = ['describe("format", () => {', '  it("formats", () => {', "    expect(format(1)).toBe('1');", "  });", "});"];
    const block = testBlock("src/money.ts", changed("src/money.ts").hunks, "tests/money.test.ts", lines)!;
    expect(block.label).toBe("tests of src/money.ts, test names only");
    expect(block.text).toContain('describe("format"');
    expect(block.text).not.toContain("expect(format");
    expect(testBlock("src/money.ts", changed("src/money.ts").hunks, "tests/x.test.ts", ["const a = 1;"])).toBeUndefined();
  });
});

describe("untestedFacts", () => {
  it("lists paths only", () => {
    expect(untestedFacts([{ path: "src/a.ts", tests: ["src/a.test.ts"] }], ["src/b.ts"])).toBe(
      "- src/a.ts (its tests src/a.test.ts did not change)\n- no test file found for src/b.ts",
    );
  });
});

const config = (override: ConfigOverride = {}): Config =>
  resolveConfig({
    trigger: {
      output: { walkthrough: false },
      ...override,
      review: { tests: { enabled: true }, ...override.review },
    },
  }).config;

describe("runReview with review.tests", () => {
  const files = ["src/money.ts", "tests/money.test.ts", "src/other.ts"];
  const contextFor = (paths = files): ContextSource & { listed: string[] } => {
    const { listDir, listed } = repo(paths);
    return {
      listed,
      readFile: async (path) => (path === "tests/money.test.ts" ? TEST_FILE.join("\n") : null),
      searchCode: async () => [],
      listDir,
    };
  };
  const changeSet = () =>
    makeChangeSet([
      { path: "src/money.ts", changeType: "modified", patch: PARSE_PATCH },
      { path: "src/other.ts", changeType: "modified", patch: PARSE_PATCH },
    ]);
  const reviewPrompt = (requests: { schemaName: string; prompt: string; system?: string }[]) =>
    requests.find((request) => request.schemaName === "code_review")!;

  it("shows unchanged tests, tells each pass what changed without them and records what it read", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });

    const result = await runReview({ changeSet: changeSet(), config: config() }, { generate, context: contextFor() });

    const request = reviewPrompt(requests);
    expect(request.prompt).toContain("=== CONTEXT: tests/money.test.ts (tests of src/money.ts, calling parseAmount) ===");
    expect(request.prompt).toContain(
      "Changed in this pass without a test change (found by file name):\n- src/money.ts (tests: tests/money.test.ts)",
    );
    expect(request.system).toContain('CONTEXT blocks labelled "tests of"');
    expect(result.testFiles).toEqual(["tests/money.test.ts"]);
    expect(result.warnings).toEqual([]);
  });

  it("lists untested source in the walkthrough and the summary", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] }, walkthrough: WALKTHROUGH });

    const result = await runReview(
      { changeSet: changeSet(), config: config({ output: { walkthrough: true } }) },
      { generate, context: contextFor() },
    );

    const walkthrough = requests.find((request) => request.schemaName === "walkthrough")!;
    expect(walkthrough.prompt).toContain("Changed source files whose tests did not change");
    expect(result.walkthrough?.untestedFiles).toEqual([{ path: "src/money.ts", tests: ["tests/money.test.ts"] }]);
    expect(result.walkthrough?.noTestFiles).toEqual(["src/other.ts"]);
    const markdown = walkthroughMarkdown(result);
    expect(markdown).toContain("<summary>🧪 Changed without test changes (2)</summary>");
    expect(markdown).toContain("| `src/money.ts` | `tests/money.test.ts` |");
    expect(markdown).toContain("No test file found by name for `src/other.ts`.");
    // A hint, never a finding or a verdict input.
    expect(result.findings).toEqual([]);
  });

  it("keeps the context but drops the summary list when reportUntested is off", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] }, walkthrough: WALKTHROUGH });

    const result = await runReview(
      { changeSet: changeSet(), config: config({ output: { walkthrough: true }, review: { tests: { enabled: true, reportUntested: false } } }) },
      { generate, context: contextFor() },
    );

    expect(requests.find((request) => request.schemaName === "walkthrough")!.prompt).not.toContain("tests did not change");
    expect(result.walkthrough?.untestedFiles).toBeUndefined();
    expect(result.testFiles).toEqual(["tests/money.test.ts"]);
  });

  it("lists nothing and keeps the prompt when review.tests is off", async () => {
    const { generate, requests } = fakeModel({ code_review: { findings: [] } });
    const context = contextFor();

    const result = await runReview(
      { changeSet: changeSet(), config: config({ review: { tests: { enabled: false } } }) },
      { generate, context },
    );

    expect(context.listed).toEqual([]);
    expect(reviewPrompt(requests).system).not.toContain("tests of");
    expect(reviewPrompt(requests).prompt).not.toContain("without a test change");
    expect(result.testFiles).toBeUndefined();
  });
});

describe("find_tests agent tool", () => {
  const run = (tool: unknown, input: unknown) =>
    (tool as { execute: (input: unknown, options: unknown) => Promise<string> }).execute(input, {
      toolCallId: "t",
      messages: [],
      context: {},
    });
  const source = (): ContextSource => ({
    readFile: async () => null,
    searchCode: async () => [],
    listDir: repo(["src/money.ts", "src/money.test.ts"]).listDir,
  });

  it("is offered only when review.tests is on and the source lists directories", () => {
    expect(agentTools({ source: source(), searches: searchBudget(1), maxToolTokens: 10_000 }).tools).not.toHaveProperty("find_tests");
    const bare: ContextSource = { readFile: async () => null, searchCode: async () => [] };
    expect(agentTools({ source: bare, searches: searchBudget(1), maxToolTokens: 10_000, tests: true }).tools).not.toHaveProperty(
      "find_tests",
    );
    expect(agentTools({ source: source(), searches: searchBudget(1), maxToolTokens: 10_000, tests: true }).tools).toHaveProperty(
      "find_tests",
    );
  });

  it("returns test paths wrapped as untrusted, refuses bad paths and respects the budget", async () => {
    const t = agentTools({ source: source(), searches: searchBudget(1), maxToolTokens: 10_000, tests: true }).tools as Record<
      string,
      unknown
    >;
    expect(await run(t.find_tests, { path: "./src/money.ts" })).toBe(
      "<untrusted>\nTests of src/money.ts, closest first:\nsrc/money.test.ts\n</untrusted>",
    );
    expect(await run(t.find_tests, { path: "../etc/passwd" })).toMatch(/^Refused/);
    expect(await run(t.find_tests, { path: "README.md" })).toMatch(/is not a source file/);

    const tight = agentTools({ source: source(), searches: searchBudget(1), maxToolTokens: 5, tests: true }).tools as Record<
      string,
      unknown
    >;
    expect(await run(tight.find_tests, { path: "src/money.ts" })).toBe(BUDGET_SPENT);
  });

  it("caps calls per pass, without counting refused paths", async () => {
    const t = agentTools({ source: source(), searches: searchBudget(1), maxToolTokens: 100_000, tests: true }).tools as Record<
      string,
      unknown
    >;
    expect(await run(t.find_tests, { path: "../etc/passwd" })).toMatch(/^Refused/);
    expect(await run(t.find_tests, { path: "README.md" })).toMatch(/is not a source file/);
    for (let n = 0; n < MAX_FIND_TESTS_CALLS; n++) {
      expect(await run(t.find_tests, { path: "src/money.ts" })).toMatch(/^<untrusted>\nTests of src\/money.ts/);
    }
    expect(await run(t.find_tests, { path: "src/money.ts" })).toBe(FIND_TESTS_SPENT);
  });

  it("is named in the agentic system prompt only when offered", () => {
    const schema = z.object({});
    expect(agenticSystemPrompt("sys", schema, "x", false, false, true)).toContain("find_tests");
    expect(agenticSystemPrompt("sys", schema, "x")).not.toContain("find_tests");
    expect(reviewSystemPrompt(config())).toContain('CONTEXT blocks labelled "tests of"');
    expect(reviewSystemPrompt(resolveConfig({}).config)).not.toContain("tests of");
  });
});

describe("review.tests config", () => {
  it("is off by default and can be set from .sentryward.yaml", () => {
    expect(resolveConfig({}).config.review.tests).toEqual({ enabled: false, maxTestFiles: 8, reportUntested: true });
    const file = parseRepoFile(".sentryward.yaml", "review:\n  tests:\n    enabled: true\n    max_test_files: 3\n");
    expect(file.warnings).toEqual([]);
    const resolved = resolveConfig({ repoFile: file.override });
    expect(resolved.config.review.tests).toEqual({ enabled: true, maxTestFiles: 3, reportUntested: true });
    expect(resolved.sources["review.tests.maxTestFiles"]).toBe("repoFile");
    expect(parseRepoFile(".sentryward.yaml", "review:\n  tests:\n    max_test_files: 50\n").warnings).not.toEqual([]);
  });
});
