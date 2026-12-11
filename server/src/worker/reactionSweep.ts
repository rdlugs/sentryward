import type { Prisma } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";
import { isNotFound } from "../review/forge/http.ts";
import type { FindingReactions, ForgeFeedback, ForgeThreads } from "../review/forge/types.ts";
import { adapterForConnection } from "../services/forge.ts";

// Reads 👍/👎 on Sentryward's inline comments into Finding.reactionsUp/Down:
// implicit feedback for the acceptance stats and weak rule-suggestion
// evidence. Neither forge sends a hook every connection has for reactions, so
// they are polled: once a change has gone quiet, again a day later while it is
// open, and one last time after it closes or merges (people react after the
// last push). A change closed long ago, or open but abandoned, is left alone.

const QUIET_MS = 60 * 60 * 1000;
const REREAD_MS = 24 * 60 * 60 * 1000;
// After a close, the final read must happen within this; then the change is done.
const CLOSED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
// An open change no run has touched for this long is taken as abandoned.
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// A change is tried at most this often. A read that keeps failing (a token that
// lost access, an outage) would otherwise head every batch, as its findings
// stay unread, and starve the rest.
const RETRY_MS = 60 * 60 * 1000;

type SweepForge = Pick<ForgeFeedback, "listFindingReactions" | "reactorCanWrite"> & Pick<ForgeThreads, "isSelfLogin">;

export interface ReactionSweepOptions {
  now?: Date;
  batchSize?: number;
  // Checked before each change: the worker stops the sweep when it shuts down.
  shouldStop?: () => boolean;
  // Tests pass a stub; the worker builds one from the repository's connection.
  forgeFor?: (connection: Parameters<typeof adapterForConnection>[0]) => SweepForge;
}

export interface ReactionSweepResult {
  checked: number;
  // Findings whose counts changed.
  updated: number;
  failed: number;
}

export async function sweepReactions({
  now = new Date(),
  batchSize = 25,
  forgeFor = adapterForConnection,
  shouldStop = () => false,
}: ReactionSweepOptions = {}): Promise<ReactionSweepResult> {
  const quiet = new Date(now.getTime() - QUIET_MS);
  const reread = new Date(now.getTime() - REREAD_MS);
  const closedCutoff = new Date(now.getTime() - CLOSED_WINDOW_MS);
  const activeCutoff = new Date(now.getTime() - ACTIVE_WINDOW_MS);
  const retryCutoff = new Date(now.getTime() - RETRY_MS);
  // Only findings that have an inline comment can carry reactions. A change a
  // review is queued or running for, or ran recently, is busy: its threads are
  // still moving, and the next quiet pass reads them. A closed change without a
  // close time (recorded before it was kept) goes by when it was last checked.
  const candidates = await prisma.$queryRaw<{ repository_id: string; number: number }[]>`
    SELECT p.repository_id, p.number
    FROM posted_findings p
    JOIN findings f ON f.repository_id = p.repository_id AND f.number = p.number AND f.fingerprint = p.fingerprint
    JOIN repositories r ON r.id = p.repository_id
    JOIN forge_connections c ON c.id = r.connection_id
    LEFT JOIN change_states s ON s.repository_id = p.repository_id AND s.number = p.number
    WHERE r.enabled AND r.access_lost_at IS NULL AND c.credentials_rejected_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM review_jobs j
        WHERE j.repository_id = p.repository_id AND j.number = p.number AND j.trial = false
          AND (j.status IN ('queued', 'running') OR j.created_at >= ${quiet})
      )
    GROUP BY p.repository_id, p.number, s.state, s.closed_at, s.checked_at
    HAVING (max(f.reactions_tried_at) IS NULL OR max(f.reactions_tried_at) < ${retryCutoff})
      AND CASE WHEN s.state IN ('closed', 'merged') THEN
        coalesce(s.closed_at, s.checked_at) >= ${closedCutoff}
        AND (bool_or(f.reactions_read_at IS NULL) OR min(f.reactions_read_at) < coalesce(s.closed_at, s.checked_at))
      ELSE
        max(f.last_seen_at) >= ${activeCutoff}
        AND (bool_or(f.reactions_read_at IS NULL) OR min(f.reactions_read_at) < ${reread})
      END
    ORDER BY min(f.reactions_read_at) NULLS FIRST
    LIMIT ${batchSize}
  `;
  const result: ReactionSweepResult = { checked: 0, updated: 0, failed: 0 };
  if (!candidates.length) return result;

  const repos = await prisma.repository.findMany({
    where: { id: { in: [...new Set(candidates.map((row) => row.repository_id))] } },
    include: { connection: true },
  });
  const byId = new Map(repos.map((repo) => [repo.id, repo]));
  // One permission lookup per person and repository for the whole batch: the
  // same reviewers react across a repository's changes.
  const canWrite = new Map<string, Promise<boolean>>();
  for (const { repository_id: repositoryId, number } of candidates) {
    if (shouldStop()) break;
    const repo = byId.get(repositoryId);
    // Deleted since the candidate query: its findings went with it.
    if (!repo) continue;
    try {
      const forge = forgeFor(repo.connection);
      const posted = await prisma.postedFinding.findMany({ where: { repositoryId, number }, select: { fingerprint: true } });
      const fingerprints = new Set(posted.map((row) => row.fingerprint));
      const { reactions, read } = await forge.listFindingReactions({ project: repo.fullPath, number }, fingerprints);
      const counts = await countAllowed(reactions, (reactor) => {
        const key = `${repositoryId}|${reactor.login.toLowerCase()}`;
        if (!canWrite.has(key)) canWrite.set(key, forge.reactorCanWrite(repo.fullPath, reactor));
        return canWrite.get(key)!;
      }, (login) => forge.isSelfLogin(login));
      result.checked++;
      result.updated += await store(repositoryId, number, fingerprints, read, counts, now);
    } catch (err) {
      if (isNotFound(err)) {
        // The change is gone for good (a comment that is gone is the
        // adapter's to skip): keep the counts read last and stop asking.
        result.checked++;
        await touch(repositoryId, number, { reactionsReadAt: now, reactionsTriedAt: now }).catch(() => undefined);
        continue;
      }
      // Anything else is asked again once RETRY_MS has passed.
      result.failed++;
      await touch(repositoryId, number, { reactionsTriedAt: now }).catch(() => undefined);
      // A constant format string: the path is forge-provided text.
      console.error("[reactions] could not read %s#%d", repo.fullPath, number, err);
    }
  }
  return result;
}

