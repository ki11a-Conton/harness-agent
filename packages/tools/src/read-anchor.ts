import type { FileHandle } from "node:fs/promises";
import { fileSha256 } from "./file-coordination.js";
import { DEFAULT_READ_BYTES, fileChunks } from "./read-window.js";

export const MAX_READ_ANCHOR = 4096;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SOURCE_LINES = 8192;

export function validReadAnchor(text: string): boolean {
  return text.length <= MAX_READ_ANCHOR && !!text.trim() && !/[\0\uD800-\uDFFF]/u.test(text)
    && text.split("\n").length - Number(text.endsWith("\n")) <= 32;
}

export interface AnchorExcerpt {
  sha256: string;
  bytes: number;
  anchorStartLine: number;
  anchorEndLine: number;
  startLine: number;
  endLine: number;
  content: string;
}

/** Find one whole-line block in the authorized file, not an edit target.
 * The hash and excerpt must come from the very same raw bytes. */
export async function readAnchorFromHandle(handle: FileHandle, expectedBytes: number, signal: AbortSignal,
  anchor: string, maxBytes = DEFAULT_READ_BYTES): Promise<AnchorExcerpt> {
  if (expectedBytes > MAX_SOURCE_BYTES) throw new Error("READ_FILE_TOO_LARGE: anchor requires a file up to 256 KiB; use offset/limit.");
  const bytes = Buffer.allocUnsafe(expectedBytes);
  let offset = 0;
  for await (const chunk of fileChunks(handle, signal, expectedBytes)) offset += chunk.copy(bytes, offset);
  signal.throwIfAborted();
  if (bytes.includes(0)) throw new Error("Anchor search does not support binary files.");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const raw = text.split("\n", MAX_SOURCE_LINES + 2);
  const finalLf = text.endsWith("\n");
  if (finalLf || !text) raw.pop();
  if (raw.length > MAX_SOURCE_LINES) throw new Error("Anchor search is limited to 8192 lines; use offset/limit.");
  // Keep the original separators inside the excerpt. A standalone CR is data.
  const line = (i: number) => (i + 1 < raw.length || finalLf) ? raw[i]!.replace(/\r$/, "") : raw[i]!;
  const wanted = anchor.replace(/\r\n/g, "\n").split("\n");
  if (anchor.endsWith("\n")) wanted.pop();
  const eligible = raw.length - Number(anchor.endsWith("\n") && !finalLf);
  let hit = -1;
  for (let i = 0; i + wanted.length <= eligible; i++) {
    const matches = wanted.every((value, j) => {
      const actual = line(i + j);
      return i + j === 0 && !value.startsWith("\ufeff") ? actual.replace(/^\ufeff/, "") === value : actual === value;
    });
    if (!matches) continue;
    if (hit >= 0) throw new Error("Anchor is ambiguous. Include additional complete lines or inspect candidates with grep_search.");
    hit = i;
  }
  if (hit < 0) throw new Error("Exact whole-line anchor not found. Check indentation or use grep_search with a shorter literal.");

  const excerpt = (start: number, end: number) => [...raw.slice(start, end - 1), line(end - 1)].join("\n");
  let start = hit, end = hit + wanted.length;
  if (Buffer.byteLength(excerpt(start, end)) > maxBytes) throw new Error("Anchor exceeds maxBytes; increase the budget.");
  // Include at most one neighbor on each side for checking the intended site.
  if (start > 0 && Buffer.byteLength(excerpt(start - 1, end)) <= maxBytes) start--;
  if (end < raw.length && Buffer.byteLength(excerpt(start, end + 1)) <= maxBytes) end++;
  return { sha256: fileSha256(bytes), bytes: expectedBytes, anchorStartLine: hit + 1, anchorEndLine: hit + wanted.length,
    startLine: start + 1, endLine: end, content: excerpt(start, end) };
}
