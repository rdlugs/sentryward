import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"

// The strip above a list while rows are selected: how many, what can be done
// to them, and a way out.
export function BulkSelectionBar({
  count,
  onClear,
  children,
}: {
  count: number
  onClear: () => void
  // The actions, as buttons.
  children: ReactNode
}) {
  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/50 px-3 py-2 text-sm"
    >
      <span className="font-medium tabular-nums" aria-live="polite">
        {count} selected
      </span>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {children}
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
      </div>
    </div>
  )
}
