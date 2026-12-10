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
    if (evidence.contains(repo, counterpart.path, counterpart.quote)) {
      findings.push(repo === counterpart.repo ? finding : { ...finding, counterpart: { ...counterpart, repo } });
    } else {
      dropped += 1;
    }
  }
  return { findings, dropped };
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
