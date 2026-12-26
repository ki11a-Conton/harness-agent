/**
 * Q-1: recovery / persistence processing extracted from runtime.ts. Owns the
 * durable, side-effect-safe machinery that the other controllers call back
 * into: classifyStatusDetail (partial-failure taxonomy), finishTurn (turn
 * status + completion event), parkForUserInput (ask-user pause),
 * checkpoint (durable snapshot + event), and reconstructResumeState
 * (post-checkpoint activity replay for crash resume).
 *
 * Method bodies are byte-for-byte the ones that lived on AgentRuntime — only
 * `this.<field>` → `this.deps.<field>` changed. `semanticsOf` arrives as an
 * injected function (it stays on the runtime). The public entry points that
 * drive a full turn (runTurn / resumeTurn / submitUserAnswer / resolveAgent)
 * remain on AgentRuntime because they re-enter runTurn (a controller ↔
 * runtime cycle); this controller only holds the leaf recovery helpers.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  applyWorkingStateMutation,
  buildCheckpoint,
  computeArgsHash,
  EFFECTIVE_AGENT_SNAPSHOT_KEY,
  errorInfo,
  gradeCompletion,
  isAskReason,
  isPermissionOrSandboxDenied,
  isTerminationReason,
  newEventId,
  newAskId,
  newCheckpointId,
} from "@ar/contracts";
import type {
  AgentEvent,
  AskUserReply,
  AskUserRequest,
  AskUserStore,
  CheckpointBudgetUsage,
  CheckpointData,
  CheckpointStore,
  CompletionEvidence,
  EventStore,
  ErrorCode,
  FalseCompleteGrade,
  SessionId,
  SessionStore,
  TerminationReason,
  TerminalTurnOutcome,
  ToolCall,
  ToolCallId,
  ToolExecutionRecord,
  ToolSemantics,
  Turn,
  TurnId,
  TurnStatus,
  UnresolvedToolExecution,
  WorkingState,
  WorkingStateMutation,
} from "@ar/contracts";
import { AgentError } from "../errors.js";
import { AgentState } from "../state/agent-state.js";
import { updateWorkingState } from "./turn-helpers.js";
import { replayedToolRequests } from "./tool-replay-requests.js";
import type {
  FaultPoint,
  FaultPointContext,
  TurnContext,
  TurnOutcome,
  TurnOutcomeDetail,
  TurnOutcomeStatus,
} from "./turn-helpers.js";

export interface RecoveryControllerDeps {
  store: SessionStore;
  events: EventStore;
  emit: (
    sessionId: SessionId,
    type: AgentEvent["type"],
    payload: Record<string, unknown>,
    turnId?: TurnId,
    spans?: { spanId?: string; parentSpanId?: string },
  ) => Promise<AgentEvent>;
  now: () => number;
  checkpointStore?: CheckpointStore;
  askUserStore?: AskUserStore;
  askUser?: (request: AskUserRequest) => Promise<AskUserReply | undefined>;
  semanticsOf: (name: string) => ToolSemantics;
  /** P26-8: optional crash-injection hook for the turn-completion windows. */
  failAt?: (point: FaultPoint, ctx: FaultPointContext) => Promise<void>;
}

/** Runtime/actor ownership prevents cross-process writers. Share the local
 * session lock across controllers using the same store, including restart tests. */
const terminalLocks = new WeakMap<SessionStore, Map<SessionId, Promise<void>>>();
// A local store may be shared by multiple runtime/controllers. Advance a
// bounded generation before every new terminal commit so another controller's
// warm session cache cannot hide a newly pending outbox. Eviction only causes
// another safe read; monotonically increasing generations never alias.
const terminalVersions = new WeakMap<SessionStore, { next: number; sessions: Map<SessionId, number> }>();
function terminalVersion(store: SessionStore, sessionId: SessionId, advance = false): number {
  let state = terminalVersions.get(store);
  if (state === undefined) { state = { next: 0, sessions: new Map() }; terminalVersions.set(store, state); }
  let version = state.sessions.get(sessionId);
  if (advance || version === undefined) version = ++state.next;
  state.sessions.delete(sessionId); state.sessions.set(sessionId, version);
  if (state.sessions.size > 1024) state.sessions.delete(state.sessions.keys().next().value!);
  return version;
}

