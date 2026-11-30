import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  AgentErrorInfo,
  SessionId,
  TaskSpec,
  TurnId,
  VerificationContext,
  VerificationResult,
  VerificationSpec,
  Verifier,
} from "@ar/contracts";
import { errorInfo } from "@ar/contracts";
import { matchGlob } from "@ar/security";
import { ProcessExecutor } from "../process/executor.js";

export interface TaskVerifierDeps {
  executor?: ProcessExecutor;
  /** P8-2: per-step evidence callback (verification.step_started /
   *  verification.step_completed in the runtime). Receives the stable step
   *  ref so subagent testsRun and reports can reference it, plus the session
   *  id so the host can attribute the event without another lookup. */
  onStep?: (event: {
    ref: string;
    phase: "started" | "completed";
    kind: string;
    description: string;
    passed?: boolean;
    detail?: string;
    sessionId?: SessionId;
    turnId?: TurnId;
  }) => void;
}

/**
 * TaskVerifier (VS-001): executes the verification specs of a TaskSpec.
 *
 * - command    → authorized execution; pass = successful exit code 0
 * - artifact   → pass = file exists (and, for mustChange, appeared in changedPaths)
 * - requirement→ cannot be verified automatically; fails closed until a model
 *                reviewer is wired (documented limitation, no fake passes).
 *
 * Runtime supplies context.executeCommand through its orchestrator. A trusted
 * standalone caller must explicitly supply deps.executor; there is no implicit
 * process executor. Runtime authorization takes precedence over that adapter.
 */
export class TaskVerifier implements Verifier {
  private readonly executor?: ProcessExecutor;

  private readonly onStep?: TaskVerifierDeps["onStep"];

  constructor(deps: TaskVerifierDeps = {}) {
    // A primitive executor is an explicit trusted standalone adapter. Runtime
    // commands always use context.executeCommand, even when one was supplied.
    this.executor = deps.executor;
    this.onStep = deps.onStep;
  }

  /** cwd-relative POSIX-style path for glob matching. */
  private rel = (p: string, cwd: string): string =>
    relative(cwd, isAbsolute(p) ? p : resolve(cwd, p)).split(sep).join("/");

  async verify(task: TaskSpec, context: VerificationContext): Promise<VerificationResult> {
    const startedAt = Date.now();
    const specs = task.verification ?? [];
    const checks = await Promise.all(specs.map((spec) => this.runCheck(spec, context)));
    const passed = checks.length > 0 && checks.every((c) => c.passed);

    return {
      level: checks.length === 0 ? 0 : passed ? 3 : 1,
      passed,
      checks,
      evidence: checks.filter((c) => c.evidence !== undefined).map((c) => c.evidence!),
      startedAt,
      completedAt: Date.now(),
    };
  }

  private commandRef(spec: Extract<VerificationSpec, { kind: "command" }>): string {
    if (spec.args === undefined) return spec.command;
    const argsDigest = createHash("sha256").update(JSON.stringify(spec.args)).digest("hex");
    return `${spec.command}:argv:${argsDigest}`;
  }

  private async runCheck(spec: VerificationSpec, context: VerificationContext) {
    // P8-2: every step is observable with a stable ref; started fires before
    // the work, completed carries the outcome. Subagent testsRun references
    // these refs.
    const ref = `verification.step:${spec.kind}:${"command" in spec ? this.commandRef(spec) : "path" in spec ? spec.path : "statement" in spec ? spec.statement : "?"}`;
    this.onStep?.({
      ref,
      phase: "started",
      kind: spec.kind,
      description: spec.description ?? spec.kind,
      sessionId: context.sessionId,
      turnId: context.turnId,
    });
    context.signal?.throwIfAborted();
    const check = await (() => {
      switch (spec.kind) {
        case "command":
          return this.checkCommand(spec, context);
        case "artifact":
          return this.checkArtifact(spec, context);
        case "requirement":
          return this.checkRequirement(spec);
        case "diff":
          return this.checkDiff(spec, context);
      }
    })();
    this.onStep?.({
      ref,
      phase: "completed",
      kind: spec.kind,
      description: spec.description ?? spec.kind,
      passed: check.passed,
      detail: check.evidence?.description,
      sessionId: context.sessionId,
      turnId: context.turnId,
    });
    return check;
  }

