/**
 * Q-1: model-call + post-completion processing extracted from runtime.ts.
 * Owns callModelWithRetry (streaming receive, pure retry decision, reactive
 * compaction) and handleModelCompletion (wall-clock, append assistant
 * message, verification gate + retry, finishReason dispatch, ask-user gate).
 *
 * Method bodies are byte-for-byte the ones that lived on AgentRuntime — only
 * `this.<field>` → `this.deps.<field>` changed. Cross-cutting runtime methods
 * (checkpoint / finishTurn / parkForUserInput / runVerificationGate /
 * wallClockExceeded) arrive as injected functions bound to the runtime (or to
 * the verification controller), so this module never imports runtime.ts.
 * `compactCounter` is shared BY REFERENCE with the context controller.
 */

import { errorInfo, estimateSpecsTokens, newMessageId, newModelCallId, newRepairId, repairDuplicateToolCallIds, repairMalformedToolCalls, sleep as timerSleep } from "@ar/contracts";
import type {
  AgentDefinition,
  AgentEvent,
  CheckpointBudgetUsage,
  Message,
  ModelCallId,
  ModelClient,
  ModelFinalResult,
  ModelRetryPayload,
  SessionId,
  SessionStore,
  StepExecutionSnapshot,
  TerminationReason,
  Timer,
  ToolCall,
  ToolExecutionRecord,
  ToolSpec,
  Turn,
  TurnId,
  Usage,
  WorkingState,
} from "@ar/contracts";
import { AgentError } from "../errors.js";
import { validAskGateArgs } from "./ask-gate.js";
import type { ToolSelector } from "../tools/tool-selector.js";
import { AgentState } from "../state/agent-state.js";
import { RecoveryPolicy } from "../recovery/recovery.js";
import {
  ASK_GATE_TOOL,
  appendUnexecutedToolResults,
  buildStateDigest,
  decideModelRetry,
  rethrowIfKill,
} from "./turn-helpers.js";
import type {
  FaultPoint,
  FaultPointContext,
  ModelCallResult,
  TurnContext,
  TurnOutcome,
  TurnOutcomeStatus,
} from "./turn-helpers.js";

import type { VerificationGateResult } from "./verification-controller.js";

import type {
  UsageSnapshot,
} from "@ar/contracts";

// A production Harness need not opt into tool/strategy recovery to survive a
// transport reset before output. Explicit policies still take precedence.
const STREAM_START_RECOVERY = new RecoveryPolicy({ maxAttempts: 3, retryDelayMs: 250 });

/**
 * P0-9: merge a usage snapshot into an accumulator. CONTRACT: `usage` events
 * are cumulative snapshots (inputTokens = tokens this call consumed so far),
 * never deltas — so a later snapshot REPLACES the fields it carries instead of
 * adding. Fields absent from a snapshot keep the previous value. This feeds
 * `model.completed.usage`, the single usage record metrics sum (no double
 * count between model.usage and model.completed).
 */
export function mergeUsage(current: UsageSnapshot | undefined, snap: UsageSnapshot): UsageSnapshot {
  const next: UsageSnapshot = { ...current };
  if (snap.inputTokens !== undefined) next.inputTokens = snap.inputTokens;
  if (snap.outputTokens !== undefined) next.outputTokens = snap.outputTokens;
  if (snap.contextTokens !== undefined) next.contextTokens = snap.contextTokens;
  // P20-1: cache accounting rides the same cumulative-snapshot contract.
  if (snap.cacheReadTokens !== undefined) next.cacheReadTokens = snap.cacheReadTokens;
  if (snap.cacheCreationTokens !== undefined) next.cacheCreationTokens = snap.cacheCreationTokens;
  if (snap.cacheUsageSource !== undefined) next.cacheUsageSource = snap.cacheUsageSource;
  if (snap.cacheUsageIssue !== undefined) {
    next.cacheUsageIssue = snap.cacheUsageIssue;
    delete next.cacheReadTokens;
    delete next.cacheUsageSource;
  } else if (snap.cacheReadTokens !== undefined) {
    delete next.cacheUsageIssue;
  }
  if (snap.estimatedCostUsd !== undefined) next.estimatedCostUsd = snap.estimatedCostUsd;
  // P20-1: provenance is sticky — a later snapshot may carry it explicitly;
  // once "measured" it stays measured (real data beats an earlier guess).
  if (snap.source !== undefined && (next.source === undefined || snap.source === "measured")) {
    next.source = snap.source;
  }
  return next;
}

/**
 * P20-1: finalize a per-call usage record for `model.completed`. A provider
 * that returned nothing yields `{ source: "unknown" }` — NEVER a bare 0-cost
 * record (a 0 would fabricate a free call). A provider that returned numbers
 * yields a `measured` record; `estimated` is reserved for host-side guesses.
 */
