import type { FileHandle } from "node:fs/promises";
import { fileChunks } from "./read-window.js";

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SOURCE_LINES = 8192;

export const MAX_SYMBOL_PATH = 4 * 80 + 3;
export function isScopeName(name: string): boolean {
  return name.length <= 80 && /^#?[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(name);
}

export function validScopeSymbol(value: string): boolean {
  if (typeof value !== "string" || value.length > MAX_SYMBOL_PATH) return false;
  const parts = value.split(".");
  return parts.length <= 4 && parts.every(isScopeName);
}

/** An owned, bounded UTF-8 snapshot for reads that need the file's entire structure.
 * Indices are zero-based, with an exclusive end for excerpts. */
export async function readSourceLines(handle: FileHandle, expectedBytes: number, signal: AbortSignal,
  mode: "anchor" | "scopeLine" | "scopeSymbol" | "scopeSymbols") {
  if (expectedBytes > MAX_SOURCE_BYTES) throw new Error(`READ_FILE_TOO_LARGE: ${mode} requires a file up to 256 KiB; use offset/limit.`);
  const bytes = Buffer.allocUnsafe(expectedBytes);
  let offset = 0;
  for await (const chunk of fileChunks(handle, signal, expectedBytes)) offset += chunk.copy(bytes, offset);
  signal.throwIfAborted();
  const label = mode === "anchor" ? "Anchor search" : "Scope read";
  if (bytes.includes(0)) throw new Error(label + " does not support binary files.");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const raw = text.split("\n", MAX_SOURCE_LINES + 2);
  const finalLf = text.endsWith("\n");
  if (finalLf || !text) raw.pop();
  if (raw.length > MAX_SOURCE_LINES) throw new Error(label + " is limited to 8192 lines; use offset/limit.");
  // Keep the original separators inside the excerpt. A standalone CR is data.
  const line = (i: number) => (i + 1 < raw.length || finalLf) ? raw[i]!.replace(/\r$/, "") : raw[i]!;
  const excerpt = (start: number, end: number) => [...raw.slice(start, end - 1), line(end - 1)].join("\n");
  return { bytes, text, raw, line, finalLf, excerpt };
}
