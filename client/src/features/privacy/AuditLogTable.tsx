import { useEffect, useState } from "react"
import { Download, Loader2 } from "lucide-react"
import { toast } from "sonner"
import {
  ActiveFilterChips,
  FilterPopover,
  FilterSelect,
  FilterToolbar,
  NoMatchesRow,
  SearchInput,
  type ActiveFilter,
} from "@/components/TableFilters"
import { TablePagination } from "@/components/TablePagination"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { LlmProvider } from "@/features/llm-connections/api"
import { useDebounced } from "@/hooks/use-debounced"
import { usePagination } from "@/hooks/use-pagination"
import { downloadFile } from "@/lib/download"
import { ALL, selectedLabel } from "@/lib/filters"
import { localDateStamp, timeAgo } from "@/lib/time"
import {
  fetchAuditExport,
  PROVIDER_OPTIONS,
  useAuditLog,
  type AuditPurpose,
  type AuditQuery,
  type AuditScope,
} from "./api"

const PURPOSE_OPTIONS: { value: AuditPurpose; label: string }[] = [
  { value: "review", label: "Review" },
  { value: "walkthrough", label: "Walkthrough" },
  { value: "verify", label: "Verify" },
  { value: "probe", label: "Capability probe" },
  { value: "reply", label: "Thread reply" },
  { value: "rule_suggest", label: "Rule suggestions" },
  { value: "test", label: "Connection test" },
]

const OUTCOME_OPTIONS = [
  { value: "ok", label: "Succeeded" },
  { value: "failed", label: "Failed" },
]

// Presets cover most audits without a date picker; a custom range splits an
// export past the server's row cap.
const PERIOD_PRESETS = { "24h": 24, "7d": 7 * 24, "30d": 30 * 24 } as const
type PeriodPreset = keyof typeof PERIOD_PRESETS
const CUSTOM = "custom"

const PERIOD_OPTIONS = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: CUSTOM, label: "Custom range" },
]

// Rounded down to the minute so the list's query key holds still between
// renders; computed again for each export so the file covers the period its
// label names, however long the tab has been open.
function presetStart(preset: PeriodPreset, now = Date.now()): string {
  const start = now - PERIOD_PRESETS[preset] * 3_600_000
  return new Date(start - (start % 60_000)).toISOString()
}

// A date input's YYYY-MM-DD, read as a day in the viewer's time zone (a string
// without a zone parses as local time), so the range is the days they picked.
// Null while it is not such a day yet: Chrome lets the year take up to 6
// digits, which Date cannot parse in this form, and toISOString() on the
// Invalid Date would throw during render.
function parseLocalDay(day: string, end = false): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const date = new Date(`${day}T${end ? "23:59:59.999" : "00:00:00"}`)
  return Number.isNaN(date.getTime()) ? null : date
}

const tokens = new Intl.NumberFormat()

