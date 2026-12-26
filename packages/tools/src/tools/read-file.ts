import { z } from "zod";
import { isSimilarBasename } from "../similar-files.js";
import { basename, dirname } from "node:path";
import { errorInfo, isNodeErrorCode } from "@ar/contracts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { fileSha256, FileOperationCancelled, matchesFileSnapshot, throwIfFileCancelled, withFileLock } from "../file-coordination.js";
import { MAX_READ_PAGE_BYTES, readFileChanged, readWindowFromHandle, type ReadWindow, type ScannedReadWindow } from "../read-window.js";
import { MAX_SYMBOL_PATH, validScopeSymbol } from "../read-source.js";
import type { ScopeProblem, ScopeExcerpt, SymbolExcerpts } from "../read-scope.js";
import { readRangesFromHandle, type LineRange, type RangedRead } from "../read-ranges.js";
import { MAX_READ_ANCHOR, readAnchorFromHandle, validReadAnchor, type AmbiguousAnchor, type AnchorExcerpt, readAnchorsFromHandle, validReadAnchors, type AnchorBatchExcerpt } from "../read-anchor.js";
import { resolveSearchScope } from "../navigate.js";
import type { FileHandle } from "node:fs/promises";
import { readTailFromHandle, validTailInput, TAIL_INPUT_ERROR, type TailRead } from "../read-tail.js";

export interface ReadFileInput {
  path: string;
  versioned?: boolean;
  ranges?: LineRange[];
  anchor?: string;
  anchors?: string[];
  scopeLine?: number;
  scopeSymbol?: string;
  scopeSymbols?: string[];
  tailLines?: number;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  scan?: "window";
  compareSha256?: string;
}
export interface VersionedFileOutput { path: string; content: string; sha256: string; bytes: number; unchanged?: boolean }
export interface PagedFileOutput extends ReadWindow { path: string; bytes: number; sha256?: string }
export type WindowedFileOutput = { path: string } & Extract<ScannedReadWindow, { scanComplete: boolean }>;
type ReadFileOutput = string | VersionedFileOutput | PagedFileOutput | WindowedFileOutput | (TailRead & { path: string }) | ((RangedRead | AnchorExcerpt | AnchorBatchExcerpt | ScopeExcerpt | SymbolExcerpts) & { path: string });
/** Full legacy reads retain their shape, but cannot allocate unbounded files. */
export const MAX_FULL_READ_BYTES = 16 * 1024 * 1024;

function tooLarge(): Error {
  return new Error(`READ_FILE_TOO_LARGE: full-file reads are limited to ${MAX_FULL_READ_BYTES} bytes; use offset/limit/maxBytes for bounded pagination (versioned=true still hashes the entire raw file).`);
}

/** The opened file can grow after stat (including from an external editor).
 * Enforce the limit on actual bytes, reading at most one extra byte to detect
 * overflow. Descriptor ownership and cancellation remain with the caller. */
async function readFullFile(handle: FileHandle, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    throwIfFileCancelled(signal);
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_FULL_READ_BYTES + 1 - total));
    let filled = 0;
    // Short native reads must not retain one full chunk allocation per byte.
    while (filled < chunk.length) {
      throwIfFileCancelled(signal);
      const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, null);
      throwIfFileCancelled(signal);
      if (bytesRead === 0) return Buffer.concat([...chunks, chunk.subarray(0, filled)], total);
      filled += bytesRead; total += bytesRead;
      if (total > MAX_FULL_READ_BYTES) throw tooLarge();
    }
    chunks.push(chunk);
  }
}

function directoryHint(path: string): string {
  return `read_file requires a regular file. To inspect this directory, call repo_tree with ${JSON.stringify({ path, depthBase: "scope", depth: 1, maxEntries: 40, includeSummary: true })}.`;
}

