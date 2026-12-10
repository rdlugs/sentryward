import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { libraryPackFileSchema, type LibraryPack, type LibraryRule } from "./schema.ts";

const PACKS_DIR = new URL("./packs/", import.meta.url);

interface Catalog {
  packs: LibraryPack[];
  rules: LibraryRule[];
  byId: Map<string, LibraryRule>;
}

let cached: Catalog | undefined;

// Reads and checks every pack file. Throws on the first bad one, naming it:
// pack files ship with the code, so a broken one is a bug to fail on at
// startup (app.ts) and in tests, not something to skip quietly.
export function loadCatalog(dir: URL = PACKS_DIR): Catalog {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".yaml"))
    .sort();
  const packs: LibraryPack[] = [];
  const rules: LibraryRule[] = [];
  const byId = new Map<string, LibraryRule>();
  const packIds = new Set<string>();
  for (const file of files) {
    const parsed = libraryPackFileSchema.safeParse(parse(readFileSync(new URL(file, dir), "utf8")));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new Error(`Rules library pack ${file}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    }
    const pack = parsed.data;
    if (`${pack.id}.yaml` !== file) throw new Error(`Rules library pack ${file}: id must match the file name (${pack.id})`);
    if (packIds.has(pack.id)) throw new Error(`Rules library pack ${file}: duplicate pack id ${pack.id}`);
    packIds.add(pack.id);
    for (const entry of pack.rules) {
      // Ids are unique across packs: a copy keeps its id, and a workspace can
      // hold only one rule per id.
      if (byId.has(entry.id)) throw new Error(`Rules library pack ${file}: rule id ${entry.id} is already used in pack ${byId.get(entry.id)!.pack}`);
      const rule = { ...entry, pack: pack.id };
      byId.set(rule.id, rule);
      rules.push(rule);
    }
    packs.push({
      id: pack.id,
      title: pack.title,
      description: pack.description,
      featured: pack.featured,
      ruleIds: pack.rules.map((rule) => rule.id),
    });
  }
  return { packs, rules, byId };
}

function catalog(): Catalog {
  return (cached ??= loadCatalog());
}

export function listLibraryRules(): LibraryRule[] {
  return catalog().rules;
}

export function getLibraryRule(id: string): LibraryRule | undefined {
  return catalog().byId.get(id);
}

export function listPacks(): LibraryPack[] {
  return catalog().packs;
}

export function getPack(id: string): LibraryPack | undefined {
  return catalog().packs.find((pack) => pack.id === id);
}
