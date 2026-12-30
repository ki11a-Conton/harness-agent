import type {
  AgentEvent,
  AskUserRequest,
  ApprovalDecision,
  ApprovalId,
  ApprovalStore,
  ApprovalRequest,
  EventStore,
  MemoryStore,
  Session,
  SessionId,
  SessionStore,
} from "@ar/contracts";
import { AgentError } from "@ar/contracts";
import type { TurnOutcome } from "@ar/core";
import type { RpcContext, AgentSummary } from "@ar/gateway";
import type { HarnessConfig, HarnessIntrospection, LearningCandidateStore, ResolvedConfig } from "@ar/harness";
import type { SessionService } from "@ar/session";
import type { DoctorDeps } from "./doctor.js";
import { runChecks } from "./doctor.js";
import { mechanismsCmd, validateMechanismManifest } from "./mechanisms.js";
import { experimentCmd } from "./experiment-command.js";
import { auditCmd } from "./audit.js";
import { renderDocsVerification, verifyDocs } from "./docs-verify.js";
import type { EvalMode } from "@ar/evaluation";
import { runChampionEval } from "./champion-eval.js";
import { renderProductionAudit, runProductionAudit } from "./production-audit.js";
import { collectReleaseArtifacts, renderReleaseArtifacts } from "./release-artifacts.js";
import { learnCmd } from "./learn-command.js";
import { explainCmd } from "./explain-command.js";
import { recoverListCmd } from "./recover-command.js";
import { configExplainCmd } from "./config-command.js";
import { releaseGateCmd, releaseVerifyCmd } from "./release-command.js";
import { chatResumeLines } from "./chat-resume.js";
import { terminalInlineText, terminalText } from "./terminal-text.js";

/** Minimal RPC client surface (InMemoryTransport matches structurally). */
export interface RpcClient {
  request(method: string, params?: unknown, ctx?: RpcContext): Promise<unknown>;
}

/** Everything a command may touch; injectable for tests (CLI-001). */
export interface CommandDeps {
  /** The only route to the runtime (plan §161): session.* / agent.list /
   *  tool.list / skill.list / trace.get. */
  rpc: RpcClient;
  /** Direct store reads for commands with no RPC method (sessions, trace). */
  store: SessionStore;
  events: EventStore;
  sessionService: SessionService;
  approvalStore: ApprovalStore;
  doctor: DoctorDeps;
  /** Host wiring facts reported by the composition root (P0-1 audit). */
  introspection: HarnessIntrospection;
  /** P2-7: learning-candidate queue (reflection output, pre-promotion). */
  candidates?: LearningCandidateStore;
  /** P2-7: memory store the promotion writes into. */
  memoryStore?: MemoryStore;
  /** P12-3: durable ask-user store (pending asks recovery scan). */
  askUserStore?: import("@ar/contracts").AskUserStore;
  /** P12-3: durable checkpoint store (unfinished checkpoints recovery scan). */
  checkpointStore?: import("@ar/contracts").CheckpointStore;
  /** P27-2/5: the resolved config stack (layers + per-key origins +
   *  fingerprint) for `agent config explain`. */
  resolvedConfig?: ResolvedConfig<HarnessConfig>;
  /** P28/N2: the harness adapter for the pre-registration-gated paired run
   *  (`agent prereg validate|run`). Absent → those subcommands refuse rather
   *  than fabricate an execution identity. */
  preregRunner?: import("./prereg-command.js").PreregRunnerAdapter;
  /** Injectable clock for the formal run gate (tests). */
  preregNow?: () => number;
  /** Only an explicit CLI --verify may be copied into a resume command. */
  resumeVerification?: { source: "flag"; command: string } | { source: "environment" };
  /** CLI interaction is host-owned; all decisions still go through RPC. */
  runHost?: {
    started?(sessionId: string, turnId: string): void;
    event?(event: AgentEvent): void;
    approve(request: ApprovalRequest, signal: AbortSignal): Promise<"allow" | "deny">;
    ask?(request: AskUserRequest, signal: AbortSignal): Promise<string | undefined>;
    signal?: AbortSignal;
  };
  /** Persistent first-generation CLI interaction, sharing the run RPC path. */
  chatHost?: {
    readMessage(): Promise<string | undefined>;
    beginTurn(): NonNullable<CommandDeps["runHost"]>;
    endTurn(): void;
    write(line: string): void;
  };
  close?(): Promise<void>;
}

export interface CommandResult {
  exitCode: number;
  lines: string[];
}

