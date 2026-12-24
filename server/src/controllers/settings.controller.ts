import type { Request, Response } from "express";
import { env } from "../config/env.ts";
import { DecryptError, decrypt, encrypt } from "../lib/crypto.ts";
import { HttpError } from "../lib/httpError.ts";
import { hashPassword, verifyPassword } from "../lib/password.ts";
import { prisma } from "../lib/prisma.ts";
import { createGenerate, PROVIDERS, providerOf, type ProviderName } from "../review/llm/providers.ts";
import {
  LlmConnectionError,
  listLlmModels,
  normalizeBaseUrl,
  testLlmModel,
  verifyLlmConnection,
  type LlmConnectionStatus,
} from "../services/llmConnection.ts";
import {
  apiKeyParamsSchema,
  changePasswordSchema,
  deleteAccountSchema,
  reorderApiKeysSchema,
  saveApiKeySchema,
  testModelSchema,
  updateProfileSchema,
} from "../schemas/settings.schema.ts";
import { assertAnotherAdminRemains } from "../services/admins.ts";
import { clearCapabilities, endpointKey, listCapabilities, recordCapabilities } from "../services/llmCapabilities.ts";
import { probeModel } from "../services/llmProbe.ts";
import { auditedGenerate, recordSpent } from "../services/llmAudit.ts";
import { checkModel, connectionTarget, policyFor, targetOf, type LlmTarget } from "../services/privacyPolicy.ts";
import { assertEmailAvailable, emailTaken, isRecordNotFound, isUniqueViolation } from "../services/users.ts";
import { personalWorkspaceConnections, preloadGitLabOAuthTokens, releaseWorkspaces, removeWebhooksFor } from "../services/workspaces.ts";
import { assertPasswordLogin, clearAuthCookie, publicUser, setAuthCookie } from "./auth.controller.ts";

const SERVER_KEYS: Record<ProviderName, boolean> = {
  anthropic: Boolean(env.ANTHROPIC_API_KEY),
  openai: Boolean(env.OPENAI_API_KEY),
  google: Boolean(env.GOOGLE_GENERATIVE_AI_API_KEY),
  ollama: false,
};

async function loadUser(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    throw new HttpError(401, "Not authenticated");
  }
  return user;
}

// Re-entering the password guards changes a borrowed session should not make.
// A provider-only account (no password) never passes; callers that allow those
// accounts check passwordHash first.
async function requirePassword(userId: string, password: string | undefined, field: string) {
  const user = await loadUser(userId);
  if (!password) {
    throw new HttpError(400, "Validation failed", { [field]: ["Password is required"] });
  }
  if (!user.passwordHash || !(await verifyPassword(user.passwordHash, password))) {
    throw new HttpError(400, "Validation failed", { [field]: ["Password is incorrect"] });
  }
  return user;
}

interface StoredCredential {
  id: string;
  name: string;
  provider: string;
  encryptedKey: string | null;
  baseUrl: string | null;
  updatedAt: Date;
}

// Only the last four characters ever leave the server, so the user can tell keys apart.
// A key written under another ENCRYPTION_KEY is still listed, flagged, so it
// can be replaced or removed rather than failing the whole list. A provider
// with no saved connection is listed too (unsaved, named after the provider),
// so its card can say whether the server has a key for it.
function publicKey(provider: ProviderName, stored?: StoredCredential, blocked = false) {
  let last4: string | null = null;
  let undecryptable = false;
  if (stored?.encryptedKey) {
    try {
      last4 = decrypt(stored.encryptedKey).slice(-4);
    } catch (error) {
      if (!(error instanceof DecryptError)) throw error;
      undecryptable = true;
    }
  }
  return {
    id: stored?.id ?? null,
    name: stored?.name ?? provider,
    provider,
    stored: Boolean(stored),
    last4,
    undecryptable,
    baseUrl: stored?.baseUrl ?? null,
    updatedAt: stored?.updatedAt ?? null,
    serverDefault: SERVER_KEYS[provider],
    blocked,
  };
}

