import type { Prisma } from "../generated/prisma/client.ts";

// Findings rows are locked in id order before any is written, by every
// transaction that writes more than one of them: the reaction sweep
// (worker/reactionSweep.ts), a run's finding sync (worker/syncFindings.ts),
// bulk ignore (controllers/findings.controller.ts) and rule suggestions
// (worker/ruleSuggestions.ts, which locks its evidence the same way). Two of
// them touching the same rows then queue behind each other instead of each
// holding a row the other waits on. A transaction that writes a single row
// cannot close such a cycle and needs no lock.

// Every finding of one change, or only those with these fingerprints.
export async function lockChangeFindings(
  tx: Prisma.TransactionClient,
  repositoryId: string,
  number: number,
  fingerprints?: string[],
): Promise<string[]> {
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

// Findings by id, across any number of changes.
export async function lockFindingIds(tx: Prisma.TransactionClient, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM findings WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE
  `;
  return rows.map((row) => row.id);
}