export class RecoveryController {
  private readonly publishedTerminals = new Map<TurnId, string>();
  private readonly reconciledSessions = new Map<SessionId, number>();

  constructor(private readonly deps: RecoveryControllerDeps) {}

  /**
   * P15-4: exactly-once terminal transitions. A turn whose stored status is
   * already terminal owns the first durable result. Its outbox may still
   * need publication after a crash; repeated finishTurn calls reconcile that
   * identity and never replace it with a later result or a second event.
   */
  static isTerminal(status: TurnStatus): boolean {
    return status === "completed" || status === "failed" || status === "cancelled";
  }

  /**
   * P2-38 — partial-failure classification. The coarse public `status` stays
   * "completed" | "failed" | "cancelled"; this finer taxonomy distinguishes
   * whether a termination left committed side effects behind (blocked /
   * *_with_effects / *_no_effect / waiting_*).
   */
  classifyStatusDetail(
    status: TurnOutcomeStatus,
    ledger: ToolExecutionRecord[],
  ): TurnOutcomeDetail {
    if (status === "completed") return "completed";
    // P2-43: waiting_for_user is a PAUSE, not a failure/cancel — it carries
    // whatever side effects committed up to the ask, but never a blocked/
    // failed label (nothing failed).
    if (status === "waiting_for_user") {
      const committedEffect = ledger.some((e) => e.sideEffect === true && e.status === "success");
      return committedEffect ? "waiting_with_effects" : "waiting_no_effect";
    }
    // P1-1: waiting_for_approval is a PAUSE, same semantics as waiting_for_user.
    if (status === "waiting_for_approval") {
      const committedEffect = ledger.some((e) => e.sideEffect === true && e.status === "success");
      return committedEffect ? "waiting_approval_with_effects" : "waiting_approval_no_effect";
    }
    // A side effect is "committed" only when a side-effect-scoped tool
    // returned success (it landed in the durable ledger as applied).
    const committedEffect = ledger.some((e) => e.sideEffect === true && e.status === "success");
    if (status === "cancelled") {
      return committedEffect ? "cancelled_with_effects" : "cancelled_no_effect";
    }
    // failed: blocked = no committed effect AND a hard policy denial observed
    // (permission / sandbox / security gate stopped real progress).
    const anyDenial = ledger.some((e) => e.status === "denied");
    if (!committedEffect && anyDenial) return "blocked";
    return committedEffect ? "failed_with_effects" : "failed_no_effect";
  }

  private async withTerminalLock<T>(sessionId: SessionId, action: () => Promise<T>): Promise<T> {
    let locks = terminalLocks.get(this.deps.store);
    if (locks === undefined) { locks = new Map(); terminalLocks.set(this.deps.store, locks); }
    const previous = locks.get(sessionId);
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    locks.set(sessionId, current);
    await previous;
    try { return await action(); }
    finally { release(); if (locks.get(sessionId) === current) locks.delete(sessionId); }
  }

  /** Publish only the first durable terminal intent. A stable event identity
   * repairs append-before-error as well as commit-before-error without replaying
   * model/tool work. No intent on a legacy row means no evidence to reconstruct. */
  private terminalSignature(turn: Turn): string {
    return createHash("sha256").update(JSON.stringify([turn.sessionId, turn.status, turn.completedAt, turn.terminalOutcome])).digest("hex");
  }

  private rememberTerminal(turnId: TurnId, signature: string): void {
    this.publishedTerminals.delete(turnId);
    this.publishedTerminals.set(turnId, signature);
    if (this.publishedTerminals.size > 1024) this.publishedTerminals.delete(this.publishedTerminals.keys().next().value!);
  }

