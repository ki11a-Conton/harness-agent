import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { HarnessConfig } from "./config.js";
import { createHarness } from "./create-harness.js";
import { ScriptedModelProvider } from "@ar/model";

// These are real persisted session, ask, checkpoint and event stores. Only
// the provider and a single commit-boundary I/O exception are scripted.
const cases = (["jsonl", "sqlite"] as const).flatMap(dataStore =>
  (["message-after", "event-before", "event-after"] as const).map(fault => ({ dataStore, fault })));

it.each(cases)("repairs one durable reply journal entry on $dataStore after $fault", async ({ dataStore, fault }) => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "ask-reply-outbox-data-")));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ask-reply-outbox-project-")));
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Which target?", reason: "choice_required", options: ["a", "b"] }),
    ScriptedModelProvider.text("done"),
  ]);
  const config: HarnessConfig = { cwd, dataDir, dataStore, profile: "interactive", modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" } };
  let harness = await createHarness(config);
  try {
    const session = await harness.runtime.createSession({ cwd, agent: harness.agents[0]! });
    const turn = await harness.runtime.startTurn(session.id, "Choose target");
    const paused = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(paused.status).toBe("waiting_for_user");
    const askId = paused.pendingAsk!.id;
    const original = "original answer\nsecond line  ";
    if (fault === "message-after") {
      const append = harness.store.appendMessage.bind(harness.store);
      vi.spyOn(harness.store, "appendMessage").mockImplementation(async message => {
        await append(message);
        if (message.askId === askId) throw new Error("synthetic post-message commit failure");
      });
    } else {
      const append = harness.events.appendNew.bind(harness.events);
      vi.spyOn(harness.events, "appendNew").mockImplementation(async event => {
        if (event.type !== "ask.user_replied") return append(event);
        if (fault === "event-after") await append(event);
        throw new Error("synthetic reply event commit failure");
      });
    }
    await expect(harness.runtime.submitUserAnswer(session.id, turn.id, askId, original)).rejects.toThrow(/synthetic/);
    expect(provider.calls).toHaveLength(1);
    expect(await harness.askUserStore!.get(askId)).toMatchObject({ status: "answered", answerText: original });
    expect((await harness.store.listMessagesByTurn(session.id, turn.id)).filter(message => message.askId === askId)).toHaveLength(1);
    await harness.close(); vi.restoreAllMocks();

    // Reopen the actual persisted journals. A changed retry is not permission
    // to replace the original answer, and retries must not double append.
    harness = await createHarness(config);
    expect((await harness.store.getTurn(turn.id))?.status).toBe("waiting_for_user");
    const wrongSession = await harness.runtime.createSession({ cwd, agent: harness.agents[0]! });
    expect((await harness.runtime.submitUserAnswer(wrongSession.id, turn.id, askId, "wrong session")).resumed).toBe(false);
    expect((await harness.runtime.submitUserAnswer(session.id, turn.id, askId, "different retry")).resumed).toBe(true);
    expect((await harness.runtime.submitUserAnswer(session.id, turn.id, askId, "later retry")).resumed).toBe(true);
    expect(provider.calls).toHaveLength(1);
    const replyMessages = (await harness.store.listMessagesByTurn(session.id, turn.id)).filter(message => message.askId === askId);
    expect(replyMessages).toHaveLength(1);
    expect(replyMessages[0]!.content).toBe("[user reply to your question]\n" + original);
    const repaired = (await harness.events.list(session.id)).filter(event => event.type === "ask.user_replied");
    expect.soft(repaired).toHaveLength(1);
    expect.soft(repaired[0]?.payload).toMatchObject({ askId, turnId: turn.id, text: original });
    expect((await harness.events.list(wrongSession.id)).filter(event => event.type === "ask.user_replied")).toEqual([]);
    const result = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(result.status).toBe("completed");
    expect(provider.calls).toHaveLength(2);
    expect((await harness.store.listTurns(session.id)).map(row => row.id)).toEqual([turn.id]);
    const journal = await harness.events.list(session.id);
    expect(journal.filter(event => event.type === "model.started" && event.turnId === turn.id)).toHaveLength(2);
    const lastModel = journal.findLast(event => event.type === "model.started" && event.turnId === turn.id)!;
    expect.soft(repaired[0]?.sequence).toBeLessThan(lastModel.sequence);
    expect(journal.filter(event => event.type === "tool.started")).toEqual([]);
    expect(journal.filter(event => event.type === "turn.completed")).toHaveLength(1);
  } finally {
    vi.restoreAllMocks(); await harness.close();
    await Promise.all([dataDir, cwd].map(path => rm(path, { recursive: true, force: true, maxRetries: 8 })));
  }
});
