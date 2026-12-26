import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo } from "@ar/contracts";
import { resolve } from "node:path";
import { DEFAULT_MAX_FILES, RepositoryMapCache, type RepositoryMap } from "../repo-map.js";
import { focusPackage, validPackageName, type PackageFocusOutput } from "../package-focus.js";
import { buildRelevantCodeMap, type RelevantCodeMap } from "../relevant-code-map.js";

/**
 * P2-30 repo_map tool. Read-only; policy (permission + sandbox path scoping)
 * stays in the orchestrator. Returns the ephemeral repository map (file tree,
 * package map, entrypoints, test-command hints, languages) so the agent stops
 * re-scanning the workspace each turn.
 */

export interface RepoMapToolInput {
  refresh?: boolean;
  maxFiles?: number;
  query?: string;
  /** Restrict ONLY the query-related code map to a workspace-relative path. */
  queryPath?: string;
  maxCodeTokens?: number;
  /** Explicit false omits the global overview and does not touch its cache. */
  includeOverview?: boolean;
  /** Project the existing package graph around one exact observed package name. */
  packageName?: string;
}

export type RepoMapOutput = RepositoryMap | { overviewOmitted: true; relevantCode: RelevantCodeMap } | PackageFocusOutput;

const QUERY_ONLY_ERROR = "includeOverview=false requires query and cannot be combined with maxFiles or refresh.";
function validQueryOnly(input: RepoMapToolInput): boolean {
  return input.includeOverview !== false || (typeof input.query === "string" && input.query.trim().length > 0 &&
    input.query.length <= 512 && input.maxFiles === undefined && input.refresh === undefined);
}

const PACKAGE_FOCUS_ERROR = "packageName requires an exact nonempty name and cannot be combined with query, queryPath, maxCodeTokens or includeOverview.";
function validPackageFocus(input: RepoMapToolInput): boolean {
  return input.packageName === undefined || (validPackageName(input.packageName)
    && input.query === undefined && input.queryPath === undefined && input.maxCodeTokens === undefined
    && input.includeOverview === undefined);
}

const repoMapSchema = z.object({
  refresh: z.boolean().optional(),
  maxFiles: z.number().int().positive().max(500_000).optional(),
  query: z.string().trim().min(1).max(512).optional(),
  queryPath: z.string().min(1).max(2048).optional(),
  maxCodeTokens: z.number().int().min(128).max(4000).optional(),
  includeOverview: z.boolean().optional().describe("Default true. false requires query, forbids maxFiles and refresh, and returns only {overviewOmitted:true,relevantCode} without a global overview scan."),
  packageName: z.string().min(1).max(256).optional().describe("Exact observed package name. Return a bounded package focus with direct dependent manifest candidates instead of the global inventory. Not exhaustive; no transitive/semantic dependency claim. May use refresh/maxFiles, not query or includeOverview."),
}).refine(validQueryOnly, { message: QUERY_ONLY_ERROR }).refine(validPackageFocus, { message: PACKAGE_FOCUS_ERROR });

/** A resolver created once by `makeRepoMapResolver` (plan.md P0-6: never a
 *  fresh per-execute resolver — the cache would be rebuilt on every call). */
export interface RepoMapResolver {
  cache: RepositoryMapCache | null;
  resolve(input: RepoMapToolInput, cwd: string): Promise<RepositoryMap>;
}

/**
 * Keeps bounded process-local caches by workspace and file budget. The cache
 * getter exposes the most recently requested entry for lifecycle diagnostics.
 */
export function makeRepoMapResolver(): RepoMapResolver {
  const caches = new Map<string, RepositoryMapCache>();
  const maxEntries = 8;
  let cache: RepositoryMapCache | null = null;
  return {
    get cache() {
      return cache;
    },
    async resolve(input: RepoMapToolInput, cwd: string): Promise<RepositoryMap> {
      const root = resolve(cwd);
      const maxFiles = input.maxFiles ?? DEFAULT_MAX_FILES;
      const key = JSON.stringify([root, maxFiles]);
      cache = caches.get(key) ?? new RepositoryMapCache({ root, maxFiles });
      // Map insertion order records actual use, including warm hits.
      caches.delete(key);
      caches.set(key, cache);
      if (caches.size > maxEntries) caches.delete(caches.keys().next().value!);
      if (input.refresh) cache.invalidate();
      return cache.get();
    },
  };
}

