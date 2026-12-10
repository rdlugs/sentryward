import { linkedLabel, type LinkedEvidence, type LinkedSource } from "../context/linked.ts";
import type { TaggedFinding } from "./validator.ts";

// A cross-repo finding names code in a linked repository as its proof. It is
// only kept when that code is really there: the quote must appear in what the
// review read of that file, through the tools or the gathered context. A
// finding that only asserts "this must match the backend" is dropped, as the
// proposal for linked repositories requires. Runs on the passes' raw findings,
// before any merge, so an unproven report cannot take its twin down with it.
export function checkCounterparts(
  raw: TaggedFinding[],
  evidence: LinkedEvidence,
  linked: LinkedSource[] = [],
): { findings: TaggedFinding[]; dropped: number } {
  let dropped = 0;
  const findings: TaggedFinding[] = [];
  for (const finding of raw) {
    const counterpart = finding.counterpart;
    if (!counterpart) {
      findings.push(finding);
      continue;
    }
    const repo = linkedName(counterpart.repo, linked);
    // A reply parsed straight against the schema skips the lenient repair,
    // so the path is normalized here as well as there.
    const path = normalizeCounterpartPath(counterpart.path);
    if (evidence.contains(repo, path, counterpart.quote)) {
      findings.push({ ...finding, counterpart: { repo, path, quote: capQuote(counterpart.quote) } });
    } else {
      dropped += 1;
    }
  }
  return { findings, dropped };
}

// Evidence is keyed by the path as read: relative to the repository root.
export function normalizeCounterpartPath(path: string): string {
  return path.trim().replace(/^(\.\/|\/)+/, "");
}

// The quote is published into comments on this repository, so it is cut to a
// few lines however much of the file the review read. Cut after the check: a
// long quote that was really read still proves its finding.
export const MAX_COUNTERPART_LINES = 12;
export const MAX_COUNTERPART_CHARS = 1200;

export function capQuote(quote: string): string {
  const lines = quote.replace(/\s+$/, "").split("\n");
  let kept = lines.slice(0, MAX_COUNTERPART_LINES).join("\n");
  if (kept.length > MAX_COUNTERPART_CHARS) kept = kept.slice(0, MAX_COUNTERPART_CHARS);
  return kept.length < quote.trimEnd().length ? `${kept}\n…` : quote;
}

// The prompt lists links as "name@ref", and a model told to name the
// repository as listed often copies the whole label, or changes its case.
// Evidence is kept under the bare name, so both map back to it; anything
// else is left as given and fails the check.
function linkedName(repo: string, linked: LinkedSource[]): string {
  const wanted = repo.trim().toLowerCase();
  const link = linked.find((entry) => entry.name.toLowerCase() === wanted || linkedLabel(entry).toLowerCase() === wanted);
  return link ? link.name : repo;
}
