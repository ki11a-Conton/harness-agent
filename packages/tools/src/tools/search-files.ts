import { byteDirectoryOptions, directoryEntryName } from "../directory-entry-name.js";
import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo, isNodeErrorCode } from "@ar/contracts";
import { fuzzyFiles, fuzzyQuery } from "../fuzzy-files.js";
import { isSimilarBasename, similarFiles } from "../similar-files.js";
import { matchNormalizedSearchGlob, normalizePath } from "@ar/security";
import { searchGlob } from "../search-glob.js";

export interface SearchFilesInput {
  pattern: string;
  mode?: "glob" | "similar" | "fuzzy";
  path?: string;
  maxResults?: number;
  excludeGlobs?: string[];
  /** Additional positive globs, combined by union under one search scope and result cap. */
  additionalPatterns?: string[];
  /** Include whether the selected scan finished before its result bound. */
  includeSummary?: boolean;
}

const EXCLUSION_MODE_ERROR = "excludeGlobs requires mode=glob.";

const UNION_MODE_ERROR = "additionalPatterns requires glob mode and 1–7 additional nonempty globs (each pattern up to 256 characters).";
function validUnionMode(input: SearchFilesInput): boolean {
  return input.additionalPatterns === undefined || ((input.mode ?? "glob") === "glob" &&
    typeof input.pattern === "string" && input.pattern.length > 0 && input.pattern.length <= 256 &&
    Array.isArray(input.additionalPatterns) && input.additionalPatterns.length >= 1 && input.additionalPatterns.length <= 7 &&
    input.additionalPatterns.every(p => typeof p === "string" && p.length > 0 && p.length <= 256));
}

function validExclusionMode(input: SearchFilesInput): boolean {
  return input.excludeGlobs === undefined || (input.mode ?? "glob") === "glob";
}

export interface FileSearchSummary {
  /** Optional host hint: position in hits, not execution or a verdict. */
  verificationTargetIndex?: number;
  /** All literal configured paths observed, in configured argument order. */
  verificationTargetIndices?: number[];
  complete: boolean;
  limitReached: boolean;
  unreadableDirectories?: number;
  unrepresentableEntries?: number;
  entriesScanned?: number;
  entryLimitReached?: true;
  /** Matching files filtered out and whole excluded subtrees encountered. */
  excludedFiles?: number;
  excludedDirectories?: number;
}
export type FileSearchOutput = string[] | { summary: FileSearchSummary; hits: string[] };

const UNAVAILABLE_DIRECTORY_CODES = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ESTALE"];

/** Check only the directory segments before the first globstar. A globstar can
 * cross separators or absorb its trailing slash, even inside a segment. */
