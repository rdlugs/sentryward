import { cacheKey, cached, type ForgeCache } from "../forge/cache.ts";
import type { ForgeAdapter } from "../forge/types.ts";
import { parseRepoFile, REPO_CONFIG_FILES } from "./repoFile.ts";
import type { ChangedFile } from "../core/models.ts";
import { pickDirectory } from "./directories.ts";
import { resolveConfig, type ResolvedConfig, type CombinedIssue } from "./resolve.ts";
import {
  dashboardOverrideSchema,
  directorySettingsSchema,
  linkedRepositoriesSchema,
  normalizeDirectory,
  type Config,
  type ConfigOverride,
  type DashboardOverride,
  type DirectorySetting,
  type LinkedRepositories,
} from "./schema.ts";

export interface LoadConfigInput {
  adapter: ForgeAdapter;
  project: string;
  // The revision the repository file is read from. For a review this is the
  // base, never the head: a change must not be able to loosen its own review.
  ref: string;
  globalSettings?: unknown;
  repoSettings?: unknown;
  // Folders with settings of their own (Repository.directories).
  directories?: unknown;
  // The repository follows the global config, so its own settings are ignored
  // (but kept, so turning this off brings them back).
  followGlobal?: boolean;
  // Repository.linkedRepositories: applied whether or not it follows the
  // global config, below the repository file.
  linkedRepositories?: unknown;
  trigger?: ConfigOverride;
  // How the folder is chosen: by the change's files, or by name (a reply
  // follows the folder its review used; the dashboard previews one). Neither
  // means the repository settings.
  changedFiles?: Pick<ChangedFile, "path" | "previousPath">[];
  directory?: string | null;
  // Files at a sha never change, so a cached read is as good as a fresh one.
  cache?: ForgeCache;
}

export interface LoadedConfig extends ResolvedConfig {
  repoFile: string | null;
  // The folder whose settings applied, if any.
  directory: string | null;
  warnings: string[];
}

type SavedSettings = Pick<LoadConfigInput, "globalSettings" | "repoSettings" | "directories" | "followGlobal" | "linkedRepositories">;

// Settings saves refuse the key (savedSettingsSchema), so only settings
// written before links had a column of their own can hold it: dropped, so
// a link only ever comes from the column or the repository file.
function withoutLinks(settings: DashboardOverride): DashboardOverride {
  if (settings.review?.linkedRepositories === undefined) return settings;
  const { linkedRepositories: _links, ...review } = settings.review;
  return { ...settings, review };
}

// Saved settings were valid when written; a schema change since then must
// not take every review of the repository down with it.
function savedLayers(input: SavedSettings, warnings: string[]) {
  function saved(value: unknown, label: string): DashboardOverride | undefined {
    if (value === undefined) return undefined;
    const parsed = dashboardOverrideSchema.safeParse(value);
    if (parsed.success) return withoutLinks(parsed.data);
    warnings.push(`Saved ${label} settings are no longer valid and were ignored`);
    return undefined;
  }
  // Folders belong to the repository settings, so following the global
  // config leaves them out too.
  let directories: DirectorySetting[] = [];
  if (!input.followGlobal && input.directories !== undefined) {
    const parsed = directorySettingsSchema.safeParse(input.directories);
    if (parsed.success) directories = parsed.data.map((dir) => ({ ...dir, settings: withoutLinks(dir.settings) }));
    else warnings.push("Saved folder settings are no longer valid and were ignored");
  }
  // Links apply whether or not the repository follows the global config, so
  // they join its layer even when the rest of it is left out.
  let links: LinkedRepositories = [];
  if (input.linkedRepositories !== undefined) {
    const parsed = linkedRepositoriesSchema.safeParse(input.linkedRepositories);
    if (parsed.success) links = parsed.data;
    else warnings.push("Saved linked repositories are no longer valid and were ignored");
  }
  const own = input.followGlobal ? undefined : saved(input.repoSettings, "repository");
  const repoSettings: DashboardOverride | undefined = links.length
    ? { ...own, review: { ...own?.review, linkedRepositories: links } }
    : own;
  return {
    global: saved(input.globalSettings, "global"),
    repoSettings,
    directories,
  };
}

// The configuration before the repository file is read, for decisions that
// come first: whether to read through the cache, and whether a webhook may
// cancel a review without a forge call. No folder applies yet: which one
// depends on the change's files.
export function loadDashboardConfig(input: SavedSettings): Config {
  return resolveDashboardLayers(input).config;
}

