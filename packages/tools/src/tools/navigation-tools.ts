import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo } from "@ar/contracts";
import { createGrepScanSummary, createRepoTreeSummary, grepFiles, repoTree, symbolSearch, type GrepScanSummary, type GrepCountOutput, type GrepHit, type SymbolHit, type RepoTreeEntry, type RepoTreeSummary } from "../navigate.js";
import { indexedSymbolSearch, isIndexedSourceFile, SYMBOL_INDEX_SKIP_DIRS, type LexicalScanSummary } from "../symbol-index.js";
import type { LineRange } from "../read-ranges.js";
import { syntaxFileOutline, syntaxSymbolSearch, type SyntaxOutlineOptions, type SyntaxTag } from "../syntax-index.js";
import { needsReadGuard } from "../secondary-read.js";
import { definitionReader } from "../definition-source.js";
import { resolveLocalJsDefinition, type LocalJsDefinitionResult } from "../local-js-definition.js";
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
  excludeGlobs?: string[];
  fileContains?: string;
  caseSensitive?: boolean;
  /** Fixed-string search, useful for source text containing regex syntax. */
  literal?: boolean;
  maxResults?: number;
  maxResultsPerFile?: number;
  outputMode?: "content" | "files" | "count";
  /** Include scan completeness in the model-visible output rather than only metadata. */
  includeSummary?: boolean;
  contextLines?: number;
  /** Explicit directional context; omitted side contributes zero lines. */
  contextBefore?: number;
  contextAfter?: number;
}

type GrepSearchOutput = GrepHit[] | GrepCountOutput | { summary: GrepScanSummary; files: string[] } | { summary: GrepScanSummary; hits: GrepHit[]; context?: GrepContextLine[] };

const GREP_DIRECTION_ERROR = "contextBefore/contextAfter require outputMode=content, 0–10 lines each (at least one nonzero), and cannot be combined with contextLines.";
function validDirectionalContext(input: GrepFilesToolInput): boolean {
  if (input.contextBefore === undefined && input.contextAfter === undefined) return true;
  const before = input.contextBefore === undefined ? 0 : input.contextBefore;
  const after = input.contextAfter === undefined ? 0 : input.contextAfter;
  return (input.outputMode ?? "content") === "content" && input.contextLines === undefined &&
    Number.isInteger(before) && before >= 0 && before <= 10 &&
    Number.isInteger(after) && after >= 0 && after <= 10 && before + after > 0;
}

