import type { Prisma } from "../generated/prisma/client.ts";
import { prisma } from "../lib/prisma.ts";
import { getLibraryRule, listLibraryRules, listPacks } from "../review/library/catalog.ts";
import { toRule, type LibraryRule } from "../review/library/schema.ts";
import { openRuleTargets, targetKey, type AddedRules, type RuleTarget } from "./ruleTargets.ts";
import { HttpError } from "../lib/httpError.ts";
import type { Severity } from "../review/core/severity.ts";

// The rules library as a workspace sees it: the catalog (review/library/),
// where its rules were already copied, and copying them into settings.

export interface LibraryFilters {
  q?: string;
  severity?: Severity;
  language?: string;
  pack?: string;
  plugAndPlay?: boolean;
}

// Where a library rule's copy sits, as the library shows it.
export interface AdoptionPlace {
  targetKey: string;
  repositoryId: string | null;
  path: string | null;
  label: string;
  libraryVersion: number;
}

function ruleIds(settings: unknown): Set<string> {
  const rules = (settings as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules)) return new Set();
  return new Set(rules.flatMap((rule) => (typeof (rule as { id?: unknown })?.id === "string" ? [(rule as { id: string }).id] : [])));
}

function folderSettings(directories: unknown, path: string): unknown {
  if (!Array.isArray(directories)) return undefined;
  return (directories as { path?: unknown; settings?: unknown }[]).find((dir) => dir?.path === path)?.settings;
}

// Adoptions whose copy is still in its layer, by library rule id. A copy that
// was deleted or renamed, or whose folder is gone, no longer counts as added.
export async function adoptionPlaces(workspaceId: string): Promise<Map<string, AdoptionPlace[]>> {
  const [workspace, adoptions] = await Promise.all([
    prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { reviewSettings: true } }),
    prisma.libraryRuleAdoption.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
      select: {
        targetKey: true,
        ruleId: true,
        libraryRuleId: true,
        libraryVersion: true,
        directoryPath: true,
        repository: { select: { id: true, fullPath: true, settings: true, directories: true } },
      },
    }),
  ]);
  const globalIds = ruleIds(workspace.reviewSettings);
  const places = new Map<string, AdoptionPlace[]>();
  for (const adoption of adoptions) {
    const repo = adoption.repository;
    let present: boolean;
    let label: string;
    if (!repo) {
      present = globalIds.has(adoption.ruleId);
      label = "Global";
    } else if (adoption.directoryPath === null) {
      present = ruleIds(repo.settings).has(adoption.ruleId);
      label = repo.fullPath;
    } else {
      present = ruleIds(folderSettings(repo.directories, adoption.directoryPath)).has(adoption.ruleId);
      label = `${repo.fullPath} · ${adoption.directoryPath}`;
    }
    if (!present) continue;
    const list = places.get(adoption.libraryRuleId) ?? [];
    list.push({
      targetKey: adoption.targetKey,
      repositoryId: repo?.id ?? null,
      path: adoption.directoryPath,
      label,
      libraryVersion: adoption.libraryVersion,
    });
    places.set(adoption.libraryRuleId, list);
  }
  return places;
}

export function ruleSummary(rule: LibraryRule, places: AdoptionPlace[] = []) {
  return {
    id: rule.id,
    version: rule.version,
    title: rule.title,
    // On the list too, so a card can say what the rule is for without a second request.
    why: rule.why,
    severity: rule.rule.severity,
    category: rule.rule.category ?? null,
    languages: rule.languages,
    pack: rule.pack,
    plugAndPlay: rule.plugAndPlay,
    // Checked by a pattern, without a model.
    hasPattern: rule.rule.pattern !== undefined,
    addedTo: places,
  };
}

export function ruleDetail(rule: LibraryRule, places: AdoptionPlace[] = []) {
  return {
    ...ruleSummary(rule, places),
    instructions: rule.rule.description,
    paths: rule.rule.paths ?? [],
    pattern: rule.rule.pattern ?? null,
    goodExample: rule.rule.good ?? null,
    badExample: rule.rule.bad ?? null,
  };
}

function matchesText(rule: LibraryRule, q: string): boolean {
  const needle = q.toLowerCase();
  return [rule.id, rule.title, rule.why, rule.rule.description].some((text) => text.toLowerCase().includes(needle));
}

