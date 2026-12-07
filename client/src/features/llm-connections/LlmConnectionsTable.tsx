import { useState } from "react"
import { KeyRound, Plus } from "lucide-react"
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuth } from "@/features/auth/useAuth"
import { useApiKeys, type ApiKey } from "./api"
import { DetailsSheet } from "./DetailsSheet"
import { KeySheet } from "./KeySheet"
import { LLM_PROVIDERS } from "./providers"
import { ProvidersTable } from "./ProvidersTable"
import { RemoveKeyDialog } from "./RemoveKeyDialog"

export function LlmConnectionsTable() {
  const { data, isPending, refetch, isRefetching } = useApiKeys()
  // Only admins may save or remove keys (the server refuses members).
  const { workspace } = useAuth()
  const canManage = workspace?.role === "owner" || workspace?.role === "admin"
  // Each overlay's subject is kept after it closes so the closing animation
  // still shows the same content (a save flips the key sheet from "Connect"
  // to stored); only the open flag clears. The key sheet's is replaced on the
  // next open, which remounts it by key.
  const [editing, setEditing] = useState<ApiKey | null>(null)
  // Add mode's providers, taken when the sheet opens: a save stores the picked
  // one, and it must not change under the sheet while it closes.
  const [choices, setChoices] = useState<ApiKey[] | undefined>(undefined)
  const [sheetOpen, setSheetOpen] = useState(false)
  // By name, so the sheet follows a key that is replaced while it is open.
  const [inspecting, setInspecting] = useState<string | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [removing, setRemoving] = useState<ApiKey | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)

  const inspected = data?.keys.find((key) => key.name === inspecting) ?? null
  // A key removed while its details are open (say from another tab) closes
  // them for good, rather than leaving them to reopen once it is reconnected.
  if (detailsOpen && data && !inspected?.stored) setDetailsOpen(false)

  if (isPending) {
    return (
      <Card aria-busy="true">
        <CardContent className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-12" />
          ))}
        </CardContent>
      </Card>
    )
  }

  // Only when there is nothing to show: a failed background refetch keeps the
  // last list, and the overlays open on it.
  if (!data) {
    return (
      <Alert variant="destructive">
        <AlertDescription>Could not load your connections.</AlertDescription>
        <AlertAction>
          <Button size="sm" variant="outline" onClick={() => refetch()} disabled={isRefetching}>
            Try again
          </Button>
        </AlertAction>
      </Alert>
    )
  }

  // Only what is connected is listed; Add connection offers every provider,
  // since one can have several connections (two OpenAI-compatible hosts, say).
  const connected = data.keys.filter((key) => key.stored)
  const available = data.keys.filter((key) => !key.stored)
  // A provider with only saved connections is offered through one of them,
  // whose `blocked` says whether that row's host is refused, not whether a new
  // host would be: the server checks the new host when it is saved and answers
  // with a field error.
  const providerChoices = [...new Map(data.keys.map((key) => [key.provider, key] as const)).values()].map(
    (key) => available.find((card) => card.provider === key.provider) ?? { ...key, blocked: false },
  )
  const taken = connected.map((key) => key.name)
  // Not listed, yet reviews do use them, so say so.
  const serverKeys = available.filter((key) => key.serverDefault).map((key) => LLM_PROVIDERS[key.provider].label)

  function openKeySheet(key: ApiKey) {
    setEditing(key)
    setChoices(undefined)
    setSheetOpen(true)
  }

  function openAddSheet() {
    setEditing(null)
    setChoices(providerChoices)
    setSheetOpen(true)
  }

  function openDetails(key: ApiKey) {
    setInspecting(key.name)
    setDetailsOpen(true)
  }

  function openRemove(key: ApiKey) {
    setRemoving(key)
    setRemoveOpen(true)
  }

  const addButton = canManage && (
    <Button size="sm" onClick={openAddSheet}>
      <Plus />
      Add connection
    </Button>
  )
  const overlays = (
    <>
      <KeySheet
        // In add mode, by the names taken: once one is stored the next open
        // starts from a fresh pick and a free name.
        key={editing?.name ?? `add:${taken.join(",")}`}
        credential={editing}
        choices={choices}
        taken={taken}
        open={sheetOpen}
        onOpenChange={setSheetOpen}
      />
      <DetailsSheet apiKey={inspected} open={detailsOpen} onOpenChange={setDetailsOpen} />
      <RemoveKeyDialog apiKey={removing} open={removeOpen} onOpenChange={setRemoveOpen} />
    </>
  )
  const serverNote = serverKeys.length > 0 && (
    <p className="text-sm text-muted-foreground">
      Reviews with {serverKeys.join(" and ")} use the server's key.
    </p>
  )

  // The overlays keep one place in the tree, so saving the first connection
  // (which swaps the empty state for the table) does not remount them mid-close.
  return (
    <div className="flex flex-col gap-4">
      {connected.length ? (
        <>
          {(serverNote || addButton) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {addButton}
              {serverNote}
            </div>
          )}
          <ProvidersTable keys={connected} onDetails={openDetails} onConnect={openKeySheet} onRemove={openRemove} />
        </>
      ) : (
        <>
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <KeyRound />
              </EmptyMedia>
              <EmptyTitle>No LLM connections yet</EmptyTitle>
              <EmptyDescription>
                {canManage
                  ? "Add a provider credential to review with your own account or API host. Only verified connections are used."
                  : "A workspace admin adds provider credentials to review with the workspace's own account or API host."}
              </EmptyDescription>
            </EmptyHeader>
            {addButton && <EmptyContent>{addButton}</EmptyContent>}
          </Empty>
          {serverNote}
        </>
      )}
      {overlays}
    </div>
  )
}