export const USAGE = `usage: agent <command> [args]

commands:
  chat [cwd] [--continue | --resume <sessionId>] [--verify <command>]  persistent multi-turn coding session
                                    --continue resumes this project's latest top-level session by update time
  run <cwd> <text> [--verify <command>]  run with live approval; optionally require a real verification command
  resume <sessionId>                print session state
  cancel <sessionId> <turnId>       cancel a running turn
  approve <approvalId> <allow|deny> resolve a pending approval
  agents                            list registered agents
  tools                             list registered tools
  skills                            list discovered skills
  sessions                          list sessions
  benchmark [flags]                 run the fixed benchmark suite and freeze a baseline (plan.md Phase 1)
  benchmark validate <dir>          validate committed benchmark artifacts (P38.4-6)
  benchmark campaign validate <root>  campaign-level fail-closed validation of a whole
                                    campaign tree: versioned case set, resume manifest, artifact
                                    hashes, re-derived aggregates vs the submitted summary (E4-R84)
  prereg build <config.json> --out <prereg.json>
                                    construct the canonical pre-registration v2 artifact (0 provider calls)
  prereg validate <prereg.json>     re-observe the execution identity and compare it with the artifact (0 provider calls)
  prereg run <prereg.json> --authorization <auth.json> --budget-dir <dir> --out <dir> [--mode first-run|resume]
                                    execute the FROZEN paired schedule — refuses before any provider
                                    unless the artifact, the re-observed identity, an independent
                                    authorization and the atomic budget ledger all pass (N2/N5)
  trace <sessionId> <outputDir>     export an episode package (plan §77)
  doctor                            run environment checks (plan §87)
  mechanisms <path>                 validate mechanism manifests (P2-8)
  experiment <config.json>          run a mechanism experiment (P2-9)
  audit [--json] [--strict] [--out <dir>]  generate CAPABILITY_MATRIX.md/.json from real wiring evidence; --json is stdout-only unless --out is given (E1-01) (P0-1)
  docs:verify                       machine-verify doc facts (benchmark counts, packages, CI gates, matrix) (P20-3)
  explain <sessionId> [--tool-call <id>] [--tree]  why did the agent do this? observable evidence / trace tree (P9-3/P20-6)
  champion eval <baseline-runs.json> <candidate-runs.json> [--mode stub|real-model] [--strict] [--historical] [--candidate <id>]
                                    paired evaluation of baseline vs candidate over the SAME cases (P21-3; E1-08 decisions: ACCEPT/REJECT/INCONCLUSIVE/INVALID)
  production-audit                 P22-3 final production audit (silent catch / as never / path gates / retry / isolation)
  release artifacts [--out <dir>]  P22-4 collect release artifacts (reports/coverage/CI/benchmark/paired/matrix/manifest)
  recover list                         startup recovery scan — unfinished sessions/approvals/asks/orphans (P12-3)
  config explain [key]                explain effective config: per-key origin + lifecycle, no secrets (P27-5)
  learn candidates|evaluate <id>|promote <id>|reevaluate
                                    learning-candidate lifecycle — reflection queues, explicit promotion only (P2-7)`;

const CHAMPION_EVAL_USAGE =
  "usage: agent champion eval <baseline-runs.json> <candidate-runs.json> [--mode stub|real-model] [--strict] [--historical] [--candidate <id>]";

/**
 * CLI-002: parse `champion eval` argv. The previous implementation derived the
 * run files with `filter(a => !a.startsWith("--"))`, which keeps FLAG VALUES as
 * positionals — `--mode real-model a.json b.json` read `baselinePath =
 * "real-model"` and `candidatePath = "a.json"`, a silently wrong pair.
 *
 * Flags are consumed together with their value, an unknown flag or an unknown
 * `--mode` value is an ERROR (never silently downgraded to the stub mode), and
 * exactly two positional run files are required.
 */
export function parseChampionEvalArgs(
  rest: readonly string[],
):
  | { ok: true; files: [string, string]; mode: EvalMode; strict: boolean; historical: boolean; candidateId?: string }
  | { ok: false; error: string } {
  const files: string[] = [];
  let mode: EvalMode = "stub";
  let strict = false;
  let historical = false;
  let candidateId: string | undefined;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--historical") {
      historical = true;
      continue;
    }
    if (arg === "--mode" || arg === "--candidate") {
      const value = rest[i + 1];
      // A following flag is NOT a value: `--candidate --strict` is a mistake,
      // not a candidate literally named "--strict".
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, error: `${arg} requires a value\n\n${CHAMPION_EVAL_USAGE}` };
      }
      i += 1;
      if (arg === "--mode") {
        if (value !== "stub" && value !== "real-model") {
          return { ok: false, error: `--mode must be "stub" or "real-model" (got ${JSON.stringify(value)})\n\n${CHAMPION_EVAL_USAGE}` };
        }
        mode = value;
      } else {
        candidateId = value;
      }
      continue;
    }
    if (arg.startsWith("--")) {
      return { ok: false, error: `unknown flag: ${arg}\n\n${CHAMPION_EVAL_USAGE}` };
    }
    files.push(arg);
  }

  if (files.length !== 2) {
    return {
      ok: false,
      error: `expected exactly 2 run files (baseline and candidate), got ${String(files.length)}\n\n${CHAMPION_EVAL_USAGE}`,
    };
  }
  return {
    ok: true,
    files: [files[0] as string, files[1] as string],
    mode,
    strict,
    historical,
    ...(candidateId !== undefined ? { candidateId } : {}),
  };
}

