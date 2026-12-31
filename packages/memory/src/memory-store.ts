import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  MemoryEntry,
  MemoryId,
  MemoryScope,
  MemoryStore,
  MemoryType,
} from "@ar/contracts";
import { AgentError, errorInfo } from "@ar/contracts";
import { atomicWriteFile, backupTree, withLock } from "@ar/store-integrity";
import { checkUnsafeMemoryEntry, scanMemoryEntries } from "./security-gate.js";
import { prepareMemoryQuery, memorySearchText } from "./search-text.js";
import { recordUsefulness, type UsefulnessFeedback } from "./usefulness.js";

/** Single JSONL file holding every memory entry (MEMORY-001). */
export const MEMORY_FILE_NAME = "memories.jsonl";

/** Result of `backup()` for the JSONL backend. */
export interface MemoryBackupResult {
  path: string;
  files: number;
  bytes: number;
}

/** Read and parse every entry from a memories.jsonl file (used by the
 *  JSONL → SQLite migration). Missing file yields []. Corrupt lines are
 *  skipped (best-effort recovery), mirroring the store's read path. */
export async function readJsonlEntries(dataDir: string): Promise<MemoryEntry[]> {
  return (await readDocument(dataDir)).entries;
}

interface MemoryDocument {
  bytes: Buffer;
  entries: MemoryEntry[];
  spans: Array<{ start: number; end: number }>;
}

async function readDocument(dataDir: string): Promise<MemoryDocument> {
  const path = join(dataDir, MEMORY_FILE_NAME);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (err) {
    if (isNodeError(err, "ENOENT")) return { bytes: Buffer.alloc(0), entries: [], spans: [] };
    throw new AgentError(errorInfo("INTERNAL_ERROR", `memory store read failed: ${path}`, { cause: err }));
  }
  // Tolerant reads must not turn into destructive rewrites. Keep the raw
  // boundaries of valid rows so edits can preserve every other byte.
  const entries: MemoryEntry[] = [], spans: MemoryDocument["spans"] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let start = 0, lineNumber = 0;
  while (start < bytes.length) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf;
    lineNumber++;
    try {
      const line = decoder.decode(bytes.subarray(start, end));
      if (line.trim() === "") continue;
      const entry = JSON.parse(line) as Partial<MemoryEntry> | null;
      if (typeof entry?.id !== "string" || typeof entry.content !== "string") continue;
      // Older records without a scope are visible only within the session.
      entries.push({ ...(entry as MemoryEntry), scope: entry.scope ?? "session" });
      spans.push({ start, end: bytes[end - 1] === 13 ? end - 1 : end });
    } catch {
      process.stderr.write(`[degraded] memory-store.corrupt-line: invalid record at line ${lineNumber}\n`);
    } finally {
      start = end + 1;
    }
  }
  return { bytes, entries, spans };
}

function isNodeError(err: unknown, code: string): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === code
  );
}

/**
 * MEMORY-001: JSONL file backend for the contracts MemoryStore (dataDir/
 * memories.jsonl, one MemoryEntry per line, §66).
 *
 * - Mutations are atomic: the whole file is rewritten via a temp file +
 *   rename, so a crash never leaves a half-written line (§67 reviewable/
 *   deletable data must survive failures). Single-writer assumption, like
 *   the session and event stores.
 * - remove() is a soft delete: the line stays, `deleted` flips to true and
 *   updatedAt bumps, so memory stays reviewable and recoverable (§67).
 * - A corrupt line is skipped on read (best-effort recovery); it never
 *   fails the store wholesale. RAG/vector search is intentionally absent
 *   (§65: semantic retrieval is Phase 3 and not required for the runtime).
 */
export interface JsonlMemoryStoreOptions {
  /** Directory holding memories.jsonl; created on first write. */
  dataDir: string;
  /** Optional callback fired when a write/update is denied (injection or secret). */
  onSecurityDenied?: (event: { detection: "injection" | "secret"; reasons: string[]; content: string; source: string }) => void;
}

export class JsonlMemoryStore implements MemoryStore {
  private readonly dataDir: string;
  private readonly onSecurityDenied?: JsonlMemoryStoreOptions["onSecurityDenied"];

  constructor(opts: JsonlMemoryStoreOptions) {
    this.dataDir = resolve(opts.dataDir);
    this.onSecurityDenied = opts.onSecurityDenied;
  }

  private filePath(): string {
    return join(this.dataDir, MEMORY_FILE_NAME);
  }

  private readAll(): Promise<MemoryEntry[]> {
    return readJsonlEntries(this.dataDir);
  }