  /** P1-14: diff check — expected change set vs. unexpected destructive edits.
   *  Paths are matched the same way artifact checks match (cwd-relative,
   *  normalized, case-insensitive on case-insensitive filesystems). */
  private checkDiff(
    spec: Extract<VerificationSpec, { kind: "diff" }>,
    context: VerificationContext,
  ): VerificationResult["checks"][number] {
    const description = spec.description ?? "diff: expected change set";
    const rel = (p: string): string => (isAbsolute(p) ? p : resolve(context.cwd, p));
    const touched = new Set(context.changedPaths.map((p) => normalize(rel(p))));
    const missing = (spec.expectedPaths ?? []).filter((p) => !touched.has(normalize(rel(p))));
    const unexpected = (spec.mustNotChange ?? []).filter((p) => touched.has(normalize(rel(p))));
    const reasons: string[] = [];
    if (missing.length > 0) reasons.push(`expected changes not made: ${missing.join(", ")}`);
    if (unexpected.length > 0) reasons.push(`unexpected/destructive changes: ${unexpected.join(", ")}`);
    // P1-16: content-aware diff checks.
    if (spec.maxFiles !== undefined && context.changedPaths.length > spec.maxFiles) {
      reasons.push(`too many files changed (${context.changedPaths.length} > ${spec.maxFiles}) — possible accidental rewrite`);
    }
    const forbiddenHits = (spec.forbidPatterns ?? []).flatMap((pattern) =>
      context.changedPaths.filter((p) => matchGlob(pattern, this.rel(p, context.cwd))),
    );
    if (forbiddenHits.length > 0) {
      reasons.push(`forbidden paths changed (generated junk / format explosion): ${[...new Set(forbiddenHits)].join(", ")}`);
    }
    const guarded = spec.forbidDeletions === true ? context.baselineFiles : spec.forbidDeletions;
    if (spec.forbidDeletions === true && guarded === undefined) {
      reasons.push("cannot verify deletions without a baseline file inventory");
    }
    if (Array.isArray(guarded)) {
      const deleted = guarded.filter((p) => {
        try {
          realpathSync(rel(p));
          return false;
        } catch {
          return !existsSync(rel(p));
        }
      });
      if (deleted.length > 0) reasons.push(`unexpected file deletion: ${deleted.join(", ")}`);
    }
    const ok = reasons.length === 0;
    const detail =
      ok
        ? `change set matches expectation (${(spec.expectedPaths ?? []).length} expected, ${(spec.mustNotChange ?? []).length} forbidden)`
        : reasons.join("; ");
    return {
      id: `diff:${description.slice(0, 60)}`,
      kind: "diff",
      description,
      passed: ok,
      evidence: {
        type: "diff",
        description: detail,
        source: context.cwd,
        timestamp: Date.now(),
      },
      ...(!ok
        ? { error: this.err("VERIFICATION_FAILED", `diff check failed: ${detail}`) }
        : {}),
    };
  }

