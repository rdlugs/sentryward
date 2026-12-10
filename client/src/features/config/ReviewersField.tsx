import { useState, type ReactNode } from "react"
import { Link } from "react-router"
import { FlaskConical, Plus, Trash2, UserRoundSearch } from "lucide-react"
import { toast } from "sonner"
import { SearchableSelect } from "@/components/SearchableSelect"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useStartTrial } from "@/features/reviews/api"
import { ApiError } from "@/lib/api"
import type { CustomReviewer } from "./api"
import { CollapsibleRow, LockedList, LockedRow } from "./ListRow"
import {
  MAX_REVIEWERS,
  newReviewerRow,
  reviewerIdFrom,
  reviewerRowErrors,
  reviewerRowValid,
  toReviewer,
  type ReviewerRow,
} from "./settingsForm"

// The select's stand-in for "use review.severityFloor".
const SAME_FLOOR = "__same"

// Where a reviewer looks, in a few words: "every file", "server/**", "3 paths".
function pathSummary(paths: string[] | undefined) {
  if (!paths?.length) return "every file"
  return paths.length === 1 ? paths[0] : `${paths.length} paths`
}

// A reviewer's one-line summary: name, id, whether it runs, and where.
function ReviewerSummary(props: { name: string; id: string; enabled: boolean; paths?: string[]; placeholder: string }) {
  return (
    <>
      <span className={props.name ? "truncate font-medium" : "text-muted-foreground"}>{props.name || props.placeholder}</span>
      {props.id && <code className="truncate font-mono text-xs text-muted-foreground">{props.id}</code>}
      {!props.enabled && <Badge variant="outline">off</Badge>}
      <span className="text-xs text-muted-foreground">{pathSummary(props.paths)}</span>
    </>
  )
}

// Custom reviewers another layer sets, with that layer.
function ReviewerList(props: { reviewers: CustomReviewer[]; sources?: Record<string, string>; sourceLabel: (source: string) => string }) {
  return (
    <LockedList label="Inherited">
      {props.reviewers.map((reviewer) => {
        const source = props.sources?.[`reviewers.${reviewer.id}`]
        return (
          <LockedRow
            key={reviewer.id}
            source={source && props.sourceLabel(source)}
            summary={
              <ReviewerSummary
                name={reviewer.name}
                id={reviewer.id}
                enabled={reviewer.enabled !== false}
                paths={reviewer.paths}
                placeholder={reviewer.id}
              />
            }
          />
        )
      })}
    </LockedList>
  )
}

// Runs one row, as it stands in the form, on a real change without posting
// anything; the result opens on the review page.
function TrialForm(props: { row: ReviewerRow; n: number; disabled?: boolean }) {
  const [url, setUrl] = useState("")
  const [reviewId, setReviewId] = useState<string>()
  const start = useStartTrial()
  const ready = reviewerRowValid(props.row)

  async function onTry() {
    try {
      const { review } = await start.mutateAsync({ url: url.trim(), reviewer: toReviewer(props.row) })
      setReviewId(review.id)
    } catch (err) {
      toast.error(err instanceof ApiError ? (err.fieldErrors?.url?.[0] ?? err.message) : "Could not start the trial")
    }
  }

  return (
    <Field>
      <FieldLabel htmlFor={`reviewer-${props.n}-trial`}>Try on a pull or merge request</FieldLabel>
      <div className="flex gap-2">
        <Input
          id={`reviewer-${props.n}-trial`}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/acme/web/pull/42"
          disabled={props.disabled}
        />
        <Button
          type="button"
          variant="outline"
          onClick={onTry}
          disabled={props.disabled || !ready || !url.trim() || start.isPending}
        >
          <FlaskConical />
          Try it
        </Button>
      </div>
      <FieldDescription>
        Reviews the change with this reviewer as it is above, saved or not. Nothing is posted to the change, and the run
        uses the workspace's model budget.
        {reviewId && (
          <>
            {" "}
            <Link to={`/reviews/${reviewId}`} className="underline underline-offset-4">
              Open the trial
            </Link>
          </>
        )}
      </FieldDescription>
    </Field>
  )
}