// The repository-level config plus one per saved folder, for those same
// early decisions: the folder is not known yet, so a choice that must hold
// for whichever one applies has to hold for all of them.
export function loadDashboardConfigs(input: SavedSettings): Config[] {
  const { global, repoSettings, directories } = savedLayers(input, []);
  return [
    resolveConfig({ global, repoSettings }).config,
    ...directories.map((dir) => resolveConfig({ global, repoSettings, directory: dir.settings }).config),
  ];
}

// What a folder inherits: the global config and repository settings only. The
// repository file sits above the folder layer, so its values (and rules) are
// not something a folder can inherit or clash with.
export function resolveDashboardLayers(input: SavedSettings): ResolvedConfig {
  const { global, repoSettings } = savedLayers(input, []);
  return resolveConfig({ global, repoSettings });
}

// Rules and custom reviewers a repository's own settings, or one of its
// folders, could not add on top of the layers below, so a save can be refused
// instead of them being left out of every review with only a warning. `directory` is the index of
// the folder at fault, or undefined for the repository settings.
export function repoSettingsCombinedIssues(input: SavedSettings): (CombinedIssue & { directory?: number })[] {
  const { global, repoSettings, directories } = savedLayers(input, []);
  const issues: (CombinedIssue & { directory?: number })[] = resolveConfig({ global, repoSettings }).combinedIssues.filter(
    (issue) => issue.layer === "repoSettings",
  );
  directories.forEach((dir, index) => {
    for (const issue of resolveConfig({ global, repoSettings, directory: dir.settings }).combinedIssues) {
      if (issue.layer === "directory") issues.push({ ...issue, message: `${dir.path}: ${issue.message}`, directory: index });
    }
  });
  return issues;
}

export async function loadReviewConfig(input: LoadConfigInput): Promise<LoadedConfig> {
  const warnings: string[] = [];
  const { global, repoSettings, directories } = savedLayers(input, warnings);

  let repoFile: string | null = null;
  let fileOverride: ConfigOverride | undefined;
  for (const name of REPO_CONFIG_FILES) {
    const text = await cached(input.cache, cacheKey("file", input.adapter.host, input.project, name, input.ref), () =>
      input.adapter.getFileAtRef(input.project, name, input.ref),
    );
    if (text === null) continue;
    // Like roborak, the first file found wins; the two are never merged.
    repoFile = name;
    const result = parseRepoFile(name, text);
    fileOverride = result.override;
    warnings.push(...result.warnings);
    break;
  }

  const layers = { global, repoSettings, repoFile: fileOverride, trigger: input.trigger };
  let directory: DirectorySetting | null = null;
  // Resolved once without a folder: that is the answer when none applies, and
  // its ignore list decides which files count when picking one.
  let resolved: ResolvedConfig | undefined;
  if (input.directory) {
    const name = normalizeDirectory(input.directory);
    directory = directories.find((dir) => dir.path === name) ?? null;
  } else if (input.changedFiles && directories.length) {
    resolved = resolveConfig(layers);
    directory = pickDirectory(directories, input.changedFiles, resolved.config.ignorePaths);
  }
  if (directory) resolved = resolveConfig({ ...layers, directory: directory.settings });
  resolved ??= resolveConfig(layers);
  return { ...resolved, repoFile, directory: directory?.path ?? null, warnings: [...warnings, ...resolved.warnings] };
}

const CONNECTION_PATHS = ["connection", "walkthroughConnection", "verifyConnection", "specialistConnection"] as const;

// Connections a resolved config names that the workspace does not have, for
// the dashboard to warn about. A review fails the models that need one and
// skips fallbacks on one (worker/llmRoutes.ts); a repository file is only
// checked then, since nothing validates it when it is committed.
export function unknownConnectionWarnings(
  config: Config,
  sources: Record<string, string>,
  known: string[],
  repoFile: string | null,
): string[] {
  // Every layer that names each connection: one warning per name, which says
  // the repository file is among them so the user knows which file to edit.
  const named = new Map<string, Set<string>>();
  const note = (name: string, source: string | undefined) => {
    const seen = named.get(name) ?? new Set<string>();
    seen.add(source ?? "default");
    named.set(name, seen);
  };
  for (const path of CONNECTION_PATHS) {
    const name = config.llm[path];
    if (name) note(name, sources[`llm.${path}`]);
  }
  for (const entry of config.llm.fallbackModels) {
    if (typeof entry !== "string") note(entry.connection, sources["llm.fallbackModels"]);
  }
  return [...named]
    .filter(([name]) => !known.includes(name))
    .map(([name, from]) => {
      const where = from.has("repoFile") ? ` named in ${repoFile ?? ".sentryward.yaml"}` : "";
      return `The LLM connection "${name}"${where} does not exist in this workspace: models that use it fail, and fallbacks on it are skipped`;
    });
}
