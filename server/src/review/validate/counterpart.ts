import type { LinkedEvidence } from "../context/linked.ts";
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
): { findings: TaggedFinding[]; dropped: number } {
  let dropped = 0;
  const findings = raw.filter((finding) => {
    const counterpart = finding.counterpart;
    if (!counterpart) return true;
    if (evidence.contains(counterpart.repo, counterpart.path, counterpart.quote)) return true;
    dropped += 1;
    return false;
  });
  return { findings, dropped };
}
