import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentId,
  ApprovalDecision,
  ApprovalDecisionRecord,
  ApprovalDecisionValue,
  ApprovalId,
  ApprovalRequest,
  ApprovalResolver,
  ApprovalScope,
  ApprovalStore,
  PendingApproval,
  SessionId,
} from "@ar/contracts";
import { approvalDecisionRecord, isApprovalScope, newApprovalId, RealTimer, type Timer } from "@ar/contracts";

export type { PendingApproval };

interface PendingEntry {
  request: ApprovalRequest;
  preview(value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision;
  commit(prepared: ApprovalDecision): ApprovalDecision;
  /** Idempotent: first call settles; later calls return the existing decision. */
  settle(value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision;
  wait(signal: AbortSignal): Promise<ApprovalDecision>;
}

function createPendingEntry(request: ApprovalRequest, now: () => number, timer: Timer): PendingEntry {
  let resolveWait!: (d: ApprovalDecision) => void;
  let settled = false;
  let decision: ApprovalDecision | undefined;
  const waitPromise = new Promise<ApprovalDecision>((resolve) => {
    resolveWait = resolve;
  });

  function preview(value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision {
    if (settled && decision !== undefined) return { ...decision };
    const decidedAt = now();
    const expired = decidedAt > request.expiresAt;
    return {
      id: request.id,
      value: expired && value === "allow" ? "expired" : value,
      decidedAt,
      ...(decidedBy !== undefined ? { decidedBy } : {}),
    };
  }
  function commit(prepared: ApprovalDecision): ApprovalDecision {
    if (settled && decision !== undefined) return { ...decision };
    decision = { ...prepared };
    settled = true;
    resolveWait(decision);
    return { ...decision };
  }
  function settle(value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision {
    return commit(preview(value, decidedBy));
  }

  function wait(signal: AbortSignal): Promise<ApprovalDecision> {
    if (signal.aborted) {
      return Promise.resolve(settle("cancelled"));
    }
    const onAbort = () => settle("cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    const delay = request.expiresAt - now();
    const expiry = timer.schedule(() => settle("expired"), Math.max(0, delay));
    return waitPromise.then(result => ({ ...result })).finally(() => {
      expiry.cancel();
      signal.removeEventListener("abort", onAbort);
    });
  }

  return { get request() { return structuredClone(request); }, settle, wait, preview, commit };
}

export class InMemoryApprovalStore implements ApprovalStore {
  private pending = new Map<ApprovalId, PendingEntry>();
  /** Append-only decision audit log (P2-44): never deleted, survives via listDecisions. */
  private readonly decisions: ApprovalDecisionRecord[] = [];
  private readonly now: () => number;
  private readonly timer: Timer;

  constructor(now: () => number = Date.now, timer: Timer = new RealTimer(now)) {
    this.now = now;
    this.timer = timer;
  }

  private record(entry: PendingEntry, decision: ApprovalDecision): void {
    this.decisions.push(approvalDecisionRecord(entry.request, decision));
  }

  create(request: ApprovalRequest): PendingEntry {
    if (this.pending.has(request.id) || this.decisions.some(d => d.id === request.id)) {
      throw new Error(`approval already exists: ${request.id}`);
    }
    const entry = createPendingEntry(structuredClone(request), this.now, this.timer);
    this.pending.set(request.id, entry);
    return entry;
  }

  /** Returns the final decision (may be "expired" if already past expiresAt). */
  resolve(id: ApprovalId, value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision {
    return this.commitResolution(id, this.prepareResolution(id, value, decidedBy));
  }

  prepareResolution(id: ApprovalId, value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision {
    const entry = this.pending.get(id);
    if (!entry) throw new Error(`unknown or already-resolved approval: ${id}`);
    return entry.preview(value, decidedBy);
  }

  commitResolution(id: ApprovalId, prepared: ApprovalDecision): ApprovalDecision {
    const entry = this.pending.get(id);
    if (!entry) throw new Error(`unknown or already-resolved approval: ${id}`);
    const d = entry.commit(prepared);
    this.record(entry, d);
    this.pending.delete(id);
    return d;
  }

  cancelAll(sessionId: SessionId): void {
    for (const [id, entry] of this.pending) {
      if (entry.request.sessionId === sessionId) {
        const d = entry.settle("cancelled");
        this.record(entry, d);
        this.pending.delete(id);
      }
    }
  }

  listPending(sessionId?: SessionId): ApprovalRequest[] {
    return [...this.pending.values()]
      .map((e) => e.request)
      .filter((r) => sessionId === undefined || r.sessionId === sessionId);
  }

  /** P2-44 audit: append-only decision log, optionally filtered by session. */
  listDecisions(sessionId?: SessionId): ApprovalDecisionRecord[] {
    return this.decisions.filter(
      (d) => sessionId === undefined || d.sessionId === sessionId,
    ).map(row => structuredClone(row));
  }
}

export interface StoreApprovalResolverOptions {
  expiresAfterMs?: number;
  now?: () => number;
}

/** ApprovalResolver backed by an ApprovalStore. */
export class StoreApprovalResolver implements ApprovalResolver {
  private readonly store: ApprovalStore;
  private readonly expiresAfterMs: number;
  private readonly now: () => number;

  constructor(store: ApprovalStore, opts: StoreApprovalResolverOptions = {}) {
    this.store = store;
    this.expiresAfterMs = opts.expiresAfterMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  createApprovalRequest(input: {
    sessionId: SessionId;
    agentId: AgentId;
    action: string;
    target: string;
    reason: string;
    policyRule?: string;
    /** Decision scope (P2-44); defaults to "one_call". */
    scope?: ApprovalScope;
    expiresAt?: number;
  }): ApprovalRequest {
    return {
      id: newApprovalId(),
      ...(input.policyRule !== undefined ? { policyRule: input.policyRule } : {}),
      scope: isApprovalScope(input.scope) ? input.scope : ("one_call" as const),
      sessionId: input.sessionId,
      agentId: input.agentId,
      action: input.action,
      target: input.target,
      reason: input.reason,
      createdAt: this.now(),
      expiresAt: input.expiresAt ?? this.now() + this.expiresAfterMs,
    };
  }

  async resolve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision> {
    const { id, sessionId } = request;
    const entry = this.store.create(request);
    const decision = await entry.wait(signal);
    // Abort and expiry settle the waiter itself. Commit those outcomes through
    // the store too, so a disconnected browser cannot leave an orphan pending
    // approval (and its decision survives a host restart).
    if (this.store.listPending(sessionId).some(pending => pending.id === id)) {
      return this.store.resolve(id, decision.value, decision.decidedBy);
    }
    return decision;
  }
}

/**
 * Durable approval store (P2-44).
 *
 * Persists pending approval requests and the append-only decision audit log to
 * a JSON file, so a process restart does NOT lose an outstanding approval
 * request nor any resolved decision. On construction it re-hydrates from disk:
 * pending requests are re-enumerable and re-resolvable, and the audit log is
 * reloaded unchanged.
 *
 * A live waiter on a promise cannot survive a process death; what CAN survive —
 * and what this store guarantees — is the request itself and every decision.
 * The host re-surfaces a re-hydrated pending request via {@link listPending} and
 * resolves it as normal; the decision is appended to the same audit log that
 * already existed before the crash.
 */
interface DurableApprovalFile {
  version: 1;
  pending: ApprovalRequest[];
  decisions: ApprovalDecisionRecord[];
}

function approvalStoreFile(raw: string): DurableApprovalFile {
  try {
    const data: unknown = JSON.parse(raw);
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("record is not an object");
    const file = data as Record<string, unknown>;
    // Older valid files had no version marker. Preserve their requests and
    // audit records, then write the current version on the next real mutation.
    if (file.version !== undefined && file.version !== 1) throw new Error(`unsupported version ${String(file.version)}`);
    if (!Array.isArray(file.pending) || !Array.isArray(file.decisions)) throw new Error("pending and decisions must be arrays");
    const seen = new Set<string>();
    function record(value: unknown, kind: string): Record<string, unknown> {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${kind} is not an object`);
      const entry = value as Record<string, unknown>;
      for (const key of ["id", "sessionId", "agentId", "action", "target"]) {
        if (typeof entry[key] !== "string" || entry[key].length === 0) throw new Error(`${kind} has invalid ${key}`);
      }
      if (seen.has(entry.id as string)) throw new Error(`duplicate approval id ${String(entry.id)}`);
      seen.add(entry.id as string);
      return entry;
    }
    const pending = file.pending.map((value) => {
      const entry = record(value, "pending request");
      if (typeof entry.reason !== "string") throw new Error("pending request has invalid reason");
      for (const key of ["createdAt", "expiresAt"]) {
        if (typeof entry[key] !== "number" || !Number.isFinite(entry[key])) throw new Error(`pending request has invalid ${key}`);
      }
      if (entry.scope !== undefined && !isApprovalScope(entry.scope)) throw new Error("pending request has invalid scope");
      return entry as unknown as ApprovalRequest;
    });
    const decisions = file.decisions.map((value) => {
      const entry = record(value, "decision record");
      if (!["allow", "deny", "expired", "cancelled"].includes(String(entry.value))) throw new Error("decision record has invalid value");
      if (typeof entry.decidedAt !== "number" || !Number.isFinite(entry.decidedAt)) throw new Error("decision record has invalid decidedAt");
      if (entry.scope !== undefined && !isApprovalScope(entry.scope)) throw new Error("decision record has invalid scope");
      if (entry.expired !== undefined && entry.expired !== (entry.value === "expired")) throw new Error("decision record has invalid expired flag");
      return { ...entry, scope: entry.scope ?? "one_call", expired: entry.value === "expired" } as unknown as ApprovalDecisionRecord;
    });
    return { version: 1, pending, decisions };
  } catch (err) {
    throw new Error(`corrupt or unsupported approval store: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export class DurableApprovalStore implements ApprovalStore {
  private readonly inner: InMemoryApprovalStore;
  private readonly filePath: string;
  private readonly pending = new Map<ApprovalId, ApprovalRequest>();
  private decisions: ApprovalDecisionRecord[] = [];
  private readonly now: () => number;

  constructor(filePath: string, opts: { now?: () => number } = {}) {
    this.filePath = filePath;
    this.now = opts.now ?? Date.now;
    this.inner = new InMemoryApprovalStore(this.now);
    let raw: string | undefined;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      raw = undefined; // no file yet — fresh store
    }
    if (raw !== undefined) {
      const data = approvalStoreFile(raw);
      for (const request of data.pending) this.pending.set(request.id, request);
      this.decisions = data.decisions;
    }
    // Re-create re-hydrated requests inside the live inner store so they are
    // resolvable again.
    for (const request of this.pending.values()) {
      try {
        this.inner.create(request);
      } catch (err) {
        // P14-6: idempotent re-hydration — the request is already present.
        // An unexpected failure is reported, never silent.
        process.stderr.write(`[degraded] approval.rehydrate: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  /** Full stop: append the pending request to durable state and start waiting. */
  create(request: ApprovalRequest): PendingEntry {
    if (this.pending.has(request.id) || this.decisions.some(d => d.id === request.id)) {
      throw new Error(`approval already exists: ${request.id}`);
    }
    request = structuredClone(request);
    this.persist({ version: 1, pending: [...this.pending.values(), request], decisions: this.decisions });
    const entry = this.inner.create(request);
    this.pending.set(request.id, request);
    return entry;
  }

  resolve(id: ApprovalId, value: ApprovalDecisionValue, decidedBy?: string): ApprovalDecision {
    const request = this.pending.get(id);
    if (request === undefined) throw new Error(`unknown or already-resolved approval: ${id}`);
    const prepared = this.inner.prepareResolution(id, value, decidedBy);
    const nextDecisions = [...this.decisions, approvalDecisionRecord(request, prepared)];
    this.persist({ version: 1, pending: [...this.pending.values()].filter((r) => r.id !== id), decisions: nextDecisions });
    // Persist before publishing an allow decision or changing live pending
    // state. A filesystem failure leaves the original waiter and request intact.
    this.decisions = nextDecisions;
    this.pending.delete(id);
    return this.inner.commitResolution(id, prepared);
  }

  cancelAll(sessionId: SessionId): void {
    const toCancel = [...this.pending.values()].filter((r) => r.sessionId === sessionId);
    if (toCancel.length === 0) return;
    for (const r of toCancel) {
      this.resolve(r.id, "cancelled");
    }
  }

  listPending(sessionId?: SessionId): ApprovalRequest[] {
    return [...this.pending.values()].filter(
      (r) => sessionId === undefined || r.sessionId === sessionId,
    ).map(row => structuredClone(row));
  }

  /** P2-44 audit: append-only decision log, optionally filtered by session. */
  listDecisions(sessionId?: SessionId): ApprovalDecisionRecord[] {
    return this.decisions.filter(
      (d) => sessionId === undefined || d.sessionId === sessionId,
    ).map(row => structuredClone(row));
  }

  private persist(data: DurableApprovalFile = {
      version: 1,
      pending: [...this.pending.values()],
      decisions: this.decisions,
    }): void {
    // P1-3: atomic write — write a temp sibling then rename over the target,
    // so a crash mid-write never leaves a truncated store. Parent dir is
    // created first (the store owns the file path).
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data), "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.filePath);
    if (process.platform !== "win32") {
      const directory = openSync(dir, "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  }
}

export type { ApprovalRequest, ApprovalDecision, ApprovalDecisionValue, ApprovalId, ApprovalScope };
