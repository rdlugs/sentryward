import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import type { Severity } from "@/features/reviews/types"
import type {
  CalibrationGroupBy,
  FindingCalibration,
  FindingCategory,
  FindingDetail,
  FindingKind,
  FindingLifecycle,
  FindingRow,
  FindingSortKey,
  FindingState,
  FindingStats,
  IgnoreReason,
} from "./types"

export interface FindingPage {
  findings: FindingRow[]
  total: number
  page: number
  limit: number
}

export interface FindingQuery {
  repoId?: string
  state?: FindingState
  lifecycle?: FindingLifecycle
  ignoreReason?: IgnoreReason
  severity?: Severity
  category?: FindingCategory
  kind?: FindingKind
  q?: string
  sort?: FindingSortKey
  dir?: "asc" | "desc"
  page?: number
  limit?: number
}

// Only set params go into the URL, in a fixed order so query keys and stubs
// stay predictable.
function findingSearch(params: FindingQuery) {
  const search = new URLSearchParams()
  for (const key of ["repoId", "state", "lifecycle", "ignoreReason", "severity", "category", "kind", "q", "sort", "dir", "page", "limit"] as const) {
    if (params[key]) search.set(key, String(params[key]))
  }
  return search.toString()
}

export function useFindings(params: FindingQuery = {}) {
  const query = findingSearch(params)
  return useQuery({
    queryKey: ["findings", params],
    queryFn: () => api<FindingPage>(`/findings${query ? `?${query}` : ""}`),
    // Keep the current page on screen while the next one loads.
    placeholderData: keepPreviousData,
  })
}

// Under the "findings" key, so ignoring or reopening one refreshes the cards too.
// Workspace-wide unless a repository is given.
export function useFindingStats(repoId?: string) {
  const query = findingSearch({ repoId })
  return useQuery({
    queryKey: ["findings", "stats", repoId ?? null],
    queryFn: () => api<FindingStats>(`/findings/stats${query ? `?${query}` : ""}`),
  })
}

// Under the "findings" key, so ignoring or reopening a finding refreshes it too.
export function useFindingCalibration(repoId: string | undefined, groupBy: CalibrationGroupBy) {
  const search = new URLSearchParams(findingSearch({ repoId }))
  if (groupBy !== "none") search.set("groupBy", groupBy)
  const query = search.toString()
  return useQuery({
    queryKey: ["findings", "calibration", repoId ?? null, groupBy],
    queryFn: () => api<FindingCalibration>(`/findings/calibration${query ? `?${query}` : ""}`),
    // Switching the grouping keeps the current table up instead of a skeleton.
    placeholderData: keepPreviousData,
  })
}

// Under the "findings" key, so ignoring or reopening refreshes an open sheet too.
export function useFinding(id: string | null) {
  return useQuery({
    queryKey: ["findings", "detail", id],
    queryFn: () => api<FindingDetail>(`/findings/${id}`),
    enabled: id !== null,
  })
}

export type FindingStateChange =
  | { id: string; state: "open" }
  | { id: string; state: "ignored"; reason: IgnoreReason; note?: string }

export function useSetFindingState() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...change }: FindingStateChange) =>
      api<{ finding: FindingRow }>(`/findings/${id}`, { method: "PATCH", body: JSON.stringify(change) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["findings"] }),
  })
}

// One request for every selected finding: the server checks they all belong
// to the workspace before ignoring any of them.
export function useBulkIgnoreFindings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: { ids: string[]; reason: IgnoreReason; note?: string }) =>
      api<{ updated: number }>("/findings/bulk", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["findings"] }),
  })
}
