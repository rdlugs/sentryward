import type { Prisma } from "../generated/prisma/client.ts";
import { HttpError } from "../lib/httpError.ts";
import { repoSettingsCombinedIssues } from "../review/config/load.ts";
import {
  dashboardOverrideSchema,
  directorySettingsSchema,
  normalizeDirectory,
  type DashboardOverride,
  type Rule,
} from "../review/config/schema.ts";
import { loadRuleAndReviewerRepositories, repositoryCombinedIssues } from "../controllers/config.controller.ts";
import { requireRepoSettingsLists } from "../controllers/repos.controller.ts";

// Adding rules to a settings layer outside its settings form: an approved rule
// suggestion, or rules copied from the rules library. Each add goes through
// the same checks as saving that layer by hand, so neither path can store
// what the form would refuse.

// The workspace's global settings, a repository's own, or one of its folders'.
export type RuleTarget = "global" | { repositoryId: string; path?: string };

export function targetKey(target: RuleTarget): string {
  if (target === "global") return "global";
  return target.path === undefined ? target.repositoryId : `${target.repositoryId}:${normalizeDirectory(target.path)}`;
}

export interface AddedRules {
  target: RuleTarget;
  targetKey: string;
  added: Rule[];
  // Ids the target already had, left as they were (skipExisting only).
  alreadyPresent: string[];
  // Ids a broader layer under the target already holds, which reach the
  // target from there (skipExisting only): adding them would be a clash.
  inherited: string[];
}

function takenId(id: string): never {
  const message = `A rule named ${id} already exists there; choose another id`;
  throw new HttpError(400, "Validation failed", { "rule.id": [message] });
}

// The rule ids a saved settings layer holds. One that no longer parses holds
// none here; the save of that layer reports it.
function savedRuleIds(saved: unknown): Set<string> {
  const parsed = dashboardOverrideSchema.safeParse(saved ?? {});
  return new Set(parsed.success ? (parsed.data.rules ?? []).map((rule) => rule.id) : []);
}

// The saved settings with the rules added, validated as a whole: the limits on
// rule count and total size are checked by the same schema the settings
// pages save through. With skipExisting, ids the target or a layer under it
// (`heldBelow`) already holds are left out and reported instead of refused.
function withRules(saved: unknown, rules: Rule[], label: string, skipExisting: boolean, heldBelow: Set<string> = new Set()) {
  const parsed = dashboardOverrideSchema.safeParse(saved ?? {});
  if (!parsed.success) throw new HttpError(409, `The saved ${label} settings are not valid; fix them before adding rules`);
  const existing = new Set((parsed.data.rules ?? []).map((rule) => rule.id));
  const alreadyPresent = rules.filter((rule) => existing.has(rule.id)).map((rule) => rule.id);
  if (alreadyPresent.length && !skipExisting) takenId(alreadyPresent[0]!);
  // Without skipExisting these stay in `added`, and the layer checks refuse
  // them with the clash message, as before.
  const inherited = skipExisting ? rules.filter((rule) => !existing.has(rule.id) && heldBelow.has(rule.id)).map((rule) => rule.id) : [];
  const added = rules.filter((rule) => !existing.has(rule.id) && !inherited.includes(rule.id));
  if (!added.length) return { settings: parsed.data, added, alreadyPresent, inherited };
  const next = dashboardOverrideSchema.safeParse({ ...parsed.data, rules: [...(parsed.data.rules ?? []), ...added] });
  if (!next.success) {
    const fallback = added.length === 1 ? "These settings cannot take another rule" : "These settings cannot take these rules";
    const message = next.error.issues.find((issue) => issue.path[0] === "rules")?.message ?? fallback;
    throw new HttpError(400, "Validation failed", { rules: [message] });
  }
  return { settings: next.data, added, alreadyPresent, inherited };
}

