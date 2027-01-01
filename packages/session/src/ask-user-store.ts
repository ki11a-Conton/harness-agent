import { join } from "node:path";
import type { AskId, AskUserReply, AskUserRequest, AskUserStore, SessionId } from "@ar/contracts";
import { JSONLQueue } from "./jsonl-queue.js";
import { SessionStoreError } from "./session-store.js";

/**
 * P1-4: JSONL ask-user store — durable, crash-safe pending questions.
 * One AskUserRequest per line at <dataDir>/ask-users.jsonl. Corrupt lines are
 * skipped (same policy as the inbox / memory stores).
 */
export interface JSONLAskUserStoreOptions {
  dataDir: string;
  /** P15-3: bound on pending asks; overflow rejects with QUEUE_FULL. */
  maxPending?: number;
}

export class JSONLAskUserStore implements AskUserStore {
  private readonly queue: JSONLQueue<AskUserRequest>;
  private readonly maxPending: number;

  constructor(opts: JSONLAskUserStoreOptions) {
    this.queue = new JSONLQueue<AskUserRequest>(join(opts.dataDir, "ask-users.jsonl"), "ask", a =>
      typeof a.sessionId === "string" && typeof a.question === "string" && typeof a.reason === "string" &&
      Number.isFinite(a.createdAt) && ["pending", "answered", "withdrawn"].includes(a.status));
    this.maxPending = opts.maxPending ?? 1000;
  }

  async create(request: AskUserRequest): Promise<void> {
    const snapshot = structuredClone(request);
    await this.queue.update(rows => {
      if (rows.has(snapshot.id)) throw new SessionStoreError("DUPLICATE_ASK", "duplicate ask " + snapshot.id);
      const pending = [...rows.values()].filter(a => a.status === "pending").length;
      if (pending >= this.maxPending) {
        throw new SessionStoreError("QUEUE_FULL", `ask-user queue full: ${pending} pending asks exceed maxPending ${this.maxPending}`);
      }
      return snapshot;
    });
  }

  get(id: AskId): Promise<AskUserRequest | undefined> {
    return this.queue.read(rows => rows.get(id));
  }

  listPending(sessionId: SessionId): Promise<AskUserRequest[]> {
    return this.queue.read(rows => [...rows.values()].filter(a => a.sessionId === sessionId && a.status === "pending"));
  }

  async markAnswered(id: AskId, reply: AskUserReply): Promise<void> {
    const { requestId, answeredAt, text } = reply;
    await this.queue.update(rows => {
      const ask = rows.get(id);
      if (!ask) throw new SessionStoreError("UNKNOWN_ASK", "unknown ask " + id);
      if (requestId !== id) throw new SessionStoreError("ASK_REPLY_MISMATCH", "reply does not match ask " + id);
      if (ask.status !== "pending") {
        throw new SessionStoreError("ASK_NOT_PENDING", `ask ${id} is not pending (${ask.status})`);
      }
      return { ...ask, status: "answered", answeredAt, answerText: text };
    });
  }

  async markWithdrawn(id: AskId): Promise<void> {
    await this.queue.update(rows => {
      const ask = rows.get(id);
      if (!ask) throw new SessionStoreError("UNKNOWN_ASK", "unknown ask " + id);
      return ask.status === "pending" ? { ...ask, status: "withdrawn" } : undefined;
    });
  }
}
