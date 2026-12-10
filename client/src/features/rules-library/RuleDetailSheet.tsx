import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { MultiSelect } from "@/components/MultiSelect"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import type { ForgeRepo } from "@/features/forge/api"
import { errorText, useAddLibraryRule, useLibraryRule, type LibraryRuleDetail } from "./api"
import { RuleBadges } from "./RuleCard"
import { decodeTarget, targetOptions } from "./targets"

function Section(props: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{props.title}</h3>
      {props.children}
    </section>
  )
}

function Example(props: { label: string; code: string; tone: "bad" | "good" }) {
  return (
    <Section title={props.label}>
      <pre
        className={
          props.tone === "bad"
            ? "overflow-x-auto rounded-md border border-destructive/30 bg-destructive/5 p-3 font-mono text-xs"
            : "overflow-x-auto rounded-md border border-emerald-600/30 bg-emerald-500/5 p-3 font-mono text-xs"
        }
      >
        {props.code.trimEnd()}
      </pre>
    </Section>
  )
}

function AddForm(props: { rule: LibraryRuleDetail; repos: ForgeRepo[] }) {
  const add = useAddLibraryRule()
  const [values, setValues] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const added = new Set(props.rule.addedTo.map((place) => place.targetKey))
  const options = targetOptions(props.repos, added)

  async function onAdd() {
    setError(undefined)
    if (!values.length) {
      setError("Choose where to add the rule")
      return
    }
    try {
      await add.mutateAsync({ id: props.rule.id, targets: values.map(decodeTarget) })
      const labels = options.filter((option) => values.includes(option.value)).map((option) => option.label)
      toast.success(`Added ${props.rule.id} to ${labels.join(", ")}`)
      setValues([])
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
          onValuesChange={setValues}
          options={options}
          placeholder="Choose settings"
          aria-invalid={Boolean(error) || undefined}
        />
        <FieldDescription>
          Adds a copy to those settings. The copy is a normal rule: edit or delete it in{" "}
          <Link to="/configuration" className="underline underline-offset-2">
            Review settings
          </Link>
          .
        </FieldDescription>
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <Button type="button" onClick={onAdd} disabled={add.isPending} className="self-start">
        {add.isPending && <Loader2 className="animate-spin" />}
        Add to my rules
      </Button>
    </div>
  )
}

// The full rule: why it matters, what the review checks, examples, and for
// admins where to add it.
export function RuleDetailSheet(props: {
  ruleId: string | null
  onOpenChange: (open: boolean) => void
  repos: ForgeRepo[]
  canManage: boolean
  packTitle?: string
}) {
  const detail = useLibraryRule(props.ruleId)
  const rule = detail.data?.rule

  return (
    <Sheet open={props.ruleId !== null} onOpenChange={props.onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{rule?.title ?? "Rule"}</SheetTitle>
          <SheetDescription className="font-mono text-xs">
            {props.ruleId}
            {props.packTitle && <span className="font-sans"> · {props.packTitle}</span>}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-4">
          {detail.isPending ? (
            <div className="flex flex-col gap-3" aria-label="Loading rule">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : detail.isError || !rule ? (
            <p className="text-sm text-destructive">Could not load the rule.</p>
          ) : (
            <>
              <RuleBadges rule={rule} />
              <Section title="Why it matters">
                <p>{rule.why}</p>
              </Section>
              <Section title="Instructions">
                <p className="whitespace-pre-line">{rule.instructions}</p>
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
                <Section title="Pattern">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">{rule.pattern}</code>
                  <p className="text-xs text-muted-foreground">Checked on added lines without a model, so the same diff always gives the same findings.</p>
                </Section>
              )}
              {rule.addedTo.length > 0 && (
                <Section title="Added to">
                  <ul className="list-disc pl-5">
                    {rule.addedTo.map((place) => (
                      <li key={place.targetKey}>{place.label}</li>
                    ))}
                  </ul>
                </Section>
              )}
            </>
          )}
        </div>
        {rule && (
          <SheetFooter className="border-t">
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
