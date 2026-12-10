import { useState } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { SearchableSelect } from "@/components/SearchableSelect"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import type { ForgeRepo } from "@/features/forge/api"
import { SeverityBadge } from "@/features/reviews/badges"
import { cn } from "@/lib/utils"
import { errorText, rulesText, useAddLibraryPack, type LibraryPack } from "./api"
import { decodeTarget, GLOBAL, inheritedAt, targetOptions } from "./targets"

// Adds a pack's rules to one target, with a checkbox per rule to leave it
// out. Rules the target already holds, or that reach it from a broader layer
// (a global copy, or the repository's own for a folder), are shown but cannot
// be ticked; the server would skip them anyway.
export function AddPackDialog(props: { pack: LibraryPack | null; repos: ForgeRepo[]; onOpenChange: (open: boolean) => void }) {
  const { pack } = props
  return (
    <Dialog open={pack !== null} onOpenChange={props.onOpenChange}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-xl">
        {pack && <PackForm key={pack.id} pack={pack} repos={props.repos} onDone={() => props.onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function PackForm(props: { pack: LibraryPack; repos: ForgeRepo[]; onDone: () => void }) {
  const { pack } = props
  const add = useAddLibraryPack()
  const [target, setTarget] = useState(GLOBAL)
  const [excluded, setExcluded] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string>()
  const options = targetOptions(props.repos)
  // Target values are spelled like the server's target keys, so they compare directly.
  const status = new Map<string, string>()
  for (const rule of pack.rules) {
    const places = rule.addedTo.map((place) => place.targetKey)
    if (places.includes(target)) status.set(rule.id, "Already added")
    else if (inheritedAt(target, places)) status.set(rule.id, "Inherited")
  }
  const present = new Set(status.keys())
  const available = pack.rules.filter((rule) => !present.has(rule.id))
  const kept = available.filter((rule) => !excluded.has(rule.id)).length

  function toggle(id: string, include: boolean) {
    setExcluded((current) => {
      const next = new Set(current)
      if (include) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function onAdd() {
    setError(undefined)
    try {
      const result = await add.mutateAsync({ pack: pack.id, target: decodeTarget(target), exclude: [...excluded] })
      const where = options.find((option) => option.value === target)?.label ?? "the settings"
      const notes = [
        result.alreadyPresent.length ? `${result.alreadyPresent.length} already there` : undefined,
        result.inherited.length ? `${result.inherited.length} inherited` : undefined,
      ].filter(Boolean)
      const skipped = notes.length ? ` (${notes.join(", ")})` : ""
      toast.success(`Added ${rulesText(result.added.length)} to ${where}${skipped}`)
      props.onDone()
    } catch (caught) {
      setError(errorText(caught, "Could not add the pack"))
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add {pack.title} pack</DialogTitle>
        <DialogDescription>
          Each rule is copied into the chosen settings. Rules those settings already have, or inherit from broader settings, are left as they are.
        </DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="pack-target">Add to</FieldLabel>
        <SearchableSelect id="pack-target" value={target} onValueChange={setTarget} options={options} />
      </Field>
      <fieldset className="flex min-h-0 flex-col gap-2">
        {/* A legend must be the fieldset's first child, so the visible header beside the buttons is separate. */}
        <legend className="sr-only">Rules</legend>
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium">
            <span aria-hidden>Rules </span>
            <span className="font-normal text-muted-foreground" aria-live="polite">
              ({kept} of {available.length} selected)
            </span>
          </p>
          <div className="flex gap-1">
            <Button type="button" variant="ghost" size="xs" onClick={() => setExcluded(new Set())} disabled={excluded.size === 0}>
              Select all
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setExcluded(new Set(available.map((rule) => rule.id)))}
              disabled={kept === 0}
            >
              Select none
            </Button>
          </div>
        </div>
        <div className="-mx-1 flex max-h-[50vh] flex-col gap-2 overflow-y-auto px-1 py-0.5">
          {pack.rules.map((rule) => {
            const id = `pack-rule-${rule.id}`
            const already = present.has(rule.id)
            return (
              <label
                key={rule.id}
                htmlFor={id}
                className={cn(
                  "flex items-center gap-3 rounded-md border p-2.5 text-sm transition-colors",
                  already ? "bg-muted/40 text-muted-foreground" : "cursor-pointer hover:bg-muted/40",
                )}
              >
                <Checkbox
                  id={id}
                  checked={!already && !excluded.has(rule.id)}
                  disabled={already}
                  onCheckedChange={(checked) => toggle(rule.id, checked === true)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{rule.title}</span>
                  <span className="block truncate font-mono text-xs text-muted-foreground">{rule.id}</span>
                </span>
                {already ? <Badge variant="outline">{status.get(rule.id)}</Badge> : <SeverityBadge severity={rule.severity} />}
              </label>
            )
          })}
        </div>
      </fieldset>
      {error && <FieldError>{error}</FieldError>}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <Button type="button" onClick={onAdd} disabled={add.isPending || kept === 0}>
          {add.isPending && <Loader2 className="animate-spin" />}
          {available.length === 0 ? "Nothing to add" : kept === available.length && kept > 1 ? "Add all rules" : `Add ${rulesText(kept)}`}
        </Button>
      </DialogFooter>
    </>
  )
}
