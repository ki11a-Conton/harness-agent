import type {
  ApprovalRequest,
  BoundToolCallRequest,
  ApprovalResolver,
  EventSink,
  NonFatalErrorSink,
  PermissionDecision,
  PermissionEngine,
  PermissionPolicy,
  SandboxDecision,
  SessionId,
  ToolCallRequest,
  ToolDefinition,
  ToolExecutionContext,
  ToolIntentPayload,
  ToolResult,
  ToolRisk,
} from "@ar/contracts";
import { computeArgsHash, errorInfo, isPermissionOrSandboxDenied, isTimeoutErrorCode, mayHaveSideEffect, newApprovalId, toToolSemantics, turnTimeLimitRefusal } from "@ar/contracts";
import {
  classifySupplyChain,
  DeterministicPermissionEngine,
  defaultEffectForRisk,
  SandboxManager,
} from "@ar/security";
import type { ToolRegistry } from "./registry.js";
import { definitionCaller, needsReadGuard, type GuardedReadContext } from "./secondary-read.js";
import { utf8Prefix } from "./process/utf8-output.js";
import { BoundedToolOutput } from "./bounded-tool-output.js";

export interface OrchestratorDeps {
  registry: ToolRegistry;
  permission?: PermissionEngine;
  approval?: ApprovalResolver;
  approvalExpiresMs?: number;
  workspaceRoot?: string;
  events?: EventSink;
  now?: () => number;
  /** P3-6: per-session extra sandbox roots (e.g. a child's isolated
   *  workspace). Returned roots are admitted as allowed filesystem roots for
   *  that session's tool calls, in addition to workspaceRoot. */
  sandboxExtraRoots?: (sessionId: SessionId) => readonly string[];
  /** P14-6: typed channel for non-fatal failures (event-emission failures,
   *  background exec cleanup). Security denials NEVER go through this — they
   *  stay typed, fail-closed results. */
  nonFatal?: NonFatalErrorSink;
  /** P16-1: durable tool-intent persistence for SIDE-EFFECTING tools. When
   *  set, the orchestrator persists the execution intent (toolCallId, tool,
   *  argsHash, semantics, startedAt, session/turn, sideEffect scope) AFTER
   *  validate/permission/approval/sandbox pass and BEFORE the real executor
   *  runs. A persistence failure FAILS CLOSED — the side effect does NOT
   *  execute (hard rule). Absent → side-effecting tools run without a
   *  pre-execution durable intent (the host opted out; P16-4 degraded mode
   *  must reflect it). */
  persistIntent?: (intent: ToolIntentPayload) => Promise<void>;
  /** P16-6: fault-injection hook fired IMMEDIATELY AFTER a side-effect intent
   *  was persisted and BEFORE the real executor runs (the crash window
   *  "intent persisted / execution not started" → unknown-outcome
   *  reconciliation on resume). Absent by default; hosts wire it to their
   *  fault injector. */
  intentPersistedFailAt?: () => Promise<void>;
  /** R3/F4 — the campaign's TOOL-DISPATCH budget. When set, one reservation is
   *  taken at the REAL dispatch point (after every fail-closed gate, before the
   *  tool body runs) and settled exactly once. A refusal means the tool body
   *  NEVER runs, so `maxToolCalls` becomes a PRE-execution constraint instead of
   *  an after-the-fact tally. The implementation is injected: `packages/tools`
   *  must NOT depend on the evaluation package. */
  toolBudget?: ToolDispatchBudget;
  /** R3/F4 — the campaign's SINGLE wall-clock deadline (epoch ms), read through
   *  the host's clock. `null` = no deadline. Checked BEFORE the reservation and
   *  before the tool body: after the deadline no new tool starts, whether or not
   *  a budget is wired. */
  dispatchDeadlineAtMs?: () => number | null;
}

