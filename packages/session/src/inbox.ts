import { join } from "node:path";
import type {
  AdmittedPrompt,
  InboxStore,
  PromptId,
  PromptKind,
  SessionId,
  TurnId,
} from "@ar/contracts";
import { newPromptId } from "@ar/contracts";
import { backupTree, withLock } from "@ar/store-integrity";
import { JSONLQueue } from "./jsonl-queue.js";
import { SessionStoreError } from "./session-store.js";

/**
 * Session inbox (plan.md Phase 1 Issue 3 / Phase 5.3).
 *
 * User input arriving while a turn is running is ADMITTED first, then routed:
 * steer → injected into the running turn at the next safe boundary; followup
 * → queued for a new turn after the current one ends. The two kinds never
 * share one queue.
 */
export class SessionInbox {
  constructor(private readonly store: InboxStore) {}

  /** Admit user input; the runtime drains `steer` prompts, the host drains
   *  `followup` prompts to start new turns. */
  async admit(
    sessionId: SessionId,
    text: string,
    kind: PromptKind = "followup",
    now: () => number = Date.now,
  ): Promise<AdmittedPrompt> {
    const prompt: AdmittedPrompt = {
      id: newPromptId(),
      sessionId,
      text,
      kind,
      status: "pending",
      admittedAt: now(),
    };
    await this.store.admit(prompt);
    return prompt;
  }

  async listPending(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.store.listPending(sessionId);
  }

  /** Next follow-up prompt for the outer loop, or undefined when the queue is
   *  empty. Promoted so a crashed host does not re-start the same turn. */
  async nextFollowup(sessionId: SessionId): Promise<AdmittedPrompt | undefined> {
    if (this.store.claimNextFollowup) return this.store.claimNextFollowup(sessionId);
    // Legacy adapters can only serialize competing host calls within this process.
    return withLock("next-followup:" + sessionId, async () => {
      const pending = await this.store.listPending(sessionId);
      const followup = pending.find(p => p.kind === "followup");
      if (!followup) return;
      await this.store.markPromoted(followup.id);
      return { ...followup, status: "promoted" };
    });
  }

  /** Mark a prompt consumed (its message was appended to the session). */
  async consume(id: PromptId): Promise<void> {
    await this.store.markConsumed(id);
  }
}

/** Pending work reserves capacity until a steer is consumed. A promoted
 * followup already owns a running turn and no longer occupies the queue. */
function occupiesPendingCapacity(prompt: AdmittedPrompt): boolean {
  return prompt.status === "pending" || (prompt.kind === "steer" && prompt.status === "promoted");
}

type Prompts = ReadonlyMap<string, AdmittedPrompt>;

function admit(rows: Prompts, prompt: AdmittedPrompt, limit: number): AdmittedPrompt {
  if (rows.has(prompt.id)) throw new SessionStoreError("DUPLICATE_PROMPT", "duplicate prompt " + prompt.id);
  let pending = 0;
  for (const row of rows.values()) if (occupiesPendingCapacity(row)) pending++;
  if (pending >= limit) {
    throw new SessionStoreError("QUEUE_FULL", `inbox full: ${pending} queued prompts exceed maxPending ${limit}`);
  }
  return prompt;
}

function lookup(rows: Prompts, id: PromptId): AdmittedPrompt {
  const prompt = rows.get(id);
  if (!prompt) throw new SessionStoreError("UNKNOWN_PROMPT", "unknown prompt " + id);
  return prompt;
}

// P38.3: retries preserve the first transition time and never resurrect
// consumed work. A conflicting binding remains an error even after consumption.
function promote(prompt: AdmittedPrompt, turnId?: TurnId): AdmittedPrompt | undefined {
  if (turnId !== undefined && prompt.promotedTurnId !== undefined && prompt.promotedTurnId !== turnId) {
    throw new SessionStoreError("PROMOTION_CONFLICT",
      `prompt ${prompt.id} already bound to turn ${prompt.promotedTurnId}; refusing lineage rewrite to ${turnId}`);
  }
  if (prompt.status === "consumed") return;
  if (prompt.status === "promoted" && (turnId === undefined || prompt.promotedTurnId === turnId)) return;
  return { ...prompt, status: "promoted", promotedAt: prompt.promotedAt ?? Date.now(),
    ...(turnId === undefined ? {} : { promotedTurnId: turnId }) };
}