/** read_file: filesystem read tool (VS-001). Enforced via orchestrator sandbox. */
export const readFileTool: ToolDefinition<ReadFileInput, ReadFileOutput> = {
  name: "read_file",
  description: "UTF-8 (full ≤16 MiB). versioned=true hashes all bytes. Page via offset/limit/maxBytes. scan=window stops early. "
    + "Oversized first line gives firstLinePreview.text. Or pick one selector with optional versioned/maxBytes. "
    + "tailLines seeks a bounded UTF-8 suffix (no version hash; check tailComplete). Anchors/scopes need searchable files ≤256 KiB, ≤8192 lines.",
  inputSchema: z.object({ path: z.string().min(1), versioned: z.boolean().optional(),
    scopeLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe(
      "Enclosing declaration at line (1-based). Scopes support JS/TS(X), Python, Rust, Go."),
    scopeSymbol: z.string().min(1).max(MAX_SYMBOL_PATH).optional().describe(
      "Unique declaration, e.g. run or Job.run (1–4 parts)."),
    scopeSymbols: z.array(z.string().min(1).max(MAX_SYMBOL_PATH)).min(2).max(8).optional().describe(
      "2–8 distinct scopeSymbol names. scopes follow request order, merged ranges follow source order. All must resolve and fit."),
    anchor: z.string().min(1).max(MAX_READ_ANCHOR).optional().describe(
      "Exact 1–32 lines, LF/CRLF equivalent. Requires versioned=true."),
    anchors: z.array(z.string().min(1).max(MAX_READ_ANCHOR)).min(2).max(8).optional().describe(
      "2–8 disjoint unique exact whole-line anchors, one versioned snapshot and shared maxBytes; only path/versioned/maxBytes accompany anchors. All must resolve."),
    tailLines: z.number().int().positive().max(2000).optional().describe("Final whole lines within maxBytes (default 50 KiB), original separators. No versioned=true or other selectors. tailComplete=false means omitted requested lines; no absolute line numbers."),
    offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().positive().max(2000).optional(),
    maxBytes: z.number().int().positive().max(MAX_READ_PAGE_BYTES).optional(),
    ranges: z.array(z.object({
      startLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      endLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }).refine(range => range.endLine >= range.startLine, "endLine must be at least startLine"))
      .min(1).max(16).optional().describe("1-based inclusive. Merge overlaps in source order, shared byte cap."),
    scan: z.enum(["window"]).optional().describe("No versioned=true or total counts."),
    compareSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe(
      "Only full versioned=true reads. Freshly hash the file. The model view may omit repeated content only if an earlier complete same-turn read is present and passes security checks; changed or unconfirmed content is returned. No selectors; not edit authorization."),
  }).refine(validTailInput, { message: TAIL_INPUT_ERROR }),
  risk: "readonly",
  metadata: {
    name: "read_file",
    version: "1.1.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: true,
  },
  async execute(input, context: ToolExecutionContext): Promise<ToolResult<ReadFileOutput>> {
    if (context.signal.aborted) {
      return { status: "cancelled" };
    }
    if (input.compareSha256 !== undefined && (input.versioned !== true || typeof input.compareSha256 !== "string"
      || !/^[a-fA-F0-9]{64}$/u.test(input.compareSha256)
      || Object.entries(input).some(([key, value]) => value !== undefined && !["path", "versioned", "compareSha256"].includes(key)))) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR",
        "compareSha256 requires a valid hash and a full versioned=true read without selectors.") };
    }
    if (!validTailInput(input)) return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", TAIL_INPUT_ERROR) };
    const { scopeLine, scopeSymbol, scopeSymbols } = input;
    const scopeCount = [scopeLine, scopeSymbol, scopeSymbols].filter(value => value !== undefined).length;
    const scoped = scopeCount > 0;
    if (scoped && (scopeCount !== 1 || (scopeLine !== undefined && (!Number.isSafeInteger(scopeLine) || scopeLine < 1))
      || (scopeSymbol !== undefined && !validScopeSymbol(scopeSymbol))
      || (scopeSymbols !== undefined && (!Array.isArray(scopeSymbols) || scopeSymbols.length < 2 || scopeSymbols.length > 8
        || new Set(scopeSymbols).size !== scopeSymbols.length || !scopeSymbols.every(validScopeSymbol)))
      || input.anchor !== undefined || input.anchors !== undefined || input.ranges !== undefined || input.offset !== undefined
      || input.limit !== undefined || input.scan !== undefined)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR",
        "Use one positive scopeLine, scopeSymbol or scopeSymbols (2–8 distinct names). Each name has 1–4 dot-separated identifiers of up to 80 characters each. Only path, versioned and maxBytes may accompany a scope.") };
    }
    if (input.anchors !== undefined && (!input.versioned || !validReadAnchors(input.anchors)
      || input.anchor !== undefined || input.ranges !== undefined || input.offset !== undefined || input.limit !== undefined || input.scan !== undefined)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR",
        "Use 2–8 distinct exact anchors with versioned=true and optional maxBytes only.") };
    }
    if (input.anchor !== undefined && (!input.versioned || !validReadAnchor(input.anchor)
      || input.ranges !== undefined || input.offset !== undefined || input.limit !== undefined || input.scan !== undefined)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR",
        "Use a nonblank exact anchor (1–32 lines, up to 4096 characters) with versioned=true and optional maxBytes only.") };
    }
    if (input.ranges !== undefined && (input.offset !== undefined || input.limit !== undefined || input.scan !== undefined)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "Use ranges on its own or with versioned and maxBytes. Omit offset, limit and scan.") };
    }
    if (input.scan === "window" && input.versioned) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR", "Use versioned=true without scan=window to hash the whole file.") };
    }
    try {
      const { open } = await import("node:fs/promises");
      const { constants } = await import("node:fs");
      const { resolve } = await import("node:path");
      const target = resolve(context.cwd, input.path);
      return await withFileLock(target, context.signal, async (): Promise<ToolResult<ReadFileOutput>> => {
        // Opening a FIFO must not occupy a worker while waiting for a writer.
        // Inspect the opened object, not a path stat that can race a replacement.
        throwIfFileCancelled(context.signal);
        const searched = input.anchor !== undefined || input.anchors !== undefined || scoped;
        if (searched) {
          const scope = await resolveSearchScope(context.cwd, input.path);
          throwIfFileCancelled(context.signal);
          if (scope?.type !== "file") throw new Error((scoped ? "Scope read" : "Anchor search") + " requires one non-ignored workspace file without symlinks.");
        }
        const noFollow = searched && process.platform !== "win32" ? constants.O_NOFOLLOW : 0;
        const handle = await open(target, constants.O_RDONLY | noFollow | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
        try {
          throwIfFileCancelled(context.signal);
          const stat = await handle.stat({ bigint: true });
          throwIfFileCancelled(context.signal);
          if (!stat.isFile()) throw new Error(stat.isDirectory() ? directoryHint(input.path) : "read_file requires a regular file");
          const paged = input.scan === "window" || input.offset !== undefined || input.limit !== undefined || input.maxBytes !== undefined;
          const expectedBytes = Number(stat.size);
          let output: ReadFileOutput | AmbiguousAnchor | ScopeProblem;
          if (input.tailLines !== undefined) {
            output = { path: target, ...await readTailFromHandle(handle, expectedBytes, context.signal, input.tailLines, input.maxBytes) };
          } else if (scoped) {
            const { readScopeFromHandle } = await import("../read-scope.js");
            const excerpt = await readScopeFromHandle(handle, target, expectedBytes, context.signal,
              scopeLine ?? scopeSymbol ?? scopeSymbols!, input.versioned, input.maxBytes);
            output = "scopeError" in excerpt ? excerpt : { path: target, ...excerpt };
          } else if (input.anchors !== undefined) {
            output = { path: target, ...await readAnchorsFromHandle(handle, expectedBytes, context.signal, input.anchors, input.maxBytes) };
          } else if (input.anchor !== undefined) {
            const excerpt = await readAnchorFromHandle(handle, expectedBytes, context.signal, input.anchor, input.maxBytes);
            output = "ambiguous" in excerpt ? excerpt : { path: target, ...excerpt };
          } else if (input.ranges !== undefined) {
            const excerpts = await readRangesFromHandle(handle, input.ranges, { ...input, expectedBytes, signal: context.signal });
            output = { path: target, ...excerpts };
          } else if (paged) {
            const { content: page, ...window } = await readWindowFromHandle(handle, { ...input, expectedBytes, signal: context.signal });
            // Control fields precede potentially large text in the model-facing JSON.
            output = { path: target, ...window, content: page };
          } else {
            if (stat.size > MAX_FULL_READ_BYTES) throw tooLarge();
            const bytes = await readFullFile(handle, context.signal);
            throwIfFileCancelled(context.signal);
            if (input.versioned && bytes.length !== expectedBytes) throw readFileChanged();
            if (input.versioned) {
              const sha256 = fileSha256(bytes);
              output = { path: target, content: bytes.toString("utf8"), sha256, bytes: bytes.length,
                ...(input.compareSha256 !== undefined ? { unchanged: input.compareSha256.toLowerCase() === sha256 } : {}) };
            } else output = bytes.toString("utf8");
          }
          throwIfFileCancelled(context.signal);
          if (searched && (await resolveSearchScope(context.cwd, input.path))?.type !== "file") throw readFileChanged();
          if (!await matchesFileSnapshot(target, stat)) throw readFileChanged();
          throwIfFileCancelled(context.signal);
          if (typeof output !== "string" && "scopeError" in output) throw new Error(output.scopeError);
          if (typeof output !== "string" && "ambiguous" in output) {
            if (!output.ranges) throw new Error("Anchor is ambiguous. Include additional complete lines or inspect candidates with grep_search.");
            throw new Error("Anchor is ambiguous. To compare candidates, request read_file on the same path without anchor, "
              + `versioned=true, ranges=${JSON.stringify(output.ranges)}. `
              + "Recheck the current context and version before choosing a unique target.");
          }
          return {
            status: "success",
            output,
            evidence: [{ type: "file", description: "read_file executed", source: target, timestamp: Date.now() }],
          };
        } finally {
          // Close before withFileLock releases coordination, on every outcome.
          await handle.close();
        }
      });
    } catch (err) {
      if (err instanceof FileOperationCancelled || context.signal.aborted) return { status: "cancelled" };
      let message = err instanceof Error ? err.message : String(err);
      if (isNodeErrorCode(err, "ENOENT")) {
        const name = basename(input.path);
        if (isSimilarBasename(name)) {
          const search = { mode: "similar", path: dirname(input.path), pattern: name };
          message += `\nIf the parent directory exists, check the spelling with search_files ${JSON.stringify(search)}. Inspect the candidates before reading one.`;
        }
      } else if (isNodeErrorCode(err, "EISDIR")) {
        message = directoryHint(input.path);
      }
      return {
        status: "failed",
        error: {
          code: "PROCESS_ERROR",
          message,
          retryable: false,
          safeToRetry: false,
        },
      };
    }
  },
};
