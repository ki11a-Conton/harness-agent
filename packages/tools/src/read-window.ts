/**
 * Complete-line byte truncation adapted from pi's
 * packages/coding-agent/src/core/tools/truncate.ts (truncateHead), and its
 * read.ts pagination. Copyright (c) 2025 Mario Zechner, MIT.
 * The full notice is retained in third_party/coding-prompts/pi-MIT.txt.
 * Pages preserve the original separators between selected lines.
 * Bounded chunk scanning also follows DeepSeek harness's MIT
 * packages/fs/tool-fs/src/read-render.ts (buildWindow); no provider or sandbox
 * implementation is copied. See licenses/deepseek-harness-MIT.txt.
 */
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { utf8Prefix } from "./process/utf8-output.js";

const MAX_LINE_PREVIEW_BYTES = 1024;
export const DEFAULT_READ_LINES = 2000;
export const DEFAULT_READ_BYTES = 50 * 1024;
export const MAX_READ_PAGE_BYTES = 1024 * 1024;

export interface ReadPage {
  startLine: number;
  endLine: number;
  truncated: boolean;
  truncatedBy?: "lines" | "bytes";
  nextOffset?: number;
  firstLineExceedsLimit?: boolean;
  /** A clipped prefix of the first requested line. The raw byte count excludes
   * its separator and is available once the reader has seen the end of the line. */
  firstLinePreview?: { text: string; rawLineBytes?: number };
  hint?: string;
  content: string;
}

export interface ReadWindow extends ReadPage {
  totalLines: number;
}

export type ScannedReadWindow =
  | (ReadWindow & { bytes: number; sha256?: string; scanComplete?: never })
  | (ReadWindow & { bytes: number; scanComplete: true; scannedBytes: number })
  | (ReadPage & { scanComplete: false; scannedBytes: number });

/** A line's separator only enters the page if the following line fits. */
class PageLines {
  readonly chunks: string[] = [];
  firstLinePreview?: ReadPage["firstLinePreview"];
  private bytes = 0;
  private separator = "";

  constructor(readonly maxBytes: number) {}

  get previewBudget(): number {
    return Math.min(this.maxBytes, MAX_LINE_PREVIEW_BYTES);
  }

  get remainingLineBytes(): number {
    return this.maxBytes - this.bytes - this.separator.length;
  }

  append(raw: string, followedByLf: boolean): boolean {
    const crlf = followedByLf && raw.endsWith("\r");
    const line = crlf ? raw.slice(0, -1) : raw;
    const bytes = Buffer.byteLength(line);
    if (bytes > this.remainingLineBytes) {
      if (this.chunks.length === 0) this.firstLinePreview = { text: utf8Prefix(line, this.previewBudget), rawLineBytes: bytes };
      return false;
    }
    this.chunks.push(this.separator + line);
    this.bytes += this.separator.length + bytes;
    this.separator = crlf ? "\r\n" : "\n";
    return true;
  }
}

function windowResult(page: PageLines, offset: number, totalLines: number | undefined, exceeded: boolean): ReadPage {
  const { chunks: selected, maxBytes } = page;
  const next = offset + selected.length;
  const truncated = totalLines === undefined || next <= totalLines;
  const firstLineExceedsLimit = exceeded && selected.length === 0;
  const canIncrease = maxBytes < MAX_READ_PAGE_BYTES && (page.firstLinePreview?.rawLineBytes ?? 0) <= MAX_READ_PAGE_BYTES;
  return {
    startLine: offset, endLine: selected.length ? next - 1 : offset - 1,
    ...(totalLines === undefined ? {} : { totalLines }),
    truncated,
    ...(truncated ? { truncatedBy: exceeded ? "bytes" as const : "lines" as const } : {}),
    ...(truncated && !firstLineExceedsLimit ? { nextOffset: next } : {}),
    ...(firstLineExceedsLimit ? { firstLineExceedsLimit: true, firstLinePreview: page.firstLinePreview,
      hint: `Line ${offset} exceeds maxBytes=${maxBytes}. firstLinePreview.text is a partial prefix. `
        + (canIncrease ? `For more text increase maxBytes (up to ${MAX_READ_PAGE_BYTES}), or inspect it with an approved exec.`
          : "For more text inspect the line with an approved exec.") } : {}),
    content: selected.join(""),
  };
}

/** Window a text snapshot by 1-based lines without returning partial UTF-8. */
export function readWindow(content: string, offset = 1, limit = DEFAULT_READ_LINES, maxBytes = DEFAULT_READ_BYTES): ReadWindow {
  const lines = content === "" ? [] : content.split("\n");
  const endsWithLf = content.endsWith("\n");
  if (endsWithLf) lines.pop();
  if (offset > Math.max(1, lines.length)) throw new Error(`offset ${offset} is beyond end of file (${lines.length} lines)`);
  const page = new PageLines(maxBytes);
  let exceeded = false;
  for (let i = offset - 1; i < lines.length && page.chunks.length < limit; i++) {
    if (!page.append(lines[i]!, i + 1 < lines.length || endsWithLf)) { exceeded = true; break; }
  }
  return { ...windowResult(page, offset, lines.length, exceeded), totalLines: lines.length };
}

export function readFileChanged(): Error {
  return new Error("READ_FILE_CHANGED: file changed during the read. Reread before using its contents.");
}

