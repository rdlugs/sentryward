import type { ChangedFile, Hotspot, Hunk } from "../core/models.ts";
import type { BlameRange, CommitInfo, FileCommitsOptions } from "../forge/types.ts";
import { estimateTokens } from "./budget.ts";
import { TEST_PATH } from "./chunk.ts";
import { CONTEXT_PRIORITY, type ContextBlock } from "./fileContext.ts";

// Git history as review context (review.history): who last changed the lines
// a change edits, the file's recent commits, and how busy the file is. Read at
// the base revision, since the lines a change edits or removes exist there and
// the head's own commits are the change itself. Best effort like the rest of
// the context: a failed read leaves that file's history out with a warning.
//
// Commit titles and author names are written by whoever pushed them, so they
// are shown inside <untrusted> and never reach the walkthrough: hotspots carry
// counts and short shas only.

// Where history comes from: the worker binds both to the base sha.
export interface HistorySource {
  fileHistory(path: string, options: FileCommitsOptions): Promise<CommitInfo[]>;
  blame(path: string, start: number, end: number): Promise<BlameRange[]>;
}

// Two forge calls per file, so a large change reads the files it changes most.
export const MAX_HISTORY_FILES = 10;
// GitLab returns the text of every blamed line, so one call covers at most
// this many old lines; edits further down the file go without blame.
const MAX_BLAME_SPAN = 2000;
const MAX_HUNK_COMMITS = 3;
const MAX_RECENT_COMMITS = 5;
const MAX_TITLE_CHARS = 120;
export const MAX_HOTSPOTS = 10;
// A file this busy in the window is worth naming in the walkthrough.
export const HOTSPOT_COMMITS = 10;
export const HOTSPOT_AUTHORS = 4;

const DAY_MS = 24 * 60 * 60 * 1000;

// By title alone, so a miss only loses the tag. "Revert" comes first: a
// revert of a fix is a revert.
const REVERT_TITLE = /^\s*revert\b|\bthis reverts commit [0-9a-f]{7,}/i;
const FIX_TITLE = /\b(?:fix(?:e[sd])?|bug(?:fix)?|hotfix|regression|security|cve-\d{4}-\d+)\b/i;

export type CommitKind = "fix" | "revert";

export function commitKind(title: string): CommitKind | undefined {
  if (REVERT_TITLE.test(title)) return "revert";
  if (FIX_TITLE.test(title)) return "fix";
  return undefined;
}

export interface HunkBlame {
  // Where the hunk starts in the new file, as its @@ header and the diff show.
  newStart: number;
  // Commits that last changed the old lines the hunk edits, most lines first.
  commits: { commit: CommitInfo; lines: number }[];
}

export interface FileHistory {
  path: string;
  // The path at the base revision: the old name of a renamed file.
  basePath: string;
  // Newest first, within the lookback window, at most maxCommits.
  commits: CommitInfo[];
  // Whether the window may hold more commits than were read.
  capped: boolean;
  authors: number;
  fixes: number;
  reverts: number;
  hunks: HunkBlame[];
}

export interface GatheredHistory {
  // By new path.
  files: Map<string, FileHistory>;
  hotspots: Hotspot[];
  warnings: string[];
}

export interface HistoryInput {
  files: ChangedFile[];
  source: HistorySource;
  lookbackDays: number;
  maxCommits: number;
  // Shares the review's forge call limit (gather.ts).
  call: <T>(fn: () => Promise<T>) => Promise<T>;
  now?: Date;
  // Paths read first when the file cap bites: an incremental review's
  // re-reviewed files, the only ones whose passes show a HISTORY block.
  prefer?: ReadonlySet<string>;
}

// Old-file lines a hunk edits: every removed line, and for a pure insertion
// (added lines with none removed beside them) the old lines on either side
// of it, which are what the new code sits between.
export function editedOldLines(hunk: Hunk): number[] {
  const lines = new Set<number>();
  const last = hunk.oldStart + hunk.oldLines - 1;
  let old = hunk.oldStart;
  // The current run of changed lines: whether it removed any, and whether it added any.
  let removed = false;
  let added = false;
  const endRun = () => {
    if (added && !removed) {
      if (old - 1 >= hunk.oldStart) lines.add(old - 1);
      if (old <= last) lines.add(old);
    }
    removed = added = false;
  };
  for (const raw of hunk.content.split("\n").slice(1)) {
    const marker = raw[0];
    if (marker === "-") {
      lines.add(old);
      old += 1;
      removed = true;
    } else if (marker === "+") {
      added = true;
    } else if (marker !== "\\") {
      endRun();
      old += 1;
    }
  }
  endRun();
  return [...lines].sort((a, b) => a - b);
}

