import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.ts";
import type { Prisma } from "../src/generated/prisma/client.ts";
import { ForgeError } from "../src/review/forge/http.ts";
import type { FindingReaction, FindingReactions } from "../src/review/forge/types.ts";
import { countAllowed, sweepReactions } from "../src/worker/reactionSweep.ts";
import { createUser } from "./helpers/users.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const now = new Date("2026-12-11T12:00:00Z");
const quiet = new Date(now.getTime() - 2 * HOUR_MS);

let repoId: string;

async function finding(number: number, fingerprint: string, data: Partial<Prisma.FindingUncheckedCreateInput> = {}, posted = true) {
  const row = await prisma.finding.create({
    data: {
      repositoryId: repoId,
      number,
      fingerprint,
      title: `Finding ${fingerprint}`,
      file: "src/app.ts",
      startLine: 1,
      severity: "major",
      category: "bug",
      kind: "issue",
      changeTitle: `Change ${number}`,
      lastSeenAt: quiet,
      ...data,
    },
  });
  if (posted) {
    await prisma.postedFinding.create({ data: { repositoryId: repoId, number, fingerprint, forgeCommentId: `c-${fingerprint}` } });
  }
  return row;
}

const reaction = (login: string, up: boolean, extra: Partial<FindingReaction> = {}): FindingReaction => ({ login, up, bot: false, ...extra });

