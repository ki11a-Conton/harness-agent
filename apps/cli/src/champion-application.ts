/**
 * E4-07 — the ONE champion application path used by both CLI and Web.
 *
 * `champion promote` only records `applicationPending`. A champion becomes
 * `applied` exclusively here, at real process startup:
 *
 *   read champion state
 *   -> resolve the champion profile (pending-application allowed for a claim)
 *   -> build the harness config the champion prescribes
 *   -> run the REAL createHarness
 *   -> project the harness's FINAL resolved config (values AND per-key origins)
 *   -> verify every champion-controlled key was actually supplied by the
 *      runtime layer and equals the target (a default fallback or an
 *      environment override is NOT application of the champion)
 *   -> CAS-write the AppliedProof, or record an explicit application failure
 *      and fall back to the frozen baseline harness.
 *
 * Nothing here trusts the state file's own `applied` flag: an `applied` state
 * is re-verified against the live config on every startup, and a proof from a
 * previous generation can never authorize the current one.
 */

import { createHarness, type Harness, type HarnessConfig } from "@ar/harness";
import {
  APPLIED_PROOF_SCHEMA_VERSION,
  buildAppliedProofV1,
  championApplicationTargetDigestV1,
  championLifecycleStatus,
  evaluateChampionApplicationV1,
  markChampionApplicationFailed,
  markChampionApplied,
  resolveChampionHarness,
  verifyAppliedProofV1,
  BUDGET_AWARE_COMPLETION_GUIDANCE_V1,
  TOOL_CALL_EFFICIENCY_GUIDANCE_V1,
  CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1,
  CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V2,
  VERIFIED_COMPLETION_GATE_GUIDANCE_V1,
  type AppliedProofV1,
  type ChampionFieldCheckV1,
  type ChampionState,
} from "@ar/evaluation";
import {
  championStateDigest,
  readChampionStateFile,
  writeChampionStateFileCas,
} from "./champion-state-file.js";

export interface ChampionStartupOutcome {
  /** The harness the process should actually run. */
  harness: Harness;
  status:
    | "baseline"           // no champion above C0 — plain production harness
    | "applied"            // champion applied and proven by this startup
    | "alreadyApplied"     // champion already proven; live config re-verified
    | "navigationChallenger" // explicit experimental definition search; no champion proof
    | "agentPromptChallenger" // explicit, unmeasured Agent policy; no champion proof
    | "applicationFailed"  // config did not match — fell back to the baseline
    | "profileRejected"    // state invalid/quarantined — baseline, claim kept
    | "stateUnreadable";   // no usable state file — baseline
  reason: string | null;
  proof: AppliedProofV1 | null;
}

/** E4-R05 (F12) + E4-R16 (N12): the budget-aware completion guidance the
 *  champion application installs as `completionGuidance` — the EXACT SAME
 *  text the benchmark evaluated (shared strategy-layer definition). A startup
 *  that installs a different "similar meaning" text would apply a strategy
 *  that was never measured. */
export const CHAMPION_BUDGET_AWARE_GUIDANCE = BUDGET_AWARE_COMPLETION_GUIDANCE_V1;

/** N5/P1: the tool-call-efficiency guidance the champion application installs
 *  as `completionGuidance` — the EXACT SAME text the benchmark evaluated
 *  (shared strategy-layer definition). Installing a different "similar meaning"
 *  text would apply a strategy that was never measured. */
export const CHAMPION_TOOL_CALL_EFFICIENCY_GUIDANCE = TOOL_CALL_EFFICIENCY_GUIDANCE_V1;

/** N6: the context-safe tool-call-efficiency guidance the champion application
 *  installs as `completionGuidance` — the EXACT SAME text the benchmark
 *  evaluated (shared strategy-layer definition), one re-read rule different from
 *  the v2 text. */
export const CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE = CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1;
/** N7: the v2 challenger's installed bytes — a distinct constant, so a champion
 *  that declares v2 can never be satisfied by the v1 text (or vice versa). */
export const CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_V2_GUIDANCE = CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V2;
/** P 轮: the verified-completion gate's installed bytes — a distinct constant, so
 *  a champion that declares the gate can never be satisfied by another text. */
export const CHAMPION_VERIFIED_COMPLETION_GATE_GUIDANCE = VERIFIED_COMPLETION_GATE_GUIDANCE_V1;

/**
 * E4-R05 (F12): mechanisms a champion may require and whether the production
 * startup can actually install them TODAY. Only mechanisms with a real install
 * point may be applied; anything else rejects the candidate startup outright —
 * a flags-only PROVEN is never written.
 */
