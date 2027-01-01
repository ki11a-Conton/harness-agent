import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CHECKPOINT_SCHEMA_VERSION,
  parseCheckpointRecord,
  type CheckpointData,
  type CheckpointStore,
  type SessionId,
} from "@ar/contracts";
import { atomicWriteFile, withLock } from "@ar/store-integrity";

/**
 * P1-3 Durable Checkpoint Store.
 *
 * Layout under dataDir (mirrors the session/event store conventions):
 *   checkpoints/<sessionId>/
 *     <checkpointId>.json     one self-contained checkpoint record
 *     latest.json             pointer to the most recent VALID checkpoint
 *
 * Integrity rules:
 * - Every written record is verified by reading it back before it can become
 *   the latest pointer, so a torn or bad write never displaces the last good
 *   checkpoint ("bad checkpoint must not overwrite the last good one").
 * - `loadLatest` trusts `latest.json` only after a full validation
 *   (JSON shape + schemaVersion + checksum); on any failure it falls back to
 *   scanning the session directory for the newest VALID checkpoint.
 * - `list` returns only valid checkpoints, newest first; corrupted files are
 *   skipped, not thrown.
 * - Single-writer assumption: one process writes a given session (same
 *   contract as JSONLSessionStore).
 */

export type CheckpointStoreErrorCode =
  | "UNSAFE_ID"
  | "CORRUPT_RECORD"
  | "UNSUPPORTED_SCHEMA"
  | "IO_ERROR";

export class CheckpointStoreError extends Error {
  readonly code: CheckpointStoreErrorCode;

  constructor(code: CheckpointStoreErrorCode, message: string) {
    super(message);
    this.name = "CheckpointStoreError";
    this.code = code;
  }
}

const LATEST_FILE = "latest.json";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function assertSafeId(id: string): void {
  if (id.length === 0 || !SAFE_ID.test(id)) {
    throw new CheckpointStoreError(
      "UNSAFE_ID",
      `unsafe session id ${JSON.stringify(id)}: must match [A-Za-z0-9_-]+`,
    );
  }
}

function isNodeError(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === code;
}

export interface DurableCheckpointStoreOptions {
  dataDir: string;
}

export class DurableCheckpointStore implements CheckpointStore {
  private readonly root: string;

  constructor(opts: DurableCheckpointStoreOptions) {
    this.root = resolve(opts.dataDir);
  }

  private sessionDir(sessionId: SessionId): string {
    return join(this.root, "checkpoints", sessionId);
  }

  private checkpointFile(sessionId: SessionId, checkpointId: string): string {
    return join(this.sessionDir(sessionId), `${checkpointId}.json`);
  }

  private latestFile(sessionId: SessionId): string {
    return join(this.sessionDir(sessionId), LATEST_FILE);
  }

  private async readValidated(
    file: string, sessionId: SessionId, checkpointId?: string,
  ): Promise<CheckpointData | undefined> {
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) return undefined;
      throw new CheckpointStoreError("IO_ERROR", `read failed for ${file}: ${String(err)}`);
    }
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
    return parseCheckpointRecord(raw, sessionId, checkpointId);
  }

  private async writeAtomic(file: string, raw: string): Promise<void> {
    // P2-35: durable atomic write (temp + fsync + rename over target) via the
    // shared primitive. The previous rm(target) before rename opened a window
    // where the target was momentarily absent; rename-over is atomic.
    try {
      await atomicWriteFile(file, raw);
    } catch (err) {
      throw new CheckpointStoreError("IO_ERROR", `write failed for ${file}: ${String(err)}`);
    }
  }

  async save(checkpoint: CheckpointData): Promise<void> {
    if (checkpoint.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
      throw new CheckpointStoreError(
        "UNSUPPORTED_SCHEMA",
        `unsupported checkpoint schemaVersion ${String(checkpoint.schemaVersion)}`,
      );
    }
    const { sessionId, checkpointId } = checkpoint;
    assertSafeId(sessionId);
    assertSafeId(checkpointId);
    if (checkpointId.toLowerCase() === "latest") {
      throw new CheckpointStoreError("UNSAFE_ID", "reserved checkpoint id");
    }
    // Serialize before yielding to either the file lock or the filesystem.
    // The caller may immediately reuse the mutable working state.
    const raw = JSON.stringify(checkpoint, null, 2);
    const snapshot = parseCheckpointRecord(raw, sessionId, checkpointId);
    if (!snapshot) {
      throw new CheckpointStoreError("CORRUPT_RECORD", `checkpoint ${checkpointId} checksum mismatch before write`);
    }

    const dir = this.sessionDir(sessionId);
    const file = this.checkpointFile(sessionId, checkpointId);
    await withLock("checkpoint:" + dir, async () => {
      await mkdir(dir, { recursive: true });
      const existing = await this.readValidated(file, sessionId, checkpointId);
      if (existing) {
        if (existing.checksum === snapshot.checksum) return;
        throw new CheckpointStoreError("CORRUPT_RECORD", `conflicting checkpoint ${checkpointId}`);
      }
      await this.writeAtomic(file, raw);
      const verified = await this.readValidated(file, sessionId, checkpointId);
      if (verified?.checksum !== snapshot.checksum) {
        throw new CheckpointStoreError("CORRUPT_RECORD", `checkpoint ${checkpointId} did not validate on read-back`);
      }
      await this.writeAtomic(this.latestFile(sessionId), raw);
    });
  }

  async loadLatest(sessionId: SessionId): Promise<CheckpointData | undefined> {
    assertSafeId(sessionId);

    const latest = await this.readValidated(this.latestFile(sessionId), sessionId);
    if (latest !== undefined) return latest;

    return (await this.list(sessionId))[0];
  }

  async list(sessionId: SessionId): Promise<CheckpointData[]> {
    assertSafeId(sessionId);
    const dir = this.sessionDir(sessionId);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err) {
      if (isNodeError(err, "ENOENT")) return [];
      throw new CheckpointStoreError("IO_ERROR", `list failed for ${dir}: ${String(err)}`);
    }
    const checkpoints: CheckpointData[] = [];
    for (const entry of entries) {
      if (entry === LATEST_FILE || !entry.endsWith(".json")) continue;
      const checkpoint = await this.readValidated(join(dir, entry), sessionId, entry.slice(0, -5));
      if (checkpoint !== undefined) checkpoints.push(checkpoint);
    }
    // Journal progress survives wall-clock rollback. The timestamp breaks
    // ties for checkpoints taken at the same position in the journal.
    checkpoints.sort((a, b) => b.lastEventSequence - a.lastEventSequence || b.createdAt - a.createdAt);
    return checkpoints;
  }
}