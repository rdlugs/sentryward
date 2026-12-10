import { Plus, Trash2 } from "lucide-react"
import { SearchableSelect, type SelectOption } from "@/components/SearchableSelect"
import { Button } from "@/components/ui/button"
import { FieldDescription, FieldError, FieldLegend, FieldSet } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useRepos } from "@/features/forge/api"
import { MAX_LINKED_REPOSITORIES } from "./api"
import type { LinkedRow } from "./linkedRows"

// Rows of other repositories of the workspace a review reads as evidence.
// Picked from the workspace's repositories, which is all the server accepts;
// a saved link to one since removed stays listed, marked, so it can be taken
// out.
export function LinkedRepositoriesField(props: {
  value: LinkedRow[]
  onChange: (rows: LinkedRow[]) => void
  // The repository being configured, which cannot link to itself.
  self?: string
  error?: string
  disabled?: boolean
}) {
  const repos = useRepos()
  const rows = props.value
  const taken = new Set(rows.map((row) => row.repo.toLowerCase()))
  const known = (repos.data?.repos ?? []).filter((repo) => repo.fullPath !== props.self)
  const optionsFor = (current: string): SelectOption[] => {
    const options: SelectOption[] = known
      .filter((repo) => repo.fullPath === current || !taken.has(repo.fullPath.toLowerCase()))
      .map((repo) => ({ value: repo.fullPath, label: repo.fullPath, description: repo.account.host }))
    if (current && !known.some((repo) => repo.fullPath === current)) {
      options.unshift({ value: current, label: current, description: "Not connected to this workspace; skipped" })
    }
    return options
  }
  const update = (index: number, patch: Partial<LinkedRow>) =>
    props.onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))

  return (
    <FieldSet data-disabled={props.disabled || undefined}>
      <FieldLegend className="sr-only">Linked repositories</FieldLegend>
      {rows.length === 0 && <FieldDescription>No linked repositories.</FieldDescription>}
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <SearchableSelect
            className="min-w-56 flex-1"
            aria-label={`Linked repository ${index + 1}`}
            value={row.repo || undefined}
            onValueChange={(repo) => update(index, { repo })}
            options={optionsFor(row.repo)}
            placeholder="Choose a repository"
            searchPlaceholder="Search repositories..."
            emptyText="No other repositories."
            disabled={props.disabled}
          />
          <Input
            className="w-40"
            aria-label={`Ref of linked repository ${index + 1}`}
            placeholder="default branch"
            value={row.ref}
            maxLength={255}
            onChange={(event) => update(index, { ref: event.target.value })}
            disabled={props.disabled}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove linked repository ${index + 1}`}
            onClick={() => props.onChange(rows.filter((_, i) => i !== index))}
            disabled={props.disabled}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => props.onChange([...rows, { repo: "", ref: "" }])}
          disabled={props.disabled || rows.length >= MAX_LINKED_REPOSITORIES}
        >
          <Plus /> Link a repository
        </Button>
      </div>
      {props.error && <FieldError>{props.error}</FieldError>}
    </FieldSet>
  )
}
