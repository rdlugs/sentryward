import { z } from "zod";
import { categorySchema, severitySchema } from "../core/severity.ts";
import { KNOWN_LANGUAGES } from "../diff/language.ts";
import { ruleSchema, type Rule } from "../config/schema.ts";

// The rules library: ready-made rules, grouped into packs, that a workspace
// copies into its own settings (services/rulesLibrary.ts). Pack files live in
// ./packs, one YAML file per pack, reviewed in PRs like code, so every install
// serves the same catalog with no database behind it.
//
// A library rule is a `.sentryward.yaml` rule plus what the catalog shows
// about it. Its copy is a plain rule (toRule), so nothing here reaches a
// config layer or a prompt.

const PACK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const languageSchema = z
  .string()
  .refine((language) => KNOWN_LANGUAGES.has(language), { message: "Not a language detectLanguage knows (review/diff/language.ts)" });

const libraryRuleFileSchema = z
  .strictObject({
    // Kept by the copy, so it follows the rule-id format.
    id: z.string(),
    // Bumped on any change to what the copy holds, so copies can be offered the update.
    version: z.number().int().min(1),
    title: z.string().trim().min(1).max(120),
    why: z.string().trim().min(1).max(1000),
    // What the review checks: the copy's `description`.
    instructions: z.string(),
    severity: severitySchema,
    category: categorySchema.optional(),
    // Empty means any language.
    languages: z.array(languageSchema).default([]),
    paths: z.array(z.string().min(1)).optional(),
    pattern: z.string().optional(),
    good_example: z.string().optional(),
    bad_example: z.string().optional(),
    // Works unchanged in any codebase: no project names, paths or conventions to adapt.
    plug_and_play: z.boolean().default(false),
  })
  .transform((raw, ctx) => {
    const rule = ruleSchema.safeParse({
      id: raw.id,
      description: raw.instructions,
      severity: raw.severity,
      category: raw.category,
      paths: raw.paths,
      pattern: raw.pattern,
      good: raw.good_example,
      bad: raw.bad_example,
    });
    // The copy must pass the same checks as a rule saved by hand (RE2 for
    // patterns, field limits), or adding it would fail for every workspace.
    if (!rule.success) {
      for (const issue of rule.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
      return z.NEVER;
    }
    return {
      id: raw.id,
      version: raw.version,
      title: raw.title,
      why: raw.why,
      languages: raw.languages,
      plugAndPlay: raw.plug_and_play,
      rule: rule.data,
    };
  });

export const libraryPackFileSchema = z.strictObject({
  id: z.string().regex(PACK_ID, "Use lowercase letters, digits and dashes"),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  featured: z.boolean().default(false),
  rules: z.array(libraryRuleFileSchema).min(1).max(10),
});

export type LibraryRuleEntry = z.infer<typeof libraryRuleFileSchema>;

export interface LibraryRule extends LibraryRuleEntry {
  pack: string;
}

export interface LibraryPack {
  id: string;
  title: string;
  description: string;
  featured: boolean;
  ruleIds: string[];
}

// The copy a workspace saves: an ordinary rule, editable and deletable.
export function toRule(rule: LibraryRule): Rule {
  return structuredClone(rule.rule);
}