  private async publishTerminal(turn: Turn, batch?: Map<string, AgentEvent>): Promise<void> {
    const outcome = turn.terminalOutcome;
    if (outcome === undefined) return;
    const signature = this.terminalSignature(turn);
    if (this.publishedTerminals.get(turn.id) === signature) return;
    const details = outcome.status === "completed" ? ["completed"]
      : outcome.status === "failed" ? ["failed_no_effect", "failed_with_effects", "blocked"]
      : ["cancelled_no_effect", "cancelled_with_effects"];
    if (outcome.version !== 1 || !RecoveryController.isTerminal(turn.status) || outcome.status !== turn.status
      || typeof outcome.eventId !== "string" || !outcome.eventId || !Number.isFinite(outcome.timestamp) || outcome.timestamp < 0
      || turn.completedAt !== outcome.timestamp || !details.includes(outcome.statusDetail)
      || (outcome.terminationReason !== undefined && !isTerminationReason(outcome.terminationReason))
      || (outcome.grade !== undefined && (outcome.terminationReason === undefined
        || outcome.grade !== gradeCompletion(outcome.terminationReason, outcome.completionEvidence)))) {
      throw new AgentError(errorInfo("INTERNAL_ERROR", "corrupt durable terminal outcome"));
    }
    const { version: _version, eventId, timestamp, ...result } = outcome;
    const payload = { turnId: turn.id, ...result };
    const type = outcome.status === "completed" ? "turn.completed" : outcome.status === "cancelled" ? "turn.cancelled" : "turn.failed";
    const existing = batch === undefined
      ? (await this.deps.events.list(turn.sessionId)).find(event => event.id === eventId) : batch.get(eventId);
    if (existing !== undefined) {
      if (existing.type !== type || existing.turnId !== turn.id || existing.timestamp !== timestamp
        || !isDeepStrictEqual(existing.payload, payload)) {
        throw new AgentError(errorInfo("INTERNAL_ERROR", "conflicting durable terminal outcome event"));
      }
      this.rememberTerminal(turn.id, signature);
      return;
    }
    const appended = await this.deps.events.appendNew({ id: eventId, sessionId: turn.sessionId, turnId: turn.id, timestamp, type, payload });
    batch?.set(eventId, appended);
    this.rememberTerminal(turn.id, signature);
  }

  async reconcileTerminalTurn(sessionId: SessionId, turnId: TurnId): Promise<void> {
    await this.withTerminalLock(sessionId, async () => {
      const turn = await this.deps.store.getTurn(turnId);
      if (turn === undefined || turn.sessionId !== sessionId) throw new AgentError(errorInfo("INTERNAL_ERROR", "terminal turn session mismatch"));
      await this.publishTerminal(turn);
    });
  }

  private rememberSession(sessionId: SessionId, version: number): void {
    this.reconciledSessions.delete(sessionId); this.reconciledSessions.set(sessionId, version);
    if (this.reconciledSessions.size > 1024) this.reconciledSessions.delete(this.reconciledSessions.keys().next().value!);
  }

  invalidateTerminalSession(sessionId: SessionId): void {
    this.reconciledSessions.delete(sessionId);
  }

  private async withdrawCancelledAsks(turn: Turn, pending?: readonly AskUserRequest[]): Promise<void> {
    if (turn.terminalOutcome?.status !== "cancelled" || this.deps.askUserStore === undefined) return;
    for (const ask of pending ?? await this.deps.askUserStore.listPending(turn.sessionId)) {
      if (ask.turnId === turn.id) await this.deps.askUserStore.markWithdrawn(ask.id);
    }
  }

  async reconcileTerminalTurns(sessionId: SessionId): Promise<boolean> {
    return this.withTerminalLock(sessionId, async () => {
      const version = terminalVersion(this.deps.store, sessionId);
      if (this.reconciledSessions.get(sessionId) === version) return false;
      const recorded = (await this.deps.store.listTurns(sessionId)).filter(turn => turn.terminalOutcome !== undefined);
      const pending = recorded.filter(turn => this.publishedTerminals.get(turn.id) !== this.terminalSignature(turn));
      if (pending.length === 0) { this.rememberSession(sessionId, version); return recorded.length > 0; }
      // One journal read per recovery batch, including long-lived sessions.
      // The shared session lock keeps this snapshot current across controllers.
      const events = new Map((await this.deps.events.list(sessionId)).map(event => [event.id as string, event]));
      const asks = pending.some(turn => turn.terminalOutcome?.status === "cancelled")
        ? await this.deps.askUserStore?.listPending(sessionId) ?? [] : [];
      for (const turn of pending) {
        if (turn.sessionId !== sessionId) throw new AgentError(errorInfo("INTERNAL_ERROR", "terminal turn session mismatch"));
        await this.publishTerminal(turn, events);
        try { await this.withdrawCancelledAsks(turn, asks); }
        catch (error) { this.publishedTerminals.delete(turn.id); throw error; }
      }
      this.rememberSession(sessionId, version);
      return true;
    });
  }

