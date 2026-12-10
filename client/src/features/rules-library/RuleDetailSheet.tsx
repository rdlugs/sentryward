import { useState, type KeyboardEvent, type ReactNode } from "react"
import { Link } from "react-router"
import { Check, ChevronLeft, ChevronRight, Copy, Loader2, MapPin, Package } from "lucide-react"
import { toast } from "sonner"
import { MultiSelect } from "@/components/MultiSelect"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import type { ForgeRepo } from "@/features/forge/api"
import { cn } from "@/lib/utils"
import { errorText, useAddLibraryRule, useLibraryRule, type LibraryRuleDetail } from "./api"
import { RuleBadges } from "./RuleCard"
import { decodeTarget, targetOptions } from "./targets"

function Section(props: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{props.title}</h3>
        {props.action}
      </div>
      {props.children}
    </section>
  )
}

function CopyButton(props: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  async function onCopy() {
    try {
      await navigator.clipboard.writeText(props.text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error("Could not copy to the clipboard")
    }
  }
  return (
    <Button type="button" variant="ghost" size="icon-xs" onClick={onCopy} aria-label={props.label}>
      {copied ? <Check className="text-emerald-600" /> : <Copy />}
    </Button>
  )
}

function Example(props: { label: string; code: string; tone: "bad" | "good" }) {
  const code = props.code.trimEnd()
  return (
    <Section title={props.label} action={<CopyButton text={code} label={`Copy ${props.label.toLowerCase()}`} />}>
      <pre
        className={cn(
          "overflow-x-auto rounded-md border border-l-4 p-3 font-mono text-xs leading-relaxed",
          props.tone === "bad" ? "border-destructive/30 border-l-destructive bg-destructive/5" : "border-emerald-600/30 border-l-emerald-600 bg-emerald-500/5",
        )}
      >
        {code}
      </pre>
    </Section>
  )
}

function AddForm(props: { rule: LibraryRuleDetail; repos: ForgeRepo[] }) {
  const add = useAddLibraryRule()
  const [values, setValues] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const [justAdded, setJustAdded] = useState(false)
  const added = new Set(props.rule.addedTo.map((place) => place.targetKey))
  const options = targetOptions(props.repos, added, values)

  async function onAdd() {
    setError(undefined)
    setJustAdded(false)
    if (!values.length) {
      setError("Choose where to add the rule")
      return
    }
    try {
      await add.mutateAsync({ id: props.rule.id, targets: values.map(decodeTarget) })
      const labels = options.filter((option) => values.includes(option.value)).map((option) => option.label)
      toast.success(`Added ${props.rule.id} to ${labels.join(", ")}`)
      setValues([])
      setJustAdded(true)
    } catch (caught) {
      setError(errorText(caught, "Could not add the rule"))
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Field data-invalid={Boolean(error) || undefined}>
        <FieldLabel htmlFor="library-add-targets">Add to</FieldLabel>
        <MultiSelect
          id="library-add-targets"
          values={values}
          onValuesChange={(next) => {
            setValues(next)
            if (next.length) setError(undefined)
          }}
          options={options}
          placeholder="Choose settings"
          aria-invalid={Boolean(error) || undefined}
        />
        <FieldDescription>Adds a copy to those settings. The copy is a normal rule: edit or delete it like one you wrote.</FieldDescription>
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={onAdd} disabled={add.isPending}>
          {add.isPending && <Loader2 className="animate-spin" />}
          Add to my rules
        </Button>
        {justAdded && (
          <Link to="/configuration" className="text-sm text-primary underline-offset-4 hover:underline">
            View in Review settings
          </Link>
        )}
      </div>
    </div>
  )
}

// Arrow keys step through the result page, unless the key belongs to a field
// or an open picker (portaled, but React still bubbles its events here).
function isTyping(target: EventTarget) {
  return target instanceof HTMLElement && target.closest("input, textarea, select, [role=combobox], [role=listbox], [role=option], [contenteditable=true]") !== null
}

// The full rule: why it matters, what the review checks, examples, and for
// admins where to add it.
export function RuleDetailSheet(props: {
  ruleId: string | null
  onOpenChange: (open: boolean) => void
  repos: ForgeRepo[]
  canManage: boolean
  packTitle?: string
  // The rules on the current page, in order, for previous and next.
  ruleIds?: string[]
  onNavigate?: (id: string) => void
  onShowPack?: (pack: string) => void
}) {
  const detail = useLibraryRule(props.ruleId)
  const rule = detail.data?.rule
  const ids = props.ruleIds ?? []
  const index = props.ruleId ? ids.indexOf(props.ruleId) : -1
  const previous = index > 0 ? ids[index - 1] : undefined
  const next = index >= 0 && index < ids.length - 1 ? ids[index + 1] : undefined

  function onKeyDown(event: KeyboardEvent) {
    if (!props.onNavigate || isTyping(event.target)) return
    if (event.key === "ArrowLeft" && previous) props.onNavigate(previous)
    else if (event.key === "ArrowRight" && next) props.onNavigate(next)
  }

  return (
    <Sheet open={props.ruleId !== null} onOpenChange={props.onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl" onKeyDown={onKeyDown}>
        <SheetHeader className="gap-2 border-b pr-12">
          {props.onNavigate && ids.length > 1 && index >= 0 && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Previous rule"
                disabled={!previous}
                onClick={() => previous && props.onNavigate!(previous)}
              >
                <ChevronLeft />
              </Button>
              <span className="tabular-nums">
                {index + 1} of {ids.length}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Next rule"
                disabled={!next}
                onClick={() => next && props.onNavigate!(next)}
              >
                <ChevronRight />
              </Button>
            </div>
          )}
          <SheetTitle className="text-lg leading-snug">{rule?.title ?? "Rule"}</SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-mono">{props.ruleId}</span>
            {props.packTitle && rule && (
              <>
                <span aria-hidden>·</span>
                {props.onShowPack ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 underline-offset-2 hover:text-foreground hover:underline"
                    onClick={() => props.onShowPack!(rule.pack)}
                    aria-label={`Show the ${props.packTitle} pack`}
                  >
                    <Package className="size-3" />
                    {props.packTitle}
                  </button>
                ) : (
                  <span>{props.packTitle}</span>
                )}
              </>
            )}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-4">
          {detail.isPending ? (
            <div className="flex flex-col gap-3" aria-label="Loading rule">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : detail.isError || !rule ? (
            <div className="flex items-center gap-3">
              <p className="text-sm text-destructive">Could not load the rule.</p>
              <Button type="button" variant="outline" size="sm" onClick={() => detail.refetch()}>
                Retry
              </Button>
            </div>
          ) : (
            <>
              <RuleBadges rule={rule} />
              {rule.addedTo.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <MapPin className="size-3.5" aria-hidden />
                    Added to
                  </span>
                  {rule.addedTo.map((place) => (
                    <Badge key={place.targetKey} variant="outline" className="font-normal">
                      {place.label}
                    </Badge>
                  ))}
                </div>
              )}
              <Section title="Why it matters">
                <p className="leading-relaxed">{rule.why}</p>
              </Section>
              <Section title="Instructions">
                <p className="leading-relaxed whitespace-pre-line">{rule.instructions}</p>
              </Section>
              {rule.badExample && <Example label="Bad example" code={rule.badExample} tone="bad" />}
              {rule.goodExample && <Example label="Good example" code={rule.goodExample} tone="good" />}
              {rule.paths.length > 0 && (
                <Section title="Applies to">
                  <ul className="flex flex-wrap gap-1.5 font-mono text-xs">
                    {rule.paths.map((path) => (
                      <li key={path} className="rounded bg-muted px-1.5 py-0.5">
                        {path}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {rule.pattern && (
                <Section title="Pattern" action={<CopyButton text={rule.pattern} label="Copy pattern" />}>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">{rule.pattern}</code>
                  <p className="text-xs text-muted-foreground">Checked on added lines without a model, so the same diff always gives the same findings.</p>
                </Section>
              )}
            </>
          )}
        </div>
        {rule && (
          <SheetFooter className="sticky bottom-0 mt-auto border-t bg-popover">
            {props.canManage ? (
              <AddForm key={rule.id} rule={rule} repos={props.repos} />
            ) : (
              <p className="text-sm text-muted-foreground">Ask a workspace owner or admin to add this rule.</p>
            )}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  )
}
