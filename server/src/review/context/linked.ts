import type { ContextSource } from "./gather.ts";

// Another repository of the workspace a review may read as evidence
// (review.linkedRepositories). Never reviewed, commented on or given a
// status: findings stay anchored on the change, and everything read here is
// that repository's authors' content, as untrusted as the change itself.
export interface LinkedSource {
  // The repository's path on its forge, e.g. "org/backend-api".
  name: string;
  // The branch, tag or sha the link names (the default branch if none).
  ref: string;
  // What `ref` resolved to when the review started: every read uses it, so a
  // push to the linked repository mid-review cannot mix two revisions.
  sha: string;
  source: ContextSource;
}

// What a review actually showed a pass from one linked repository: the
// file's lines and which of them (1-based) the pass saw.
export interface LinkedRead {
  repo: string;
  path: string;
  lines: string[];
  numbers: number[];
}

export function linkedLabel(link: Pick<LinkedSource, "name" | "ref">): string {
  return `${link.name}@${link.ref}`;
}

// Text read per linked repository and path: what a cross-repo finding's quote
// is checked against, and which repositories the summary says were used.
export class LinkedEvidence {
  // repo -> path -> line number -> text. Keyed by number so two reads of
  // one file merge, and repeated lines ("}") are kept where they stand.
  private readonly byRepo = new Map<string, Map<string, Map<number, string>>>();

  add(read: LinkedRead) {
    const paths = this.byRepo.get(read.repo) ?? new Map<string, Map<number, string>>();
    const shown = paths.get(read.path) ?? new Map<number, string>();
    for (const n of read.numbers) {
      const line = read.lines[n - 1];
      if (line !== undefined) shown.set(n, line);
    }
    paths.set(read.path, shown);
    this.byRepo.set(read.repo, paths);
  }

  repos(): string[] {
    return [...this.byRepo.keys()];
  }

  files(repo: string): string[] {
    return [...(this.byRepo.get(repo)?.keys() ?? [])].sort();
  }

  // Whether `quote` appears in what was read of that file. Whitespace is
  // collapsed on both sides: a model quoting code re-indents it freely, and
  // a quote spanning lines need not keep their breaks. A quote must be long
  // enough to name something ("}" or "return" is in every file), and must sit
  // within one run of adjacent lines: two separate reads joined together
  // would let it stitch code the pass never saw side by side.
  contains(repo: string, path: string, quote: string): boolean {
    const shown = this.byRepo.get(repo)?.get(path);
    const needle = normalize(quote);
    if (!shown || needle.length < MIN_QUOTE_CHARS || !/[A-Za-z_]\w{2,}/.test(needle)) return false;
    return runs(shown).some((run) => normalize(run.join("\n")).includes(needle));
  }
}

export const MIN_QUOTE_CHARS = 12;

// The shown lines in order, split wherever a line number is skipped.
function runs(shown: Map<number, string>): string[][] {
  const result: string[][] = [];
  let previous = Number.NaN;
  for (const [n, line] of [...shown.entries()].sort(([a], [b]) => a - b)) {
    if (n !== previous + 1) result.push([]);
    result[result.length - 1]!.push(line);
    previous = n;
  }
  return result;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
