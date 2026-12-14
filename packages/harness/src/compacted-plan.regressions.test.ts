import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { ScriptedModelProvider } from "@ar/model";
import { assertToolProtocol, newToolCallId, type ModelRequest } from "@ar/contracts";
import { createHarness } from "./create-harness.js";

const done = "Inspect the export command";
const next = "Replace --verbose with --show-details in USAGE.md";
const goal = "Add the app prefix to the export example and use the renamed option.";

// Identical editing policy with an intact transcript, a short valid handoff,
// or the extractive fallback. The summary omits the name of the new option.
it.each([
  { dataStore: "jsonl", source: "intact", op: "set_plan" },
  { dataStore: "jsonl", source: "model", op: "set_plan" },
  { dataStore: "sqlite", source: "model", op: "set_pending" },
  { dataStore: "jsonl", source: "extractive", op: "set_pending" },
] as const)("carries the uncompleted docs edit through $source history ($dataStore, $op)", async ({ dataStore, source, op }) => {
  const cwd = await mkdtemp(join(tmpdir(), "plan-handoff-"));
  await writeFile(join(cwd, "USAGE.md"), "export --verbose\n");
  // Four ordinary document reads trigger compaction at the default 32k
  // fallback window. The intact control runs the same tools on short files.
  const files = ["examples-1.md", "examples-2.md", "examples-3.md", "examples-4.md"];
  for (const [index, file] of files.entries()) {
    const examples = Array.from({ length: source === "intact" ? 1 : 360 },
      (_, i) => "app export --format csv --target data-" + index + "-" + i + ".txt");
    await writeFile(join(cwd, file), examples.join("\n"));
  }
  const coding: ModelRequest[] = [], summaries: ModelRequest[] = [];
  const provider = new ScriptedModelProvider([]);
  provider.createClient = () => ({ async *generate(rawRequest) {
    const request = rawRequest as ModelRequest;
    if (request.system?.includes("CONTEXT CHECKPOINT COMPACTION")) {
      summaries.push(request);
      yield* ScriptedModelProvider.text(source === "extractive" ? "" : "The export command has been inspected.");
      return;
    }
    coding.push(request);
    if (coding.length === 1) {
      yield { type: "completed", timestamp: 0, result: { finishReason: "tool_calls",
        text: "Investigated the export command.",
        toolCalls: [{ id: newToolCallId(), name: "update_plan", args: { mutations: [
          { op, steps: [done, next] }, { op: "mark_completed", step: done },
        ] } }] } };
    } else if (coding.length <= files.length + 1) {
      yield* ScriptedModelProvider.toolCall("read_file", { path: files[coding.length - 2]! });
    } else if (coding.length === files.length + 2) {
      const option = JSON.stringify(request.messages).includes(next) ? "--show-details" : "--verbose";
      yield* ScriptedModelProvider.toolCall("edit_file", {
        path: "USAGE.md", oldText: "export --verbose", newText: "app export " + option,
      });
    } else {
      yield* ScriptedModelProvider.text("Edited the example.");
    }
  } });
  const h = await createHarness({ cwd, dataDir: join(cwd, "state"), dataStore, profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" },
    contextBudget: { maxTokens: 32000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 },
  });
  try {
    const session = await h.runtime.createSession({ agent: h.agents[0]!, cwd });
    const turn = await h.runtime.startTurn(session.id, goal);
    const outcome = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(outcome.status).toBe("completed");
    expect(outcome.state?.[op === "set_plan" ? "plan" : "pending"]).toContain(next);
    expect(outcome.state?.completed).toContain(done);
    expect(coding).toHaveLength(files.length + 3);
    expect(summaries).toHaveLength(source === "intact" ? 0 : 1);
    const durable = await h.store.listMessages(session.id);
    expect(durable.flatMap(m => m.toolCalls?.map(call => call.name) ?? []))
      .toEqual(["update_plan", ...files.map(() => "read_file"), "edit_file"]);
    assertToolProtocol(durable);
    for (const request of [...coding, ...summaries]) assertToolProtocol(request.messages);
    expect.soft(await readFile(join(cwd, "USAGE.md"), "utf8")).toBe("app export --show-details\n");
    if (source === "intact") {
      expect(coding[1]!.messages).toEqual(durable.slice(0, 3));
      return;
    }
    const edit = coding.at(-2)!;
    expect(edit.system).not.toContain("--show-details");
    const checkpoint = durable.find(m => m.contextCheckpoint?.source === source)!;
    expect(checkpoint.content).not.toContain(next);
    const completed = (await h.events.list(session.id)).find(e => e.type === "context.compacted" && e.payload.phase === "completed");
    expect(completed?.payload.afterTokens).toBe(h.context.pipeline.estimateMessageTokens(edit.messages));
    for (const request of coding.slice(-2)) {
      expect(request.messages[0]).toEqual(checkpoint);
      expect(request.messages.filter(m => m.role === "user").map(m => m.content)).toEqual([goal]);
      expect(request.system).not.toContain(next);
      const note = request.messages.filter(m => m.content.includes(next));
      expect(note).toHaveLength(1);
      expect(note[0]!.role).toBe("assistant");
      expect(h.context.pipeline.estimateMessageTokens(note)).toBeLessThanOrEqual(256);
      expect(note[0]!.content).not.toContain(done);
      expect(durable.some(m => m.id === note[0]!.id)).toBe(false);
      expect(request.messages.some(m => m.toolCalls?.some(call => call.name === "update_plan"))).toBe(false);
      expect(h.context.pipeline.estimateTextTokens(request.system ?? "") + h.context.pipeline.estimateMessageTokens(request.messages))
        .toBeLessThanOrEqual(30000);
    }
    const follow = await h.runtime.startTurn(session.id, "Describe an unrelated command.");
    await h.runtime.runTurn(session.id, follow.id, new AbortController().signal);
    expect(JSON.stringify(coding.at(-1)!.messages)).not.toContain(next);
  } finally {
    await h.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
