import type { FileHandle } from "node:fs/promises";

/** Writers replace the complete file atomically. Never read unbounded growth
 * after stat(), or accept a truncated prefix of the original document. */
export async function readMetadataFile(file: FileHandle, limit: number, label: string, signal?: AbortSignal): Promise<unknown> {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size > limit) throw new Error(label + " is not a bounded regular file");
  const bytes = Buffer.alloc(stat.size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  signal?.throwIfAborted();
  if (offset !== stat.size) throw new Error(label + " changed size during read");
  // A replacement character in a decoded title or prompt could be persisted
  // by the next unrelated update. Require the original bytes to be valid.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
  return JSON.parse(text);
}
