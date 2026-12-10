import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import RE2 from "re2";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/app.ts";
import { prisma } from "../src/lib/prisma.ts";
import { combinedRulesError, MAX_RULES, ruleSchema } from "../src/review/config/schema.ts";
import { getLibraryRule, listLibraryRules, listPacks, loadCatalog } from "../src/review/library/catalog.ts";
import { toRule } from "../src/review/library/schema.ts";
import { ruleApplies } from "../src/review/rules.ts";
import { addMember, createTeam, createUser, inWorkspace } from "./helpers/users.ts";

let workspaceId: string;
let userId: string;
let cookie: string;

async function githubRepo(fullPath = "acme/web", externalId = "900", inWorkspaceId = workspaceId) {
  const connection =
    (await prisma.forgeConnection.findFirst({ where: { workspaceId: inWorkspaceId } })) ??
    (await prisma.forgeConnection.create({
      data: { workspaceId: inWorkspaceId, provider: "github", host: "github.com", kind: "github_app", installationId: "55", accountLogin: "acme" },
    }));
  return prisma.repository.create({
    data: { connectionId: connection.id, provider: "github", host: "github.com", fullPath, externalId, defaultBranch: "main", enabled: true },
  });
}

const globalSettings = async () => (await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).reviewSettings as { rules?: { id: string }[] };

beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  const created = await createUser();
  workspaceId = created.workspace.id;
  userId = created.user.id;
  cookie = created.cookie;
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("catalog", () => {
  it("loads every pack with unique rule ids", () => {
    const rules = listLibraryRules();
    expect(rules.length).toBeGreaterThan(0);
    expect(new Set(rules.map((rule) => rule.id)).size).toBe(rules.length);
    expect(listPacks().flatMap((pack) => pack.ruleIds)).toEqual(rules.map((rule) => rule.id));
  });

  it("copies each rule as a rule the settings forms would accept", () => {
    for (const rule of listLibraryRules()) {
      expect(ruleSchema.safeParse(toRule(rule)).success, rule.id).toBe(true);
    }
  });

  it("keeps each pack addable on its own, within the rule limits", () => {
    for (const pack of listPacks()) {
      const rules = pack.ruleIds.map((id) => toRule(listLibraryRules().find((rule) => rule.id === id)!));
      expect(rules.length).toBeLessThanOrEqual(MAX_RULES);
      expect(combinedRulesError(rules), pack.id).toBeUndefined();
    }
  });

  // A pattern is checked without a model, so one with no paths would flag
  // docs, changelogs and its own pack file wherever it is added.
  it("limits every pattern rule to some paths", () => {
    for (const rule of listLibraryRules()) {
      if (rule.rule.pattern !== undefined) expect(rule.rule.paths?.length, rule.id).toBeTruthy();
    }
  });

  it("flags disabled TLS checks in code and deploy config, not in docs or tests", () => {
    const rule = toRule(getLibraryRule("no-disabled-tls-verification")!);
    for (const path of ["src/http.ts", "app/client.py", "Dockerfile", "docker/Dockerfile.prod", ".env", "docker-compose.yml", ".github/workflows/ci.yml"]) {
      expect(ruleApplies(rule, path), path).toBe(true);
    }
    for (const path of ["README.md", "CHANGELOG.md", "server/src/review/library/packs/security.yaml", "src/http.test.ts", "web/app.spec.tsx", "config/app.yml"]) {
      expect(ruleApplies(rule, path), path).toBe(false);
    }
    const pattern = new RE2(rule.pattern!);
    for (const line of ['process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";', "ENV NODE_TLS_REJECT_UNAUTHORIZED 0", '  NODE_TLS_REJECT_UNAUTHORIZED: "0"']) {
      expect(pattern.test(line), line).toBe(true);
    }
    for (const line of ["NODE_TLS_REJECT_UNAUTHORIZED=1", 'if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") warn();', "delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;"]) {
      expect(pattern.test(line), line).toBe(false);
    }
  });

  describe("refusing bad pack files", () => {
    const write = (files: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), "packs-"));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      return { url: pathToFileURL(`${dir}/`), cleanup: () => rmSync(dir, { recursive: true }) };
    };
    const pack = (id: string, ruleId: string, extra = "") => `
id: ${id}
title: T
description: D
rules:
  - id: ${ruleId}
    version: 1
    title: T
    why: W
    instructions: Do the thing.
    severity: minor
${extra}`;

    it("rejects a pattern RE2 cannot compile", () => {
      const { url, cleanup } = write({ "a.yaml": pack("a", "r1", "    pattern: '(?=x)'\n") });
      try {
        expect(() => loadCatalog(url)).toThrow(/a\.yaml: rules\.0\.pattern/);
      } finally {
        cleanup();
      }
    });

    it("rejects a rule id used by two packs", () => {
      const { url, cleanup } = write({ "a.yaml": pack("a", "same"), "b.yaml": pack("b", "same") });
      try {
        expect(() => loadCatalog(url)).toThrow(/rule id same is already used in pack a/);
      } finally {
        cleanup();
      }
    });

    it("rejects an unknown language and a pack id that does not match its file", () => {
      const language = write({ "a.yaml": pack("a", "r1", "    languages: [klingon]\n") });
      const named = write({ "a.yaml": pack("b", "r1") });
      try {
        expect(() => loadCatalog(language.url)).toThrow(/languages/);
        expect(() => loadCatalog(named.url)).toThrow(/must match the file name/);
      } finally {
        language.cleanup();
        named.cleanup();
      }
    });
  });
});

