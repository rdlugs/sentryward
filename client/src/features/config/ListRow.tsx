import type { ReactNode } from "react"
import { ChevronRight, Lock } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { SeverityBadge } from "@/features/reviews/badges"
import { SEVERITIES, type Severity } from "@/features/reviews/types"
import { cn } from "@/lib/utils"

// A severity as a coloured badge when it is one the review knows, so a list of
// rules reads by severity at a glance; anything else (not chosen yet) as text.
export function RowSeverity(props: { severity: string }) {
  if (SEVERITIES.includes(props.severity as Severity)) return <SeverityBadge severity={props.severity as Severity} />
  return (
    <Badge variant="outline" className="text-muted-foreground">
      {props.severity || "no severity"}
    </Badge>
  )
}

// One editable entry of a list (a rule, a reviewer) as a one-line summary that
// opens to its fields. The fields stay mounted while closed so a row keeps its
// own state (a trial's URL, an input's focus history) and its fields can still
// be found by label. Radix never hides force-mounted content itself, so the
// closed body is hidden here, which also takes it out of the tab order.
export function CollapsibleRow(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  // Names the row for assistive tech, e.g. "Rule 2".
  label: string
  summary: ReactNode
  // Controls that stay usable while the row is closed (enable, remove).
  actions?: ReactNode
  invalid?: boolean
  children: ReactNode
}) {
  return (
    <Collapsible
      open={props.open}
      onOpenChange={props.onOpenChange}
      data-invalid={props.invalid ? true : undefined}
      className="rounded-lg border data-invalid:border-destructive/60"
    >
      <div className="flex items-center gap-2 py-1.5 pr-2 pl-1.5">
        <CollapsibleTrigger
          aria-label={props.label}
          className="group/row flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ChevronRight
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/row:rotate-90"
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">{props.summary}</span>
        </CollapsibleTrigger>
        {props.actions && <div className="flex shrink-0 items-center gap-1">{props.actions}</div>}
      </div>
      <CollapsibleContent
        forceMount
        hidden={!props.open}
        className="flex flex-col gap-3 border-t p-3 data-[state=closed]:hidden"
      >
        {props.children}
      </CollapsibleContent>
    </Collapsible>
  )
}

// An entry another layer sets, shown like an editable row but locked, with
// where it comes from, so inherited and own entries read as one list.
export function LockedRow(props: { summary: ReactNode; source?: string }) {
  return (
    <li className="flex items-center gap-2 rounded-lg border border-dashed bg-muted/30 px-3 py-2 text-sm">
      <Lock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">{props.summary}</span>
      {props.source && <span className="shrink-0 text-xs text-muted-foreground">from {props.source}</span>}
    </li>
  )
}

// A titled list of LockedRows.
export function LockedList(props: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" aria-label={props.label} className={cn("flex flex-col gap-1.5", props.className)}>
      <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{props.label}</p>
      <ul className="flex flex-col gap-1.5">{props.children}</ul>
    </div>
  )
}
