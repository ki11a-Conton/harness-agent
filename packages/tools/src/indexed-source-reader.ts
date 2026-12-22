import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_INDEXED_SOURCE_BYTES = 24 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export class IndexedSourceError extends Error {
  constructor(readonly code: "SOURCE_TOO_LARGE" | "SOURCE_CHANGED", message: string) {
    super(message);
  }
}

export interface IndexedSourceReadOptions {
  encoding: "utf8";
  signal: AbortSignal;
  root: string;
  realRoot: string;
  maxBytes?: number;
  /** Parsing must not silently replace bytes and return a hash for different content. */
  strictUtf8?: boolean;
}

const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Bound actual bytes read, including files that grow after a caller's stat.
 * Never follow a selected file symlink; reject paths or identities that change
 * during the read. The workspace root itself may be a trusted alias. */
export async function readIndexedSource(path: string, options: IndexedSourceReadOptions): Promise<string> {
  const { signal } = options;
  const maxBytes = options.maxBytes ?? MAX_INDEXED_SOURCE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_INDEXED_SOURCE_BYTES) throw new TypeError("invalid source byte limit");
  signal.throwIfAborted();
  const root = resolve(options.root), file = resolve(path), rel = relative(root, file);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new IndexedSourceError("SOURCE_CHANGED", "source escaped the selected workspace");
  }
  const expected = resolve(options.realRoot, rel);
  if (!samePath(await realpath(file), expected)) throw new IndexedSourceError("SOURCE_CHANGED", "source path changed");
  signal.throwIfAborted();
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(file, flags);
  try {
    const before = await handle.stat({ bigint: true });
    signal.throwIfAborted();
    if (!before.isFile()) throw new IndexedSourceError("SOURCE_CHANGED", "source is not a regular file");
    if (before.size > maxBytes) throw new IndexedSourceError("SOURCE_TOO_LARGE", `source exceeds ${maxBytes} bytes`);
    let buffer = Buffer.allocUnsafe(Math.min(maxBytes + 1, Math.max(1, Number(before.size) + 1)));
    let count = 0;
    while (true) {
      signal.throwIfAborted();
      if (count === buffer.length) {
        if (count > maxBytes) throw new IndexedSourceError("SOURCE_TOO_LARGE", `source exceeds ${maxBytes} bytes`);
        const expanded = Buffer.allocUnsafe(Math.min(maxBytes + 1, Math.max(buffer.length * 2, 1)));
        buffer.copy(expanded, 0, 0, count); buffer = expanded;
      }
      const { bytesRead } = await handle.read(buffer, count, Math.min(READ_CHUNK_BYTES, buffer.length - count), null);
      signal.throwIfAborted();
      if (bytesRead === 0) break;
      count += bytesRead;
      if (count > maxBytes) throw new IndexedSourceError("SOURCE_TOO_LARGE", `source exceeds ${maxBytes} bytes`);
    }
    // The path can be rewritten in place after the descriptor check. Compare
    // the complete snapshot at both observations, including the byte count.
    const after = await handle.stat({ bigint: true });
    signal.throwIfAborted();
    const resolved = await realpath(file);
    const linked = await lstat(file, { bigint: true });
    signal.throwIfAborted();
    if (BigInt(count) !== before.size || !samePath(resolved, expected) ||
        [after, linked].some(current => !current.isFile() || current.ino !== before.ino || current.dev !== before.dev ||
          current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs)) {
      throw new IndexedSourceError("SOURCE_CHANGED", "source changed during read");
    }
    const bytes = buffer.subarray(0, count);
    return options.strictUtf8 ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : bytes.toString(options.encoding);
  } finally {
    await handle.close();
  }
}
