import type { SelectOption } from "@/components/SearchableSelect"
import type { ForgeRepo } from "@/features/forge/api"
import type { RuleTarget } from "./api"

// Targets as select values, spelled like the server's target keys:
// "global", "<repositoryId>" or "<repositoryId>:<folder>". Repository ids are
// UUIDs, so the first colon always ends the id.

export const GLOBAL = "global"

export function encodeTarget(target: RuleTarget): string {
  if (target === "global") return GLOBAL
  return target.path === undefined ? target.repositoryId : `${target.repositoryId}:${target.path}`
}

export function decodeTarget(value: string): RuleTarget {
  if (value === GLOBAL) return "global"
  const colon = value.indexOf(":")
  return colon === -1 ? { repositoryId: value } : { repositoryId: value.slice(0, colon), path: value.slice(colon + 1) }
}

// Rules combine across layers: a rule in the global settings reaches every
// repository with settings of its own, and a repository's rule reaches its
// folders. Adding the same id to a layer under one that holds it, or over one
// that does, is refused by the server as a clash, so those targets are
// offered disabled, with the reason. `taken` is every target the rule is
// already in or is being added to.
function overlapReason(value: string, taken: Set<string>): string | undefined {
  const target = decodeTarget(value)
  const takenTargets = [...taken].filter((other) => other !== value).map(decodeTarget)
  if (target === "global") {
    return takenTargets.length ? "A repository or folder already has it" : undefined
  }
  if (taken.has(GLOBAL)) return "Covered by Global settings"
  const sameRepo = takenTargets.filter((other) => other !== "global" && other.repositoryId === target.repositoryId)
  if (target.path !== undefined && sameRepo.some((other) => other !== "global" && other.path === undefined)) {
    return "Covered by the repository's settings"
  }
  if (target.path === undefined && sameRepo.length) return "One of its folders already has it"
  return undefined
}

// Every place a rule can be added: the global settings, each repository's own
// settings, and each of its folders. A repository that follows the global
// settings ignores its own rules and its folders', so those are listed but
// disabled, with the reason. `added` marks targets that already hold the
// rule, and `selected` those picked so far; places they overlap are disabled.
export function targetOptions(repos: ForgeRepo[], added: Set<string> = new Set(), selected: string[] = []): SelectOption[] {
  const taken = new Set([...added, ...selected])
  // The most useful reason first: already there, then can never hold rules,
  // then overlaps another pick. A selected option is never disabled, so it
  // can still be removed.
  const option = (value: string, description: string | undefined, blocked?: string) => {
    if (added.has(value)) return { description: "Already added", disabled: true }
    if (blocked) return { description: blocked, disabled: true }
    const overlap = selected.includes(value) ? undefined : overlapReason(value, taken)
    return { description: overlap ?? description, disabled: overlap !== undefined }
  }
  const sorted = [...repos].sort((a, b) => a.fullPath.localeCompare(b.fullPath))
  return [
    { value: GLOBAL, label: "Global settings", ...option(GLOBAL, "Every repository") },
    ...sorted.flatMap((repo) => {
      const following = repo.followGlobal ? "Follows the global settings; give it its own first" : undefined
      return [
        { value: repo.id, label: repo.fullPath, ...option(repo.id, undefined, following), keywords: [repo.fullPath] },
        ...repo.directories.map((dir) => {
          const value = `${repo.id}:${dir.path}`
          return {
            value,
            label: `${repo.fullPath} · ${dir.path}`,
            ...option(value, "Folder settings", following),
            keywords: [repo.fullPath, dir.path],
          }
        }),
      ]
    }),
  ]
}

// Whether a rule added at `places` reaches `target` from a broader layer:
// a global copy reaches everything, a repository's own copy its folders.
export function inheritedAt(target: string, places: string[]): boolean {
  const decoded = decodeTarget(target)
  if (decoded === "global") return false
  if (places.includes(GLOBAL)) return true
  return decoded.path !== undefined && places.includes(decoded.repositoryId)
}
