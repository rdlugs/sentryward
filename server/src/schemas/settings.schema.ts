import { z } from "zod";
import { connectionNameSchema } from "../review/config/schema.ts";
import { PROVIDERS } from "../review/llm/providers.ts";

export const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(100).optional(),
    email: z.string().trim().toLowerCase().email("Invalid email address").optional(),
  })
  .refine((data) => data.name !== undefined || data.email !== undefined, {
    message: "Nothing to update",
    path: ["name"],
  });

// currentPassword is optional here because an account created through a
// sign-in provider has none yet; the controller requires it whenever one exists.
export const changePasswordSchema = z
  .object({
    currentPassword: z.string().optional(),
    newPassword: z.string().min(8, "Password must be at least 8 characters").max(128),
    confirmPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

// A connection's name; a provider id names the first connection of that
// provider (and every connection saved before names existed).
export const apiKeyParamsSchema = z.object({ name: connectionNameSchema });

// Connection names in the order to show them. Names the list leaves out (a
// connection added since) follow in the order they were created.
export const reorderApiKeysSchema = z.object({
  names: z
    .array(connectionNameSchema)
    .max(200)
    .refine((names) => new Set(names).size === names.length, "List each connection once"),
});

// Creates the connection when the name is new; `provider` may be left out
// only when the name is a provider id. An existing connection keeps its
// provider: a name refers to one kind of connection for as long as it exists.
export const saveApiKeySchema = z.object({
  provider: z.enum(PROVIDERS).optional(),
  apiKey: z.string().trim().max(500).optional(),
  baseUrl: z.url({ protocol: /^https?$/, error: "Enter an http or https URL" }).max(500).optional(),
});

export const testModelSchema = z.object({
  model: z.string().trim().min(1, "Choose a model").max(200),
});

// The password confirms the deletion, or for an account without one the email
// typed out; the controller decides which applies.
export const deleteAccountSchema = z.object({
  password: z.string().optional(),
  email: z.string().trim().optional(),
});

export const identityParamsSchema = z.object({ id: z.uuid() });

// Null for a token that never expires.
export const createApiTokenSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  expiresInDays: z.number().int().min(1).max(365).nullable(),
});

export const apiTokenParamsSchema = z.object({ id: z.uuid() });