  private async checkCommand(
    spec: Extract<VerificationSpec, { kind: "command" }>,
    context: VerificationContext,
  ): Promise<VerificationResult["checks"][number]> {
    const description = spec.description ?? `command: ${spec.command}`;
    try {
      context.signal?.throwIfAborted();
      if (context.executeCommand !== undefined) {
        const result = await context.executeCommand(spec);
        const passed = result.status === "success" && result.output?.exitCode === 0 && context.signal?.aborted !== true;
        return {
          id: `command:${this.commandRef(spec)}`, kind: "command" as const, description, passed,
          ...(result.output !== undefined ? { evidence: { type: "test" as const, description: `exit code ${result.output.exitCode} in ${result.output.durationMs}ms`, source: spec.command, timestamp: Date.now() } } : {}),
          ...(!passed ? { error: this.err("VERIFICATION_FAILED", result.error?.message ?? `command ${result.status}; no successful exit observed`) } : {}),
        };
      }
      if (this.executor === undefined) throw new Error("verification command has no authorized execution adapter");
      // E4-R79 (F79-2): EXECUTABLE + ARGV when the spec carries `args`.
      //
      // The previous behaviour assembled `command` + shell-quoted `args` into a
      // single string and handed it to the platform shell. `shellQuote` emits
      // POSIX single-quote escaping, which cmd.exe does not understand, so on
      // win32 EVERY structured command spec was mangled and failed regardless
      // of whether the implementation was correct. It was also injectable: an
      // argument containing `&` or `;` became a second command.
      //
      // The dispatch rule is explicit and must not be guessed at:
      //   - `args` present  → the spec is a program plus an argument VECTOR.
      //     It is spawned directly (shell:false); nothing re-parses the text.
      //   - no `args`       → the spec is a legacy full shell RECIPE. It is
      //     passed to the shell verbatim (historical behaviour preserved).
      // We never split, re-quote or otherwise re-interpret a recipe string.
      const outcome =
        spec.args !== undefined
          ? await this.executor.runArgv({
              file: spec.command,
              args: spec.args,
              cwd: context.cwd,
              timeoutMs: 120_000,
              maxOutputBytes: 1_048_576,
              signal: context.signal,
            })
          : await this.executor.run({
              command: spec.command,
              cwd: context.cwd,
              timeoutMs: 120_000,
              maxOutputBytes: 1_048_576,
              signal: context.signal,
            });
      return {
        id: `command:${this.commandRef(spec)}`,
        kind: "command",
        description,
        passed: outcome.status === "success",
        evidence: {
          type: "test",
          description: `exit code ${outcome.exitCode} in ${outcome.durationMs}ms`,
          source: spec.command,
          timestamp: Date.now(),
        },
        ...(outcome.status === "success"
          ? {}
          : { error: this.err("VERIFICATION_FAILED", `${spec.command}: ${outcome.error ?? `exit ${outcome.exitCode}`}`) }),
      };
    } catch (err) {
      return {
        id: `command:${this.commandRef(spec)}`,
        kind: "command",
        description,
        passed: false,
        error: this.err("VERIFICATION_FAILED", err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private checkArtifact(
    spec: Extract<VerificationSpec, { kind: "artifact" }>,
    context: VerificationContext,
  ): VerificationResult["checks"][number] {
    const description = spec.description ?? `artifact: ${spec.path}`;
    const abs = isAbsolute(spec.path) ? spec.path : resolve(context.cwd, spec.path);
    let exists = false;
    try {
      realpathSync(abs);
      exists = true;
    } catch {
      exists = existsSync(abs);
    }
    const touched = changedPathsContain(context.changedPaths, abs, context.cwd);
    const ok = exists && (spec.mustChange !== true || touched);
    let error: AgentErrorInfo | undefined;
    if (!ok) {
      error = this.err("VERIFICATION_FAILED", `artifact ${spec.path} ${!exists ? "does not exist" : "was not changed"}`);
    }
    return {
      id: `artifact:${spec.path}`,
      kind: "artifact",
      description,
      passed: ok,
      evidence: {
        type: "file",
        description: exists ? (ok ? `found ${abs}` : `unchanged ${abs}`) : `missing ${abs}`,
        source: abs,
        timestamp: Date.now(),
      },
      ...(error !== undefined ? { error } : {}),
    };
  }

  private checkRequirement(
    spec: Extract<VerificationSpec, { kind: "requirement" }>,
  ): VerificationResult["checks"][number] {
    return {
      id: `requirement:${spec.statement.slice(0, 60)}`,
      kind: "requirement",
      description: spec.description ?? `requirement: ${spec.statement}`,
      passed: false,
      error: this.err("VERIFICATION_FAILED", "requirement checks require a model reviewer (not yet wired); failing closed"),
    };
  }

  private err(code: "VERIFICATION_FAILED", message: string): AgentErrorInfo {
    return errorInfo(code, message);
  }
}

function changedPathsContain(changedPaths: string[], abs: string, cwd: string): boolean {
  const normAbs = normalize(abs);
  return changedPaths.some((p) => {
    const candidate = normalize(isAbsolute(p) ? p : resolve(cwd, p));
    return candidate === normAbs;
  });
}

function normalize(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}
