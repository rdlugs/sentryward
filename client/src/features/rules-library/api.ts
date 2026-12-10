import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { Severity } from "@/features/reviews/types"
import { api, ApiError } from "@/lib/api"

// The rules library: ready-made rules grouped into packs, copied into a
// workspace's settings. Mirrors server/src/controllers/rulesLibrary.controller.ts.

// Where a copy of a library rule sits.
export interface AdoptionPlace {
  // "global", "<repositoryId>" or "<repositoryId>:<folder>".
  targetKey: string
  repositoryId: string | null
  path: string | null
  label: string
  libraryVersion: number
}

export interface LibraryRuleSummary {
  id: string
  version: number
  title: string
  // One or two sentences on what the rule protects against.
  why: string
  severity: Severity
  category: string | null
  // Empty means any language.
  languages: string[]
  pack: string
  plugAndPlay: boolean
  // Checked by a pattern, without a model.
  hasPattern: boolean
  addedTo: AdoptionPlace[]
}

export interface LibraryRuleDetail extends LibraryRuleSummary {
  instructions: string
  paths: string[]
  pattern: string | null
  goodExample: string | null
  badExample: string | null
}

export interface LibraryPackSummary {
  id: string
  title: string
  description: string
  featured: boolean
  ruleCount: number
}

export interface LibraryPack extends LibraryPackSummary {
  rules: LibraryRuleSummary[]
}

export interface LibraryList {
  rules: LibraryRuleSummary[]
  total: number
  page: number
  pageSize: number
  facets: {
    severity: Record<string, number>
    language: Record<string, number>
    pack: Record<string, number>
    plugAndPlay: number
  }
  packs: LibraryPackSummary[]
}

export interface LibraryFilters {
  q?: string
  severity?: Severity
  language?: string
  pack?: string
  plugAndPlay?: boolean
  page?: number
}

// The workspace's global settings, a repository's own, or one of its folders'.
export type RuleTarget = "global" | { repositoryId: string; path?: string }

export const LANGUAGE_LABELS: Record<string, string> = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  python: "Python",
  go: "Go",
  java: "Java",
  php: "PHP",
  ruby: "Ruby",
  rust: "Rust",
  csharp: "C#",
  kotlin: "Kotlin",
  swift: "Swift",
}

export function languageLabel(language: string): string {
  return LANGUAGE_LABELS[language] ?? language
}

export function rulesText(count: number): string {
  return count === 1 ? "1 rule" : `${count} rules`
}

// The first field error the server gave, else the error's message.
export function errorText(error: unknown, fallback: string): string {
  const fields = error instanceof ApiError ? error.fieldErrors : undefined
  const detail = fields ? Object.values(fields).flat()[0] : undefined
  return detail ?? (error instanceof Error ? error.message : fallback)
}

const KEY = ["rules-library"]

function query(filters: LibraryFilters): string {
  const params = new URLSearchParams()
  if (filters.q) params.set("q", filters.q)
  if (filters.severity) params.set("severity", filters.severity)
  if (filters.language) params.set("language", filters.language)
  if (filters.pack) params.set("pack", filters.pack)
  if (filters.plugAndPlay) params.set("plugAndPlay", "true")
  if (filters.page && filters.page > 1) params.set("page", String(filters.page))
  const text = params.toString()
  return text ? `?${text}` : ""
}

export function useLibrary(filters: LibraryFilters) {
  return useQuery({
    queryKey: [...KEY, "list", filters],
    queryFn: () => api<LibraryList>(`/rules/library${query(filters)}`),
    // Keeps the grid in place while a new filter loads.
    placeholderData: keepPreviousData,
  })
}

export function useLibraryRule(id: string | null) {
  return useQuery({
    queryKey: [...KEY, "rule", id],
    queryFn: () => api<{ rule: LibraryRuleDetail }>(`/rules/library/${encodeURIComponent(id!)}`),
    enabled: id !== null,
  })
}

export function useLibraryPacks() {
  return useQuery({
    queryKey: [...KEY, "packs"],
    queryFn: () => api<{ packs: LibraryPack[] }>("/rules/library/packs"),
  })
}

// Adding changes saved settings, so the config and repository caches go too.
function useInvalidateAfterAdd() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: KEY }),
      queryClient.invalidateQueries({ queryKey: ["global-config"] }),
      queryClient.invalidateQueries({ queryKey: ["repo-config"] }),
      queryClient.invalidateQueries({ queryKey: ["repos"] }),
    ])
}

export function useAddLibraryRule() {
  const invalidate = useInvalidateAfterAdd()
  return useMutation({
    mutationFn: ({ id, targets }: { id: string; targets: RuleTarget[] }) =>
      api<{ added: string[]; rule: LibraryRuleDetail }>(`/rules/library/${encodeURIComponent(id)}/add`, {
        method: "POST",
        body: JSON.stringify({ targets }),
      }),
    onSuccess: invalidate,
  })
}

export function useAddLibraryPack() {
  const invalidate = useInvalidateAfterAdd()
  return useMutation({
    mutationFn: ({ pack, target, exclude }: { pack: string; target: RuleTarget; exclude: string[] }) =>
      // `inherited`: rules skipped because a broader layer under the target already holds them.
      api<{ targetKey: string; added: string[]; alreadyPresent: string[]; inherited: string[] }>(`/rules/library/packs/${encodeURIComponent(pack)}/add`, {
        method: "POST",
        body: JSON.stringify({ target, exclude }),
      }),
    onSuccess: invalidate,
  })
}
