import type { Chunk, ChunkPart } from "./chunk.ts";
import { CONTEXT_PRIORITY, MAX_CONTEXT_FILE_CHARS, fileLines, mergeRanges, rangesBlock, type ContextBlock } from "./fileContext.ts";
import { linkedLabel, type LinkedSource } from "./linked.ts";
import { callSiteWindow, traceable } from "./symbols.ts";

// Static context from linked repositories (review.linkedRepositories), for
// passes without tools. Boundary bugs rarely share a symbol: a frontend and
// a backend meet in string literals (error codes, routes, event names, cache
// keys) and in names the change calls but does not declare. So the change's
// added lines give a few terms, each searched in each linked repository, and
// the lines mentioning them become context blocks. Code search is the
// costliest lookup and GitHub rate-limits it hard, so the whole review makes
// at most MAX_LINKED_SEARCHES of them.

export const MAX_LINKED_TERMS = 3;
export const MAX_LINKED_SEARCHES = 6;
const MAX_LINKED_FILES = 2;
const MAX_LINKED_SITES = 3;

// A quoted literal that looks like a contract rather than prose: no spaces,
// 4 to 80 characters, starting like an identifier or a route.
const LITERAL = /(["'`])([A-Za-z_/][\w.:/-]{3,79})\1/g;
// Words a project-wide search would match everywhere.
const GENERIC_LITERALS = new Set(["true", "false", "null", "undefined", "string", "number", "object", "function", "default", "utf-8", "utf8"]);

function addedLines(part: ChunkPart): string[] {
  return part.hunks.flatMap((hunk) =>
    hunk.content
      .split("\n")
      .slice(1)
      .filter((line) => line[0] === "+")
      .map((line) => line.slice(1)),
  );
}

// Contract-looking literals first (SCREAMING_CASE codes, routes), then other
// literals, then names called on added lines that the change does not declare.
export function linkedTerms(parts: ChunkPart[], declared: ReadonlySet<string>): string[] {
  const strong: string[] = [];
  const weak: string[] = [];
  const names: string[] = [];
  for (const part of parts) {
    for (const line of addedLines(part)) {
      // Comments and imports name things, not contracts.
      const code = line.trim();
      if (/^(\/\/|#|\*|\/\*|import\b|from\b)/.test(code)) continue;
      for (const match of code.matchAll(LITERAL)) {
        const literal = match[2]!;
        if (GENERIC_LITERALS.has(literal.toLowerCase()) || literal.startsWith("./") || literal.startsWith("../")) continue;
        (/^[A-Z][A-Z0-9_]{3,}$/.test(literal) || literal.startsWith("/") ? strong : weak).push(literal);
      }
      for (const match of code.matchAll(/\b([A-Za-z_]\w{3,})\s*\(/g)) {
        const name = match[1]!;
        if (!declared.has(name) && traceable(name)) names.push(name);
      }
    }
  }
  return [...new Set([...strong, ...weak, ...names])].slice(0, MAX_LINKED_TERMS);
}

export interface LinkedBlocks {
  // Blocks per chunk, by chunk index, each tagged with what it shows.
  blocks: Map<number, ContextBlock[]>;
  warnings: string[];
}

export async function gatherLinked(input: {
  chunks: Chunk[];
  linked: LinkedSource[];
  declared: ReadonlySet<string>;
  // The forge-call limit gathering shares, so linked reads and searches
  // queue behind the caller tracing's rather than beside it.
  call: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<LinkedBlocks> {
  const { chunks, linked } = input;
  const blocks = new Map<number, ContextBlock[]>();
  const warnings: string[] = [];
  if (!linked.length || !chunks.length) return { blocks, warnings };
  const { call } = input;
  const failed = new Set<string>();

  // Terms per chunk; the searches are shared, so a term two chunks add is
  // searched once and shown to both.
  const termsByChunk = new Map(chunks.map((chunk) => [chunk.index, linkedTerms(chunk.parts, input.declared)]));
  const terms = [...new Set([...termsByChunk.values()].flat())];
  const pairs = terms.flatMap((term) => linked.map((link) => ({ term, link }))).slice(0, MAX_LINKED_SEARCHES);

  const reads = new Map<string, Promise<string[] | null>>();
  const read = (link: LinkedSource, path: string) => {
    const key = JSON.stringify([link.name, path]);
    let pending = reads.get(key);
    if (!pending) {
      pending = call(() => link.source.readFile(path)).then(
        (text) => (text === null || text.length > MAX_CONTEXT_FILE_CHARS ? null : fileLines(text)),
        () => null,
      );
      reads.set(key, pending);
    }
    return pending;
  };

  const found = await Promise.all(
    pairs.map(async ({ term, link }) => {
      let paths: string[];
      try {
        paths = (await call(() => link.source.searchCode(term))).slice(0, MAX_LINKED_FILES);
      } catch (err) {
        failed.add(`${link.name}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
      const results = await Promise.all(
        paths.map(async (path) => {
          const lines = await read(link, path);
          if (!lines) return undefined;
          const sites: number[] = [];
          for (let i = 0; i < lines.length && sites.length < MAX_LINKED_SITES; i++) {
            if (lines[i]!.includes(term)) sites.push(i + 1);
          }
          if (!sites.length) return undefined;
          const ranges = mergeRanges(sites.map((line) => callSiteWindow(lines, line)));
          const block = rangesBlock(
            path,
            `linked repository ${linkedLabel(link)}, mentions "${term}"; read-only evidence, not part of the change`,
            CONTEXT_PRIORITY.linked,
            lines,
            ranges,
          );
          if (!block) return undefined;
          const numbers = ranges.flatMap((r) => Array.from({ length: r.end - r.start + 1 }, (_, i) => r.start + i));
          return { term, block: { ...block, linked: { repo: link.name, path, lines, numbers } } };
        }),
      );
      return results.filter((r): r is NonNullable<typeof r> => !!r);
    }),
  );

  for (const { term, block } of found.flat()) {
    for (const chunk of chunks) {
      if (!termsByChunk.get(chunk.index)!.includes(term)) continue;
      blocks.set(chunk.index, [...(blocks.get(chunk.index) ?? []), block]);
    }
  }
  if (failed.size) warnings.push(`Linked repository search failed, so passes saw less of it: ${[...failed][0]}`);
  return { blocks, warnings };
}