  /** Replace only the selected row, or append one new record. Publish the
   * whole document via atomic rename so readers never see a partial line. */
  private async rewrite(doc: MemoryDocument, index: number, entry: MemoryEntry): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const target = this.filePath();
    const { bytes, spans } = doc;
    const span = spans[index], row = Buffer.from(JSON.stringify(entry));
    const content = span
      ? Buffer.concat([bytes.subarray(0, span.start), row, bytes.subarray(span.end)])
      : Buffer.concat([bytes, Buffer.from(bytes.length && bytes.at(-1) !== 10 ? "\n" : ""), row, Buffer.from("\n")]);
    try {
      await atomicWriteFile(target, content);
    } catch (cause) {
      throw new AgentError(
        errorInfo("INTERNAL_ERROR", `memory store write failed: ${target}`, {
          cause,
        }),
      );
    }
  }

  private lockKey(): string {
    return `memory:jsonl:${this.dataDir}`;
  }

  private static unknownMemory(id: MemoryId, op: string): AgentError {
    return new AgentError(
      errorInfo("INTERNAL_ERROR", `cannot ${op} unknown memory ${id}`),
    );
  }

  /** Task B: scan all persisted entries for injection and secrets. */
  async scanForSecrets(): Promise<Array<{ entry: MemoryEntry; issues: { detection: "injection" | "secret"; reasons: string[] }[] }>> {
    return scanMemoryEntries(await this.readAll());
  }

  /** Upsert: replaces the entry with the same id, otherwise appends.
   *  P2-35: serialized under a per-store lock so concurrent writes cannot
   *  lose updates on the read-modify-write cycle. */
  async write(submitted: MemoryEntry): Promise<void> {
    const entry = structuredClone(submitted);
    const reason = checkUnsafeMemoryEntry(entry, "memory-store");
    if (reason !== null) {
      this.onSecurityDenied?.(reason.event);
      throw new AgentError(errorInfo("SECURITY_DENIED", `memory write blocked: ${reason.message}`));
    }
    await withLock(this.lockKey(), async () => {
      const doc = await readDocument(this.dataDir);
      const index = doc.entries.findIndex((e) => e.id === entry.id);
      await this.rewrite(doc, index, entry);
    });
  }

  /** Returns the entry even when soft-deleted (reviewability, §67). */
  async get(id: MemoryId): Promise<MemoryEntry | undefined> {
    const all = await this.readAll();
    return all.find((e) => e.id === id);
  }

  /**
   * Case-insensitive substring OR token matching (no vector retrieval, §65).
   * Matches when the lowercased query is a substring of content or rendered
   * When/Do/Avoid strategy fields, or when
   * every whitespace-separated query token appears as a whole word in it.
   * Soft-deleted entries never match. `opts.scope` filters by exact scope
   * (scope hierarchy expansion is done by the retrieval layer, P0-4).
   */
  async search(
    query: string,
    opts: { type?: MemoryType; scope?: MemoryScope } = {},
  ): Promise<MemoryEntry[]> {
    if (query.trim() === "") return [];
    const matchesQuery = prepareMemoryQuery(query);
    const all = await this.readAll();
    return all.filter(
      (e) =>
        !e.deleted &&
        (opts.type === undefined || e.type === opts.type) &&
        (opts.scope === undefined || e.scope === opts.scope) &&
        matchesQuery(memorySearchText(e)),
    );
  }

  /** Default excludes soft-deleted entries; `deleted: true` returns only those. */
  async list(opts: { deleted?: boolean; scope?: MemoryScope } = {}): Promise<MemoryEntry[]> {
    const all = await this.readAll();
    return all.filter(
      (e) =>
        (opts.deleted === true ? e.deleted : !e.deleted) &&
        (opts.scope === undefined || e.scope === opts.scope),
    );
  }

  /** Apply feedback to the latest live row under the same lock as edits and
   * deletion. Only usefulness changes; a missing/deleted row is a quiet no-op.
   * This capability is optional on external MemoryStore implementations. */
  async recordUsefulnessFeedback(id: MemoryId, feedback: UsefulnessFeedback): Promise<boolean> {
    return withLock(this.lockKey(), async () => {
      const doc = await readDocument(this.dataDir);
      const index = doc.entries.findIndex((entry) => entry.id === id);
      const current = doc.entries[index];
      if (current === undefined || current.deleted) return false;
      const next = recordUsefulness(current, feedback);
      const reason = checkUnsafeMemoryEntry(next, "memory-store");
      if (reason !== null) {
        this.onSecurityDenied?.(reason.event);
        throw new AgentError(errorInfo("SECURITY_DENIED", `memory update blocked: ${reason.message}`));
      }
      await this.rewrite(doc, index, next);
      return true;
    });
  }

  /** Replaces an existing entry; unknown id fails explicitly.
   *  P2-35: serialized under the same per-store lock as [[write]]. */
  async update(submitted: MemoryEntry): Promise<void> {
    const entry = structuredClone(submitted);
    const reason = checkUnsafeMemoryEntry(entry, "memory-store");
    if (reason !== null) {
      this.onSecurityDenied?.(reason.event);
      throw new AgentError(errorInfo("SECURITY_DENIED", `memory update blocked: ${reason.message}`));
    }
    await withLock(this.lockKey(), async () => {
      const doc = await readDocument(this.dataDir);
      const index = doc.entries.findIndex((e) => e.id === entry.id);
      if (index < 0) throw JsonlMemoryStore.unknownMemory(entry.id, "update");
      await this.rewrite(doc, index, entry);
    });
  }

  /** Soft delete: flips deleted + bumps updatedAt, keeps the line (§67).
   *  P2-35: serialized under the same per-store lock as [[write]]. */
  async remove(id: MemoryId): Promise<void> {
    await withLock(this.lockKey(), async () => {
      const doc = await readDocument(this.dataDir);
      const index = doc.entries.findIndex((e) => e.id === id);
      if (index < 0) throw JsonlMemoryStore.unknownMemory(id, "remove");
      await this.rewrite(doc, index, { ...doc.entries[index]!, deleted: true, updatedAt: Date.now() });
    });
  }

  /**
   * P2-35 backup: copy the whole JSONL store (plus any sibling store files) to
   * `<dataDir>/backups/<stamp>/`. Excludes temp/scratch files and does not
   * back up the `backups` directory itself.
   */
  async backup(opts: { now?: () => Date } = {}): Promise<MemoryBackupResult> {
    const result = await backupTree(this.dataDir, { now: opts.now });
    return { path: result.path, files: result.files, bytes: result.bytes };
  }
}
