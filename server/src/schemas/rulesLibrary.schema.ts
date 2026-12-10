import { z } from "zod";
import { severitySchema } from "../review/core/severity.ts";

export const LIBRARY_PAGE_SIZE = 24;
// One add can copy a rule to this many targets at once.
export const MAX_ADD_TARGETS = 20;

export const ruleTargetSchema = z.union([
  z.literal("global"),
  z.strictObject({
    repositoryId: z.uuid(),
    // A folder of that repository; absent for the repository's own settings.
    path: z.string().trim().min(1).max(500).optional(),
  }),
]);

export const listLibraryQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  severity: severitySchema.optional(),
  language: z.string().trim().min(1).max(40).optional(),
  pack: z.string().trim().min(1).max(64).optional(),
  // Query strings carry text, so only the literal "true" turns the filter on.
  plugAndPlay: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export const libraryRuleIdParamSchema = z.object({ id: z.string().min(1).max(64) });

export const libraryPackParamSchema = z.object({ pack: z.string().min(1).max(64) });

export const addLibraryRuleSchema = z.object({
  targets: z.array(ruleTargetSchema).min(1, "Choose where to add the rule").max(MAX_ADD_TARGETS, `At most ${MAX_ADD_TARGETS} targets at once`),
});

export const addLibraryPackSchema = z.object({
  target: ruleTargetSchema,
  // Rules of the pack to leave out.
  exclude: z.array(z.string().min(1).max(64)).max(50).default([]),
});
