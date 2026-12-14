import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ScriptedModelProvider } from "@ar/model";
import { createHarness } from "./create-harness.js";

it.each(["jsonl", "sqlite"] as const)("runs queued %s followups in admission order after a clock rollback and reopen", async dataStore => {
  const cwd = await mkdtemp(join(tmpdir(), "ar-inbox-fifo-"));
  const texts = ["Draft the note", "Review the draft", "Revise the draft"];
  const modelProvider = new ScriptedModelProvider(texts.map(() => ScriptedModelProvider.text("Done.")));
  let clock = 1000;
  const config = { cwd, dataDir: join(cwd, "data"), profile: "test" as const, dataStore, now: () => clock,
    modelProvider, model: { providerId: modelProvider.id, modelId: "scripted-model" }, featureFlags: { skills: false },
    contextBudget: { maxTokens: 64000, reserved: { system: 512, task: 512, output: 1024 }, dynamic: 0 } };
  let harness = await createHarness(config);
  try {
    const { id: sessionId } = await harness.runtime.createSession({ agent: harness.agents[0]!, cwd });
    const actor = await harness.sessions.load(sessionId);
    // Stop at the durable admission boundary, before waking the actor.
    for (const text of texts) {
      await actor.inputQueue.enqueueFollowup({ sessionId, text });
      clock = 980; // The last two admissions tie, both earlier than the first.
    }
    await harness.close();
    expect(modelProvider.calls).toHaveLength(0);

    clock = 1200;
    harness = await createHarness(config);
    const pending = await harness.inbox.listPending(sessionId);
    const restored = await harness.sessions.load(sessionId);
    restored.wakePending!();
    await expect.poll(() => harness.inbox.listRecoverable(sessionId), { timeout: 15_000 }).toEqual([]);

    const journal = await harness.events.list(sessionId);
    expect(journal.filter(event => event.type === "turn.started").map(event => event.payload.text)).toEqual(texts);
    expect(journal.filter(event => event.type === "turn.completed")).toHaveLength(3);
    expect(modelProvider.calls).toHaveLength(3);
    expect(pending.map(p => p.text)).toEqual(texts);
    expect(pending.map(p => p.admittedAt)).toEqual([1000, 980, 980]);
    expect((await harness.inbox.listAll(sessionId)).map(p => [p.text, p.status])).toEqual(texts.map(text => [text, "consumed"]));
  } finally {
    await harness.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