describe("browsing", () => {
  it("needs a signed-in user", async () => {
    expect((await request(app).get("/api/rules/library")).status).toBe(401);
  });

  it("lists rules a page at a time with facets and packs", async () => {
    const res = await request(app).get("/api/rules/library").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(listLibraryRules().length);
    expect(res.body.rules).toHaveLength(Math.min(res.body.pageSize, res.body.total));
    expect(res.body.packs.map((pack: { id: string }) => pack.id)).toContain("security");
    expect(res.body.facets.severity.critical).toBeGreaterThan(0);
    expect(res.body.rules.every((rule: { why: string }) => rule.why.length > 0)).toBe(true);
    const second = await request(app).get("/api/rules/library?page=2").set("Cookie", cookie);
    expect(second.body.rules[0].id).not.toBe(res.body.rules[0].id);
  });

  it("filters by severity, pack, plug and play and text", async () => {
    const critical = await request(app).get("/api/rules/library?severity=critical").set("Cookie", cookie);
    expect(critical.body.rules.every((rule: { severity: string }) => rule.severity === "critical")).toBe(true);
    // The severity facet still counts the other severities, so they stay pickable.
    expect(critical.body.facets.severity.minor).toBeGreaterThan(0);

    const pack = await request(app).get("/api/rules/library?pack=go").set("Cookie", cookie);
    expect(pack.body.total).toBe(listPacks().find((p) => p.id === "go")!.ruleIds.length);

    const plug = await request(app).get("/api/rules/library?plugAndPlay=true").set("Cookie", cookie);
    expect(plug.body.rules.every((rule: { plugAndPlay: boolean }) => rule.plugAndPlay)).toBe(true);

    const text = await request(app).get("/api/rules/library?q=TLS").set("Cookie", cookie);
    expect(text.body.rules.map((rule: { id: string }) => rule.id)).toEqual(["no-disabled-tls-verification"]);
  });

  it("keeps rules for any language under a language filter", async () => {
    const res = await request(app).get("/api/rules/library?language=python").set("Cookie", cookie);
    const ids = new Set<string>();
    for (let page = 1; page <= Math.ceil(res.body.total / res.body.pageSize); page++) {
      const body = (await request(app).get(`/api/rules/library?language=python&page=${page}`).set("Cookie", cookie)).body;
      for (const rule of body.rules) {
        expect(rule.languages.length === 0 || rule.languages.includes("python")).toBe(true);
        ids.add(rule.id);
      }
    }
    expect(ids.has("python-no-bare-except")).toBe(true);
    expect(ids.has("no-secrets-in-logs")).toBe(true);
    expect(ids.has("go-check-errors")).toBe(false);
  });

  it("shows a rule's detail, and 404 for an unknown one", async () => {
    const res = await request(app).get("/api/rules/library/python-no-bare-except").set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ id: "python-no-bare-except", pack: "python", hasPattern: true, paths: ["**/*.py"], addedTo: [] });
    expect(res.body.rule.why).toBeTruthy();
    expect((await request(app).get("/api/rules/library/nope").set("Cookie", cookie)).status).toBe(404);
  });

  it("lists packs with their rules", async () => {
    const res = await request(app).get("/api/rules/library/packs").set("Cookie", cookie);
    const security = res.body.packs.find((pack: { id: string }) => pack.id === "security");
    expect(security.featured).toBe(true);
    expect(security.rules.length).toBe(security.ruleCount);
  });
});

