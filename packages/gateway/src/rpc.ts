import type {
  AgentDefinition,
  AskId,
  AskUserStore,
  AgentEvent,
  AgentId,
  ApprovalId,
  ApprovalStore,
  ErrorCode,
  EventStore,
  MessageId,
  SessionId,
  Skill,
  ToolSpec,
  TurnId,
} from "@ar/contracts";
import { AgentError, errorInfo } from "@ar/contracts";
import type { AgentRuntime, LoadedSessionManager, TurnOutcome } from "@ar/core";
import type { SessionService } from "@ar/session";

/** Caller-supplied context attached to a single invoke (transport agnostic). */
export interface RpcContext {
  /** Caller abort signal; wired into long-running methods (plan §156). */
  signal?: AbortSignal;
}

export type RpcHandler = (
  params: Record<string, unknown>,
  ctx: RpcContext,
) => Promise<unknown>;

/** JSON-RPC 2.0 error code for "method not found", carried in the error cause. */
const JSONRPC_METHOD_NOT_FOUND = -32601;

/** Transport-agnostic JSON-RPC-style method registry (plan §84). */
export class RpcMethodRegistry {
  private readonly handlers = new Map<string, RpcHandler>();

  register(name: string, handler: RpcHandler): this {
    if (this.handlers.has(name)) {
      throw new Error(`rpc method already registered: ${name}`);
    }
    this.handlers.set(name, handler);
    return this;
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  listMethods(): string[] {
    return [...this.handlers.keys()];
  }

  async invoke(
    name: string,
    params?: Record<string, unknown>,
    ctx?: RpcContext,
  ): Promise<unknown> {
    const handler = this.handlers.get(name);
    if (handler === undefined) {
      throw new AgentError(
        errorInfo("INTERNAL_ERROR", `unknown rpc method: ${name}`, {
          cause: { jsonrpcCode: JSONRPC_METHOD_NOT_FOUND },
        }),
      );
    }
    try {
      return await handler(params ?? {}, ctx ?? {});
    } catch (err) {
      throw toRpcError(err);
    }
  }
}

/**
 * Normalize any thrown value into a structured AgentError. The structured
 * surface (info) carries code + message only — never a stack trace.
 */
export function toRpcError(err: unknown): AgentError {
  if (err instanceof AgentError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new AgentError(errorInfo("INTERNAL_ERROR", message));
}

/** Serializable error body for transports: { code, message } — no stack. */
export function rpcErrorBody(err: unknown): { code: ErrorCode; message: string } {
  const info = err instanceof AgentError ? err.info : errorInfo("INTERNAL_ERROR", String(err));
  return { code: info.code, message: info.message };
}

/** Safe projection of an agent exposed over the wire (plan §161). */
export interface AgentSummary {
  id: AgentId;
  name: string;
  description: string;
  mode: AgentDefinition["mode"];
}

export type ActiveTurnStatus = TurnOutcome["status"] | "not_running";

export interface RuntimeRpcDeps {
  sessionService: SessionService;
  /** P25-2: single owner of live session state — the lifecycle
   *  authority for active turns (replaces Map<sessionId:turnId, ActiveRun>).
   *  session.run / cancel / steer / followup all route through it. */
  sessions: LoadedSessionManager;
  /** §161 approval binding: one-shot, session-scoped decisions. */
  approvalStore: ApprovalStore;
  /** Optional durable question index; event proofs resolve in-memory asks. */
  askUserStore?: AskUserStore;
  events: EventStore;
  /** Host-wired agent listing; absent provider makes `agent.list` an error. */
  listAgents?: () => AgentDefinition[];
  /** Host-wired tool listing; absent provider makes `tool.list` an error. */
  listTools?: () => ToolSpec[];
  /** Host-wired skill listing; absent provider makes `skill.list` an error. */
  listSkills?: () => Skill[] | Promise<Skill[]>;
}

function requireParam(name: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AgentError(errorInfo("INTERNAL_ERROR", `${name} is required`));
  }
  return value;
}

/** Check the original line, not a trimmed or truncated substitute. Hosts can
 * prompt again before yielding the input queue back to the task composer. */
export function questionAnswerProblem(text: string): string | undefined {
  if (!text.trim() || text.length > 64_000 || text.includes("\0")) return "question answer must contain 1–64000 text characters";
  return undefined;
}

/**
 * Bind the §84 method surface to an AgentRuntime. All side effects stay in
 * the runtime (which routes through ToolOrchestrator / PermissionEngine /
 * SandboxManager); this layer only adapts calls and normalizes errors.
 */
export function createRuntimeRpc(
  runtime: AgentRuntime,
  deps: RuntimeRpcDeps,
): RpcMethodRegistry {
  return new RpcMethodRegistry()
    .register("session.create", async (params) => {
      const { agentId, cwd } = params as { agentId: AgentId; cwd: string };
      const agentIdValue = requireParam("agentId", agentId) as AgentId;
      const agent = runtime.getAgent(agentIdValue);
      if (agent === undefined) {
        throw new AgentError(errorInfo("INTERNAL_ERROR", `unknown agent: ${agentIdValue}`));
      }
      const directory = requireParam("cwd", cwd);
      // Harness commits the frozen config before publishing an active session.
      // An empty chat may close before its first load. Never retry a failed
      // host commit via the bare runtime path.
      if (deps.sessionService.hasHostCreator) {
        return deps.sessionService.create({ agentId: agent.id, model: agent.model, cwd: directory });
      }
      return runtime.createSession({ agent, cwd: directory });
    })
    .register("session.send", async (params) => {
      const { sessionId, text } = params as { sessionId: SessionId; text: string };
      const actor = await deps.sessions.load(requireParam("sessionId", sessionId) as SessionId);
      const turn = await actor.createTurn({
        sessionId: actor.sessionId,
        text: requireParam("text", text),
      });
      return { turnId: turn.id };
    })
    .register("session.run", async (params, ctx) => {
      const { sessionId, turnId } = params as { sessionId: SessionId; turnId: TurnId };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const turn = requireParam("turnId", turnId) as TurnId;
      // P25-3: the SessionActor owns the active run. A concurrent turn
      // for the same session throws SESSION_BUSY (typed) — no silent
      // parallel run. The caller signal is linked by the actor.
      const actor = await deps.sessions.load(session);
      return actor.runTurn(turn, ctx.signal);
    })
    .register("session.answer", async (params, ctx) => {
      const input = params as { sessionId?: SessionId; turnId?: TurnId; askId: AskId; text: string };
      const askId = requireParam("askId", input.askId) as AskId;
      const text = requireParam("text", input.text);
      const problem = questionAnswerProblem(text);
      if (problem !== undefined) throw new AgentError(errorInfo("INTERNAL_ERROR", problem));
      ctx.signal?.throwIfAborted();
      let sessionId = input.sessionId, turnId = input.turnId;
      if (sessionId === undefined && turnId === undefined) {
        const recorded = await deps.askUserStore?.get(askId);
        if (recorded) { sessionId = recorded.sessionId; turnId = recorded.turnId; }
        else {
          // The wire protocol identifies a question by askId alone. A host
          // without a dedicated ask store uses actual park events as its
          // index, never caller-supplied or invented question metadata.
          for (const session of await deps.sessionService.list()) {
            ctx.signal?.throwIfAborted();
            for (const event of await deps.events.list(session.id)) {
              if (event.type !== "ask.user_asked" || event.payload.askId !== askId || event.turnId === undefined) continue;
              if (sessionId !== undefined && (sessionId !== session.id || turnId !== event.turnId)) throw new AgentError(errorInfo("INTERNAL_ERROR", "question identity is ambiguous"));
              sessionId = session.id; turnId = event.turnId;
            }
          }
        }
      }
      const session = requireParam("sessionId", sessionId) as SessionId;
      const turn = requireParam("turnId", turnId) as TurnId;
      await deps.sessions.load(session);
      ctx.signal?.throwIfAborted();
      return { ...await runtime.submitUserAnswer(session, turn, askId, text), sessionId: session, turnId: turn };
    })
    .register("session.cancel", async (params) => {
      const { sessionId, turnId } = params as { sessionId: SessionId; turnId: TurnId };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const turn = requireParam("turnId", turnId) as TurnId;
      const actor = await deps.sessions.load(session);
      const result = await actor.cancelTurn(turn);
      // P38.3-8: disposition signals request acceptance only; terminal truth
      // (cancelled vs failed/cancellation_persistence_uncertain) is observed
      // through the TurnOutcome / persisted Turn.
      return { sessionId: session, turnId: turn, disposition: result.disposition };
    })
    .register("session.resume", async (params) => {
      const { sessionId } = params as { sessionId: SessionId };
      const id = requireParam("sessionId", sessionId) as SessionId;
      const session = await deps.sessionService.resume(id);
      if ((params.agentId !== undefined && params.agentId !== session.agentId) ||
          (params.cwd !== undefined && params.cwd !== session.cwd)) {
        throw new AgentError(errorInfo("CONFIG_DRIFT_REJECTED", "resume cannot override the existing session agent or cwd; start a new session"));
      }
      await deps.sessions.load(id);
      return session;
    })
    .register("session.fork", async (params) => {
      const id = requireParam("sessionId", params.sessionId) as SessionId;
      if (params.agentId !== undefined || params.agentName !== undefined || params.cwd !== undefined) {
        throw new AgentError(errorInfo("CONFIG_DRIFT_REJECTED", "fork inherits the source agent and cwd; overrides require a new session"));
      }
      const boundary = params.throughTurnId === undefined && params.throughMessageId === undefined ? undefined : {
        turnId: requireParam("throughTurnId", params.throughTurnId) as TurnId,
        messageId: requireParam("throughMessageId", params.throughMessageId) as MessageId,
      };
      await deps.sessions.load(id);
      return deps.sessionService.threadFork(id, boundary);
    })
    .register("session.list", async () => deps.sessionService.list())
    .register("session.loaded.list", async () => deps.sessions.listLoaded())
    .register("session.steer", async (params) => {
      const { sessionId, text } = params as { sessionId: SessionId; text: string };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const actor = await deps.sessions.load(session);
      // P25-4: steer takes effect at the next sampling boundary only.
      await actor.steer({ sessionId: session, text: requireParam("text", text) });
      return { sessionId: session, admitted: "steer" as const };
    })
    .register("session.followup", async (params) => {
      const { sessionId, text } = params as { sessionId: SessionId; text: string };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const actor = await deps.sessions.load(session);
      // P25-5: queued for a NEW turn after the current one settles —
      // never injected into the running turn.
      await actor.enqueueFollowup({ sessionId: session, text: requireParam("text", text) });
      return { sessionId: session, admitted: "followup" as const };
    })
    .register("session.interrupt", async (params) => {
      const { sessionId } = params as { sessionId: SessionId };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const actor = await deps.sessions.load(session);
      const outcome = await actor.interrupt();
      return {
        sessionId: session,
        interrupted: outcome !== undefined,
        status: outcome?.status ?? ("not_running" as const),
      };
    })
    .register("session.status", async (params) => {
      const { sessionId } = params as { sessionId: SessionId };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const actor = await deps.sessions.load(session);
      return actor.status();
    })
    .register("session.approve", async (params) => {
      const { approvalId, value, decidedBy } = params as {
        approvalId: ApprovalId;
        value: "allow" | "deny";
        decidedBy?: string;
      };
      const id = requireParam("approvalId", approvalId) as ApprovalId;
      if (value !== "allow" && value !== "deny") {
        throw new AgentError(errorInfo("INTERNAL_ERROR", "session.approve value must be allow or deny"));
      }
      try {
        return deps.approvalStore.resolve(
          id,
          value,
          decidedBy === undefined ? undefined : requireParam("decidedBy", decidedBy),
        );
      } catch (err) {
        throw toRpcError(err);
      }
    })
    .register("session.subscribe", async (params) => {
      const { sessionId, afterSequence } = params as {
        sessionId: SessionId;
        afterSequence?: number;
      };
      const session = requireParam("sessionId", sessionId) as SessionId;
      const events: AgentEvent[] = await deps.events.list(session, {
        ...(afterSequence !== undefined ? { afterSequence } : {}),
      });
      return events;
    })
    .register("agent.list", async () => {
      if (deps.listAgents === undefined) {
        throw new AgentError(
          errorInfo("INTERNAL_ERROR", "agent.list is not configured (host did not wire listAgents)"),
        );
      }
      return deps.listAgents().map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        mode: a.mode,
      }));
    })
    .register("tool.list", async () => {
      if (deps.listTools === undefined) {
        throw new AgentError(
          errorInfo("INTERNAL_ERROR", "tool.list is not configured (host did not wire listTools)"),
        );
      }
      return deps.listTools();
    })
    .register("skill.list", async () => {
      if (deps.listSkills === undefined) {
        throw new AgentError(
          errorInfo("INTERNAL_ERROR", "skill.list is not configured (host did not wire listSkills)"),
        );
      }
      return deps.listSkills();
    })
    .register("trace.get", async (params) => {
      const { sessionId } = params as { sessionId: SessionId };
      return deps.events.list(requireParam("sessionId", sessionId) as SessionId);
    });
}
