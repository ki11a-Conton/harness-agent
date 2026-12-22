/**
 * P2-26 Workspace Change Transaction.
 *
 * For a complex coding task the runtime wants to be able to UNDO a batch of
 * file changes when a later verification step fails, WITHOUT going through a
 * blanket `git reset --hard`. This module gives the runtime a controlled,
 * snapshot-based transaction:
 *
 *   const txn = new WorkspaceChangeTransaction({ root });
 *   await txn.snapshot([{ path: "src/app.ts", content }]);   // capture before-state
 *   // ... agent edits / tool calls happen, or are staged ...
 *   await txn.commit();     // apply the intended end states (all-or-nothing)
 *   // if a later verify step fails:
 *   await txn.rollback();   // restore every touched path to its before-state
 *
 * Design principles (all consistent with the rest of the plan):
 *  - Snapshot is authoritative: each staged path records `before` (captured
 *    from disk) and `after` (the intended end state). Rollback always restores
 *    `before`, so a rollback lands byte-for-byte where the transaction started.
 *  - All-or-nothing commit: each file is written via a temp file + atomic
 *    rename; if any apply fails mid-way, already-applied files are rolled back
 *    before the error propagates. State is only `committed` when every file is
 *    durably applied.
 *  - Path confinement: every path resolves inside `root`. `resolve`+`relative`
 *    are used (never a bare string prefix) so `/tmp/ws2` and `/tmp/ws` never
 *    collide. Symlinks are rejected to avoid writing through an escape.
 *  - Deterministic / testable: pure file I/O over a temp root; no git, no
 *    network, no clock-dependent ordering.
 *
 * The transaction is a COORDINATION PRIMITIVE, not a security boundary. Actual
 * write-tool policy (allow/ask/deny per path) stays in the orchestrator + the
 * P2-27 write safety guard; this module only arranges *which* files a batch of
 * work will mutate and how to revert them.
 */
import { constants, promises as fs } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { assertWritableUtf8, withFileLocks } from "./file-coordination.js";
import { canonicalizePath } from "@ar/security";

/** Immutable before/after state of a single file path. */
export type FileSnapshot =
  | { exists: true; content: string; bytes: number; mode?: number }
  | { exists: false };

export type ChangeKind = "create" | "write" | "edit" | "delete";

export interface StagedChange {
  /** Path as given by the agent (may be relative; resolved against root). */
  path: string;
  /** Fully-resolved absolute path (guaranteed inside root). */
  absolutePath: string;
  kind: ChangeKind;
  before: FileSnapshot;
  after: FileSnapshot;
}

export type TransactionState = "open" | "committed" | "rolled_back";

/** Intent produced by `snapshot()`: the path and the desired end content. */
export interface ChangePlan {
  path: string;
  /** When set, the path should end up with this content. When omitted, the
   *  path should be deleted (delete). */
  content?: string;
}

export interface TransactionCommitResult {
  state: TransactionState;
  applied: string[];
}

export interface WorkspaceChangeTransactionOptions {
  root: string;
  /** Optional label for diagnostics / error messages (e.g. the turn id). */
  rootLabel?: string;
  encoding?: BufferEncoding;
}

/** Thrown when a path in the transaction resolves outside the workspace root. */
export class OutOfBoundsError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`path escapes workspace root: ${path}`);
    this.name = "OutOfBoundsError";
    this.path = path;
  }
}

/** Thrown when a path in the transaction is a directory (not a file). */
export class NotAFileError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`transaction target is not a regular file: ${path}`);
    this.name = "NotAFileError";
    this.path = path;
  }
}

/** Thrown when a commit partially fails; carries which paths were applied. */
export class TransactionApplyError extends Error {
  readonly applied: string[];
  constructor(message: string, applied: string[]) {
    super(message);
    this.name = "TransactionApplyError";
    this.applied = applied;
  }
}

