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

// Every place a rule can be added: the global settings, each repository's own
// settings, and each of its folders. A repository that follows the global
// settings ignores its own rules and its folders', so those are listed but
// disabled, with the reason. `added` marks targets that already hold the rule.
export function targetOptions(repos: ForgeRepo[], added: Set<string> = new Set()): SelectOption[] {
  const mark = (value: string, description?: string) => (added.has(value) ? "Already added" : description)
  const sorted = [...repos].sort((a, b) => a.fullPath.localeCompare(b.fullPath))
  return [
    { value: GLOBAL, label: "Global settings", description: mark(GLOBAL, "Every repository"), disabled: added.has(GLOBAL) },
    ...sorted.flatMap((repo) => {
      const following = repo.followGlobal ? "Follows the global settings; give it its own first" : undefined
      return [
        {
          value: repo.id,
          label: repo.fullPath,
          description: mark(repo.id, following),
          disabled: repo.followGlobal || added.has(repo.id),
          keywords: [repo.fullPath],
        },
        ...repo.directories.map((dir) => {
          const value = `${repo.id}:${dir.path}`
          return {
            value,
            label: `${repo.fullPath} · ${dir.path}`,
            description: mark(value, following ?? "Folder settings"),
            disabled: repo.followGlobal || added.has(value),
            keywords: [repo.fullPath, dir.path],
          }
        }),
      ]
    }),
  ]
}