export function ReviewersField(props: {
  rows: ReviewerRow[]
  onChange: (rows: ReviewerRow[]) => void
  isRepo: boolean
  severities: string[]
  // The custom reviewers from the layers below, which these add to.
  inherited?: CustomReviewer[]
  inheritedSources?: Record<string, string>
  sourceLabel: (source: string) => string
  error?: string
  disabled?: boolean
  // Trials are for those who may save settings.
  canTry?: boolean
}) {
  const { rows } = props
  const rowErrors = reviewerRowErrors(rows)
  // Saved reviewers start closed so the list can be scanned; one opened, added
  // or edited stays open, and one with a problem is always open.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const setOpen = (key: string, open: boolean) =>
    setOpened((current) => {
      const next = new Set(current)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  const hasErrors = (index: number) => Object.keys(rowErrors[index] ?? {}).length > 0
  const update = (index: number, change: Partial<ReviewerRow>) => {
    setOpen(rows[index]!.key, true)
    props.onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)))
  }
  const add = () => {
    const row = newReviewerRow()
    setOpen(row.key, true)
    props.onChange([...rows, row])
    requestAnimationFrame(() => document.getElementById(`reviewer-${rows.length + 1}-name`)?.focus())
  }
  const inheritedIds = new Map((props.inherited ?? []).map((r) => [r.id, props.inheritedSources?.[`reviewers.${r.id}`]]))
  const floorOptions = [
    { value: SAME_FLOOR, label: "Same as the review", description: "The severity floor on the Finding Types tab" },
    ...props.severities.map((value) => ({ value, label: value })),
  ]
  const total = (props.inherited?.length ?? 0) + rows.length

  const addButton = (
    <Button type="button" variant="outline" size="sm" onClick={add} disabled={props.disabled || total >= MAX_REVIEWERS}>
      <Plus />
      Add reviewer
    </Button>
  )
  const legendCount: ReactNode = total ? `${total} of ${MAX_REVIEWERS}` : undefined

  return (
    <FieldSet data-disabled={props.disabled} data-invalid={props.error ? true : undefined}>
      <FieldLegend className="flex items-center gap-2">
        Custom reviewers
        {legendCount && (
          <Badge variant="secondary" className="font-normal tabular-nums">
            {legendCount}
          </Badge>
        )}
      </FieldLegend>
      <FieldDescription className="-mt-3">
        Extra reviewers with instructions of your own, each reviewing the files it covers in a pass of its own. Their
        comments are tagged with their name. Every reviewer adds a model call per pass of a change it covers.{" "}
        {props.isRepo
          ? "Added to the global config's reviewers. The repository file can add more but not replace these."
          : "Applied to every repository. Repository settings and files can add reviewers but not replace these."}
      </FieldDescription>
      {props.inherited && props.inherited.length > 0 && (
        <ReviewerList reviewers={props.inherited} sources={props.inheritedSources} sourceLabel={props.sourceLabel} />
      )}
      {rows.length === 0 ? (
        <Empty className="border border-dashed p-5">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UserRoundSearch />
            </EmptyMedia>
            <EmptyTitle>No custom reviewers</EmptyTitle>
            <EmptyDescription>
              A custom reviewer looks for one kind of problem you describe, such as API contract breaks, and can be tried on
              a real change before saving.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{addButton}</EmptyContent>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row, index) => {
            const errors = rowErrors[index] ?? {}
            const n = index + 1
            const shadowedBy = inheritedIds.get(row.id.trim())
            const paths = row.paths.split("\n").map((path) => path.trim()).filter(Boolean)
            return (
              <CollapsibleRow
                key={row.key}
                open={opened.has(row.key) || hasErrors(index)}
                onOpenChange={(open) => setOpen(row.key, open)}
                label={`Reviewer ${n}${row.name.trim() ? `, ${row.name.trim()}` : ""}`}
                invalid={hasErrors(index) || inheritedIds.has(row.id.trim())}
                summary={
                  <ReviewerSummary
                    name={row.name.trim()}
                    id={row.id.trim()}
                    enabled={row.enabled}
                    paths={paths}
                    placeholder={`Reviewer ${n}`}
                  />
                }
                actions={
                  <>
                    <Switch
                      aria-label={`Reviewer ${n} enabled`}
                      checked={row.enabled}
                      onCheckedChange={(enabled) => props.onChange(rows.map((r, i) => (i === index ? { ...r, enabled } : r)))}
                      disabled={props.disabled}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove reviewer ${n}`}
                      onClick={() => props.onChange(rows.filter((_, i) => i !== index))}
                      disabled={props.disabled}
                    >
                      <Trash2 />
                    </Button>
                  </>
                }
              >
                <div className="grid gap-3 @md/field-group:grid-cols-2">
                  <Field data-invalid={errors.name ? true : undefined}>
                    <FieldLabel htmlFor={`reviewer-${n}-name`}>Name</FieldLabel>
                    <Input
                      id={`reviewer-${n}-name`}
                      value={row.name}
                      onChange={(e) => {
                        const name = e.target.value
                        // The id follows the name until someone types one.
                        const follows = !row.id || row.id === reviewerIdFrom(row.name)
                        update(index, { name, ...(follows ? { id: reviewerIdFrom(name) } : {}) })
                      }}
                      placeholder="API contracts"
                      disabled={props.disabled}
                      aria-invalid={errors.name ? true : undefined}
                    />
                    {errors.name && <FieldError>{errors.name}</FieldError>}
                  </Field>
                  <Field data-invalid={errors.id ? true : undefined}>
                    <FieldLabel htmlFor={`reviewer-${n}-id`}>Id</FieldLabel>
                    <Input
                      id={`reviewer-${n}-id`}
                      value={row.id}
                      onChange={(e) => update(index, { id: e.target.value })}
                      placeholder="api-contracts"
                      className="font-mono"
                      disabled={props.disabled}
                      aria-invalid={errors.id ? true : undefined}
                    />
                    {errors.id && <FieldError>{errors.id}</FieldError>}
                    {!errors.id && inheritedIds.has(row.id.trim()) && (
                      <FieldDescription className="text-destructive">
                        {shadowedBy ? `The ${props.sourceLabel(shadowedBy)}` : "An inherited reviewer"} already uses this id,
                        so that reviewer applies instead of this one.
                      </FieldDescription>
                    )}
                  </Field>
                </div>
                <Field data-invalid={errors.instructions ? true : undefined}>
                  <FieldLabel htmlFor={`reviewer-${n}-instructions`}>Looks for</FieldLabel>
                  <Textarea
                    id={`reviewer-${n}-instructions`}
                    value={row.instructions}
                    onChange={(e) => update(index, { instructions: e.target.value })}
                    placeholder="Response shapes that change without a version bump, and handlers that return fields the client does not expect."
                    rows={3}
                    disabled={props.disabled}
                    aria-invalid={errors.instructions ? true : undefined}
                  />
                  <FieldDescription>One kind of problem works best: this reviewer reports nothing else.</FieldDescription>
                  {errors.instructions && <FieldError>{errors.instructions}</FieldError>}
                </Field>
                <div className="grid gap-3 @md/field-group:grid-cols-3">
                  <Field data-invalid={errors.paths ? true : undefined}>
                    <FieldLabel htmlFor={`reviewer-${n}-paths`}>Paths</FieldLabel>
                    <Textarea
                      id={`reviewer-${n}-paths`}
                      value={row.paths}
                      onChange={(e) => update(index, { paths: e.target.value })}
                      placeholder="server/src/routes/**"
                      rows={2}
                      className="font-mono"
                      disabled={props.disabled}
                    />
                    <FieldDescription>One glob per line; empty covers every reviewed file.</FieldDescription>
                    {errors.paths && <FieldError>{errors.paths}</FieldError>}
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`reviewer-${n}-floor`}>Severity floor</FieldLabel>
                    <SearchableSelect
                      id={`reviewer-${n}-floor`}
                      value={row.severityFloor || SAME_FLOOR}
                      onValueChange={(floor) => update(index, { severityFloor: floor === SAME_FLOOR ? "" : floor })}
                      options={floorOptions}
                      disabled={props.disabled}
                    />
                  </Field>
                  <Field data-invalid={errors.maxFindings ? true : undefined}>
                    <FieldLabel htmlFor={`reviewer-${n}-max`}>Finding limit</FieldLabel>
                    <Input
                      id={`reviewer-${n}-max`}
                      inputMode="numeric"
                      value={row.maxFindings}
                      onChange={(e) => update(index, { maxFindings: e.target.value })}
                      placeholder="No limit"
                      disabled={props.disabled}
                      aria-invalid={errors.maxFindings ? true : undefined}
                    />
                    <FieldDescription>Most severe first.</FieldDescription>
                    {errors.maxFindings && <FieldError>{errors.maxFindings}</FieldError>}
                  </Field>
                </div>
                {props.canTry && <TrialForm row={row} n={n} disabled={props.disabled} />}
              </CollapsibleRow>
            )
          })}
          <div>{addButton}</div>
        </div>
      )}
      {props.error && <FieldError>{props.error}</FieldError>}
    </FieldSet>
  )
}