/** Dispatch `agent <command> [args]`. argv excludes the program and "agent". */
export async function runCommand(argv: string[], deps: CommandDeps): Promise<CommandResult> {
  const [command, ...rest] = argv;
  switch (command) {
    case "chat": {
      const { chatCommand } = await import("./chat-command.js");
      return chatCommand(rest, deps);
    }
    case "run":
      return runCmd(rest, deps);
    case "resume":
      return resumeCmd(rest, deps);
    case "cancel":
      return cancelCmd(rest, deps);
    case "approve":
      return approveCmd(rest, deps);
    case "agents":
      return agentsCmd(deps);
    case "tools":
      return toolsCmd(deps);
    case "skills":
      return skillsCmd(deps);
    case "sessions":
      return sessionsCmd(deps);
    case "benchmark":
      return benchmarkCmd(rest);
    case "prereg": {
      const { preregCmd } = await import("./prereg-command.js");
      return preregCmd(rest, {
        ...(deps.preregRunner !== undefined ? { runner: deps.preregRunner } : {}),
        ...(deps.preregNow !== undefined ? { now: deps.preregNow } : {}),
      });
    }
    case "trace":
      return traceCmd(rest, deps);
    case "doctor":
      return doctorCmd(deps);
    case "mechanisms":
      return mechanismsCmd(rest);
    case "experiment":
      return experimentCmd(rest);
    case "audit":
      return auditCmd(rest, deps);
    case "release": {
      if (rest[0] === "verify") {
        const result = await releaseVerifyCmd(rest.slice(1), { root: process.cwd() });
        return { exitCode: result.exitCode, lines: result.lines };
      }
      if (rest[0] === "gate") {
        // P38.2-4/13: repo-owned gate runner — canonical command from
        // GATE_COMMANDS, real exit code captured, evidence namespaced per OS.
        const result = await releaseGateCmd(rest.slice(1), { root: process.cwd() });
        return { exitCode: result.exitCode, lines: result.lines };
      }
      if (rest[0] !== "artifacts") {
        return { exitCode: 1, lines: ["usage: agent release verify [--json] | agent release gate [--all | <gate>...] | agent release artifacts [--out <dir>]"] };
      }
      const outIdx = rest.indexOf("--out");
      const outDir = outIdx >= 0 ? rest[outIdx + 1] ?? ".ci/release-artifacts" : ".ci/release-artifacts";
      const result = await collectReleaseArtifacts({ root: process.cwd(), outDir });
      return { exitCode: result.ok ? 0 : 1, lines: renderReleaseArtifacts(result) };
    }
    case "production-audit": {
      const result = runProductionAudit({ root: process.cwd() });
      return { exitCode: result.ok ? 0 : 1, lines: renderProductionAudit(result) };
    }
    case "usage-audit": {
      // E4-10: classify each key capability as exported/tested/wired/observed
      // from on-disk evidence. E4-R24 (F04): --strict fails (non-zero) unless
      // every key capability is observed in ONE NAMED run (--run <runId>) — a
      // strict verdict may never fall back to scanning every historical run.
      // The argument list is strictly parsed: unknown flags, missing values and
      // unsafe runIds are errors, not noise.
      const { runUsageAudit, renderUsageAudit } = await import("./usage-audit.js");
      const { isSafeObservationRunId } = await import("./observation-evidence.js");
      let strict = false;
      let runId: string | undefined;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--strict") {
          strict = true;
        } else if (arg === "--run") {
          const value = rest[i + 1];
          if (value === undefined || value.startsWith("--")) {
            return {
              exitCode: 1,
              lines: ["usage: agent usage-audit [--run <runId>] [--strict]  (--run requires a value)"],
            };
          }
          runId = value;
          i += 1;
        } else {
          return {
            exitCode: 1,
            lines: [`usage-audit: unknown argument ${JSON.stringify(arg)}`, "usage: agent usage-audit [--run <runId>] [--strict]"],
          };
        }
      }
      if (runId !== undefined && !isSafeObservationRunId(runId)) {
        return {
          exitCode: 1,
          lines: [`usage-audit: invalid runId ${JSON.stringify(runId)} (runId is a file-name component — path separators and traversal segments are forbidden)`],
        };
      }
      if (strict && runId === undefined) {
        return {
          exitCode: 1,
          lines: [
            "usage-audit --strict requires --run <runId>: a strict verdict must name ONE committed run",
            "(without --run the audit is a DIAGNOSTIC scan over every historical run and can never certify release-grade observation)",
          ],
        };
      }
      const result = runUsageAudit({ root: process.cwd(), runId });
      const lines = renderUsageAudit(result);
      if (runId === undefined) {
        lines.push("usage audit: DIAGNOSTIC scan over all committed runs — NOT release-grade; pass --run <runId> --strict for a strict verdict");
      } else if (!strict) {
        lines.push(`usage audit: single run ${runId} (inspection — pass --strict to gate the exit code)`);
      }
      return { exitCode: strict && !result.ok ? 1 : 0, lines };
    }
    case "champion": {
      // E1-14/E2-07: `agent champion promote --envelope <path>` — the ONLY
      // promotion authority is a machine-verifiable PromotionEnvelope produced
      // by the decision layer (E2-06). The CLI can no longer declare
      // `--decision ACCEPT`; a hand-written `{"decision":"ACCEPT"}` is
      // rejected because the envelope's content digest and artifact refs
      // cannot be verified.
      if (rest[0] === "promote") {
        const { readChampionStateFile, writeChampionStateFileCas, championStateDigest } = await import("./champion-state-file.js");
        const { loadPromotionEnvelope, PROMOTION_ENVELOPE_SCHEMA_VERSION, PROMOTION_ENVELOPE_POLICY_VERSION } = await import("@ar/evaluation");
        const envIdx = rest.indexOf("--envelope");
        const envelopePath = envIdx >= 0 ? rest[envIdx + 1] : undefined;
        // `--decision ACCEPT` is REJECTED — it is no longer an authority.
        const decIdx = rest.indexOf("--decision");
        if (decIdx >= 0) {
          return { exitCode: 1, lines: ["champion promote: --decision is no longer an authority (E2-07). Promote only via --envelope <path> of a machine-generated PromotionEnvelope."] };
        }
        if (envelopePath === undefined) {
          return { exitCode: 1, lines: ["usage: agent champion promote --envelope <promotion-envelope.json> [--candidate <id>]"] };
        }
        // Read current champion state; its digest is the CAS expected value.
        const current = await readChampionStateFile();
        if (current instanceof Error) {
          return { exitCode: 1, lines: [`champion promote: ${current.message}`] };
        }
        const candidateIdArg = rest.indexOf("--candidate");
        const candidateId = candidateIdArg >= 0 ? rest[candidateIdArg + 1] : undefined;

        const verify = await loadPromotionEnvelope(envelopePath, {
          parentStateDigest: championStateDigest(current),
          candidateId,
          expectedPolicyVersion: PROMOTION_ENVELOPE_POLICY_VERSION,
          verifyArtifactRefs: true,
        });
        if (!verify.ok || verify.envelope === null) {
          const issues = verify.issues.map((i) => `  [${i.code}] ${i.detail}`).join("\n");
          return {
            exitCode: 1,
            lines: [
              `champion promote: envelope rejected (${issues.split("\n").length} issue(s)):`,
              issues,
            ],
          };
        }
        const envelope = verify.envelope;

        // Envelope declares ACCEPT + passed every verification. Apply the
        // promotion as the next unbounded level, recording envelope digests.
        const { applyPromotion } = await import("@ar/evaluation");
        const next = applyPromotion(
          current,
          envelope.candidateId,
          {},
          envelope.artifactRefs.find((r) => r.role === "candidate")?.path ?? envelopePath,
          { envelopeDigest: envelope.contentDigest, decisionEnvelopeDigest: envelope.decisionEnvelopeDigest },
        );
        // E4-07: promote records the transition as applicationPending
        // (applied=false). The applied proof is written ONLY by a real process
        // startup that runs createHarness and verifies the resulting config
        // matches the target — never by the promote command itself. Forcing
        // applied:true here was the semantic bug this task removes.
        const cas = await writeChampionStateFileCas(next, championStateDigest(current));
        if (!cas.ok) {
          return {
            exitCode: 1,
            lines: ["champion promote: STALE_CHAMPION_STATE — the champion state changed since this envelope was read; refusing to overwrite (concurrent promote?). Re-run with a fresh envelope."],
          };
        }
        return {
          exitCode: 0,
          lines: [
            `champion promote: ${current.level} -> ${next.level} (${envelope.candidateId})`,
            `  envelope: ${envelopePath} (digest ${envelope.contentDigest.slice(0, 12)}…)`,
            `  policy: ${envelope.policyVersion}`,
            `  history: ${next.history.length} promotion(s)`,
            "  state: applicationPending (applied=false) — the next real CLI/Web startup",
            "         runs createHarness and writes the applied proof only if the",
            "         resulting config matches the champion target.",
          ],
        };
      }
      if (rest[0] === "rollback") {
        // E2-07: explicit rollback transition — never deletes history.
        const { readChampionStateFile, writeChampionStateFileCas, championStateDigest } = await import("./champion-state-file.js");
        const { rollbackChampionState } = await import("@ar/evaluation");
        const targetIdx = rest.indexOf("--to");
        const target = targetIdx >= 0 ? rest[targetIdx + 1] : undefined;
        const reasonIdx = rest.indexOf("--reason");
        const reason = reasonIdx >= 0 ? rest[reasonIdx + 1] : undefined;
        if (target === undefined || reason === undefined) {
          return { exitCode: 1, lines: ["usage: agent champion rollback --to <C0|C1|...> --reason <text>"] };
        }
        const current = await readChampionStateFile();
        if (current instanceof Error) {
          return { exitCode: 1, lines: [`champion rollback: ${current.message}`] };
        }
        try {
          const rolled = rollbackChampionState(current, { targetLevel: target as never, reason });
          const cas = await writeChampionStateFileCas(rolled, championStateDigest(current));
          if (!cas.ok) {
            return { exitCode: 1, lines: ["champion rollback: STALE_CHAMPION_STATE — state changed concurrently; retry."] };
          }
          return {
            exitCode: 0,
            lines: [
              `champion rollback: ${current.level} -> ${target} (${reason})`,
              `  history preserved: ${rolled.history.length} record(s) (rollback is an explicit transition, never a delete)`,
            ],
          };
        } catch (err) {
          return { exitCode: 1, lines: [`champion rollback: ${err instanceof Error ? err.message : String(err)}`] };
        }
      }
      if (rest[0] === "state") {
        const { readChampionStateFile } = await import("./champion-state-file.js");
        const json = rest.includes("--json");
        const result = await readChampionStateFile();
        if (result instanceof Error) {
          return { exitCode: 1, lines: [`champion state: ${result.message}`] };
        }
        if (json) {
          return { exitCode: 0, lines: [JSON.stringify(result, null, 2)] };
        }
        const lines = [
          "champion state (E1-14):",
          `  level: ${result.level}`,
          `  candidate: ${result.candidateId ?? "(frozen production baseline)"}`,
          `  evidence: ${result.evidenceRef ?? "(none — not promoted)"}`,
          `  applied: ${result.applied}`,
          `  history: ${result.history.length} promotion(s)`,
          ...result.history.map((h) => `    - ${h.promotedAt} ${h.candidateId} -> ${h.evidenceRef}`),
        ];
        return { exitCode: 0, lines };
      }
      if (rest[0] === "audit") {
        // E2-00: read-only baseline audit (never calls a provider).
        const { e2AuditCmd } = await import("./e2-command.js");
        return e2AuditCmd(rest.slice(1));
      }
      if (rest[0] === "quarantine") {
        // E2-00: explicit quarantine — demote active champion to C0, preserve history.
        const { e2QuarantineCmd } = await import("./e2-command.js");
        return e2QuarantineCmd(rest.slice(1));
      }
      if (rest[0] !== "eval") {
        return { exitCode: 1, lines: ["usage: agent champion (eval <baseline-runs.json> <candidate-runs.json> [--mode stub|real-model] [--strict] [--historical] [--candidate <id>]) | (state [--json]) | (promote --envelope <promotion-envelope.json> [--candidate <id>]) | (rollback --to <C0|C1|...> --reason <text>) | (audit [--baseline <p>] [--candidate <p>] [--review-sha <sha>]) | (quarantine [--reason-codes a,b,c] [--note <text>])"] };
      }
      const parsed = parseChampionEvalArgs(rest.slice(1));
      if (!parsed.ok) {
        return { exitCode: 1, lines: [parsed.error] };
      }
      const { files, mode, strict, historical, candidateId } = parsed;
      try {
        const { lines, decision } = await runChampionEval({ baselinePath: files[0], candidatePath: files[1], mode, strict, historical, candidateId });
        // E1-08: exit code reflects the decision:
        //   0 = ACCEPT (promotable)
        //   1 = INCONCLUSIVE (insufficient evidence)
        //   2 = REJECT (comparison valid but quality gates failed)
        //   3 = INVALID (not comparable — provenance/activation failure)
        const exitCode = decision?.decision === "ACCEPT" ? 0
          : decision?.decision === "INCONCLUSIVE" ? 1
          : decision?.decision === "REJECT" ? 2
          : decision?.decision === "INVALID" ? 3
          : 1;
        return { exitCode, lines };
      } catch (err) {
        return { exitCode: 1, lines: [`champion eval failed: ${err instanceof Error ? err.message : String(err)}`] };
      }
    }
    case "docs:verify": {
      const result = await verifyDocs({ root: process.cwd() });
      return { exitCode: result.ok ? 0 : 1, lines: renderDocsVerification(result) };
    }
    case "explain": {
      const sessionId = rest[0] as SessionId | undefined;
      if (sessionId === undefined) {
        return { exitCode: 1, lines: ["usage: agent explain <sessionId> [--tool-call <id>]"] };
      }
      const toolIdx = rest.indexOf("--tool-call");
      const toolCallId = toolIdx >= 0 ? rest[toolIdx + 1] : undefined;
      // P20-6: `agent explain <sessionId> --tree` also renders the full trace tree.
      const showTree = rest.includes("--tree");
      return explainCmd(
        { sessionId, ...(toolCallId !== undefined ? { toolCallId } : {}), ...(showTree ? { tree: true } : {}) },
        deps.events,
      );
    }
    case "recover": {
      if (rest[0] !== "list") {
        return { exitCode: 1, lines: ["usage: agent recover list"] };
      }
      const result = await recoverListCmd({
        store: deps.store,
        approvalStore: deps.approvalStore,
        ...(deps.askUserStore !== undefined ? { askUserStore: deps.askUserStore } : {}),
        ...(deps.checkpointStore !== undefined ? { checkpointStore: deps.checkpointStore } : {}),
      });
      return { exitCode: result.exitCode, lines: result.lines };
    }
    case "learn":
      if (deps.candidates === undefined) {
        return { exitCode: 1, lines: ["learn: no learning pipeline wired (harness learning/memory is disabled)"] };
      }
      return learnCmd(rest, {
        candidates: deps.candidates,
        ...(deps.memoryStore !== undefined ? { memoryStore: deps.memoryStore } : {}),
      });
    case "config": {
      if (rest[0] === "effective") {
        // E2-08: read-only runtime profile identity diagnostic (no provider).
        const { configEffectiveCmd } = await import("./config-command.js");
        return configEffectiveCmd(rest.slice(1));
      }
      if (rest[0] !== "explain") {
        return { exitCode: 1, lines: ["usage: agent config explain [key] | effective <candidate|baseline> [--json]", "", USAGE] };
      }
      if (deps.resolvedConfig === undefined) {
        return { exitCode: 1, lines: ["config explain: no resolved config wired (host did not expose it)"] };
      }
      return configExplainCmd(rest[1], { resolvedConfig: deps.resolvedConfig });
    }
    default:
      return { exitCode: 1, lines: [`unknown command: ${command ?? "(none)"}`, "", USAGE] };
  }
}