function directoryFilter(pattern: string): ((relativePath: string) => boolean) | undefined {
  if (!pattern.includes("/")) return;
  const segments = pattern.replace(/^\.\//u, "").split("/");
  const globstar = segments.findIndex(segment => segment.includes("**"));
  if (globstar === 0) return;
  const required = segments.slice(0, globstar === -1 ? -1 : globstar);
  return relativePath => {
    const parts = relativePath.split("/");
    if (globstar === -1 && parts.length > required.length) return false;
    return parts.every((part, i) => i >= required.length || matchNormalizedSearchGlob(required[i]!, part));
  };
}

/**
 * search_files (VS-001). Recursive glob over the workspace subtree.
 * Skips .git, node_modules and other VCS/dependency dirs by default.
 */
export const searchFilesTool: ToolDefinition<SearchFilesInput, FileSearchOutput> = {
  name: "search_files",
  description: "Recursively find files matching a glob pattern (e.g. **/*.ts), capped at maxResults (default 1000). Paths are relative to the session cwd. Use includeSummary=true before claiming completeness or absence: {summary,hits} reports whether enumeration finished. Legacy arrays are bounded positive evidence only. excludeGlobs skips matches before the result limit and returns {summary,hits}; completeness is for the filtered scope. Use additionalPatterns for a deduplicated union of up to eight positive globs, under one result cap and scope. ExcludeGlobs still wins. For a misspelled basename use mode=similar and path=its parent directory. This ranks regular sibling files, examines up to 4096 entries and returns {summary,hits} (default 5). entryLimitReached marks a partial directory scan; limitReached marks omitted candidates.",
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Match a basename at any depth (*.ts) or a path relative to the selected directory (./*.ts for its immediate children)."),
    mode: z.enum(["glob", "similar", "fuzzy"]).optional().describe("Default glob. similar: typo in one basename, path=parent (4096 entries). fuzzy: ordered case-insensitive path fragments across directories, e.g. invoice fee (no globs, 128 UTF-16 units, 8192 entries, maxResults<=50)."),
    path: z.string().optional(),
    additionalPatterns: z.array(z.string().min(1).max(256)).min(1).max(7).optional().describe("Glob mode only. Additional positive patterns combined by OR with pattern; one traversal, deduplicated {summary,hits}, shared maxResults. A partial union cannot establish absence."),
    excludeGlobs: z.array(z.string().min(1).max(256)).min(1).max(8).optional().describe("Glob mode only. Exclude basenames or paths relative to the selected directory before collecting hits, e.g. *.test.ts or **/generated/**. Returns excludedFiles and excludedDirectories in summary."),
    maxResults: z.number().int().positive().max(10_000).optional(),
    includeSummary: z.boolean().optional().describe("Return readable matches with complete, limitReached, and counts for unreadable directories or names that cannot be represented as UTF-8."),
  }).refine(validExclusionMode, { message: EXCLUSION_MODE_ERROR })
    .refine(validUnionMode, { message: UNION_MODE_ERROR }),
  risk: "readonly",
  metadata: {
    name: "search_files",
    version: "1.0.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: true,
  },
  async execute(input: SearchFilesInput, context: ToolExecutionContext): Promise<ToolResult<FileSearchOutput>> {
    if (context.signal.aborted) return { status: "cancelled" };
    if (!validExclusionMode(input)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", EXCLUSION_MODE_ERROR) };
    }
    if (!validUnionMode(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", UNION_MODE_ERROR) };
    try {
      const { readdir } = await import("node:fs/promises");
      const { join, relative, resolve, sep } = await import("node:path");
      const maxResults = input.maxResults ?? 1000;
      const root = resolve(context.cwd, input.path ?? ".");
      if (input.mode === "fuzzy") {
        const query = fuzzyQuery(input.pattern);
        const limit = input.maxResults ?? 5;
        if (!query || limit > 50) {
          return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "Fuzzy search needs letters or digits, no glob wildcards or controls, up to 128 UTF-16 units and at most 50 results.") };
        }
        const output = await fuzzyFiles(context.cwd, root, query, limit, context.signal);
        return { status: "success", output, metadata: { ...output.summary },
          evidence: [{ type: "file", description: "search_files: " + output.hits.length + " fuzzy path(s)", source: input.pattern, timestamp: Date.now() }] };
      }
      if (input.mode === "similar") {
        if (!isSimilarBasename(input.pattern)) {
          return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "Similar search needs one literal basename of up to 512 UTF-16 units. Set path to its parent directory.") };
        }
        const output = await similarFiles(context.cwd, root, input.pattern, input.maxResults ?? 5, context.signal);
        return { status: "success", output, metadata: { ...output.summary },
          evidence: [{ type: "file", description: `search_files: ${output.hits.length} similar filename(s)`, source: input.pattern, timestamp: Date.now() }] };
      }
      const hits: string[] = [];

      // Pattern semantics stay identical to independent calls, but entries
      // are visited once and overlapping positive globs cannot duplicate a hit.
      const patterns = [input.pattern, ...(input.additionalPatterns ?? [])].map(raw => {
        const pattern = normalizePath(raw);
        return { pattern, wantBasename: !pattern.includes("/"),
          dotPrefix: pattern.startsWith("./") ? "./" : "", includeDirectory: directoryFilter(pattern) };
      });
      const exclusions = input.excludeGlobs?.map(searchGlob);
      const detailed = !!input.includeSummary || exclusions !== undefined || input.additionalPatterns !== undefined;
      let excludedDirectories = 0;
      let excludedFiles = 0;
      let unreadableDirectories = 0;
      let unrepresentableEntries = 0;

      async function walk(dir: string): Promise<boolean> {
        context.signal.throwIfAborted();
        if (!detailed && hits.length >= maxResults) return false;
        const entries = await readdir(dir, byteDirectoryOptions).catch((err: unknown) => {
          context.signal.throwIfAborted();
          if (!detailed || dir === root || !UNAVAILABLE_DIRECTORY_CODES.some(code => isNodeErrorCode(err, code))) throw err;
          unreadableDirectories++;
          return [];
        });
        context.signal.throwIfAborted();
        for (const entry of entries) {
          context.signal.throwIfAborted();
          if (!detailed && hits.length >= maxResults) return false;
          const base = directoryEntryName(entry.name);
          if (base === undefined) { unrepresentableEntries++; continue; }
          if (base === ".git" || base === "node_modules" || base === ".DS_Store") continue;
          const abs = join(dir, base);
          const rel = relative(root, abs).split(sep).join("/");
          if (entry.isDirectory()) {
            if (!patterns.some(pattern => pattern.includeDirectory?.(rel) !== false)) continue;
            if (exclusions?.some(glob => glob.excludesTree(rel + "/"))) {
              excludedDirectories++;
              continue;
            }
            const ok = await walk(abs);
            if (!ok) return false;
          } else if (entry.isFile() || entry.isSymbolicLink()) {
            if (patterns.some(({ pattern, wantBasename, dotPrefix }) =>
              matchNormalizedSearchGlob(pattern, wantBasename ? base : dotPrefix + rel))) {
              if (exclusions?.some(glob => glob.matches(rel, base))) {
                excludedFiles++;
                continue;
              }
              if (hits.length >= maxResults) return false;
              hits.push(relative(context.cwd, abs).split(sep).join("/"));
            }
          }
        }
        return true;
      }

      const finished = await walk(root);
      context.signal.throwIfAborted();
      const summary: FileSearchSummary = {
        complete: finished && unreadableDirectories === 0 && unrepresentableEntries === 0,
        limitReached: detailed ? !finished : hits.length >= maxResults,
        ...(exclusions ? { excludedFiles, excludedDirectories } : {}),
        ...(unrepresentableEntries > 0 ? { unrepresentableEntries } : {}),
        ...(unreadableDirectories > 0 ? { unreadableDirectories } : {}),
      };
      return {
        status: "success",
        output: detailed ? { summary, hits } : hits,
        metadata: { ...summary },
        evidence: [{ type: "file", description: `search_files: ${hits.length} match(es) for ${input.pattern}${input.additionalPatterns !== undefined ? " (additionalPatterns union)" : ""}${exclusions ? " (excludeGlobs filter)" : ""}`, source: input.pattern, timestamp: Date.now() }],
      };
    } catch (err) {
      if (context.signal.aborted) return { status: "cancelled" };
      return {
        status: "failed",
        error: errorInfo("PROCESS_ERROR", err instanceof Error ? err.message : String(err)),
      };
    }
  },
};