/** Node's encoders accept truncated hex/base64 and narrow non-ASCII code
 * units silently. The staged size and intended content must describe the
 * bytes that writeFile will commit. */
function encodedSize(content: string, encoding: BufferEncoding): number {
  if (encoding === "utf8" || encoding === "utf-8") {
    assertWritableUtf8(content);
    return Buffer.byteLength(content);
  }
  const invalid = () => new Error(`transaction cannot losslessly encode the staged content as ${encoding}`);
  if (encoding === "hex") {
    if (content.length % 2 !== 0 || /[^0-9a-f]/i.test(content)) throw invalid();
    return content.length / 2;
  }
  if (encoding === "base64" || encoding === "base64url") {
    const compact = content.replace(/[ \t\r\n\f\v]/g, "");
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) throw invalid();
    const padding = compact.indexOf("=");
    const symbols = padding < 0 ? compact.length : padding;
    if (symbols % 4 === 1 || (padding >= 0 && compact.length % 4 !== 0)) throw invalid();
    return Math.floor(symbols * 3 / 4);
  }
  const bytes = Buffer.from(content, encoding);
  if (bytes.toString(encoding) !== content) throw invalid();
  return bytes.length;
}

export class WorkspaceChangeTransaction {
  private readonly root: string;
  private readonly rootLabel: string;
  private readonly encoding: BufferEncoding;
  private readonly canonicalRoot: string;
  private readonly changes: StagedChange[] = [];
  private pending: Promise<void> = Promise.resolve();
  private _state: TransactionState = "open";

  constructor(opts: WorkspaceChangeTransactionOptions) {
    this.root = resolve(opts.root);
    this.rootLabel = opts.rootLabel ?? this.root;
    this.encoding = opts.encoding ?? "utf8";
    this.canonicalRoot = resolve(canonicalizePath(this.root, { cwd: this.root }));
  }

  get state(): TransactionState {
    return this._state;
  }

  get rootDir(): string {
    return this.root;
  }

  entries(): readonly StagedChange[] {
    return this.changes.map(change => ({ ...change, before: { ...change.before }, after: { ...change.after } }));
  }