/**
 * R3/F4 — the MINIMAL pre-dispatch budget capability (structural, so neither
 * `packages/tools` nor `packages/core` depends on `@ar/evaluation`; the durable
 * implementation is bound by the host).
 *
 * FROZEN COUNTING SEMANTICS (one dispatch = one reservation):
 *   - rejected (schema/permission/approval/sandbox denial): NEVER reserved, never
 *     dispatched — `0` on the tool dimension.
 *   - cache hit / deduplicated read: served without a dispatch, so NOT reserved
 *     and NOT counted as an actual dispatch (it may be reported separately).
 *   - not_executed: reserved, but the body never started (e.g. the `tool.started`
 *     event failed) → the reservation is RELEASED.
 *   - dispatched: the body ran and returned a result (success, failed or denied)
 *     → the reservation is CHARGED, exactly once.
 *   - retry / recovery re-dispatch: a NEW dispatch, therefore its OWN reservation.
 *   - post-cancel / timeout with a possible side effect: charged as `unknown`,
 *     NEVER refunded — `unknown` is not "cancelled" and not a release.
 */
export interface ToolDispatchBudget {
  reserve(request: ToolDispatchReservationRequest): Promise<ToolDispatchReservation>;
}

export interface ToolDispatchReservationRequest {
  toolCallId: string;
  tool: string;
  sessionId: string;
  turnId?: string;
  readOnly: boolean;
  sideEffectScope: string;
}

export interface ToolDispatchReservation {
  /** `false` → the dispatch MUST NOT run. */
  ok: boolean;
  /** Stable reason when `ok` is false (e.g. TOOL_BUDGET_EXHAUSTED). */
  reason?: string;
  /** Settle exactly once. Implementations MUST be idempotent. */
  settle(outcome: "dispatched" | "not_executed" | "unknown"): Promise<void>;
}

/** R3/F4 — the stable reason codes the orchestrator refuses a dispatch with. */
export const TOOL_BUDGET_EXHAUSTED = "TOOL_BUDGET_EXHAUSTED";
export const CAMPAIGN_DEADLINE_EXCEEDED = "CAMPAIGN_DEADLINE_EXCEEDED";

interface SanitizedCall {
  action: "read" | "edit" | "exec";
  resource: string;
  target?: string;
  /** P2-25: supply-chain category, when the command is dependency install /
   *  remote code execution. Present so permission policy can distinguish it. */
  supplyChain?: "dependency_install" | "remote_code_execution";
}

/**
 * ToolOrchestrator per AGENT_ARCHITECTURE_PLAN §14 (INV-001, INV-002).
 * The 12-step pipeline is mandatory — no step may be silently skipped:
 *
 *   resolve → validate → normalize → risk → permission → approval
 *   → sandbox → execute → timeout/output limits → evidence → events → normalize
 */
/** P26-4: a tool request that arrived through the frozen step binding path
 *  carries step-world identity for the intent journal. */
function isBoundToolRequest(request: ToolCallRequest): request is BoundToolCallRequest {
  return "binding" in request;
}

export class ToolOrchestrator {
  private readonly registry: ToolRegistry;
  private readonly permission: PermissionEngine;
  private readonly approval?: ApprovalResolver;
  private readonly approvalExpiresMs: number;
  private readonly workspaceRoot?: string;
  private readonly events?: EventSink;
  private readonly now: () => number;
  private readonly sandboxExtraRoots?: (sessionId: SessionId) => readonly string[];
  private readonly nonFatal?: NonFatalErrorSink;
  private readonly persistIntent?: (intent: ToolIntentPayload) => Promise<void>;
  private readonly intentPersistedFailAt?: () => Promise<void>;
  private readonly toolBudget?: ToolDispatchBudget;
  private readonly dispatchDeadlineAtMs?: () => number | null;

  constructor(deps: OrchestratorDeps) {
    this.registry = deps.registry;
    this.permission = deps.permission ?? new DeterministicPermissionEngine();
    this.approval = deps.approval;
    this.approvalExpiresMs = deps.approvalExpiresMs ?? 60_000;
    this.workspaceRoot = deps.workspaceRoot;
    this.events = deps.events;
    this.now = deps.now ?? Date.now;
    this.sandboxExtraRoots = deps.sandboxExtraRoots;
    this.nonFatal = deps.nonFatal;
    this.persistIntent = deps.persistIntent;
    this.intentPersistedFailAt = deps.intentPersistedFailAt;
    this.toolBudget = deps.toolBudget;
    this.dispatchDeadlineAtMs = deps.dispatchDeadlineAtMs;
  }