export async function updateProfile(req: Request, res: Response) {
  const data = updateProfileSchema.parse(req.body);

  if (data.email) {
    await assertEmailAvailable(prisma, data.email, req.userId!);
  }

  try {
    const user = await prisma.user.update({ where: { id: req.userId }, data, select: publicUser });
    res.json({ user });
  } catch (error) {
    // Another account claimed the email between the check and the update.
    if (isUniqueViolation(error)) {
      throw emailTaken();
    }
    throw error;
  }
}

// Also how a provider-only account sets its first password, which needs no
// current one: there is none to re-enter, and the session already proves as
// much as linking another provider would.
export async function changePassword(req: Request, res: Response) {
  assertPasswordLogin();
  const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
  const existing = await loadUser(req.userId!);
  if (existing.passwordHash !== null) {
    await requirePassword(req.userId!, currentPassword, "currentPassword");
  }
  // Bumping the session version signs out every other session; this one gets a
  // fresh cookie on the new version so it stays signed in.
  const user = await prisma.user.update({
    where: { id: req.userId },
    data: { passwordHash: await hashPassword(newPassword), sessionVersion: { increment: 1 } },
    select: { id: true, sessionVersion: true },
  });
  setAuthCookie(res, user);
  res.status(204).end();
}

// A conflict rather than a 500: the row exists, but only re-entering it helps.
function storedApiKey(credential: { encryptedKey: string | null }): string | undefined {
  if (!credential.encryptedKey) return undefined;
  try {
    return decrypt(credential.encryptedKey);
  } catch (error) {
    if (error instanceof DecryptError) {
      throw new HttpError(409, "The stored key can't be decrypted; re-enter it");
    }
    throw error;
  }
}

// The privacy policy, checked before any request leaves for the connection's
// host: saving, listing and testing all reach it.
async function policyRefusal(workspaceId: string, target: LlmTarget) {
  return checkModel(await policyFor(workspaceId), target);
}

async function assertAllowed(workspaceId: string, target: LlmTarget, field: "baseUrl" | "model") {
  const violation = await policyRefusal(workspaceId, target);
  if (violation) throw new HttpError(400, "Validation failed", { [field]: [violation.message] });
}

// The saved order first; connections it does not name (none saved yet, or
// one added since) follow, saved ones in the order they were created, then a
// card for each provider without one in the default provider order.
function orderConnections<T extends { name: string; stored: boolean }>(saved: string[], cards: T[]): T[] {
  const rank = (card: T, i: number) => {
    const index = saved.indexOf(card.name);
    return index === -1 ? saved.length + (card.stored ? 0 : cards.length) + i : index;
  };
  return cards
    .map((card, i) => ({ card, rank: rank(card, i) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ card }) => card);
}

const NOT_FOUND = "No connection with that name";

async function loadCredential(workspaceId: string, name: string) {
  const credential = await prisma.llmCredential.findUnique({ where: { workspaceId_name: { workspaceId, name } } });
  if (!credential || !PROVIDERS.includes(credential.provider as ProviderName)) throw new HttpError(404, NOT_FOUND);
  return { ...credential, provider: credential.provider as ProviderName };
}

export async function listApiKeys(req: Request, res: Response) {
  const [stored, workspace] = await Promise.all([
    prisma.llmCredential.findMany({ where: { workspaceId: req.workspaceId }, orderBy: { createdAt: "asc" } }),
    prisma.workspace.findUniqueOrThrow({ where: { id: req.workspaceId }, select: { llmConnectionOrder: true } }),
  ]);
  const saved = stored.filter((credential) => PROVIDERS.includes(credential.provider as ProviderName));
  const unsaved = PROVIDERS.filter((provider) => !saved.some((credential) => credential.provider === provider));
  // The policy refuses a provider or host whichever key would be used, so a
  // server-wide key is checked too: it has no status request to report it.
  const policy = await policyFor(req.workspaceId!);
  const cards = [
    ...saved.map((credential) => ({ provider: credential.provider as ProviderName, credential })),
    ...unsaved.map((provider) => ({ provider, credential: undefined })),
  ];
  const keys = await Promise.all(
    cards.map(async ({ provider, credential }) => {
      const violation = await checkModel(policy, connectionTarget(provider, credential?.baseUrl));
      return publicKey(provider, credential, Boolean(violation));
    }),
  );
  res.json({ keys: orderConnections(workspace.llmConnectionOrder, keys) });
}

