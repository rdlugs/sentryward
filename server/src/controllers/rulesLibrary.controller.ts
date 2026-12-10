import type { Request, Response } from "express";
import { HttpError } from "../lib/httpError.ts";
import { getLibraryRule, getPack } from "../review/library/catalog.ts";
import {
  addLibraryRuleSchema,
  addLibraryPackSchema,
  LIBRARY_PAGE_SIZE,
  libraryPackParamSchema,
  libraryRuleIdParamSchema,
  listLibraryQuerySchema,
} from "../schemas/rulesLibrary.schema.ts";
import {
  addLibraryPack,
  addLibraryRule,
  adoptionPlaces,
  filterLibrary,
  packSummaries,
  requireLibraryRule,
  ruleDetail,
  ruleSummary,
} from "../services/rulesLibrary.ts";

// The rules library (review/library/). Reading is open to every member, as
// the catalog holds nothing of the workspace's; copying a rule changes review
// settings, so it is admins only, like every settings save.

export async function listLibrary(req: Request, res: Response) {
  const { page, ...filters } = listLibraryQuerySchema.parse(req.query);
  const { rules, facets } = filterLibrary(filters);
  const places = await adoptionPlaces(req.workspaceId!);
  const start = (page - 1) * LIBRARY_PAGE_SIZE;
  res.json({
    rules: rules.slice(start, start + LIBRARY_PAGE_SIZE).map((rule) => ruleSummary(rule, places.get(rule.id))),
    total: rules.length,
    page,
    pageSize: LIBRARY_PAGE_SIZE,
    facets,
    packs: packSummaries(),
  });
}

export async function listLibraryPacks(req: Request, res: Response) {
  const places = await adoptionPlaces(req.workspaceId!);
  const packs = packSummaries().map((pack) => ({
    ...pack,
    rules: getPack(pack.id)!.ruleIds.map((id) => ruleSummary(getLibraryRule(id)!, places.get(id))),
  }));
  res.json({ packs });
}

export async function getLibraryRuleDetail(req: Request, res: Response) {
  const { id } = libraryRuleIdParamSchema.parse(req.params);
  const rule = requireLibraryRule(id);
  const places = await adoptionPlaces(req.workspaceId!);
  res.json({ rule: ruleDetail(rule, places.get(rule.id)) });
}

export async function addRuleFromLibrary(req: Request, res: Response) {
  const { id } = libraryRuleIdParamSchema.parse(req.params);
  const { targets } = addLibraryRuleSchema.parse(req.body);
  const rule = requireLibraryRule(id);
  const added = await addLibraryRule(req.workspaceId!, req.userId!, rule, targets);
  const places = await adoptionPlaces(req.workspaceId!);
  res.json({ added, rule: ruleDetail(rule, places.get(rule.id)) });
}

export async function addPackFromLibrary(req: Request, res: Response) {
  const { pack: packId } = libraryPackParamSchema.parse(req.params);
  const { target, exclude } = addLibraryPackSchema.parse(req.body);
  const pack = getPack(packId);
  if (!pack) throw new HttpError(404, "Pack not found");
  const left = new Set(exclude);
  const rules = pack.ruleIds.filter((id) => !left.has(id)).map((id) => getLibraryRule(id)!);
  if (!rules.length) throw new HttpError(400, "Validation failed", { exclude: ["Keep at least one rule of the pack"] });
  res.json(await addLibraryPack(req.workspaceId!, req.userId!, rules, target));
}