  async execute(request: ToolCallRequest, context: ToolExecutionContext): Promise<ToolResult> {
    // P23-4: legacy resolution path — resolves from the mutable process
    // registry. Production AgentRuntime calls executeBound() with the FROZEN
    // step binding so a mid-run catalog swap can never change what executes.
    const tool = this.registry.get(request.call.name);
    if (!tool) {
      return this.fail(request, context, "TOOL_SCHEMA_ERROR", `unknown tool: ${request.call.name}`, this.now());
    }
    return this.executeResolved(request, context, tool, this.now());
  }

  /** P23-4: execute against the FROZEN step binding — the exact definition the
   *  model saw, even if the global catalog was later replaced or removed. */
  async executeBound(request: BoundToolCallRequest, context: ToolExecutionContext): Promise<ToolResult> {
    return this.executeResolved(request, context, request.binding.definition, this.now());
  }

  private async executeResolved(
    request: ToolCallRequest,
    context: ToolExecutionContext,
    tool: ToolDefinition,
    started: number,
  ): Promise<ToolResult> {
    try {
      if (context.signal.aborted) return this.cancelledBeforeDispatch();
      const refuseTurnTimeLimit = () => this.reportDispatchRefusal(request, context, started, turnTimeLimitRefusal());
      if (context.turnTimeLimitExceeded?.()) return await refuseTurnTimeLimit();

      // 2+3. validate & normalize arguments
      const parsed = tool.inputSchema.safeParse(request.call.args);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
        return this.fail(request, context, "TOOL_SCHEMA_ERROR",
          `schema validation failed for ${tool.name}: ${detail}`, started);
      }
      const args = parsed.data as Record<string, unknown>;

      // 4. classify risk + permission surface
      const surface = this.classify(tool, args);

      // 5. evaluate permission (agent policy comes from the runtime context)
      const decision = await this.permission.evaluate(
        {
          action: surface.action,
          resource: surface.resource,
          ...(surface.target !== undefined ? { target: surface.target } : {}),
          agentId: request.agentId,
          sessionId: request.sessionId,
          ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
        },
        this.effectivePolicy(context.permissions, tool.risk, surface),
      );
      if (decision.effect === "deny") {
        await this.emit("tool.permission_resolved", request, context, { effect: "deny", reason: decision.reason });
        return this.failPermission(request, context, decision, started, surface.target);
      }

      // 6. approval when policy says "ask"
      if (decision.effect === "ask") {
        const resolved = await this.requestApproval(request, context, tool, surface, decision, started);
        if (resolved !== null) return resolved;
      } else {
        await this.emit("tool.permission_resolved", request, context, { effect: "allow", reason: decision.reason });
      }

      if (context.signal.aborted) return this.cancelledBeforeDispatch();
      if (context.turnTimeLimitExceeded?.()) return await refuseTurnTimeLimit();

      // 7. resolve sandbox
      const sandboxDecision = this.evaluateSandbox(context, surface);
      if (!sandboxDecision.allowed) {
        await this.emit("tool.permission_resolved", request, context, { effect: "deny", reason: sandboxDecision.reason });
        await this.emitSecurityDenial(request, context, sandboxDecision, surface);
        return this.failSandbox(request, context, sandboxDecision, started);
      }

      // 8. P16-1: durable tool intent BEFORE the side effect. For tools whose
      // sideEffectScope != "none", the execution intent is persisted AFTER
      // validate/permission/approval/sandbox all pass and BEFORE the real
      // executor runs. HARD RULE: an intent-persistence failure means the
      // side effect does NOT execute (fail-closed) — the tool reports
      // PERSISTENCE_ERROR and never reaches runBounded.
      const semantics = toToolSemantics(tool.metadata, tool.risk);
      if (mayHaveSideEffect(semantics) && this.persistIntent !== undefined) {
        try {
          await this.persistIntent({
            toolCallId: request.call.id,
            tool: tool.name,
            argsHash: computeArgsHash(args),
            sideEffectScope: semantics.sideEffectScope,
            idempotent: semantics.idempotent,
            readOnly: semantics.readOnly,
            startedAt: this.now(),
            sessionId: request.sessionId,
            ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
            // P26-4: frozen step-world identity — filled on the production
            // BoundToolCallRequest path (stepId/routerFingerprint/
            // toolBindingFingerprint); legacy execute() omits them.
            ...(isBoundToolRequest(request) && request.stepId !== undefined ? { stepId: request.stepId } : {}),
            ...(isBoundToolRequest(request) && request.routerFingerprint !== undefined
              ? { routerFingerprint: request.routerFingerprint }
              : {}),
            ...(isBoundToolRequest(request) && request.toolBindingFingerprint !== undefined
              ? { toolBindingFingerprint: request.toolBindingFingerprint }
              : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const intentError = errorInfo(
            "PERSISTENCE_ERROR",
            `intent persistence failed; side effect NOT executed (${message})`,
          );
          return this.reportDispatchRefusal(request, context, started, { status: "failed", error: intentError });
        }
        // P16-6: crash window "intent persisted / executor not started".
        await this.intentPersistedFailAt?.();
      }

      if (context.signal.aborted) return this.cancelledBeforeDispatch();

      // 8b. R3/F4 — THE DEADLINE, then THE PRE-DISPATCH RESERVATION.
      //
      // This is the REAL dispatch point: schema, permission, approval, sandbox and
      // the durable intent have all passed, and the tool body has NOT run. A
      // refusal here means `runBounded` is never entered, so the campaign's tool
      // cap and its single wall-clock deadline constrain execution BEFORE the side
      // effect instead of tallying it afterwards.
      const deadlineAtMs = this.dispatchDeadlineAtMs?.() ?? null;
      const refuseExpiredDispatch = () => {
        if (deadlineAtMs !== null && this.now() >= deadlineAtMs) {
          return this.reportDispatchRefusal(request, context, started, {
            status: "failed",
            error: errorInfo("RESOURCE_LIMIT", `${CAMPAIGN_DEADLINE_EXCEEDED}: the campaign deadline (${new Date(deadlineAtMs).toISOString()}) passed before this tool started; refusing to start it`),
            metadata: { reasonCode: CAMPAIGN_DEADLINE_EXCEEDED, preDispatch: true },
          });
        }
        return context.turnTimeLimitExceeded?.() ? refuseTurnTimeLimit() : undefined;
      };
      let refusal = refuseExpiredDispatch();
      if (refusal !== undefined) return await refusal;

      let dispatchReservation: ToolDispatchReservation | undefined;
      if (this.toolBudget !== undefined) {
        dispatchReservation = await this.toolBudget.reserve({
          toolCallId: request.call.id,
          tool: tool.name,
          sessionId: request.sessionId,
          ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
          readOnly: semantics.readOnly,
          sideEffectScope: semantics.sideEffectScope,
        });
        if (!dispatchReservation.ok) {
          const reason = dispatchReservation.reason ?? TOOL_BUDGET_EXHAUSTED;
          return this.reportDispatchRefusal(request, context, started, {
            status: "failed",
            error: errorInfo("RESOURCE_LIMIT",
              `${reason}: refusing to dispatch ${tool.name}: ${reason} (the campaign tool budget is a pre-execution constraint)`),
            metadata: { reasonCode: reason, preDispatch: true },
          });
        }
      }

      let dispatchOutcome: "dispatched" | "not_executed" | "unknown" = "not_executed";
      let bodyStarted = false;
      try {
        if (context.signal.aborted) return this.cancelledBeforeDispatch();
        // Reserving the budget can wait on durable storage. An admission
        // before the deadline cannot authorize execution after that wait.
        refusal = refuseExpiredDispatch();
        if (refusal !== undefined) return await refusal;
        await this.emit("tool.started", request, context, {});
        if (context.signal.aborted) return this.cancelledBeforeDispatch();
        // Event publication is asynchronous too. Keep the final check next
        // to the real body, with no await between an admitted check and it.
        refusal = refuseExpiredDispatch();
        if (refusal !== undefined) return await refusal;
        bodyStarted = true;
        let result: ToolResult;
        try {
          let execution: GuardedReadContext = context;
          if (needsReadGuard in tool && surface.resource === "file" && surface.action === "read") {
            // Only the explicit target passed the approval gate above. Every
            // inferred path must independently be allowed, never auto-approved.
            execution = { ...context, canReadFile: async target => {
              const read = { action: "read" as const, resource: "file", target };
              if (target !== surface.target) {
                const permission = await this.permission.evaluate({
                  ...read, agentId: request.agentId, sessionId: request.sessionId, turnId: request.turnId,
                }, this.effectivePolicy(context.permissions, tool.risk, read));
                if (permission.effect !== "allow") return false;
              }
              const sandbox = this.evaluateSandbox(context, read);
              if (!sandbox.allowed) await this.emitSecurityDenial(request, context, sandbox, read);
              return sandbox.allowed;
            } };
          }
          result = await this.runBounded(tool, args, request, execution);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // The body ran (or may have): a throw is NOT "not executed".
          dispatchOutcome = mayHaveSideEffect(semantics) ? "unknown" : "dispatched";
          return await this.fail(request, context, "INTERNAL_ERROR", message, started);
        }

        // 9. enforce timeout/output limits
        if (result.status === "timeout") {
          dispatchOutcome = mayHaveSideEffect(semantics) ? "unknown" : "dispatched";
          return await this.fail(request, context, "PROCESS_TIMEOUT", "tool execution timed out", started, result);
        }
        result = this.applyOutputLimit(result, context);

        // 10. capture evidence into the event trail
        if (result.evidence === undefined && result.status === "success") {
          const evidence = this.buildEvidence(tool, args);
          if (evidence) result = { ...result, evidence: [evidence] };
        }
        await this.emit("tool.completed", request, context, {
          status: result.status,
          durationMs: this.now() - started,
          evidence: result.evidence ?? [],
          outputPreview: this.preview(result.output),
        });

        // R3/F4 — a cancelled call whose effects nobody saw is UNKNOWN, never a
        // clean "no side effect" and never a refund.
        dispatchOutcome =
          result.status === "cancelled" && mayHaveSideEffect(semantics) ? "unknown" : "dispatched";

        // 12. normalize result
        return this.normalize(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        dispatchOutcome = bodyStarted && mayHaveSideEffect(semantics) ? "unknown" : bodyStarted ? "dispatched" : "not_executed";
        return await this.fail(request, context, "INTERNAL_ERROR", message, started);
      } finally {
        // Exactly once, and only if a reservation was actually taken.
        if (dispatchReservation !== undefined) {
          await dispatchReservation.settle(bodyStarted ? dispatchOutcome : "not_executed");
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.fail(request, context, "INTERNAL_ERROR", message, started);
    }
  }

  private cancelledBeforeDispatch(): ToolResult {
    return {
      status: "cancelled",
      error: errorInfo("USER_CANCELLED", "tool execution cancelled before dispatch"),
    };
  }

  private async reportDispatchRefusal(
    request: ToolCallRequest,
    context: ToolExecutionContext,
    started: number,
    result: ToolResult,
  ): Promise<ToolResult> {
    await this.emit("tool.failed", request, context, {
      toolCallId: request.call.id,
      tool: request.call.name,
      error: result.error,
      durationMs: this.now() - started,
      preDispatch: true,
    }).catch((err) => this.nonFatal?.report("orchestrator.emit:tool.failed", err));
    return result;
  }

  // --- pipeline helpers ---------------------------------------------------

  private classify(tool: ToolDefinition, args: Record<string, unknown>): SanitizedCall {
    const m = tool.metadata;
    if (m.process) {
      const program = this.str(args.command ?? args.cmd) ?? "";
      const cmd = Array.isArray(args.args)
        ? [program.includes(" ") ? JSON.stringify(program) : program, ...args.args.map((a) => JSON.stringify(a))].join(" ")
        : program;
      // P2-25: surface dependency-install / remote-code-execution as their OWN
      // permission resource, so they are NOT gated like a generic command.
      const sc = classifySupplyChain(cmd);
      const resource = sc === "command" ? "command" : sc;
      return {
        action: "exec",
        resource,
        target: cmd,
        ...(sc !== "command" ? { supplyChain: sc } : {}),
      };
    }
    if (m.network) {
      return { action: "exec", resource: "network", target: this.str(args.url) };
    }
    if (m.filesystem) {
      const path = this.str(args.path ?? args.file) || ".";
      const target = needsReadGuard in tool && args.mode === "definition" ? definitionCaller(path) : path;
      return { action: tool.risk === "readonly" ? "read" : "edit", resource: "file", target };
    }
    return { action: tool.risk === "readonly" ? "read" : "exec", resource: "tool" };
  }

  private effectivePolicy(agentPolicy: PermissionPolicy, risk: ToolRisk, surface?: SanitizedCall): PermissionPolicy {
    // P2-25: remote code execution (curl|sh) escalates to critical → deny by
    // default unless the operator grants the `exec:remote_code_execution`
    // resource explicitly.
    const effectiveRisk: ToolRisk =
      surface?.supplyChain === "remote_code_execution" ? "critical" : risk;
    if (agentPolicy.defaultEffect === undefined) {
      return { ...agentPolicy, defaultEffect: defaultEffectForRisk(effectiveRisk) };
    }
    return agentPolicy;
  }

  private async requestApproval(
    request: ToolCallRequest,
    context: ToolExecutionContext,
    tool: ToolDefinition,
    surface: SanitizedCall,
    decision: PermissionDecision,
    started: number,
  ): Promise<ToolResult | null> {
    if (!this.approval) {
      // Fail closed: no approval surface exists -> deny.
      return this.fail(request, context, "APPROVAL_DENIED",
        `policy asked for approval but no approval resolver is configured`, started);
    }
    const approvalRequest: ApprovalRequest = {
      id: newApprovalId(),
      sessionId: request.sessionId,
      ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
      agentId: request.agentId,
      action: surface.action,
      target: surface.target ?? request.call.name,
      reason: `${tool.name}: ${decision.reason}`,
      ...(decision.rule?.id !== undefined ? { policyRule: decision.rule.id } : {}),
      createdAt: this.now(),
      expiresAt: this.now() + this.approvalExpiresMs,
    };
    await this.emit("tool.permission_requested", request, context, { approvalId: approvalRequest.id });
    // The store registers its waiter synchronously. A consumer can act on the
    // creation event as soon as it is published, even before emit returns.
    const [approval] = await Promise.all([
      this.approval.resolve(approvalRequest, context.signal),
      this.emit("approval.created", request, context, {
        approvalId: approvalRequest.id,
        target: approvalRequest.target,
        reason: approvalRequest.reason,
        expiresAt: approvalRequest.expiresAt,
      }),
    ]);
    await this.emit("approval.resolved", request, context, { approvalId: approvalRequest.id, value: approval.value });
    await this.emit("tool.permission_resolved", request, context, { effect: approval.value, approvalId: approvalRequest.id });

    switch (approval.value) {
      case "allow":
        return null;
      case "deny":
        return this.fail(request, context, "APPROVAL_DENIED", `approval denied by ${approval.decidedBy ?? "user"}`, started);
      case "expired":
        return this.fail(request, context, "APPROVAL_DENIED", "approval expired", started);
      case "cancelled":
        return {
          status: "cancelled",
          error: errorInfo("USER_CANCELLED", "approval cancelled"),
        };
    }
  }

  private evaluateSandbox(context: ToolExecutionContext, surface: SanitizedCall): SandboxDecision {
    if (surface.resource === "tool") {
      return { allowed: true, reason: "no sandbox surface for generic tool" };
    }
    const root = this.workspaceRoot ?? context.cwd;
    const extraRoots = this.sandboxExtraRoots?.(context.sessionId) ?? [];
    const manager = new SandboxManager(root, context.cwd, context.sandboxPolicy, [...extraRoots]);
    switch (surface.resource) {
      case "file":
        return manager.evaluate({
          target: surface.target ?? "",
          operation: surface.action === "read" ? "read" : "write",
          policy: context.sandboxPolicy,
        });
      case "command":
      case "dependency_install":
      case "remote_code_execution":
        return manager.evaluate({
          target: surface.target ?? "",
          operation: "exec",
          policy: context.sandboxPolicy,
        });
      case "network":
        return manager.checkNetwork(surface.target ?? "");
      default:
        return { allowed: true, reason: "no sandbox restriction" };
    }
  }

  private async emitSecurityDenial(
    request: ToolCallRequest,
    context: ToolExecutionContext,
    decision: SandboxDecision,
    surface: SanitizedCall,
  ): Promise<void> {
    // Per-dimension security events (P0-7): every sandbox denial is observable
    // in the event trail with a structured target, reason, source and code.
    const target = surface.target ?? "";
    switch (decision.kind) {
      case "network":
        await this.emit("security.network_denied", request, context, {
          target,
          reason: decision.reason,
          source: "sandbox-network",
          code: "SANDBOX_NETWORK_DENIED",
        });
        break;
      case "filesystem":
        await this.emit("security.filesystem_denied", request, context, {
          target,
          reason: decision.reason,
          source: "sandbox-filesystem",
          code: "SANDBOX_FILESYSTEM_DENIED",
        });
        break;
      case "process":
        await this.emit("security.process_denied", request, context, {
          target,
          reason: decision.reason,
          source: "sandbox-process",
          code: "SANDBOX_PROCESS_DENIED",
        });
        break;
    }
  }

  private async runBounded(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    request: ToolCallRequest,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    const timeoutMs = context.sandboxPolicy.process.timeoutMs;
    if (timeoutMs === undefined) {
      return tool.execute(args as never, context);
    }
    const ac = new AbortController();
    const output = new BoundedToolOutput(
      (event) => {
        const type = event.stream === "progress" ? "tool.progress" : "tool.output";
        return this.emit(type, request, context, { ...event });
      },
      (err) => this.nonFatal?.report("orchestrator.output", err),
    );
    const link = () => { output.close(); ac.abort(); };
    context.signal.addEventListener("abort", link, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        output.close();
        ac.abort();
        resolve({ status: "timeout", error: errorInfo("PROCESS_TIMEOUT", `tool ${tool.name} exceeded ${timeoutMs}ms`) });
      }, timeoutMs);
    });

    try {
      const exec = (async () => {
        try {
          return await tool.execute(args as never, {
            ...context,
            signal: ac.signal,
            onOutput: (event) => output.push(event),
          });
        } finally {
          // Accepted progress is confirmed before a normal terminal event.
          // This drain shares the ORIGINAL tool timeout race and abort link;
          // a stalled sink cannot extend that budget or retain unbounded text.
          await output.finish();
        }
      })();
      // Prevent unhandled rejections when timeout/cancel wins the race. The
      // race itself settles the outcome; a late rejection is the loser's
      // signal — reported (P14-6), never silently swallowed.
      exec.catch((err) => this.nonFatal?.report("orchestrator.execute:late", err));
      return await Promise.race([exec, timeout]);
    } finally {
      output.close();
      if (timer !== undefined) clearTimeout(timer);
      context.signal.removeEventListener("abort", link);
    }
  }

  private applyOutputLimit(result: ToolResult, context: ToolExecutionContext): ToolResult {
    const maxBytes = context.sandboxPolicy.process.maxOutputBytes;
    if (maxBytes === undefined || typeof result.output !== "string") return result;
    if (Buffer.byteLength(result.output, "utf8") <= maxBytes) return result;
    // This limit covers the string body only. The diagnostic marker below is
    // additional overhead, including at cap=0; structured payloads retain their
    // contract and are budgeted separately at the model-facing context boundary.
    return {
      ...result,
      output: `${utf8Prefix(result.output, maxBytes)}\n…[output truncated at ${maxBytes} bytes]`,
    };
  }

  private buildEvidence(tool: ToolDefinition, args: Record<string, unknown>) {
    const when = this.now();
    const m = tool.metadata;
    if (m.process) {
      return { type: "command" as const, description: `${tool.name} ran`, source: String(args.command ?? ""), timestamp: when };
    }
    if (m.filesystem) {
      return { type: "file" as const, description: `${tool.name} accessed`, source: String(args.path ?? ""), timestamp: when };
    }
    if (m.network) {
      return { type: "http" as const, description: `${tool.name} requested`, source: String(args.url ?? ""), timestamp: when };
    }
    return undefined;
  }

  private normalize(result: ToolResult): ToolResult {
    return {
      status: result.status,
      ...(result.output !== undefined ? { output: result.output } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.evidence !== undefined ? { evidence: result.evidence } : {}),
      ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
    };
  }

  private preview(output: unknown): string {
    if (typeof output === "string") return output.slice(0, 500);
    try {
      return JSON.stringify(output).slice(0, 500);
    } catch {
      // Best-effort: JSON.stringify throws on circular refs / BigInt; degrade
      // to string coercion for the preview only — the real output is untouched.
      return String(output).slice(0, 500);
    }
  }

  private async fail(
    request: ToolCallRequest,
    context: ToolExecutionContext,
    code: "TOOL_SCHEMA_ERROR" | "PROCESS_TIMEOUT" | "APPROVAL_DENIED" | "INTERNAL_ERROR" | "PERMISSION_DENIED" | "SANDBOX_DENIED" | "SANDBOX_FILESYSTEM_DENIED" | "SANDBOX_PROCESS_DENIED" | "SANDBOX_NETWORK_DENIED" | "PERSISTENCE_ERROR" | "RESOURCE_LIMIT",
    message: string,
    started: number,
    base?: ToolResult,
  ): Promise<ToolResult> {
    let status: ToolResult["status"] = "failed";
    if (isTimeoutErrorCode(code) || base?.status === "timeout") status = "timeout";
    else if (base?.status === "cancelled") status = "cancelled";
    else if (isPermissionOrSandboxDenied(code)) status = "denied";
    const result: ToolResult = {
      status,
      ...(base?.output !== undefined ? { output: base.output } : {}),
      error: errorInfo(code, message, { evidence: base?.error?.evidence }),
    };
    // A caller may close the journal as soon as execute resolves. Wait for
    // this write just as for tool.completed. emit reports sink errors without
    // replacing the original tool error.
    await this.emit("tool.failed", request, context, { error: result.error, durationMs: this.now() - started });
    return result;
  }

  private async failPermission(request: ToolCallRequest, context: ToolExecutionContext, decision: PermissionDecision, started: number, target?: string): Promise<ToolResult> {
    await this.emit("security.permission_denied", request, context, {
      target: target ?? "",
      reason: decision.reason,
      source: "permission-engine",
      code: "PERMISSION_DENIED",
      ...(decision.rule?.id !== undefined ? { ruleId: decision.rule.id } : {}),
    }).catch((err) =>
      this.nonFatal?.report("orchestrator.emit:security.permission_denied", err),
    );
    return this.fail(request, context, "PERMISSION_DENIED", `permission denied: ${decision.reason}`, started);
  }

  private failSandbox(request: ToolCallRequest, context: ToolExecutionContext, decision: SandboxDecision, started: number): Promise<ToolResult> {
    const code =
      decision.kind === "filesystem" ? "SANDBOX_FILESYSTEM_DENIED"
      : decision.kind === "process" ? "SANDBOX_PROCESS_DENIED"
      : decision.kind === "network" ? "SANDBOX_NETWORK_DENIED"
      : "SANDBOX_DENIED";
    return this.fail(request, context, code, `sandbox denied: ${decision.reason}`, started);
  }

  private async emit(
    type: "tool.permission_requested" | "tool.permission_resolved" | "tool.started" | "tool.output" | "tool.progress" | "tool.completed" | "tool.failed" | "approval.created" | "approval.resolved" | "security.network_denied" | "security.filesystem_denied" | "security.process_denied" | "security.permission_denied",
    request: ToolCallRequest,
    context: ToolExecutionContext,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.events) return;
    const full = {
      toolCallId: request.id,
      tool: request.call.name,
      ...payload,
    };
    try {
      await this.events.emit(request.sessionId, type, full, request.turnId);
    } catch (err) {
      // P14-6: event emission must never break execution — but the failure
      // is reported (typed channel), never silently swallowed.
      this.nonFatal?.report(`orchestrator.emit:${type}`, err);
    }
  }

  private str(v: unknown): string | undefined {
    if (typeof v === "string") return v;
    if (Array.isArray(v)) {
      const first = v.find((x) => typeof x === "string");
      return typeof first === "string" ? first : undefined;
    }
    return undefined;
  }
}