/** The caller owns the descriptor. The yielded view is valid until the next read.
 * Probe at most one byte past the initial size so a scan cannot tail a writer.
 * Early-stop callers may finish without reaching EOF. */
export async function* fileChunks(handle: FileHandle, signal: AbortSignal, expectedBytes?: number): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let remaining = expectedBytes ?? Infinity;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining + 1), null);
    signal.throwIfAborted();
    if (bytesRead > remaining || (bytesRead === 0 && expectedBytes !== undefined && remaining > 0)) throw readFileChanged();
    if (bytesRead === 0) return;
    remaining -= bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Scan an owned descriptor with bounded memory. By default count all lines
 * and optionally hash the whole file. Window mode only scans until it has the
 * page and evidence of continuation, or sees EOF. The caller owns the handle. */
export async function readWindowFromHandle(handle: FileHandle, options: {
  expectedBytes?: number; offset?: number; limit?: number; maxBytes?: number; versioned?: boolean; scan?: "window"; signal: AbortSignal;
}): Promise<ScannedReadWindow> {
  const offset = options.offset ?? 1;
  const limit = options.limit ?? DEFAULT_READ_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_READ_BYTES;
  const earlyStop = options.scan === "window";
  const digest = options.versioned ? createHash("sha256") : undefined;
  const selected = new PageLines(maxBytes);
  let currentLine = 1, totalBytes = 0, lineBytes = 0;
  let lastLineByte: number | undefined;
  // Reuse a single growing buffer across lines. A descriptor can legally
  // deliver one byte per read; keep storage proportional to the page size.
  let lineBuffer = Buffer.alloc(0);
  let exceeded = false, endedWithNewline = false;
  const unfinishedPage = (): ScannedReadWindow => ({
    scanComplete: false, scannedBytes: totalBytes,
    ...windowResult(selected, offset, undefined, exceeded),
  });

  const retain = (part: Buffer, start: number, end: number): void => {
    if (end <= start) return;
    if (end > lineBuffer.length) {
      const capacity = Math.min(maxBytes + 3, Math.max(256, end, lineBuffer.length * 2));
      const next = Buffer.allocUnsafe(capacity);
      lineBuffer.copy(next, 0, 0, start);
      lineBuffer = next;
    }
    part.copy(lineBuffer, start, 0, end - start);
  };

  const capture = (part: Buffer): void => {
    if (!part.length || currentLine < offset || selected.chunks.length >= limit || (exceeded && currentLine !== offset)) return;
    const start = lineBytes;
    lineBytes += part.length;
    lastLineByte = part[part.length - 1];
    if (exceeded) return;
    // At the cap, a final CR can still be the first byte of a CRLF split across reads.
    const possibleCr = lastLineByte === 13 ? 1 : 0;
    if (lineBytes - possibleCr > selected.remainingLineBytes) {
      if (currentLine === offset) {
        // Retain at most three lookahead bytes so decoding at the output cap
        // can distinguish an incomplete code point from an invalid sequence.
        const end = Math.min(lineBytes, selected.previewBudget + 3);
        retain(part, start, end);
        selected.firstLinePreview = { text: utf8Prefix(lineBuffer.toString("utf8", 0, end), selected.previewBudget) };
      }
      exceeded = true;
      return;
    }
    retain(part, start, lineBytes);
  };
  const completeLine = (followedByLf: boolean): void => {
    if (currentLine >= offset && selected.chunks.length < limit && !exceeded) {
      // Decoding invalid UTF-8 may expand its byte count. Check the rendered line too.
      exceeded = !selected.append(lineBuffer.toString("utf8", 0, lineBytes), followedByLf);
    }
    if (currentLine === offset && selected.firstLinePreview) {
      selected.firstLinePreview.rawLineBytes = lineBytes - (followedByLf && lastLineByte === 13 ? 1 : 0);
    }
    lineBytes = 0; lastLineByte = undefined; currentLine++;
  };
  for await (const chunk of fileChunks(handle, options.signal, options.expectedBytes)) {
    totalBytes += chunk.length; digest?.update(chunk);
    let position = 0;
    while (position < chunk.length) {
      // Any byte after a completed page proves another line exists, even
      // when it is blank or the page ended exactly at a native read boundary.
      if (earlyStop && selected.chunks.length === limit) return unfinishedPage();
      const newline = chunk.indexOf(10, position);
      const end = newline < 0 ? chunk.length : newline;
      capture(chunk.subarray(position, end));
      if (newline < 0) {
        if (earlyStop && exceeded) return unfinishedPage();
        endedWithNewline = false;
        break;
      }
      completeLine(true);
      if (earlyStop && exceeded) return unfinishedPage();
      endedWithNewline = true; position = newline + 1;
    }
  }
  const totalLines = totalBytes === 0 ? 0 : currentLine - (endedWithNewline ? 1 : 0);
  if (totalBytes > 0 && !endedWithNewline) completeLine(false);
  if (offset > Math.max(1, totalLines)) throw new Error(`offset ${offset} is beyond end of file (${totalLines} lines)`);
  const page = windowResult(selected, offset, totalLines, exceeded);
  if (earlyStop) return { scanComplete: true, scannedBytes: totalBytes, bytes: totalBytes, ...page, totalLines };
  return { bytes: totalBytes, ...(digest ? { sha256: digest.digest("hex") } : {}), ...page, totalLines };
}