export function championMechanismInstallPlan(championConfig: {
  memory?: { enabled?: boolean };
  budgetAwareCompletion?: boolean;
  toolCallEfficiency?: boolean;
  contextSafeToolCallEfficiency?: boolean;
  contextSafeToolCallEfficiencyV2?: boolean;
  verifiedCompletionGate?: boolean;
  toolSelector?: unknown;
  contextBudget?: unknown;
  recovery?: unknown;
}): { ok: boolean; reason?: string; supported: Record<string, boolean> } {
  const supported: Record<string, boolean> = { memory: false, budgetAware: false, toolCallEfficiency: false, contextSafeToolCallEfficiency: false, contextSafeToolCallEfficiencyV2: false, verifiedCompletionGate: false };
  if (championConfig.memory?.enabled === true || championConfig.memory?.enabled === false) {
    // memory is installed by the wrapper (enabled true/false both project).
    supported.memory = true;
  }
  if (championConfig.budgetAwareCompletion === true) {
    supported.budgetAware = true;
  }
  if (championConfig.toolCallEfficiency === true) {
    supported.toolCallEfficiency = true;
  }
  if (championConfig.contextSafeToolCallEfficiency === true) {
    supported.contextSafeToolCallEfficiency = true;
  }
  if (championConfig.contextSafeToolCallEfficiencyV2 === true) {
    supported.contextSafeToolCallEfficiencyV2 = true;
  }
  if (championConfig.verifiedCompletionGate === true) {
    supported.verifiedCompletionGate = true;
  }
  // Every prompt-guidance mechanism writes the SAME `completionGuidance` slot on
  // the harness. A champion requiring more than one would have to choose one
  // silently — refuse instead of installing a prompt that contradicts its
  // declared intent. `contextSafeToolCallEfficiency` and its v2 successor are
  // two versions of the SAME mechanism, so declaring both is likewise refused.
  const promptGuidanceDemands = [
    championConfig.budgetAwareCompletion === true ? "budgetAwareCompletion" : null,
    championConfig.toolCallEfficiency === true ? "toolCallEfficiency" : null,
    championConfig.contextSafeToolCallEfficiency === true ? "contextSafeToolCallEfficiency" : null,
    championConfig.contextSafeToolCallEfficiencyV2 === true ? "contextSafeToolCallEfficiencyV2" : null,
    championConfig.verifiedCompletionGate === true ? "verifiedCompletionGate" : null,
  ].filter((name): name is string => name !== null);
  if (promptGuidanceDemands.length > 1) {
    return {
      ok: false,
      reason:
        `champion candidate requires mutually exclusive prompt-guidance mechanisms (${promptGuidanceDemands.join(" and ")} all occupy completionGuidance) — refusing to install a conflicting prompt`,
      supported,
    };
  }
  const unsupported: string[] = [];
  if (championConfig.toolSelector !== undefined) unsupported.push("toolSelector (deferred-schema)");
  if (championConfig.contextBudget !== undefined) unsupported.push("contextBudget (adaptive)");
  if (championConfig.recovery !== undefined && championConfig.recovery !== null) unsupported.push("recoveryPlanner");
  if (unsupported.length > 0) {
    return {
      ok: false,
      reason: `champion candidate requires mechanisms with no production install point: ${unsupported.join(", ")} — refusing flags-only PROVEN`,
      supported,
    };
  }
  return { ok: true, supported };
}