describe("adding a rule", () => {
  const add = (id: string, targets: unknown[], as = cookie) =>
    request(app).post(`/api/rules/library/${id}/add`).set("Cookie", as).send({ targets });

  it("copies the rule into the global settings and shows where it was added", async () => {
    const res = await add("no-secrets-in-logs", ["global"]);
    expect(res.status).toBe(200);
    expect(res.body.added).toEqual(["global"]);
    expect(res.body.rule.addedTo).toEqual([expect.objectContaining({ targetKey: "global", label: "Global", libraryVersion: 1 })]);
    const rules = (await globalSettings()).rules!;
    expect(rules).toEqual([toRule(listLibraryRules().find((rule) => rule.id === "no-secrets-in-logs")!)]);
    const adoption = await prisma.libraryRuleAdoption.findFirstOrThrow({ where: { workspaceId } });
    expect(adoption).toMatchObject({ targetKey: "global", ruleId: "no-secrets-in-logs", libraryVersion: 1, addedById: userId, repositoryId: null });

    const again = await add("no-secrets-in-logs", ["global"]);
    expect(again.status).toBe(400);
    expect(again.body.errors["rule.id"]).toBeDefined();
  });

  it("stops showing a copy as added once it is removed from the settings", async () => {
    await add("no-secrets-in-logs", ["global"]);
    await prisma.workspace.update({ where: { id: workspaceId }, data: { reviewSettings: { rules: [] } } });
    const res = await request(app).get("/api/rules/library/no-secrets-in-logs").set("Cookie", cookie);
    expect(res.body.rule.addedTo).toEqual([]);
    // Adding it again works and keeps one adoption row.
    expect((await add("no-secrets-in-logs", ["global"])).status).toBe(200);
    expect(await prisma.libraryRuleAdoption.count()).toBe(1);
  });

  it("adds to a repository's own settings, but not one following the global config", async () => {
    const repo = await githubRepo();
    const following = await add("go-check-errors", [{ repositoryId: repo.id }]);
    expect(following.status).toBe(409);

    await prisma.repository.update({ where: { id: repo.id }, data: { followGlobal: false } });
    const res = await add("go-check-errors", [{ repositoryId: repo.id }]);
    expect(res.status).toBe(200);
    expect(res.body.rule.addedTo).toEqual([expect.objectContaining({ targetKey: repo.id, label: "acme/web", path: null })]);
    expect((await prisma.repository.findUniqueOrThrow({ where: { id: repo.id } })).settings).toMatchObject({
      rules: [expect.objectContaining({ id: "go-check-errors" })],
    });
  });

  it("adds to a folder's settings", async () => {
    const repo = await githubRepo();
    await prisma.repository.update({
      where: { id: repo.id },
      data: { followGlobal: false, directories: [{ path: "services/api", settings: {} }] },
    });
    const missing = await add("go-check-errors", [{ repositoryId: repo.id, path: "services/web" }]);
    expect(missing.status).toBe(404);

    const res = await add("go-check-errors", [{ repositoryId: repo.id, path: "./services/api/" }]);
    expect(res.status).toBe(200);
    expect(res.body.rule.addedTo).toEqual([
      expect.objectContaining({ targetKey: `${repo.id}:services/api`, path: "services/api", label: "acme/web · services/api" }),
    ]);
    const saved = await prisma.repository.findUniqueOrThrow({ where: { id: repo.id } });
    expect(saved.directories).toEqual([{ path: "services/api", settings: { rules: [expect.objectContaining({ id: "go-check-errors" })] } }]);
  });

  it("refuses a repository rule that a global rule would push out", async () => {
    await add("go-check-errors", ["global"]);
    const repo = await githubRepo();
    await prisma.repository.update({ where: { id: repo.id }, data: { followGlobal: false } });
    const res = await add("go-check-errors", [{ repositoryId: repo.id }]);
    expect(res.status).toBe(400);
    expect(res.body.errors.rules).toBeDefined();
  });

  it("adds to several targets all or nothing", async () => {
    // acme/web still follows the global settings. Whichever repository is
    // added first (targets go in id order), the transaction rolls back.
    const repo = await githubRepo();
    const other = await githubRepo("acme/api", "901");
    await prisma.repository.update({ where: { id: other.id }, data: { followGlobal: false } });
    const res = await add("go-check-errors", [{ repositoryId: other.id }, { repositoryId: repo.id }]);
    expect(res.status).toBe(409);
    expect((await prisma.repository.findUniqueOrThrow({ where: { id: other.id } })).settings).toEqual({});
    expect(await prisma.libraryRuleAdoption.count()).toBe(0);

    await prisma.repository.updateMany({ data: { followGlobal: false } });
    const ok = await add("go-wrap-errors", [{ repositoryId: other.id }, { repositoryId: repo.id }, { repositoryId: repo.id }]);
    expect(ok.status).toBe(200);
    expect(ok.body.added).toHaveLength(2);
    expect(await prisma.libraryRuleAdoption.count()).toBe(2);
  });

  it("refuses targets that overlap, writing nothing", async () => {
    const repo = await githubRepo();
    await prisma.repository.update({
      where: { id: repo.id },
      data: { followGlobal: false, directories: [{ path: "services/api", settings: {} }] },
    });

    const withGlobal = await add("go-check-errors", ["global", { repositoryId: repo.id, path: "services/api" }]);
    expect(withGlobal.status).toBe(400);
    expect(withGlobal.body.errors.targets[0]).toContain("Global");

    const withFolder = await add("go-check-errors", [{ repositoryId: repo.id }, { repositoryId: repo.id, path: "services/api" }]);
    expect(withFolder.status).toBe(400);
    expect(withFolder.body.errors.targets[0]).toContain("folders");

    expect((await globalSettings()).rules).toBeUndefined();
    const saved = await prisma.repository.findUniqueOrThrow({ where: { id: repo.id } });
    expect(saved.settings).toEqual({});
    expect(saved.directories).toEqual([{ path: "services/api", settings: {} }]);
    expect(await prisma.libraryRuleAdoption.count()).toBe(0);
  });

  it("does not add to another workspace's repository", async () => {
    const other = await createUser("other@example.com");
    const foreign = await githubRepo("other/repo", "999", other.workspace.id);
    await prisma.repository.update({ where: { id: foreign.id }, data: { followGlobal: false } });
    const res = await add("go-check-errors", [{ repositoryId: foreign.id }]);
    expect(res.status).toBe(404);
    expect((await prisma.repository.findUniqueOrThrow({ where: { id: foreign.id } })).settings).toEqual({});
  });

  it("lets members browse but only admins add", async () => {
    const team = await createTeam(userId);
    const member = await createUser("member@example.com");
    await addMember(team.id, member.user.id, "member");
    const browse = await request(app).get("/api/rules/library").set("Cookie", member.cookie).set(...inWorkspace(team.id));
    expect(browse.status).toBe(200);
    const refused = await request(app)
      .post("/api/rules/library/no-secrets-in-logs/add")
      .set("Cookie", member.cookie)
      .set(...inWorkspace(team.id))
      .send({ targets: ["global"] });
    expect(refused.status).toBe(403);
    const pack = await request(app)
      .post("/api/rules/library/packs/security/add")
      .set("Cookie", member.cookie)
      .set(...inWorkspace(team.id))
      .send({ target: "global" });
    expect(pack.status).toBe(403);
  });

  it("404s an unknown rule and 400s an empty target list", async () => {
    expect((await add("nope", ["global"])).status).toBe(404);
    const empty = await add("no-secrets-in-logs", []);
    expect(empty.status).toBe(400);
    expect(empty.body.errors.targets).toBeDefined();
  });
});

