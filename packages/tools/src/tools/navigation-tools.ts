import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo } from "@ar/contracts";
import { createGrepScanSummary, createRepoTreeSummary, grepFiles, repoTree, symbolSearch, type GrepScanSummary, type GrepHit, type SymbolHit, type RepoTreeEntry, type RepoTreeSummary } from "../navigate.js";
import { indexedSymbolSearch, isIndexedSourceFile, SYMBOL_INDEX_SKIP_DIRS, type LexicalScanSummary } from "../symbol-index.js";
import { syntaxSymbolSearch } from "../syntax-index.js";
import { GrepContext, type GrepContextLine } from "../grep-context.js";

/**
 * P2-29 navigation tools. Read-only; policy (permission + sandbox path scoping)
 * stays in the orchestrator. These give the agent real navigation so it stops
 * guessing paths via repeated read_file attempts.
 */

export interface GrepFilesToolInput {
  pattern: string;
  path?: string;
  fileGlob?: string | null;
  caseSensitive?: boolean;
  /** Fixed-string search, useful for source text containing regex syntax. */
  literal?: boolean;
  maxResults?: number;
  maxResultsPerFile?: number;
  outputMode?: "content" | "files";
  /** Include scan completeness in the model-visible output rather than only metadata. */
  includeSummary?: boolean;
  contextLines?: number;
}

type GrepSearchOutput = GrepHit[] | { summary: GrepScanSummary; files: string[] } | { summary: GrepScanSummary; hits: GrepHit[]; context?: GrepContextLine[] };

