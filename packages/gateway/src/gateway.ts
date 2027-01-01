import type {
  AgentEvent,
  AgentId,
  ApprovalStore,
  EventStore,
  Session,
  SessionId,
  TurnId,
} from "@ar/contracts";
import { AgentError, newEventId } from "@ar/contracts";

/** P25-3: typed busy detection — the SESSION_BUSY code means the session
 *  actor already owns an active turn (no silent parallel run). */
function isSessionBusy(err: unknown): boolean {
  return err instanceof AgentError && err.info.code === "SESSION_BUSY";
}
import type { SessionService } from "@ar/session";
import type { ChannelAdapter, ChannelMessage } from "./channel.js";
import type { RpcMethodRegistry } from "./rpc.js";

/** Channel command syntax: `approve:<id>:allow` or `approve:<id>:deny`. */
const APPROVE_COMMAND = /^approve:([^:]+):(allow|deny)$/;

/** Channel command that cancels the sender's running turn (§175 human.cancel). */
const CANCEL_COMMAND = "cancel";

export interface GatewayDeps {
  /** §84 method surface; the gateway drives sessions only through it. */
  rpc: RpcMethodRegistry;
  channels: ChannelAdapter[];
  /** Validates session ids handed back by `route` before reuse. */
  sessionService: SessionService;
  /** Read-only pending-request lookup so approval pushes carry full §162 fields. */
  approvalStore: ApprovalStore;
  /** Session events pushed back to channels; sink for §175 human.* events. */
  events: EventStore;
  /** Existing-session mapping by sender; undefined means "create a new session". */
  route?: (from: string) => SessionId | undefined;
  /** Trusted persisted sender bindings supplied by the host, never by a channel message. */
  restoredBindings?: readonly { channelId: string; from: string; sessionId: SessionId }[];
  /** Agent + cwd used when a session must be created for an unknown sender. */
  sessionDefaults?: { agentId: AgentId; cwd: string };
  /** Event-push poll interval (tests use small values). */
  pollDelayMs?: number;
  now?: () => number;
}

/**
 * Chat-channel gateway (§83): routes channel messages into sessions through
 * the §84 RPC surface only (no Core reach-through), forwards approval
 * decisions, pushes session events back to channels, and records §175 human
 * intervention events. Channel-specific logic stays inside adapters.
 */
export class Gateway {
  private readonly rpc: RpcMethodRegistry;
  private readonly channels: readonly ChannelAdapter[];
  private readonly sessionService: SessionService;
  private readonly approvalStore: ApprovalStore;
  private readonly events: EventStore;
  private readonly route?: (from: string) => SessionId | undefined;
  private readonly sessionDefaults?: { agentId: AgentId; cwd: string };
  private readonly pollDelayMs: number;
  private readonly now: () => number;
  private readonly restoredBindings: NonNullable<GatewayDeps["restoredBindings"]>;

  /** `${channelId}:${from}` → bound session id. */
  private readonly sessionByUser = new Map<string, SessionId>();
  /** session id → recipient for event pushes. */
  private readonly recipientBySession = new Map<
    SessionId,
    { channelId: string; from: string }
  >();
  private readonly lastTurnBySession = new Map<SessionId, TurnId>();
  private readonly lastSequenceBySession = new Map<SessionId, number>();
  private readonly pollers = new Map<SessionId, ReturnType<typeof setInterval>>();
  private started = false;

