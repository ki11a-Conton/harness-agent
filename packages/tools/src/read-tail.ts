import type { FileHandle } from "node:fs/promises";
import { throwIfFileCancelled } from "./file-coordination.js";
import { DEFAULT_READ_BYTES, MAX_READ_PAGE_BYTES, readFileChanged } from "./read-window.js";

export interface TailRead {
  requestedTailLines: number;
  returnedLines: number;
  /** Exact requested suffix (or the entire shorter file), not a whole-file scan. */
  tailComplete: boolean;
  wholeFile: boolean;
  /** Zero-based inclusive byte start / exclusive EOF byte, not line numbers. */
  startByte: number;
  endByte: number;
  bytes: number;
  /** Raw bytes fetched including at most one preceding boundary byte. */
  scannedBytes: number;
  content: string;
}

export function validTailInput(input: {
  tailLines?: number; maxBytes?: number; versioned?: boolean; offset?: number; limit?: number;
  scan?: unknown; ranges?: unknown; anchor?: unknown; anchors?: unknown;
  scopeLine?: unknown; scopeSymbol?: unknown; scopeSymbols?: unknown;
}): boolean {
  if (input.tailLines === undefined) return true;
  return Number.isInteger(input.tailLines) && input.tailLines >= 1 && input.tailLines <= 2000 &&
    (input.maxBytes === undefined || (Number.isInteger(input.maxBytes) && input.maxBytes >= 1 && input.maxBytes <= MAX_READ_PAGE_BYTES)) &&
    !input.versioned && [input.offset, input.limit, input.scan, input.ranges, input.anchor,
      input.anchors, input.scopeLine, input.scopeSymbol, input.scopeSymbols].every(value => value === undefined);
}

export const TAIL_INPUT_ERROR = "tailLines=1–2000 reads final whole UTF-8 lines; only path and optional maxBytes (versioned=true and other selectors are incompatible).";

/**
 * Read only the bounded byte suffix of the already authorized regular file.
 * Fetch one preceding byte to distinguish a true LF boundary from a clipped
 * line; never decode a clipped prefix, count unseen lines, or imply a hash.
 * Caller owns the handle, lock and final snapshot validation.
 */
export async function readTailFromHandle(handle: FileHandle, bytes: number, signal: AbortSignal,
  requestedTailLines: number, maxBytes = DEFAULT_READ_BYTES): Promise<TailRead> {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Tail file size is outside the supported byte-offset range.");
  throwIfFileCancelled(signal);
  const start = Math.max(0, bytes - maxBytes);
  const readStart = Math.max(0, start - 1);
  const raw = Buffer.allocUnsafe(bytes - readStart); // at most maxBytes + 1
  let filled = 0;
  while (filled < raw.length) {
    throwIfFileCancelled(signal);
    const { bytesRead } = await handle.read(raw, filled, raw.length - filled, readStart + filled);
    throwIfFileCancelled(signal);
    if (bytesRead === 0) throw readFileChanged();
    filled += bytesRead;
  }

  let from = start - readStart;
  // If it begins inside a line, skip through its LF. A giant final line
  // may leave zero whole lines; the result is explicitly incomplete.
  if (start > 0 && raw[0] !== 0x0a) {
    const lf = raw.indexOf(0x0a, from);
    from = lf === -1 ? raw.length : lf + 1;
  }

  let availableLines = Number(from < raw.length && raw[raw.length - 1] !== 0x0a);
  for (let i = from; i < raw.length; i++) if (raw[i] === 0x0a) availableLines++;
  const returnedLines = Math.min(availableLines, requestedTailLines);
  for (let skip = availableLines - returnedLines; skip > 0; skip--) {
    from = raw.indexOf(0x0a, from) + 1;
  }
  const startByte = readStart + from;
  // Fatal UTF-8 validation means the advertised byte offsets describe the
  // exact emitted content rather than a lossy replacement-character decode.
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.subarray(from));
  throwIfFileCancelled(signal);
  return { requestedTailLines, returnedLines, tailComplete: start === 0 || returnedLines === requestedTailLines,
    wholeFile: startByte === 0, startByte, endByte: bytes, bytes, scannedBytes: raw.length, content };
}