export const grepSearchTool: ToolDefinition<GrepFilesToolInput, GrepSearchOutput> = {
  name: "grep_search",
  description:
    "Search workspace text. Skips .git/node_modules/dist/build. Hits: {file,line,column,text}. Clipped: truncated, textStartColumn, exclusive matchEndColumn (1-based UTF-16). Content returns {summary,hits} with includeSummary=true, contextLines or directional contextBefore/contextAfter, maxResultsPerFile, fileContains or excludeGlobs. Otherwise arrays prove hits only. Check SCAN_INCOMPLETE, changedFiles and filesLimitedByPerFileCap. Over 512 KiB use targeted reads or approved exec.",
  inputSchema: z.object({
    pattern: z.string().min(1).max(8192),
    path: z.string().optional(),
    fileGlob: z.string().nullish().describe("Basename or path relative to selected directory or file's parent. Supports *, ** and ?."),
    excludeGlobs: z.array(z.string().min(1).max(256)).min(1).max(8).optional().describe("Skip any matching file before reads, e.g. *.test.ts or **/generated/**. Same rules as fileGlob. Coverage excludes these paths. See excludedFiles and excludedDirectories."),
    fileContains: z.string().min(1).max(256).optional().describe("Require literal anywhere in file using caseSensitive. Only pattern counts."),
    caseSensitive: z.boolean().optional(),
    outputMode: z.enum(["content", "files", "count"]).optional().describe("Default content. files: {summary,files}. count: {summary,counts} ranks {file,matchingLines} past maxResults. Both cap at maxResults files/32 KiB, no contextLines or maxResultsPerFile. Totals are lower bounds unless scanComplete. Check complete for omitted rows."),
    literal: z.boolean().optional().describe("Fixed string instead of regex."),
    maxResults: z.number().int().positive().max(5000).optional(),
    maxResultsPerFile: z.number().int().positive().max(5000).optional().describe("Matching lines per file. Set 1 to sample across files."),
    includeSummary: z.boolean().optional().describe("Check coverage before claiming absence."),
    contextLines: z.number().int().min(1).max(10).optional().describe("Deduplicated lines each side (32 KiB total). Check summary.contextTruncated."),
    contextBefore: z.number().int().min(0).max(10).optional().describe("Only this many preceding lines; the other side defaults to zero. Mutually exclusive with contextLines; content mode only."),
    contextAfter: z.number().int().min(0).max(10).optional().describe("Only this many following lines; the other side defaults to zero. Mutually exclusive with contextLines; content mode only."),
  }).refine(input => (input.outputMode ?? "content") === "content" || (input.contextLines === undefined && input.maxResultsPerFile === undefined),
    { message: "contextLines and maxResultsPerFile require outputMode=content." })
    .refine(validDirectionalContext, {message: GREP_DIRECTION_ERROR}),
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
      context.signal?.throwIfAborted();
      if (!validDirectionalContext(input)) return {status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", GREP_DIRECTION_ERROR)};
      const summary = createGrepScanSummary();
      const directional = input.contextBefore !== undefined || input.contextAfter !== undefined;
      const window = directional
        ? new GrepContext(input.contextBefore ?? 0, input.maxResultsPerFile !== undefined, input.contextAfter ?? 0)
        : input.contextLines === undefined ? undefined : new GrepContext(input.contextLines, input.maxResultsPerFile !== undefined);
      const filterNote = (input.fileContains === undefined ? "" : " (fileContains filter)") +
        (input.excludeGlobs === undefined ? "" : " (excludeGlobs filter)");
      const detailed = input.includeSummary || window !== undefined || input.maxResultsPerFile !== undefined ||
        input.fileContains !== undefined || input.excludeGlobs !== undefined;
      const search = {
        pattern: input.pattern,
        root: context.cwd,
        relPath: input.path ?? ".",
        caseSensitive: input.caseSensitive ?? false,
        literal: input.literal ?? false,
        fileGlob: input.fileGlob ?? null,
        excludeGlobs: input.excludeGlobs,
        fileContains: input.fileContains,
        maxHits: input.maxResults ?? 200,
        ...(input.maxResultsPerFile !== undefined ? { maxHitsPerFile: input.maxResultsPerFile } : {}),
        signal: context.signal,
        summary,
        ...(window !== undefined ? { context: window } : {}),
      };
      if (input.outputMode === "count") {
        const output = await grepFiles({ ...search, outputMode: "count" });
        const { matchingLines, matchingFiles } = output.summary;
        return { status: "success", output, metadata: { ...output.summary },
          evidence: [{ type: "file", description: "grep_search: observed " + matchingLines + " matching line(s) in " + matchingFiles + " file(s)" + filterNote, source: input.pattern, timestamp: Date.now() }] };
      }
      if (input.outputMode === "files") {
        const files = await grepFiles({ ...search, outputMode: "files" });
        return { status: "success", output: { summary, files }, metadata: { ...summary },
          evidence: [{ type: "file", description: "grep_search: " + files.length + " matching file(s)" + filterNote, source: input.pattern, timestamp: Date.now() }] };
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
        evidence: [{ type: "file", description: `grep_search: ${hits.length} hit(s) for ${input.pattern}${filterNote}`, source: input.pattern, timestamp: Date.now() }],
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
  traversal?: "depth-first" | "breadth-first";
  entryType?: "directories";
  maxEntries?: number;
  includeSummary?: boolean;
}

export type RepoTreeOutput = RepoTreeEntry[] | { summary: RepoTreeSummary; entries: RepoTreeEntry[] };

export const repoTreeTool: ToolDefinition<RepoTreeToolInput, RepoTreeOutput> = {
  name: "repo_tree",
  description:
    "Return the nested file/dir tree of a workspace directory (skips .git/node_modules/dist/build). Bounded by depth (default 6, workspace-relative) and maxEntries (default 500). traversal=breadth-first prioritizes shallow entries across sibling subtrees before maxEntries and always returns a summary; default depth-first is unchanged. entryType=directories reserves results for directories only, with an 8192 examined-entry work limit and a directory-only summary. Use includeSummary=true before claiming completeness: {summary,entries} reports entry/depth bounds and unreadable/unavailable scopes. Legacy arrays are positive orientation evidence only; unavailable or unreadable scopes report SCAN_INCOMPLETE.",
  inputSchema: z.object({
    path: z.string().optional(),
    depth: z.number().int().min(0).max(12).optional(),
    depthBase: z.enum(["workspace", "scope"]).optional().describe("With scope, count depth from the selected directory and return only its descendants. Entry paths and depth fields remain relative to the workspace."),
    maxEntries: z.number().int().positive().max(5000).optional(),
    traversal: z.enum(["depth-first", "breadth-first"]).optional().describe("Breadth-first spends the same entry budget on shallow siblings before deeper descendants; output paths remain sorted."),
    entryType: z.literal("directories").optional().describe("Directory orientation only. Files do not consume maxEntries; all examined entries count toward an 8192 total scan cap. Completeness refers only to this projection."),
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
      if (input.entryType !== undefined && input.entryType !== "directories")
        return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "entryType must be directories.") };
      const summary = createRepoTreeSummary();
      const detailed = input.includeSummary || input.traversal === "breadth-first" || input.entryType === "directories";
      const tree = await repoTree({
        root: context.cwd,
        relPath: input.path ?? ".",
        depth: input.depth ?? 6,
        depthBase: input.depthBase,
        traversal: input.traversal,
        entryType: input.entryType,
        maxEntries: input.maxEntries ?? 500,
        signal: context.signal,
        summary,
      });
      context.signal.throwIfAborted();
      if (!detailed && (summary.unavailableScope || summary.unreadableDirectories > 0 || summary.unrepresentableEntries)) {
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
        output: detailed ? { summary, entries: tree } : tree,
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

export interface SymbolSearchToolInput extends SyntaxOutlineOptions {
  symbol?: string;
  path?: string;
  maxResults?: number;
  mode?: "lexical" | "syntax" | "outline";
  role?: SyntaxTag["role"];
  nameMatch?: "exact";
}

interface SymbolLimits {
  limitReached?: boolean;
  limitReason?: string;
  limitMessage?: string;
}

type OutlineOutput = Awaited<ReturnType<typeof syntaxFileOutline>> & SymbolLimits;

export interface SymbolSearchToolOutput extends SymbolLimits {
  fallback: boolean;
  indexer: string;
  hits: Array<SymbolHit & { declarationRange?: LineRange; sha256?: string }>;
  filesIndexed?: number;
  roleFilter?: SyntaxTag["role"];
  nameMatch?: "exact";
  complete?: boolean;
  lexicalSummary?: LexicalScanSummary;
  scanSummary?: GrepScanSummary;
  supplementalSearch?: string;
  supplementalSummary?: GrepScanSummary;
  supplementalWarning?: string;
}

// A result-count limit alone still allows thousands of very long snippets to
// fill a model context. Keep complete JSON objects and report any omission.
const MAX_SYMBOL_OUTPUT_BYTES = 64 * 1024;
function boundSymbolOutput<T extends { hits: unknown[] }>(
  output: T, maxResults: number, source: "prelimited" | "all" = "prelimited",
): T & SymbolLimits {
  const hits: unknown[] = [];
  const limited = { ...output, hits, ...("complete" in output ? { complete: false } : {}), limitReached: true, limitReason: "output_bytes",
    limitMessage: "Results may be incomplete; narrow the path or use read_file for a specific line." };
  let size = Buffer.byteLength(JSON.stringify(limited), "utf8");
  for (const hit of output.hits) {
    if (hits.length === maxResults) return { ...limited, limitReason: "max_results" } as T & typeof limited;
    const next = Buffer.byteLength(JSON.stringify(hit), "utf8") + (hits.length ? 1 : 0);
    if (size + next > MAX_SYMBOL_OUTPUT_BYTES) return limited as T & typeof limited;
    hits.push(hit); size += next;
  }
  // A prelimited search can hide further hits. With all observed tags in hand
  // we report a display limit only upon seeing the first omitted record above.
  if (source === "prelimited" && hits.length >= maxResults && !("complete" in output && output.complete === true)) {
    return { ...limited, limitReason: "max_results" } as T & typeof limited;
  }
  return { ...output, hits } as T;
}

const outlineOptionError = "outlineScope and outlineQuery require mode=outline. Use structure and/or a nonblank name fragment up to 128 characters.";
function validOutlineOptions(input: SyntaxOutlineOptions & { mode?: string }): boolean {
  const { outlineScope, outlineQuery } = input;
  if (outlineScope === undefined && outlineQuery === undefined) return true;
  return input.mode === "outline" && (outlineScope === undefined || outlineScope === "structure")
    && (outlineQuery === undefined || (typeof outlineQuery === "string" && outlineQuery.length <= 128 && !!outlineQuery.trim()));
}

const targetError = "Provide symbol except in mode=outline, which requires one file path and no symbol.";
function validSymbolTarget(input: { symbol?: string; mode?: string; path?: string }): boolean {
  return input.mode === "outline"
    ? input.symbol === undefined && typeof input.path === "string" && input.path.trim().length > 0 && input.path.length <= 2048
    : typeof input.symbol === "string" && input.symbol.length > 0;
}

const nameMatchError = "nameMatch=exact requires explicit mode=syntax.";
function validNameMatch(input: { nameMatch?: unknown; mode?: string }): boolean {
  return input.nameMatch === undefined || (input.nameMatch === "exact" && input.mode === "syntax");
}
const syntaxRoles = ["definition", "import", "reference"] as const;
const symbolSearchSchema = z.object({
  symbol: z.string().min(1).optional().describe("Required except for outline. For outline give path and omit symbol."),
  path: z.string().optional(),
  maxResults: z.number().int().positive().max(5000).optional(),
  mode: z.enum(["lexical", "syntax", "outline"]).optional(),
  outlineScope: z.enum(["structure"]).optional().describe("Outline only. Skip function bodies. Try owner.name as read_file scopeSymbol."),
  outlineQuery: z.string().min(1).max(128).optional().describe("Outline only. Literal name substring (NFKC, lowercase) before maxResults."),
  nameMatch: z.enum(["exact"]).optional().describe("Syntax only. Exact raw parser spelling (case-sensitive, no NFKC), before maxResults; not semantic binding. Omit for existing folded matching."),
  role: z.enum(syntaxRoles).optional().describe("Syntax mode only. Select one AST role before maxResults; complete covers roleFilter only. References are same-name candidates."),
});

export const symbolSearchTool: ToolDefinition<
  SymbolSearchToolInput,
  SymbolSearchToolOutput | OutlineOutput
> = {
  name: "symbol_search",
  description:
    "Find symbols in a file/directory. mode:outline lists definitions incl. locals from one file in source order without bodies. mode:syntax uses TS/JS, Python, Rust and Go Tree-sitter tags (512 KiB/file; skips comments/strings). Multiline definitions may include declarationRange for read_file ranges (1-based inclusive). Check sha256 with versioned=true. References are candidates, not LSP. In syntax mode role=definition/import/reference selects only that role before maxResults. nameMatch=exact filters by raw parser identifier spelling (case-sensitive, no NFKC; not semantic binding). Default lexical mode: TS/JS index + heuristics. Long lines are excerpts (truncated=true); skips files over 24 MiB, approximates lines above 1M chars. For complete=false, limitReached, supplementalSearch=incomplete/skipped_limit or scanSummary.complete=false, narrow the path, read the file or use an approved command.",
  inputSchema: symbolSearchSchema.refine(validSymbolTarget, { message: targetError })
    .refine(validOutlineOptions, { message: outlineOptionError })
    .refine(input => input.role === undefined || input.mode === "syntax",
      { message: "role requires explicit mode=syntax." }).refine(validNameMatch, { message: nameMatchError }),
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
  ): Promise<ToolResult<SymbolSearchToolOutput | OutlineOutput>> {
    try {
      context.signal.throwIfAborted();
      if (input.role !== undefined && (input.mode !== "syntax" || !syntaxRoles.includes(input.role))) {
        return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "role requires explicit mode=syntax and a valid AST role.") };
      }
      if (!validNameMatch(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", nameMatchError) };
      if (!validOutlineOptions(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", outlineOptionError) };
      if (input.mode === "outline") {
        if (!validSymbolTarget(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", targetError) };
        const result = await syntaxFileOutline(context.cwd, input.path!, context.signal, input);
        return { status: "success", output: boundSymbolOutput(result, input.maxResults ?? 200, "all") };
      }
      if (!input.symbol) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", targetError) };
      // P7-4 (EXPERIMENT): prefer matching TS/JS hits. Unrelated indexed files
      // must not mask other languages' existing heuristic fallback.
      if (input.mode === "syntax") {
        const result = await syntaxSymbolSearch({ root: context.cwd,
          path: input.path, symbol: input.symbol, role: input.role, nameMatch: input.nameMatch, maxResults: input.maxResults, signal: context.signal });
        const maxResults = input.maxResults ?? 200;
        const output = boundSymbolOutput(result, maxResults);
        if (output.limitReason === "output_bytes" && result.hits.some(hit => hit.declarationRange)) {
          // Drop optional hints before dropping any hits. Never rescan the scope.
          const hits = result.hits.map(({ declarationRange: _, ...hit }) => hit);
          return { status: "success", output: boundSymbolOutput({ ...result, hits }, maxResults) };
        }
        return { status: "success", output };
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

// Keep the legacy schema unchanged unless explicitly selected. An object
// schema (not a top-level union) remains compatible with strict providers.
const definitionSchema = symbolSearchSchema.extend({
  mode: z.enum(["lexical", "syntax", "outline", "definition"]).optional(),
  line: z.number().int().positive().optional().describe("Required for definition: 1-based call-site line."),
  column: z.number().int().positive().optional().describe("Required for definition: 1-based UTF-16 column on the local identifier."),
}).refine(validSymbolTarget, { message: targetError })
  .refine(validOutlineOptions, { message: outlineOptionError })
  .refine(input => input.mode === "definition"
    ? !!input.path && input.path.length <= 1024 && !!input.symbol && input.symbol.length <= 256 && input.line !== undefined &&
      input.column !== undefined && input.maxResults === undefined
    : input.line === undefined && input.column === undefined,
  { message: "Only definition mode takes line and column; provide path, symbol, line and column without maxResults." })
  .refine(input => input.role === undefined || input.mode === "syntax", { message: "role requires explicit mode=syntax." })
  .refine(validNameMatch, { message: nameMatchError });

export const symbolSearchWithDefinition: ToolDefinition<
  z.infer<typeof definitionSchema>, SymbolSearchToolOutput | OutlineOutput | LocalJsDefinitionResult
> & { [needsReadGuard]: true } = {
  ...symbolSearchTool,
  [needsReadGuard]: true,
  description: symbolSearchTool.description +
    " For a named, relative JS/TS import use mode:definition with workspace-relative path, local symbol and 1-based call-site line/column (UTF-16). A unique result is bounded static evidence only, not LSP or edit authority. For ambiguous/unresolved use syntax or grep_search. Always read_file(versioned=true) and check the hash before editing.",
  inputSchema: definitionSchema,
  async execute(input, context) {
    if (input.mode !== "definition") return symbolSearchTool.execute({ ...input, mode: input.mode }, context);
    if (!validOutlineOptions(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", outlineOptionError) };
    if (!input.symbol) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", targetError) };
    if (!validNameMatch(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", nameMatchError) };
    if (input.role !== undefined) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "role requires explicit mode=syntax.") };
    try {
      const output = await resolveLocalJsDefinition({
        path: input.path!, symbol: input.symbol, line: input.line!, column: input.column!,
        signal: context.signal, read: definitionReader(context),
      });
      return { status: "success", output };
    } catch (error) {
      if (context.signal.aborted) return { status: "cancelled" };
      throw error;
    }
  },
};