  async finishTurn(
    ctx: TurnContext,
    status: TurnOutcomeStatus,
    state: AgentState,
    working: WorkingState,
    error?: ReturnType<typeof errorInfo>,
    terminationReason?: TerminationReason,
    ledger?: ToolExecutionRecord[],
    completionEvidence?: CompletionEvidence,
  ): Promise<TurnOutcome> {
    return this.withTerminalLock(ctx.sessionId, async () => {
      const { sessionId, turnId } = ctx;
      const turn = await this.deps.store.getTurn(turnId);
      if (!turn || turn.sessionId !== sessionId) throw new AgentError(errorInfo("INTERNAL_ERROR", `unknown turn ${turnId}`));
      const grade = terminationReason !== undefined ? gradeCompletion(terminationReason, completionEvidence) : undefined;
      if (RecoveryController.isTerminal(turn.status)) {
        await this.publishTerminal(turn);
        try { await this.withdrawCancelledAsks(turn); }
        catch (error) { this.publishedTerminals.delete(turn.id); this.invalidateTerminalSession(sessionId); throw error; }
        // The durable first intent wins. Only pre-outbox legacy turns retain
        // the historical best-effort interpretation of the caller's metadata.
        const recorded = turn.terminalOutcome;
        const result = recorded ?? { status: turn.status as TurnOutcomeStatus,
          statusDetail: this.classifyStatusDetail(turn.status as TurnOutcomeStatus, ledger ?? []),
          ...(error !== undefined ? { error } : {}), ...(terminationReason !== undefined ? { terminationReason } : {}),
          ...(grade !== undefined ? { grade } : {}) };
        return { status: result.status, statusDetail: result.statusDetail, turn,
          toolCalls: state.getToolCallsExecuted(), iterations: state.getIteration(), state: working,
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(result.terminationReason !== undefined ? { terminationReason: result.terminationReason } : {}),
          ...(result.grade !== undefined ? { grade: result.grade } : {}) };
      }
      await this.deps.failAt?.("turn.completing", { sessionId, turnId });
      const timestamp = this.deps.now();
      const statusDetail = this.classifyStatusDetail(status, ledger ?? []);
      const result = { status, statusDetail, ...(error !== undefined ? { error } : {}),
        ...(terminationReason !== undefined ? { terminationReason } : {}), ...(grade !== undefined ? { grade } : {}),
        ...(completionEvidence !== undefined ? { completionEvidence } : {}) };
      // Normalize once to the JSON representation used by both durable stores.
      // This also detaches caller-owned error/evidence objects from the intent.
      const terminalOutcome: TerminalTurnOutcome | undefined = RecoveryController.isTerminal(status)
        ? JSON.parse(JSON.stringify({ version: 1, eventId: newEventId(), timestamp, ...result })) as TerminalTurnOutcome : undefined;
      const updated: Turn = { ...turn, status, completedAt: timestamp,
        ...(terminalOutcome !== undefined ? { terminalOutcome } : {}) };
      const priorVersion = terminalVersion(this.deps.store, sessionId);
      const wasReconciled = this.reconciledSessions.get(sessionId) === priorVersion;
      const version = terminalOutcome === undefined ? priorVersion : terminalVersion(this.deps.store, sessionId, true);
      await this.deps.store.updateTurn(updated);
      if (terminalOutcome !== undefined) {
        await this.publishTerminal(updated);
        try { await this.withdrawCancelledAsks(updated); }
        catch (error) { this.publishedTerminals.delete(turnId); throw error; }
        if (wasReconciled) this.rememberSession(sessionId, version);
      }
      else await this.deps.emit(sessionId, "turn.failed", { turnId, ...result }, turnId);
      await this.deps.failAt?.("turn.completed_acked", { sessionId, turnId });
      return { status, statusDetail, turn: updated, toolCalls: state.getToolCallsExecuted(), iterations: state.getIteration(), state: working,
        ...(terminalOutcome?.error !== undefined ? { error: terminalOutcome.error } : error !== undefined ? { error } : {}),
        ...(terminationReason !== undefined ? { terminationReason } : {}), ...(grade !== undefined ? { grade } : {}) };
    });
  }