function consume(prompt: AdmittedPrompt): AdmittedPrompt | undefined {
  if (prompt.status === "pending") {
    throw new SessionStoreError("CONSUME_NOT_PROMOTED", `prompt ${prompt.id} is pending and unbound; cannot consume before promotion`);
  }
  if (prompt.status !== "consumed") return { ...prompt, status: "consumed", consumedAt: Date.now() };
}

function claim(rows: Prompts, sessionId: SessionId): AdmittedPrompt | undefined {
  for (const p of rows.values()) {
    if (p.sessionId === sessionId && p.kind === "followup" && p.status === "pending") return promote(p);
  }
}

export class MemInboxStore implements InboxStore {
  private readonly rows = new Map<PromptId, AdmittedPrompt>();
  private readonly maxPending: number;

  constructor(opts: { maxPending?: number } = {}) {
    this.maxPending = opts.maxPending ?? 1000;
  }

  get prompts(): AdmittedPrompt[] {
    return [...this.rows.values()].map(p => ({ ...p }));
  }

  async admit(prompt: AdmittedPrompt): Promise<void> {
    this.rows.set(prompt.id, admit(this.rows, { ...prompt }, this.maxPending));
  }

  async listPending(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return [...this.rows.values()].filter(p => p.sessionId === sessionId && p.status === "pending").map(p => ({ ...p }));
  }

  async listRecoverable(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return [...this.rows.values()].filter(p => p.sessionId === sessionId && p.status !== "consumed").map(p => ({ ...p }));
  }

  async listAll(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return [...this.rows.values()].filter(p => p.sessionId === sessionId).map(p => ({ ...p }));
  }

  async claimNextFollowup(sessionId: SessionId): Promise<AdmittedPrompt | undefined> {
    const next = claim(this.rows, sessionId);
    if (!next) return;
    this.rows.set(next.id, next);
    return { ...next };
  }

  async markPromoted(id: PromptId): Promise<void> {
    const next = promote(lookup(this.rows, id));
    if (next) this.rows.set(id, next);
  }

  async bindPromotion(id: PromptId, turnId: TurnId): Promise<void> {
    const next = promote(lookup(this.rows, id), turnId);
    if (next) this.rows.set(id, next);
  }

  async markConsumed(id: PromptId): Promise<void> {
    const next = consume(lookup(this.rows, id));
    if (next) this.rows.set(id, next);
  }
}

export interface JSONLInboxStoreOptions {
  dataDir: string;
  /** P15-3: bound on pending prompts and promoted steer awaiting consumption. */
  maxPending?: number;
}

export class JSONLInboxStore implements InboxStore {
  private readonly queue: JSONLQueue<AdmittedPrompt>;
  private readonly maxPending: number;

  constructor(opts: JSONLInboxStoreOptions) {
    this.queue = new JSONLQueue<AdmittedPrompt>(join(opts.dataDir, "inbox.jsonl"), "prompt", p =>
      typeof p.sessionId === "string" && typeof p.text === "string" && Number.isFinite(p.admittedAt) &&
      (p.kind === "followup" || p.kind === "steer") && ["pending", "promoted", "consumed"].includes(p.status));
    this.maxPending = opts.maxPending ?? 1000;
  }

  async admit(prompt: AdmittedPrompt): Promise<void> {
    const snapshot = { ...prompt };
    await this.queue.update(rows => admit(rows, snapshot, this.maxPending));
  }

  listPending(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.queue.read(rows => [...rows.values()].filter(p => p.sessionId === sessionId && p.status === "pending"));
  }

  listRecoverable(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.queue.read(rows => [...rows.values()].filter(p => p.sessionId === sessionId && p.status !== "consumed"));
  }

  listAll(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.queue.read(rows => [...rows.values()].filter(p => p.sessionId === sessionId));
  }

  claimNextFollowup(sessionId: SessionId): Promise<AdmittedPrompt | undefined> {
    return this.queue.update(rows => claim(rows, sessionId));
  }

  async markPromoted(id: PromptId): Promise<void> {
    await this.queue.update(rows => promote(lookup(rows, id)));
  }

  async bindPromotion(id: PromptId, turnId: TurnId): Promise<void> {
    await this.queue.update(rows => promote(lookup(rows, id), turnId));
  }

  async markConsumed(id: PromptId): Promise<void> {
    await this.queue.update(rows => consume(lookup(rows, id)));
  }

  async backup(): Promise<{ path: string; files: number; bytes: number }> {
    return backupTree(join(this.queue.file, ".."));
  }
}