  // Serialize lifecycle calls before choosing path locks. Otherwise a commit
  // can choose an empty or incomplete lock set while a snapshot is in flight.
  private inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation);
    // A failed operation still releases the next caller.
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Resolve a maybe-relative path against root and verify containment. */
  resolveInside(p: string): string {
    if (typeof p !== "string" || p.length === 0) {
      throw new OutOfBoundsError(p);
    }
    const abs = isAbsolute(p) ? resolve(p) : resolve(this.root, p);
    const rel = relative(this.root, abs);
    if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
      throw new OutOfBoundsError(p);
    }
    return abs;
  }

  /** Preserve the chosen root identity and reject links at every child component.
   * Rechecked for reads/writes/deletes; this is not an OS sandbox against an
   * arbitrary external writer racing after the final filesystem check. */
  private async checkedPath(p: string): Promise<string> {
    const abs = this.resolveInside(p);
    const currentRoot = resolve(canonicalizePath(this.root, { cwd: this.root }));
    const identity = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
    if (identity(currentRoot) !== identity(this.canonicalRoot)) throw new OutOfBoundsError(p);
    const target = resolve(this.canonicalRoot, relative(this.root, abs));
    let current = this.canonicalRoot;
    for (const part of relative(this.canonicalRoot, target).split(sep)) {
      current = resolve(current, part);
      let info;
      try { info = await fs.lstat(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
      if (info.isSymbolicLink()) throw new OutOfBoundsError(p);
      if (current !== target && !info.isDirectory()) throw new NotAFileError(current);
    }
    return target;
  }

  /** Capture the current on-disk state of a single file. */
  private async readSnapshot(p: string): Promise<FileSnapshot> {
    const actual = await this.checkedPath(p);
    let stat;
    try {
      stat = await fs.lstat(actual, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
      throw err;
    }
    if (!stat.isFile()) throw new NotAFileError(p);
    const file = await fs.open(actual, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new NotAFileError(p);
      const sameVersion = (other: typeof opened) =>
        other.dev === opened.dev && other.ino === opened.ino && other.mode === opened.mode &&
        other.size === opened.size && other.mtimeNs === opened.mtimeNs && other.ctimeNs === opened.ctimeNs;
      const bytes = await file.readFile();
      const content = bytes.toString(this.encoding);
      if (!Buffer.from(content, this.encoding).equals(bytes)) throw new Error(`transaction cannot losslessly decode ${p} as ${this.encoding}`);
      await this.checkedPath(p);
      // Recheck the path as well as the open file. A rename can leave the
      // descriptor readable even though rollback would target a different file.
      const linked = await fs.lstat(actual, { bigint: true });
      if (!sameVersion(stat) || !sameVersion(linked) || BigInt(bytes.length) !== opened.size)
        throw new Error(`transaction source changed during snapshot: ${p}`);
      return { exists: true, content, bytes: bytes.length, mode: Number(opened.mode & 0o777n) };
    } finally { await file.close(); }
  }

  /**
   * Record an intent to change a set of paths. Stage is "open": nothing is
   * written yet. Each path's before-state is captured from disk at this point,
   * so a later rollback restores exactly what was there before this batch.
   *
   * Throws if staging after the transaction was committed / rolled back.
   */
  async snapshot(plans: readonly ChangePlan[]): Promise<this> {
    const captured = plans.map(plan => ({ ...plan }));
    return this.inOrder(() => this.stage(captured));
  }

  private async stage(plans: readonly ChangePlan[]): Promise<this> {
    this.assertOpen();
    return withFileLocks(plans.map((plan) => this.resolveInside(plan.path)), undefined, async () => {
      const staged: StagedChange[] = [];
      for (const plan of plans) {
        const abs = this.resolveInside(plan.path);
        const bytes = plan.content === undefined ? 0 : encodedSize(plan.content, this.encoding);
        const before = await this.readSnapshot(abs);
        const kind: ChangeKind =
          !before.exists && plan.content !== undefined
            ? "create"
            : !before.exists && plan.content === undefined
              ? "delete"
              : before.exists && plan.content === undefined
                ? "delete"
                : "write";
        const after: FileSnapshot =
          plan.content === undefined
            ? { exists: false }
            : { exists: true, content: plan.content, bytes, ...(before.exists ? { mode: before.mode } : {}) };
        // Deletes that target a path which does not exist are no-ops; still record
        // them so rollback remains consistent (it restores "absent" → nothing).
        staged.push({ path: plan.path, absolutePath: abs, kind, before, after });
      }
      this.changes.push(...staged);
      return this;
    });
  }

  /**
   * Apply every staged change. All-or-nothing: files are written via a temp
   * file + atomic rename. Deletes follow independent writes and precede later
   * writes to the same path. On failure, applied changes are rolled back and a
   * TransactionApplyError (carrying the applied set) is thrown.
   */
  async commit(): Promise<TransactionCommitResult> {
    return this.inOrder(() => this.applyChanges());
  }

  private async applyChanges(): Promise<TransactionCommitResult> {
    this.assertOpen();
    // Keep the intended-after / authoritative-before contract: acquiring the
    // cooperative locks does not make the snapshot an implicit CAS condition.
    return withFileLocks(this.changes.map((change) => change.absolutePath), undefined, async () => {
      const applied: StagedChange[] = [];
      try {
        // Defer deletes until independent writes succeed. A later write to a
        // potentially equivalent name must follow its delete. Folding here
        // affects order only: each operation still uses its actual path.
        const deletedPaths = new Set<string>();
        const writes: StagedChange[] = [], deferred: StagedChange[] = [];
        for (const change of this.changes) {
          const key = change.absolutePath.normalize("NFD").toLowerCase();
          if (!change.after.exists) deletedPaths.add(key);
          const group = deletedPaths.has(key) ? deferred : writes;
          group.push(change);
        }
        for (const change of [...writes, ...deferred]) {
          if (change.after.exists) {
            await this.writeAtomic(change.absolutePath, change.after.content, change.after.mode);
          } else {
            await fs.rm(await this.checkedPath(change.absolutePath), { force: true });
          }
          applied.push(change);
        }
      } catch (err) {
        // Best-effort: undo what we already applied, then rethrow.
        const rollbackErr = await this.tryRollbackApplied(applied);
        this._state = "open";
        throw new TransactionApplyError(
          `commit failed after ${applied.length} applied file(s)${rollbackErr ? `; rollback error: ${rollbackErr}` : ""}: ${err instanceof Error ? err.message : String(err)}`,
          applied.map(change => change.absolutePath),
        );
      }
      this._state = "committed";
      return { state: this._state, applied: applied.map(change => change.absolutePath) };
    });
  }

  /** Revert every staged path to its before-state. Safe to call while open. */
  async rollback(): Promise<void> {
    return this.inOrder(() => this.revertChanges());
  }

  private async revertChanges(): Promise<void> {
    if (this._state === "rolled_back") return;
    return withFileLocks(this.changes.map((change) => change.absolutePath), undefined, async () => {
      const err = await this.tryRollbackApplied(this.changes);
      if (err) throw err;
      this._state = "rolled_back";
    });
  }

  private async tryRollbackApplied(applied: readonly StagedChange[]): Promise<Error | null> {
    let firstErr: Error | null = null;
    for (const change of [...applied].reverse()) {
      try {
        await this.restore(change.before, change.absolutePath);
      } catch (e) {
        if (!firstErr) firstErr = e instanceof Error ? e : new Error(String(e));
      }
    }
    return firstErr;
  }

  /** Restore a single path to a target snapshot. */
  private async restore(snap: FileSnapshot, p: string): Promise<void> {
    if (snap.exists) {
      await this.writeAtomic(p, snap.content, snap.mode);
    } else {
      await fs.rm(await this.checkedPath(p), { force: true });
    }
  }

  /** Write content atomically: temp file in the same dir, then rename. */
  private async writeAtomic(p: string, content: string, mode?: number): Promise<void> {
    if (this.encoding === "utf8" || this.encoding === "utf-8") assertWritableUtf8(content);
    const target = await this.checkedPath(p);
    const dir = dirname(target);
    await fs.mkdir(dir, { recursive: true });
    await this.checkedPath(p);
    const tmp = resolve(dir, `.ar-txn-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    let createdTmp = false;
    try {
      const file = await fs.open(tmp, "wx", mode ?? 0o666);
      createdTmp = true;
      try {
        await file.writeFile(content, this.encoding);
        if (mode !== undefined && process.platform !== "win32") await file.chmod(mode);
        await file.sync();
      } finally { await file.close(); }
      // Windows EPERM: the destination file may still be held by the
      // filesystem (antivirus, indexing). Retry the rename with backoff.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await this.checkedPath(p);
          await fs.rename(tmp, target);
          return;
        } catch (rerr) {
          if (attempt < 4) await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          else throw rerr;
        }
      }
    } catch (err) {
      // P14-6: tmp cleanup is best-effort — a failure is reported, never silent.
      if (createdTmp) await this.checkedPath(tmp).then(() => fs.rm(tmp, { force: true })).catch((cleanupErr) =>
        process.stderr.write(`[degraded] transaction.tmp-cleanup: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}\n`),
      );
      throw err;
    }
  }

  private assertOpen(): void {
    if (this._state !== "open") {
      throw new Error(
        `transaction is already ${this._state} (root: ${this.rootLabel}); snapshot/commit only while open`,
      );
    }
  }
}
