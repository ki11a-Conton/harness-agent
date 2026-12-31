import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

/**
 * P2-35 shared store-integrity primitives.
 *
 * Every persistent JSONL/JSON store in the mono-repo (session, event, memory,
 * inbox, checkpoint) composes these helpers so atomicity, durability, and
 * in-process concurrency are handled uniformly.
 *
 * Contract:
 * - Writes go to a temp file, are fsync'd, then atomically renamed into
 *   place (rename over an existing file is atomic on POSIX). This closes the
 *   "read old -> no file -> write" hole that plain `rm()`+`rename` leaves open.
 * - Append-only files are fsync'd after each append so a crash never loses an
 *   acknowledged line.
 * - Cross-process writes remain single-writer (documented per store); these
 *   helpers guarantee in-process mutual exclusion and crash safety.
 */

let windowsDirectorySyncReported = false;
async function syncDir(dirPath: string): Promise<void> {
  if (process.platform === "win32") {
    if (!windowsDirectorySyncReported) {
      windowsDirectorySyncReported = true;
      process.stderr.write("[degraded] store-integrity.syncDir: Windows directory fsync is unavailable; files are flushed and replaced atomically\n");
    }
    return;
  }
  // Directory fsync makes a rename/persist durable across power loss. It is
  // best-effort: some filesystems reject it (EINVAL/EPERM), and skipping it
  // only risks losing the rename itself, never corrupting file contents.
  // P14-6: still reported on the degraded channel, never silent.
  try {
    const handle = await open(dirPath, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    process.stderr.write(`[degraded] store-integrity.syncDir: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Keep the old committed file intact while Windows releases a transient
 * reader/scanner lock. Adapted from the existing R97 ledger contention retry;
 * At most 20 attempts / 7.13s of retry delays, matching the existing ledger's
 * attempt budget. Native Windows CI exhausted the former 16 attempts while
 * replacing a paused turn, preventing its answer continuation. A lock beyond
 * that remains a real error. Never unlink(target) before replacement. */
export async function atomicReplace(source: string, target: string, signal?: AbortSignal): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { await rename(source, target); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 19 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await new Promise<void>((done, reject) => {
        const finish = () => { signal?.removeEventListener("abort", abort); done(); };
        const timer = setTimeout(finish, Math.min(10 * 2 ** attempt, 500));
        const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal?.reason); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
  }
}

/**
 * Durably write `data` to `target`: temp file + fsync + atomic rename (+ fsync
 * parent dir). Guarantees the target is never observed half-written or missing.
 */
export async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx");
  try {
    try { await handle.writeFile(data); await handle.sync(); }
    finally { await handle.close(); }
    await atomicReplace(tmp, target);
    await syncDir(dir);
  } finally {
    await unlink(tmp).catch(error => {
      if (!isNodeErrorCode(error, "ENOENT")) process.stderr.write(`[degraded] store-integrity.temp-cleanup: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
}

/**
 * Durably append a single line to an append-only file and fsync the handle, so
 * an acknowledged line survives a crash. Missing parent dir is created.
 */
export async function appendDurable(file: string, line: string): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  // A complete JSONL record at EOF need not have a trailing LF. Serialize
  // the tail check and every partial write together for local appenders.
  await withLock(`append:${resolve(file)}`, async () => {
    const handle = await open(file, "a+");
    try {
      const { size } = await handle.stat();
      let separator = "";
      if (size > 0 && line.length > 0) {
        const last = Buffer.alloc(1);
        if ((await handle.read(last, 0, 1, size - 1)).bytesRead !== 1)
          throw new Error("Journal changed during append");
        if (last[0] !== 10) separator = "\n";
      }
      const bytes = Buffer.from(separator + line);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (!bytesWritten) throw new Error("Journal append made no progress");
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Per-key async mutex. Serializes read-modify-write / persist cycles with the
 * same `key` within this process, so concurrent `write()`/`update()`/`remove()`
 * calls cannot lose updates. Uses the last awaited tail so each invocation runs
 * strictly after the previous one for that key.
 */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  // Keep the chain alive regardless of individual success/failure.
  // Do not retain a lock for every completed session, turn or path. A
  // newer waiter may already have installed its own tail.
  const retire = () => {
    if (locks.get(key) === tail) locks.delete(key);
  };
  const tail = run.then(retire, retire);
  locks.set(key, tail);
  return run;
}

/** Snap a moment-stable timestamp for backup directory naming. */
function backupStamp(now: Date): string {
  return [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "T",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
    String(now.getUTCMilliseconds()).padStart(3, "0"),
  ].join("");
}

export interface BackupResult {
  /** Where the backup was written. */
  path: string;
  /** Number of files copied. */
  files: number;
  /** Total bytes copied. */
  bytes: number;
}

/**
 * Copy every file under `srcRoot` into `<srcRoot>/backups/<stamp>/`, skipping
 * temp files (`.tmp` / leading-dot scratch) and any existing `backups` dir so a
 * backup never recursively backs itself up. Each copied file is written
 * durably (temp + rename) so a backup is self-consistent per file. The caller
 * must bound the volume (session/event/memory stores are small).
 */
export async function backupTree(
  srcRoot: string,
  opts: { now?: () => Date } = {},
): Promise<BackupResult> {
  const root = resolve(srcRoot);
  const stamp = backupStamp((opts.now?.() ?? new Date()));
  const destRoot = join(root, "backups", stamp);
  const seen: string[] = [];
  let bytes = 0;

  const copyDir = async (from: string, to: string): Promise<void> => {
    let entries: { name: string; isDirectory: boolean }[];
    try {
      const listing = await readdir(from, { withFileTypes: true });
      entries = listing.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
    } catch (err) {
      // P14-6: a missing source dir is expected — other readdir failures are
      // reported so the backup gap is observable, never silent.
      if (!isNodeErrorCode(err, "ENOENT")) {
        process.stderr.write(`[degraded] store-integrity.backup-readdir: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      return;
    }
    for (const entry of entries) {
      if (entry.name === "backups") continue;
      if (entry.name.endsWith(".tmp")) continue;
      if (entry.name.startsWith(".") && entry.name.endsWith(".tmp")) continue;
      const src = join(from, entry.name);
      const dst = join(to, entry.name);
      if (entry.isDirectory) {
        await copyDir(src, dst);
        continue;
      }
      const info = await stat(src);
      await atomicWriteFile(dst, await readFile(src));
      seen.push(relative(root, src));
      bytes += info.size;
    }
  };

  await mkdir(destRoot, { recursive: true });
  await copyDir(root, destRoot);
  await syncDir(root);
  // P0-2: expose the backup location with POSIX separators — it is a
  // record/reporting value, not a filesystem handle (Windows drive letters
  // are preserved).
  return { path: toPortablePath(destRoot), files: seen.length, bytes };
}

/** Normalize a reported path to `/` separators (Windows backslash → `/`). */
function toPortablePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Invalid UTF-8 inside a JSON string is otherwise silently replaced before
 * JSON.parse, so a later save could acknowledge different contents. */
export function decodeStoredText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("Invalid UTF-8 in persisted record");
  }
}

/**
 * Strict JSONL parse used by verifyJsonlFile. Line records are expected to be
 * objects; any invalid JSON or non-object line throws with the line number so a
 * store can fail closed. `tolerant: true` skips bad lines (best-effort recovery)
 * — matches the memory/inbox read policy.
 */
export function parseJsonl(raw: string, opts: { tolerant?: boolean } = {}): unknown[] {
  const records: unknown[] = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("record is not an object");
      }
      records.push(parsed);
    } catch (err) {
      if (opts.tolerant) continue;
      throw new Error(`corrupt JSONL line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return records;
}

/**
 * Manual integrity scan of an append-only JSONL file: strict parse (fail
 * closed). Used by stores wanting a cheap `verify()` without re-reading
 * semantics.
 */
export async function verifyJsonlFile(file: string): Promise<{ records: number }> {
  const raw = decodeStoredText(await readFile(file));
  return { records: parseJsonl(raw).length };
}

/** Structural record wrapper guard used by JSON stores. */
export function assertRecordVersion(record: unknown, expected: number, label: string): asserts record is Record<string, unknown> {
  if (typeof record !== "object" || record === null) {
    throw new Error(`${label}: record is not an object`);
  }
  const rec = record as Record<string, unknown>;
  if (rec.schemaVersion !== expected) {
    throw new Error(`${label}: unsupported schemaVersion ${String(rec.schemaVersion)}`);
  }
}
export { enforceArtifactRetention, archiveFile } from "./retention.js";
export type { ArtifactRetentionOptions, ArtifactRetentionResult } from "./retention.js";

/** P14-6: typed node error-code check (ENOENT = expected missing file/dir).
 *  Kept local — this package is a zero-dependency base. */
export function isNodeErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === code;
}
