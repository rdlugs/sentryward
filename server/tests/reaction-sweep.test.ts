import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma.ts";
import type { Prisma } from "../src/generated/prisma/client.ts";
import { ForgeError } from "../src/review/forge/http.ts";
import type { FindingReaction, FindingReactions } from "../src/review/forge/types.ts";
import { countAllowed, sweepReactions } from "../src/worker/reactionSweep.ts";
import { syncFindings } from "../src/worker/syncFindings.ts";
import { sampleResult } from "./helpers/result.ts";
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

// What the stub forge answers for one change: reactions for every fingerprint
// asked about, or only for `read` (a capped read), or an error.
type StubAnswer = FindingReactions[] | { reactions: FindingReactions[]; read: string[] } | Error;

// A forge answering from a table by change number, recording what it was asked.
function stubForge(byNumber: Record<number, StubAnswer>, writers = new Set(["alice", "bob", "carol"])) {
  const asked: number[] = [];
  const permissionChecks: string[] = [];
  const forge = {
    listFindingReactions: async (ref: { number: number }, fingerprints: Set<string>) => {
      asked.push(ref.number);
      const answer = byNumber[ref.number] ?? [];
      if (answer instanceof Error) throw answer;
      if (Array.isArray(answer)) return { reactions: answer, read: new Set(fingerprints) };
      return { reactions: answer.reactions, read: new Set(answer.read) };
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

    // The failure is tried again once the retry wait has passed, not before.
    const soon = new Date(now.getTime() + 30 * 60_000);
    expect(await sweepReactions({ now: soon, forgeFor })).toEqual({ checked: 0, updated: 0, failed: 0 });
    const later = new Date(now.getTime() + 2 * HOUR_MS);
    expect(await sweepReactions({ now: later, forgeFor })).toEqual({ checked: 0, updated: 0, failed: 1 });
  });

  it("does not let changes that keep failing hold back the rest of the queue", async () => {
    await finding(1, "fp-broken");
    await finding(2, "fp-ok", { reactionsReadAt: new Date(now.getTime() - 2 * DAY_MS) });
    const { forgeFor, asked } = stubForge({
      1: new ForgeError(403, "Forbidden"),
      2: [{ fingerprint: "fp-ok", reactions: [reaction("alice", true)] }],
    });

    // Unread first: the broken change takes the only slot.
    expect(await sweepReactions({ now, forgeFor, batchSize: 1 })).toEqual({ checked: 0, updated: 0, failed: 1 });
    const triedAt = await prisma.finding.findFirstOrThrow({ where: { number: 1 }, select: { reactionsTriedAt: true } });
    expect(triedAt.reactionsTriedAt?.toISOString()).toBe(now.toISOString());
    // Next pass it waits, and the other change is read.
    const next = new Date(now.getTime() + 10 * 60_000);
    expect(await sweepReactions({ now: next, forgeFor, batchSize: 1 })).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(asked).toEqual([1, 2]);
  });

  it("keeps the counts of findings a capped read did not reach, but marks them read", async () => {
    await finding(1, "fp-new");
    await finding(1, "fp-old", { reactionsUp: 3 });
    const { forgeFor } = stubForge({
      1: { reactions: [{ fingerprint: "fp-new", reactions: [reaction("bob", false)] }], read: ["fp-new"] },
    });

    expect(await sweepReactions({ now, forgeFor })).toEqual({ checked: 1, updated: 1, failed: 0 });
    expect(await counts(1)).toEqual([
      ["fp-new", 0, 1, now.toISOString()],
      ["fp-old", 3, 0, now.toISOString()],
    ]);
  });

  it("asks again about a person whose access check failed, rather than failing the rest of the batch", async () => {
    // Unread first: change 1 is read before change 2.
    await finding(1, "fp-a");
    await finding(2, "fp-b", { reactionsReadAt: new Date(now.getTime() - 2 * DAY_MS) });
    const answers: Record<number, FindingReactions[]> = {
      1: [{ fingerprint: "fp-a", reactions: [reaction("alice", true)] }],
      2: [{ fingerprint: "fp-b", reactions: [reaction("alice", true)] }],
    };
    let checks = 0;
    const forge = {
      listFindingReactions: async (ref: { number: number }, fingerprints: Set<string>) => ({
        reactions: answers[ref.number]!,
        read: new Set(fingerprints),
      }),
      // The forge fails the first lookup only.
      reactorCanWrite: async () => {
        if (checks++ === 0) throw new ForgeError(502, "Bad gateway");
        return true;
      },
      isSelfLogin: () => false,
    };

    expect(await sweepReactions({ now, forgeFor: () => forge })).toEqual({ checked: 1, updated: 1, failed: 1 });
    expect(checks).toBe(2);
    expect(await counts(1)).toEqual([["fp-a", 0, 0, null]]);
    expect(await counts(2)).toEqual([["fp-b", 1, 0, now.toISOString()]]);
  });

  it("stops between changes when asked to", async () => {
    await finding(1, "fp-a");
    await finding(2, "fp-b");
    const { forgeFor, asked } = stubForge({});
    let calls = 0;

    const result = await sweepReactions({ now, forgeFor, shouldStop: () => calls++ > 0 });
    expect(result.checked).toBe(1);
    expect(asked).toHaveLength(1);
  });
});

describe("locking", () => {
  const waitUntil = async (check: () => Promise<boolean>) => {
    for (let tries = 0; tries < 200; tries++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("timed out waiting");
  };

  it("has a review's finding sync lock a change's findings in id order, as the sweep does", async () => {
    const low = "00000000-0000-4000-8000-000000000001";
    const high = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    // The higher id is inserted first and has the first fingerprint, so a
    // sync that locked rows by insertion or index order would take it first.
    await finding(1, "fp-a", { id: high });
    await finding(1, "fp-b", { id: low });

    // Another transaction (the sweep, say) holds the lower row.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM findings WHERE id = ${low}::uuid FOR NO KEY UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 },
    );
    await holding;

    const result = { ...(await sampleResult()), findings: [], lifecycle: undefined };
    const sync = syncFindings({ repositoryId: repoId, number: 1, jobId: randomUUID(), result });
    await waitUntil(async () => {
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      return waiting > 0;
    });

    // The sync waits on the lower row without holding the higher one, so a
    // holder of the lower row may still take the higher one: no cycle.
    const taken = await prisma.$transaction((tx) =>
      tx.$queryRaw<{ id: string }[]>`SELECT id FROM findings WHERE id = ${high}::uuid FOR NO KEY UPDATE NOWAIT`,
    );
    expect(taken).toEqual([{ id: high }]);

    release();
    await holder;
    await sync;
  });
});