/** The champion-controlled surface projected from a real resolved config. */
export function projectChampionFieldChecks(
  championFlags: Record<string, boolean>,
  championMemoryEnabled: boolean | undefined,
  championBudgetAware: boolean,
  championToolCallEfficiency: boolean,
  resolved: HarnessConfig,
  origins: ReadonlyMap<string, { source: string }>,
  opts?: { contextSafeToolCallEfficiency?: boolean; contextSafeToolCallEfficiencyV2?: boolean; verifiedCompletionGate?: boolean },
): ChampionFieldCheckV1[] {
  const checks: ChampionFieldCheckV1[] = [];
  const resolvedFlags = (resolved.featureFlags ?? {}) as Record<string, boolean>;
  for (const key of Object.keys(championFlags).sort()) {
    const dot = `featureFlags.${key}`;
    checks.push({
      key: dot,
      intended: championFlags[key],
      actual: resolvedFlags[key],
      origin: origins.get(dot)?.source ?? "none",
    });
  }
  if (championMemoryEnabled !== undefined) {
    const actual = (resolved.memory as { enabled?: boolean } | undefined)?.enabled;
    checks.push({
      key: "memory.enabled",
      intended: championMemoryEnabled,
      actual,
      origin: origins.get("memory.enabled")?.source ?? "none",
    });
  }
  // E4-R05 (F12): budget-aware completion must be INSTALLED (the config carries
  // the guidance) and come from the champion application — a fallback or an
  // environment override is not application.
  if (championBudgetAware) {
    checks.push({
      key: "completionGuidance",
      intended: CHAMPION_BUDGET_AWARE_GUIDANCE,
      actual: resolved.completionGuidance ?? null,
      origin: origins.get("completionGuidance")?.source ?? "none",
    });
  }
  // N5/P1: the tool-call-efficiency guidance is likewise an INSTALL, not a flag
  // — the check binds the ACTUAL bytes so a null/truncated/rewritten prompt
  // fails the application instead of being recorded as applied.
  if (championToolCallEfficiency) {
    checks.push({
      key: "completionGuidance",
      intended: CHAMPION_TOOL_CALL_EFFICIENCY_GUIDANCE,
      actual: resolved.completionGuidance ?? null,
      origin: origins.get("completionGuidance")?.source ?? "none",
    });
  }
  // N6: same INSTALL-not-a-flag rule for the context-safe candidate.
  if (opts?.contextSafeToolCallEfficiency === true) {
    checks.push({
      key: "completionGuidance",
      intended: CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE,
      actual: resolved.completionGuidance ?? null,
      origin: origins.get("completionGuidance")?.source ?? "none",
    });
  }
  // N7: and for its v2 successor — the check binds the v2 BYTES, so a champion
  // that declares v2 while the harness carries v1 fails the application instead
  // of being recorded as applied.
  if (opts?.contextSafeToolCallEfficiencyV2 === true) {
    checks.push({
      key: "completionGuidance",
      intended: CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_V2_GUIDANCE,
      actual: resolved.completionGuidance ?? null,
      origin: origins.get("completionGuidance")?.source ?? "none",
    });
  }
  // P 轮: the gate's INSTALLED bytes are checked the same way — a champion that
  // declares the gate while the harness carries another text fails application.
  if (opts?.verifiedCompletionGate === true) {
    checks.push({
      key: "completionGuidance",
      intended: CHAMPION_VERIFIED_COMPLETION_GATE_GUIDANCE,
      actual: resolved.completionGuidance ?? null,
      origin: origins.get("completionGuidance")?.source ?? "none",
    });
  }
  return checks;
}

export interface CreateHarnessWithChampionOptions {
  /** Which production entrypoint is starting (both share this function). */
  runtimeEntrypoint: "cli" | "web";
  /** The app's own base harness config (cwd, provider, model, dataDir, ...). */
  baseConfig: HarnessConfig;
  /** Source/build sha recorded in the proof. */
  sourceSha?: string | null;
  /** Process / startup identifier (defaults to pid + start time). */
  processId?: string;
  /** Injectable for tests; defaults to the real createHarness. */
  createHarnessFn?: (config: HarnessConfig) => Promise<Harness>;
  /** Injectable clock (proof appliedAt). */
  now?: () => Date;
  /** Injectable champion state file path (tests must not touch repo state). */
  stateFilePath?: string;
}

/**
 * Start the real harness with the champion applied — or fall back to the
 * frozen baseline. Never claims `applied` without a verified live config.
 */