// One list on the workspace row, so a single write needs none of the row
// locking the forge reorders take.
export async function reorderApiKeys(req: Request, res: Response) {
  const { names } = reorderApiKeysSchema.parse(req.body);
  await prisma.workspace.update({ where: { id: req.workspaceId }, data: { llmConnectionOrder: names } });
  res.status(204).end();
}

// The stored secret stays server-side while the provider confirms whether it
// still accepts the credential. Provider outages are distinct from rejection.
export async function apiKeyStatus(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const credential = await loadCredential(req.workspaceId!, name);
  const { provider } = credential;

  // A connection the policy now refuses is not called to find out more.
  const violation = await policyRefusal(req.workspaceId!, connectionTarget(provider, credential.baseUrl));
  if (violation) {
    res.json({ status: "blocked", message: violation.message });
    return;
  }
  const apiKey = storedApiKey(credential);
  let status: LlmConnectionStatus;
  try {
    await verifyLlmConnection(provider, apiKey, credential.baseUrl ?? undefined);
    status = "active";
  } catch (error) {
    status = error instanceof LlmConnectionError && error.connectionStatus === "revoked" ? "revoked" : "unreachable";
  }
  res.json({ status });
}

// Feeds the model picker; a host that rejects the key or is down answers with
// the same 400 as saving, and the picker falls back to free text.
export async function apiKeyModels(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const credential = await loadCredential(req.workspaceId!, name);
  const { provider } = credential;

  await assertAllowed(req.workspaceId!, connectionTarget(provider, credential.baseUrl), "baseUrl");
  const models = await listLlmModels(provider, storedApiKey(credential), credential.baseUrl ?? undefined);
  res.json({ models });
}

// Runs one minimal generation with the stored credential; the outcome, failed
// or not, is the answer, so provider errors come back as a 200 result.
export async function testApiKeyModel(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const { model } = testModelSchema.parse(req.body);
  const credential = await loadCredential(req.workspaceId!, name);
  const { provider } = credential;

  let modelProvider: ProviderName;
  try {
    modelProvider = providerOf(model);
  } catch {
    throw new HttpError(400, "Validation failed", { model: [`Use provider/model, e.g. ${provider}/<model id>`] });
  }
  // Same rule the worker applies: an official API only runs its own models.
  if (!credential.baseUrl && modelProvider !== provider) {
    throw new HttpError(400, "Validation failed", { model: [`This connection can only run ${provider}/... models`] });
  }

  const apiKey = storedApiKey(credential);
  const baseUrl = credential.baseUrl ?? undefined;
  const workspaceId = req.workspaceId!;
  const endpoint = baseUrl ? { baseUrl, apiKey } : undefined;
  const target = targetOf(endpoint, { [provider]: baseUrl })(model);
  await assertAllowed(workspaceId, target, "model");
  const workspace = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } });
  const audit = { workspaceId, workspaceName: workspace.name, userId: req.userId };
  const result = await testLlmModel(provider, model, { apiKey, baseUrl }, (keys, ep) =>
    auditedGenerate(createGenerate(keys, ep), () => target, audit),
  );
  if (!result.ok) {
    res.json({ result });
    return;
  }
  // A model that answers is probed for what reviews may ask of it, and the
  // answer kept for them. A probe that fails costs the test nothing.
  const probe = await probeModel(model, apiKey ? { [provider]: apiKey } : {}, endpoint).catch(() => undefined);
  if (!probe) {
    res.json({ result });
    return;
  }
  await recordSpent(audit, "probe", target, probe.spent);
  await recordCapabilities(workspaceId, () => ({ provider: modelProvider, endpoint: endpointKey(baseUrl) }), [
    { model, capabilities: probe.capabilities, source: "probe", detail: probe.detail },
  ]);
  res.json({
    result: {
      ...result,
      capabilities: {
        thinking: probe.capabilities.thinking ?? null,
        tools: probe.capabilities.tools ?? null,
        detail: probe.detail,
      },
    },
  });
}

