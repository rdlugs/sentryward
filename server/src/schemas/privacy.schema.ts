import { z } from "zod";
import { pageSchema } from "./pagination.ts";
import { PROVIDERS } from "../review/llm/providers.ts";
import { normalizeHostPattern } from "../services/privacyPolicy.ts";

// A hostname, optionally `*.`-prefixed for any host below it (requiring at
// least two labels after the wildcard, so it cannot cover a whole TLD), or a
// bracketed IPv6 literal, with an optional port in the valid 1-65535 range.
// No scheme or path survives normalizing.
const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const PORT = "(?:6553[0-5]|655[0-2]\\d|65[0-4]\\d{2}|6[0-4]\\d{3}|[1-5]\\d{4}|[1-9]\\d{0,3})";
const HOST_PATTERN = new RegExp(
  `^(?:\\*\\.(?:${LABEL}\\.)+${LABEL}|(?:${LABEL}\\.)*${LABEL}|\\[[0-9a-f:.]+\\])(?::${PORT})?$`,
);

const hostPatternSchema = z
  .string()
  .max(253)
  .transform(normalizeHostPattern)
  .refine((value) => HOST_PATTERN.test(value), "Use a host name such as llm.internal, *.example.com or 10.0.0.5:11434");

const retentionSchema = z.number().int().min(1, "At least 1 day").max(3650, "At most 3650 days").nullable();

export const privacyLayerSchema = z.object({
  allowedProviders: z
    .array(z.enum(PROVIDERS))
    .max(PROVIDERS.length)
    .transform((values) => [...new Set(values)]),
  allowedHosts: z
    .array(hostPatternSchema)
    .max(50, "At most 50 hosts")
    .transform((values) => [...new Set(values)]),
  localOnly: z.boolean(),
  retentionDays: retentionSchema,
});

export const instanceSettingsSchema = privacyLayerSchema.extend({
  auditRetentionDays: retentionSchema,
  allowDirectMemberAdd: z.boolean().optional(),
});

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// A bare YYYY-MM-DD `to` filter includes the whole day (`< next day 00:00Z`),
// while a full timestamp keeps inclusive `<=` semantics.
const auditToDateSchema = z.union([z.string(), z.date()]).transform((raw, ctx) => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (DATE_ONLY_PATTERN.test(trimmed)) {
      const start = new Date(`${trimmed}T00:00:00.000Z`);
      if (Number.isNaN(start.getTime())) {
        ctx.addIssue({ code: "custom", message: "Invalid date" });
        return z.NEVER;
      }
      return { date: new Date(start.getTime() + 86_400_000), exclusive: true };
    }
  }
  const parsed = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    ctx.addIssue({ code: "custom", message: "Invalid date" });
    return z.NEVER;
  }
  return { date: parsed, exclusive: false };
});

const filters = {
  provider: z.enum(PROVIDERS).optional(),
  purpose: z.enum(["review", "walkthrough", "verify", "probe", "reply", "rule_suggest", "test"]).optional(),
  outcome: z.enum(["ok", "failed"]).optional(),
  q: z.string().trim().max(200).optional(),
  from: z.coerce.date().optional(),
  to: auditToDateSchema.optional(),
};

export const auditLogQuerySchema = z.object({
  ...filters,
  page: pageSchema,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const auditExportQuerySchema = z.object({
  ...filters,
  format: z.enum(["csv", "json"]).default("csv"),
});

// Instance admins may narrow the instance-wide log to one workspace.
export const instanceAuditFilterSchema = z.object({ workspaceId: z.uuid().optional() });
