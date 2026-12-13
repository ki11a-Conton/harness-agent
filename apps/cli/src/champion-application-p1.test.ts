/**
 * P1 — production champion installs the SAME tool-call-efficiency strategy the
 * benchmark evaluates, and the application proof binds the installed bytes.
 *
 * Plan §P1 ("生产 champion 必须安装候选的同一策略，并验证安装事实"). The gap
 * (F1): a candidate that resolves `toolCallEfficiency=true` produced a
 * ChampionHarnessConfig with NO such field, so `championMechanismInstallPlan`
 * never demanded it, `createHarnessWithChampion` never installed the guidance,
 * and `projectChampionFieldChecks` never verified it — an `applied`/PROVEN
 * proof could be written on flags alone even though the model-visible prompt
 * was unchanged.
 *
 * These tests are BEHAVIORAL: they start the REAL createHarness with a temporary
 * state file and assert on the live agent prompt / resolved config / proof, not
 * on a pure mapper return. Offline, zero provider calls.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedModelProvider } from "@ar/model";
import { createCodingPromptPolicy } from "@ar/harness";
import {
  applyPromotion,
  createInitialChampionState,
  TOOL_CALL_EFFICIENCY_GUIDANCE_V1,
  CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_CANDIDATE_ID,
  CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1,
  type ChampionState,
} from "@ar/evaluation";
import { championStateDigest, readChampionStateFile, writeChampionStateFileCas } from "./champion-state-file.js";
import {
  championMechanismInstallPlan,
  projectChampionFieldChecks,
  createHarnessWithChampion,
  CHAMPION_TOOL_CALL_EFFICIENCY_GUIDANCE,
  CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE,
} from "./champion-application.js";

let dir: string;
let statePath: string;
let scriptedProvider: ScriptedModelProvider;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "e4-p1-"));
  statePath = join(dir, "champion-state.json");
  scriptedProvider = new ScriptedModelProvider([ScriptedModelProvider.text("hi")]);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function baseConfig(dataDir?: string) {
  return {
    cwd: dir,
    ...(dataDir !== undefined ? { dataDir } : {}),
    profile: "interactive" as const,
    modelProvider: scriptedProvider,
    model: { providerId: "scripted", modelId: "test-model" },
  };
}

async function writePendingState(candidateId: string): Promise<ChampionState> {
  const c0 = createInitialChampionState();
  const next = applyPromotion(c0, candidateId, {}, "runs/evidence.json");
  await writeChampionStateFileCas(next, championStateDigest(c0), statePath);
  return next;
}

for (const runtimeEntrypoint of ["cli", "web"] as const) {
  it(`${runtimeEntrypoint} isolates the opt-in definition tool schema from champion proofs`, async () => {
    await writePendingState("tool_call_efficiency_v1");
    const before = await readChampionStateFile(statePath);
    const result = await createHarnessWithChampion({
      runtimeEntrypoint, baseConfig: { ...baseConfig(), localJsDefinition: true }, stateFilePath: statePath,
    });
    try {
      expect(result.status).toBe("navigationChallenger");
      expect(result.proof).toBeNull();
      expect(result.harness.resolvedConfig.value.localJsDefinition).toBe(true);
      expect(result.harness.registry.get("symbol_search")!.inputSchema.safeParse({
        mode: "definition", path: "caller.ts", symbol: "solve", line: 2, column: 1,
      }).success).toBe(true);
      expect(await readChampionStateFile(statePath)).toEqual(before);
    } finally { await result.harness.close(); }
  });

  it(`P07: ${runtimeEntrypoint} coding challenger does not attest an unmeasured champion combination`, async () => {
    await writePendingState("tool_call_efficiency_v1");
    const before = await readChampionStateFile(statePath);
    const policy = createCodingPromptPolicy();
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint,
      baseConfig: { ...baseConfig(), agentPromptPolicy: policy },
      stateFilePath: statePath,
    });
    try {
      expect(outcome.status).toBe("agentPromptChallenger");
      expect(outcome.proof).toBeNull();
      expect(outcome.harness.agents[0]!.systemPrompt).toBe(policy.primary);
      expect(outcome.harness.config.completionGuidance).toBeUndefined();
      expect(await readChampionStateFile(statePath)).toEqual(before);
    } finally { await outcome.harness.close(); }
    // Leaving the challenger restores the existing champion application path.
    const legacy = await createHarnessWithChampion({ runtimeEntrypoint, baseConfig: baseConfig(), stateFilePath: statePath });
    try { expect(legacy.status).toBe("applied"); expect(legacy.proof).not.toBeNull(); }
    finally { await legacy.harness.close(); }
  });
}

describe("P1 — tool_call_efficiency_v1 is really installed at production startup", () => {
  it("RED→GREEN: startup INSTALLS the exact strategy text and the proof attests it", async () => {
    await writePendingState("tool_call_efficiency_v1");
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint: "cli",
      baseConfig: baseConfig(join(dir, "data")),
      stateFilePath: statePath,
      sourceSha: "e".repeat(40),
    });
    try {
      expect(outcome.status).toBe("applied");
      expect(outcome.proof).not.toBeNull();
      // The model-visible prompt carries the SAME bytes the benchmark sends.
      const main = outcome.harness.agents.find((a) => a.name === "main");
      expect(main!.systemPrompt.endsWith(TOOL_CALL_EFFICIENCY_GUIDANCE_V1)).toBe(true);
      // ...and the resolved config records that guidance.
      expect(outcome.harness.resolvedConfig.value.completionGuidance).toBe(TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    } finally {
      await outcome.harness.close();
    }
  });

  it("removing the install FAILS the application (never applied on flags alone)", async () => {
    await writePendingState("tool_call_efficiency_v1");
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint: "cli",
      baseConfig: baseConfig(join(dir, "no-mech")),
      stateFilePath: statePath,
      sourceSha: "f".repeat(40),
      createHarnessFn: async (config) => {
        const { createHarness } = await import("@ar/harness");
        return createHarness({ ...config, completionGuidance: undefined });
      },
    });
    try {
      expect(outcome.status).toBe("applicationFailed");
      expect(outcome.proof).toBeNull();
      expect(outcome.reason).toMatch(/completionGuidance|drift/i);
      const saved = (await readChampionStateFile(statePath)) as ChampionState;
      expect(saved.applied).toBe(false);
      expect(saved.appliedProof).toBeUndefined();
    } finally {
      await outcome.harness.close();
    }
  });

  it("the install plan recognizes the mechanism and refuses the mutually-exclusive pair", () => {
    // tool-call efficiency has a real production install point.
    expect(championMechanismInstallPlan({ toolCallEfficiency: true }).ok).toBe(true);
    // Both prompt-guidance mechanisms at once would inject two conflicting
    // system prompts — refuse rather than silently pick one.
    const both = championMechanismInstallPlan({ budgetAwareCompletion: true, toolCallEfficiency: true });
    expect(both.ok).toBe(false);
    expect(both.reason).toMatch(/mutually exclusive|conflicting/i);
  });

  it("the field checks bind the ACTUAL guidance bytes (target hash depends on the text)", () => {
    const resolved = { featureFlags: {} } as never;
    const origins = new Map<string, { source: string }>();
    const toolEff = projectChampionFieldChecks({}, undefined, false, true, resolved, origins);
    const budget = projectChampionFieldChecks({}, undefined, true, false, resolved, origins);
    const toolCheck = toolEff.find((c) => c.key === "completionGuidance");
    expect(toolCheck?.intended).toBe(TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    expect(toolCheck?.intended).toBe(CHAMPION_TOOL_CALL_EFFICIENCY_GUIDANCE);
    const budgetCheck = budget.find((c) => c.key === "completionGuidance");
    // Different mechanisms bind different guidance → different intended bytes.
    expect(toolCheck?.intended).not.toBe(budgetCheck?.intended);
  });
});

describe("N6 — context_safe_tool_call_efficiency_v1 is really installed at production startup", () => {
  it("startup INSTALLS the exact candidate text (not a similar-meaning rewrite)", async () => {
    await writePendingState(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_CANDIDATE_ID);
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint: "cli",
      baseConfig: baseConfig(join(dir, "data")),
      stateFilePath: statePath,
      sourceSha: "a".repeat(40),
    });
    try {
      expect(outcome.status).toBe("applied");
      expect(outcome.proof).not.toBeNull();
      const main = outcome.harness.agents.find((a) => a.name === "main");
      expect(main!.systemPrompt.endsWith(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1)).toBe(true);
      expect(outcome.harness.resolvedConfig.value.completionGuidance).toBe(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
      // The installed strategy is the candidate's own revision, never v2's.
      expect(outcome.harness.resolvedConfig.value.completionGuidance).not.toBe(TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    } finally {
      await outcome.harness.close();
    }
  });

  it("the WEB entrypoint installs and attests the SAME bytes as the CLI one", async () => {
    // Both production entrypoints share this one application path, so the Web
    // GUI must install the identical strategy text the CLI and the benchmark
    // use — a "similar meaning" startup rewrite would apply a strategy that was
    // never measured.
    await writePendingState(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_CANDIDATE_ID);
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint: "web",
      baseConfig: baseConfig(join(dir, "web-data")),
      stateFilePath: statePath,
      sourceSha: "c".repeat(40),
    });
    try {
      expect(outcome.status).toBe("applied");
      expect(outcome.proof!.runtimeEntrypoint).toBe("web");
      const main = outcome.harness.agents.find((a) => a.name === "main");
      expect(main!.systemPrompt.endsWith(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1)).toBe(true);
      expect(outcome.harness.resolvedConfig.value.completionGuidance).toBe(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    } finally {
      await outcome.harness.close();
    }
  });

  it("removing the install FAILS the application (never applied on flags alone)", async () => {
    await writePendingState(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_CANDIDATE_ID);
    const outcome = await createHarnessWithChampion({
      runtimeEntrypoint: "cli",
      baseConfig: baseConfig(join(dir, "no-mech")),
      stateFilePath: statePath,
      sourceSha: "b".repeat(40),
      createHarnessFn: async (config) => {
        const { createHarness } = await import("@ar/harness");
        return createHarness({ ...config, completionGuidance: undefined });
      },
    });
    try {
      expect(outcome.status).toBe("applicationFailed");
      expect(outcome.proof).toBeNull();
      expect(outcome.reason).toMatch(/completionGuidance|drift/i);
      const saved = (await readChampionStateFile(statePath)) as ChampionState;
      expect(saved.applied).toBe(false);
      expect(saved.appliedProof).toBeUndefined();
    } finally {
      await outcome.harness.close();
    }
  });

  it("the install plan recognizes the candidate and refuses EVERY mutually-exclusive pairing", () => {
    expect(championMechanismInstallPlan({ contextSafeToolCallEfficiency: true }).ok).toBe(true);
    // Any two prompt-guidance mechanisms would have to share one
    // `completionGuidance` slot — refuse instead of silently picking one.
    for (const both of [
      championMechanismInstallPlan({ budgetAwareCompletion: true, contextSafeToolCallEfficiency: true }),
      championMechanismInstallPlan({ toolCallEfficiency: true, contextSafeToolCallEfficiency: true }),
      championMechanismInstallPlan({ budgetAwareCompletion: true, toolCallEfficiency: true, contextSafeToolCallEfficiency: true }),
    ]) {
      expect(both.ok).toBe(false);
      expect(both.reason).toMatch(/mutually exclusive|conflicting/i);
    }
  });

  it("the field checks bind the candidate's ACTUAL guidance bytes", () => {
    const resolved = { featureFlags: {} } as never;
    const origins = new Map<string, { source: string }>();
    const checks = projectChampionFieldChecks({}, undefined, false, false, resolved, origins, {
      contextSafeToolCallEfficiency: true,
    });
    const check = checks.find((c) => c.key === "completionGuidance");
    expect(check?.intended).toBe(CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    expect(check?.intended).toBe(CHAMPION_CONTEXT_SAFE_TOOL_CALL_EFFICIENCY_GUIDANCE);
    expect(check?.intended).not.toBe(TOOL_CALL_EFFICIENCY_GUIDANCE_V1);
    // Absent flag → no completionGuidance demand at all (no phantom check).
    expect(
      projectChampionFieldChecks({}, undefined, false, false, resolved, origins).some((c) => c.key === "completionGuidance"),
    ).toBe(false);
  });
});
