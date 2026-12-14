import { expect, it } from "vitest";
import { newEventId, newMessageId, newModelCallId, newSessionId, newTurnId,
  type AgentEvent, type Message, type Turn } from "@ar/contracts";
import { chatReply } from "./chat-reply.js";

const sessionId = newSessionId(), turnId = newTurnId(), callId = newModelCallId();
const event = (type: AgentEvent["type"], sequence: number, payload: AgentEvent["payload"]): AgentEvent =>
  ({ id: newEventId(), sessionId, turnId, type, sequence, payload, timestamp: sequence });
const content = "示例 👩‍💻\r\n\tline 2\n\u001b]52;c;test\u0007\r\u009b\u202e";
const started = event("turn.started", 1, { turnId });
const model = event("model.started", 2, { callId });
const final = event("model.completed", 3, { callId, final: true, finishReason: "stop", toolCalls: 0, text: content });
const terminal = event("turn.completed", 4, { status: "completed", terminationReason: "model_stopped" });
const turn: Turn = { id: turnId, sessionId, input: { sessionId, text: "prompt" }, startedAt: 1, completedAt: 4,
  status: "completed", terminalOutcome: { version: 1, status: "completed", statusDetail: "completed",
    terminationReason: "model_stopped", timestamp: 4, eventId: terminal.id } };
const message: Message = { id: newMessageId(), sessionId, turnId, role: "assistant", content, createdAt: 3,
  model: { providerId: "scripted", modelId: "fixture" }, reasoningContent: "not visible" };
const read = (messages = [message], events = [started, model, final, terminal], latest = turn) => chatReply({ id: sessionId }, {
  store: { listTurns: async () => [latest], listMessagesByTurn: async () => messages },
  events: { list: async () => events },
});
const unavailable = "reply: no final answer for the latest turn";

it("preserves Unicode, newlines and indentation while escaping terminal and bidi controls", async () => {
  expect(await read()).toBe("reply:\n示例 👩‍💻\n\tline 2\n\\u{1b}]52;c;test\\u{7}\\u{d}\\u{9b}\\u{202e}");
});

it("does not expose an earlier stop, tool text, a checkpoint, other history, or an incomplete reply", async () => {
  for (const change of [{ role: "tool" }, { contextCheckpoint: { version: 1, source: "model", throughMessageId: message.id } },
    { sessionId: newSessionId() }, { turnId: newTurnId() }, { incomplete: { reason: "model_error", callId } },
    { toolCalls: [] }, { content: "different" }, { model: undefined }] satisfies Partial<Message>[]) {
    expect(await read([{ ...message, ...change }])).toBe(unavailable);
  }
  expect(await read([message, { ...message, content: "" }])).toBe(unavailable);
  expect(await read([])).toBe(unavailable);
});

it("requires matching latest turn and final outcome, not a stale or auxiliary completion", async () => {
  for (const status of ["running", "waiting_for_user", "waiting_for_approval", "cancelled", "failed"] as const) {
    expect(await read(undefined, undefined, { ...turn, status })).toBe(unavailable);
  }
  for (const events of [
    [started, model, final], [started, model, terminal], [started, final, terminal],
    [started, model, final, { ...terminal, id: newEventId() }],
    [started, model, final, terminal, { ...started, turnId: newTurnId() }],
    [started, model, final, event("verification.failed", 4, {}), { ...terminal, sequence: 5 }],
    ...[{ final: false }, { purpose: "compaction" }, { callId: newModelCallId() }, { toolCalls: 1 }, { finishReason: "length" }, { text: "stale" }]
      .map(change => [started, model, { ...final, payload: { ...final.payload, ...change } }, terminal]),
  ]) expect(await read(undefined, events)).toBe(unavailable);
});
