import { z } from "zod";
import { isSimilarBasename } from "../similar-files.js";
import { basename, dirname } from "node:path";
import { errorInfo, isNodeErrorCode } from "@ar/contracts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { fileSha256, FileOperationCancelled, matchesFileSnapshot, throwIfFileCancelled, withFileLock } from "../file-coordination.js";
import { MAX_READ_PAGE_BYTES, readFileChanged, readWindowFromHandle, type ReadWindow, type ScannedReadWindow } from "../read-window.js";
import type { ScopeExcerpt } from "../read-scope.js";
import { readRangesFromHandle, type LineRange, type RangedRead } from "../read-ranges.js";
import { MAX_READ_ANCHOR, readAnchorFromHandle, validReadAnchor, type AmbiguousAnchor, type AnchorExcerpt } from "../read-anchor.js";
import { resolveSearchScope } from "../navigate.js";
import type { FileHandle } from "node:fs/promises";

export interface ReadFileInput {
  path: string;
  versioned?: boolean;
  ranges?: LineRange[];
  anchor?: string;
  scopeLine?: number;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  scan?: "window";
}
export interface VersionedFileOutput { path: string; content: string; sha256: string; bytes: number }
export interface PagedFileOutput extends ReadWindow { path: string; bytes: number; sha256?: string }
export type WindowedFileOutput = { path: string } & Extract<ScannedReadWindow, { scanComplete: boolean }>;
type ReadFileOutput = string | VersionedFileOutput | PagedFileOutput | WindowedFileOutput | ((RangedRead | AnchorExcerpt | ScopeExcerpt) & { path: string });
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
  description: "Read text (full file up to 16 MiB). versioned=true hashes the entire raw file for conditional edits. "
    + "For whole-line pages use offset (1-based), limit (<=2000) or maxBytes (<=1048576). scan=window stops early. "
    + "An oversized first line gives empty content, firstLinePreview.text (<=1024 bytes) and a hint. "
    + "For ranges, scopeLine or anchor, select just one with optional maxBytes and versioned. "
    + "scopeLine and anchor require one searchable UTF-8 file up to 256 KiB and 8192 lines.",
  inputSchema: z.object({ path: z.string().min(1), versioned: z.boolean().optional(),
    scopeLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe(
      "1-based diagnostic or grep line in JS/TS, JSX/TSX, Python, Rust or Go. Read the enclosing function, method or type. Check omittedRanges for missing lines."),
    anchor: z.string().min(1).max(MAX_READ_ANCHOR).optional().describe(
      "Requires versioned=true. Locate a unique exact block of 1–32 whole lines (LF/CRLF equivalent) with up to one neighbor per side."),
    offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().positive().max(2000).optional(),
    maxBytes: z.number().int().positive().max(MAX_READ_PAGE_BYTES).optional(),
    ranges: z.array(z.object({
      startLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      endLine: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }).refine(range => range.endLine >= range.startLine, "endLine must be at least startLine"))
      .min(1).max(16).optional().describe("1–16 existing 1-based inclusive ranges. Overlaps merge in source order under a shared byte cap."),
    scan: z.enum(["window"]).optional().describe("No versioned=true. Whole-file counts are omitted when scanComplete=false."),
  }),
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
    if (input.scopeLine !== undefined && (!Number.isSafeInteger(input.scopeLine) || input.scopeLine < 1
      || input.anchor !== undefined || input.ranges !== undefined || input.offset !== undefined
      || input.limit !== undefined || input.scan !== undefined)) {
      return { status: "failed", error: errorInfo("TOOL_SCHEMA_ERROR",
        "Use a positive scopeLine with path and optional versioned and maxBytes only.") };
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
        const searched = input.anchor !== undefined || input.scopeLine !== undefined;
        if (searched) {
          const scope = await resolveSearchScope(context.cwd, input.path);
          throwIfFileCancelled(context.signal);
          if (scope?.type !== "file") throw new Error((input.scopeLine !== undefined ? "Scope read" : "Anchor search") + " requires one non-ignored workspace file without symlinks.");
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
          let output: ReadFileOutput | AmbiguousAnchor;
          if (input.scopeLine !== undefined) {
            const { readScopeFromHandle } = await import("../read-scope.js");
            const excerpt = await readScopeFromHandle(handle, target, expectedBytes, context.signal,
              input.scopeLine, input.versioned, input.maxBytes);
            output = { path: target, ...excerpt };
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
            const content = bytes.toString("utf8");
            output = input.versioned ? { path: target, content, sha256: fileSha256(bytes), bytes: bytes.length } : content;
          }
          throwIfFileCancelled(context.signal);
          if (searched && (await resolveSearchScope(context.cwd, input.path))?.type !== "file") throw readFileChanged();
          if (!await matchesFileSnapshot(target, stat)) throw readFileChanged();
          throwIfFileCancelled(context.signal);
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