/**
 * Factory (plan.md P0-5/§1994): bind an injected resolver so the cache
 * survives across calls/turns. The resolver default keeps a single shared
 * instance per created tool, so the default and the factory both avoid the
 * pre-P0-6 per-execute rebuild.
 */
export function createRepoMapTool(
  resolver: RepoMapResolver = makeRepoMapResolver(),
): ToolDefinition<RepoMapToolInput, RepoMapOutput> {
  return {
    name: "repo_map",
    description:
      "Return the cached repository overview. query additionally produces a task-related Tree-sitter symbol/reference graph for TS/JS, Python, Rust and Go; maxCodeTokens bounds that additional section (default 1600). Check relevantCode.complete and truncated for omitted files, definitions or edges. A truncated symbol text is a partial line. Put exact symbol names in backticks to prioritize their declarations and references. queryPath restricts the code map to a known workspace file/subdirectory, useful when a broad scan exhausts its file budget; if included, the overview remains global, bounded separately by maxFiles. Use queryPath together with query. includeOverview=false returns only the bounded relevantCode section without scanning or reading the global overview; omit maxFiles and refresh. packageName returns only bounded package focus from the observed overview graph, including target and directly dependent package hints; package absence and dependency completeness remain unknown. References are candidates, not semantic resolution. refresh:true rebuilds the overview.",
    inputSchema: repoMapSchema,
    risk: "readonly",
    metadata: {
      name: "repo_map",
      version: "1.1.0",
      sideEffect: false,
      network: false,
      filesystem: true,
      process: false,
      interactive: false,
      retry: "safe",
      concurrencySafe: false, // builds can be expensive; orchestrator serializes
    },
    async execute(input: RepoMapToolInput, context: ToolExecutionContext): Promise<ToolResult<RepoMapOutput>> {
      try {
        if (input.queryPath !== undefined && input.query === undefined) {
          return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "queryPath requires query; it scopes only the additional code map") };
        }
        if (!validQueryOnly(input)) {
          return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", QUERY_ONLY_ERROR) };
        }
        if (!validPackageFocus(input)) {
          return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", PACKAGE_FOCUS_ERROR) };
        }
        if (input.packageName !== undefined) {
          context.signal?.throwIfAborted();
          const map = await resolver.resolve(input, context.cwd);
          context.signal?.throwIfAborted();
          return { status: "success", output: focusPackage(map, input.packageName),
            evidence: [{ type: "file", description: "repo_map: observed direct package dependency candidates",
              source: context.cwd, timestamp: Date.now() }] };
        }
        // A scoped code query needs no package/whole-tree inventory. In this
        // mode the existing global resolver is deliberately never consulted,
        // including on a warm or dirty cache.
        if (input.includeOverview === false) {
          context.signal?.throwIfAborted();
          const relevantCode = await buildRelevantCodeMap({ root: context.cwd, query: input.query!,
            path: input.queryPath, maxTokens: input.maxCodeTokens, signal: context.signal });
          context.signal?.throwIfAborted();
          return {
            status: "success", output: { overviewOmitted: true, relevantCode },
            evidence: [{ type: "file", description: "repo_map: query-only candidate code graph",
              source: input.queryPath ?? ".", timestamp: Date.now() }],
          };
        }
        const map = await resolver.resolve(input, context.cwd);
        const relevantCode = input.query === undefined ? undefined : await buildRelevantCodeMap({
          root: context.cwd, query: input.query, path: input.queryPath, maxTokens: input.maxCodeTokens, signal: context.signal,
        });
        return {
          status: "success",
          output: relevantCode === undefined ? map : { ...map, relevantCode },
          evidence: [{ type: "file", description: `repo_map: ${map.fileCount} file(s), ${map.packages.length} package(s)`, source: map.root, timestamp: Date.now() }],
        };
      } catch (err) {
        if ((input.includeOverview === false || input.packageName !== undefined) && context.signal?.aborted) return { status: "cancelled" };
        return {
          status: "failed",
          error: errorInfo("PROCESS_ERROR", err instanceof Error ? err.message : String(err)),
        };
      }
    },
  };
}

/** Backward-compatible default instance (shared per-instance resolver). */
export const repoMapTool = createRepoMapTool();