function changedLineCount(file: ChangedFile): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.oldLines + hunk.newLines, 0);
}

// Only files that existed at the base have history; tests and binaries say
// little for two forge calls.
function eligible(file: ChangedFile): boolean {
  return (file.changeType === "modified" || file.changeType === "renamed") && !file.isBinary && !TEST_PATH.test(file.path);
}

function isRecent(commit: CommitInfo, since: number): boolean {
  const time = Date.parse(commit.authoredAt);
  return Number.isFinite(time) && time >= since;
}

function blameHunks(file: ChangedFile, ranges: BlameRange[]): HunkBlame[] {
  const commitAt = (line: number) => ranges.find((range) => range.start <= line && line <= range.end)?.commit;
  return file.hunks.flatMap((hunk) => {
    const counts = new Map<string, { commit: CommitInfo; lines: number }>();
    for (const line of editedOldLines(hunk)) {
      const commit = commitAt(line);
      if (!commit) continue;
      const entry = counts.get(commit.sha) ?? { commit, lines: 0 };
      entry.lines += 1;
      counts.set(commit.sha, entry);
    }
    if (!counts.size) return [];
    const commits = [...counts.values()].sort((a, b) => b.lines - a.lines).slice(0, MAX_HUNK_COMMITS);
    return [{ newStart: hunk.newStart, commits }];
  });
}

export async function gatherHistory(input: HistoryInput): Promise<GatheredHistory> {
  const now = (input.now ?? new Date()).getTime();
  // Rounded down to the day, so the window (part of the forge cache key) stays
  // the same across runs on one sha instead of moving every millisecond.
  const since = Math.floor((now - input.lookbackDays * DAY_MS) / DAY_MS) * DAY_MS;
  const preferred = (file: ChangedFile) => Number(!!input.prefer?.has(file.path));
  const files = input.files
    .filter(eligible)
    .sort((a, b) => preferred(b) - preferred(a) || changedLineCount(b) - changedLineCount(a))
    .slice(0, MAX_HISTORY_FILES);
  const failed: string[] = [];
  let firstError: string | undefined;

  const read = async (file: ChangedFile): Promise<FileHistory | undefined> => {
    const basePath = file.previousPath ?? file.path;
    const wanted = file.hunks.flatMap(editedOldLines);
    const start = wanted.length ? Math.min(...wanted) : 0;
    const end = wanted.length ? Math.min(Math.max(...wanted), start + MAX_BLAME_SPAN - 1) : 0;
    try {
      const [commits, ranges] = await Promise.all([
        input.call(() =>
          input.source.fileHistory(basePath, { limit: input.maxCommits, since: new Date(since).toISOString() }),
        ),
        wanted.length ? input.call(() => input.source.blame(basePath, start, end)) : Promise.resolve([]),
      ]);
      // A forge that ignores `since` still only counts the window.
      const recent = commits.filter((commit) => isRecent(commit, since)).slice(0, input.maxCommits);
      const kinds = recent.map((commit) => commitKind(commit.title));
      return {
        path: file.path,
        basePath,
        commits: recent,
        capped: commits.length >= input.maxCommits,
        authors: new Set(recent.map((commit) => commit.authorName.toLowerCase())).size,
        fixes: kinds.filter((kind) => kind === "fix").length,
        reverts: kinds.filter((kind) => kind === "revert").length,
        hunks: blameHunks(file, ranges),
      };
    } catch (err) {
      failed.push(file.path);
      firstError ??= err instanceof Error ? err.message : String(err);
      return undefined;
    }
  };

  const histories = (await Promise.all(files.map(read))).filter((history): history is FileHistory => !!history);
  const warnings: string[] = [];
  if (failed.length) {
    const listed = failed.sort().slice(0, 5).join(", ");
    const more = failed.length > 5 ? ` and ${failed.length - 5} more` : "";
    warnings.push(`Git history could not be read for ${listed}${more}; those files were reviewed without it: ${firstError}`);
  }
  return {
    files: new Map(histories.map((history) => [history.path, history])),
    hotspots: hotspots(histories, since, input.lookbackDays),
    warnings,
  };
}

// The edited lines' own last change, when it was a recent fix or revert.
function fixesUnderEdit(history: FileHistory, since: number): { commit: CommitInfo; kind: CommitKind }[] {
  const seen = new Set<string>();
  return history.hunks.flatMap((hunk) =>
    hunk.commits.flatMap(({ commit }) => {
      const kind = commitKind(commit.title);
      if (!kind || seen.has(commit.sha) || !isRecent(commit, since)) return [];
      seen.add(commit.sha);
      return [{ commit, kind }];
    }),
  );
}

