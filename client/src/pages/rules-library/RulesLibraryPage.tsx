import { useEffect, useRef, useState } from "react"
import { useSearchParams } from "react-router"
import { BookOpen, Check, ChevronLeft, ChevronRight, Loader2, Package, RotateCw, Search, X } from "lucide-react"
import { PageHeader } from "@/components/PageHeader"
import { PageShell } from "@/components/PageShell"
import { SearchableSelect } from "@/components/SearchableSelect"
import { ActiveFilterChips, type ActiveFilter } from "@/components/TableFilters"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useAuth } from "@/features/auth/useAuth"
import { useRepos } from "@/features/forge/api"
import type { Severity } from "@/features/reviews/types"
import { AddPackDialog } from "@/features/rules-library/AddPackDialog"
import {
  languageLabel,
  rulesText,
  useLibrary,
  useLibraryPacks,
  type LibraryFilters,
  type LibraryPack,
} from "@/features/rules-library/api"
import { RuleCard } from "@/features/rules-library/RuleCard"
import { RuleDetailSheet } from "@/features/rules-library/RuleDetailSheet"
import { cn } from "@/lib/utils"

const SEVERITIES: Severity[] = ["critical", "major", "minor", "info"]
const ANY = "any"

// Filters live in the URL, so a link (the empty rules list's, or one shared)
// opens the library already filtered.
function readFilters(params: URLSearchParams): LibraryFilters {
  return {
    q: params.get("q") ?? undefined,
    severity: (params.get("severity") as Severity | null) ?? undefined,
    language: params.get("language") ?? undefined,
    pack: params.get("pack") ?? undefined,
    plugAndPlay: params.get("plugAndPlay") === "true" || undefined,
    page: Number(params.get("page")) || 1,
  }
}

function useFilters(): [LibraryFilters, (change: Partial<LibraryFilters>) => void] {
  const [params, setParams] = useSearchParams()
  function update(change: Partial<LibraryFilters>) {
    // Built from the latest params rather than this render's, so the delayed
    // search does not undo a filter picked while it was waiting.
    setParams(
      (current) => {
        // Any filter change starts again from the first page.
        const next = { ...readFilters(current), page: 1, ...change }
        const out = new URLSearchParams()
        if (next.q) out.set("q", next.q)
        if (next.severity) out.set("severity", next.severity)
        if (next.language) out.set("language", next.language)
        if (next.pack) out.set("pack", next.pack)
        if (next.plugAndPlay) out.set("plugAndPlay", "true")
        if (next.page && next.page > 1) out.set("page", String(next.page))
        return out
      },
      { replace: true },
    )
  }
  return [readFilters(params), update]
}

// One pending callback at a time: scheduling replaces it, and leaving the page drops it.
function useDelayed() {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return {
    schedule(run: () => void, ms: number) {
      clearTimeout(timer.current)
      timer.current = setTimeout(run, ms)
    },
    cancel() {
      clearTimeout(timer.current)
    },
  }
}

// Scrolls a section into view; jsdom has no scrollIntoView, hence the optional call.
function scrollTo(element: HTMLElement | null) {
  element?.scrollIntoView?.({ behavior: "smooth", block: "start" })
}

function GridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Loading rules">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="flex flex-col gap-3 rounded-xl border border-l-4 px-5 py-4">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-5 w-40" />
          <Skeleton className="mt-2 h-3 w-32" />
        </div>
      ))}
    </div>
  )
}

function PackSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Loading packs">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex flex-col gap-3 rounded-xl border p-4">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-8 w-48" />
        </div>
      ))}
    </div>
  )
}

function PackCard(props: { pack: LibraryPack; selected: boolean; canManage: boolean; onToggle: () => void; onAdd: () => void }) {
  const { pack, selected } = props
  const inUse = pack.rules.filter((rule) => rule.addedTo.length > 0).length
  return (
    <Card size="sm" className={cn("transition-shadow", selected && "ring-2 ring-primary")} aria-current={selected || undefined}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Package className="size-4 text-muted-foreground" />
          {pack.title}
        </CardTitle>
        <CardAction>
          <Badge variant="outline">{rulesText(pack.ruleCount)}</Badge>
        </CardAction>
        <CardDescription>{pack.description}</CardDescription>
      </CardHeader>
      <CardFooter className="mt-auto flex-wrap gap-2">
        <Button type="button" size="sm" variant={selected ? "secondary" : "outline"} onClick={props.onToggle} aria-pressed={selected}>
          {selected ? (
            <>
              <X />
              Clear
            </>
          ) : (
            "Show rules"
          )}
        </Button>
        {props.canManage && (
          <Button type="button" size="sm" onClick={props.onAdd} aria-label={`Add ${pack.title} pack`}>
            Add pack
          </Button>
        )}
        {inUse > 0 && (
          <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
            <Check className="size-3.5 text-emerald-600" aria-hidden />
            {inUse} of {pack.rules.length} in use
          </span>
        )}
      </CardFooter>
    </Card>
  )
}