// What probes and reviews found this connection's models support. A
// provider id with no connection saved under it reads that provider's
// official API, so a provider keyed only from the server environment has
// results too.
export async function apiKeyCapabilities(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const credential = await prisma.llmCredential.findUnique({
    where: { workspaceId_name: { workspaceId: req.workspaceId!, name } },
    select: { provider: true, baseUrl: true },
  });
  const provider = credential?.provider ?? name;
  if (!PROVIDERS.includes(provider as ProviderName)) throw new HttpError(404, NOT_FOUND);
  res.json({ capabilities: await listCapabilities(req.workspaceId!, provider as ProviderName, credential?.baseUrl) });
}

export async function saveApiKey(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const input = saveApiKeySchema.parse(req.body);
  const workspaceId = req.workspaceId!;
  // "order" is the reorder route's path segment, so no connection can use it.
  if (name === "order") throw new HttpError(400, "Validation failed", { name: ["That name is reserved"] });
  const previous = await prisma.llmCredential.findUnique({
    where: { workspaceId_name: { workspaceId, name } },
    select: { provider: true, baseUrl: true },
  });
  if (previous && input.provider && input.provider !== previous.provider) {
    throw new HttpError(400, "Validation failed", { provider: ["A connection's provider can't be changed"] });
  }
  const provider = (previous?.provider ??
    input.provider ??
    (PROVIDERS.includes(name as ProviderName) ? name : undefined)) as ProviderName | undefined;
  if (!provider || !PROVIDERS.includes(provider)) {
    throw new HttpError(400, "Validation failed", { provider: ["Choose a provider"] });
  }
  // A provider id as a name means that provider's own connection: the list
  // shows a card for each provider none of whose saved rows has it, and the
  // config page labels it with the provider. Rows saved before this check
  // keep their name.
  if (!previous && PROVIDERS.includes(name as ProviderName) && name !== provider) {
    throw new HttpError(400, "Validation failed", { name: [`That name is reserved for the ${name} provider`] });
  }
  const apiKey = input.apiKey || undefined;
  if (provider !== "ollama" && (!apiKey || apiKey.length < 8)) {
    throw new HttpError(400, "Validation failed", { apiKey: ["That does not look like an API key"] });
  }
  if (provider === "ollama" && !input.baseUrl) {
    throw new HttpError(400, "Validation failed", { baseUrl: ["Ollama requires an API base URL"] });
  }

  const baseUrl = input.baseUrl ? normalizeBaseUrl(input.baseUrl) : undefined;
  await assertAllowed(workspaceId, connectionTarget(provider, baseUrl), "baseUrl");
  await verifyLlmConnection(provider, apiKey, baseUrl);
  const encryptedKey = apiKey ? encrypt(apiKey) : null;
  let credential;
  try {
    credential = previous
      ? await prisma.llmCredential.update({
          where: { workspaceId_name: { workspaceId, name } },
          data: { encryptedKey, baseUrl: baseUrl ?? null },
        })
      : await prisma.llmCredential.create({ data: { workspaceId, name, provider, encryptedKey, baseUrl } });
  } catch (error) {
    // Another request created the same name between the read and the write.
    if (isUniqueViolation(error)) {
      throw new HttpError(409, "Validation failed", { name: [`A connection named ${name} already exists`] });
    }
    // Another request deleted it while the provider was checking the key.
    if (isRecordNotFound(error)) throw new HttpError(404, NOT_FOUND);
    throw error;
  }
  // Capabilities are kept per provider and host, not per connection, so the
  // host this connection reached, and the one it reaches now, start over, but
  // only while no other connection reaches them: a sibling's results are
  // still true, and adding a connection must not erase them.
  const forget = async (baseUrl: string | null) => {
    if (!(await hostInUse(workspaceId, provider, baseUrl, name))) {
      await clearCapabilities(workspaceId, provider, baseUrl);
    }
  };
  if (previous) await forget(previous.baseUrl);
  if (!previous || previous.baseUrl !== credential.baseUrl) await forget(credential.baseUrl);
  res.json({ key: publicKey(provider, credential) });
}

