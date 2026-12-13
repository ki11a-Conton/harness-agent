import { resolve } from "node:path";
import { expect, it } from "vitest";
import { newAgentId, newEventId, newSessionId, newTurnId, type AgentEvent, type Session, type Turn } from "@ar/contracts";
import { chatChanges } from "./chat-changes.js";

const session: Session = { id: newSessionId(), agentId: newAgentId(), cwd: resolve("test-project"),
  status: "active", model: { providerId: "fixture", modelId: "fixture" }, createdAt: 0, updatedAt: 0 };
const complete: Turn = { id: newTurnId(), sessionId: session.id, input: { sessionId: session.id, text: "fixture" }, startedAt: 1, status: "completed" };
const pending: Turn = { ...complete, id: newTurnId(), startedAt: 2, status: "waiting_for_user" };
const evidence = (path: string) => ({ type: "file", source: resolve(session.cwd, path) });
const event = (type: AgentEvent["type"], payload: Record<string, unknown>, turnId = complete.id): AgentEvent => ({
  type, payload, turnId, sessionId: session.id, id: newEventId(), sequence: 0, timestamp: 3,
});

it("filters by turn and outcome, shows the latest recorded check, and bounds printed paths", async () => {
  const events = [
    event("tool.completed", { tool: "write_file", status: "success", evidence: [evidence("other-turn")] }, pending.id),
    event("tool.completed", { tool: "read_file", status: "success", evidence: [evidence("read-only")] }),
    event("tool.completed", { tool: "write_file", status: "denied", evidence: [evidence("denied")] }),
    event("tool.completed", { tool: "write_file", status: "success", hostOnly: true, evidence: [evidence("host-only")] }),
    event("tool.completed", { tool: "write_file", status: "success", evidence: [evidence("../outside"), evidence("file\u001b-name")] }),
    event("tool.completed", { tool: "edit_file", status: "success", evidence: [evidence("file\u001b-name")] }),
    ...Array.from({ length: 32 }, (_, i) => event("tool.completed", { tool: "write_file", status: "success", evidence: [evidence(`note-${i}.txt`)] })),
    event("verification.failed", { attempt: 1, maxAttempts: 2 }),
    event("verification.completed", { passed: true }),
  ];
  const lines = await chatChanges(session, { store: { listTurns: async () => [complete, pending] }, events: { list: async () => events } });
  expect(lines[0]).toBe(`changes: ${complete.id} (completed)`);
  expect(lines).toContain("verification: passed");
  expect(lines).toContain("recorded file writes: 33");
  expect(lines).toContain('  "file\\u001b-name" (2 writes)');
  expect(lines).toContain("  … 3 more");
  expect(lines.join("\n")).not.toMatch(/other-turn|read-only|denied|host-only|outside|\u001b/u);
});
