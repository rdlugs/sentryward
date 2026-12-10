import { useState } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import type { ForgeRepo } from "@/features/forge/api"
import { ApiError } from "@/lib/api"
import { MAX_LINKED_REPOSITORIES, useSaveRepoLinks, type LinkedRepository } from "./api"
import { LinkedRepositoriesField } from "./LinkedRepositoriesField"
import { linkedList, toLinkedRows, type LinkedRow } from "./linkedRows"

const sameLinks = (a: LinkedRepository[], b: LinkedRepository[]) =>
  a.length === b.length && a.every((link, i) => link.repo === b[i].repo && (link.ref ?? "") === (b[i].ref ?? ""))

// A repository's linked repositories, on the Files tab but saved on their
// own: they are a column of the repository, not part of its settings, so they
// stay editable (and apply) while it follows the global config. The parent
// keys it by the saved list, so a save or refetch that changes it starts over.
export function LinkedRepositoriesSection(props: {
  repo: ForgeRepo
  // The resolved config's sources and list, to tell when the repository
  // file's list is the one reviews use.
  sources?: Record<string, string>
  effective?: LinkedRepository[]
}) {
  const saved = props.repo.linkedRepositories ?? []
  const [rows, setRows] = useState<LinkedRow[]>(() => toLinkedRows(saved))
  const [error, setError] = useState<string>()
  const save = useSaveRepoLinks()

  const links = linkedList(rows)
  const dirty = !sameLinks(links, saved) || rows.length !== links.length
  const duplicate = new Set(links.map((link) => link.repo.toLowerCase())).size !== links.length
  const fromFile = props.sources?.["review.linkedRepositories"] === "repoFile"

  const onSave = () => {
    setError(undefined)
    save.mutate(
      { repoId: props.repo.id, links },
      {
        onSuccess: () => toast.success("Saved linked repositories"),
        onError: (err) => {
          const field = err instanceof ApiError ? err.fieldErrors?.links?.[0] : undefined
          setError(field ?? (err instanceof Error ? err.message : "Could not save linked repositories"))
        },
      },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Linked repositories</CardTitle>
        <CardDescription>
          Read-only context from up to {MAX_LINKED_REPOSITORIES} other repositories of this workspace, e.g. the backend a
          frontend calls. Findings still land on this repository&apos;s changes only, and a cross-repo finding must quote
          the code it relies on. Links apply even while this repository follows the global config.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {fromFile && (
          <p className="text-sm text-muted-foreground">
            <code>.sentryward.yaml</code> sets this list, so reviews use the file&apos;s links
            {props.effective?.length ? `: ${props.effective.map((link) => link.repo).join(", ")}` : " (none)"}. The file
            can only narrow the links below, so one it adds is ignored (see the warnings above). The list below applies
            again once the file drops the key.
          </p>
        )}
        <LinkedRepositoriesField
          value={rows}
          onChange={(next) => {
            setRows(next)
            setError(undefined)
          }}
          self={props.repo.fullPath}
          error={error ?? (duplicate ? "List each linked repository once" : undefined)}
          disabled={save.isPending}
        />
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              setRows(toLinkedRows(saved))
              setError(undefined)
            }}
            disabled={!dirty || save.isPending}
          >
            Discard
          </Button>
          <Button onClick={onSave} disabled={!dirty || duplicate || save.isPending}>
            {save.isPending && <Loader2 className="animate-spin" />}
            Save links
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
