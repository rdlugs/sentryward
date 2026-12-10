import type { ForgeConnection, Prisma } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";
import { linkedRepositoriesSchema, type LinkedRepositories } from "../review/config/schema.ts";
import type { LinkedSource } from "../review/context/linked.ts";
import { cacheKey, cached, type ForgeCache } from "../review/forge/cache.ts";
import type { ForgeAdapter } from "../review/forge/types.ts";

type LinkAdapter = Pick<ForgeAdapter, "provider" | "host" | "resolveRef" | "getFileAtRef" | "listDirAtRef" | "searchCode">;

export interface ResolveLinkedReposInput {
  workspaceId: string;
  // The repository under review: a link to itself is dropped.
  repositoryId: string;
  links: { repo: string; ref?: string | undefined }[];
  adapterFor: (connection: ForgeConnection) => LinkAdapter;
  cache?: ForgeCache | undefined;
  // The review's cancel signal: once it fires, no more forge calls are made.
  signal?: AbortSignal;
}

export interface ResolvedLinks {
  links: LinkedSource[];
  warnings: string[];
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Turns review.linkedRepositories into sources a review can read. Access is
// workspace scoping: only repositories added to this workspace resolve, each
// read with its own connection's credentials, so a link (which the
// repository file may name) can reach nothing the workspace has not added.
// Best effort throughout: a link that cannot be read is skipped with a
// warning and the review goes on with the rest.
export async function resolveLinkedRepos(input: ResolveLinkedReposInput): Promise<ResolvedLinks> {
  const warnings: string[] = [];
  if (!input.links.length) return { links: [], warnings };
  const wanted = input.links.map((link) => link.repo.toLowerCase());
  const rows = await prisma.repository.findMany({
    where: {
      connection: { workspaceId: input.workspaceId },
      fullPath: { in: input.links.map((link) => link.repo), mode: "insensitive" },
    },
    include: { connection: true },
    orderBy: { createdAt: "asc" },
  });
  const links: LinkedSource[] = [];
  for (const [i, link] of input.links.entries()) {
    if (input.signal?.aborted) break;
    // The same path can be added through two connections (two GitLab hosts,
    // say); the one added first wins, deterministically.
    const row = rows.find((r) => r.fullPath.toLowerCase() === wanted[i]);
    if (!row) {
      warnings.push(`Linked repository ${link.repo} is not connected to this workspace and was not read`);
      continue;
    }
    if (row.id === input.repositoryId) continue;
    if (row.accessLostAt || row.connection.credentialsRejectedAt) {
      warnings.push(`Linked repository ${row.fullPath} is no longer accessible and was not read`);
      continue;
    }
    const forge = input.adapterFor(row.connection);
    const ref = link.ref ?? row.defaultBranch;
    let sha: string | null;
    try {
      sha = await forge.resolveRef(row.fullPath, ref);
    } catch (err) {
      warnings.push(`Linked repository ${row.fullPath} could not be read: ${message(err)}`);
      continue;
    }
    if (!sha) {
      warnings.push(`Linked repository ${row.fullPath} has no ref ${ref} and was not read`);
      continue;
    }
    if (link.ref && link.ref !== row.defaultBranch && forge.provider === "github") {
      warnings.push(
        `Code search in linked repository ${row.fullPath} covers its default branch only (GitHub indexes no other), not ${link.ref}`,
      );
    }
    const project = row.fullPath;
    const pinned = sha;
    // Fixed by the sha, so reads share the head-revision cache's key shape.
    links.push({
      name: project,
      ref,
      sha: pinned,
      source: {
        readFile: (path) =>
          cached(input.cache, cacheKey("file", forge.host, project, path, pinned), () =>
            forge.getFileAtRef(project, path, pinned),
          ),
        searchCode: (term) => forge.searchCode(project, term, pinned),
        listDir: (path) =>
          cached(input.cache, cacheKey("dir", forge.host, project, path, pinned), () =>
            forge.listDirAtRef(project, path, pinned),
          ),
      },
    });
  }
  return { links, warnings };
}

// The workspace's repository with this path (case-insensitive), the one added
// first when two connections hold the same path, as resolveLinkedRepos picks.
export async function workspaceRepoPaths(workspaceId: string, db: Prisma.TransactionClient = prisma) {
  const rows = await db.repository.findMany({
    where: { connection: { workspaceId } },
    select: { id: true, fullPath: true },
    orderBy: { createdAt: "asc" },
  });
  return rows;
}

// Repositories being removed take their place in other repositories' links
// with them. A path another connection of the workspace still holds stays
// linked, since it still resolves. Saved lists that fail to parse are left
// for the review to warn about.
export async function dropLinksTo(tx: Prisma.TransactionClient, workspaceId: string, removedIds: string[]) {
  if (!removedIds.length) return;
  const removed = new Set(removedIds);
  const rows = await tx.repository.findMany({
    where: { connection: { workspaceId } },
    select: { id: true, fullPath: true, linkedRepositories: true },
  });
  const remaining = new Set(rows.filter((row) => !removed.has(row.id)).map((row) => row.fullPath.toLowerCase()));
  for (const row of rows) {
    if (removed.has(row.id)) continue;
    const parsed = linkedRepositoriesSchema.safeParse(row.linkedRepositories);
    if (!parsed.success || !parsed.data.length) continue;
    const kept: LinkedRepositories = parsed.data.filter((link) => remaining.has(link.repo.toLowerCase()));
    if (kept.length !== parsed.data.length) {
      await tx.repository.update({ where: { id: row.id }, data: { linkedRepositories: kept } });
    }
  }
}