export function finalizeUsage(usage: UsageSnapshot | undefined): UsageSnapshot {
  if (usage === undefined || Object.keys(usage).length === 0) {
    return { source: "unknown" };
  }
  if (usage.source === undefined) {
    // Numbers present but provenance not declared by the provider.
    return { ...usage, source: "measured" };
  }
  return usage;
}

/** Q-1: result of handleModelCompletion — tells the turn loop what to do next. */
export type CompletionResult =
  | { action: "continue_loop"; verificationFailures: number }
  | { action: "finish"; outcome: TurnOutcome }
  | { action: "proceed"; toolCalls: ToolCall[] };

/** The completed branch of ModelCallResult, minus the loop-local
 *  `reactiveCompacted` flag (handled by the caller). */
export type ModelCompletionInput = {
  status: "completed";
  callId: ModelCallId;
  assistantText: string;
  /** Thinking-mode reasoning accumulated from reasoning_delta events. */
  reasoningText: string;
  calls: ToolCall[];
  final: ModelFinalResult | undefined;
  callStartedAt: number;
  timeToFirstTokenMs: number | undefined;
  /** P0-9: usage accumulated from usage snapshots for THIS call. */
  usage: UsageSnapshot | undefined;
};

/** Count a final-only response without double-counting repeated streamed
 *  output or refunding a longer visible prefix. Replay needs the same count. */
export function modelOutputChars(result: ModelCompletionInput): number {
  return Math.max(result.assistantText.length, result.final?.text?.length ?? 0);
}

export interface ModelCallControllerDeps {
  store: SessionStore;
  emit: (
    sessionId: SessionId,
    type: AgentEvent["type"],
    payload: Record<string, unknown>,
    turnId?: TurnId,
    spans?: { spanId?: string; parentSpanId?: string },
  ) => Promise<AgentEvent>;
  now: () => number;
  failAt: (point: FaultPoint, ctx: FaultPointContext) => Promise<void>;
  /** P23-3: tool advertisement is FROZEN in the step snapshot — the model
   *  controller never consults a live selector or the catalog here. */
  readonly _stepFrozenAdvertisementOnly?: never;
  recovery?: RecoveryPolicy;
  timer: Timer;
  compactCounter: { value: number };
  maxVerificationFailures: number;
  /** checkpointPolicy.afterVerification — resolved once at construction. */
  afterVerificationCheckpoint: boolean;
  /** this.context?.budget.maxTokens ?? 0 — resolved once at construction. */
  contextBudgetMaxTokens: number;
  checkpoint: (
    ctx: TurnContext,
    working: WorkingState,
    state: AgentState,
    toolLedger: ToolExecutionRecord[],
    reason: string,
    budgetUsage?: CheckpointBudgetUsage,
  ) => Promise<void>;
  finishTurn: (
    ctx: TurnContext,
    status: TurnOutcomeStatus,
    state: AgentState,
    working: WorkingState,
    error?: ReturnType<typeof errorInfo>,
    terminationReason?: TerminationReason,
    ledger?: ToolExecutionRecord[],
    completionEvidence?: import("@ar/contracts").CompletionEvidence,
  ) => Promise<TurnOutcome>;
  parkForUserInput: (
    ctx: TurnContext,
    state: AgentState,
    working: WorkingState,
    call: ToolCall,
    ledger: ToolExecutionRecord[],
  ) => Promise<TurnOutcome>;
  runVerificationGate: (ctx: TurnContext, working: WorkingState, ledger: ToolExecutionRecord[], timeLimitExceeded: () => boolean) => Promise<VerificationGateResult | undefined>;
  /** Accepted input for this turn must be sampled before a successful stop. */
  hasPendingSteering?: (ctx: TurnContext) => Promise<boolean>;
  /** Close actor admission before awaited successful completion commits.
   * False means an already-admitted correction requires another sample. */
  closeSteeringForCompletion?: (ctx: TurnContext) => Promise<boolean>;
  wallClockExceeded: (agent: AgentDefinition, turn: Turn) => number | undefined;
}

export class ModelCallController {
  constructor(private readonly deps: ModelCallControllerDeps) {}

  /** Both a transport failure and a terminal provider error settle only
   *  visible deltas. The after-append fence is the sole public message. */
  private async recordStreamFailure(ctx: TurnContext, callId: ModelCallId, error: ReturnType<typeof errorInfo>,
    text: string, { compaction = false, rejected = [] }: { compaction?: boolean; rejected?: readonly ToolCall[] } = {}): Promise<void> {
    const { sessionId, turnId } = ctx;
    let partial: Message | undefined;
    if (!compaction && text.length > 0) {
      partial = { id: newMessageId(), sessionId, turnId, role: "assistant", model: ctx.agent.model,
        content: text, incomplete: { reason: "model_error", callId }, createdAt: this.deps.now() };
      await this.deps.store.appendMessage(partial);
    }
    // Preserve per-id non-execution evidence for parsed JSON calls, never
    // replayable requests, argument fragments or synthetic tool messages.
    const unexecutedToolCallIds = [...new Set(rejected.filter(call => typeof call.id === "string" && call.id.length > 0
      && typeof call.args === "object" && call.args !== null && !Array.isArray(call.args)).map(call => call.id))];
    await this.deps.emit(sessionId, "model.failed", { callId, error,
      ...(unexecutedToolCallIds.length ? { unexecutedToolCallIds } : {}),
      ...(compaction ? { purpose: "compaction" } : {}),
      ...(partial ? { messageId: partial.id, text: partial.content, incomplete: partial.incomplete } : {}),
    }, turnId);
  }

