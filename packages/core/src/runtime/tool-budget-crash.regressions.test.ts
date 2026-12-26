import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AgentDefinition, CheckpointData, CheckpointStore, ModelEvent, ToolCallRequest, ToolExecutionContext } from "@ar/contracts";
import { newAgentId, newToolCallId } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { AgentRuntime, RuntimeKilledError } from "./runtime.js";
import { MemoryEventStore, MemorySessionStore, defaultTestToolCatalog } from "../test/fakes.js";
import { FakeOrchestrator } from "../test/fake-orchestrator.js";

class Checkpoints implements CheckpointStore {
  saved: CheckpointData[] = [];
  async save(checkpoint: CheckpointData) { this.saved.push(structuredClone(checkpoint)); }
  async loadLatest() { return structuredClone(this.saved.at(-1)); }
  async list() { return structuredClone([...this.saved].reverse()); }
}

/** Count a non-idempotent side effect at the injected orchestrator boundary. */
class WriteProbe extends FakeOrchestrator {
  constructor(private readonly cwd: string) { super({ status: "success", output: "written" }); }
  override async execute(request: ToolCallRequest, context: ToolExecutionContext) {
    if (request.call.name === "write_file") await appendFile(join(this.cwd, String(request.call.args.path)), String(request.call.args.content));
    return super.execute(request, context);
  }
}
function writes(...paths: string[]): ModelEvent[] {
  const calls = paths.map(path => ({ id: newToolCallId(), name: "write_file", args: { path, content: "once\n" } }));
  return [{ type: "started", timestamp: 0 },
    ...calls.map(toolCall => ({ type: "tool_call_delta" as const, toolCall, timestamp: 0 })),
    { type: "completed", result: { finishReason: "tool_calls", toolCalls: calls }, timestamp: 0 }];
}

it.each(["after-checkpoint", "before-checkpoint", "exact-limit"] as const)(
  "replays the actual tool-budget crash without granting a fresh model call: %s", async scenario => {
    const cwd = await mkdtemp(join(tmpdir(), "ar-tool-budget-crash-"));
    try {
      const beforeCheckpoint = scenario === "before-checkpoint";
      const overLimit = scenario !== "exact-limit";
      const limit = beforeCheckpoint ? 2 : 1;
      const agent: AgentDefinition = { id: newAgentId(), name: "budget-probe", description: "budget recovery", mode: "primary",
        model: { providerId: "scripted", modelId: "scripted-model" }, systemPrompt: "test", tools: {}, permissions: { rules: [] }, skills: {}, limits: { maxToolCalls: limit } };
      const store = new MemorySessionStore(), events = new MemoryEventStore(), checkpoints = new Checkpoints(), orchestrator = new WriteProbe(cwd);
      const shared = { store, events, orchestrator, agents: [agent], checkpointStore: checkpoints, toolRegistry: defaultTestToolCatalog(),
        permissiveToolResolution: true, checkpointPolicy: { afterSideEffectTools: true, everyNIterations: 0 } };
      const batch = overLimit ? writes("accepted.txt", "blocked.txt") : writes("accepted.txt");
      const initial = new ScriptedModelProvider(beforeCheckpoint ? [writes("prior.txt"), batch] : [batch]);
      let completedEffects = 0;
      const fault = beforeCheckpoint ? "tool.completed" : "tool.checkpointed";
      const runtime = new AgentRuntime({ ...shared, modelProvider: initial, failpoint: point => {
        if (point === fault && ++completedEffects === (beforeCheckpoint ? 2 : 1)) throw new RuntimeKilledError(point);
      } });
      const session = await runtime.createSession({ agent, cwd });
      const turn = await runtime.startTurn(session.id, "make the requested changes");
      await expect(runtime.runTurn(session.id, turn.id, new AbortController().signal)).rejects.toMatchObject({ name: "RuntimeKilledError", point: fault });
      expect(initial.calls).toHaveLength(beforeCheckpoint ? 2 : 1);
      expect(orchestrator.calls).toHaveLength(beforeCheckpoint ? 2 : 1);
      const checkpoint = await checkpoints.loadLatest();
      expect(checkpoint?.budgetUsage?.run?.usedToolCalls).toBe(beforeCheckpoint || !overLimit ? 1 : 2);
      const limitEvents = events.events.filter(event => event.type === "run.limit_reached");
      expect(limitEvents.map(event => event.payload.limit)).toEqual(overLimit ? ["maxToolCalls"] : []);
      if (overLimit) expect(limitEvents[0]!.payload).toMatchObject({ used: limit + 1, allowed: limit });
      expect(await readFile(join(cwd, "accepted.txt"), "utf8")).toBe("once\n");
      if (beforeCheckpoint) expect(await readFile(join(cwd, "prior.txt"), "utf8")).toBe("once\n");
      await expect(readFile(join(cwd, "blocked.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      // Restart a fresh actor on the actually produced checkpoint and journal.
      const resumed = new ScriptedModelProvider([ScriptedModelProvider.text("done")]);
      const restart = new AgentRuntime({ ...shared, modelProvider: resumed });
      const outcome = await restart.runTurn(session.id, turn.id, new AbortController().signal);
      expect.soft(outcome).toMatchObject(overLimit ? { status: "failed", terminationReason: "tool_limit", error: { code: "RESOURCE_LIMIT" }, statusDetail: "failed_with_effects" } : { status: "completed", terminationReason: "model_stopped" });
      expect.soft(resumed.calls).toHaveLength(overLimit ? 0 : 1);
      expect.soft((await store.getTurn(turn.id))?.status).toBe(overLimit ? "failed" : "completed");
      expect(orchestrator.calls).toHaveLength(beforeCheckpoint ? 2 : 1);
      expect(await readFile(join(cwd, "accepted.txt"), "utf8")).toBe("once\n");
      if (beforeCheckpoint) expect(await readFile(join(cwd, "prior.txt"), "utf8")).toBe("once\n");
      await expect(readFile(join(cwd, "blocked.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
