import { createHash } from "node:crypto";
import { constants, promises as fs, statSync, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { canonicalizePath } from "@ar/security";

/** Cooperation between file tools and transactions in this process only.
 * A mutex and a pre-write digest are not an atomic CAS against other processes.
 * Policy enforcement remains in the orchestrator, before acquiring this lock. */
interface Waiter {
  grant: () => void;
  cancel: () => void;
}
interface LockEntry { waiters: Waiter[] }
const locks = new Map<string, LockEntry>();

export class FileOperationCancelled extends Error {
  constructor() { super("file operation cancelled"); this.name = "FileOperationCancelled"; }
}

export function throwIfFileCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FileOperationCancelled();
}

function fileKeys(path: string): string[] {
  const canonical = canonicalizePath(path, { cwd: process.cwd() });
  const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const keys = [`path:${key}`];
  try {
    const stat = statSync(canonical, { bigint: true });
    // Keep the path key across creates/replacements, and share an additional
    // identity key for existing hard links. Some filesystems expose ino=0;
    // those retain canonical-path coordination only.
    if (stat.isFile() && stat.ino !== 0n) keys.push(`inode:${stat.dev}:${stat.ino}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
  return keys;
}

function acquire(key: string, signal?: AbortSignal): Promise<() => void> {
  throwIfFileCancelled(signal);
  let entry = locks.get(key);
  if (!entry) {
    entry = { waiters: [] };
    locks.set(key, entry);
    return Promise.resolve(releaser(key, entry));
  }
  const queuedEntry = entry;
  return new Promise((resolve, reject) => {
    const waiter: Waiter = {
      grant: () => {
        signal?.removeEventListener("abort", waiter.cancel);
        resolve(releaser(key, queuedEntry));
      },
      cancel: () => {
        const index = queuedEntry.waiters.indexOf(waiter);
        if (index >= 0) queuedEntry.waiters.splice(index, 1);
        signal?.removeEventListener("abort", waiter.cancel);
        reject(new FileOperationCancelled());
      },
    };
    queuedEntry.waiters.push(waiter);
    signal?.addEventListener("abort", waiter.cancel, { once: true });
    if (signal?.aborted) waiter.cancel();
  });
}

function releaser(key: string, entry: LockEntry): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = entry.waiters.shift();
    if (next) next.grant();
    else locks.delete(key);
  };
}

/** Sorted, deduplicated acquisition also lets transactions hold their batch
 * through apply and failure rollback without deadlocking another batch. */
export async function withFileLocks<T>(
  paths: readonly string[], signal: AbortSignal | undefined, operation: () => Promise<T>,
): Promise<T> {
  throwIfFileCancelled(signal);
  for (;;) {
    const keys = [...new Set(paths.flatMap(fileKeys))].sort();
    const releases: (() => void)[] = [];
    try {
      for (const key of keys) releases.push(await acquire(key, signal));
      throwIfFileCancelled(signal);
      // A preceding cooperating transaction may have atomically replaced the
      // inode while this caller waited. Release and reacquire its current keys
      // before doing any I/O in the operation; never use the obsolete inode.
      const current = [...new Set(paths.flatMap(fileKeys))].sort();
      if (keys.length === current.length && keys.every((key, index) => key === current[index])) {
        return await operation();
      }
    } finally {
      for (const release of releases.reverse()) release();
    }
  }
}

export function withFileLock<T>(path: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  return withFileLocks([path], signal, operation);
}

/** Internal diagnostic for testing that holders/cancelled waiters leave no entries. */
export function fileLockEntryCount(): number { return locks.size; }

export function fileSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class FileVersionConflict extends Error {
  constructor(path: string) {
    super(`file version changed or is missing: ${path}; read the file again before editing`);
    this.name = "FileVersionConflict";
  }
}

export function assertFileVersion(bytes: Uint8Array, expectedSha256: string | undefined, path: string): void {
  if (expectedSha256 !== undefined && fileSha256(bytes) !== expectedSha256.toLowerCase()) {
    throw new FileVersionConflict(path);
  }
}

/** Open first, then inspect the owned object. A path stat cannot protect a
 * later open from replacement with a FIFO. Keep authorized symlink behavior,
 * but never wait for a named-pipe writer or retain a cancelled reader. */
export async function readRegularFileBytes(path: string, signal?: AbortSignal): Promise<Buffer> {
  throwIfFileCancelled(signal);
  const file = await fs.open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
  try {
    throwIfFileCancelled(signal);
    const stat = await file.stat();
    throwIfFileCancelled(signal);
    if (!stat.isFile()) throw Object.assign(new Error("file operation requires a regular file"), { code: stat.isDirectory() ? "EISDIR" : "EINVAL" });
    const bytes = await file.readFile(signal ? { signal } : undefined);
    throwIfFileCancelled(signal);
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw new FileOperationCancelled();
    throw error;
  } finally { await file.close(); }
}

/** Reject JS strings that UTF-8 encoding would silently replace with U+FFFD. */
export class InvalidUtf8Content extends Error {
  constructor() { super("text contains an unpaired Unicode surrogate; use complete characters; no writes made"); this.name = "InvalidUtf8Content"; }
}
export function assertWritableUtf8(content: string): void {
  if (/[\uD800-\uDFFF]/u.test(content)) throw new InvalidUtf8Content();
}

/** Hash the bytes on the writable descriptor without moving its write offset.
 * Verify the pathname still identifies this snapshot after the cancellable
 * read. This is a pre-write observation, not an OS-level compare-and-swap. */
async function verifyOpenVersion(
  file: FileHandle, path: string, expected: string, before: BigIntStats, signal?: AbortSignal,
): Promise<void> {
  const hash = createHash("sha256");
  const stream = file.createReadStream({ start: 0, autoClose: false, signal });
  let bytesRead = 0n;
  for await (const chunk of stream) {
    bytesRead += BigInt(chunk.length);
    if (bytesRead > before.size) throw new FileVersionConflict(path);
    hash.update(chunk);
  }
  throwIfFileCancelled(signal);
  if (bytesRead !== before.size || hash.digest("hex") !== expected.toLowerCase()) throw new FileVersionConflict(path);
  if (!await matchesFileSnapshot(path, before)) throw new FileVersionConflict(path);
}

/** Recheck the path while the original descriptor is still open. A second
 * fstat alone misses a replacement of the file's containing directory. */
export async function matchesFileSnapshot(path: string, before: BigIntStats): Promise<boolean> {
  let current: BigIntStats;
  try { current = await fs.stat(path, { bigint: true }); }
  catch (error) {
    if (missingVersionTarget(error)) return false;
    throw error;
  }
  return current.isFile() && current.dev === before.dev && current.ino === before.ino && current.size === before.size
    && current.mtimeNs === before.mtimeNs && current.ctimeNs === before.ctimeNs;
}

function missingVersionTarget(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** Preserve in-place/hard-link and authorized symlink semantics, but inspect
 * the actual writable object before truncating or writing. In particular,
 * O_TRUNC must not run as part of opening an unchecked path. */
export async function writeRegularFileUtf8(path: string, content: string, options: { append?: boolean; signal?: AbortSignal; expectedSha256?: string; checkExisting?: (stat: { size: number }) => void } = {}): Promise<void> {
  const { signal, append, expectedSha256 } = options;
  throwIfFileCancelled(signal);
  assertWritableUtf8(content);
  const flags = (expectedSha256 === undefined ? constants.O_WRONLY : constants.O_RDWR) | (append ? constants.O_APPEND : 0)
    | (process.platform === "win32" ? 0 : constants.O_NONBLOCK);
  let file: FileHandle;
  let admitted = false;
  try { file = await fs.open(path, flags); }
  catch (error) {
    if (expectedSha256 !== undefined) {
      if (missingVersionTarget(error)) throw new FileVersionConflict(path);
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throwIfFileCancelled(signal);
    // Exclusive creation identifies the irreversible mutation. In contrast,
    // an O_CREAT open cannot tell whether it just created an empty file or
    // opened an existing one that a cancellation must leave untouched.
    const target = canonicalizePath(path, { cwd: process.cwd() });
    try {
      file = await fs.open(target, flags | constants.O_CREAT | constants.O_EXCL);
      admitted = true;
    } catch (createError) {
      if ((createError as NodeJS.ErrnoException).code !== "EEXIST") throw createError;
      throwIfFileCancelled(signal);
      // Another writer created the path. Open without creating/truncating;
      // inspect it as an existing object and retain its cancellation rules.
      file = await fs.open(path, flags);
    }
  }
  try {
    if (!admitted) throwIfFileCancelled(signal);
    const stat = await file.stat({ bigint: true });
    if (!admitted) throwIfFileCancelled(signal);
    if (!stat.isFile()) throw new Error("file operation requires a regular file");
    // Inspect safety on the actual owned object, before irreversible truncation.
    if (expectedSha256 !== undefined) {
      await verifyOpenVersion(file, path, expectedSha256, stat, signal);
      throwIfFileCancelled(signal);
    }
    if (!admitted) options.checkExisting?.({ size: Number(stat.size) });
    // Preserve the original write tool's irreversible phase: cancellation
    // before admission prevents mutation. Once create/truncate is admitted,
    // finish the complete write instead of leaving an empty/partial file at
    // an added cancellation point. This remains an in-place write, not CAS.
    admitted = true;
    if (!append) await file.truncate(0);
    await file.writeFile(content, "utf8");
  } catch (error) {
    if (!admitted && signal?.aborted) throw new FileOperationCancelled();
    if (!admitted && expectedSha256 !== undefined && missingVersionTarget(error)) throw new FileVersionConflict(path);
    throw error;
  } finally { await file.close(); }
}

/** Buffer's permissive decoder would replace invalid bytes during a small edit. */
export function decodeEditableUtf8(bytes: Buffer): string {
  const content = bytes.toString("utf8");
  if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("edit_file requires valid UTF-8 bytes");
  return content;
}
