import type { Finding, Provider, ReviewResult, Severity } from "@/features/reviews/types"

// Mirrors the server's findings table (server/prisma/schema.prisma), as served
// by GET /api/findings.

export type FindingState = "open" | "resolved" | "ignored"
// How the finding stands against its change's latest review. Fixed and
// invalidated findings are both resolved; invalidated ones went away because
// their code was renamed, moved or removed, not because they were fixed.
export type FindingLifecycle = "new" | "still_open" | "reopened" | "fixed" | "invalidated"
export type IgnoreReason = "false_positive" | "intentional" | "fix_later" | "not_specified"
export type FindingCategory =
  | "security"
  | "bug"
  | "performance"
  | "logic"
  | "reliability"
  | "maintainability"
  | "testing"
  | "style"
  | "docs"
export type FindingKind = "potential_issue" | "refactor_suggestion" | "nitpick" | "verification_needed" | "requirement_gap"

export interface FindingRow {
  id: string
  number: number
  state: FindingState
  lifecycle: FindingLifecycle
  title: string
  file: string
  startLine: number
  severity: Severity
  category: FindingCategory
  kind: FindingKind
  changeTitle: string
  author: string | null
  // Null once the run it came from is deleted.
  lastJobId: string | null
  firstSeenAt: string
  lastSeenAt: string
  resolvedAt: string | null
  ignoredAt: string | null
  // Set only while the finding is ignored.
  ignoreReason: IgnoreReason | null
  ignoreNote: string | null
  // 👍/👎 on the finding's inline comment, as distinct people with write
  // access; read from the forge now and then, null until the first read.
  reactionsUp: number
  reactionsDown: number
  reactionsReadAt: string | null
  repository: { id: string; provider: Provider; host: string; fullPath: string }
}

export interface FindingStats {
  days: number
  open: number
  openBySeverity: Record<Severity, number>
  resolved: number
  total: number
  // Null when nothing was found in the period.
  resolutionRate: number | null
  // Open findings first seen before the period.
  staleOpen: number
  // Milliseconds, over findings resolved in the period; null when there were none.
  medianTimeToResolve: number | null
  falsePositives: number
  // Everything first seen in the period, ignored findings included.
  found: number
  falsePositiveRate: number | null
  // The same population as `found`, grouped. Only groups with findings appear.
  falsePositivesBy: {
    // "other" collects stored categories the engine no longer emits.
    category: FalsePositiveRow<FindingCategory | "other">[]
    severity: FalsePositiveRow<Severity>[]
    // The model of the review pass that raised each finding; null for tool and
    // rule findings, and rows from before the model was recorded.
    model: FalsePositiveRow<string | null>[]
    // Findings per `.sentryward.yaml` rule; findings without a rule are left out.
    rule: FalsePositiveRow<string>[]
  }
  acceptance: FindingAcceptance
}

// How findings first seen in the period were received: accepted (fixed, or
// more 👍 than 👎) or rejected (dismissed as a false positive, or more 👎).
// `rate` is accepted over the two together, null while nothing is decided.
export interface FindingAcceptance {
  accepted: number
  rejected: number
  undecided: number
  rate: number | null
  reactions: { up: number; down: number }
  note: string
  // Least accepted first; groups with nothing decided are left out.
  by: {
    category: AcceptanceRow<FindingCategory | "other">[]
    model: AcceptanceRow<string | null>[]
    rule: AcceptanceRow<string>[]
  }
}

export interface AcceptanceRow<K> {
  key: K
  accepted: number
  rejected: number
  decided: number
  rate: number | null
}

export interface FalsePositiveRow<K> {
  key: K
  found: number
  falsePositives: number
  rate: number | null
}

export type CalibrationGroupBy = "none" | "model" | "category"

// One tenth of the confidence range. confirmed: fixed; falsePositives:
// dismissed as one; the rates are over `decided` (the two together) and null
// while nothing in the bucket is decided.
export interface CalibrationBucket {
  min: number
  max: number
  found: number
  confirmed: number
  falsePositives: number
  decided: number
  confirmedRate: number | null
  falsePositiveRate: number | null
}

// GET /api/findings/calibration. One group with a null key unless grouped.
export interface FindingCalibration {
  days: number
  groupBy: CalibrationGroupBy
  selfReported: true
  note: string
  groups: { key: string | null; found: number; buckets: CalibrationBucket[] }[]
}

// GET /api/findings/:id: the row, plus the full finding and its change from the
// run that last reported it, when that run and its result are still readable.
export interface FindingDetail {
  finding: FindingRow
  detail: Finding | null
  change: ReviewResult["change"] | null
}

export type FindingSortKey = "title" | "number" | "repository" | "state" | "severity" | "category" | "kind" | "author"