describe("adding a pack", () => {
  const addPack = (pack: string, body: object) => request(app).post(`/api/rules/library/packs/${pack}/add`).set("Cookie", cookie).send(body);
  const securityIds = () => listPacks().find((pack) => pack.id === "security")!.ruleIds;

  it("adds every rule but those left out, and skips those already there", async () => {
    const [first, second, ...rest] = securityIds();
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { reviewSettings: { rules: [{ id: first!, description: "Our own version.", severity: "minor" }] } },
    });
    const res = await addPack("security", { target: "global", exclude: [second] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ targetKey: "global", added: rest, alreadyPresent: [first], inherited: [] });
    const rules = (await globalSettings()).rules!;
    expect(rules.map((rule) => rule.id)).toEqual([first, ...rest]);
    // The workspace's own rule with that id is kept as it was, and not counted as a copy.
    expect(rules[0]).toMatchObject({ description: "Our own version." });
    expect((await prisma.libraryRuleAdoption.findMany()).map((row) => row.ruleId).sort()).toEqual([...rest].sort());
  });

  it("skips rules the global settings already hold when adding to a repository", async () => {
    const [first, ...rest] = securityIds();
    expect((await request(app).post(`/api/rules/library/${first}/add`).set("Cookie", cookie).send({ targets: ["global"] })).status).toBe(200);
    const repo = await githubRepo();
    await prisma.repository.update({ where: { id: repo.id }, data: { followGlobal: false } });

    const res = await addPack("security", { target: { repositoryId: repo.id } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ targetKey: repo.id, added: rest, alreadyPresent: [], inherited: [first] });
    const saved = (await prisma.repository.findUniqueOrThrow({ where: { id: repo.id } })).settings as { rules: { id: string }[] };
    expect(saved.rules.map((rule) => rule.id)).toEqual(rest);
  });

  it("skips rules the repository already holds when adding to one of its folders", async () => {
    const [first, ...rest] = securityIds();
    const repo = await githubRepo();
    await prisma.repository.update({
      where: { id: repo.id },
      data: {
        followGlobal: false,
        settings: { rules: [{ id: first!, description: "Our own version.", severity: "minor" }] },
        directories: [{ path: "services/api", settings: {} }],
      },
    });

    const res = await addPack("security", { target: { repositoryId: repo.id, path: "services/api" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ targetKey: `${repo.id}:services/api`, added: rest, alreadyPresent: [], inherited: [first] });
    const saved = await prisma.repository.findUniqueOrThrow({ where: { id: repo.id } });
    const folder = (saved.directories as { settings: { rules: { id: string }[] } }[])[0]!;
    expect(folder.settings.rules.map((rule) => rule.id)).toEqual(rest);
  });

  it("writes nothing when the pack would break the rule limit", async () => {
    const own = Array.from({ length: MAX_RULES - 1 }, (_, i) => ({ id: `own-${i}`, description: "Rule.", severity: "minor", pattern: "x" }));
    await prisma.workspace.update({ where: { id: workspaceId }, data: { reviewSettings: { rules: own } } });
    const res = await addPack("security", { target: "global" });
    expect(res.status).toBe(400);
    expect(res.body.errors.rules[0]).toContain(`${MAX_RULES}`);
    expect((await globalSettings()).rules).toHaveLength(MAX_RULES - 1);
    expect(await prisma.libraryRuleAdoption.count()).toBe(0);
  });

  it("404s an unknown pack and refuses leaving every rule out", async () => {
    expect((await addPack("nope", { target: "global" })).status).toBe(404);
    const res = await addPack("security", { target: "global", exclude: securityIds() });
    expect(res.status).toBe(400);
    expect(res.body.errors.exclude).toBeDefined();
  });
});
