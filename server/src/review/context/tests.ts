import type { ChangedFile, Hunk, UntestedFile } from "../core/models.ts";
import { SUPPORT_PATH, TEST_PATH } from "./chunk.ts";
import { CONTEXT_PRIORITY, rangesBlock, type ContextBlock, type LineRange } from "./fileContext.ts";
import type { DirListing } from "./gather.ts";
import { callLines, callSiteWindow, declaredNames, partSymbols } from "./symbols.ts";

// Tests that go with a change (review.tests): each changed source file is
// paired with its test files by naming convention, found through directory
// listings at the head revision (cached per sha, never a code search, which
// GitHub rate-limits hard). A pass is shown where the unchanged tests use
// what it changes, and the walkthrough lists source changed without a test
// change. Nothing here becomes a finding: a missing test is the model's call,
// since a refactor or a rename needs none.
//
// Pairing is by name, so a miss only leaves a file without its tests, and a
// false pair only shows a pass a test file it can ignore. That is why a
// source file with no test found is phrased as "no test found", never as
// "untested": the convention may simply not match.

// Directory listings per review, shared by every changed file. A listing is
// one forge call; the ones a review already made (agentic list_dir) are
// cached by sha.
export const MAX_TEST_LISTINGS = 20;
// Test files paired with one source file; the closest by path win.
export const MAX_TESTS_PER_FILE = 2;
// Ancestors of a source file's directory searched for a test directory,
// nearest first, root included: server/src/review/context/x.ts finds
// server/tests three levels up.
const MAX_ANCESTORS = 4;
const MAX_LISTED = 5;
const MAX_SITES_PER_TEST = 6;
const MAX_TITLE_LINES = 25;

