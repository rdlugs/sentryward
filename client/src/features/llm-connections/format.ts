import type { ApiKey, LlmProvider } from "./api"

export function keyText(key: ApiKey) {
  return key.undecryptable ? "Unreadable" : key.last4 ? `••••${key.last4}` : "None"
}

// How a connection is named to people: the provider's label for one named
// after its provider (every connection saved before names existed), else its
// name with the provider beside it.
export function connectionLabel(key: Pick<ApiKey, "name" | "provider">, providerLabel: string) {
  return key.name === key.provider ? providerLabel : `${key.name} (${providerLabel})`
}

// The first free name for a new connection of `provider`: the provider
// itself, then provider-2, provider-3 and so on.
export function suggestName(provider: LlmProvider, taken: string[]) {
  if (!taken.includes(provider)) return provider
  let n = 2
  while (taken.includes(`${provider}-${n}`)) n++
  return `${provider}-${n}`
}
