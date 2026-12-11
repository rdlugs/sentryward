import type { ReactNode } from "react"
import { AlertTriangle } from "lucide-react"
import { TablePagination } from "@/components/TablePagination"
import { Alert, AlertTitle } from "@/components/ui/alert"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { paginate, usePagination } from "@/hooks/use-pagination"
import { plural } from "@/lib/plural"
import { cn } from "@/lib/utils"
import { useFindingStats } from "./api"
import { CATEGORY_LABEL } from "./options"
import type { AcceptanceRow, FindingCategory } from "./types"

// Below this many decided findings a rate is mostly noise, as in the
// false-positive breakdown.
export const MIN_DECIDED = 5

// Distinct from the false-positive tables' prefixes, so each pages on its own.
// Exported for the repository filter, which scopes these tables and so resets them.
export const ACCEPTANCE_MODEL_PAGINATION = "acModel"
export const ACCEPTANCE_RULE_PAGINATION = "acRule"

interface Group<K> {
  label: string
  prefix?: string
  rows: AcceptanceRow<K>[]
  name: (key: K) => ReactNode
}

function AcceptanceTable<K>({ label, rows, name }: Omit<Group<K>, "prefix">) {
  return (
    <Table aria-label={`Acceptance by ${label.toLowerCase()}`}>
      <TableHeader>
        <TableRow>
          <TableHead>{label}</TableHead>
          <TableHead className="text-right">Accepted</TableHead>
          <TableHead className="text-right">Rejected</TableHead>
          <TableHead className="text-right">Rate</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={String(row.key)}>
            <TableCell>{name(row.key)}</TableCell>
            <TableCell className="text-right tabular-nums">{row.accepted}</TableCell>
            <TableCell className="text-right tabular-nums">{row.rejected}</TableCell>
            <TableCell className="text-right tabular-nums">{row.rate === null ? "-" : `${row.rate}%`}</TableCell>
          </TableRow>
        ))}
        {rows.length === 0 && (
          <TableRow>
            <TableCell colSpan={4} className="text-muted-foreground">
              Not enough decided findings yet
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  )
}

// Its own component so the pagination hook only runs for the tables that page.
function PagedAcceptanceTable<K>({ prefix, rows, ...table }: Omit<Group<K>, "prefix"> & { prefix: string }) {
  const pagination = usePagination(prefix)
  const page = paginate(rows, pagination.page, pagination.size)
  return (
    <>
      <AcceptanceTable {...table} rows={page.rows} />
      {rows.length > 0 && (
        <TablePagination
          page={page.page}
          size={pagination.size}
          total={page.total}
          onPageChange={pagination.setPage}
          onSizeChange={pagination.setSize}
        />
      )}
    </>
  )
}

function GroupTable<K>({ prefix, rows, ...table }: Group<K>) {
  const shown = rows.filter((row) => row.decided >= MIN_DECIDED)
  const hidden = rows.length - shown.length
  return (
    <div className="flex flex-col gap-2">
      {prefix ? <PagedAcceptanceTable {...table} prefix={prefix} rows={shown} /> : <AcceptanceTable {...table} rows={shown} />}
      {hidden > 0 && (
        <p className="text-xs text-muted-foreground">
          {hidden} {hidden === 1 ? "row" : "rows"} with fewer than {MIN_DECIDED} decided findings hidden
        </p>
      )}
    </div>
  )
}

function categoryLabel(key: FindingCategory | "other") {
  return key === "other" ? "Other" : CATEGORY_LABEL[key]
}

interface AcceptanceBreakdownProps {
  repoId?: string
  repoName?: string | null
}

// How findings were received, from fixes, false-positive dismissals and 👍/👎
// on their inline comments together. Shares the stats query with the cards
// and the false-positive breakdown, which already shows the empty state, so
// this stays out of the way when there is nothing decided.
export function AcceptanceBreakdown({ repoId, repoName }: AcceptanceBreakdownProps) {
  const { data, isPending, isError } = useFindingStats(repoId)
  if (isPending) return <Skeleton className="h-64 w-full" />
  if (isError)
    return (
      <Alert variant="destructive">
        <AlertTriangle />
        <AlertTitle>Could not load acceptance stats.</AlertTitle>
      </Alert>
    )
  const { acceptance } = data
  if (acceptance.accepted + acceptance.rejected === 0) return null

  const by = acceptance.by
  return (
    <Card aria-label="Acceptance breakdown" role="region">
      <CardHeader>
        <CardTitle>How findings were received</CardTitle>
        <CardDescription>
          Findings first seen in the last {plural(data.days, "day")}
          {repoName ? ` in ${repoName}` : ""}: {acceptance.accepted} accepted, {acceptance.rejected} rejected,{" "}
          {acceptance.undecided} undecided. Reactions counted: 👍 {acceptance.reactions.up}, 👎 {acceptance.reactions.down}.
        </CardDescription>
        <p className="text-xs text-muted-foreground">{acceptance.note}</p>
      </CardHeader>
      <CardContent className={cn("grid gap-6", by.rule.length > 0 ? "lg:grid-cols-3" : "lg:grid-cols-2")}>
        <GroupTable label="Category" rows={by.category} name={categoryLabel} />
        <GroupTable
          label="Model"
          prefix={ACCEPTANCE_MODEL_PAGINATION}
          rows={by.model}
          name={(key) => (key === null ? <span className="text-muted-foreground">Analyzer or unrecorded</span> : <code className="text-xs">{key}</code>)}
        />
        {by.rule.length > 0 && (
          <GroupTable
            label="Rule"
            prefix={ACCEPTANCE_RULE_PAGINATION}
            rows={by.rule}
            name={(key) => <code className="text-xs">{key}</code>}
          />
        )}
      </CardContent>
    </Card>
  )
}