export async function createHarnessWithChampion(
  opts: CreateHarnessWithChampionOptions,
): Promise<ChampionStartupOutcome> {
  const create = opts.createHarnessFn ?? createHarness;
  const now = (opts.now ?? (() => new Date()))();
  const processId = opts.processId ?? `pid-${process.pid}-${now.getTime()}`;
  const base = opts.baseConfig;

  // The model-visible tool schema is part of the challenger. Do not attest
  // an unevaluated combination or mutate the installed champion's state.
  if (base.localJsDefinition === true) {
    return { harness: await create(base), status: "navigationChallenger",
      reason: "Local JS/TS definition search runs independently of the measured champion.", proof: null };
  }

  // A champion's evidence measured the legacy base prompt. Installing its
  // suffix/flags on a different Agent policy would attest an unmeasured
  // combination. Run the explicit challenger independently; preserve the
  // champion state so legacy startup can still apply it by the existing gate.
  if (base.agentPromptPolicy !== undefined) {
    return { harness: await create(base), status: "agentPromptChallenger",
      reason: "Explicit Agent prompt challenger runs independently of the measured champion; real paired evidence is required for promotion.", proof: null };
  }

  const read = await readChampionStateFile(opts.stateFilePath);
  if (read instanceof Error) {
    return { harness: await create(base), status: "stateUnreadable", reason: read.message, proof: null };
  }
  const state: ChampionState = read;
  if (state.level === "C0") {
    return { harness: await create(base), status: "baseline", reason: null, proof: null };
  }
  const candidateId = state.candidateId;
  if (candidateId === null) {
    return { harness: await create(base), status: "profileRejected", reason: `state is ${state.level} with no candidate`, proof: null };
  }

  const lifecycle = championLifecycleStatus(state);

  // E4-R16 (N12): a PENDING promotion claim is NOT evidence by itself. It may
  // only be applied when the state carries real promotion provenance — a
  // concrete evidence reference recorded by the promotion step. A
  // hand-written / evidence-less quarantined state stays quarantined and can
  // never flip to PROVEN by application alone.
  if (lifecycle === "APPLICATION_PENDING" && (state.evidenceRef === null || state.evidenceRef === "")) {
    await recordFailure(
      state,
      "application pending but the promotion claim carries no evidence reference (evidenceRef missing) — refusing to apply an unproven claim",
      [],
      [],
      now,
      opts.runtimeEntrypoint,
      processId,
      opts.stateFilePath,
    );
    return {
      harness: await create(base),
      status: "profileRejected",
      reason: "pending champion has no promotion evidence (evidenceRef missing) — claim stays quarantined, never PROVEN",
      proof: null,
    };
  }

  const resolved = resolveChampionHarness(
    { level: state.level, candidateId, validity: state.validity, applied: state.applied },
    { level: state.level, candidateId },
    {
      ...(base.dataDir !== undefined ? { dataDir: base.dataDir } : {}),
      // A promotion claim must be resolvable so the runtime can PROVE it;
      // production profile loading elsewhere stays fail-closed without this.
      allowPendingApplication: lifecycle === "APPLICATION_PENDING" || lifecycle === "APPLICATION_FAILED",
    },
  );
  if (!resolved.ok || resolved.harnessConfig === undefined) {
    return {
      harness: await create(base),
      status: "profileRejected",
      reason: resolved.reason ?? "champion profile could not be resolved",
      proof: null,
    };
  }

  const championConfig = resolved.harnessConfig;
  const championFlags = championConfig.featureFlags;
  const championMemory = championConfig.memory?.enabled;
  const championBudgetAware = championConfig.budgetAwareCompletion === true;
  const championToolCallEfficiency = championConfig.toolCallEfficiency === true;
  const championContextSafeToolCallEfficiency = championConfig.contextSafeToolCallEfficiency === true;
  const championContextSafeToolCallEfficiencyV2 = championConfig.contextSafeToolCallEfficiencyV2 === true;
  const championVerifiedCompletionGate = championConfig.verifiedCompletionGate === true;

  // E4-R05 (F12): a champion whose required mechanisms have no real install
  // point is REFUSED here — never applied with flags-only PROVEN.
  const installPlan = championMechanismInstallPlan(championConfig);
  if (!installPlan.ok) {
    await recordFailure(state, installPlan.reason ?? "unsupported mechanisms", [], [], now, opts.runtimeEntrypoint, processId, opts.stateFilePath);
    return {
      harness: await createHarness(base),
      status: "profileRejected",
      reason: installPlan.reason ?? "unsupported mechanisms",
      proof: null,
    };
  }

  // Build the harness config the champion prescribes on top of the app's base.
  const championHarnessConfig: HarnessConfig = {
    ...base,
    profile: "champion",
    featureFlags: { ...(base.featureFlags ?? {}), ...championFlags },
    ...(championMemory === true
      ? { memory: { ...(base.memory ?? {}), enabled: true, ...(base.dataDir !== undefined ? { dbPath: `${base.dataDir}/memory` } : {}) } }
      : championMemory === false
        ? { memory: { ...(base.memory ?? {}), enabled: false } }
        : {}),
    // E4-R05 (F12): budget-aware completion is INSTALLED, not a flag — the
    // harness main agent appends this guidance to the system prompt.
    // N5/P1: tool-call efficiency is installed through the SAME slot; the two
    // are mutually exclusive (refused above), so at most one applies.
    ...(championBudgetAware
      ? { completionGuidance: CHAMPION_BUDGET_AWARE_GUIDANCE }
      : championToolCallEfficiency
        ? { completionGuidance: CHAMPION_TOOL_CALL_EFFICIENCY_GUIDANCE }
        : championContextSafeToolCallEfficiency
          ? { completionGuidance: CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE }
          : championContextSafeToolCallEfficiencyV2
            ? { completionGuidance: CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_V2_GUIDANCE }
            : championVerifiedCompletionGate
              ? { completionGuidance: CHAMPION_VERIFIED_COMPLETION_GATE_GUIDANCE }
            : {}),
  };

  let harness: Harness;
  let checks: ChampionFieldCheckV1[];
  try {
    harness = await create(championHarnessConfig);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordFailure(state, `createHarness failed: ${message}`, [], [], now, opts.runtimeEntrypoint, processId, opts.stateFilePath);
    return { harness: await createHarness(base), status: "applicationFailed", reason: message, proof: null };
  }
  checks = projectChampionFieldChecks(
    championFlags,
    championMemory,
    championBudgetAware,
    championToolCallEfficiency,
    harness.resolvedConfig.value,
    harness.resolvedConfig.origins,
    { contextSafeToolCallEfficiency: championContextSafeToolCallEfficiency, contextSafeToolCallEfficiencyV2: championContextSafeToolCallEfficiencyV2, verifiedCompletionGate: championVerifiedCompletionGate },
  );

  const evaluation = evaluateChampionApplicationV1({ checks });
  if (!evaluation.ok) {
    // The live config is not the champion's. Do NOT run it and do NOT claim
    // applied: record the failure and fall back to the frozen baseline.
    await harness.close();
    await recordFailure(state, evaluation.reason ?? "application verification failed", evaluation.mismatchedKeys, evaluation.overriddenKeys, now, opts.runtimeEntrypoint, processId, opts.stateFilePath, evaluation);
    return {
      harness: await createHarness(base),
      status: "applicationFailed",
      reason: evaluation.reason ?? "verification failed",
      proof: null,
    };
  }

  const generation = championApplicationTargetDigestV1(state);
  const existing = state.appliedProof;
  if (
    state.applied &&
    existing !== undefined &&
    verifyAppliedProofV1(existing, {
      stateDigest: generation,
      level: state.level,
      candidateId,
      targetConfigHash: evaluation.targetConfigHash,
    }).ok
  ) {
    // Restart of an already-applied champion: live config verified, nothing to
    // write (idempotent).
    return { harness, status: "alreadyApplied", reason: null, proof: existing };
  }

  const proof = buildAppliedProofV1({
    schemaVersion: APPLIED_PROOF_SCHEMA_VERSION,
    stateDigest: generation,
    level: state.level,
    candidateId,
    targetConfigHash: evaluation.targetConfigHash,
    appliedConfigHash: evaluation.appliedConfigHash,
    runtimeEntrypoint: opts.runtimeEntrypoint,
    sourceSha: opts.sourceSha ?? null,
    processId,
    appliedAt: now.toISOString(),
  });

  const next = markChampionApplied(state, proof);
  const cas = await writeChampionStateFileCas(next, championStateDigest(state), opts.stateFilePath);
  if (!cas.ok) {
    // E4-R05 (F13): LOST THE RACE — another process advanced the state while
    // this one built generation A's harness. NEVER return A: close it (no
    // timers/stores keep serving) and run the frozen baseline instead.
    await harness.close().catch((closeErr: unknown) => {
      process.stderr.write(`[degraded] champion-application stale-harness close failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}\n`);
    });
    return {
      harness: await createHarness(base),
      status: "applicationFailed",
      reason: "champion state changed concurrently; applied proof not written (CAS rejected); stale champion harness closed",
      proof: null,
    };
  }
  return { harness, status: "applied", reason: null, proof };
}

async function recordFailure(
  state: ChampionState,
  reason: string,
  mismatchedKeys: string[],
  overriddenKeys: string[],
  now: Date,
  runtimeEntrypoint: "cli" | "web",
  processId: string,
  stateFilePath?: string,
  evaluation?: { targetConfigHash: string; appliedConfigHash: string },
): Promise<void> {
  const failed = markChampionApplicationFailed(state, {
    schemaVersion: APPLIED_PROOF_SCHEMA_VERSION,
    failedAt: now.toISOString(),
    runtimeEntrypoint,
    processId,
    reason,
    mismatchedKeys,
    overriddenKeys,
    targetConfigHash: evaluation?.targetConfigHash ?? "",
    appliedConfigHash: evaluation?.appliedConfigHash ?? "",
  });
  // Best-effort: a failure record must never block starting the baseline.
  await writeChampionStateFileCas(failed, championStateDigest(state), stateFilePath);
}
