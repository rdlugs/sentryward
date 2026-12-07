import { env } from "../config/env.ts";
import { DecryptError, decrypt } from "../lib/crypto.ts";
import { HttpError } from "../lib/httpError.ts";
import { prisma } from "../lib/prisma.ts";
import type { DashboardOverride } from "../review/config/schema.ts";
import { PROVIDERS, type ApiKeys, type ProviderName } from "../review/llm/providers.ts";

// One saved connection, read when a review runs. `error` holds why its key
// can't be used (saved under another ENCRYPTION_KEY): only the models that run
// on this connection fail, so a fallback on another one can still answer.
export interface StoredLlmConnection {
  provider: ProviderName;
  apiKey?: string;
  baseUrl?: string;
  error?: string;
}
export type StoredLlmConnections = Record<string, StoredLlmConnection>;

const ENV_KEYS: ApiKeys = {
  anthropic: env.ANTHROPIC_API_KEY || undefined,
  openai: env.OPENAI_API_KEY || undefined,
  google: env.GOOGLE_GENERATIVE_AI_API_KEY || undefined,
};

// A key the repository's workspace stored wins over the server-wide one, so
// its reviews bill to it.
export async function apiKeysFor(workspaceId: string): Promise<ApiKeys> {
  return (await llmCredentialsFor(workspaceId)).keys;
}

const CONNECTION_FIELDS = ["connection", "walkthroughConnection", "verifyConnection", "specialistConnection"] as const;

// Every connection settings saved from the dashboard name must exist when they
// are saved; a repository file can only be checked when a review reads it.
export async function requireStoredLlmConnections(workspaceId: string, llm: DashboardOverride["llm"]) {
  if (!llm) return;
  const named: [string, string][] = [];
  for (const field of CONNECTION_FIELDS) {
    const name = llm[field];
    if (name) named.push([field, name]);
  }
  for (const entry of llm.fallbackModels ?? []) {
    if (typeof entry !== "string") named.push(["fallbackModels", entry.connection]);
  }
  if (named.length === 0) return;
  const stored = new Set(
    (
      await prisma.llmCredential.findMany({
        where: { workspaceId, name: { in: [...new Set(named.map(([, name]) => name))] } },
        select: { name: true },
      })
    ).map((row) => row.name),
  );
  const errors: Record<string, string[]> = {};
  for (const [field, name] of named) {
    if (!stored.has(name)) errors[field] = ["Select a connection configured in Settings > API keys"];
  }
  if (Object.keys(errors).length) throw new HttpError(400, "Validation failed", errors);
}

// The job's error is what the user reads, so a key saved under another
// ENCRYPTION_KEY says what to do instead of surfacing the GCM failure.
function decryptStoredKey(name: string, encryptedKey: string): { apiKey?: string; error?: string } {
  try {
    return { apiKey: decrypt(encryptedKey) };
  } catch (error) {
    if (error instanceof DecryptError) {
      return { error: `The stored ${name} API key can't be decrypted; re-enter it in Settings > API keys` };
    }
    throw error;
  }
}

// `keys` is each provider's key for calls that name no connection of their
// own: the server's, unless the workspace stored one. With several
// connections of a provider, the one named after it (the connection saved
// before names existed) or else the oldest supplies it. `keyErrors` holds why
// a provider has no such key when the connection named after it can't be read.
// `legacyKeys` is what the legacy endpoint fields meant by a provider's key:
// the server's or the connection named after it, never another sibling's.
export async function llmCredentialsFor(workspaceId: string): Promise<{
  keys: ApiKeys;
  connections: StoredLlmConnections;
  keyErrors: Partial<Record<ProviderName, string>>;
  legacyKeys: ApiKeys;
}> {
  const stored = await prisma.llmCredential.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } });
  const keys: ApiKeys = { ...ENV_KEYS };
  const legacyKeys: ApiKeys = { ...ENV_KEYS };
  const connections: StoredLlmConnections = {};
  const keyFrom: Partial<Record<ProviderName, string>> = {};
  for (const credential of stored) {
    if (!PROVIDERS.includes(credential.provider as ProviderName)) continue;
    const provider = credential.provider as ProviderName;
    const { apiKey, error } = credential.encryptedKey
      ? decryptStoredKey(credential.name, credential.encryptedKey)
      : {};
    connections[credential.name] = {
      provider,
      ...(apiKey ? { apiKey } : {}),
      ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}),
      ...(error ? { error } : {}),
    };
    if (apiKey && (!keyFrom[provider] || credential.name === provider)) {
      keys[provider] = apiKey;
      keyFrom[provider] = credential.name;
    }
    if (apiKey && credential.name === provider) legacyKeys[provider] = apiKey;
  }
  // The connection named after its provider is the one that key always came
  // from, so when it can't be read the calls relying on it fail rather than
  // bill to a sibling's key or the server's.
  const keyErrors: Partial<Record<ProviderName, string>> = {};
  for (const provider of PROVIDERS) {
    const error = Object.hasOwn(connections, provider) ? connections[provider]!.error : undefined;
    if (error) {
      delete keys[provider];
      delete legacyKeys[provider];
      keyErrors[provider] = error;
    }
  }
  return { keys, connections, keyErrors, legacyKeys };
}