export const grepSearchTool: ToolDefinition<GrepFilesToolInput, GrepSearchOutput> = {
  name: "grep_search",
  description:
    "Regex text search in a selected workspace file or directory (skips .git/node_modules/dist/build); literal=true searches source text as a fixed string. Returns {file,line,column,text} hits; long lines return a bounded excerpt with truncated=true. For these hits column is the match start, matchEndColumn its exclusive end, and textStartColumn the start of text (1-based UTF-16 columns in the source line). Set contextLines (1–10) to include deduplicated neighboring source lines in {summary,hits,context}, bounded to 32 KiB. Set outputMode=files for a bounded list of matching paths without snippets: {summary,files}. In this mode maxResults counts distinct files and complete describes file coverage. Set maxResultsPerFile to sample across files within the overall maxResults budget. It returns {summary,hits} and reports files with proven omissions in summary.filesLimitedByPerFileCap. Use includeSummary=true for scan completeness without neighboring lines. Files changed while being read are omitted and counted in summary.changedFiles. Legacy arrays are positive evidence only; omitted files report SCAN_INCOMPLETE. Files above 512KiB require a targeted read or approved exec search.",
  inputSchema: z.object({
    pattern: z.string().min(1).max(8192),
    path: z.string().optional(),
    fileGlob: z.string().nullish().describe("Filter by basename (*.ts at any depth) or by path (src/**/*.ts relative to the selected directory, or to the parent of a selected file). Supports *, ** and ?."),
    caseSensitive: z.boolean().optional(),
    outputMode: z.enum(["content", "files"]).optional().describe("Default content. Use files to list paths only, within 32 KiB. contextLines and maxResultsPerFile apply only to content."),
    literal: z.boolean().optional().describe("Search the exact fixed string rather than regex; use for source text containing regex metacharacters."),
    maxResults: z.number().int().positive().max(5000).optional(),
    maxResultsPerFile: z.number().int().positive().max(5000).optional().describe("Maximum matching lines per file. Use 1 to sample one matching line per file. Always returns a summary with the hits."),
    includeSummary: z.boolean().optional().describe("Set true before claiming no matches: exposes incomplete scans and omitted files in the model-visible {summary,hits}."),
    contextLines: z.number().int().min(1).max(10).optional().describe("Include this many lines on each side of a hit. Returns structured output. summary.contextTruncated signals clipped or omitted neighboring lines."),
  }).refine(input => input.outputMode !== "files" || (input.contextLines === undefined && input.maxResultsPerFile === undefined),
    { message: "contextLines and maxResultsPerFile require outputMode=content." }),
  risk: "readonly",
  metadata: {
    name: "grep_search",
    version: "1.0.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: true,
  },
  async execute(input: GrepFilesToolInput, context: ToolExecutionContext): Promise<ToolResult<GrepSearchOutput>> {
    try {
      const summary = createGrepScanSummary();
      const window = input.contextLines === undefined ? undefined : new GrepContext(input.contextLines);
      const detailed = input.includeSummary || window !== undefined || input.maxResultsPerFile !== undefined;
      const search = {
        pattern: input.pattern,
        root: context.cwd,
        relPath: input.path ?? ".",
        caseSensitive: input.caseSensitive ?? false,
        literal: input.literal ?? false,
        fileGlob: input.fileGlob ?? null,
        maxHits: input.maxResults ?? 200,
        ...(input.maxResultsPerFile !== undefined ? { maxHitsPerFile: input.maxResultsPerFile } : {}),
        signal: context.signal,
        summary,
        ...(window !== undefined ? { context: window } : {}),
      };
      if (input.outputMode === "files") {
        const files = await grepFiles({ ...search, outputMode: "files" });
        return { status: "success", output: { summary, files }, metadata: { ...summary },
          evidence: [{ type: "file", description: "grep_search: " + files.length + " matching file(s)", source: input.pattern, timestamp: Date.now() }] };
      }
      const hits = await grepFiles(search);
      // The legacy array cannot carry model-visible completeness diagnostics.
      // Do not let omitted files turn into a false negative assertion.
      if (!detailed && (summary.skippedOversizedFiles > 0 || summary.unreadableFiles > 0 || summary.changedFiles || summary.unreadableDirectories > 0 || summary.unrepresentableEntries || summary.unavailableScope)) {
        return { status: "failed", output: hits, metadata: { ...summary }, error: errorInfo("PROCESS_ERROR",
          `SCAN_INCOMPLETE: search skipped ${summary.skippedOversizedFiles} oversized file(s), ${summary.unreadableFiles} unreadable file(s), ${summary.unreadableDirectories} unreadable directory(s)${summary.unrepresentableEntries ? `, ${summary.unrepresentableEntries} name(s) outside UTF-8` : ""}${summary.changedFiles ? `, ${summary.changedFiles} file(s) changed during the scan` : ""}${summary.unavailableScope ? "; selected scope is unavailable" : ""}. Returned hits are positive evidence only; use includeSummary=true, a targeted paged read_file, or an approved exec before claiming absence.`,
          { retryable: false, safeToRetry: false }) };
      }
      return {
        status: "success",
        output: detailed ? { summary, hits, ...(window !== undefined ? { context: window.lines } : {}) } : hits,
        metadata: { ...summary },
        evidence: [{ type: "file", description: `grep_search: ${hits.length} hit(s) for ${input.pattern}`, source: input.pattern, timestamp: Date.now() }],
      };
    } catch (err) {
      if (context.signal.aborted) return { status: "cancelled" };
      const invalidRegex =
        err instanceof Error && /Invalid regular expression|Invalid regex flag/i.test(err.message);
      return {
        status: "failed",
        error: errorInfo(
          invalidRegex ? "TOOL_SCHEMA_ERROR" : "PROCESS_ERROR",
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
  },
};

export interface RepoTreeToolInput {
  path?: string;
  depth?: number;
  depthBase?: "workspace" | "scope";
  maxEntries?: number;
  includeSummary?: boolean;
}

export type RepoTreeOutput = RepoTreeEntry[] | { summary: RepoTreeSummary; entries: RepoTreeEntry[] };

export const repoTreeTool: ToolDefinition<RepoTreeToolInput, RepoTreeOutput> = {
  name: "repo_tree",
  description:
    "Return the nested file/dir tree of a workspace directory (skips .git/node_modules/dist/build). Bounded by depth (default 6, workspace-relative) and maxEntries (default 500). Use includeSummary=true before claiming completeness: {summary,entries} reports entry/depth bounds and unreadable/unavailable scopes. Legacy arrays are positive orientation evidence only; unavailable or unreadable scopes report SCAN_INCOMPLETE.",
  inputSchema: z.object({
    path: z.string().optional(),
    depth: z.number().int().min(0).max(12).optional(),
    depthBase: z.enum(["workspace", "scope"]).optional().describe("With scope, count depth from the selected directory and return only its descendants. Entry paths and depth fields remain relative to the workspace."),
    maxEntries: z.number().int().positive().max(5000).optional(),
    includeSummary: z.boolean().optional().describe("Expose scan completeness and entry/depth limits with the tree entries."),
  }),
  risk: "readonly",
  metadata: {
    name: "repo_tree",
    version: "1.0.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: true,
  },
  async execute(input: RepoTreeToolInput, context: ToolExecutionContext): Promise<ToolResult<RepoTreeOutput>> {
    try {
      const summary = createRepoTreeSummary();
      const tree = await repoTree({
        root: context.cwd,
        relPath: input.path ?? ".",
        depth: input.depth ?? 6,
        depthBase: input.depthBase,
        maxEntries: input.maxEntries ?? 500,
        signal: context.signal,
        summary,
      });
      context.signal.throwIfAborted();
      if (!input.includeSummary && (summary.unavailableScope || summary.unreadableDirectories > 0 || summary.unrepresentableEntries)) {
        const reasons: string[] = [];
        if (summary.unavailableScope) reasons.push("selected scope is unavailable or is not a directory");
        if (summary.unreadableDirectories) reasons.push(String(summary.unreadableDirectories) + " directory(s) could not be read");
        if (summary.unrepresentableEntries) reasons.push(String(summary.unrepresentableEntries) + " name(s) outside UTF-8");
        return { status: "failed", output: tree, metadata: { ...summary }, error: errorInfo("PROCESS_ERROR",
          `SCAN_INCOMPLETE: ${reasons.join(", ")}. Returned entries are positive evidence only; select an available directory or use includeSummary=true before claiming absence.`,
          { retryable: false, safeToRetry: false }) };
      }
      return {
        status: "success",
        output: input.includeSummary ? { summary, entries: tree } : tree,
        metadata: { ...summary },
        evidence: [{ type: "file", description: `repo_tree: ${tree.length} entry(ies)`, source: input.path ?? ".", timestamp: Date.now() }],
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

export interface SymbolSearchToolInput {
  symbol: string;
  path?: string;
  maxResults?: number;
  mode?: "lexical" | "syntax";
}

export interface SymbolSearchToolOutput {
  fallback: boolean;
  indexer: string;
  hits: SymbolHit[];
  filesIndexed?: number;
  complete?: boolean;
  lexicalSummary?: LexicalScanSummary;
  scanSummary?: GrepScanSummary;
  supplementalSearch?: string;
  supplementalSummary?: GrepScanSummary;
  supplementalWarning?: string;
  limitReached?: boolean;
  limitReason?: string;
  limitMessage?: string;
}

// A result-count limit alone still allows thousands of very long snippets to
// fill a model context. Keep complete JSON objects and report any omission.
const MAX_SYMBOL_OUTPUT_BYTES = 64 * 1024;
function boundSymbolOutput<T extends { hits: unknown[] }>(output: T, maxResults: number): T & {
  limitReached?: boolean; limitReason?: string; limitMessage?: string;
} {
  const hits: unknown[] = [];
  const limited = { ...output, hits, ...("complete" in output ? { complete: false } : {}), limitReached: true, limitReason: "output_bytes",
    limitMessage: "Results may be incomplete; narrow the path or use read_file for a specific line." };
  let size = Buffer.byteLength(JSON.stringify(limited), "utf8");
  for (const hit of output.hits) {
    const next = Buffer.byteLength(JSON.stringify(hit), "utf8") + (hits.length ? 1 : 0);
    if (size + next > MAX_SYMBOL_OUTPUT_BYTES) return limited as T & typeof limited;
    hits.push(hit); size += next;
  }
  if (hits.length >= maxResults && !("complete" in output && output.complete === true)) {
    return { ...limited, limitReason: "max_results" } as T & typeof limited;
  }
  return { ...output, hits } as T;
}

export const symbolSearchTool: ToolDefinition<
  SymbolSearchToolInput,
  SymbolSearchToolOutput
> = {
  name: "symbol_search",
  description:
    "Find symbols by name in the selected file/directory. mode:syntax uses bounded Tree-sitter AST tags for TS/JS, Python, Rust and Go with source hashes, ignoring comments/strings; references are candidates, not LSP resolution. Default lexical mode combines the TS/JS index with heuristic fallback for other files. Long lines are excerpts (truncated=true); files above 24 MiB are skipped and lines above 1M characters are searched approximately in chunks. complete=false, limitReached, supplementalSearch=incomplete/skipped_limit, or scanSummary.complete=false signal incomplete results; narrow the path, read a specific file, or use an approved command. Heuristic results are not semantic resolution.",
  inputSchema: z.object({
    symbol: z.string().min(1),
    path: z.string().optional(),
    maxResults: z.number().int().positive().max(5000).optional(),
    mode: z.enum(["lexical", "syntax"]).optional(),
  }),
  risk: "readonly",
  metadata: {
    name: "symbol_search",
    version: "1.0.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: true,
  },
  async execute(
    input: SymbolSearchToolInput,
    context: ToolExecutionContext,
  ): Promise<ToolResult<SymbolSearchToolOutput>> {
    try {
      context.signal.throwIfAborted();
      // P7-4 (EXPERIMENT): prefer matching TS/JS hits. Unrelated indexed files
      // must not mask other languages' existing heuristic fallback.
      if (input.mode === "syntax") {
        const result = await syntaxSymbolSearch({ root: context.cwd,
          path: input.path, symbol: input.symbol, maxResults: input.maxResults, signal: context.signal });
        return { status: "success", output: boundSymbolOutput(result, input.maxResults ?? 200) };
      }
      const indexed = await indexedSymbolSearch({
        symbol: input.symbol,
        root: context.cwd,
        relPath: input.path ?? ".",
        maxHits: input.maxResults ?? 200,
        signal: context.signal,
      });
      context.signal.throwIfAborted();
      const traversalLimited = indexed.lexicalSummary.fileLimitReached || indexed.lexicalSummary.entryLimitReached || indexed.lexicalSummary.depthLimitReached;
      if (indexed.hits.length > 0) {
        const maxResults = input.maxResults ?? 200;
        const { hasUnindexedFiles, ...primary } = indexed;
        let output: typeof primary & { supplementalSearch?: string; supplementalWarning?: string; supplementalSummary?: GrepScanSummary } = primary;
        if (traversalLimited) {
          output = { ...primary, supplementalSearch: "skipped_limit" };
        } else if (hasUnindexedFiles) {
          if (boundSymbolOutput(primary, maxResults).limitReached) {
            output = { ...primary, supplementalSearch: "skipped_limit" };
          } else {
            try {
              const summary = createGrepScanSummary();
              const extra = await symbolSearch({ symbol: input.symbol, root: context.cwd,
                relPath: input.path ?? ".", maxHits: maxResults - primary.hits.length,
                signal: context.signal, excludeFile: isIndexedSourceFile, ignoredDirectories: SYMBOL_INDEX_SKIP_DIRS, summary });
              output = { ...primary, hits: [...primary.hits, ...extra.hits], complete: primary.complete && summary.complete,
                supplementalSearch: summary.complete ? "regex-symbol-fallback" : "incomplete", supplementalSummary: summary };
            } catch (err) {
              context.signal.throwIfAborted();
              output = { ...primary, complete: false, supplementalSearch: "incomplete", supplementalWarning:
                `Supplemental search failed: ${err instanceof Error ? err.message.slice(0, 512) : String(err).slice(0, 512)}` };
            }
          }
        }
        const bounded = boundSymbolOutput(output, maxResults);
        return {
          status: "success",
          output: bounded,
          evidence: [
            {
              type: "file",
              description: `symbol_search: ${bounded.hits.length} symbol(s) for ${input.symbol} (${indexed.filesIndexed} files indexed)`,
              source: input.symbol,
              timestamp: Date.now(),
            },
          ],
        };
      }
      if (traversalLimited) {
        const { hasUnindexedFiles: _hasUnindexedFiles, ...partial } = indexed;
        return { status: "success", output: boundSymbolOutput({ ...partial, supplementalSearch: "skipped_limit" }, input.maxResults ?? 200) };
      }
      const summary = createGrepScanSummary();
      const res = await symbolSearch({
        symbol: input.symbol,
        root: context.cwd,
        relPath: input.path ?? ".",
        maxHits: input.maxResults ?? 200,
        signal: context.signal,
        summary,
      });
      return {
        status: "success",
        output: boundSymbolOutput({ ...res, scanSummary: summary, complete: indexed.complete && summary.complete,
          lexicalSummary: indexed.lexicalSummary }, input.maxResults ?? 200),
        evidence: [{ type: "file", description: `symbol_search: ${res.hits.length} symbol(s) for ${input.symbol}`, source: input.symbol, timestamp: Date.now() }],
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