// Opens a run of adds inside `tx`. Takes the workspace row lock first, so
// concurrent adds and approvals each build on the latest settings. The global
// and repository settings saves replace the whole object, so they check the
// revision their form loaded and refuse a stale copy that would drop what is
// added here (lib/settingsRevision.ts); the global save takes this same lock,
// and repository and folder saves take it shared (repos.controller.ts
// lockForRules), always before any repository row, the order used here too.
// Callers that lock other rows (a rule suggestion) do so after opening.
export async function openRuleTargets(tx: Prisma.TransactionClient, workspaceId: string) {
  const [workspace] = await tx.$queryRaw<{ review_settings: unknown }[]>`
    SELECT review_settings FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE
  `;
  if (!workspace) throw new HttpError(404, "Workspace not found");
  let globalSettings: unknown = workspace.review_settings;

  async function addGlobal(rules: Rule[], skipExisting: boolean): Promise<AddedRules> {
    const { settings, added, alreadyPresent } = withRules(globalSettings, rules, "global", skipExisting);
    if (added.length) {
      // Global rules win, so one taking a repository or folder rule's id
      // would silently drop that rule from its reviews. Refused here, as a
      // repository add is; repositories already left out stay a config page
      // warning and do not block.
      const repos = await loadRuleAndReviewerRepositories(tx, workspaceId);
      const before = new Set(repositoryCombinedIssues(repos, globalSettings));
      const issues = repositoryCombinedIssues(repos, settings).filter((issue) => !before.has(issue));
      if (issues.length) throw new HttpError(400, "Validation failed", { "rule.id": issues });
      await tx.workspace.update({ where: { id: workspaceId }, data: { reviewSettings: settings as Prisma.InputJsonValue } });
      globalSettings = settings;
    }
    return { target: "global", targetKey: "global", added, alreadyPresent, inherited: [] };
  }

  async function lockRepository(repositoryId: string) {
    // Same row lock as the repository and folder saves (repos.controller.ts).
    const [repo] = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM repositories r JOIN forge_connections c ON c.id = r.connection_id
      WHERE r.id = ${repositoryId}::uuid AND c.workspace_id = ${workspaceId}::uuid
      FOR UPDATE OF r
    `;
    if (!repo) throw new HttpError(404, "Repository not found");
    const saved = await tx.repository.findUniqueOrThrow({
      where: { id: repo.id },
      select: { settings: true, directories: true, followGlobal: true },
    });
    return saved;
  }

  async function addRepository(repositoryId: string, rules: Rule[], skipExisting: boolean): Promise<AddedRules> {
    const saved = await lockRepository(repositoryId);
    if (saved.followGlobal) {
      throw new HttpError(
        409,
        "This repository follows the global settings, so its own rules would be ignored: choose Global, or give it settings of its own first",
      );
    }
    const { settings, added, alreadyPresent, inherited } = withRules(
      saved.settings,
      rules,
      "repository",
      skipExisting,
      savedRuleIds(globalSettings),
    );
    if (added.length) {
      requireRepoSettingsLists(globalSettings, saved, settings, false, ["rules"]);
      await tx.repository.update({ where: { id: repositoryId }, data: { settings: settings as Prisma.InputJsonValue } });
    }
    return { target: { repositoryId }, targetKey: repositoryId, added, alreadyPresent, inherited };
  }

  async function addDirectory(repositoryId: string, rawPath: string, rules: Rule[], skipExisting: boolean): Promise<AddedRules> {
    const saved = await lockRepository(repositoryId);
    if (saved.followGlobal) {
      throw new HttpError(
        409,
        "This repository follows the global settings, so its folder rules would be ignored: give it settings of its own first",
      );
    }
    const current = directorySettingsSchema.safeParse(saved.directories);
    if (!current.success) {
      throw new HttpError(409, "Saved folder settings are no longer valid; remove the repository's folders and add them again");
    }
    const path = normalizeDirectory(rawPath);
    const index = current.data.findIndex((dir) => dir.path === path);
    if (index === -1) throw new HttpError(404, "Folder not found");
    const heldBelow = new Set([...savedRuleIds(globalSettings), ...savedRuleIds(saved.settings)]);
    const { settings, added, alreadyPresent, inherited } = withRules(current.data[index]!.settings, rules, "folder", skipExisting, heldBelow);
    const target = { repositoryId, path };
    if (!added.length) return { target, targetKey: targetKey(target), added, alreadyPresent, inherited };
    const dirs = current.data.map((dir, i) => (i === index ? { path, settings: settings as DashboardOverride } : dir));
    const parsed = directorySettingsSchema.safeParse(dirs);
    if (!parsed.success) {
      throw new HttpError(400, "Validation failed", { directories: parsed.error.issues.map((issue) => issue.message) });
    }
    // Only rule issues this add causes in this folder: one already broken
    // stays a review warning, as the folder save leaves it.
    const folderIssues = (directories: unknown) =>
      repoSettingsCombinedIssues({ globalSettings, repoSettings: saved.settings, directories, followGlobal: false })
        .filter((issue) => issue.directory === index && issue.list === "rules")
        .map((issue) => issue.message);
    const before = new Set(folderIssues(saved.directories));
    const issues = folderIssues(parsed.data).filter((message) => !before.has(message));
    if (issues.length) throw new HttpError(400, "Validation failed", { rules: issues });
    await tx.repository.update({ where: { id: repositoryId }, data: { directories: parsed.data as Prisma.InputJsonValue } });
    return { target, targetKey: targetKey(target), added, alreadyPresent, inherited };
  }

  return {
    // Adds `rules` to `target`. A rule whose id the target, or a layer under
    // it, already has is refused, or with skipExisting left out and reported.
    add(target: RuleTarget, rules: Rule[], { skipExisting = false }: { skipExisting?: boolean } = {}): Promise<AddedRules> {
      if (target === "global") return addGlobal(rules, skipExisting);
      if (target.path === undefined) return addRepository(target.repositoryId, rules, skipExisting);
      return addDirectory(target.repositoryId, target.path, rules, skipExisting);
    },
  };
}
