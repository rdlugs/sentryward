import { z } from "zod";
import { pageSchema } from "./pagination.ts";
import { CATEGORIES, KINDS, SEVERITIES } from "../review/core/severity.ts";

export const findingStateSchema = z.enum(["open", "resolved", "ignored"]);

export const findingLifecycleSchema = z.enum(["new", "still_open", "reopened", "fixed", "invalidated"]);

export const ignoreReasonSchema = z.enum(["false_positive", "intentional", "fix_later", "not_specified"]);

export const listFindingsQuerySchema = z.object({
  repoId: z.uuid().optional(),
  state: findingStateSchema.optional(),
  lifecycle: findingLifecycleSchema.optional(),
  ignoreReason: ignoreReasonSchema.optional(),
  severity: z.enum(SEVERITIES).optional(),
  category: z.enum(CATEGORIES).optional(),
  kind: z.enum(KINDS).optional(),
  q: z.string().trim().max(200).optional(),
  sort: z
    .enum(["title", "number", "repository", "state", "severity", "category", "kind", "author", "lastSeenAt"])
    .default("lastSeenAt"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: pageSchema,
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const findingStatsQuerySchema = z.object({
  repoId: z.uuid().optional(),
  days: z.coerce.number().int().min(1).max(365).default(30),
});

export const findingCalibrationQuerySchema = findingStatsQuerySchema.extend({
  groupBy: z.enum(["none", "model", "category"]).default("none"),
});

export const findingIdParamSchema = z.object({ id: z.uuid() });

// "resolved" belongs to the worker: only a later run can show a finding is gone.
export const updateFindingSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("open") }),
  z.object({
    state: z.literal("ignored"),
    reason: ignoreReasonSchema.default("not_specified"),
    note: z.string().trim().max(1000, "Keep the note under 1000 characters").optional(),
  }),
]);

// Ignore several findings for one reason. Capped at the largest list page,
// since the dashboard only selects within the page on screen.
export const bulkIgnoreFindingsSchema = z.object({
  ids: z
    .array(z.uuid())
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)]),
  reason: ignoreReasonSchema.default("not_specified"),
  note: z.string().trim().max(1000, "Keep the note under 1000 characters").optional(),
});