async function runCmd(rest: string[], deps: CommandDeps): Promise<CommandResult> {
  const [cwd, text] = rest;
  if (cwd === undefined || text === undefined) {
    return { exitCode: 1, lines: ["agent run: expected <cwd> <text>", "", USAGE] };
  }
  try {
    const agents = (await deps.rpc.request("agent.list")) as AgentSummary[];
    if (agents.length === 0) {
      return { exitCode: 1, lines: ["agent run: no agents registered"] };
    }
    const session = (await deps.rpc.request("session.create", {
      agentId: agents[0]!.id,
      cwd,
    })) as Session;
    return await runSessionTurn(session, text, deps);
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent run", err)] };
  }
}

/** One turn on an existing session: the same approved/cancellable path for
 * one-shot run and persistent chat. No host reaches through Runtime boundaries. */
export async function runSessionTurn(session: Session, text: string, deps: CommandDeps,
  continuation?: { turnId: string; question: AskUserRequest }): Promise<CommandResult> {
  try {
    const { turnId } = continuation ?? (await deps.rpc.request("session.send", {
      sessionId: session.id,
      text,
    })) as { turnId: string };
    deps.runHost?.started?.(session.id, turnId);
    const interaction = new AbortController();
    const handled = new Set<string>();
    let observedSequence = deps.runHost?.event === undefined ? 0 : (await deps.events.list(session.id)).at(-1)?.sequence ?? 0;
    const publishProgress = (events: AgentEvent[]) => {
      if (!deps.runHost?.event) return;
      for (const event of events) {
        if (event.sequence <= observedSequence) continue;
        observedSequence = event.sequence;
        if (event.turnId === turnId) deps.runHost.event(event);
      }
    };
    let polling = false;
    const approvePending = async () => {
      if (polling || interaction.signal.aborted || deps.runHost === undefined) return;
      polling = true;
      try {
        if (deps.runHost.event !== undefined) {
          publishProgress(await deps.events.list(session.id, { afterSequence: observedSequence }));
        }
        for (const request of deps.approvalStore.listPending(session.id)) {
          if (interaction.signal.aborted) break;
          if (request.turnId !== turnId) continue;
          if (handled.has(request.id)) continue;
          handled.add(request.id);
          const approvalSignal = AbortSignal.any([interaction.signal, AbortSignal.timeout(Math.max(0, Math.min(2_147_483_647, request.expiresAt - Date.now())))]);
          const value = await deps.runHost.approve(request, approvalSignal);
          if (interaction.signal.aborted) break;
          if (approvalSignal.aborted || !deps.approvalStore.listPending(session.id).some(pending => pending.id === request.id)) continue;
          await deps.rpc.request("session.approve", { approvalId: request.id, value, decidedBy: "cli" });
        }
      } catch (error) {
        // A failed interaction never authorizes an operation. Cancel the turn
        // instead of leaving an invisible approval waiter until expiration.
        interaction.abort(error);
        await deps.rpc.request("session.cancel", { sessionId: session.id, turnId });
      } finally { polling = false; }
    };
    const cancel = () => {
      interaction.abort();
      void deps.rpc.request("session.cancel", { sessionId: session.id, turnId }).catch(error => {
        process.stderr.write(`[degraded] cli.cancel: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    };
    deps.runHost?.signal?.addEventListener("abort", cancel, { once: true });
    let pendingInteraction: Promise<void> | undefined;
    const timer = deps.runHost === undefined ? undefined : setInterval(() => {
      if (!polling) pendingInteraction = approvePending();
    }, 25);
    let outcome: TurnOutcome;
    try {
      if (deps.runHost?.signal?.aborted) {
        interaction.abort();
      }
      // Carry the caller signal through the actual run boundary even if it
      // aborted before execution. A request-only cancel on an idle actor must
      // not leave the already-created durable turn pending forever.
      const run = async () => await deps.rpc.request("session.run", { sessionId: session.id, turnId },
        deps.runHost?.signal !== undefined ? { signal: deps.runHost.signal } : undefined) as TurnOutcome;
      const answerQuestion = async (question: AskUserRequest): Promise<"answered" | "eof" | "cancelled"> => {
        if (!deps.runHost?.ask && question.status !== "answered") return "eof";
        const answerSignal = AbortSignal.any([interaction.signal, ...(deps.runHost?.signal ? [deps.runHost.signal] : [])]);
        const answer = question.status === "answered" ? question.answerText : await deps.runHost!.ask!(question, answerSignal);
        if (answerSignal.aborted) {
          await deps.rpc.request("session.cancel", { sessionId: session.id, turnId });
          const persisted = await deps.store.getTurn(turnId as import("@ar/contracts").TurnId);
          if (persisted?.status !== "cancelled") throw new Error("question cancellation did not commit; inspect the persisted turn before retrying");
          return "cancelled";
        }
        if (answer === undefined) return "eof";
        const submitted = await deps.rpc.request("session.answer", { sessionId: session.id, turnId, askId: question.id, text: answer }) as { resumed: boolean; message: string };
        if (!submitted.resumed) throw new Error(submitted.message);
        return "answered";
      };
      // On restart the existing parked turn must receive its answer BEFORE
      // another model step; an answer is never admitted as a new task.
      if (continuation) {
        const answered = await answerQuestion(continuation.question);
        if (answered !== "answered") return { exitCode: 1, lines: [`run: session ${session.id} turn ${turnId}`,
          `status: ${answered === "eof" ? "waiting_for_user" : "cancelled"}`,
          `question ${continuation.question.id}: ${terminalText(continuation.question.question)}`,
          ...chatResumeLines(session, deps)] };
      }
      outcome = await run();
      while (outcome.status === "waiting_for_user" && outcome.pendingAsk) {
        const answered = await answerQuestion(outcome.pendingAsk);
        if (answered === "cancelled") {
          const { pendingAsk: _pending, ...rest } = outcome;
          outcome = { ...rest, status: "cancelled", terminationReason: "cancelled" };
          break;
        }
        if (answered === "eof") break; // EOF keeps the durable question resumable.
        outcome = await run();
      }
    } finally {
      if (timer !== undefined) clearInterval(timer);
      interaction.abort();
      deps.runHost?.signal?.removeEventListener("abort", cancel);
      await pendingInteraction;
    }

    const events = (await deps.events.list(session.id)).filter(event => event.turnId === turnId);
    // Short turns can settle before the first poll. The last in-flight poll
    // has joined, so the journal cursor can deliver the remaining events once.
    publishProgress(events);
    const messages = await deps.store.listMessagesByTurn(session.id, turnId as import("@ar/contracts").TurnId);
    // A textless cap has no message. Do not fall back to an earlier failed
    // verification answer or an internal checkpoint from the same turn.
    const last = events.findLast(event => event.type === "model.completed" && event.payload.purpose === undefined);
    const emptyCap = last?.payload.finishReason === "length" && last.payload.accountingOnly === true;
    // Compaction handoffs are assistant messages for the model, not replies.
    const summary = emptyCap ? undefined : messages.findLast(m =>
      m.role === "assistant" && m.toolCalls === undefined && m.contextCheckpoint === undefined)?.content;
    const files = outcome.state?.filesChanged ?? [];
    const task = deps.resolvedConfig?.value.task;
    const verificationRequired = (task?.verification?.length ?? 0) > 0 || task?.completionPolicy?.requiresVerification === true;
    const verification = verificationLine(events, verificationRequired);
    // A capped reply ends the turn as "completed" so chat can continue.
    // That alone cannot satisfy a required check, even after a retry.
    const success = outcome.status === "completed" && (!verificationRequired || outcome.grade === "verified_complete");
    const issues = outcome.status !== "completed"
      ? `${outcome.status}${outcome.error !== undefined ? `: ${outcome.error.code} — ${outcome.error.message}` : ""}`
      : success ? "(none)" : "required verification did not pass";

    return {
      exitCode: success ? 0 : 1,
      lines: [
        `run: session ${session.id} turn ${turnId}`,
        `status: ${outcome.status}`,
        ...(outcome.pendingAsk ? [`question ${outcome.pendingAsk.id}: ${terminalText(outcome.pendingAsk.question)}`, ...chatResumeLines(session, deps)] : []),
        `grade: ${outcome.grade ?? "ungraded"}`,
        `termination: ${outcome.terminationReason ?? "unknown"}`,
        `summary: ${terminalText(summary ?? "(no assistant text)")}`,
        `files changed: ${files.length === 0 ? "(none)" : files.map(terminalInlineText).join(", ")}`,
        `tests: ${terminalText(verification)}`,
        `verification: ${terminalText(verification)}`,
        `remaining issues: ${terminalText(issues)}`,
        `tool calls: ${outcome.toolCalls}`,
        `iterations: ${outcome.iterations}`,
      ],
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent run", err)] };
  }
}

async function resumeCmd(rest: string[], deps: CommandDeps): Promise<CommandResult> {
  const [sessionId] = rest;
  if (sessionId === undefined) {
    return { exitCode: 1, lines: ["agent resume: expected <sessionId>", "", USAGE] };
  }
  try {
    const session = (await deps.rpc.request("session.resume", {
      sessionId,
    })) as Session;
    return {
      exitCode: 0,
      lines: [
        `session: ${session.id}`,
        `agent: ${session.agentId}`,
        `model: ${session.model.providerId}/${session.model.modelId}`,
        `status: ${session.status}`,
        `cwd: ${session.cwd}`,
        `created: ${new Date(session.createdAt).toISOString()}`,
        `updated: ${new Date(session.updatedAt).toISOString()}`,
      ],
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent resume", err)] };
  }
}

async function cancelCmd(rest: string[], deps: CommandDeps): Promise<CommandResult> {
  const [sessionId, turnId] = rest;
  if (sessionId === undefined || turnId === undefined) {
    return { exitCode: 1, lines: ["agent cancel: expected <sessionId> <turnId>", "", USAGE] };
  }
  try {
    const result = (await deps.rpc.request("session.cancel", {
      sessionId,
      turnId,
    })) as { disposition: string };
    return { exitCode: 0, lines: [`cancel: ${result.disposition}`] };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent cancel", err)] };
  }
}

async function approveCmd(rest: string[], deps: CommandDeps): Promise<CommandResult> {
  const [approvalId, value] = rest;
  if (approvalId === undefined || value === undefined) {
    return { exitCode: 1, lines: ["agent approve: expected <approvalId> <allow|deny>", "", USAGE] };
  }
  if (value !== "allow" && value !== "deny") {
    return { exitCode: 1, lines: [`agent approve: value must be allow or deny, got: ${value}`] };
  }
  try {
    const pending = deps.approvalStore
      .listPending()
      .find((request) => request.id === (approvalId as ApprovalId));
    const decision = (await deps.rpc.request("session.approve", {
      approvalId,
      value,
      decidedBy: "cli",
    })) as ApprovalDecision;
    const lines: string[] = [];
    if (pending !== undefined) {
      lines.push(`approval: ${pending.id}`, `action: ${pending.action}`, `target: ${pending.target}`, `reason: ${pending.reason}`);
    } else {
      lines.push(`approval: ${approvalId}`);
    }
    lines.push(`decision: ${decision.value} (decided by cli)`);
    return { exitCode: 0, lines };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent approve", err)] };
  }
}

async function agentsCmd(deps: CommandDeps): Promise<CommandResult> {
  try {
    const agents = (await deps.rpc.request("agent.list")) as AgentSummary[];
    return {
      exitCode: 0,
      lines: agents.length === 0
        ? ["(none)"]
        : agents.map((agent) => `agent ${agent.id}: ${agent.name} — ${agent.description} [${agent.mode}]`),
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent agents", err)] };
  }
}

async function toolsCmd(deps: CommandDeps): Promise<CommandResult> {
  try {
    const tools = (await deps.rpc.request("tool.list")) as { name: string; description: string }[];
    return {
      exitCode: 0,
      lines: tools.length === 0
        ? ["(none)"]
        : tools.map((tool) => `tool ${tool.name}: ${tool.description}`),
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent tools", err)] };
  }
}

async function skillsCmd(deps: CommandDeps): Promise<CommandResult> {
  try {
    const skills = (await deps.rpc.request("skill.list")) as {
      id: string;
      status: string;
      manifest: { name: string; version: string };
    }[];
    return {
      exitCode: 0,
      lines: skills.length === 0
        ? ["(none)"]
        : skills.map((skill) => `skill ${skill.id}: ${skill.manifest.name} v${skill.manifest.version} [${skill.status}]`),
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent skills", err)] };
  }
}

async function sessionsCmd(deps: CommandDeps): Promise<CommandResult> {
  try {
    const sessions = await deps.store.listSessions();
    return {
      exitCode: 0,
      lines: sessions.length === 0
        ? ["(none)"]
        : sessions.map((session) => `session ${session.id}: agent=${session.agentId} status=${session.status} cwd=${session.cwd}`),
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent sessions", err)] };
  }
}

async function benchmarkCmd(rest: string[]): Promise<CommandResult> {
  const { runBenchmarkCommand } = await import("./benchmark-command.js");
  return runBenchmarkCommand(rest);
}

async function traceCmd(rest: string[], deps: CommandDeps): Promise<CommandResult> {
  const [sessionId, outputDir] = rest;
  if (sessionId === undefined || outputDir === undefined) {
    return { exitCode: 1, lines: ["agent trace: expected <sessionId> <outputDir>", "", USAGE] };
  }
  try {
    const { exportEpisode } = await import("@ar/observability");
    const session = await deps.store.getSession(sessionId as SessionId);
    if (session === undefined) {
      return { exitCode: 1, lines: [`agent trace: unknown session: ${sessionId}`] };
    }
    // exportEpisode discovers its session from the store and requires exactly
    // one; project the store to the requested session so the CLI can trace
    // any session regardless of how many exist.
    const single: SessionStore = {
      ...deps.store,
      listSessions: async () => [session],
    };
    const pkg = await exportEpisode({
      events: deps.events,
      sessions: single,
      outputDir,
    });
    return {
      exitCode: 0,
      lines: [
        `trace: exported episode to ${pkg.outputDir} (${pkg.files.length} files)`,
        `trace: session ${pkg.sessionId}`,
        `trace: files: ${pkg.files.join(", ")}`,
      ],
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent trace", err)] };
  }
}

async function doctorCmd(deps: CommandDeps): Promise<CommandResult> {
  try {
    const checks = await runChecks(deps.doctor);
    const ok = checks.filter((c) => c.status === "OK").length;
    const warnings = checks.filter((c) => c.status === "WARNING").length;
    const errors = checks.filter((c) => c.status === "ERROR").length;
    return {
      exitCode: errors === 0 ? 0 : 1,
      lines: [
        ...checks.map((c) => `[${c.status}] ${c.name} — ${c.detail}`),
        `doctor: ${ok} ok, ${warnings} warning(s), ${errors} error(s)`,
      ],
    };
  } catch (err) {
    return { exitCode: 1, lines: [renderError("agent doctor", err)] };
  }
}

/** Verification status from the event trail (plan §173 "verification"). */
function verificationLine(events: AgentEvent[], configured = false): string {
  const last = [...events]
    .reverse()
    .find((e) => e.type === "verification.completed" || e.type === "verification.failed");
  if (last === undefined) return configured ? "not run" : "no verification gate configured";
  if (last.type === "verification.completed") return "passed";
  return `failed: ${String(last.payload.error ?? "unknown reason")}`;
}

/** RPC errors carry only { code, message } (plan §161); render exactly that. */
function renderError(prefix: string, err: unknown): string {
  if (err instanceof AgentError) {
    return `${prefix} failed: ${err.info.code}: ${err.info.message}`;
  }
  return `${prefix} failed: ${err instanceof Error ? err.message : String(err)}`;
}
