import { useState } from "react"
import { useSearchParams } from "react-router"
import { BookOpen, ChevronLeft, ChevronRight, Package, RotateCw, Search } from "lucide-react"
import { PageHeader } from "@/components/PageHeader"
import { PageShell } from "@/components/PageShell"
import { SearchableSelect } from "@/components/SearchableSelect"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useAuth } from "@/features/auth/useAuth"
import { useRepos } from "@/features/forge/api"
import type { Severity } from "@/features/reviews/types"
import { AddPackDialog } from "@/features/rules-library/AddPackDialog"
import { languageLabel, useLibrary, useLibraryPacks, type LibraryFilters, type LibraryPack } from "@/features/rules-library/api"
import { RuleCard } from "@/features/rules-library/RuleCard"
import { RuleDetailSheet } from "@/features/rules-library/RuleDetailSheet"

const SEVERITIES: Severity[] = ["critical", "major", "minor", "info"]
const ANY = "any"

// Filters live in the URL, so a link (the empty rules list's, or one shared)
// opens the library already filtered.
function useFilters(): [LibraryFilters, (change: Partial<LibraryFilters>) => void] {
  const [params, setParams] = useSearchParams()
  const filters: LibraryFilters = {
    q: params.get("q") ?? undefined,
    severity: (params.get("severity") as Severity | null) ?? undefined,
    language: params.get("language") ?? undefined,
    pack: params.get("pack") ?? undefined,
    plugAndPlay: params.get("plugAndPlay") === "true" || undefined,
    page: Number(params.get("page")) || 1,
  }
  function update(change: Partial<LibraryFilters>) {
    // Any filter change starts again from the first page.
    const next = { ...filters, page: 1, ...change }
    const out = new URLSearchParams()
    if (next.q) out.set("q", next.q)
    if (next.severity) out.set("severity", next.severity)
    if (next.language) out.set("language", next.language)
    if (next.pack) out.set("pack", next.pack)
    if (next.plugAndPlay) out.set("plugAndPlay", "true")
    if (next.page && next.page > 1) out.set("page", String(next.page))
    setParams(out, { replace: true })
  }
  return [filters, update]
}

function GridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Loading rules">
      {[0, 1, 2].map((index) => (
        <div key={index} className="flex flex-col gap-3 rounded-xl border p-6">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-5 w-40" />
        </div>
      ))}
    </div>
  )
}

function PackCard(props: { pack: LibraryPack; canManage: boolean; onShow: () => void; onAdd: () => void }) {
  const { pack } = props
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Package className="size-4 text-muted-foreground" />
          {pack.title}
        </CardTitle>
        <CardAction>
          <Badge variant="outline">{pack.ruleCount} rules</Badge>
        </CardAction>
        <CardDescription>{pack.description}</CardDescription>
      </CardHeader>
      <CardFooter className="mt-auto gap-2">
        <Button type="button" size="sm" variant="outline" onClick={props.onShow}>
          Show rules
        </Button>
        {props.canManage && (
          <Button type="button" size="sm" onClick={props.onAdd} aria-label={`Add ${pack.title} pack`}>
            Add pack
          </Button>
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
  const list = useLibrary(filters)
  const packs = useLibraryPacks()
  const repos = useRepos()
  const [openRule, setOpenRule] = useState<string | null>(null)
  const [addingPack, setAddingPack] = useState<LibraryPack | null>(null)

  const data = list.data
  const packTitles = new Map((data?.packs ?? []).map((pack) => [pack.id, pack.title]))
  const featured = (packs.data?.packs ?? []).filter((pack) => pack.featured || pack.id === filters.pack)
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1
  const openPackTitle = openRule ? packTitles.get(data?.rules.find((rule) => rule.id === openRule)?.pack ?? "") : undefined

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

  return (
    <PageShell>
      <PageHeader
        title="Rules library"
        description="Ready-made team rules to copy into your review settings. A copy is a normal rule: edit or delete it like one you wrote."
      />

      {featured.length > 0 && (
        <section aria-label="Packs" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {featured.map((pack) => (
            <PackCard
              key={pack.id}
              pack={pack}
              canManage={canManage}
              onShow={() => setFilters({ pack: pack.id })}
              onAdd={() => setAddingPack(pack)}
            />
          ))}
        </section>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <form
          role="search"
          className="relative min-w-56 flex-1"
          onSubmit={(event) => {
            event.preventDefault()
            setFilters({ q: search.trim() || undefined })
          }}
        >
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search rules"
            placeholder="Search rules"
            className="pl-8"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onBlur={() => (search.trim() || undefined) !== filters.q && setFilters({ q: search.trim() || undefined })}
          />
        </form>
        <SearchableSelect
          className="w-40"
          value={filters.severity ?? ANY}
          onValueChange={(value) => setFilters({ severity: value === ANY ? undefined : (value as Severity) })}
          options={severityOptions}
          aria-label="Severity"
        />
        <SearchableSelect
          className="w-40"
          value={filters.language ?? ANY}
          onValueChange={(value) => setFilters({ language: value === ANY ? undefined : value })}
          options={languageOptions}
          aria-label="Language"
        />
        <SearchableSelect
          className="w-44"
          value={filters.pack ?? ANY}
          onValueChange={(value) => setFilters({ pack: value === ANY ? undefined : value })}
          options={packOptions}
          aria-label="Pack"
        />
        <div className="flex h-8 items-center gap-2">
          <Switch
            id="library-plug-and-play"
            checked={Boolean(filters.plugAndPlay)}
            onCheckedChange={(checked) => setFilters({ plugAndPlay: checked || undefined })}
          />
          <Label htmlFor="library-plug-and-play">Plug and play</Label>
        </div>
      </div>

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
        </Empty>
      ) : (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {data!.total === 1 ? "1 rule" : `${data!.total} rules`}
          </p>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {data!.rules.map((rule) => (
              <RuleCard key={rule.id} rule={rule} packTitle={packTitles.get(rule.pack)} onOpen={() => setOpenRule(rule.id)} />
            ))}
          </div>
          {pages > 1 && (
            <nav aria-label="Pages" className="flex items-center justify-center gap-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={data!.page <= 1}
                onClick={() => setFilters({ page: data!.page - 1 })}
              >
                <ChevronLeft />
                Previous
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {data!.page} of {pages}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={data!.page >= pages}
                onClick={() => setFilters({ page: data!.page + 1 })}
              >
                Next
                <ChevronRight />
              </Button>
            </nav>
          )}
        </>
      )}

      <RuleDetailSheet
        ruleId={openRule}
        onOpenChange={(open) => !open && setOpenRule(null)}
        repos={repos.data?.repos ?? []}
        canManage={canManage}
        packTitle={openPackTitle}
      />
      <AddPackDialog pack={addingPack} repos={repos.data?.repos ?? []} onOpenChange={(open) => !open && setAddingPack(null)} />
    </PageShell>
  )
}

function Count({ n }: { n: number | undefined }) {
  return <span className="ml-auto text-xs text-muted-foreground tabular-nums">{n ?? 0}</span>
}