function hotspots(histories: FileHistory[], since: number, lookbackDays: number): Hotspot[] {
  return histories
    .flatMap((history): Hotspot[] => {
      const reasons: string[] = [];
      const busy = history.commits.length >= HOTSPOT_COMMITS || history.authors >= HOTSPOT_AUTHORS;
      if (busy) {
        const count = `${history.commits.length}${history.capped ? "+" : ""}`;
        reasons.push(`changed ${count} times by ${history.authors} author${history.authors === 1 ? "" : "s"} in ${lookbackDays} days`);
      }
      const underEdit = fixesUnderEdit(history, since);
      for (const { commit, kind } of underEdit.slice(0, 2)) {
        reasons.push(`edits lines from a recent ${kind} (${commit.sha.slice(0, 7)})`);
      }
      if (!reasons.length) return [];
      return [
        {
          path: history.path,
          commits: history.commits.length,
          authors: history.authors,
          fixes: history.fixes,
          reverts: history.reverts,
          ...(underEdit.length ? { editsFix: true } : {}),
          reason: reasons.join("; "),
        },
      ];
    })
    // Edited fixes first: they are the strongest signal.
    .sort((a, b) => Number(!!b.editsFix) - Number(!!a.editsFix) || b.commits - a.commits)
    .slice(0, MAX_HOTSPOTS);
}

// Commit text on one line, short, unable to close the <untrusted> it sits in.
function cleanTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  const short = flat.length > MAX_TITLE_CHARS ? `${flat.slice(0, MAX_TITLE_CHARS - 1)}…` : flat;
  // Breaks every <untrusted / </untrusted tag, so commit text cannot close the
  // block it is shown in.
  return short.replace(/<(\s*\/?\s*untrusted)/gi, "< $1");
}

function age(commit: CommitInfo, now: number): string {
  const time = Date.parse(commit.authoredAt);
  if (!Number.isFinite(time)) return "";
  const days = Math.max(0, Math.floor((now - time) / DAY_MS));
  return `${commit.authoredAt.slice(0, 10)}, ${days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`}`;
}

function describe(commit: CommitInfo, now: number): string {
  const kind = commitKind(commit.title);
  const when = age(commit, now);
  return `${commit.sha.slice(0, 7)} "${cleanTitle(commit.title)}" by ${cleanTitle(commit.authorName)}${when ? ` (${when})` : ""}${kind ? ` [${kind}]` : ""}`;
}

// The history of one changed file, for the hunks a pass shows. Undefined when
// there is nothing to say: no commits in the window and no blame.
export function historyBlock(
  history: FileHistory,
  hunks: Hunk[],
  lookbackDays: number,
  now: Date = new Date(),
): ContextBlock | undefined {
  const time = now.getTime();
  const shown = new Set(hunks.map((hunk) => hunk.newStart));
  const blamed = history.hunks.filter((hunk) => shown.has(hunk.newStart));
  if (!history.commits.length && !blamed.length) return undefined;
  const lines: string[] = [];
  const count = `${history.commits.length}${history.capped ? "+" : ""}`;
  const tags = [
    history.fixes ? `${history.fixes} fix${history.fixes === 1 ? "" : "es"}` : "",
    history.reverts ? `${history.reverts} revert${history.reverts === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  lines.push(
    history.commits.length
      ? `${count} commit${history.commits.length === 1 ? "" : "s"} by ${history.authors} author${history.authors === 1 ? "" : "s"} in the last ${lookbackDays} days${tags.length ? ` (${tags.join(", ")})` : ""}.`
      : `No commits in the last ${lookbackDays} days.`,
  );
  for (const hunk of blamed) {
    lines.push(`Lines the hunk at new line ${hunk.newStart} edits were last changed by:`);
    for (const { commit, lines: n } of hunk.commits) lines.push(`- ${describe(commit, time)}, ${n} line${n === 1 ? "" : "s"}`);
  }
  if (history.commits.length) {
    lines.push("Recent commits:");
    for (const commit of history.commits.slice(0, MAX_RECENT_COMMITS)) lines.push(`- ${describe(commit, time)}`);
  }
  const renamed = history.basePath !== history.path ? `, as ${history.basePath}` : "";
  const label = `git history before this change${renamed}`;
  const text = `=== HISTORY: ${history.path} (${label}) ===\n<untrusted>\n${lines.join("\n")}\n</untrusted>`;
  return { path: history.path, label, priority: CONTEXT_PRIORITY.history, text, tokens: estimateTokens(text) };
}

// For the walkthrough prompt: counts and short shas, no commit text.
export function hotspotFacts(spots: Hotspot[]): string {
  return spots.map((spot) => `- ${spot.path} ${spot.reason}`).join("\n");
}