// A rule with no languages applies to any, so it is kept under every language filter.
function matches(rule: LibraryRule, filters: LibraryFilters, skip?: keyof LibraryFilters): boolean {
  if (skip !== "q" && filters.q && !matchesText(rule, filters.q)) return false;
  if (skip !== "severity" && filters.severity && rule.rule.severity !== filters.severity) return false;
  if (skip !== "language" && filters.language && rule.languages.length && !rule.languages.includes(filters.language)) return false;
  if (skip !== "pack" && filters.pack && rule.pack !== filters.pack) return false;
  if (skip !== "plugAndPlay" && filters.plugAndPlay && !rule.plugAndPlay) return false;
  return true;
}

function count<T extends string>(values: T[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

// Each facet counts the rules every other filter leaves, so picking a value
// shows what the rest of its facet would give instead of zeroing it out.
export function filterLibrary(filters: LibraryFilters) {
  const all = listLibraryRules();
  const rules = all.filter((rule) => matches(rule, filters));
  const facets = {
    severity: count(all.filter((rule) => matches(rule, filters, "severity")).map((rule) => rule.rule.severity)),
    language: count(all.filter((rule) => matches(rule, filters, "language")).flatMap((rule) => rule.languages)),
    pack: count(all.filter((rule) => matches(rule, filters, "pack")).map((rule) => rule.pack)),
    plugAndPlay: all.filter((rule) => matches(rule, filters, "plugAndPlay") && rule.plugAndPlay).length,
  };
  return { rules, facets };
}

export function packSummaries() {
  return listPacks().map((pack) => ({
    id: pack.id,
    title: pack.title,
    description: pack.description,
    featured: pack.featured,
    ruleCount: pack.ruleIds.length,
  }));
}

export function requireLibraryRule(id: string): LibraryRule {
  const rule = getLibraryRule(id);
  if (!rule) throw new HttpError(404, "Library rule not found");
  return rule;
}

async function recordAdoptions(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  userId: string,
  result: AddedRules,
  rules: LibraryRule[],
) {
  const target = result.target;
  const repositoryId = target === "global" ? null : target.repositoryId;
  const directoryPath = target === "global" ? null : (target.path ?? null);
  for (const copy of result.added) {
    const rule = rules.find((candidate) => candidate.id === copy.id)!;
    const data = { libraryRuleId: rule.id, libraryVersion: rule.version, addedById: userId };
    await tx.libraryRuleAdoption.upsert({
      where: { workspaceId_targetKey_ruleId: { workspaceId, targetKey: result.targetKey, ruleId: copy.id } },
      create: { workspaceId, repositoryId, directoryPath, targetKey: result.targetKey, ruleId: copy.id, ...data },
      update: data,
    });
  }
}

// Global first, then repositories and their folders in id order: every add
// takes the workspace lock first, and repository rows in a fixed order keep
// two multi-target adds from waiting on each other.
function orderTargets(targets: RuleTarget[]): RuleTarget[] {
  const unique = new Map(targets.map((target) => [targetKey(target), target]));
  return [...unique.entries()].sort(([a], [b]) => (a === "global" ? -1 : b === "global" ? 1 : a.localeCompare(b))).map(([, target]) => target);
}

// Copies one library rule to every target, all or nothing: a target that
// already has a rule with this id refuses the whole add.
export async function addLibraryRule(workspaceId: string, userId: string, rule: LibraryRule, targets: RuleTarget[]) {
  return prisma.$transaction(async (tx) => {
    const open = await openRuleTargets(tx, workspaceId);
    const results: AddedRules[] = [];
    for (const target of orderTargets(targets)) {
      const result = await open.add(target, [toRule(rule)]);
      await recordAdoptions(tx, workspaceId, userId, result, [rule]);
      results.push(result);
    }
    return results.map((result) => result.targetKey);
  });
}

// Copies a pack's rules, less those excluded, to one target. Rules whose id
// the target already has, or that a broader layer under it already holds,
// are left as they are and reported, so adding a pack twice, or after adding
// some of its rules anywhere it would reach, only adds what is missing.
export async function addLibraryPack(workspaceId: string, userId: string, rules: LibraryRule[], target: RuleTarget) {
  return prisma.$transaction(async (tx) => {
    const open = await openRuleTargets(tx, workspaceId);
    const result = await open.add(target, rules.map(toRule), { skipExisting: true });
    await recordAdoptions(tx, workspaceId, userId, result, rules);
    return {
      targetKey: result.targetKey,
      added: result.added.map((rule) => rule.id),
      alreadyPresent: result.alreadyPresent,
      inherited: result.inherited,
    };
  });
}
