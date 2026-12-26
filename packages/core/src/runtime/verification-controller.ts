/**
 * Q-1: verification gate extracted from runtime.ts. Owns the single
 * runVerificationGate method — completion-policy checks (no-side-effects /
 * requires-changed-file / requires-verification) plus the RuntimeVerifier
 * wiring. Method body is byte-for-byte the one that lived on AgentRuntime;
 * only `this.<field>` → `this.deps.<field>` changed.
 */

import type { CompletionEvidence, SessionStore, TaskSpec, VerificationSpec, Verifier, VerificationContext, WorkingState, ToolExecutionRecord } from "@ar/contracts";
import { RuntimeVerifier } from "../verification/runtime-verifier.js";
import { rethrowIfKill, type TurnContext } from "./turn-helpers.js";

export interface VerificationGateResult {
  status: "passed" | "failed" | "blocked";
  reason: string;
  /** P19-1: verification evidence (passedSteps/totalSteps from the gate's
   *  checks). Present whenever the gate actually ran — the runtime grades the
   *  turn from this instead of the model's word. Absent when the gate was
   *  skipped (no task/verifier configured). */
  evidence?: CompletionEvidence;
}

type Command = Extract<VerificationSpec, { kind: "command" }>;
type CommandResult = Awaited<ReturnType<NonNullable<VerificationContext["executeCommand"]>>>;

// A verifier may request several commands together or choose its next command
// after seeing a result. Each group owns one complete assistant/tool block.
// Keep this queue local to this invocation so sessions never share a transcript.
function groupCommands(run: (commands: readonly Command[]) => Promise<CommandResult[]>): NonNullable<VerificationContext["executeCommand"]> {
  let pending: Command[] | undefined;
  let results: Promise<CommandResult[]> = Promise.resolve([]);
  return command => {
    if (pending === undefined) {
      const batch: Command[] = [];
      pending = batch;
      results = results.then(() => {
        pending = undefined;
        return run(batch);
      });
    }
    const index = pending.push(command) - 1;
    return results.then(batch => batch[index]!);
  };
}

export interface VerificationControllerDeps {
  executeCommands?: (ctx: TurnContext, commands: readonly Command[], working: WorkingState, ledger: ToolExecutionRecord[], timeLimitExceeded: () => boolean) => Promise<CommandResult[]>;
  task?: TaskSpec;
  verifier?: Verifier;
  store: SessionStore;
  changedPathsProvider?: () => readonly string[];
  baselineFilesProvider?: () => readonly string[];
  /**
   * P8-1: runtime-side verification plan auto-orchestration. When the task
   * carries no verification specs, the planner derives them from the change
   * set (and discovered commands) and the gate runs them. An empty plan is an
   * honest "nothing to verify" — the TaskVerifier still fails closed.
   */
  planVerification?: (input: {
    task: TaskSpec;
    changedPaths: string[];
    cwd: string;
  }) => VerificationSpec[] | Promise<VerificationSpec[]>;
}

export class VerificationController {
  constructor(private readonly deps: VerificationControllerDeps) {}

  async runVerificationGate(
    ctx: TurnContext,
    working: WorkingState,
    ledger: ToolExecutionRecord[],
    timeLimitExceeded: () => boolean,
  ): Promise<VerificationGateResult | undefined> {
    const { session, turnId } = ctx;
    // P1-15: completion policy runs before the verifier — objective task
    // requirements gate completion even when no verifier is configured.
    const policy = this.deps.task?.completionPolicy;
    const changed = [...(this.deps.changedPathsProvider?.() ?? working.filesChanged)];
    if (policy?.requiresNoSideEffects === true && changed.length > 0) {
      const sample = changed.slice(0, 5).join(", ");
      return {
        status: "failed",
        reason: `completion policy: task requires no side effects but ${changed.length} file(s) changed (${sample}${changed.length > 5 ? ", …" : ""})`,
      };
    }
    if (policy?.requiresChangedFile === true && changed.length === 0) {
      return {
        status: "failed",
        reason: "completion policy: task requires a changed file but nothing was changed",
      };
    }
    if (this.deps.task === undefined || this.deps.verifier === undefined) {
      if (policy?.requiresVerification === true && this.deps.verifier === undefined) {
        return {
          status: "blocked",
          reason: "completion policy: task requires verification but no verifier is configured",
        };
      }
      return undefined;
    }
    // P8-1: auto-orchestrated verification plan — derive specs from the change
    // set when the task did not declare any. The gate always runs on the same
    // path (explicit specs win; a planner output of [] keeps the TaskVerifier's
    // deterministic fail-closed level-0 result).
    const task = this.deps.task;
    let verification = task.verification;
    if ((verification === undefined || verification.length === 0) && this.deps.planVerification !== undefined) {
      try {
        verification = await this.deps.planVerification({ task, changedPaths: changed, cwd: session.cwd });
      } catch (error) {
        rethrowIfKill(error);
        const detail = error instanceof Error ? error.message : String(error);
        return { status: "blocked", reason: `verification planner failed: ${detail}` };
      }
    }
    const executeCommands = this.deps.executeCommands;
    const gate = await new RuntimeVerifier(this.deps.verifier).verifyTurn(
      verification === undefined ? task : { ...task, verification },
      session.id,
      turnId,
      this.deps.store,
      {
        signal: ctx.signal,
        ...(executeCommands && { executeCommand: groupCommands(commands => executeCommands(ctx, commands, working, ledger, timeLimitExceeded)) }),
        cwd: session.cwd,
        runStartedAt: ctx.turnStartedAt,
        changedPaths: changed,
        ...(this.deps.baselineFilesProvider !== undefined
          ? { baselineFiles: [...this.deps.baselineFilesProvider()] }
          : {}),
      },
    );
    // P19-1: derive the completion evidence from the gate's checks — how many
    // steps ran and how many passed. This is what grades verified_partial vs
    // verified_complete honestly (partial pass is NOT complete).
    const passedSteps = gate.result.checks.filter((c) => c.passed).length;
    const evidence: CompletionEvidence = {
      passedSteps,
      totalSteps: gate.result.checks.length,
    };
    return { status: gate.status, reason: gate.reason, evidence };
  }
}