// Directories that hold tests by convention.
// The same directories TEST_PATH treats as tests, so a test found in one is
// also a test when the change itself touches it.
const TEST_DIRS = new Set(["__tests__", "tests", "test", "spec"]);
// Leading source directories a mirrored test tree leaves out: src/main/java/x
// is tested in src/test/java/x, pkg/x in tests/x.
const SOURCE_ROOTS = new Set(["src", "lib", "main", "app", "pkg", "source", "sources"]);
// Languages whose tests live in files of their own. Rust keeps unit tests in
// the module itself, and markup, styles and SQL are rarely tested by file, so
// none of them is ever listed as changed without a test.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kts?|scala|cs|swift|php|exs?|dart|vue|svelte|c|cc|cpp|h|hpp|m|lua)$/i;
const DECLARATION_FILE = /\.d\.[cm]?ts$/i;
// A file named after its directory says nothing on its own: src/auth/index.ts
// is tested as auth.test.ts.
const GENERIC_STEMS = new Set(["index", "main", "mod", "init", "__init__", "__main__", "lib"]);
// Lines that name a test, for a test file that never calls what changed.
const TEST_TITLE =
  /^\s*(?:(?:describe|context|it|test|suite)(?:\.\w+)?\s*\(|(?:async\s+)?def\s+test_|func\s+Test|@Test\b|(?:public\s+)?(?:async\s+)?(?:void|fun)\s+test\w*\s*\(|\s*(?:describe|context|it)\s+["'])/;

export interface TestPair {
  // Paired test files at the head that the change leaves alone: shown to the
  // passes as context.
  tests: string[];
  // Paired test files the change itself touches: already in the diff.
  changed: string[];
}

export interface PairedTests {
  // By source path, for every source file with any test found.
  pairs: Map<string, TestPair>;
  // Source changed with tests that did not change.
  untested: UntestedFile[];
  // Source changed with no test found at all, and no test changed.
  noTests: string[];
  warnings: string[];
}

export interface TestPairingInput {
  // The reviewable files: those paired.
  files: ChangedFile[];
  // The whole change, so a test the review ignores still counts as changed.
  changed: ChangedFile[];
  listDir: (path: string) => Promise<DirListing | null>;
  // Shares the review's forge call limit.
  call: <T>(fn: () => Promise<T>) => Promise<T>;
  maxListings?: number;
  // Files searched first, so the listing cap falls on the others: an
  // incremental review's own files, the only ones its passes are shown.
  prefer?: ReadonlySet<string>;
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const segments = (dir: string) => (dir ? dir.split("/") : []);
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
// user-service, user_service and UserService name the same thing.
const normalize = (stem: string) => stem.replace(/[-_]/g, "").toLowerCase();

// The name a stem stands for: a generic one takes its directory's name,
// skipping test directories, so __tests__/index.test.ts pairs with
// auth/index.ts through "auth".
function named(stem: string, dir: string): string | undefined {
  if (!GENERIC_STEMS.has(stem.toLowerCase())) return normalize(stem) || undefined;
  const parent = segments(dir).filter((part) => !TEST_DIRS.has(part.toLowerCase())).at(-1);
  return parent ? normalize(parent) : undefined;
}

export function isTestFile(path: string): boolean {
  return TEST_PATH.test(path);
}

// A changed file worth pairing: code that ships, not a test, doc, config or
// type declaration.
export function isPairableSource(file: ChangedFile): boolean {
  return (
    file.changeType !== "deleted" &&
    !file.isBinary &&
    CODE_FILE.test(file.path) &&
    !DECLARATION_FILE.test(file.path) &&
    !TEST_PATH.test(file.path) &&
    !SUPPORT_PATH.test(file.path)
  );
}

// What a file is named after, normalized, two ways: the whole name before
// its extension (x.service for x.service.ts) and the part before the first
// dot (x). The whole name is matched first, so x.service.ts is never paired
// with x.controller.spec.ts just because both start with x.
export interface FileNames {
  full: string;
  base: string;
}

const withoutExtension = (name: string) => (name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name);

function fileNames(name: string, dir: string): FileNames | undefined {
  const full = named(name, dir);
  const base = named(name.split(".")[0]!, dir);
  return full && base ? { full, base } : undefined;
}

// The names a source file is tested under.
export function sourceNames(path: string): FileNames | undefined {
  return fileNames(withoutExtension(baseName(path)), dirName(path));
}

// The names a test file tests: foo.test.ts, foo.spec.tsx, foo_test.go,
// test_foo.py, foo_spec.rb, FooTest.java and tests/foo.ts all test "foo",
// and foo.integration.test.ts tests "foo.integration" (base "foo").
// Undefined for a path that is not a test file.
export function testNames(path: string): FileNames | undefined {
  if (!TEST_PATH.test(path) || !CODE_FILE.test(path)) return undefined;
  const name = withoutExtension(baseName(path).replace(/\.(?:test|spec)(?=\.[^.]+$)/i, ""))
    .replace(/^test_/i, "")
    .replace(/_(?:test|spec)$/i, "")
    .replace(/(?<=[a-z0-9])(?:Tests?|Spec)$/, "");
  return fileNames(name, dirName(path));
}

// How well a test's names match a source file's: 2 for the same whole name
// (x.service.ts, x.service.spec.ts), 1 for the same base when one side has
// nothing after it (x.ts and x.integration.test.ts, x.service.ts and
// x.spec.ts), 0 when both name something different after the base
// (x.service.ts and x.controller.spec.ts).
export function pairLevel(source: FileNames, test: FileNames): 0 | 1 | 2 {
  if (source.full === test.full) return 2;
  if (source.base === test.base && (source.full === source.base || test.full === test.base)) return 1;
  return 0;
}

// The name a source file is tested under, normalized, before its first dot.
export function sourceStem(path: string): string | undefined {
  return sourceNames(path)?.base;
}

// The name a test file tests, normalized, before its first dot. Undefined
// for a path that is not a test file.
export function testStem(path: string): string | undefined {
  return testNames(path)?.base;
}

// The best matching paths: the closer level replaces looser ones.
class Matches {
  level = 0;
  readonly paths = new Set<string>();
  add(level: number, path: string): void {
    if (!level || level < this.level) return;
    if (level > this.level) {
      this.level = level;
      this.paths.clear();
    }
    this.paths.add(path);
  }
}

// Directory names a source path and a test path share, test and source roots
// aside: how close a test sits to what it tests.
function closeness(source: string, test: string): number {
  const own = new Set(segments(dirName(source)).filter((part) => !SOURCE_ROOTS.has(part)));
  return segments(dirName(test)).filter((part) => own.has(part)).length;
}

// The closest tests first: more directories in common, then a sibling, then
// the shorter path, then by name so the order never depends on the forge.
export function rankTests(source: string, tests: string[]): string[] {
  const sibling = (test: string) => Number(dirName(test) === dirName(source));
  return [...new Set(tests)].sort(
    (a, b) =>
      closeness(source, b) - closeness(source, a) ||
      sibling(b) - sibling(a) ||
      a.length - b.length ||
      a.localeCompare(b),
  );
}

// A directory still to list for one file, with the mirrored paths below it
// that may hold its tests (tests/ then pkg/sub for pkg/sub/x.py).
interface Visit {
  file: number;
  dir: string;
  // Whether the directory holds tests, so every code file in it counts.
  testDir: boolean;
  rest: string[][];
}

// The mirrored paths below a test directory found at `ancestor` for a source
// file in `dir`: the path between them, and the same without its leading
// source roots.
function mirrors(ancestor: string, dir: string): string[][] {
  const between = segments(dir).slice(segments(ancestor).length);
  const trimmed = [...between];
  while (trimmed.length && SOURCE_ROOTS.has(trimmed[0]!)) trimmed.shift();
  const out = [between, trimmed].filter((path) => path.length);
  return out.length === 2 && out[0]!.join("/") === out[1]!.join("/") ? [out[0]!] : out;
}

// Finds the tests of each source file at the head revision, in rounds: the
// file's directory and its ancestors first, then the test directories those
// show, then mirrored paths below them, one level a round. Each round claims
// its listings in file order before any is made, so which ones the cap leaves
// out never depends on how the forge's answers interleave.
export async function pairTests(input: TestPairingInput): Promise<PairedTests> {
  const max = input.maxListings ?? MAX_TEST_LISTINGS;
  const sources = input.files.filter(isPairableSource);
  const changedTests = input.changed.flatMap((file) => {
    const names = testNames(file.path);
    return names ? [{ path: file.path, names }] : [];
  });
  const changedPaths = new Set(input.changed.map((file) => file.path));
  const stems = sources.map((file) => sourceNames(file.path));

  const changedFor = sources.map((file, index) => {
    const names = stems[index];
    if (!names) return [];
    const matched = new Matches();
    for (const test of changedTests) matched.add(pairLevel(names, test.names), test.path);
    return rankTests(file.path, [...matched.paths]).slice(0, MAX_TESTS_PER_FILE);
  });

  const listings = new Map<string, Promise<DirListing | null>>();
  let failure: string | undefined;
  // Directories whose listing threw, as opposed to not being a directory.
  const failedDirs = new Set<string>();
  let capped = false;
  let truncated = false;
  const list = (dir: string): Promise<DirListing | null> => {
    let pending = listings.get(dir);
    if (!pending) {
      pending = input.call(() => input.listDir(dir)).catch((err: unknown) => {
        failedDirs.add(dir);
        failure ??= err instanceof Error ? err.message : String(err);
        return null;
      });
      listings.set(dir, pending);
    }
    return pending;
  };
  // Claimed listings, in claim order; an already claimed directory is free.
  const claim = (dir: string): boolean => {
    if (listings.has(dir)) return true;
    if (listings.size >= max) {
      capped = true;
      return false;
    }
    void list(dir);
    return true;
  };

  const found = sources.map(() => new Matches());
  // Files whose search the cap, a failed listing or a listing cut off at the
  // forge's page limit cut short: never reported as having no test, since the
  // test may sit where nothing was listed.
  const incomplete = new Set<number>();
  // A file with a changed test is already paired; the head adds nothing the
  // diff does not show.
  const searched = sources.map((_, index) => !!stems[index] && !changedFor[index]!.length);

  // Round one: each file's own directory, then its ancestors, nearest first.
  let round: Visit[] = [];
  // Preferred files first; a stable sort keeps file order otherwise, and
  // later rounds inherit this order. Results stay in file order.
  const preferred = (file: number) => Number(!!input.prefer?.has(sources[file]!.path));
  const order = sources.map((_, file) => file).sort((a, b) => preferred(b) - preferred(a));
  for (const file of order) {
    const source = sources[file]!;
    if (!searched[file]) continue;
    const dir = dirName(source.path);
    round.push({ file, dir, testDir: segments(dir).some((part) => TEST_DIRS.has(part.toLowerCase())), rest: [] });
    const parts = segments(dir);
    for (let up = 1; up <= Math.min(MAX_ANCESTORS, parts.length); up++) {
      round.push({ file, dir: parts.slice(0, parts.length - up).join("/"), testDir: false, rest: [] });
    }
  }
  const seen = new Set<string>();
  while (round.length) {
    const visits = round.filter((visit) => {
      const key = `${visit.file}\0${visit.dir}\0${visit.rest.map((path) => path.join("/")).join("|")}`;
      if (seen.has(key)) return false;
      seen.add(key);
      if (claim(visit.dir)) return true;
      incomplete.add(visit.file);
      return false;
    });
    const listed = await Promise.all(visits.map((visit) => list(visit.dir)));
    const next: Visit[] = [];
    for (const [index, visit] of visits.entries()) {
      const listing = listed[index];
      if (!listing) {
        if (failedDirs.has(visit.dir)) incomplete.add(visit.file);
        continue;
      }
      // The entries listed still count, but a test may be past the cut.
      if (listing.truncated) {
        truncated = true;
        incomplete.add(visit.file);
      }
      const source = sources[visit.file]!;
      const stem = stems[visit.file]!;
      const sourceDir = dirName(source.path);
      for (const entry of listing.entries) {
        if (entry.endsWith("@")) continue;
        if (entry.endsWith("/")) {
          const name = entry.slice(0, -1);
          const child = join(visit.dir, name);
          // A test directory beside the file or above it, and the mirrored
          // paths below it. Below the file's own directory, only its
          // __tests__ and the like: anything else is another module.
          if (TEST_DIRS.has(name.toLowerCase()) && !visit.testDir) {
            next.push({ file: visit.file, dir: child, testDir: true, rest: mirrors(visit.dir, sourceDir) });
          }
          for (const path of visit.rest) {
            if (path[0] === name) next.push({ ...visit, dir: child, rest: [path.slice(1)].filter((left) => left.length) });
          }
          continue;
        }
        const path = join(visit.dir, entry);
        if (path === source.path || changedPaths.has(path)) continue;
        const own =
          testNames(path) ??
          (visit.testDir && CODE_FILE.test(path) ? fileNames(withoutExtension(entry), visit.dir) : undefined);
        if (own && (visit.testDir || TEST_PATH.test(path))) found[visit.file]!.add(pairLevel(stem, own), path);
      }
    }
    round = next;
  }

  const pairs = new Map<string, TestPair>();
  const untested: UntestedFile[] = [];
  const noTests: string[] = [];
  for (const [index, source] of sources.entries()) {
    const tests = rankTests(source.path, [...found[index]!.paths]).slice(0, MAX_TESTS_PER_FILE);
    const changed = changedFor[index]!;
    if (tests.length || changed.length) pairs.set(source.path, { tests, changed });
    // Only a change that adds lines can need a test: a pure deletion has
    // nothing new to cover.
    if (changed.length || !adds(source)) continue;
    if (tests.length) untested.push({ path: source.path, tests });
    else if (stems[index] && !incomplete.has(index)) noTests.push(source.path);
  }

  const warnings: string[] = [];
  if (capped) {
    warnings.push(
      `Test pairing stopped after listing ${max} directories, so some changed files may be shown without their tests`,
    );
  }
  if (truncated) {
    warnings.push(
      "Some directories were listed only in part for test pairing, so some changed files may be shown without their tests",
    );
  }
  if (failure) warnings.push(`Some directories could not be listed for test pairing: ${failure}`);
  return { pairs, untested, noTests, warnings };
}

function adds(file: ChangedFile): boolean {
  return file.hunks.some((hunk) => hunk.addedLines.length > 0);
}

// Where an unchanged test file uses what a part changes: the call sites of
// the names it declares or edits, or, when it calls none of them, the names
// of its tests, which still say what is covered.
export function testBlock(
  source: string,
  hunks: Hunk[],
  testPath: string,
  lines: string[],
): ContextBlock | undefined {
  const symbols = partSymbols(hunks);
  const names = [...new Set([...symbols.contracts.keys(), ...symbols.defined, ...openingNames(hunks)])];
  const ranges: LineRange[] = [];
  const used: string[] = [];
  for (const name of names) {
    if (ranges.length >= MAX_SITES_PER_TEST) break;
    const sites = callLines(lines, name, MAX_SITES_PER_TEST - ranges.length);
    if (!sites.length) continue;
    used.push(name);
    ranges.push(...sites.map((line) => callSiteWindow(lines, line)));
  }
  if (ranges.length) {
    return rangesBlock(testPath, `tests of ${source}, calling ${used.join(", ")}`, CONTEXT_PRIORITY.tests, lines, ranges);
  }
  const titles: LineRange[] = [];
  for (let n = 1; n <= lines.length && titles.length < MAX_TITLE_LINES; n++) {
    if (TEST_TITLE.test(lines[n - 1]!)) titles.push({ start: n, end: n });
  }
  if (!titles.length) return undefined;
  return rangesBlock(testPath, `tests of ${source}, test names only`, CONTEXT_PRIORITY.tests, lines, titles);
}

// The unchanged test files the passes may read, in chunk and part order, at
// most `max` of them, so which ones a review reads never depends on timing.
export function testsToRead(paths: string[], pairs: Map<string, TestPair>, max: number): Set<string> {
  const wanted = new Set<string>();
  for (const path of paths) {
    for (const test of pairs.get(path)?.tests ?? []) {
      if (wanted.size >= max) return wanted;
      wanted.add(test);
    }
  }
  return wanted;
}

// The last declaration on a hunk's unchanged lines before its first change:
// the function a change inside it edits, when the forge's hunk header does
// not name it (a hunk at the top of a file has no header text).
function openingNames(hunks: Hunk[]): string[] {
  return hunks.flatMap((hunk) => {
    let last: string | undefined;
    for (const line of hunk.content.split("\n").slice(1)) {
      if (line[0] === "+" || line[0] === "-") break;
      last = declaredNames(line.slice(1))[0] ?? last;
    }
    return last ? [last] : [];
  });
}

// For the walkthrough prompt: paths only.
export function untestedFacts(untested: UntestedFile[], noTests: string[]): string {
  const lines = untested.map((file) => `- ${file.path} (its tests ${file.tests.join(", ")} did not change)`);
  if (noTests.length) {
    const listed = noTests.slice(0, MAX_LISTED).join(", ");
    const more = noTests.length > MAX_LISTED ? ` and ${noTests.length - MAX_LISTED} more` : "";
    lines.push(`- no test file found for ${listed}${more}`);
  }
  return lines.join("\n");
}