// Whether a connection other than `except` reaches this host (this provider's
// official API when there is no base URL), the way capabilities are keyed.
async function hostInUse(workspaceId: string, provider: ProviderName, baseUrl: string | null, except: string) {
  const sharing = await prisma.llmCredential.count({
    where: {
      workspaceId,
      name: { not: except },
      ...(baseUrl ? { baseUrl } : { provider, baseUrl: null }),
    },
  });
  return sharing > 0;
}

export async function deleteApiKey(req: Request, res: Response) {
  const { name } = apiKeyParamsSchema.parse(req.params);
  const credential = await prisma.llmCredential.findUnique({
    where: { workspaceId_name: { workspaceId: req.workspaceId!, name } },
    select: { provider: true, baseUrl: true },
  });
  const { count } = await prisma.llmCredential.deleteMany({ where: { workspaceId: req.workspaceId, name } });
  if (count === 0 || !credential) {
    throw new HttpError(404, NOT_FOUND);
  }
  // Capabilities are kept per host (per provider on official APIs), so they
  // stay while another connection still reaches the same one: its results are
  // still true.
  if (PROVIDERS.includes(credential.provider as ProviderName)) {
    const provider = credential.provider as ProviderName;
    if (!(await hostInUse(req.workspaceId!, provider, credential.baseUrl, name))) {
      await clearCapabilities(req.workspaceId!, provider, credential.baseUrl);
    }
  }
  // A name left in the saved order would put a later connection given the
  // same name back in the deleted one's place instead of at the end.
  const { llmConnectionOrder } = await prisma.workspace.findUniqueOrThrow({
    where: { id: req.workspaceId },
    select: { llmConnectionOrder: true },
  });
  if (llmConnectionOrder.includes(name)) {
    await prisma.workspace.update({
      where: { id: req.workspaceId },
      data: { llmConnectionOrder: llmConnectionOrder.filter((saved) => saved !== name) },
    });
  }
  res.status(204).end();
}

// The personal workspace (connections, repositories, reviews, keys) cascades
// from the user row. The last admin can only leave once nobody else is left to
// administer, and team workspaces they own need another owner first.
export async function deleteAccount(req: Request, res: Response) {
  const { password, email } = deleteAccountSchema.parse(req.body);
  const existing = await loadUser(req.userId!);
  const user =
    existing.passwordHash !== null ? await requirePassword(req.userId!, password, "password") : existing;
  // Without a password, typing the account's email is the deliberate step.
  if (existing.passwordHash === null && email?.toLowerCase() !== existing.email.toLowerCase()) {
    throw new HttpError(400, "Validation failed", { email: ["Type your account's email to confirm"] });
  }
  const oauthTokens = await preloadGitLabOAuthTokens(user.id);
  const cascaded = await prisma.$transaction(async (tx) => {
    if (user.role === "admin" && (await tx.user.count()) > 1) {
      await assertAnotherAdminRemains(tx, user.id);
    }
    const personal = await personalWorkspaceConnections(tx, user.id);
    const teams = await releaseWorkspaces(tx, user.id, { promoteSuccessor: false });
    await tx.user.delete({ where: { id: user.id } });
    return [...personal, ...teams];
  });
  await removeWebhooksFor(cascaded, oauthTokens);
  clearAuthCookie(res);
  res.status(204).end();
}