export function RulesLibraryPage() {
  const { workspace } = useAuth()
  const canManage = workspace?.role === "owner" || workspace?.role === "admin"
  const [filters, setFilters] = useFilters()
  const [search, setSearch] = useState(filters.q ?? "")
  const delayed = useDelayed()
  const list = useLibrary(filters)
  const packs = useLibraryPacks()
  const repos = useRepos()
  const [openRule, setOpenRule] = useState<string | null>(null)
  const [addingPack, setAddingPack] = useState<LibraryPack | null>(null)
  const [allPacks, setAllPacks] = useState(false)
  const resultsRef = useRef<HTMLHeadingElement>(null)

  // Searches as you type, once typing pauses. Enter, a chip or Clear applies
  // at once and cancels the pending search, so it cannot re-apply old text.
  function applySearch(text: string, delay = 0) {
    const apply = () => setFilters({ q: text.trim() || undefined })
    if (delay) delayed.schedule(apply, delay)
    else {
      delayed.cancel()
      apply()
    }
  }

  const data = list.data
  const packTitles = new Map((data?.packs ?? []).map((pack) => [pack.id, pack.title]))
  const allPackList = packs.data?.packs ?? []
  const shownPacks = allPacks ? allPackList : allPackList.filter((pack) => pack.featured || pack.id === filters.pack)
  const hiddenPacks = allPackList.length - allPackList.filter((pack) => pack.featured || pack.id === filters.pack).length
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1
  const openPackTitle = openRule ? packTitles.get(data?.rules.find((rule) => rule.id === openRule)?.pack ?? "") : undefined
  const refreshing = list.isFetching && list.isPlaceholderData

  function clearSearch() {
    setSearch("")
    applySearch("")
  }

  function clearAll() {
    setSearch("")
    delayed.cancel()
    setFilters({ q: undefined, severity: undefined, language: undefined, pack: undefined, plugAndPlay: undefined })
  }

  function showPack(pack: string | undefined) {
    setFilters({ pack })
    if (pack) scrollTo(resultsRef.current)
  }

  const active: ActiveFilter[] = [
    filters.q && { label: "Search", value: filters.q, onRemove: () => clearSearch() },
    filters.severity && { label: "Severity", value: filters.severity, onRemove: () => setFilters({ severity: undefined }) },
    filters.language && { label: "Language", value: languageLabel(filters.language), onRemove: () => setFilters({ language: undefined }) },
    filters.pack && { label: "Pack", value: packTitles.get(filters.pack) ?? filters.pack, onRemove: () => setFilters({ pack: undefined }) },
    filters.plugAndPlay && { label: "Plug and play", value: "Yes", onRemove: () => setFilters({ plugAndPlay: undefined }) },
  ].filter((filter): filter is ActiveFilter => Boolean(filter))

  const severityOptions = [
    { value: ANY, label: "Any severity" },
    ...SEVERITIES.map((value) => ({ value, label: value, badge: <Count n={data?.facets.severity[value]} /> })),
  ]
  const languageOptions = [
    { value: ANY, label: "Any language" },
    ...Object.keys(data?.facets.language ?? {})
      .sort((a, b) => languageLabel(a).localeCompare(languageLabel(b)))
      .map((value) => ({ value, label: languageLabel(value), badge: <Count n={data?.facets.language[value]} /> })),
  ]
  const packOptions = [
    { value: ANY, label: "All packs" },
    ...(data?.packs ?? []).map((pack) => ({ value: pack.id, label: pack.title, badge: <Count n={data?.facets.pack[pack.id]} /> })),
  ]

  function goToPage(page: number) {
    setFilters({ page })
    scrollTo(resultsRef.current)
  }

  const first = data ? (data.page - 1) * data.pageSize + 1 : 0
  const last = data ? Math.min(data.page * data.pageSize, data.total) : 0

  return (
    <PageShell>
      <PageHeader
        title="Rules library"
        description="Ready-made team rules to copy into your review settings. A copy is a normal rule: edit or delete it like one you wrote."
      />

      <section aria-labelledby="library-packs-heading" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 id="library-packs-heading" className="text-sm font-medium">
            Packs
          </h2>
          {(hiddenPacks > 0 || allPacks) && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setAllPacks((value) => !value)}>
              {allPacks ? "Show featured" : `Show all packs (${allPackList.length})`}
            </Button>
          )}
        </div>
        {packs.isPending ? (
          <PackSkeleton />
        ) : (
          shownPacks.length > 0 && (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {shownPacks.map((pack) => (
                <PackCard
                  key={pack.id}
                  pack={pack}
                  selected={filters.pack === pack.id}
                  canManage={canManage}
                  onToggle={() => showPack(filters.pack === pack.id ? undefined : pack.id)}
                  onAdd={() => setAddingPack(pack)}
                />
              ))}
            </div>
          )
        )}
      </section>

      <section aria-labelledby="library-rules-heading" className="flex scroll-mt-4 flex-col gap-4">
        <h2 id="library-rules-heading" ref={resultsRef} className="scroll-mt-4 text-sm font-medium">
          Rules
        </h2>

        <div className="flex flex-wrap items-center gap-2">
          <form
            role="search"
            className="w-full min-w-56 sm:w-auto sm:flex-1"
            onSubmit={(event) => {
              event.preventDefault()
              applySearch(search)
            }}
          >
            <InputGroup>
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
              <InputGroupInput
                aria-label="Search rules"
                placeholder="Search by title, id or purpose"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value)
                  applySearch(event.target.value, 300)
                }}
              />
              {search && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={clearSearch}>
                    <X />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
          </form>
          <SearchableSelect
            className="w-[calc(50%-0.25rem)] sm:w-40"
            value={filters.severity ?? ANY}
            onValueChange={(value) => setFilters({ severity: value === ANY ? undefined : (value as Severity) })}
            options={severityOptions}
            aria-label="Severity"
          />
          <SearchableSelect
            className="w-[calc(50%-0.25rem)] sm:w-40"
            value={filters.language ?? ANY}
            onValueChange={(value) => setFilters({ language: value === ANY ? undefined : value })}
            options={languageOptions}
            aria-label="Language"
          />
          <SearchableSelect
            className="w-[calc(50%-0.25rem)] sm:w-44"
            value={filters.pack ?? ANY}
            onValueChange={(value) => setFilters({ pack: value === ANY ? undefined : value })}
            options={packOptions}
            aria-label="Pack"
          />
          <div className="flex h-8 items-center gap-2 px-1">
            <Switch
              id="library-plug-and-play"
              checked={Boolean(filters.plugAndPlay)}
              onCheckedChange={(checked) => setFilters({ plugAndPlay: checked || undefined })}
            />
            <Label htmlFor="library-plug-and-play">Plug and play</Label>
          </div>
        </div>

        {active.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" aria-label="Active filters">
            <ActiveFilterChips filters={active} />
            <Button type="button" variant="ghost" size="sm" onClick={clearAll}>
              Clear filters
            </Button>
          </div>
        )}

        {list.isPending ? (
          <GridSkeleton />
        ) : list.isError ? (
          <div className="flex items-center gap-3">
            <p className="text-sm text-destructive">Could not load the rules library.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => list.refetch()}>
              <RotateCw />
              Retry
            </Button>
          </div>
        ) : data!.rules.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookOpen />
              </EmptyMedia>
              <EmptyTitle>No rules match</EmptyTitle>
              <EmptyDescription>Try another search, or clear a filter.</EmptyDescription>
            </EmptyHeader>
            {active.length > 0 && (
              <EmptyContent>
                <Button type="button" variant="outline" size="sm" onClick={clearAll}>
                  <X />
                  Clear filters
                </Button>
              </EmptyContent>
            )}
          </Empty>
        ) : (
          <>
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <p aria-live="polite">{pages > 1 ? `Showing ${first}-${last} of ${data!.total} rules` : rulesText(data!.total)}</p>
              {refreshing && <Loader2 className="size-3.5 animate-spin" aria-label="Updating" />}
            </div>
            <div className={cn("grid gap-4 transition-opacity sm:grid-cols-2 xl:grid-cols-3", refreshing && "opacity-60")}>
              {data!.rules.map((rule) => (
                <RuleCard key={rule.id} rule={rule} packTitle={packTitles.get(rule.pack)} onOpen={() => setOpenRule(rule.id)} />
              ))}
            </div>
            {pages > 1 && (
              <nav aria-label="Pages" className="flex items-center justify-center gap-3">
                <Button type="button" variant="outline" size="sm" disabled={data!.page <= 1} onClick={() => goToPage(data!.page - 1)}>
                  <ChevronLeft />
                  Previous
                </Button>
                <span className="text-sm text-muted-foreground tabular-nums">
                  Page {data!.page} of {pages}
                </span>
                <Button type="button" variant="outline" size="sm" disabled={data!.page >= pages} onClick={() => goToPage(data!.page + 1)}>
                  Next
                  <ChevronRight />
                </Button>
              </nav>
            )}
          </>
        )}
      </section>

      <RuleDetailSheet
        ruleId={openRule}
        onOpenChange={(open) => !open && setOpenRule(null)}
        repos={repos.data?.repos ?? []}
        canManage={canManage}
        packTitle={openPackTitle}
        ruleIds={data?.rules.map((rule) => rule.id)}
        onNavigate={setOpenRule}
        onShowPack={(pack) => {
          setOpenRule(null)
          showPack(pack)
        }}
      />
      <AddPackDialog pack={addingPack} repos={repos.data?.repos ?? []} onOpenChange={(open) => !open && setAddingPack(null)} />
    </PageShell>
  )
}

function Count({ n }: { n: number | undefined }) {
  return <span className="ml-auto text-xs text-muted-foreground tabular-nums">{n ?? 0}</span>
}