// Outbound model requests: where each went and what it cost, never what was
// sent. The instance view adds the workspace column.
export function AuditLogTable({ scope }: { scope: AuditScope }) {
  const pagination = usePagination()
  const [provider, setProvider] = useState(ALL)
  const [purpose, setPurpose] = useState(ALL)
  const [outcome, setOutcome] = useState(ALL)
  const [period, setPeriod] = useState(ALL)
  // YYYY-MM-DD from the date inputs, sent as local day boundaries.
  const [customFrom, setCustomFrom] = useState("")
  const [customTo, setCustomTo] = useState("")
  // A day the input cannot hold yet is left out rather than applied, and a From
  // after To is applied in order rather than matching nothing (compared as
  // dates: as text, years of different lengths sort wrongly).
  const fromDay = parseLocalDay(customFrom)
  const toDay = parseLocalDay(customTo)
  const [rangeStart, rangeEnd] =
    fromDay && toDay && fromDay.getTime() > toDay.getTime()
      ? [customTo, customFrom]
      : [fromDay ? customFrom : "", toDay ? customTo : ""]
  const [query, setQuery] = useState("")
  const [exporting, setExporting] = useState(false)
  const q = useDebounced(query.trim())

  function buildFilters(): AuditQuery {
    let from: string | undefined
    let to: string | undefined
    if (period === CUSTOM) {
      from = parseLocalDay(rangeStart)?.toISOString()
      to = parseLocalDay(rangeEnd, true)?.toISOString()
    } else if (period in PERIOD_PRESETS) {
      from = presetStart(period as PeriodPreset)
    }
    return {
      provider: provider === ALL ? undefined : (provider as LlmProvider),
      purpose: purpose === ALL ? undefined : (purpose as AuditPurpose),
      outcome: outcome === ALL ? undefined : (outcome as "ok" | "failed"),
      from,
      to,
      q: q || undefined,
    }
  }
  const { data, isPending, isError } = useAuditLog(scope, {
    ...buildFilters(),
    page: pagination.page,
    limit: pagination.size,
  })

  // A page past the end falls back to the last real page.
  const lastPage = data ? Math.max(1, Math.ceil(data.total / pagination.size)) : 1
  useEffect(() => {
    if (pagination.page > lastPage) pagination.setPage(lastPage)
  }, [pagination, lastPage])

  // A new filter or search starts over at the first page.
  function filterBy<T>(set: (value: T) => void) {
    return (value: T) => {
      set(value)
      pagination.setPage(1)
    }
  }

  // Clears the custom dates too, so choosing "Custom range" again starts empty.
  function clearPeriod() {
    filterBy(setPeriod)(ALL)
    setCustomFrom("")
    setCustomTo("")
  }

  function clearFilters() {
    filterBy(setProvider)(ALL)
    setPurpose(ALL)
    setOutcome(ALL)
    clearPeriod()
  }

  function periodLabel() {
    if (period !== CUSTOM) return selectedLabel(period, PERIOD_OPTIONS)
    if (rangeStart && rangeEnd) return `${rangeStart} to ${rangeEnd}`
    if (rangeStart) return `from ${rangeStart}`
    if (rangeEnd) return `until ${rangeEnd}`
    return null
  }

  async function exportAs(format: "csv" | "json") {
    setExporting(true)
    const stamp = localDateStamp()
    let truncated = false
    let limit: number | null = null
    await downloadFile(
      fetchAuditExport(scope, buildFilters(), format).then((result) => {
        truncated = result.truncated
        limit = result.limit
        return result.text
      }),
      `sentryward-audit-${stamp}.${format}`,
      "Audit log",
      format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
    )
    // The file holds the newest rows only; without this it looks complete.
    if (truncated) {
      const newest = limit === null ? "newest" : `newest ${tokens.format(limit)}`
      toast.warning(`Export limited to the ${newest} requests. Narrow the filters to export the rest.`)
    }
    setExporting(false)
  }

  const activeFilters = [
    { label: "Provider", value: selectedLabel(provider, PROVIDER_OPTIONS), onRemove: () => filterBy(setProvider)(ALL) },
    { label: "Purpose", value: selectedLabel(purpose, PURPOSE_OPTIONS), onRemove: () => filterBy(setPurpose)(ALL) },
    { label: "Outcome", value: selectedLabel(outcome, OUTCOME_OPTIONS), onRemove: () => filterBy(setOutcome)(ALL) },
    { label: "Period", value: periodLabel(), onRemove: clearPeriod },
  ].filter((filter): filter is ActiveFilter => filter.value !== null)

  const instance = scope === "instance"
  const columns = instance ? 8 : 7

  return (
    <>
      <FilterToolbar>
        <ActiveFilterChips filters={activeFilters} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={exporting}>
              {exporting ? <Loader2 className="animate-spin" /> : <Download />}
              Export
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => exportAs("csv")}>CSV</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => exportAs("json")}>JSON</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <FilterPopover active={activeFilters.length > 0} onClear={clearFilters}>
          <FilterSelect
            id="audit-provider"
            label="Provider"
            allLabel="All providers"
            value={provider}
            onValueChange={filterBy(setProvider)}
            options={PROVIDER_OPTIONS}
          />
          <FilterSelect
            id="audit-purpose"
            label="Purpose"
            allLabel="All purposes"
            value={purpose}
            onValueChange={filterBy(setPurpose)}
            options={PURPOSE_OPTIONS}
          />
          <FilterSelect
            id="audit-outcome"
            label="Outcome"
            allLabel="All outcomes"
            value={outcome}
            onValueChange={filterBy(setOutcome)}
            options={OUTCOME_OPTIONS}
          />
          <FilterSelect
            id="audit-period"
            label="Period"
            allLabel="Any time"
            value={period}
            onValueChange={filterBy(setPeriod)}
            options={PERIOD_OPTIONS}
          />
          {period === CUSTOM && (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="audit-from" className="text-muted-foreground">
                  From
                </Label>
                <Input
                  id="audit-from"
                  type="date"
                  value={customFrom}
                  max={customTo || undefined}
                  onChange={(event) => filterBy(setCustomFrom)(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="audit-to" className="text-muted-foreground">
                  To
                </Label>
                <Input
                  id="audit-to"
                  type="date"
                  value={customTo}
                  min={customFrom || undefined}
                  onChange={(event) => filterBy(setCustomTo)(event.target.value)}
                />
              </div>
            </div>
          )}
        </FilterPopover>
        <SearchInput label="Search the audit log" value={query} onChange={filterBy(setQuery)} />
      </FilterToolbar>
      <Card>
        <CardHeader>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>
            Every request sent to a model provider{instance ? " from any workspace" : ""}: when, where to and how many
            tokens. Prompts, code and replies are never recorded.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isPending ? (
            <Loader2 className="animate-spin text-muted-foreground" />
          ) : isError ? (
            <p className="text-sm text-destructive">Could not load the audit log.</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    {instance && <TableHead>Workspace</TableHead>}
                    <TableHead>Repository</TableHead>
                    <TableHead>Purpose</TableHead>
                    <TableHead>Model</TableHead>
                    <TableHead>Host</TableHead>
                    <TableHead className="text-right">Tokens in / out</TableHead>
                    <TableHead>Outcome</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.entries.length === 0 && (
                    <NoMatchesRow colSpan={columns}>No model requests match your filters.</NoMatchesRow>
                  )}
                  {data.entries.map((entry) => (
                    <TableRow key={entry.id}>
                      <TableCell className="text-muted-foreground" title={new Date(entry.createdAt).toLocaleString()}>
                        {timeAgo(entry.createdAt)}
                      </TableCell>
                      {instance && <TableCell>{entry.workspaceName}</TableCell>}
                      <TableCell>
                        {entry.repository ? (
                          <>
                            {entry.repository}
                            {entry.changeNumber !== null && (
                              <span className="text-muted-foreground"> #{entry.changeNumber}</span>
                            )}
                          </>
                        ) : (
                          <span className="text-muted-foreground">Dashboard</span>
                        )}
                      </TableCell>
                      <TableCell>{selectedLabel(entry.purpose, PURPOSE_OPTIONS) ?? entry.purpose}</TableCell>
                      <TableCell className="font-mono text-xs">{entry.model}</TableCell>
                      <TableCell className="font-mono text-xs">{entry.host}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {tokens.format(entry.inputTokens)} / {tokens.format(entry.outputTokens)}
                      </TableCell>
                      <TableCell>
                        {entry.outcome === "ok" ? (
                          <Badge variant="outline">OK</Badge>
                        ) : (
                          <Badge variant="outline" className="border-destructive/40 text-destructive">
                            Failed{entry.errorKind ? ` (${entry.errorKind})` : ""}
                          </Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {data.total > 0 && (
                <TablePagination
                  page={Math.min(pagination.page, lastPage)}
                  size={pagination.size}
                  total={data.total}
                  onPageChange={pagination.setPage}
                  onSizeChange={pagination.setSize}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>
    </>
  )
}
