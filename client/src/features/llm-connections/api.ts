import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"

const API_KEYS_QUERY_KEY = ["settings", "api-keys"]

export type LlmProvider = "anthropic" | "openai" | "google" | "ollama"
// blocked: the privacy policy refuses the connection's host or provider.
export type LlmConnectionStatus = "active" | "revoked" | "unreachable" | "blocked"

// Read by the connection state badge.
export const STATUS_LABELS: Record<LlmConnectionStatus, string> = {
  active: "Active",
  revoked: "Key rejected",
  unreachable: "Couldn't verify",
  blocked: "Blocked by policy",
}

// The server's rule for connection names (review/config/schema.ts).
export const CONNECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

// A saved connection, or (stored false, named after its provider) the card of
// a provider with no saved connection. Configs refer to a connection by its
// name; a workspace may save several of one provider (two OpenAI-compatible
// hosts, say), and the one saved first is usually named after the provider.
export interface ApiKey {
  id: string | null
  name: string
  provider: LlmProvider
  stored: boolean
  last4: string | null
  // Saved under a different server ENCRYPTION_KEY; only replacing it helps.
  undecryptable: boolean
  baseUrl: string | null
  updatedAt: string | null
  serverDefault: boolean
  // The privacy policy refuses this provider or its host, whichever key is used.
  blocked: boolean
}

export function useApiKeys() {
  return useQuery({
    queryKey: API_KEYS_QUERY_KEY,
    queryFn: () => api<{ keys: ApiKey[] }>("/settings/api-keys"),
  })
}

function apiKeyStatusQuery(name: string) {
  return {
    queryKey: [...API_KEYS_QUERY_KEY, name, "status"],
    queryFn: () => api<{ status: LlmConnectionStatus }>(`/settings/api-keys/${name}/status`),
    staleTime: 60_000,
    retry: false,
  }
}

// Each connection is checked independently so one slow host does not delay
// the other badges. Keyed by connection name; undefined means its request is
// still in progress. With live off, only a check some page already ran is
// read, since each one calls the provider.
export function useApiKeyStatuses(
  keys: ApiKey[],
  { live = true }: { live?: boolean } = {},
): Partial<Record<string, LlmConnectionStatus | undefined>> {
  return useQueries({
    queries: keys.map((key) => ({ ...apiKeyStatusQuery(key.name), enabled: live })),
    combine: (results) =>
      Object.fromEntries(
        results.map((result, index) => [
          keys[index]!.name,
          result.isError ? "unreachable" : result.data?.status,
        ]),
      ),
  })
}

// One connection's check, for a card or details sheet that shows when it last
// ran and can run it again. Shares its cache entry with useApiKeyStatuses.
export function useApiKeyStatus(name: string, { enabled = true }: { enabled?: boolean } = {}) {
  const query = useQuery({ ...apiKeyStatusQuery(name), enabled })
  const status: LlmConnectionStatus | undefined = query.isError ? "unreachable" : query.data?.status
  const checkedAt = Math.max(query.dataUpdatedAt, query.errorUpdatedAt) || null
  return { status, checkedAt, isFetching: query.isFetching, refetch: query.refetch }
}

// Feeds the model pickers, one connection's list each. Saving or deleting a
// key invalidates the api-keys prefix, so a changed connection lists afresh.
export function useLlmModels(name: string | null) {
  return useQuery({
    queryKey: [...API_KEYS_QUERY_KEY, name, "models"],
    queryFn: () => api<{ models: string[] }>(`/settings/api-keys/${name}/models`),
    enabled: Boolean(name),
    staleTime: 5 * 60_000,
    retry: false,
  })
}

export type ThinkingSupport = "options" | "model" | "none"

// What a probe or a review found one model supports on this connection; null
// is unknown.
export interface ModelCapability {
  model: string
  // The custom host, or null for the provider's official API.
  endpoint: string | null
  thinking: ThinkingSupport | null
  tools: boolean | null
  source: "probe" | "runtime"
  detail: string | null
  checkedAt: string
}

export type ModelTestResult =
  | {
      ok: true
      latencyMs: number
      inputTokens: number
      outputTokens: number
      // Absent when the probe after the test could not run.
      capabilities?: { thinking: ThinkingSupport | null; tools: boolean | null; detail: string }
    }
  | { ok: false; reason: "revoked" | "model" | "unreachable" | "output"; message: string }

export function useLlmCapabilities(name: string | null) {
  return useQuery({
    queryKey: [...API_KEYS_QUERY_KEY, name, "capabilities"],
    queryFn: () => api<{ capabilities: ModelCapability[] }>(`/settings/api-keys/${name}/capabilities`),
    enabled: Boolean(name),
  })
}

// A passing test probes the model and stores what it found, so the
// connection's capabilities are read afresh.
export function useTestLlmModel() {
  const queryClient = useQueryClient()
  return useMutation({
    onSuccess: (_data, { name }) =>
      queryClient.invalidateQueries({ queryKey: [...API_KEYS_QUERY_KEY, name, "capabilities"] }),
    mutationFn: ({ name, model }: { name: string; model: string }) =>
      api<{ result: ModelTestResult }>(`/settings/api-keys/${name}/test`, {
        method: "POST",
        body: JSON.stringify({ model }),
      }),
  })
}

// Creates the connection when `name` is new (then `provider` says what it
// is), otherwise replaces its key and host.
export function useSaveApiKey() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      name,
      provider,
      apiKey,
      baseUrl,
    }: {
      name: string
      provider?: LlmProvider
      apiKey?: string
      baseUrl?: string
    }) =>
      api<{ key: ApiKey }>(`/settings/api-keys/${name}`, {
        method: "PUT",
        body: JSON.stringify({ provider, apiKey: apiKey || undefined, baseUrl }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: API_KEYS_QUERY_KEY }),
  })
}

export function useDeleteApiKey() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => api<void>(`/settings/api-keys/${name}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: API_KEYS_QUERY_KEY }),
  })
}
