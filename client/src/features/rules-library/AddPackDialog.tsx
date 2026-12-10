import { useState } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { SearchableSelect } from "@/components/SearchableSelect"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import type { ForgeRepo } from "@/features/forge/api"
import { SeverityBadge } from "@/features/reviews/badges"
import { errorText, useAddLibraryPack, type LibraryPack } from "./api"
import { decodeTarget, GLOBAL, targetOptions } from "./targets"

// Adds a pack's rules to one target, with a checkbox per rule to leave it
// out. Rules the target already has (by id) are skipped and reported.
export function AddPackDialog(props: { pack: LibraryPack | null; repos: ForgeRepo[]; onOpenChange: (open: boolean) => void }) {
  const { pack } = props
  return (
    <Dialog open={pack !== null} onOpenChange={props.onOpenChange}>
      <DialogContent className="sm:max-w-xl">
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
  const kept = pack.rules.length - excluded.size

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
      const skipped = result.alreadyPresent.length ? ` (${result.alreadyPresent.length} already there)` : ""
      toast.success(`Added ${result.added.length} rules to ${where}${skipped}`)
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
          Each rule is copied into the chosen settings. Rules with an id those settings already have are left as they are.
        </DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor="pack-target">Add to</FieldLabel>
        <SearchableSelect id="pack-target" value={target} onValueChange={setTarget} options={options} />
      </Field>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-medium">Rules</legend>
        {pack.rules.map((rule) => {
          const id = `pack-rule-${rule.id}`
          return (
            <label key={rule.id} htmlFor={id} className="flex items-center gap-3 rounded-md border p-2.5 text-sm">
              <Checkbox id={id} checked={!excluded.has(rule.id)} onCheckedChange={(checked) => toggle(rule.id, checked === true)} />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{rule.title}</span>
                <span className="block truncate font-mono text-xs text-muted-foreground">{rule.id}</span>
              </span>
              <SeverityBadge severity={rule.severity} />
            </label>
          )
        })}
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
          {kept === pack.rules.length ? "Add all rules" : `Add ${kept} rules`}
        </Button>
      </DialogFooter>
    </>
  )
}
