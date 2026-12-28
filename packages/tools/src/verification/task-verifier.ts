import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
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
 * - artifact   → pass = regular file exists after commands (and, for mustChange, appeared in changedPaths)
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
    relative(cwd, resolve(cwd, p)).split(sep).join("/");

  async verify(task: TaskSpec, context: VerificationContext): Promise<VerificationResult> {
    const startedAt = Date.now();
    const specs = [...(task.verification ?? [])];
    // Submit commands together so the host can batch authorization and tool
    // messages. File checks must observe their final effects, even when the
    // artifact appears first in the spec. Keep results in declaration order.
    const commands = await Promise.all(specs.map(spec =>
      spec.kind === "command" ? this.runCheck(spec, context) : undefined));
    const checks = await Promise.all(specs.map((spec, index) =>
      commands[index] ?? this.runCheck(spec, context)));
    const passed = checks.length > 0 && checks.every((c) => c.passed);
    // A final step observer can cancel while the aggregate is settling.
    // Preserve explicit failures, but never promote a cancelled success.
    if (passed) context.signal?.throwIfAborted();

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
    context.signal?.throwIfAborted();
    const step = {
      ref, kind: spec.kind, description: spec.description ?? spec.kind,
      sessionId: context.sessionId, turnId: context.turnId,
    };
    this.onStep?.({ ...step, phase: "started" });
    if (context.signal?.aborted) {
      this.onStep?.({ ...step, phase: "completed", passed: false, detail: "verification cancelled" });
      context.signal.throwIfAborted();
    }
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
    // Even synchronous file checks cross an await before publication.
    if (check.passed && context.signal?.aborted) {
      check.passed = false;
      check.error = this.err("VERIFICATION_FAILED", "verification cancelled");
    }
    this.onStep?.({ ...step, phase: "completed", passed: check.passed, detail: check.evidence?.description });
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
    const key = (path: string) => changeKey(context.cwd, path);
    const touched = new Set(context.changedPaths.map(key));
    const missing = (spec.expectedPaths ?? []).filter(p => !touched.has(key(p)));
    const unexpected = (spec.mustNotChange ?? []).filter(p => touched.has(key(p)));
    const reasons: string[] = [];
    if (missing.length > 0) reasons.push(`expected changes not made: ${missing.join(", ")}`);
    if (unexpected.length > 0) reasons.push(`unexpected/destructive changes: ${unexpected.join(", ")}`);
    // P1-16: content-aware diff checks.
    if (spec.maxFiles !== undefined && touched.size > spec.maxFiles) {
      reasons.push(`too many files changed (${touched.size} > ${spec.maxFiles}) — possible accidental rewrite`);
    }
    const forbiddenHits = (spec.forbidPatterns ?? []).flatMap((pattern) =>
      context.changedPaths.filter(p => matchGlob(foldCase(pattern), foldCase(this.rel(p, context.cwd)))),
    );
    if (forbiddenHits.length > 0) {
      reasons.push(`forbidden paths changed (generated junk / format explosion): ${[...new Set(forbiddenHits)].join(", ")}`);
    }
    const guarded = spec.forbidDeletions === true ? context.baselineFiles : spec.forbidDeletions;
    if (spec.forbidDeletions === true && guarded === undefined) {
      reasons.push("cannot verify deletions without a baseline file inventory");
    }
    if (Array.isArray(guarded)) {
      const deleted: string[] = [];
      for (const path of guarded) {
        const state = fileState(resolve(context.cwd, path));
        if (state === "unavailable") reasons.push(`cannot verify baseline file: ${path}`);
        else if (state !== "file") deleted.push(path);
      }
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
          ...(!passed ? { error: this.err("VERIFICATION_FAILED", result.error?.message ?? (context.signal?.aborted
            ? "verification cancelled" : `command ${result.status}; no successful exit observed`)) } : {}),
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
      const passed = outcome.status === "success" && outcome.exitCode === 0 && !context.signal?.aborted;
      return {
        id: `command:${this.commandRef(spec)}`,
        kind: "command",
        description,
        passed,
        evidence: {
          type: "test",
          description: `exit code ${outcome.exitCode} in ${outcome.durationMs}ms`,
          source: spec.command,
          timestamp: Date.now(),
        },
        ...(!passed ? { error: this.err("VERIFICATION_FAILED", context.signal?.aborted
          ? "verification cancelled" : `${spec.command}: ${outcome.error ?? `exit ${outcome.exitCode}`}`) } : {}),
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
    const abs = resolve(context.cwd, spec.path);
    const state = fileState(abs);
    const key = foldCase(abs);
    const unchanged = spec.mustChange === true && !context.changedPaths.some(p => changeKey(context.cwd, p) === key);
    let reason: string | undefined;
    if (state === "missing") reason = "does not exist";
    else if (state !== "file") reason = `is ${state}`;
    else if (unchanged) reason = "was not changed";
    const label = state === "file" ? (unchanged ? "unchanged" : "found") : state;
    return {
      id: `artifact:${spec.path}`,
      kind: "artifact",
      description,
      passed: reason === undefined,
      evidence: {
        type: "file",
        description: `${label} ${abs}`,
        source: abs,
        timestamp: Date.now(),
      },
      ...(reason !== undefined ? { error: this.err("VERIFICATION_FAILED", `artifact ${spec.path} ${reason}`) } : {}),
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

// Compare lexical paths even when a touched file no longer exists.
function changeKey(cwd: string, path: string): string {
  return foldCase(resolve(cwd, path));
}

function foldCase(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function fileState(path: string): "file" | "not a regular file" | "missing" | "unavailable" {
  try {
    return statSync(path).isFile() ? "file" : "not a regular file";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable";
  }
}