export interface ReactionCounts {
  up: number;
  down: number;
}

// Distinct people per direction, leaving out bots, Sentryward itself and
// anyone who cannot push. Someone who gave both counts once each way. Bots and
// self are dropped before the permission lookup, which may cost a forge call.
export async function countAllowed(
  reactions: FindingReactions[],
  allowed: (reactor: FindingReactions["reactions"][number]) => Promise<boolean>,
  isSelf: (login: string) => boolean,
): Promise<Map<string, ReactionCounts>> {
  const out = new Map<string, ReactionCounts>();
  for (const { fingerprint, reactions: given } of reactions) {
    const up = new Set<string>();
    const down = new Set<string>();
    for (const reactor of given) {
      if (reactor.bot || isSelf(reactor.login)) continue;
      if (!(await allowed(reactor))) continue;
      (reactor.up ? up : down).add(reactor.login.toLowerCase());
    }
    if (up.size || down.size) out.set(fingerprint, { up: up.size, down: down.size });
  }
  return out;
}

// Findings rows are locked in id order before any is written, here and in
// worker/ruleSuggestions.ts, which locks evidence the same way: two
// transactions touching the same change cannot then wait on each other.
async function lockChange(tx: Prisma.TransactionClient, repositoryId: string, number: number, fingerprints?: string[]): Promise<string[]> {
  const rows = fingerprints
    ? await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM findings
        WHERE repository_id = ${repositoryId}::uuid AND number = ${number} AND fingerprint = ANY(${fingerprints}::text[])
        ORDER BY id FOR NO KEY UPDATE
      `
    : await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM findings
        WHERE repository_id = ${repositoryId}::uuid AND number = ${number}
        ORDER BY id FOR NO KEY UPDATE
      `;
  return rows.map((row) => row.id);
}

// Stamps every finding of the change, read or not.
async function touch(
  repositoryId: string,
  number: number,
  data: { reactionsReadAt?: Date; reactionsTriedAt: Date },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const ids = await lockChange(tx, repositoryId, number);
    if (ids.length) await tx.finding.updateMany({ where: { id: { in: ids } }, data });
  });
}

// Replaces the counts of the findings the forge answered for (`read`): one
// absent from `counts` has no reactions left. The rest keep theirs, but every
// posted finding is stamped as read, so a change past the forge's cap is not
// asked again before the next reread. Returns how many findings' counts
// changed.
async function store(
  repositoryId: string,
  number: number,
  fingerprints: Set<string>,
  read: Set<string>,
  counts: Map<string, ReactionCounts>,
  now: Date,
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const ids = await lockChange(tx, repositoryId, number, [...fingerprints]);
    if (!ids.length) return 0;
    const before = await tx.finding.findMany({
      where: { id: { in: ids } },
      select: { id: true, fingerprint: true, reactionsUp: true, reactionsDown: true },
    });
    const changed = before.flatMap((row) => {
      if (!read.has(row.fingerprint)) return [];
      const next = counts.get(row.fingerprint) ?? { up: 0, down: 0 };
      return next.up !== row.reactionsUp || next.down !== row.reactionsDown ? [{ id: row.id, ...next }] : [];
    });
    for (const row of changed) {
      await tx.finding.update({ where: { id: row.id }, data: { reactionsUp: row.up, reactionsDown: row.down } });
    }
    await tx.finding.updateMany({ where: { id: { in: ids } }, data: { reactionsReadAt: now, reactionsTriedAt: now } });
    return changed.length;
  });
}
