import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo, isNodeErrorCode } from "@ar/contracts";
import { matchGlob, normalizePath } from "@ar/security";

export interface SearchFilesInput {
  pattern: string;
  path?: string;
  maxResults?: number;
  /** Include whether the selected scan finished before its result bound. */
  includeSummary?: boolean;
}

export interface FileSearchSummary {
  complete: boolean;
  limitReached: boolean;
  unreadableDirectories?: number;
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
    const parts = normalizePath(relativePath).split("/");
    if (globstar === -1 && parts.length > required.length) return false;
    return parts.every((part, i) => i >= required.length || matchGlob(required[i]!, part));
  };
}

/**
 * search_files (VS-001). Recursive glob over the workspace subtree.
 * Skips .git, node_modules and other VCS/dependency dirs by default.
 */
export const searchFilesTool: ToolDefinition<SearchFilesInput, FileSearchOutput> = {
  name: "search_files",
  description: "Recursively find files matching a glob pattern (e.g. **/*.ts), capped at maxResults (default 1000). Paths are relative to the session cwd. Use includeSummary=true before claiming completeness or absence: {summary,hits} reports whether enumeration finished. Legacy arrays are bounded positive evidence only.",
  inputSchema: z.object({
    pattern: z.string().min(1).describe("Match a basename at any depth (*.ts) or a path relative to the selected directory (./*.ts for its immediate children)."),
    path: z.string().optional(),
    maxResults: z.number().int().positive().max(10_000).optional(),
    includeSummary: z.boolean().optional().describe("Return readable matches with complete, limitReached, and an unreadableDirectories count when child directories could not be listed."),
  }),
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
    try {
      const { readdir } = await import("node:fs/promises");
      const { join, relative, resolve, sep } = await import("node:path");
      const maxResults = input.maxResults ?? 1000;
      const root = resolve(context.cwd, input.path ?? ".");
      const hits: string[] = [];

      const pattern = normalizePath(input.pattern);
      const wantBasename = !pattern.includes("/");
      const dotPrefix = pattern.startsWith("./") ? "./" : "";
      const includeDirectory = directoryFilter(pattern);
      let unreadableDirectories = 0;

      async function walk(dir: string): Promise<boolean> {
        context.signal.throwIfAborted();
        if (hits.length >= maxResults) return false;
        const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
          context.signal.throwIfAborted();
          if (!input.includeSummary || dir === root || !UNAVAILABLE_DIRECTORY_CODES.some(code => isNodeErrorCode(err, code))) throw err;
          unreadableDirectories++;
          return [];
        });
        context.signal.throwIfAborted();
        for (const entry of entries) {
          context.signal.throwIfAborted();
          if (hits.length >= maxResults) return false;
          const base = entry.name;
          if (base === ".git" || base === "node_modules" || base === ".DS_Store") continue;
          const abs = join(dir, base);
          const rel = relative(root, abs).split(sep).join("/");
          if (entry.isDirectory()) {
            if (includeDirectory?.(rel) === false) continue;
            const ok = await walk(abs);
            if (!ok) return false;
          } else if (entry.isFile() || entry.isSymbolicLink()) {
            const candidate = wantBasename ? base : dotPrefix + rel;
            if (matchGlob(pattern, candidate)) hits.push(relative(context.cwd, abs).split(sep).join("/"));
          }
        }
        return true;
      }

      const finished = await walk(root);
      context.signal.throwIfAborted();
      const summary: FileSearchSummary = {
        complete: finished && unreadableDirectories === 0,
        limitReached: hits.length >= maxResults,
        ...(unreadableDirectories > 0 ? { unreadableDirectories } : {}),
      };
      return {
        status: "success",
        output: input.includeSummary ? { summary, hits } : hits,
        metadata: { ...summary },
        evidence: [{ type: "file", description: `search_files: ${hits.length} match(es) for ${input.pattern}`, source: input.pattern, timestamp: Date.now() }],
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
