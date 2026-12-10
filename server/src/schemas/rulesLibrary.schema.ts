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

// Rules combine across layers, so a copy in a broader layer already reaches
// the narrower ones under it, and adding the same id there too is refused as
// a clash (review/config/resolve.ts). Overlapping picks are turned away here,
// with a reason, instead of failing half way through the transaction.
function overlapIssue(targets: z.infer<typeof ruleTargetSchema>[]): string | undefined {
  const repos = targets.filter((target) => target !== "global");
  if (targets.includes("global") && repos.length) {
    return "Global rules already apply to every repository: choose Global or repositories, not both";
  }
  const whole = new Set(repos.filter((target) => target.path === undefined).map((target) => target.repositoryId));
  if (repos.some((target) => target.path !== undefined && whole.has(target.repositoryId))) {
    return "A repository's rules already apply to its folders: choose the repository or its folders, not both";
  }
  return undefined;
}

export const addLibraryRuleSchema = z.object({
  targets: z
    .array(ruleTargetSchema)
    .min(1, "Choose where to add the rule")
    .max(MAX_ADD_TARGETS, `At most ${MAX_ADD_TARGETS} targets at once`)
    .superRefine((targets, ctx) => {
      const message = overlapIssue(targets);
      if (message) ctx.addIssue({ code: "custom", message });
    }),
});

export const addLibraryPackSchema = z.object({
  target: ruleTargetSchema,
  // Rules of the pack to leave out.
  exclude: z.array(z.string().min(1).max(64)).max(50).default([]),
});