  async parkForUserInput(
    ctx: TurnContext,
    state: AgentState,
    working: WorkingState,
    call: ToolCall,
    ledger: ToolExecutionRecord[],
  ): Promise<TurnOutcome> {
    const { sessionId, turnId } = ctx;
    const question = typeof call.args.question === "string" ? call.args.question : "";
    const reason = isAskReason(call.args.reason)
      ? (call.args.reason)
      : "missing_critical_input";
    const options =
      Array.isArray(call.args.options) && call.args.options.length > 0
        ? call.args.options.map((o) => String(o))
        : undefined;
    const request: AskUserRequest = {
      id: newAskId(),
      sessionId,
      turnId,
      reason,
      question,
      ...(options !== undefined ? { options } : {}),
      status: "pending",
      createdAt: this.deps.now(),
    };
    if (this.deps.askUserStore !== undefined) {
      await this.deps.askUserStore.create(request);
    }
    // Emit before parking so the host/UI can start rendering the prompt.
    await this.deps.emit(sessionId, "ask.user_asked", {
      askId: request.id,
      turnId,
      reason,
      question,
      ...(options !== undefined ? { options } : {}),
    }, turnId);
    await this.deps.emit(sessionId, "ask.turn_waiting", {
      askId: request.id,
      turnId,
      reason,
    }, turnId);
    // Advance the phase machine into the resumable waiting_user phase (not a
    // terminal). If a handler is wired, deliver the question synchronously
    // (a UI may still be out of band — the reply is captured via submitUserAnswer).
    if (this.deps.askUser !== undefined) {
      try {
        void Promise.resolve(this.deps.askUser({ ...request })).catch(err => {
          process.stderr.write(`[degraded] recovery-controller.askUser: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      } catch (err) {
        // P14-6: handler errors must never fail the turn — but they are
        // reported (the user may never have seen the question), never silent.
        process.stderr.write(`[degraded] recovery-controller.askUser: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    state.transition("waiting_user");
    // Persist the paused status on the turn record (not a completion).
    const turn = await this.deps.store.getTurn(turnId);
    if (turn) {
      const updated: Turn = { ...turn, status: "waiting_for_user" };
      await this.deps.store.updateTurn(updated);
    }
    const detail: TurnOutcomeDetail = this.classifyStatusDetail("waiting_for_user", ledger);
    return {
      status: "waiting_for_user",
      statusDetail: detail,
      turn:
        (await this.deps.store.getTurn(turnId)) ??
        ({ id: turnId, sessionId, input: { sessionId, text: "" }, status: "waiting_for_user", startedAt: this.deps.now() } as Turn),
      toolCalls: state.getToolCallsExecuted(),
      iterations: state.getIteration(),
      state: working,
      pendingAsk: request,
    };
  }

  /** P1-1: park the turn waiting for approval resolution. */
  async parkForApproval(
    ctx: TurnContext,
    state: AgentState,
    working: WorkingState,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    argsHash: string,
    ledger: ToolExecutionRecord[],
  ): Promise<TurnOutcome> {
    const { sessionId, turnId } = ctx;
    state.transition("waiting_approval");
    const turn = await this.deps.store.getTurn(turnId);
    if (turn) {
      const updated: Turn = { ...turn, status: "waiting_for_approval" };
      await this.deps.store.updateTurn(updated);
    }
    const detail: TurnOutcomeDetail = this.classifyStatusDetail("waiting_for_approval", ledger);
    return {
      status: "waiting_for_approval",
      statusDetail: detail,
      turn:
        (await this.deps.store.getTurn(turnId)) ??
        ({ id: turnId, sessionId, input: { sessionId, text: "" }, status: "waiting_for_approval", startedAt: this.deps.now() } as Turn),
      toolCalls: state.getToolCallsExecuted(),
      iterations: state.getIteration(),
      state: working,
      pendingApproval: { toolCallId, toolName, args, argsHash },
    };
  }

  async checkpoint(
    ctx: TurnContext,
    working: WorkingState,
    state: AgentState,
    toolLedger: ToolExecutionRecord[],
    reason: string,
    budgetUsage?: CheckpointBudgetUsage,
  ): Promise<void> {
    const { session, turnId } = ctx;
    if (this.deps.checkpointStore === undefined) return;
    const snapshot = state.snapshot();
    let childSessions: SessionId[];
    let lastEventSequence: number;
    try {
      childSessions = (await this.deps.store.listSessions({ parentId: session.id })).map((s) => s.id);
      lastEventSequence = (await this.deps.events.nextSequence(session.id)) - 1;
    } catch (err) {
      await this.deps.emit(session.id, "checkpoint.failed", {
        turnId,
        reason,
        error: `session/event read failed: ${err instanceof Error ? err.message : String(err)}`,
      }, turnId);
      return;
    }
    try {
      const checkpoint: CheckpointData = buildCheckpoint({
        checkpointId: newCheckpointId(),
        schemaVersion: 1,
        sessionId: session.id,
        turnId,
        agentId: session.agentId,
        createdAt: this.deps.now(),
        reason,
        phase: snapshot.phase,
        iteration: snapshot.iteration,
        toolCallsExecuted: snapshot.toolCallsExecuted,
        state: working,
        ...(budgetUsage !== undefined ? { budgetUsage } : {}),
        toolLedger,
        childSessions,
        lastEventSequence,
        effectiveAgentConfigRef: EFFECTIVE_AGENT_SNAPSHOT_KEY,
        contextRefs: [],
      });
      await this.deps.checkpointStore.save(checkpoint);
      await this.deps.emit(session.id, "checkpoint.created", {
        turnId,
        checkpointId: checkpoint.checkpointId,
        reason,
        iteration: snapshot.iteration,
        phase: snapshot.phase,
        lastEventSequence,
      }, turnId);
    } catch (err) {
      // Observable, non-fatal: a checkpoint write failure must not kill the
      // agent loop (the transcript/state stores are unchanged).
      await this.deps.emit(session.id, "checkpoint.failed", {
        turnId,
        reason,
        error: err instanceof Error ? err.message : String(err),
      }, turnId);
    }
  }

  async reconstructResumeState(
    sessionId: SessionId,
    turnId: TurnId | undefined,
    checkpoint: CheckpointData,
  ): Promise<{
    working: WorkingState;
    committedSideEffects: ToolExecutionRecord[];
    replayedToolLedger: ToolExecutionRecord[];
    unresolvedTools: UnresolvedToolExecution[];
    replayedEventCount: number;
    replayedVerificationFailures: number;
  }> {
    const working: WorkingState = structuredClone(checkpoint.state) as WorkingState;
    const events = (await this.deps.events.list(sessionId, { afterSequence: checkpoint.lastEventSequence }))
      .filter(event => turnId === undefined || event.turnId === turnId).sort(
      (a, b) => a.sequence - b.sequence,
    );
    const replayedEventCount = events.length;

    // Which tools produced a persisted result message after the checkpoint?
    const completedIds = new Map<string, { count: number; createdAt: number }>();
    // Older runtimes persisted a synthetic assistant exec block but omitted
    // admissions. Only infer a legacy verification occurrence from a unique
    // such call plus an actual matching post-checkpoint process journal event.
    const verificationCalls = new Map<string, ToolCall | null>();
    const assistantCallCounts = new Map<string, number>();
    const explicitAdmissions = new Set(events.filter(e => e.type === "tool.requested" || e.type === "verification.command_requested")
      .map(e => e.payload.toolCallId));
    if (turnId !== undefined) {
      const messages = await this.deps.store.listMessagesByTurn(sessionId, turnId);
      for (const message of messages) {
        if (message.role === "assistant") {
          for (const call of message.toolCalls ?? []) {
            assistantCallCounts.set(call.id, (assistantCallCounts.get(call.id) ?? 0) + 1);
            if (message.model === undefined && call.name === "exec" && !checkpoint.toolLedger.some(row => row.toolCallId === call.id)) {
              verificationCalls.set(call.id, verificationCalls.has(call.id) ? null : call);
            }
          }
        }
        if (message.role === "tool" && message.toolCallId !== undefined) {
          completedIds.set(message.toolCallId, {
            count: (completedIds.get(message.toolCallId)?.count ?? 0) + 1,
            createdAt: message.createdAt,
          });
        }
      }
    }
    // Reconstruct requested calls from the post-checkpoint event log.
    type Requested = { id: string; name: string; args: Record<string, unknown>; argsHash?: string; started: number; restartedAfterRefusal?: true; purpose?: "verification";
      outcome?: { status: ToolExecutionRecord["status"]; completed: number; preDispatch?: true } };
    const requested: Requested[] = [];
    const active = new Map<string, Requested>();
    const occurrences = new Map<string, number>();
    const admitted = new Set(replayedToolRequests(events));
    for (const event of events) {
      const id = typeof event.payload.toolCallId === "string" ? event.payload.toolCallId : event.id;
      const candidate = assistantCallCounts.get(id) === 1 ? verificationCalls.get(id) : undefined;
      const legacy = explicitAdmissions.has(id) ? undefined : candidate;
      if (legacy && !active.has(id) && (event.type === "tool.intent_persisted" || event.type === "tool.started" || event.type === "tool.completed" || event.type === "tool.failed")
        && (event.payload.tool === "exec" || event.payload.name === "exec")) {
        const occurrence: Requested = { id, name: "exec", args: legacy.args, started: event.timestamp, purpose: "verification" };
        requested.push(occurrence); active.set(id, occurrence); occurrences.set(id, 1);
      }
      if (event.type === "tool.requested" || event.type === "verification.command_requested") {
        if (event.type === "tool.requested" && !admitted.has(event)) continue;
        const verification = event.type === "verification.command_requested";
        const argsHash = verification && typeof event.payload.argsHash === "string" ? event.payload.argsHash : undefined;
        const occurrence: Requested = {
          id,
          name: verification ? "exec" : typeof event.payload.name === "string" ? event.payload.name : "unknown",
          args: verification ? (candidate && computeArgsHash(candidate.args) === argsHash ? candidate.args : {})
            : (event.payload.args as Record<string, unknown> | undefined) ?? {},
          started: event.timestamp,
          ...(verification ? { purpose: "verification", argsHash } : {}),
        };
        requested.push(occurrence); active.set(id, occurrence);
        occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
      } else if (event.type === "tool.started") {
        const occurrence = active.get(id);
        // A new attempt can have an unknown outcome even if the preceding
        // attempt never reached the executor.
        if (occurrence?.outcome?.preDispatch === true) {
          delete occurrence.outcome;
          occurrence.restartedAfterRefusal = true;
        }
      } else if (event.type === "tool.completed" || event.type === "tool.failed") {
        const occurrence = active.get(id);
        if (occurrence === undefined) continue;
        // The orchestrator may persist a returned denied/failed/cancelled
        // result before Core emits its terminal event or stores a message.
        // Fold in sequence order: a successful safe retry must supersede an
        // earlier failure of the same call. Never infer status from output.
        let status: ToolExecutionRecord["status"];
        let preDispatch = false;
        if (event.type === "tool.failed") {
          const error = event.payload.error as { code?: unknown } | undefined;
          status = error?.code === "PROCESS_TIMEOUT" || error?.code === "TOOL_TIMEOUT" ? "timeout"
            : occurrence.purpose === "verification" && typeof error?.code === "string" && isPermissionOrSandboxDenied(error.code as ErrorCode) ? "denied" : "failed";
          const previous = occurrence.outcome;
          // Core can repeat the orchestrator's terminal event. Keep the
          // refusal evidence, but never use it to erase an earlier outcome.
          preDispatch = (error?.code === "RESOURCE_LIMIT" || occurrence.purpose === "verification") &&
            (previous?.preDispatch === true || (previous === undefined && event.payload.preDispatch === true));
        } else if (event.payload.status === undefined) {
          status = "success"; // legacy Core success events omit status
        } else {
          const value = event.payload.status;
          status = value === "success" || value === "failed" || value === "denied" || value === "cancelled" || value === "timeout"
            ? value : "interrupted";
        }
        // A model may reuse its call id in another protocol-valid iteration.
        // Retries before the next request update this occurrence only; a new
        // request must never inherit or overwrite a previous execution.
        occurrence.outcome = { status, completed: event.timestamp, ...(preDispatch ? { preDispatch: true } : {}) };
      }
    }

    const committedSideEffects: ToolExecutionRecord[] = [];
    const replayedToolLedger: ToolExecutionRecord[] = [];
    const unresolvedTools: UnresolvedToolExecution[] = [];
    // A completed verification failure checkpoint carries the actual process
    // exit receipt and the gate feedback; it can continue its bounded repair
    // loop. Missing/unknown process receipts cannot be blindly rerun. Tail
    // events without that durable gate boundary remain conservative.
    for (const row of checkpoint.toolLedger) {
      if (row.purpose !== "verification" || !row.sideEffect || row.status === "success" || row.status === "denied" || row.preDispatch === true ||
        (row.status === "failed" && Number.isSafeInteger(row.verificationExitCode) && row.verificationExitCode !== 0)) continue;
      unresolvedTools.push({ purpose: "verification", toolCallId: row.toolCallId, tool: row.tool, argsHash: row.argsHash, started: row.started,
        sideEffect: true, sideEffectScope: this.deps.semanticsOf(row.tool).sideEffectScope });
    }
    for (const info of requested) {
      const semantics = this.deps.semanticsOf(info.name);
      const sideEffect = semantics.sideEffectScope !== "none";
      const outcome = info.outcome;
      const legacy = completedIds.get(info.id);
      // Message-only legacy evidence has no execution/step identity. Accept
      // the unambiguous single-call case, otherwise preserve reconciliation
      // rather than using an earlier result to certify a new side effect.
      const legacyCompleted = info.purpose !== "verification" && !info.restartedAfterRefusal && occurrences.get(info.id) === 1 && legacy?.count === 1
        && legacy.createdAt >= info.started && !checkpoint.toolLedger.some(row => row.toolCallId === info.id);
      const status = outcome?.status ?? (legacyCompleted ? "success" : undefined);
      if (status === undefined || status === "interrupted" || (sideEffect && status !== "success" && status !== "denied" && outcome?.preDispatch !== true)) {
        // A failed/cancelled write or process can have partial effects. Keep
        // the existing reconciliation barrier without claiming completion.
        unresolvedTools.push({
          ...(info.purpose === "verification" ? { purpose: "verification" } : {}),
          toolCallId: info.id as ToolCallId,
          tool: info.name,
          argsHash: info.argsHash ?? computeArgsHash(info.args),
          started: info.started,
          sideEffect,
          // P16-2: carry the declared scope so the reconciliation policy can
          // classify safe-retry vs needs-verification vs never-auto.
          sideEffectScope: semantics.sideEffectScope,
        });
      }
      if (status === undefined) continue;
      const fakeCall = { id: info.id as ToolCallId, name: info.name, args: info.args };
      if (fakeCall.name === "update_plan" && status === "success" && Array.isArray(fakeCall.args.mutations)) {
        for (const mutation of fakeCall.args.mutations as WorkingStateMutation[]) applyWorkingStateMutation(working, mutation);
      } else {
        if (info.purpose !== "verification" && (status === "interrupted" || status === "cancelled")) working.failures.push(`${fakeCall.name}: ${status}`);
        if (status !== "interrupted") updateWorkingState(fakeCall, { status, output: "" },
          working, semantics, info.purpose !== "verification");
      }
      const record: ToolExecutionRecord = {
        toolCallId: info.id as ToolCallId,
        tool: info.name,
        argsHash: info.argsHash ?? computeArgsHash(info.args),
        started: info.started,
        completed: outcome?.completed ?? info.started,
        status,
        sideEffect,
        ...(info.purpose === "verification" ? { purpose: "verification" } : {}),
        ...(outcome?.preDispatch === true && info.purpose === "verification" ? { preDispatch: true } : {}),
      };
      replayedToolLedger.push(record);
      if (sideEffect && status === "success") committedSideEffects.push(record);
    }
    let replayedVerificationFailures = 0;
    for (const event of events) {
      if (event.type !== "verification.failed") continue;
      // Old checkpoints without a turn ID cannot attribute the failure count.
      if (turnId !== undefined) replayedVerificationFailures += 1;
      if (typeof event.payload.error === "string") {
        working.failures.push(`verification: ${event.payload.error}`);
      }
    }

    return { working, committedSideEffects, replayedToolLedger, unresolvedTools, replayedEventCount, replayedVerificationFailures };
  }
}