  constructor(deps: GatewayDeps) {
    this.rpc = deps.rpc;
    this.channels = deps.channels;
    this.sessionService = deps.sessionService;
    this.approvalStore = deps.approvalStore;
    this.events = deps.events;
    this.route = deps.route;
    this.sessionDefaults = deps.sessionDefaults;
    this.pollDelayMs = deps.pollDelayMs ?? 50;
    this.now = deps.now ?? Date.now;
    this.restoredBindings = (deps.restoredBindings ?? []).map((binding) => ({ ...binding }));
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error("gateway already started");
    }
    const restored = new Map<string, typeof this.restoredBindings[number]>();
    for (const binding of this.restoredBindings) {
      const key = this.userKey(binding);
      if (!this.channels.some((channel) => channel.id === binding.channelId) || restored.has(key)) {
        throw new Error("invalid or duplicate restored gateway binding");
      }
      await this.sessionService.resume(binding.sessionId);
      restored.set(key, binding);
    }
    for (const [key, binding] of restored) {
      this.sessionByUser.set(key, binding.sessionId);
      this.recipientBySession.set(binding.sessionId, { channelId: binding.channelId, from: binding.from });
    }
    this.started = true;
    for (const channel of this.channels) {
      await channel.connect();
      channel.onMessage((msg) => this.handleMessage(msg));
    }
    for (const sessionId of this.recipientBySession.keys()) this.startPoller(sessionId);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    for (const timer of this.pollers.values()) {
      clearInterval(timer);
    }
    this.pollers.clear();
    for (const channel of this.channels) {
      await channel.disconnect();
    }
  }

  // --- message routing ----------------------------------------------------

  private async handleMessage(msg: ChannelMessage): Promise<void> {
    if (msg.requirePromptAdmission) {
      if (!this.started) throw new Error("Gateway not started");
      await this.handleUserMessage(msg);
      return;
    }
    if (!this.started) return;
    try {
      const approve = APPROVE_COMMAND.exec(msg.text);
      if (approve !== null) {
        await this.handleApproval(msg, approve[1]!, approve[2] as "allow" | "deny");
        return;
      }
      if (msg.text.trim() === CANCEL_COMMAND) {
        await this.handleCancel(msg);
        return;
      }
      await this.handleUserMessage(msg);
    } catch (err) {
      await this.reply(msg, `[error] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** User text: find-or-create the sender's session, then send+run the turn.
   *  P25-5: while a turn is running the message is EXPLICITLY queued as a
   *  follow-up (session.followup) — never silently injected. The protocol
   *  operation, not the text, decides steer vs followup. */
  private async handleUserMessage(msg: ChannelMessage): Promise<void> {
    const key = this.userKey(msg);
    let sessionId = this.sessionByUser.get(key);
    if (sessionId === undefined) {
      sessionId = await this.bindSession(key, msg);
      if (sessionId === undefined) {
        if (msg.requirePromptAdmission) throw new Error("No session available for the prompt");
        return;
      }
    }
    let turnId: TurnId;
    try {
      ({ turnId } = (await this.rpc.invoke("session.send", {
        sessionId,
        text: msg.text,
      })) as { turnId: TurnId });
    } catch (err) {
      if (isSessionBusy(err)) {
        await this.rpc.invoke("session.followup", { sessionId, text: msg.text });
        await this.reply(msg, "[queued] a turn is still running — message queued as a follow-up");
        return;
      }
      throw err;
    }
    this.lastTurnBySession.set(sessionId, turnId);
    // The run must not block message handling, or a cancel could never land.
    void this.runTurnAndReply(msg, sessionId, turnId);
  }

  /** Find or create the session for a sender; replies when creation is impossible. */
  private async bindSession(
    key: string,
    msg: ChannelMessage,
  ): Promise<SessionId | undefined> {
    let sessionId = this.route?.(msg.from);
    if (sessionId !== undefined) {
      try {
        await this.sessionService.resume(sessionId);
      } catch {
        sessionId = undefined; // stale route → fall through to creation
      }
    }
    if (sessionId === undefined) {
      const defaults = this.sessionDefaults;
      if (defaults === undefined) {
        await this.reply(msg, "[error] no default agent configured for session creation");
        return undefined;
      }
      const session = (await this.rpc.invoke("session.create", {
        agentId: defaults.agentId,
        cwd: defaults.cwd,
      })) as Session;
      sessionId = session.id;
    }
    this.sessionByUser.set(key, sessionId);
    this.recipientBySession.set(sessionId, { channelId: msg.channelId, from: msg.from });
    this.startPoller(sessionId);
    return sessionId;
  }

  private async runTurnAndReply(
    msg: ChannelMessage,
    sessionId: SessionId,
    turnId: TurnId,
  ): Promise<void> {
    try {
      const outcome = (await this.rpc.invoke("session.run", { sessionId, turnId })) as {
        status: string;
        toolCalls?: number;
        iterations?: number;
      };
      await this.reply(
        msg,
        `[run] ${outcome.status} turn:${turnId} calls:${outcome.toolCalls ?? 0} iterations:${outcome.iterations ?? 0}`,
      );
    } catch (err) {
      // P25-3: a concurrent turn is rejected with a typed SESSION_BUSY —
      // report it as busy, not as a generic error.
      const text = isSessionBusy(err)
        ? "[run] busy: another turn is still running in this session"
        : `[run] error: ${err instanceof Error ? err.message : String(err)}`;
      await this.reply(msg, text);
    }
  }

  /** `approve:<id>:allow|deny`: resolve through session.approve, record §175. */
  private async handleApproval(
    msg: ChannelMessage,
    rawId: string,
    value: "allow" | "deny",
  ): Promise<void> {
    const request = this.approvalStore.listPending().find((r) => r.id === rawId);
    if (request === undefined) {
      await this.reply(msg, `[approve] error: unknown or already-resolved approval: ${rawId}`);
      return;
    }
    // A known approval id is not authority to decide it. Bind the decision
    // to the session established for this exact channel and sender; an
    // optional route must not create a binding as a side effect of approval.
    const sessionId = this.sessionByUser.get(this.userKey(msg));
    if (sessionId !== request.sessionId) {
      await this.reply(msg, "[approve] error: approval does not belong to this sender's session");
      return;
    }
    const decidedBy = `${msg.channelId}:${msg.from}`;
    const decision = (await this.rpc.invoke("session.approve", {
      approvalId: rawId,
      value,
      decidedBy,
    })) as { id: string; value: string };
    await this.emitHuman(request.sessionId, "human.approval", {
      approvalId: request.id,
      value: decision.value,
      decidedBy,
    });
    await this.reply(msg, `[approve] ${decision.id} ${decision.value}`);
  }

  /** `cancel`: abort the sender's running turn (§175 human.cancel semantics). */
  private async handleCancel(msg: ChannelMessage): Promise<void> {
    const sessionId = this.sessionByUser.get(this.userKey(msg));
    if (sessionId === undefined) {
      await this.reply(msg, "[cancel] no session");
      return;
    }
    // Actor-drained followups create new turns without passing session.send
    // here. Query the bound session's live turn rather than a stale send id.
    // Keep the cached id for the existing send -> starting cancellation window.
    const status = (await this.rpc.invoke("session.status", { sessionId })) as {
      activeTurn?: { turnId: TurnId };
    };
    const turnId = status.activeTurn?.turnId ?? this.lastTurnBySession.get(sessionId);
    if (turnId === undefined) {
      await this.reply(msg, "[cancel] not_running");
      return;
    }
    const result = (await this.rpc.invoke("session.cancel", {
      sessionId,
      turnId,
    })) as { disposition: string };
    await this.emitHuman(sessionId, "human.cancel", { text: msg.text, turnId }, turnId);
    await this.reply(msg, `[cancel] ${result.disposition}`);
  }

  // --- event push ----------------------------------------------------------

  private startPoller(sessionId: SessionId): void {
    if (!this.started || this.pollers.has(sessionId)) return;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.poll(sessionId, timer).finally(() => { busy = false; });
    }, this.pollDelayMs);
    this.pollers.set(sessionId, timer);
  }

  private async poll(sessionId: SessionId, owner: ReturnType<typeof setInterval>): Promise<void> {
    try {
      const afterSequence = this.lastSequenceBySession.get(sessionId) ?? -1;
      const events = await this.events.list(sessionId, { afterSequence });
      for (const ev of events) {
        // A stop and restart can occur during either the read or a send.
        if (this.pollers.get(sessionId) !== owner) return;
        const text = this.eventToMessage(ev);
        if (text !== undefined) {
          const recipient = this.recipientBySession.get(sessionId);
          if (!recipient) return;
          const channel = this.channels.find(c => c.id === recipient.channelId);
          if (!channel) return;
          await channel.send(recipient.from, text);
          if (this.pollers.get(sessionId) !== owner) return;
        }
        // A failure later in the batch only retries the undelivered suffix.
        this.lastSequenceBySession.set(sessionId, ev.sequence);
      }
    } catch (err) {
      // P14-6: a transient store error must not kill the push loop (the next
      // tick retries) — but it is reported, never silent.
      process.stderr.write(`[degraded] gateway.push-loop: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /** Map a session event to the channel text pushed to the user (others: ignore). */
  private eventToMessage(ev: AgentEvent): string | undefined {
    switch (ev.type) {
      case "approval.created": {
        const request = this.approvalStore
          .listPending()
          .find((r) => r.id === ev.payload.approvalId);
        const id = request?.id ?? String(ev.payload.approvalId);
        const lines = [
          `[approval] ${ev.sessionId} requests approval`,
          `  action: ${request?.action ?? "unknown"}`,
          `  target: ${request?.target ?? String(ev.payload.target ?? "")}`,
          `  reason: ${request?.reason ?? String(ev.payload.reason ?? "")}`,
        ];
        if (request?.agentId !== undefined) lines.push(`  agent: ${request.agentId}`);
        if (request?.policyRule !== undefined) lines.push(`  policy: ${request.policyRule}`);
        lines.push(`  expires: ${String(request?.expiresAt ?? ev.payload.expiresAt)}`);
        lines.push(`  reply: approve:${id}:allow | approve:${id}:deny`);
        return lines.join("\n");
      }
      case "tool.permission_requested":
        return `[permission] ${String(ev.payload.tool ?? "tool")} awaits approval ${String(ev.payload.approvalId)}`;
      case "run.limit_reached":
        return `[limit] ${String(ev.payload.limit)}: ${String(ev.payload.used)}`;
      default:
        return undefined;
    }
  }

  // --- helpers -------------------------------------------------------------

  /** Record a §175 human intervention event on the session stream. */
  private async emitHuman(
    sessionId: SessionId,
    type: "human.approval" | "human.cancel",
    payload: Record<string, unknown>,
    turnId?: TurnId,
  ): Promise<void> {
    // P26-1: store-owned atomic sequence allocation (appendNew).
    await this.events.appendNew({
      id: newEventId(),
      sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
      timestamp: this.now(),
      type,
      payload,
    });
  }

  private async reply(msg: ChannelMessage, text: string): Promise<void> {
    const channel = this.channels.find((c) => c.id === msg.channelId);
    if (channel !== undefined) {
      await channel.send(msg.from, text);
    }
  }

  private userKey(msg: Pick<ChannelMessage, "channelId" | "from">): string {
    // Channel ids and senders are unrestricted strings. Encode the tuple so
    // embedded separators cannot alias a different channel's session owner.
    return JSON.stringify([msg.channelId, msg.from]);
  }
}