// A forge answering from a table by change number, recording what it was asked.
function stubForge(byNumber: Record<number, FindingReactions[] | Error>, writers = new Set(["alice", "bob", "carol"])) {
  const asked: number[] = [];
  const permissionChecks: string[] = [];
  const forge = {
    listFindingReactions: async (ref: { number: number }) => {
      asked.push(ref.number);
      const answer = byNumber[ref.number] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    reactorCanWrite: async (_project: string, reactor: FindingReaction) => {
      permissionChecks.push(reactor.login);
      return writers.has(reactor.login);
    },
    isSelfLogin: (login: string | undefined) => login === "sentryward",
  };
  return { forgeFor: () => forge, asked, permissionChecks };
}

const counts = async (number: number) =>
  (
    await prisma.finding.findMany({
      where: { number },
      orderBy: { fingerprint: "asc" },
      select: { fingerprint: true, reactionsUp: true, reactionsDown: true, reactionsReadAt: true },
    })
  ).map((row) => [row.fingerprint, row.reactionsUp, row.reactionsDown, row.reactionsReadAt?.toISOString() ?? null]);

beforeEach(async () => {
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
  const { workspace } = await createUser();
  const connection = await prisma.forgeConnection.create({
    data: { workspaceId: workspace.id, provider: "github", host: "github.com", kind: "token", accountLogin: "sentryward" },
  });
  const repo = await prisma.repository.create({
    data: {
      connectionId: connection.id,
      provider: "github",
      host: "github.com",
      fullPath: "acme/web",
      externalId: "1",
      defaultBranch: "main",
      enabled: true,
    },
  });
  repoId = repo.id;
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("countAllowed", () => {
  it("counts distinct people with write access per direction, leaving out bots and Sentryward", async () => {
    const checked: string[] = [];
    const result = await countAllowed(
      [
        {
          fingerprint: "fp1",
          reactions: [
            reaction("alice", true),
            reaction("Alice", true),
            reaction("alice", false),
            reaction("ci", true, { bot: true }),
            reaction("sentryward", false),
            reaction("eve", false),
          ],
        },
        { fingerprint: "fp2", reactions: [reaction("eve", true)] },
      ],
      async (reactor) => {
        checked.push(reactor.login);
        return reactor.login.toLowerCase() !== "eve";
      },
      (login) => login === "sentryward",
    );
    expect(Object.fromEntries(result)).toEqual({ fp1: { up: 1, down: 1 } });
    // Bots and self never cost a permission lookup.
    expect(checked).not.toContain("ci");
    expect(checked).not.toContain("sentryward");
  });
});

describe("sweepReactions", () => {
  it("reads quiet changes, stores counts and skips busy ones", async () => {
    await finding(1, "fp-a");
    await finding(1, "fp-b");
    await finding(2, "fp-busy");
    await prisma.reviewJob.create({
      data: { repositoryId: repoId, number: 2, headSha: "h", trigger: "manual", status: "running", createdAt: quiet },
    });
    // Never posted inline: nothing to react to.
    await finding(3, "fp-summary-only", {}, false);

    const { forgeFor, asked } = stubForge({
      1: [{ fingerprint: "fp-a", reactions: [reaction("alice", true), reaction("bob", true), reaction("carol", false)] }],
    });
    expect(await sweepReactions({ now, forgeFor })).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(asked).toEqual([1]);
    expect(await counts(1)).toEqual([
      ["fp-a", 2, 1, now.toISOString()],
      ["fp-b", 0, 0, now.toISOString()],
    ]);
  });

  it("reads an open change again after a day, and drops a reaction taken back", async () => {
    await finding(1, "fp-a", { reactionsUp: 1, reactionsReadAt: new Date(now.getTime() - 2 * HOUR_MS) });
    const { forgeFor, asked } = stubForge({});

    // Read two hours ago: not due.
    expect(await sweepReactions({ now, forgeFor })).toEqual({ checked: 0, updated: 0, failed: 0 });

    const later = new Date(now.getTime() + DAY_MS);
    expect(await sweepReactions({ now: later, forgeFor })).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(asked).toEqual([1]);
    expect(await counts(1)).toEqual([["fp-a", 0, 0, later.toISOString()]]);
  });

  it("reads a closed change once more after it closed, then leaves it", async () => {
    const closedAt = new Date(now.getTime() - HOUR_MS);
    await finding(1, "fp-a", { reactionsReadAt: new Date(now.getTime() - 3 * HOUR_MS) });
    await prisma.changeState.create({ data: { repositoryId: repoId, number: 1, state: "merged", closedAt } });
    const { forgeFor, asked } = stubForge({ 1: [{ fingerprint: "fp-a", reactions: [reaction("alice", false)] }] });

    expect((await sweepReactions({ now, forgeFor })).checked).toBe(1);
    expect(await counts(1)).toEqual([["fp-a", 0, 1, now.toISOString()]]);
    // Read since the close: done, even a day later.
    expect((await sweepReactions({ now: new Date(now.getTime() + DAY_MS), forgeFor })).checked).toBe(0);
    expect(asked).toEqual([1]);
  });

  it("leaves changes closed long ago and open changes nothing has touched in a month", async () => {
    await finding(1, "fp-old-close");
    await prisma.changeState.create({
      data: { repositoryId: repoId, number: 1, state: "closed", closedAt: new Date(now.getTime() - 20 * DAY_MS) },
    });
    await finding(2, "fp-abandoned", { lastSeenAt: new Date(now.getTime() - 40 * DAY_MS) });
    const { forgeFor, asked } = stubForge({});

    expect(await sweepReactions({ now, forgeFor })).toEqual({ checked: 0, updated: 0, failed: 0 });
    expect(asked).toEqual([]);
  });

  it("checks each person's access once per repository across a batch", async () => {
    await finding(1, "fp-a");
    await finding(2, "fp-b");
    const { forgeFor, permissionChecks } = stubForge({
      1: [{ fingerprint: "fp-a", reactions: [reaction("alice", true), reaction("eve", true)] }],
      2: [{ fingerprint: "fp-b", reactions: [reaction("alice", false), reaction("eve", false)] }],
    });

    await sweepReactions({ now, forgeFor });
    expect(permissionChecks.sort()).toEqual(["alice", "eve"]);
    expect(await counts(1)).toEqual([["fp-a", 1, 0, now.toISOString()]]);
    expect(await counts(2)).toEqual([["fp-b", 0, 1, now.toISOString()]]);
  });

  it("goes on past a failing change, asks it again next pass, and stops asking about one the forge no longer has", async () => {
    await finding(1, "fp-flaky");
    await finding(2, "fp-gone", { reactionsUp: 2 });
    await finding(3, "fp-ok");
    const { forgeFor } = stubForge({
      1: new ForgeError(502, "Bad gateway"),
      2: new ForgeError(404, "Not Found"),
      3: [{ fingerprint: "fp-ok", reactions: [reaction("bob", true)] }],
    });

    expect(await sweepReactions({ now, forgeFor })).toEqual({ checked: 2, updated: 1, failed: 1 });
    expect(await counts(1)).toEqual([["fp-flaky", 0, 0, null]]);
    // Counts kept as last read.
    expect(await counts(2)).toEqual([["fp-gone", 2, 0, now.toISOString()]]);
    expect(await counts(3)).toEqual([["fp-ok", 1, 0, now.toISOString()]]);
  });
});