  private async continueForSteering(ctx: TurnContext, state: AgentState, verificationFailures: number): Promise<CompletionResult | undefined> {
    if (!await this.deps.hasPendingSteering?.(ctx)) return undefined;
    // Re-enter the existing bounded loop: its next sampling boundary performs
    // the durable append/consume, including crash reconciliation, exactly once.
    state.nextIteration();
    return { action: "continue_loop", verificationFailures };
  }

  private async prepareSuccessfulCompletion(ctx: TurnContext, state: AgentState, verificationFailures: number): Promise<CompletionResult | undefined> {
    if (this.deps.closeSteeringForCompletion === undefined) return this.continueForSteering(ctx, state, verificationFailures);
    if (await this.deps.closeSteeringForCompletion(ctx)) return undefined;
    state.nextIteration();
    return { action: "continue_loop", verificationFailures };
  }

  /**
   * Q-1: post-completion processing extracted from runTurn. Handles:
   *   - signal aborted / final undefined / wall clock exceeded
   *   - append assistant message + emit model.completed
   *   - finishReason dispatch (stop → verification gate; tool_calls → proceed;
   *     error/cancelled → fail)
   *   - ask-user gate detection
   * Returns a discriminated union telling the caller what to do next.
   */
  async handleModelCompletion(
    ctx: TurnContext,
    modelResult: ModelCompletionInput,
    turn: Turn,
    working: WorkingState,
    state: AgentState,
    toolLedger: ToolExecutionRecord[],
    lastReportTokens: number | undefined,
    verificationFailures: number,
    step?: StepExecutionSnapshot,
    /** Record the call first, then meter once before any continuation/finish. */
    accountCompletion?: () => Promise<{ error: ReturnType<typeof errorInfo>; terminationReason: TerminationReason } | undefined>,
  ): Promise<CompletionResult> {
    const { sessionId, turnId, signal, agent } = ctx;
    const { assistantText, reasoningText, calls, final, callStartedAt, timeToFirstTokenMs, callId, usage } = modelResult;

    if (signal.aborted && !final) {
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "cancelled", state, working, undefined, "cancelled", toolLedger) };
    }
    if (!final) {
      const info = errorInfo("MODEL_ERROR", "model ended without completion");
      await this.deps.emit(sessionId, "model.failed", { error: info }, turnId);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, info, "model_error", toolLedger) };
    }

    const wallElapsedAfterModel = this.deps.wallClockExceeded(agent, turn);

    // P19-5: typed protocol self-heal BEFORE anything executes. Duplicate call
    // ids are deduped (first wins — double execution is a double-effect risk)
    // and malformed calls (args not a plain object) are dropped, each with
    // repair evidence preserved via `protocol.repaired`. If the resulting set
    // is empty on a tool_calls turn the turn FAILS SAFE via
    // `protocol.repair_failed` — never a fabricated completion.
    // A length cap or provider error is not completed tool intent. Never
    // repair, commit or execute possibly truncated operations.
    const streamError = final.finishReason === "error" ? final.error ?? errorInfo("MODEL_ERROR", "model finished with error") : undefined;
    const capped = final.finishReason === "length";
    let repairedCalls = streamError || capped ? [] : final.toolCalls ?? calls;
    let malformedFailure: ReturnType<typeof errorInfo> | undefined;
    if (repairedCalls.length > 0) {
      const dedup = repairDuplicateToolCallIds(repairedCalls, () => newRepairId());
      repairedCalls = dedup.calls;
      const malformed = repairMalformedToolCalls(repairedCalls, () => newRepairId());
      repairedCalls = malformed.calls;
      for (const repair of [...dedup.repairs, ...malformed.repairs]) {
        await this.deps.emit(sessionId, "protocol.repaired", {
          repairId: repair.repairId,
          kind: repair.kind,
          action: repair.action,
          evidence: repair.evidence,
        }, turnId);
      }
      if (repairedCalls.length === 0 && (final.toolCalls ?? calls).length > 0) {
        await this.deps.emit(sessionId, "protocol.repair_failed", {
          kind: "malformed_structured_output",
          reason: "every requested tool call was unrecoverable (duplicate/malformed)",
        }, turnId);
        malformedFailure = errorInfo("MODEL_ERROR", "model requested tool calls but all were unrecoverable");
      }
    }
    const toolCalls = repairedCalls;
    const reasoningContent = final.reasoningContent ?? reasoningText;
    // A cap is a metered completion, not a failed stream. Keep only its
    // visible prefix; a reasoning/tool-only cap has no answer to replay.
    const text = final.text ?? assistantText;
    const accountingOnly = streamError !== undefined || (capped && text.length === 0);
    if (!accountingOnly) await this.deps.store.appendMessage({
      id: newMessageId(),
      sessionId,
      turnId,
      role: "assistant",
      // The model that actually answered this call. `session.model` is mutable
      // (session/selectModel), so history projections must read provenance from
      // the message instead of the live session row.
      model: agent.model,
      content: text,
      ...(capped ? { incomplete: { reason: "output_limit", callId } } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(!capped && reasoningContent.length > 0 ? { reasoningContent } : {}),
      createdAt: this.deps.now(),
    });
    await this.deps.emit(sessionId, "model.completed", {
      callId,
      finishReason: final.finishReason,
      ...(accountingOnly ? { accountingOnly: true, outputChars: modelOutputChars(modelResult) } : { text }),
      final: final.finishReason === "stop" && toolCalls.length === 0,
      toolCalls: toolCalls.length,
      durationMs: this.deps.now() - callStartedAt,
      ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
      // P20-1: the single usage record for THIS call, with provenance —
      // never a bare 0 when the provider gave nothing.
      usage: finalizeUsage(usage),
    }, turnId, { spanId: callId });

    // P2-41/PROTOCOL: the assistant message above carries `tool_calls`, so the
    // wire protocol requires one `tool` message per `tool_call_id` IMMEDIATELY
    // after it — nothing may be interleaved and none may be missing. Every path
    // below that does NOT hand these calls to the executor must therefore answer
    // them first. Otherwise the NEXT request (this turn's next iteration, a
    // later turn on the same session, or a resume) is rejected by a strict
    // OpenAI-compatible upstream with HTTP 400 ("An assistant message with
    // 'tool_calls' must be followed by tool messages responding to each
    // 'tool_call_id'"). Previously the error/cancelled and parked-ask paths left
    // the calls dangling, and the `stop` path could append a verification
    // observation straight after them.
    const settleUnexecutedToolCalls = (reason: (call: ToolCall) => string) =>
      appendUnexecutedToolResults(this.deps.store, ctx, toolCalls, reason, this.deps.now);

    const finishAtDurationLimit = async (elapsed: number): Promise<CompletionResult> => {
      await this.deps.emit(sessionId, "run.limit_reached", { limit: "maxDurationMs", used: elapsed, allowed: agent.limits.maxDurationMs }, turnId);
      return { action: "finish", outcome: await this.deps.finishTurn(
        ctx, "failed", state, working,
        errorInfo("RESOURCE_LIMIT", `maxDurationMs (${agent.limits.maxDurationMs}ms) exceeded after ${elapsed}ms`),
        "time_limit", toolLedger,
      ) };
    };

    // Preserve the visible prefix even if metering cancels the turn or
    // discovers a budget breach. The original terminal precedence still wins.
    if (streamError) await this.recordStreamFailure(ctx, callId, streamError, assistantText, { rejected: final.toolCalls ?? calls });
    const completionBreach = await accountCompletion?.();
    // Even a response that cannot proceed has completed and consumed usage.
    // Preserve the original terminal reason only after the durable call and
    // its single accounting callback; no rejected/cancelled intent may run.
    if (signal.aborted) {
      await settleUnexecutedToolCalls(call => `[not executed] the turn was cancelled after the model completed; "${call.name}" did not run.`);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "cancelled", state, working, undefined, "cancelled", toolLedger) };
    }
    if (wallElapsedAfterModel !== undefined) {
      await settleUnexecutedToolCalls(call => `[not executed] the completed model call exceeded the turn duration; "${call.name}" did not run.`);
      return finishAtDurationLimit(wallElapsedAfterModel);
    }
    if (malformedFailure !== undefined) {
      await this.deps.emit(sessionId, "model.failed", { error: malformedFailure }, turnId);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, malformedFailure, "model_error", toolLedger) };
    }
    if (completionBreach !== undefined) {
      await settleUnexecutedToolCalls(call => `[not executed] the completed model call exhausted its budget; "${call.name}" did not run.`);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working,
        completionBreach.error, completionBreach.terminationReason, toolLedger) };
    }

    if (capped) {
      await this.deps.emit(sessionId, "run.limit_reached", { limit: "maxOutputTokens", finishReason: "length", discardedToolCalls: (final.toolCalls ?? calls).length }, turnId);
      state.terminate("completed");
      // Preserve the partial answer and let the user continue in a new turn.
      // No verification ran, so this cannot be graded verified_complete.
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "completed", state, working, undefined, "context_limit", toolLedger) };
    }

    if (final.finishReason === "stop") {
      // A provider may report `stop` (or any non-`tool_calls` reason) while the
      // stream still carried tool calls; those calls are NOT executed on this
      // path, so they are settled before any verification observation is
      // appended.
      await settleUnexecutedToolCalls(
        (call) => `[not executed] the model finished with "stop" after requesting "${call.name}"; no tool ran.`,
      );
      const correction = await this.continueForSteering(ctx, state, verificationFailures);
      if (correction !== undefined) return correction;
      await this.deps.failAt("verification.started", { sessionId, turnId });
      const verificationStartedAt = this.deps.now();
      const gate = await this.deps.runVerificationGate(ctx, working, toolLedger,
        () => this.deps.wallClockExceeded(agent, turn) !== undefined);
      if (signal.aborted) {
        return { action: "finish", outcome: await this.deps.finishTurn(ctx, "cancelled", state, working, undefined, "cancelled", toolLedger) };
      }
      const wallElapsedAfterVerification = this.deps.wallClockExceeded(agent, turn);
      if (wallElapsedAfterVerification !== undefined) return finishAtDurationLimit(wallElapsedAfterVerification);
      if (gate !== undefined) {
        if (gate.status !== "passed") {
          verificationFailures += 1;
          state.nextIteration();
          working.failures.push(`verification: ${gate.reason}`);
          await this.deps.emit(sessionId, "verification.failed", { error: gate.reason, attempt: verificationFailures, maxAttempts: this.deps.maxVerificationFailures, durationMs: this.deps.now() - verificationStartedAt }, turnId);
          if (verificationFailures < this.deps.maxVerificationFailures) {
            // plan.md Phase 4/7: MODEL_STOPPED ≠ done. Inject a structured
            // failure observation and continue the loop; the model gets a
            // bounded number of chances to fix the reported problem.
            await this.deps.store.appendMessage({
              id: newMessageId(),
              sessionId,
              turnId,
              role: "system",
              content:
                `[verification failed — attempt ${verificationFailures}/${this.deps.maxVerificationFailures}]\n` +
                `${gate.reason}\n` +
                "The task is NOT complete. Fix the reported problem and verify again.",
              createdAt: this.deps.now(),
            });
          }
          // Persist the observed failure and its consumed retry BEFORE the
          // boundary can be acknowledged or another model request can start.
          if (this.deps.afterVerificationCheckpoint) {
            await this.deps.checkpoint(ctx, working, state, toolLedger, "verification:failed", {
              ...(lastReportTokens !== undefined ? { maxTokens: this.deps.contextBudgetMaxTokens, usedTokens: lastReportTokens } : { maxTokens: this.deps.contextBudgetMaxTokens }),
              verificationRetries: verificationFailures,
            });
          }
          if (verificationFailures < this.deps.maxVerificationFailures) {
            return { action: "continue_loop", verificationFailures };
          }
          await this.deps.emit(sessionId, "run.limit_reached", { limit: "maxVerificationFailures", used: verificationFailures, allowed: this.deps.maxVerificationFailures }, turnId);
          return { action: "finish", outcome: await this.deps.finishTurn(
            ctx, "failed", state, working,
            errorInfo("VERIFICATION_FAILED", gate.reason),
            "verification_failed",
            toolLedger,
          ) };
        }
        if (this.deps.afterVerificationCheckpoint) {
          await this.deps.checkpoint(ctx, working, state, toolLedger, "verification:passed",
            lastReportTokens !== undefined ? { maxTokens: this.deps.contextBudgetMaxTokens, usedTokens: lastReportTokens } : undefined);
        }
        const correctionAfterVerification = await this.prepareSuccessfulCompletion(ctx, state, verificationFailures);
        if (correctionAfterVerification !== undefined) return correctionAfterVerification;
        if (signal.aborted) {
          return { action: "finish", outcome: await this.deps.finishTurn(ctx, "cancelled", state, working, undefined, "cancelled", toolLedger) };
        }
        await this.deps.emit(sessionId, "verification.completed", { passed: true, durationMs: this.deps.now() - verificationStartedAt }, turnId);
        state.terminate("completed");
        // P19-1: carry the gate's evidence into finishTurn so the terminal
        // grade is verified_complete (all checks) or verified_partial (some).
        return { action: "finish", outcome: await this.deps.finishTurn(ctx, "completed", state, working, undefined, "verified_complete", toolLedger, gate.evidence) };
      }
      const correctionAfterGate = await this.prepareSuccessfulCompletion(ctx, state, verificationFailures);
      if (correctionAfterGate !== undefined) return correctionAfterGate;
      if (signal.aborted) {
        return { action: "finish", outcome: await this.deps.finishTurn(ctx, "cancelled", state, working, undefined, "cancelled", toolLedger) };
      }
      state.terminate("completed");
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "completed", state, working, undefined, "model_stopped", toolLedger) };
    }
    if (final.finishReason === "tool_calls" && toolCalls.length === 0) {
      const info = errorInfo("MODEL_ERROR", "model requested tool calls but produced none");
      await this.deps.emit(sessionId, "model.failed", { error: info }, turnId);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, info, "model_error", toolLedger) };
    }
    if (streamError) {
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, streamError, "model_error", toolLedger) };
    }
    if (final.finishReason === "cancelled") {
      // P2-41/PROTOCOL: committed calls must be answered even on cancellation.
      await settleUnexecutedToolCalls(
        (call) =>
          `[not executed] the model call ended with "${final!.finishReason}" after requesting "${call.name}"; no tool ran.`,
      );
      const info = final.error ?? errorInfo("MODEL_ERROR", `model finished with ${final.finishReason}`);
      await this.deps.emit(sessionId, "model.failed", { error: info }, turnId);
      return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, info, "model_error", toolLedger) };
    }

    state.nextIteration();
    // P2-43: the ask-user gate is a FORMAL runtime phase, not a tool that
    // executes. When the model targets ASK_GATE_TOOL, park the turn as
    // `waiting_for_user` (durable pending request recorded; phase = waiting_user;
    // ask.user_asked + ask.turn_waiting emitted) and return that outcome. The
    // host captures the reply through the askUserStore / askUser handler and
    // resumes (see submitUserAnswer + resume). If the gate is not configured
    // (no store), the call becomes an explicit "tool unavailable" observation —
    // still NOT a fabricated side-effect error.
    const askCall = toolCalls.find((c) => c.name === ASK_GATE_TOOL);
    if (askCall !== undefined) {
      const admitted = step?.tools.formalActionSpecs?.some(spec => spec.name === ASK_GATE_TOOL) === true;
      if (!admitted || !validAskGateArgs(askCall.args)) {
        const info = errorInfo(admitted ? "TOOL_SCHEMA_ERROR" : "TOOL_NOT_IN_STEP", admitted ? "The ask_user phase arguments do not match its advertised schema" : "The ask_user phase is unavailable in this frozen step");
        await settleUnexecutedToolCalls(() => `[not executed] ${info.message}; no question or workspace operation was created.`);
        return { action: "finish", outcome: await this.deps.finishTurn(ctx, "failed", state, working, info, "tool_error", toolLedger) };
      }
      // P2-41/PROTOCOL: the ask gate is a formal runtime PHASE — no tool
      // executes. The assistant message still carries `tool_calls`, so every
      // requested call (the ask and any sibling) is answered before parking;
      // otherwise the resumed turn replays a dangling `tool_calls` block and the
      // upstream rejects it.
      await settleUnexecutedToolCalls((call) =>
        call.name === ASK_GATE_TOOL
          ? "[ask_user] the question was delivered to the user; the turn is parked awaiting their reply."
          : `[not executed] the turn parked for user input before "${call.name}" ran.`,
      );
      return { action: "finish", outcome: await this.deps.parkForUserInput(ctx, state, working, askCall, toolLedger) };
    }
    return { action: "proceed", toolCalls };
  }

  /**
   * Q-1: model call with bounded retry — extracted from runTurn. Handles:
   *   - streaming model responses (text/reasoning/tool-call deltas)
   *   - per-attempt latency (time to first token + total)
   *   - retry decisions via decideModelRetry (pure)
   *   - reactive compaction on context overflow (checkpoint + state digest)
   *   - provider-internal retry events
   * Returns a discriminated union; the caller handles finishTurn for
   * cancelled/failed and runs post-completion for completed.
   */
  async callModelWithRetry(
    ctx: TurnContext,
    client: ModelClient,
    history: Message[],
    system: string,
    working: WorkingState,
    state: AgentState,
    toolLedger: ToolExecutionRecord[],
    lastReportTokens: number | undefined,
    reactiveCompacted: boolean,
    budget?: import("./run-budget.js").RunBudgetTracker,
    /** P15-2: the immutable step this model call belongs to — its id rides the
     *  model.started event so the step and its tool batch are attributable. */
    step?: StepExecutionSnapshot,
    compaction?: { maxTokens: number },
  ): Promise<ModelCallResult> {
    const { sessionId, turnId, signal } = ctx;

    let assistantText = "";
    let reasoningText = "";
    const calls: ToolCall[] = [];
    let final: ModelFinalResult | undefined;

    // Model request with bounded retry (plan.md Phase 4 recovery ladder:
    // "retry request" before surfacing failure). The RecoveryPolicy
    // bounds the attempts; each retry is observable via model.retry.
    // P1-20: per-attempt latency measurement (time to first token + total).
    // P0-9: every attempt is a distinct model call with its own callId so
    // usage + latency + retries attribute to the exact call that produced it.
    let callStartedAt = 0;
    let timeToFirstTokenMs: number | undefined;
    let firstTokenSeen = false;
    let callId: ModelCallId;
    let usage: UsageSnapshot | undefined;
    for (let attempt = 1; ; attempt += 1) {
      if (signal.aborted) return { status: "cancelled" };
      // Context preparation or an earlier retry can consume the remaining
      // active-turn time. Never start another sampling request after it.
      const beforeAttempt = budget?.onDurationCheck();
      if (beforeAttempt !== undefined) return { status: "duration_limit", breach: beforeAttempt };
      callId = newModelCallId();
      let modelFailed: ReturnType<typeof errorInfo> | undefined;
      usage = undefined;
      callStartedAt = this.deps.now();
      timeToFirstTokenMs = undefined;
      firstTokenSeen = false;
      await this.deps.emit(
        sessionId,
        "model.started",
        {
          callId,
          ...(compaction ? { purpose: "compaction" } : {}),
          ...(step !== undefined
            ? {
                stepId: step.record.stepId,
                // P23-1: the snapshot identity rides the event so replay /
                // explain can correlate one model call with one execution
                // snapshot WITHOUT trusting global state.
                toolRouterFingerprint: step.record.toolRouterFingerprint,
                policyFingerprint: step.record.policyFingerprint,
                environmentFingerprint: step.record.environmentFingerprint,
                contextFingerprint: step.record.contextFingerprint,
                instructionFingerprint: step.record.instructionFingerprint,
                // P23-7: exact context identity — ids/hashes only, never the
                // transcript text itself.
                contextMessageIds: [...step.context.messageIds],
                contextBlockIds: [...step.context.blockIds],
                // P32-1: the skill world identity when skills are pinned.
                ...(step.record.skillSnapshotFingerprint !== undefined
                  ? { skillSnapshotFingerprint: step.record.skillSnapshotFingerprint }
                  : {}),
              }
            : {}),
        },
        turnId,
        { spanId: callId },
      );
      try {
        await this.deps.failAt("model.next_call", { sessionId, turnId });
        // P23-3: the model-visible tool set is the FROZEN step advertisement —
        // formed once at snapshot build (selector + deferred applied there).
        // The controller never re-selects and never touches the live catalog.
        const tools: readonly ToolSpec[] = compaction ? [] : [...step?.tools.modelVisibleSpecs ?? [], ...step?.tools.formalActionSpecs ?? []];
        // P7-3: selection is observable (availability vs admitted vs dropped).
        // P18-2: advertisedTokens prices the advertisement so full vs deferred
        // schema cost is measurable end-to-end.
        await this.deps.emit(
          sessionId,
          "tools.selected",
          {
            callId,
            available: step?.advertised?.available ?? tools.length,
            selected: tools.length,
            dropped: [...(step?.advertised?.dropped ?? [])],
            advertisedTokens: estimateSpecsTokens(tools),
          },
          turnId,
        );
        // Journal/selection hooks above can themselves consume the last
        // millisecond. Settle the announced attempt without dispatching it.
        if (signal.aborted) return { status: "cancelled" };
        const beforeDispatch = budget?.onDurationCheck();
        if (beforeDispatch !== undefined) {
          await this.recordStreamFailure(ctx, callId,
            errorInfo("RESOURCE_LIMIT", "maxDurationMs exceeded before model provider dispatch"), "", { compaction: compaction !== undefined });
          return { status: "duration_limit", breach: beforeDispatch };
        }
        for await (const ev of client.generate({ messages: history, system, tools: [...tools], ...(compaction ? { maxTokens: compaction.maxTokens } : {}) }, signal)) {
          if (signal.aborted) break;
          await this.deps.failAt("model.stream", { sessionId, turnId });
          switch (ev.type) {
            case "text_delta":
              if (!firstTokenSeen) {
                firstTokenSeen = true;
                timeToFirstTokenMs = this.deps.now() - callStartedAt;
              }
              assistantText += ev.text;
              if (!compaction) await this.deps.emit(sessionId, "model.delta", { kind: "text", text: ev.text }, turnId);
              break;
            case "reasoning_delta":
              if (!firstTokenSeen) {
                firstTokenSeen = true;
                timeToFirstTokenMs = this.deps.now() - callStartedAt;
              }
              // Thinking-mode reasoning (deepseek reasoning_content). Persisted
              // on the assistant message so it can be passed back to providers
              // that require it; never surfaced as user-facing final output.
              reasoningText += ev.text;
              break;
            case "tool_call_delta":
              calls.push(ev.toolCall);
              if (!compaction) await this.deps.emit(sessionId, "model.delta", { kind: "tool_call", name: ev.toolCall.name }, turnId);
              break;
            case "completed":
              final = ev.result;
              // P0-9: a provider may only surface usage on the final result
              // (no usage events). Fold it in with the same snapshot semantics.
              if (final.usage !== undefined) usage = mergeUsage(usage, final.usage);
              break;
            case "error":
              throw new AgentError(ev.error);
            case "started":
              break;
            case "usage":
              // P0-9: cumulative snapshot contract — later snapshots replace
              // fields; never summed inline (see mergeUsage).
              usage = mergeUsage(usage, ev.usage);
              break;
            case "retry":
              // Provider-internal retry (retry taxonomy kind "provider",
              // Phase 11): observable, never swallowed.
              await this.deps.emit(sessionId, "retry.provider", { attempt: ev.attempt, error: ev.error, ...(compaction ? { purpose: "compaction" } : {}) }, turnId);
              break;
          }
        }
      } catch (err) {
        if (signal.aborted) {
          return { status: "cancelled" };
        }
        // P1-5: a simulated kill is not a recoverable model error.
        rethrowIfKill(err);
        modelFailed = err instanceof AgentError ? err.info : errorInfo("MODEL_ERROR", String(err));
      }

      // Q-1: pure retry decision extracted to turn-helpers.decideModelRetry.
      // The caller performs side effects based on the returned action.
      const retryAction = decideModelRetry(
        modelFailed,
        reactiveCompacted,
        (this.deps.recovery ?? (modelFailed?.retryable === true && modelFailed.safeToRetry === true
          && ["network", "server_error", "rate_limit"].includes(modelFailed.provider?.kind ?? "") ? STREAM_START_RECOVERY : undefined))?.decide("model_error", attempt),
        attempt,
      );

      if (retryAction.action === "success") break; // generate completed; caller meters even late completions

      // Preserve the real failed stream rather than retrying after an elapsed
      // deadline. Completed responses take the accounting path above instead.
      // An otherwise terminal provider error keeps its original classification;
      // it needs no further execution and therefore no retry admission.
      const failedAfterDeadline = retryAction.action === "fail" ? undefined : budget?.onDurationCheck();
      if (failedAfterDeadline !== undefined) {
        if (signal.aborted) return { status: "cancelled" };
        await this.recordStreamFailure(ctx, callId, modelFailed!, assistantText, { compaction: compaction !== undefined });
        return { status: "duration_limit", breach: failedAfterDeadline };
      }

      if (retryAction.action === "compact-and-retry") {
        // P23-6: reactive compaction CHANGED the model-visible world — the
        // stale step snapshot can never be reused. The compaction
        // orchestration (digest + checkpoint + history shrink) moves UP to
        // the runtime's outer sampling loop, which builds a NEW step. The
        // controller only declares the boundary.
        return { status: "rebuild_context", kind: "reactive_compaction" };
      }

      if (retryAction.action === "retry") {
        // P0-10: maxRetries — stop retrying before the retry is attempted.
        if (budget !== undefined) {
          const retryBreach = budget.onRetry();
          if (retryBreach !== undefined) {
            await this.deps.emit(sessionId, "run.limit_reached", { ...retryBreach }, turnId);
            return {
              status: "failed",
              error: errorInfo("RESOURCE_LIMIT", `maxRetries (${retryBreach.allowed}) reached`),
            };
          }
        }
        const retryPayload: ModelRetryPayload = { callId, attempt, error: modelFailed };
        await this.deps.emit(sessionId, "model.retry", { ...retryPayload, ...(compaction ? { purpose: "compaction" } : {}) }, turnId);
        if (retryAction.retryDelayMs > 0) {
          const run = budget?.snapshot();
          // The existing budget admits elapsed === allowed. Wake at the first
          // disallowed millisecond rather than sleeping through a long backoff.
          const delay = run?.limits.maxDurationMs === undefined ? retryAction.retryDelayMs
            : Math.min(retryAction.retryDelayMs, Math.max(0, run.limits.maxDurationMs - run.durationMs + 1));
          await timerSleep(this.deps.timer, delay, signal);
        }
        if (signal.aborted) return { status: "cancelled" };
        const afterBackoff = budget?.onDurationCheck();
        if (afterBackoff !== undefined) {
          await this.recordStreamFailure(ctx, callId, modelFailed!, assistantText, { compaction: compaction !== undefined });
          return { status: "duration_limit", breach: afterBackoff };
        }
        assistantText = "";
        reasoningText = "";
        calls.length = 0;
        final = undefined;
        continue;
      }

      // A transport failure has no provider completion or usage record.
      await this.recordStreamFailure(ctx, callId, modelFailed!, assistantText, { compaction: compaction !== undefined });
      if (!compaction && retryAction.suppressLimitEvent !== true && attempt >= retryAction.maxAttempts) {
        await this.deps.emit(sessionId, "run.limit_reached", { limit: "maxRetries", used: attempt, allowed: retryAction.maxAttempts }, turnId);
      }
      return { status: "failed", error: modelFailed! };
    }

    return {
      status: "completed",
      callId,
      assistantText,
      reasoningText,
      calls,
      final,
      callStartedAt,
      timeToFirstTokenMs,
      usage,
      reactiveCompacted,
    };
  }
}
